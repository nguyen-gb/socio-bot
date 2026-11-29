import { Inject, Injectable } from '@nestjs/common';
import type { ObjectStorage } from '@socio/object-storage';
import { PrismaService } from '../database/prisma.service';
import { OBJECT_STORAGE } from '../storage/object-storage.providers';
import { loadTaskImages } from '../storage/task-images';

@Injectable()
export class RemoteUploadService {
  constructor(private readonly prisma: PrismaService,
    @Inject(OBJECT_STORAGE) private readonly objects: ObjectStorage) {}

  private async session(sessionId: string) {
    const session = await this.prisma.browserSession.findFirst({ where: {
      id: sessionId, mode: 'LOGIN', status: { in: ['RUNNING', 'IDLE'] }, expiresAt: { gt: new Date() },
    }, select: { profile: { select: { organizationId: true } } } });
    if (!session) throw new Error('Phiên trình duyệt không còn cho phép tải ảnh.');
    return session;
  }

  async load(sessionId: string, mediaIds: string[]) {
    const session = await this.session(sessionId);
    // Existing loader checks workspace ownership, actual bytes, size and checksum.
    const files = await loadTaskImages(this.prisma, this.objects, session.profile.organizationId, mediaIds);
    await this.session(sessionId);
    return files;
  }
}
