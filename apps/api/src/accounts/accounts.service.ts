import { randomInt, randomUUID } from 'node:crypto';
import { ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { CreateAccountInput, UpdateAccountInput } from '@socio/contracts';
import { Prisma } from '@socio/database';
import { PrismaService } from '../database/prisma.service';
import { CredentialVaultService } from '../credentials/credential-vault.service';
import {
  MoreLoginProvisioningService,
  formatMoreLoginProfileName,
  toMoreLoginProxy,
} from './morelogin-provisioning.service';

const accountInclude = Prisma.validator<Prisma.PlatformAccountInclude>()({
  browserProfile: {
    include: {
      sessions: {
        where: {
          status: {
            in: ['STARTING', 'RUNNING', 'AUTHENTICATED', 'IDLE', 'CLOSING'],
          },
        },
        orderBy: { startedAt: 'desc' },
        take: 1,
        select: {
          id: true,
          status: true,
          expiresAt: true,
          startedAt: true,
        },
      },
    },
  },
  proxyBinding: { include: { proxy: true } },
});

type AccountWithDetails = Prisma.PlatformAccountGetPayload<{
  include: typeof accountInclude;
}>;

@Injectable()
export class AccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly vault: CredentialVaultService,
    @Optional() private readonly moreLogin?: MoreLoginProvisioningService,
  ) {}

  async list(organizationId: string) {
    const accounts = await this.prisma.platformAccount.findMany({
      where: { organizationId },
      include: accountInclude,
      orderBy: { createdAt: 'desc' },
    });
    return accounts.map((account) => this.present(account));
  }

  async get(organizationId: string, id: string) {
    const account = await this.prisma.platformAccount.findFirst({
      where: { id, organizationId },
      include: accountInclude,
    });
    if (!account) throw new NotFoundException('Account not found');
    return this.present(account);
  }

  async credentials(organizationId: string, id: string) {
    const account = await this.prisma.platformAccount.findFirst({
      where: { id, organizationId },
      select: { browserProfile: { select: { metadata: true } } },
    });
    if (!account?.browserProfile) throw new NotFoundException('Account not found');
    const metadata = asRecord(account.browserProfile.metadata);
    return typeof metadata.credentialsRef === 'string'
      ? this.vault.profileCredentials(metadata.credentialsRef)
      : {};
  }

  async create(organizationId: string, input: CreateAccountInput) {
    let selectedProxy:
      | {
          id: string;
          status: string;
          locale: string | null;
          languages: string[];
          timezoneId: string | null;
          protocol: 'HTTP' | 'HTTPS' | 'SOCKS5';
          host: string;
          port: number;
          credentialsRef: string | null;
        }
      | undefined;
    if (input.proxyId) {
      const proxy = await this.prisma.proxy.findFirst({
        where: { id: input.proxyId, organizationId },
        select: {
          id: true,
          status: true,
          locale: true,
          languages: true,
          timezoneId: true,
          protocol: true,
          host: true,
          port: true,
          credentialsRef: true,
        },
      });
      if (!proxy) throw new NotFoundException('Proxy not found');
      if (!proxyReadyForAssignment(proxy)) {
        throw new ConflictException('Kiểm tra proxy thành công trước khi gán profile');
      }
      selectedProxy = proxy;
    }

    const accountId = randomUUID();
    const profileId = randomUUID();

    let externalProfiles = mergeExternalProfiles(undefined, input.externalProfiles);
    if (this.moreLogin?.isEnabled()) {
      const moreloginId = await this.moreLogin.ensureProfile({
        profileId,
        name: formatMoreLoginProfileName(input.platform, input.username, profileId),
        externalProfileId: externalProfiles?.morelogin,
        proxy: toMoreLoginProxy(selectedProxy, this.vault),
        locale: selectedProxy?.locale ?? undefined,
      });
      externalProfiles = { ...(externalProfiles ?? {}), morelogin: moreloginId };
    }

    const authentication = input.authentication;
    const profileMetadata = authenticationMetadata(
      authentication,
      this.vault,
      input.fingerprint,
      externalProfiles,
    );

    await this.prisma.$transaction(async (transaction) => {
      await transaction.platformAccount.create({
        data: {
          id: accountId,
          organizationId,
          platform: input.platform,
          username: input.username,
          externalId: input.externalId,
          status: 'LOGIN_REQUIRED',
          browserProfile: {
            create: {
              id: profileId,
              organizationId,
              storageUri: `profiles/${profileId}`,
              fingerprintSeed: randomInt(1, 2_147_483_647),
              status: 'AVAILABLE',
              metadata: profileMetadata,
            },
          },
        },
      });

      if (input.proxyId) {
        await transaction.accountProxyBinding.create({
          data: { accountId, proxyId: input.proxyId },
        });
      }

    });
    return this.get(organizationId, accountId);
  }

  async update(
    organizationId: string,
    id: string,
    input: UpdateAccountInput,
  ) {
    const account = await this.prisma.platformAccount.findFirst({
      where: { id, organizationId },
      include: accountInclude,
    });
    if (!account) throw new NotFoundException('Account not found');
    if (account.browserProfile?.sessions.length) {
      throw new ConflictException('Close the browser before editing this account');
    }
    let selectedProxy:
      | {
          id: string;
          status: string;
          locale: string | null;
          languages: string[];
          timezoneId: string | null;
          protocol: 'HTTP' | 'HTTPS' | 'SOCKS5';
          host: string;
          port: number;
          credentialsRef: string | null;
        }
      | undefined;
    if (input.proxyId) {
      const proxy = await this.prisma.proxy.findFirst({
        where: { id: input.proxyId, organizationId },
        select: {
          id: true,
          status: true,
          locale: true,
          languages: true,
          timezoneId: true,
          protocol: true,
          host: true,
          port: true,
          credentialsRef: true,
        },
      });
      if (!proxy) throw new NotFoundException('Proxy not found');
      if (!proxyReadyForAssignment(proxy)) {
        throw new ConflictException('Kiểm tra proxy thành công trước khi gán profile');
      }
      selectedProxy = proxy;
    }

    const authentication = input.authentication;
    const currentMetadata = asRecord(account.browserProfile?.metadata);
    const currentAuthentication = authentication && typeof currentMetadata.credentialsRef === 'string'
      ? this.vault.profileCredentials(currentMetadata.credentialsRef)
      : {};
    const authenticationChanged = authentication !== undefined && (
      (authentication.login?.trim() || undefined) !== (currentAuthentication.login?.trim() || undefined)
      || (authentication.password || undefined) !== (currentAuthentication.password || undefined)
      || (authentication.cookies?.trim() || undefined) !== (currentAuthentication.cookies?.trim() || undefined)
    );
    const platformChanged = input.platform !== undefined && input.platform !== account.platform;
    const profileMetadataRecord: Record<string, unknown> = authenticationChanged && authentication
      ? {
        ...(authenticationMetadata(authentication, this.vault) as Record<string, unknown>),
        ...(currentMetadata.fingerprint ? { fingerprint: currentMetadata.fingerprint } : {}),
        ...(currentMetadata.externalProfiles ? { externalProfiles: currentMetadata.externalProfiles } : {}),
      }
      : { ...currentMetadata };
    if (input.fingerprint) {
      profileMetadataRecord.fingerprint = input.fingerprint;
    }

    let mergedExternalProfiles = mergeExternalProfiles(currentMetadata.externalProfiles, input.externalProfiles);
    const explicitlyClearedMoreLogin =
      input.externalProfiles !== undefined
      && 'morelogin' in input.externalProfiles
      && input.externalProfiles.morelogin === null;
    let externalProfilesUpdated = input.externalProfiles !== undefined;

    const effectiveProxy = input.proxyId === null
      ? undefined
      : selectedProxy ?? account.proxyBinding?.proxy;

    if (this.moreLogin?.isEnabled() && account.browserProfile && !explicitlyClearedMoreLogin) {
      const profileName = formatMoreLoginProfileName(
        input.platform ?? account.platform,
        input.username ?? account.username,
        account.browserProfile.id,
      );
      const effectiveProxyPayload = toMoreLoginProxy(effectiveProxy, this.vault);
      if (!mergedExternalProfiles?.morelogin) {
        const createdId = await this.moreLogin.ensureProfile({
          profileId: account.browserProfile.id,
          name: profileName,
          proxy: effectiveProxyPayload,
          locale: effectiveProxy?.locale ?? undefined,
        });
        mergedExternalProfiles = { ...(mergedExternalProfiles ?? {}), morelogin: createdId };
        externalProfilesUpdated = true;
      } else if (input.proxyId === null) {
        await this.moreLogin.clearProfileProxy(mergedExternalProfiles.morelogin);
      } else if (effectiveProxyPayload && (input.proxyId || input.externalProfiles?.morelogin)) {
        await this.moreLogin.ensureProfile({
          profileId: account.browserProfile.id,
          name: profileName,
          externalProfileId: mergedExternalProfiles.morelogin,
          proxy: effectiveProxyPayload,
          locale: effectiveProxy?.locale ?? undefined,
        });
      }
    }

    if (externalProfilesUpdated) {
      if (mergedExternalProfiles) {
        profileMetadataRecord.externalProfiles = mergedExternalProfiles;
      } else {
        delete profileMetadataRecord.externalProfiles;
      }
    }
    const profileMetadata = profileMetadataRecord as Prisma.InputJsonObject;

    await this.prisma.$transaction(async (transaction) => {
      await transaction.platformAccount.update({
        where: { id },
        data: {
          platform: input.platform,
          username: input.username,
          externalId: input.externalId,
          ...(platformChanged || authenticationChanged ? { status: 'LOGIN_REQUIRED' } : {}),
        },
      });
      if ((authenticationChanged || input.fingerprint !== undefined || externalProfilesUpdated || input.regenerateFingerprintSeed === true) && account.browserProfile) {
        await transaction.browserProfile.update({
          where: { id: account.browserProfile.id },
          data: {
            metadata: profileMetadata,
            status: 'AVAILABLE',
            ...(input.regenerateFingerprintSeed === true ? { fingerprintSeed: randomInt(1, 2_147_483_647) } : {}),
          },
        });
      }
      if (input.proxyId === null) {
        await transaction.accountProxyBinding.deleteMany({ where: { accountId: id } });
      } else if (input.proxyId) {
        await transaction.accountProxyBinding.upsert({
          where: { accountId: id },
          create: { accountId: id, proxyId: input.proxyId },
          update: { proxyId: input.proxyId },
        });
      }
    });
    return this.get(organizationId, id);
  }

  async remove(organizationId: string, id: string) {
    const account = await this.prisma.platformAccount.findFirst({
      where: { id, organizationId },
      include: {
        browserProfile: {
          include: {
            sessions: {
              where: { status: { in: ['STARTING', 'RUNNING', 'AUTHENTICATED', 'IDLE', 'CLOSING'] } },
              select: { id: true },
              take: 1,
            },
          },
        },
        tasks: {
          where: { status: 'RUNNING' },
          select: { id: true },
          take: 1,
        },
      },
    });
    if (!account) throw new NotFoundException('Account not found');
    if (account.browserProfile?.sessions.length) {
      throw new ConflictException('Close the browser before deleting this account');
    }
    if (account.tasks.length) {
      throw new ConflictException(
        'Wait for this account\'s running task to finish before deleting the account',
      );
    }
    await this.prisma.$transaction(async (transaction) => {
      await transaction.schedule.deleteMany({ where: { accountId: id } });
      await transaction.task.deleteMany({ where: { accountId: id } });
      if (account.browserProfile) {
        await transaction.browserSession.deleteMany({
          where: { profileId: account.browserProfile.id },
        });
      }
      await transaction.platformAccount.delete({ where: { id } });
    });
    return { deleted: true };
  }

  private present(account: AccountWithDetails) {
    const profileMetadata = asRecord(account.browserProfile?.metadata);
    const legacyMethod = String(profileMetadata.loginMethod ?? '');
    const hasCookies = profileMetadata.hasCookies === true || legacyMethod === 'COOKIES';
    const hasPassword = profileMetadata.hasPassword === true || legacyMethod === 'PASSWORD';
    const fingerprint = profileMetadata.fingerprint && typeof profileMetadata.fingerprint === 'object' && !Array.isArray(profileMetadata.fingerprint)
      ? profileMetadata.fingerprint
      : undefined;
    const externalProfiles = mergeExternalProfiles(profileMetadata.externalProfiles);
    const proxy = account.proxyBinding?.proxy;
    const safeBinding =
      account.proxyBinding && proxy
        ? {
            ...account.proxyBinding,
            proxy: withoutProxySecret(proxy),
          }
        : account.proxyBinding;
    return {
      ...account,
      browserProfile: account.browserProfile
        ? {
            ...account.browserProfile,
            metadata: { hasCookies, hasPassword },
            hasCookies,
            hasPassword,
            fingerprint,
            ...(externalProfiles ? { externalProfiles } : {}),
          }
        : null,
      proxyBinding: safeBinding,
    };
  }
}

