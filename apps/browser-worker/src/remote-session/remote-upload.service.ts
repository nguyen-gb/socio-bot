import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { FACEBOOK_IMAGE_MAX_BYTES, facebookMediaIdsSchema, REMOTE_UPLOAD_MAX_BYTES, REMOTE_UPLOAD_TYPES, REMOTE_VIDEO_MAX_BYTES, remoteMediaContentType } from '@socio/contracts';
import type { ObjectStorage } from '@socio/object-storage';
import type { PlatformMediaFile } from '@socio/platform-core';
import { PrismaService } from '../database/prisma.service';
import { OBJECT_STORAGE } from '../storage/object-storage.providers';

@Injectable()
export class RemoteUploadService {
  constructor(private readonly prisma: PrismaService,
    @Inject(OBJECT_STORAGE) private readonly objects: ObjectStorage) {}

  private async session(sessionId: string) {
    const session = await this.prisma.browserSession.findFirst({ where: {
      id: sessionId, mode: 'LOGIN', status: { in: ['RUNNING', 'IDLE'] }, expiresAt: { gt: new Date() },
    }, select: { profile: { select: { organizationId: true } } } });
    if (!session) throw new Error('Phiên trình duyệt không còn cho phép upload.');
    return session;
  }

  async load(sessionId: string, mediaIds: string[]) {
    const session = await this.session(sessionId);
    const selected = facebookMediaIdsSchema.parse(mediaIds);
    if (!selected.length) throw new Error('Chưa chọn file để upload.');
    const assets = await this.prisma.mediaAsset.findMany({ where: {
      id: { in: selected }, organizationId: session.profile.organizationId, status: 'READY',
      contentType: { in: [...REMOTE_UPLOAD_TYPES] }, sizeBytes: { gt: 0, lte: REMOTE_VIDEO_MAX_BYTES },
    } });
    if (assets.length !== selected.length) throw new Error('File không còn khả dụng hoặc không thuộc workspace.');
    // Bound the whole batch before reading any buffers; videos must not multiply memory use unchecked.
    if (assets.reduce((sum, asset) => sum + Number(asset.sizeBytes), 0) > REMOTE_UPLOAD_MAX_BYTES) {
      throw new Error('Tổng dung lượng mỗi lần upload không được vượt quá 100 MB.');
    }
    const files: PlatformMediaFile[] = [];
    for (const id of selected) {
      const asset = assets.find(item => item.id === id)!;
      const limit = asset.contentType === 'video/mp4' ? REMOTE_VIDEO_MAX_BYTES : FACEBOOK_IMAGE_MAX_BYTES;
      if (asset.sizeBytes <= 0 || asset.sizeBytes > limit) throw new Error('File vượt giới hạn dung lượng cho phép.');
      const buffer = Buffer.from(await this.objects.getBytes(asset.storageUri));
      if (buffer.length !== Number(asset.sizeBytes) || buffer.length > limit
        || remoteMediaContentType(buffer) !== asset.contentType
        || createHash('sha256').update(buffer).digest('hex') !== asset.checksum) {
        throw new Error('Dữ liệu file đã thay đổi hoặc không hợp lệ; chưa đưa vào trang.');
      }
      const extension = asset.contentType === 'image/jpeg' ? 'jpg' : asset.contentType.split('/')[1];
      files.push({ name: `${id}.${extension}`, mimeType: asset.contentType, buffer });
    }
    await this.session(sessionId);
    return files;
  }
}
