'use client';

import { Alert, Button, Checkbox, Input, Popover, Select, Space, Tabs, Tag, Tooltip, Typography } from 'antd';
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
  return <>
    {notice ? <Typography.Paragraph type="secondary" style={{ marginBottom: 8, fontSize: 12 }}>{notice}</Typography.Paragraph> : null}
    <pre className="network-code" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 280, overflow: 'auto', userSelect: 'text', fontSize: 12, margin: 0 }}>
      {value === undefined ? 'Không có dữ liệu.' : display(value)}
    </pre>
  </>;
}

function statusMeta(row: RequestRow): { label: string; className: string; title?: string } {
  if (row.error) return { label: 'Failed', className: 'network-status is-error', title: row.error };
  if (row.status === undefined) return { label: 'Pending', className: 'network-status is-pending' };
  if (row.status >= 400) return { label: String(row.status), className: 'network-status is-error' };
  if (row.status >= 300) return { label: String(row.status), className: 'network-status is-redirect' };
  return { label: String(row.status), className: 'network-status is-ok' };
}

export const RemoteNetworkPanel = forwardRef<RemoteNetworkHandle, {
  open: boolean;
  connected: boolean;
  tabId?: string;
  dock?: 'right' | 'bottom';
  collapsed?: boolean;
  canDockRight?: boolean;
  onClose(): void;
  onDockChange?: (dock: 'right' | 'bottom') => void;
  onCollapsedChange?: (collapsed: boolean) => void;
  send(command: object): void;
  container(): HTMLElement;
}>(function RemoteNetworkPanel({
  open,
  connected,
  tabId,
  dock = 'bottom',
  collapsed = false,
  canDockRight = true,
  onClose,
  onDockChange,
  onCollapsedChange,
  send,
  container,
}, ref) {
  const [rows, setRows] = useState<RequestRow[]>([]);
  const [recording, setRecording] = useState(false);
  const [filter, setFilter] = useState('');
  const [kind, setKind] = useState('all');
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<Detail>();
  const selectedRef = useRef<string | undefined>(undefined);
  const pendingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearSelection = () => {
    setSelected(undefined);
    selectedRef.current = undefined;
    setDetail(undefined);
    clearTimeout(pendingTimer.current);
  };

  const reset = () => {
    setRows([]);
    setRecording(false);
    clearSelection();
  };

  useImperativeHandle(ref, () => ({ reset, receive(raw) {
    const message = raw as { type: string; tabId: string; entries?: RequestRow[]; recording?: boolean } & Detail;
    if (!open || message.tabId !== tabId) return;
    if (message.type === 'networkState') {
      setRows(message.entries ?? []); setRecording(message.recording === true);
      if (!message.recording) clearSelection();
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

  if (!open) return null;

  const inspect = (id: string) => {
    selectedRef.current = id; setSelected(id); setDetail(undefined);
    clearTimeout(pendingTimer.current);
    pendingTimer.current = setTimeout(() => setDetail({ requestId: id, error: 'Không nhận được chi tiết. Hãy chọn lại request hoặc bật ghi lại.' }), 5000);
    send({ type: 'networkDetail', requestId: id });
  };

  const visible = rows.filter(row => `${row.method} ${row.url}`.toLowerCase().includes(filter.toLowerCase())
    && (kind === 'all' || (kind === 'api' ? ['Fetch', 'XHR'].includes(row.resourceType) : row.resourceType === kind))
    && (!errorsOnly || row.error || (row.status ?? 0) >= 400));
  const errorCount = rows.filter(row => row.error || (row.status ?? 0) >= 400).length;
  const selectedRow = selected ? rows.find(row => row.id === selected) : undefined;
  const selectedStatus = selectedRow ? statusMeta(selectedRow) : undefined;

  const clearRows = () => {
    clearSelection();
    send({ type: 'network', action: 'clear' });
  };

  if (collapsed) {
    return (
      <aside className="network-panel is-collapsed" aria-label="Network · Tab đang mở" style={{ background: '#fff', borderTop: '1px solid #e4e7e1' }}>
        <div className="network-collapsed-bar">
          <div className="network-title-group">
            <span className={`network-dot ${recording ? 'is-recording' : 'is-stopped'}`} aria-hidden="true" />
            <span className="network-title">Network · Tab đang mở</span>
            <Tag>{rows.length} request</Tag>
            {errorCount > 0 ? <Tag color="red">{errorCount} lỗi</Tag> : null}
          </div>
          <Space size={6} wrap>
            <Button size="small" disabled={!connected} onClick={() => send({ type: 'network', action: recording ? 'stop' : 'start' })}>
              {recording ? 'Dừng ghi' : 'Bắt đầu ghi'}
            </Button>
            <Button size="small" disabled={!connected || !recording} onClick={clearRows}>Xóa</Button>
            <Button size="small" type="primary" onClick={() => onCollapsedChange?.(false)}>Mở rộng</Button>
            <Button size="small" type="text" aria-label="Close" onClick={onClose}>✕</Button>
          </Space>
        </div>
      </aside>
    );
  }

  const infoContent = (
    <div style={{ maxWidth: 340 }}>
      <Typography.Paragraph style={{ marginBottom: 8, fontSize: 12 }}>
        Mở bảng trước khi thao tác hoặc tải lại trang. Giữ 150 request gần nhất; đổi tab hoặc đóng bảng sẽ xóa bản ghi. Không bao gồm frame WebSocket hay request của worker/iframe chạy trong tiến trình riêng.
      </Typography.Paragraph>
      <Alert type="warning" showIcon title="Headers, payload và response có thể chứa token hoặc dữ liệu cá nhân. Không chia sẻ khi chưa che thông tin nhạy cảm." />
    </div>
  );

  const showSplit = Boolean(selected);
  const bodyClass = `network-body${showSplit ? (dock === 'bottom' ? ' is-split-horizontal' : ' is-split-vertical') : ''}`;

  return (
    <aside className={`network-panel is-dock-${dock}`} aria-label="Network · Tab đang mở" style={{ background: '#fff' }}>
      <div className="network-panel-inner" style={{ display: 'flex', flexDirection: 'column', height: '100%', background: '#fff' }}>
        <div className="network-header">
          <div className="network-title-group">
            <span className={`network-dot ${recording ? 'is-recording' : 'is-stopped'}`} aria-hidden="true" />
            <span className="network-title">Network · Tab đang mở</span>
            <Typography.Text type="secondary" className="network-count">
              {visible.length}/{rows.length} · {recording ? 'Đang ghi' : 'Đã dừng'}
            </Typography.Text>
            {errorCount > 0 ? <Tag color="red">{errorCount} lỗi</Tag> : null}
          </div>
          <Space size={6} wrap className="network-header-actions">
            <Tooltip title={recording ? 'Dừng ghi & xóa bản ghi hiện tại' : 'Bắt đầu ghi request'} getPopupContainer={container}>
              <Button size="small" disabled={!connected} onClick={() => send({ type: 'network', action: recording ? 'stop' : 'start' })}>
                {recording ? 'Dừng ghi' : 'Bắt đầu ghi'}
              </Button>
            </Tooltip>
            <Tooltip title="Xóa danh sách request" getPopupContainer={container}>
              <Button size="small" disabled={!connected || !recording} onClick={clearRows}>Xóa</Button>
            </Tooltip>
            <Tooltip title="Tải lại trang đang mở" getPopupContainer={container}>
              <Button size="small" disabled={!connected} onClick={() => send({ type: 'navigation', action: 'reload' })}>Tải lại</Button>
            </Tooltip>
            <Popover trigger="click" placement="bottomRight" content={infoContent} getPopupContainer={container}>
              <Button size="small">Lưu ý</Button>
            </Popover>
            {onDockChange && canDockRight ? (
              <Tooltip title={dock === 'right' ? 'Gắn bên dưới' : 'Gắn bên phải'} getPopupContainer={container}>
                <Button size="small" onClick={() => onDockChange(dock === 'right' ? 'bottom' : 'right')}>
                  {dock === 'right' ? 'Xuống dưới' : 'Sang phải'}
                </Button>
              </Tooltip>
            ) : null}
            {onCollapsedChange ? (
              <Tooltip title="Thu gọn (vẫn tiếp tục ghi)" getPopupContainer={container}>
                <Button size="small" onClick={() => onCollapsedChange(true)}>Thu gọn</Button>
              </Tooltip>
            ) : null}
            <Button size="small" type="text" aria-label="Close" onClick={onClose}>✕</Button>
          </Space>
        </div>

        <div className="network-filters">
          <Input
            size="small"
            aria-label="Lọc URL request"
            placeholder="Lọc URL / method"
            value={filter}
            onChange={event => setFilter(event.target.value)}
            style={{ flex: '1 1 180px', minWidth: 140 }}
            allowClear
          />
          <Select
            size="small"
            aria-label="Loại request"
            value={kind}
            onChange={setKind}
            getPopupContainer={container}
            style={{ width: 128 }}
            options={[
              { value: 'all', label: 'Tất cả' }, { value: 'api', label: 'Fetch / XHR' }, { value: 'Document', label: 'Document' },
              { value: 'Script', label: 'Script' }, { value: 'Image', label: 'Ảnh' }, { value: 'Media', label: 'Media' },
            ]}
          />
          <Checkbox checked={errorsOnly} onChange={event => setErrorsOnly(event.target.checked)}>Chỉ lỗi</Checkbox>
        </div>

        <div className={bodyClass}>
          <div className="network-list-pane">
            <div className="network-table-scroll">
              <table className="network-table">
                <thead>
                  <tr>
                    <th className="col-method">Method</th>
                    <th className="col-url">URL</th>
                    <th className="col-status">Status</th>
                    <th className="col-type">Loại</th>
                    <th className="col-duration">Thời gian</th>
                    {dock === 'bottom' ? <th className="col-size">Dung lượng</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {visible.length === 0 ? (
                    <tr>
                      <td colSpan={dock === 'bottom' ? 6 : 5} className="network-empty">
                        Chưa có request. Bật ghi, sau đó thao tác trên trang hoặc tải lại trang.
                      </td>
                    </tr>
                  ) : visible.map(row => {
                    const status = statusMeta(row);
                    return (
                      <tr
                        key={row.id}
                        className={row.id === selected ? 'is-selected' : undefined}
                        onClick={() => inspect(row.id)}
                      >
                        <td className="col-method"><span className="network-method">{row.method}</span></td>
                        <td className="col-url">
                          <button
                            type="button"
                            className="network-url-btn"
                            title={row.url}
                            onClick={event => { event.stopPropagation(); inspect(row.id); }}
                          >
                            {row.url}
                          </button>
                        </td>
                        <td className="col-status"><span title={status.title} className={status.className}>{status.label}</span></td>
                        <td className="col-type">{row.resourceType}</td>
                        <td className="col-duration">{row.duration === undefined ? '—' : `${Math.round(row.duration)} ms`}</td>
                        {dock === 'bottom' ? (
                          <td className="col-size">{row.fromCache ? 'Cache / SW' : row.size === undefined ? '—' : `${(row.size / 1024).toFixed(1)} KB`}</td>
                        ) : null}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {selected ? (
            <section className="network-detail-pane" aria-label="Chi tiết request">
              <div className="network-detail-header">
                <Space size={6} wrap>
                  {selectedRow ? <Tag>{selectedRow.method}</Tag> : null}
                  {selectedStatus ? <span className={selectedStatus.className} title={selectedStatus.title}>{selectedStatus.label}</span> : null}
                  <Typography.Text strong style={{ fontSize: 12 }}>Chi tiết request</Typography.Text>
                  <Button size="small" disabled={!connected || !recording} onClick={() => inspect(selected)}>Tải lại chi tiết</Button>
                </Space>
                <Button size="small" type="text" aria-label="Đóng chi tiết" onClick={clearSelection}>✕</Button>
              </div>
              {!detail ? (
                <Typography.Paragraph style={{ margin: '8px 0', fontSize: 12 }}>Đang đọc…</Typography.Paragraph>
              ) : detail.error ? (
                <Alert type="info" title={detail.error} style={{ marginTop: 8 }} />
              ) : (
                <div className="network-detail-content">
                  <Typography.Paragraph copyable style={{ overflowWrap: 'anywhere', margin: '6px 0 8px', fontSize: 12 }}>
                    {detail.url}
                  </Typography.Paragraph>
                  <Tabs
                    size="small"
                    items={[
                      { key: 'request', label: 'Request headers', children: <Content value={detail.requestHeaders} notice="Headers do Chrome cung cấp; giới hạn 100 trường / 16 KB. Đây không phải bản raw đầy đủ của cookie hoặc header phát sinh ở tầng mạng." /> },
                      { key: 'response', label: 'Response headers', children: <Content value={detail.responseHeaders} /> },
                      { key: 'payload', label: 'Payload', children: <Content value={detail.postData} notice={detail.postDataNotice} /> },
                      { key: 'body', label: 'Response', children: <Content value={detail.body} notice={detail.bodyNotice} /> },
                    ]}
                  />
                </div>
              )}
            </section>
          ) : null}
        </div>
      </div>
    </aside>
  );
});