function proxyReadyForAssignment(proxy: {
  status: string;
  locale: string | null;
  languages?: string[];
  timezoneId: string | null;
}): boolean {
  return proxy.status === 'HEALTHY'
    && Boolean(proxy.locale)
    && Boolean(proxy.languages?.length)
    && Boolean(proxy.timezoneId);
}

function mergeExternalProfiles(
  current: unknown,
  patch?: CreateAccountInput['externalProfiles'],
): Record<string, string> | undefined {
  const result: Record<string, string> = {};
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    for (const key of ['morelogin', 'adspower'] as const) {
      const val = (current as Record<string, unknown>)[key];
      if (typeof val === 'string' && val.trim()) {
        result[key] = val.trim();
      }
    }
  }
  if (patch) {
    for (const key of ['morelogin', 'adspower'] as const) {
      if (!(key in patch)) continue;
      const val = patch[key];
      if (typeof val === 'string' && val.trim()) {
        result[key] = val.trim();
      } else {
        delete result[key];
      }
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function authenticationMetadata(
  authentication: CreateAccountInput['authentication'],
  vault: CredentialVaultService,
  fingerprint?: CreateAccountInput['fingerprint'],
  externalProfiles?: Record<string, string>,
): Prisma.InputJsonObject {
  const hasPassword = Boolean(authentication.login && authentication.password);
  const hasCookies = Boolean(authentication.cookies);
  const credentialsRef = hasPassword || hasCookies
    ? vault.seal({
        login: authentication.login,
        password: authentication.password,
        cookies: authentication.cookies,
      })
    : undefined;
  return {
    hasPassword,
    hasCookies,
    ...(credentialsRef ? { credentialsRef } : {}),
    ...(fingerprint ? { fingerprint: fingerprint as unknown as Prisma.InputJsonValue } : {}),
    ...(externalProfiles ? { externalProfiles: externalProfiles as unknown as Prisma.InputJsonValue } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function withoutProxySecret<T extends { credentialsRef: string | null }>(
  proxy: T,
) {
  const { credentialsRef, ...safe } = proxy;
  return { ...safe, hasAuthentication: Boolean(credentialsRef) };
}
