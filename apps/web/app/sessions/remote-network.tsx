'use client';

import { Alert, Button, Checkbox, Drawer, Input, Select, Space, Table, Tabs, Typography } from 'antd';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';

interface RequestRow {
  id: string; url: string; method: string; resourceType: string; status?: number;
  duration?: number; size?: number; ended?: boolean; error?: string; fromCache?: boolean;
}
interface Detail {
  requestId: string; url?: string; requestHeaders?: Record<string, string>; responseHeaders?: Record<string, string>;
  postData?: string; postDataNotice?: string; body?: string; bodyNotice?: string; error?: string;
}
export interface RemoteNetworkHandle { receive(message: unknown): void; reset(): void }

const display = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2);
function Content({ value, notice }: { value?: unknown; notice?: string }) {
  return <>{notice ? <Typography.Paragraph type="secondary">{notice}</Typography.Paragraph> : null}
    <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 300, overflow: 'auto', userSelect: 'text', fontSize: 12 }}>{value === undefined ? 'Không có dữ liệu.' : display(value)}</pre></>;
}

export const RemoteNetworkPanel = forwardRef<RemoteNetworkHandle, {
  open: boolean; connected: boolean; tabId?: string; onClose(): void;
  send(command: object): void; container(): HTMLElement;
}>(function RemoteNetworkPanel({ open, connected, tabId, onClose, send, container }, ref) {
  const [rows, setRows] = useState<RequestRow[]>([]);
  const [recording, setRecording] = useState(false);
  const [filter, setFilter] = useState('');
  const [kind, setKind] = useState('all');
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<Detail>();
  const selectedRef = useRef<string | undefined>(undefined);
  const pendingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reset = () => { setRows([]); setRecording(false); setSelected(undefined); selectedRef.current = undefined; setDetail(undefined); clearTimeout(pendingTimer.current); };
  useImperativeHandle(ref, () => ({ reset, receive(raw) {
    const message = raw as { type: string; tabId: string; entries?: RequestRow[]; recording?: boolean } & Detail;
    if (!open || message.tabId !== tabId) return;
    if (message.type === 'networkState') {
      setRows(message.entries ?? []); setRecording(message.recording === true);
      if (!message.recording) { setSelected(undefined); selectedRef.current = undefined; setDetail(undefined); clearTimeout(pendingTimer.current); }
    }
    if (message.type === 'networkDetail' && selectedRef.current === message.requestId) {
      clearTimeout(pendingTimer.current); setDetail(message);
    }
  } }), [open, tabId]);
  useEffect(() => {
    reset();
    if (!open || !connected || !tabId) return;
    send({ type: 'network', action: 'start' });
    const heartbeat = setInterval(() => send({ type: 'network', action: 'state' }), 15_000);
    return () => { clearInterval(heartbeat); clearTimeout(pendingTimer.current); send({ type: 'network', action: 'stop' }); };
  }, [open, connected, tabId, send]);
  const inspect = (id: string) => {
    selectedRef.current = id; setSelected(id); setDetail(undefined);
    clearTimeout(pendingTimer.current);
    pendingTimer.current = setTimeout(() => setDetail({ requestId: id, error: 'Không nhận được chi tiết. Hãy chọn lại request hoặc bật ghi lại.' }), 5000);
    send({ type: 'networkDetail', requestId: id });
  };
  const visible = rows.filter(row => `${row.method} ${row.url}`.toLowerCase().includes(filter.toLowerCase())
    && (kind === 'all' || (kind === 'api' ? ['Fetch', 'XHR'].includes(row.resourceType) : row.resourceType === kind))
    && (!errorsOnly || row.error || (row.status ?? 0) >= 400));
  return <Drawer open={open} onClose={onClose} title="Network · Tab đang mở" placement="bottom" size="72vh"
    mask={false} getContainer={container} styles={{ body: { padding: 16 } }}
    extra={<Button disabled={!connected} onClick={() => send({ type: 'navigation', action: 'reload' })}>Tải lại trang</Button>}>
    <Space orientation="vertical" size={12} style={{ width: '100%' }}>
      <Typography.Text type="secondary">Mở bảng trước khi thao tác hoặc tải lại trang. Giữ 150 request gần nhất; đổi tab hoặc đóng bảng sẽ xóa bản ghi. Không bao gồm frame WebSocket hay request của worker/iframe chạy trong tiến trình riêng.</Typography.Text>
      <Alert type="warning" showIcon title="Headers, payload và response có thể chứa token hoặc dữ liệu cá nhân. Không chia sẻ khi chưa che thông tin nhạy cảm." />
      <Space wrap>
        <Button disabled={!connected} onClick={() => send({ type: 'network', action: recording ? 'stop' : 'start' })}>{recording ? 'Dừng ghi & xóa' : 'Bắt đầu ghi'}</Button>
        <Button disabled={!connected || !recording} onClick={() => { setSelected(undefined); selectedRef.current = undefined; setDetail(undefined); send({ type: 'network', action: 'clear' }); }}>Xóa danh sách</Button>
        <Input aria-label="Lọc URL request" placeholder="Lọc URL / method" value={filter} onChange={event => setFilter(event.target.value)} style={{ width: 240 }} allowClear />
        <Select aria-label="Loại request" value={kind} onChange={setKind} style={{ width: 140 }} options={[
          { value: 'all', label: 'Tất cả' }, { value: 'api', label: 'Fetch / XHR' }, { value: 'Document', label: 'Document' },
          { value: 'Script', label: 'Script' }, { value: 'Image', label: 'Ảnh' }, { value: 'Media', label: 'Media' },
        ]} />
        <Checkbox checked={errorsOnly} onChange={event => setErrorsOnly(event.target.checked)}>Chỉ lỗi</Checkbox>
        <Typography.Text type="secondary">{visible.length}/{rows.length} · {recording ? 'Đang ghi' : 'Đã dừng'}</Typography.Text>
      </Space>
      <Table<RequestRow> size="small" rowKey="id" dataSource={visible} pagination={false} scroll={{ x: 880, y: 220 }}
        locale={{ emptyText: 'Chưa có request. Bật ghi, sau đó thao tác trên trang hoặc tải lại trang.' }}
        onRow={row => ({ onClick: () => inspect(row.id), style: { cursor: 'pointer', background: row.id === selected ? '#e6f4ff' : undefined } })}
        columns={[
          { title: 'Method', dataIndex: 'method', width: 80 },
          { title: 'URL', dataIndex: 'url', ellipsis: true, render: (url: string, row) => <Button type="link" size="small" title={url} style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', display: 'block', textAlign: 'left' }} onClick={event => { event.stopPropagation(); inspect(row.id); }}>{url}</Button> },
          { title: 'Status', width: 100, render: (_, row) => row.error ? <span title={row.error} style={{ color: '#cf1322' }}>Failed</span> : row.status ?? 'Pending' },
          { title: 'Loại', dataIndex: 'resourceType', width: 90 },
          { title: 'Thời gian', width: 100, render: (_, row) => row.duration === undefined ? '—' : `${Math.round(row.duration)} ms` },
          { title: 'Dung lượng', width: 110, render: (_, row) => row.fromCache ? 'Cache / SW' : row.size === undefined ? '—' : `${(row.size / 1024).toFixed(1)} KB` },
        ]} />
      {selected ? <section aria-label="Chi tiết request">
        <Space wrap><Typography.Text strong>Chi tiết request</Typography.Text><Button size="small" disabled={!connected || !recording} onClick={() => inspect(selected)}>Tải lại chi tiết</Button></Space>
        {!detail ? <Typography.Paragraph>Đang đọc…</Typography.Paragraph> : detail.error ? <Alert type="info" title={detail.error} /> : <>
          <Typography.Paragraph copyable style={{ overflowWrap: 'anywhere', marginTop: 8 }}>{detail.url}</Typography.Paragraph>
          <Tabs items={[
            { key: 'request', label: 'Request headers', children: <Content value={detail.requestHeaders} notice="Headers do Chrome cung cấp; giới hạn 100 trường / 16 KB. Đây không phải bản raw đầy đủ của cookie hoặc header phát sinh ở tầng mạng." /> },
            { key: 'response', label: 'Response headers', children: <Content value={detail.responseHeaders} /> },
            { key: 'payload', label: 'Payload', children: <Content value={detail.postData} notice={detail.postDataNotice} /> },
            { key: 'body', label: 'Response', children: <Content value={detail.body} notice={detail.bodyNotice} /> },
          ]} />
        </>}
      </section> : null}
    </Space>
  </Drawer>;
});
