const MB = 1024 * 1024;
export const REMOTE_UPLOAD_ACCEPT = 'image/jpeg,image/png,image/webp,video/mp4,.mp4';

export function remoteUploadError(files: readonly { type: string; size: number }[], multiple: boolean): string {
  if (files.length > (multiple ? 10 : 1)) return `Chỉ chọn tối đa ${multiple ? 10 : 1} file mỗi lần.`;
  if (files.some(file => !['image/jpeg', 'image/png', 'image/webp', 'video/mp4'].includes(file.type))) {
    return 'Chỉ hỗ trợ ảnh JPG/PNG/WebP và video MP4.';
  }
  if (files.some(file => file.size <= 0 || file.size > (file.type === 'video/mp4' ? 25 : 10) * MB)) {
    return 'File phải có dữ liệu, tối đa 10 MB/ảnh hoặc 25 MB/video.';
  }
  if (files.reduce((sum, file) => sum + file.size, 0) > 100 * MB) return 'Tổng dung lượng mỗi lần upload không được vượt quá 100 MB.';
  return '';
}
