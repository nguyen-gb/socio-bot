import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CreateLoginSessionInput } from '@socio/contracts';
import { Prisma } from '@socio/database';
import { signRemoteSessionToken } from '@socio/remote-session-auth';
import type { ApiEnvironment } from '../config/environment';
import { PrismaService } from '../database/prisma.service';
import { TemporalClientService } from '../temporal/temporal-client.service';

@Injectable()
export class LoginSessionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly temporal: TemporalClientService,
    private readonly config: ConfigService<ApiEnvironment, true>,
  ) {}

  async create(
    organizationId: string,
    accountId: string,
    input: CreateLoginSessionInput,
  ) {
    const account = await this.prisma.platformAccount.findFirst({
      where: { id: accountId, organizationId },
      include: {
        browserProfile: true,
        proxyBinding: { include: { proxy: true } },
      },
    });
    if (!account?.browserProfile) {
      throw new NotFoundException('Account or browser profile not found');
    }

    const activeSession = await this.prisma.browserSession.findFirst({
      where: {
        profileId: account.browserProfile.id,
        status: { in: ['STARTING', 'RUNNING', 'IDLE', 'CLOSING'] },
      },
      orderBy: { startedAt: 'desc' },
      select: { id: true, status: true },
    });
    if (activeSession) {
      throw new ConflictException({
        message: 'This account already has an active browser session',
        sessionId: activeSession.id,
      });
    }

    // A worker crash can leave BrowserProfile.LEASED/SNAPSHOTTING behind
    // even though its BrowserSession is already terminal. Reclaim only old
    // rows with no active session; fresh rows remain protected while the
    // normal activity finally block is still saving the profile.
    if (['LEASED', 'SNAPSHOTTING'].includes(account.browserProfile.status)) {
      const staleAfterMs = account.browserProfile.status === 'LEASED'
        ? 2 * 60_000
        : 10 * 60_000;
      const recovered = await this.prisma.browserProfile.updateMany({
        where: {
          id: account.browserProfile.id,
          status: account.browserProfile.status,
          updatedAt: { lt: new Date(Date.now() - staleAfterMs) },
        },
        data: { status: account.browserProfile.status === 'LEASED' ? 'AVAILABLE' : 'ERROR' },
      });
      if (recovered.count === 1) {
        account.browserProfile.status = account.browserProfile.status === 'LEASED' ? 'AVAILABLE' : 'ERROR';
      }
    }
    if (['LEASED', 'SNAPSHOTTING'].includes(account.browserProfile.status)) {
      throw new ConflictException('Profile đang được sử dụng hoặc đang lưu dữ liệu. Đóng browser hiện tại và chờ hoàn tất.');
    }
    const assignedProxy = account.proxyBinding?.proxy;
    if (assignedProxy && assignedProxy.status !== 'HEALTHY') {
      throw new ConflictException({
        message: `Proxy "${assignedProxy.name}" chưa kết nối được. Hãy kiểm tra proxy trước khi mở browser.`,
        proxyId: assignedProxy.id,
        proxyStatus: assignedProxy.status,
      });
    }

    const sessionId = randomUUID();
    const workflowId = `login-session/renewable/${sessionId}`;
    const expiresAt = new Date(Date.now() + input.ttlSeconds * 1_000);

    try {
      await this.prisma.browserSession.create({
        data: {
          id: sessionId,
          profileId: account.browserProfile.id,
          workflowId,
          mode: 'LOGIN',
          status: 'STARTING',
          expiresAt,
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'This account already has an active browser session',
        );
      }
      throw error;
    }

    try {
      await this.temporal.startLoginSession(sessionId, workflowId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.prisma.browserSession.update({
        where: { id: sessionId },
        data: { status: 'CRASHED', closedAt: new Date(), lastError: message },
      });
      throw error;
    }

    return this.get(organizationId, sessionId);
  }

  async listForAccount(organizationId: string, accountId: string) {
    const sessions = await this.prisma.browserSession.findMany({
      where: {
        profile: { organizationId, accountId },
        mode: 'LOGIN',
      },
      orderBy: { startedAt: 'desc' },
      take: 20,
    });
    return sessions.map((session) => this.present(session));
  }

  async listActive(organizationId: string) {
    const sessions = await this.prisma.browserSession.findMany({
      where: {
        profile: { organizationId },
        status: { in: ['STARTING', 'RUNNING', 'CLOSING'] },
      },
      include: {
        profile: {
          select: {
            account: {
              select: {
                id: true,
                platform: true,
                username: true,
              },
            },
          },
        },
      },
      orderBy: { startedAt: 'desc' },
    });
    return sessions.map((session) => ({
      ...this.present(session),
      account: session.profile.account,
      profile: undefined,
    }));
  }

  async get(organizationId: string, sessionId: string) {
    const session = await this.prisma.browserSession.findFirst({
      where: {
        id: sessionId,
        profile: { organizationId },
      },
    });
    if (!session) throw new NotFoundException('Browser session not found');
    return this.present(session);
  }

  async close(organizationId: string, sessionId: string, force = false) {
    const session = await this.prisma.browserSession.findFirst({
      where: { id: sessionId, profile: { organizationId } },
    });
    if (!session) throw new NotFoundException('Browser session not found');

    if (['AUTHENTICATED', 'CLOSED', 'EXPIRED', 'CRASHED'].includes(session.status)) {
      return this.present(session);
    }
    if (!session.workerId && ['STARTING', 'CLOSING'].includes(session.status)) {
      await this.prisma.browserSession.updateMany({ where: { id: session.id, workerId: null, status: { in: ['STARTING', 'CLOSING'] } }, data: { status: 'CLOSED', closedAt: new Date() } });
      return this.get(organizationId, sessionId);
    }

    await this.prisma.browserSession.updateMany({
      where: { id: session.id, status: { in: ['STARTING', 'RUNNING', 'IDLE', 'CLOSING'] } },
      data: { status: 'CLOSING', ...(force ? { forceCloseRequestedAt: new Date() } : {}) },
    });
    return this.get(organizationId, sessionId);
  }

  async renew(organizationId: string, sessionId: string, expectedExpiresAt: string) {
    const session = await this.prisma.browserSession.findFirst({
      where: { id: sessionId, profile: { organizationId } },
    });
    if (!session) throw new NotFoundException('Browser session not found');
    const now = Date.now();
    if (session.mode !== 'LOGIN' || !session.workflowId?.startsWith('login-session/renewable/')
      || !['RUNNING', 'IDLE'].includes(session.status)
      || session.expiresAt.getTime() <= now) {
      throw new ConflictException('Phiên đã hết hạn hoặc đang đóng, không thể gia hạn.');
    }
    const expected = new Date(expectedExpiresAt).getTime();
    // A repeated request (or another tab) must not add another 30 minutes.
    if (session.expiresAt.getTime() > expected) return this.present(session);
    if (session.expiresAt.getTime() !== expected || expected - now > 5 * 60_000) {
      throw new ConflictException('Chỉ có thể gia hạn khi phiên còn tối đa 5 phút.');
    }
    const expiresAt = new Date(expected + 30 * 60_000);
    if (expiresAt.getTime() > session.startedAt.getTime() + 24 * 60 * 60_000) {
      throw new ConflictException('Phiên đã đạt giới hạn 24 giờ. Hãy mở phiên mới sau khi kết thúc.');
    }
    const updated = await this.prisma.browserSession.updateMany({
      where: {
        id: sessionId, profile: { organizationId }, mode: 'LOGIN',
        status: { in: ['RUNNING', 'IDLE'] },
        expiresAt: { equals: session.expiresAt, gt: new Date() },
      },
      data: { expiresAt },
    });
    if (updated.count !== 1) {
      const current = await this.get(organizationId, sessionId);
      if (['RUNNING', 'IDLE'].includes(current.status) && current.expiresAt.getTime() >= expiresAt.getTime()) return current;
      throw new ConflictException('Phiên đã thay đổi hoặc đang đóng, không thể gia hạn.');
    }
    return this.get(organizationId, sessionId);
  }

  private present<T extends {
    id: string;
    status: string;
    debugEndpoint: string | null;
    expiresAt: Date;
    mode: string;
    startedAt: Date;
    workflowId: string | null;
  }>(session: T) {
    let accessUrl: string | null = null;
    let accessProtocol: string | null = null;
    let accessExpiresAt: string | null = null;

    if (
      session.status === 'RUNNING' &&
      session.debugEndpoint &&
      session.expiresAt.getTime() > Date.now()
    ) {
      const signed = signRemoteSessionToken(
        session.id,
        this.config.get('remoteSessionSecret', { infer: true }),
        60,
      );
      const url = new URL(session.debugEndpoint);
      accessUrl = url.toString();
      accessProtocol = `socio-remote.${signed.token}`;
      accessExpiresAt = signed.expiresAt.toISOString();
    }

    const renewalAvailable = session.mode === 'LOGIN'
      && Boolean(session.workflowId?.startsWith('login-session/renewable/'))
      && session.expiresAt.getTime() + 30 * 60_000 <= session.startedAt.getTime() + 24 * 60 * 60_000;
    return { ...session, accessUrl, accessProtocol, accessExpiresAt, renewalAvailable };
  }
}
