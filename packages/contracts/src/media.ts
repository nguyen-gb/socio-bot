import { z } from 'zod';

export const FACEBOOK_MAX_IMAGES = 10;
export const FACEBOOK_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const FACEBOOK_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
// Remote manual uploads only; campaign image limits remain unchanged.
export const REMOTE_VIDEO_MAX_BYTES = 25 * 1024 * 1024;
export const REMOTE_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
export const REMOTE_UPLOAD_TYPES = [...FACEBOOK_IMAGE_TYPES, 'video/mp4'] as const;

/** Container signature check, not a guarantee that a site's decoder supports the codec. */
export function remoteMediaContentType(bytes: Uint8Array): string | undefined {
  const image = imageContentType(bytes);
  if (image) return image;
  if (bytes.length < 24) return undefined;
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));
  const boxSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (ascii(4, 8) !== 'ftyp' || boxSize < 24 || boxSize > bytes.length || boxSize % 4 !== 0) return undefined;
  // Exclude other ISO-BMFF formats (HEIC, AVIF, QuickTime) even when renamed .mp4.
  if (!['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9', 'mp41', 'mp42', 'avc1', 'M4V ', 'MSNV', 'dash'].includes(ascii(8, 12))) return undefined;
  return 'video/mp4';
}
export const facebookMediaIdsSchema = z.array(z.uuid()).max(FACEBOOK_MAX_IMAGES)
  .refine(ids => new Set(ids).size === ids.length, 'Không chọn ảnh trùng lặp').default([]);

export function imageContentType(bytes: Uint8Array): string | undefined {
  if (bytes.length < 12) return undefined;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) return 'image/png';
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}
