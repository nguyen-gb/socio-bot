'use client';

import { Alert, Button, Modal, Space, Typography } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { REMOTE_UPLOAD_ACCEPT, remoteUploadError } from './remote-upload-validation';

export interface RemoteChooser { chooserId: string; tabId: string; multiple: boolean }

export function RemoteImageUpload({ chooser, send, onCancel, container }: {
  chooser: RemoteChooser;
  send: (command: object) => boolean;
  onCancel: () => void;
  container: () => HTMLElement;
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const alive = useRef(true);
  const controller = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const uploaded = useRef(new Map<File, string>());
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; controller.current?.abort(); };
  }, []);

  const upload = async () => {
    if (inFlight.current || !files.length) return;
    inFlight.current = true;
    setBusy(true); setError('');
    controller.current = new AbortController();
    const timeout = setTimeout(() => controller.current?.abort(), 120_000);
    try {
      const ids: string[] = [];
      // Transfer sequentially over HTTP, not the input/screencast WebSocket.
      for (const file of files) {
        let id = uploaded.current.get(file);
        if (!id) {
          const body = new FormData(); body.append('file', file);
          const response = await fetch('/api/media', { method: 'POST', body, signal: controller.current.signal });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok || typeof payload.id !== 'string') throw new Error(
            typeof payload.message === 'string' ? payload.message : 'Không tải được file. Kiểm tra kết nối, quyền upload và giới hạn dung lượng của server.');
          id = payload.id as string;
          uploaded.current.set(file, id);
        }
        ids.push(id);
      }
      if (!alive.current) return;
      if (!send({ type: 'uploadImages', chooserId: chooser.chooserId, tabId: chooser.tabId, mediaIds: ids })) {
        throw new Error('Đã mất kết nối với trình duyệt. Hãy kết nối lại rồi chọn ảnh/video trên trang.');
      }
      // The server acknowledgement closes this dialog; uploading is not posting.
    } catch (caught) {
      if (alive.current) {
        setError(caught instanceof Error && caught.name !== 'AbortError' ? caught.message : 'Upload quá thời gian chờ. Hãy kiểm tra kết nối và thử lại.');
        setBusy(false); inFlight.current = false;
      }
    } finally { clearTimeout(timeout); }
  };

  return <Modal open title="Chọn ảnh hoặc video từ máy của bạn" getContainer={container} onCancel={onCancel}
    mask={{ closable: false }} footer={<Space>
      <Button onClick={onCancel}>Hủy</Button>
      <Button type="primary" loading={busy} disabled={!files.length} onClick={() => void upload()}>
        {busy ? 'Đang upload…' : 'Upload'}
      </Button>
    </Space>}>
    <Space orientation="vertical" size={16} style={{ width: '100%' }}>
      <Typography.Paragraph style={{ margin: 0 }}>
        JPG, PNG, WebP: tối đa 10 MB/ảnh. MP4: tối đa 25 MB/video.
        {' '}{chooser.multiple ? 'Tối đa 10 file/lần, tổng 100 MB.' : 'Tối đa 1 file/lần.'}
        {' '}Trang đích phải hỗ trợ loại file bạn chọn. File được lưu trong thư viện workspace.
        Sau khi file xuất hiện trên trang, bạn tự bấm Đăng/Gửi nếu cần.
      </Typography.Paragraph>
      <input type="file" aria-label="Chọn ảnh hoặc video trên máy" accept={REMOTE_UPLOAD_ACCEPT}
        multiple={chooser.multiple} disabled={busy} style={{ maxWidth: '100%' }} onChange={event => {
          const selected = Array.from(event.target.files ?? []);
          const validationError = remoteUploadError(selected, chooser.multiple);
          setFiles(validationError ? [] : selected);
          setError(validationError);
        }} />
      {files.length ? <Typography.Text type="secondary">Đã chọn {files.length} file.</Typography.Text> : null}
      {error ? <Alert type="error" showIcon title={error} /> : null}
    </Space>
  </Modal>;
}
