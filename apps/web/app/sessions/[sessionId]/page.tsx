'use client';

import { useQuery } from '@tanstack/react-query';
import { Button, Card, Flex, Input, Space, Spin, Tag, Tooltip, Typography } from 'antd';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';

import { Icon } from '../../ui';
import { StatusTag } from '../../admin-ui';
import { RemoteViewport, sendRemoteText } from '../remote-viewport';
import { RemoteFrame, type RemoteFrameHandle } from '../remote-frame';
import { SessionRenewalPrompt } from '../session-renewal-prompt';
import { RemoteImageUpload, type RemoteChooser } from '../remote-image-upload';
import { RemoteNetworkPanel, type RemoteNetworkHandle } from '../remote-network';
import { useToast, useToastError, useToastNotice } from '../../toast';

interface LoginSession {
  id: string;
  status: string;
  expiresAt: string;
  accessUrl: string | null;
  accessProtocol: string | null;
  accessExpiresAt: string | null;
  lastError?: string | null;
  renewalAvailable?: boolean;
}

interface FrameMessage {
  type: 'frame';
  data: string;
  width: number;
  height: number;
  inputWidth?: number;
  inputHeight?: number;
  tabId?: string;
}
interface BrowserState { type: 'browserState'; activeTabId: string; tabs: Array<{ id: string; title: string; url: string }>; canGoBack: boolean; canGoForward: boolean }
interface ClipboardMessage { type: 'clipboard'; action: 'copy' | 'cut'; text: string }

async function getSession(id: string): Promise<LoginSession> {
  const response = await fetch(`/api/login-sessions/${encodeURIComponent(id)}`, {
    cache: 'no-store',
  });
  if (response.status === 401) {
    window.location.assign('/login');
    throw new Error('Bạn cần đăng nhập lại');
  }
  const payload = (await response.json().catch(() => ({}))) as LoginSession & {
    message?: string;
  };
  if (!response.ok) throw new Error(payload.message ?? 'Không thể tải phiên browser');
  return payload;
}

export default function LoginSessionPage() {
  const params = useParams<{ sessionId: string }>();
  const router = useRouter();
  const socketRef = useRef<WebSocket | null>(null);
  const latestAccessUrl = useRef<string | null>(null);
  const latestAccessProtocol = useRef<string | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const [frame, setFrame] = useState(false);
  const frameView = useRef<RemoteFrameHandle>(null);
  const frameReady = useCallback(() => setFrame(true), []);
  const [frameInputSize, setFrameInputSize] = useState<{ width: number; height: number }>();
  const [connection, setConnection] = useState('waiting');
  const [text, setText] = useState('');
  const setActionError = useToastError();
  const toast = useToast();
  const [closing, setClosing] = useState(false);
  const [closeRequested, setCloseRequested] = useState(false);
  const closeRequestedRef = useRef(false);
  useEffect(() => { closeRequestedRef.current = false; setCloseRequested(false); }, [params.sessionId]);
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const [browserState, setBrowserState] = useState<BrowserState>();
  const [address, setAddress] = useState('');
  const addressFocused = useRef(false);
  const activeTab = useRef<string | undefined>(undefined);
  const shell = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [fileChooser, setFileChooser] = useState<RemoteChooser>();
  const [networkOpen, setNetworkOpen] = useState(false);
  const [networkDock, setNetworkDock] = useState<'right' | 'bottom'>('right');
  const [networkCollapsed, setNetworkCollapsed] = useState(false);
  const [networkWidth, setNetworkWidth] = useState(460);
  const [networkHeight, setNetworkHeight] = useState(340);
  const [narrowScreen, setNarrowScreen] = useState(false);
  const [resizingNetwork, setResizingNetwork] = useState(false);
  const networkView = useRef<RemoteNetworkHandle>(null);
  const effectiveDock: 'right' | 'bottom' = narrowScreen ? 'bottom' : networkDock;
  const openNetwork = useCallback(() => {
    setNetworkOpen(true);
    setNetworkCollapsed(false);
  }, []);
  const toggleNetwork = useCallback(() => {
    setNetworkOpen(open => {
      if (!open) {
        setNetworkCollapsed(false);
        return true;
      }
      if (networkCollapsed) {
        setNetworkCollapsed(false);
        return true;
      }
      return false;
    });
  }, [networkCollapsed]);
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem('socio:network-dock');
      if (saved === 'right' || saved === 'bottom') setNetworkDock(saved);
    } catch { /* Storage can be unavailable in restricted contexts. */ }
  }, []);
  const handleNetworkDockChange = useCallback((nextDock: 'right' | 'bottom') => {
    setNetworkDock(nextDock);
    try { window.localStorage.setItem('socio:network-dock', nextDock); }
    catch { /* Ignore persistence failure. */ }
  }, []);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 1099px)');
    const sync = () => setNarrowScreen(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  useEffect(() => {
    const changed = () => setFullscreen(document.fullscreenElement === shell.current);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);
  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement === shell.current) await document.exitFullscreen();
      else await shell.current?.requestFullscreen();
    } catch { setActionError('Trình duyệt không cho phép toàn màn hình. Hãy thử mở trang trong Chrome/Edge.'); }
  };

  const session = useQuery({
    queryKey: ['login-session', params.sessionId],
    queryFn: () => getSession(params.sessionId),
    refetchInterval: (query) =>
      ['AUTHENTICATED', 'CLOSED', 'EXPIRED', 'CRASHED'].includes(
        query.state.data?.status ?? '',
      )
        ? false
        : 2_000,
  });

  latestAccessUrl.current = session.data?.accessUrl ?? null;
  latestAccessProtocol.current = session.data?.accessProtocol ?? null;
  const terminal = ['AUTHENTICATED', 'CLOSED', 'EXPIRED', 'CRASHED'].includes(session.data?.status ?? '');
  const stopping = closeRequested || closing || session.data?.status === 'CLOSING';
  useEffect(() => {
    if (terminal || stopping) toast.dismiss('browser-connection-error');
  }, [terminal, stopping, toast]);
  useToastNotice(session.error?.message ?? session.data?.lastError, 'browser-session-error', 'error', !session.isFetching);
  useToastNotice(terminal ? 'Phiên browser đã kết thúc. Bạn có thể mở phiên mới từ Profiles.' : undefined, 'browser-session-ended', 'info');
  const canConnect = Boolean(session.data?.accessUrl && session.data?.accessProtocol) && !terminal && !stopping;
  useToastNotice(!terminal && !stopping && ['error', 'disconnected'].includes(connection)
    ? 'Mất kết nối màn hình browser. Hệ thống sẽ thử kết nối lại.' : undefined,
    'browser-connection-error', 'error', terminal || stopping || connection === 'connected');

  useEffect(() => {
    if (!canConnect) return;
    const accessUrl = latestAccessUrl.current;
    const accessProtocol = latestAccessProtocol.current;
    if (!accessUrl || !accessProtocol) return;

    let disposed = false;
    const socket = new WebSocket(accessUrl, accessProtocol);
    socketRef.current = socket;
    setConnection('connecting');
    socket.onopen = () => { if (!disposed && !closeRequestedRef.current) setConnection('connected'); };
    socket.onmessage = (event) => {
      if (disposed || closeRequestedRef.current) return;
      try {
        const payload = JSON.parse(String(event.data)) as FrameMessage | BrowserState | ClipboardMessage | { type: string; activeTabId?: string; message?: string };
        if (payload.type === 'networkState' || payload.type === 'networkDetail') networkView.current?.receive(payload);
        if (payload.type === 'fileChooser') {
          const chooser = payload as unknown as RemoteChooser;
          setFileChooser(previous => previous?.chooserId === chooser.chooserId ? previous : chooser);
        }
        if (payload.type === 'fileChooserClosed') {
          const closed = payload as unknown as { chooserId: string };
          setFileChooser(previous => previous?.chooserId === closed.chooserId ? undefined : previous);
        }
        if (payload.type === 'fileUploadResult') {
          const result = payload as unknown as { chooserId: string; ok: boolean; message?: string };
          setFileChooser(previous => previous?.chooserId === result.chooserId ? undefined : previous);
          if (result.ok) toast.success('Đã đưa file vào trang. Hãy kiểm tra trước khi bấm Đăng/Gửi.');
          else toast.error(result.message ?? 'Không thể đưa file vào trang. Hãy chọn file lại.');
        }
        if (payload.type === 'tabChanging') {
          setFileChooser(undefined);
          activeTab.current = payload.activeTabId; frameView.current?.clear(); setFrame(false); setFrameInputSize(undefined);
        }
        if (payload.type === 'browserState') {
          const state = payload as BrowserState;
          if (activeTab.current && activeTab.current !== state.activeTabId) { frameView.current?.clear(); setFrame(false); }
          activeTab.current = state.activeTabId;
          setBrowserState(state);
          if (!addressFocused.current) setAddress(state.tabs.find(tab => tab.id === state.activeTabId)?.url ?? '');
        }
        if (payload.type === 'commandError') toast.error(payload.message ?? 'Thao tác remote thất bại', 'remote-command-error');
        if (payload.type === 'clipboard') {
          const clipboard = payload as ClipboardMessage;
          if (clipboard.text) {
            void navigator.clipboard.writeText(clipboard.text)
              .then(() => toast.success(clipboard.action === 'cut' ? 'Đã cắt nội dung vào clipboard.' : 'Đã sao chép nội dung vào clipboard.'))
              .catch(() => setActionError('Browser không cho phép ghi clipboard. Hãy cấp quyền clipboard cho trang Socio.'));
          } else {
            toast.info('Không có văn bản nào đang được chọn trong trình duyệt từ xa.');
          }
        }
        if (payload.type === 'frame') {
          const incoming = payload as FrameMessage;
          if (!incoming.tabId || !activeTab.current || incoming.tabId === activeTab.current) {
            activeTab.current = incoming.tabId ?? activeTab.current;
            if (incoming.inputWidth && incoming.inputHeight) {
              const width = incoming.inputWidth, height = incoming.inputHeight;
              setFrameInputSize(previous => previous?.width === width && previous.height === height ? previous : { width, height });
            }
            frameView.current?.push(incoming.data);
          }
        }
      } catch {
        setConnection('error');
      }
    };
    socket.onerror = () => { if (!disposed && !closeRequestedRef.current) setConnection('reconnecting'); };
    socket.onclose = (event) => {
      networkView.current?.reset();
      setFileChooser(undefined);
      if (socketRef.current === socket) socketRef.current = null;
      if (disposed) return;
      if (closeRequestedRef.current || (event.code === 1000 && event.reason === 'Session closed')) {
        closeRequestedRef.current = true;
        setCloseRequested(true);
        setConnection('closed');
        void session.refetch();
        return;
      }
      // The socket can disappear before polling observes a close requested
      // from Profiles/another screen. Check status before warning/reconnecting.
      void session.refetch().then(result => {
        if (disposed || closeRequestedRef.current) return;
        if (['CLOSING', 'AUTHENTICATED', 'CLOSED', 'EXPIRED', 'CRASHED'].includes(result.data?.status ?? '')) {
          setConnection('closed');
          return;
        }
        setConnection('disconnected');
        reconnectTimer.current = setTimeout(() => {
          if (!disposed && !closeRequestedRef.current) setConnectionAttempt(value => value + 1);
        }, 1_000);
      });
    };

    return () => {
      disposed = true;
      setFileChooser(undefined);
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
      socket.close();
      if (socketRef.current === socket) socketRef.current = null;
    };
  }, [canConnect, connectionAttempt, params.sessionId]);

  const send = useCallback((command: object) => {
    if (socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ ...command, targetTabId: activeTab.current }));
    }
  }, []);
  const control = (command: object) => {
    setActionError(undefined);
    if (socketRef.current?.readyState === WebSocket.OPEN) socketRef.current.send(JSON.stringify(command));
  };
  const connected = !terminal && !stopping && connection === 'connected';
  useEffect(() => {
    if (!connected) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.key !== 'F12') return;
      event.preventDefault(); event.stopPropagation(); toggleNetwork();
    };
    document.addEventListener('keydown', shortcut, true);
    return () => document.removeEventListener('keydown', shortcut, true);
  }, [connected, toggleNetwork]);

  const startNetworkResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    handle.setPointerCapture(pointerId);
    setResizingNetwork(true);
    const startX = event.clientX;
    const startY = event.clientY;
    const startWidth = networkWidth;
    const startHeight = networkHeight;
    const workspaceWidth = workspaceRef.current?.clientWidth ?? 1440;
    const maxRightWidth = Math.max(320, Math.min(760, Math.floor(workspaceWidth * 0.56)));

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      if (effectiveDock === 'right') {
        setNetworkWidth(Math.max(320, Math.min(maxRightWidth, startWidth + (startX - moveEvent.clientX))));
      } else {
        setNetworkHeight(Math.max(220, Math.min(620, startHeight + (startY - moveEvent.clientY))));
      }
    };

    const finish = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) return;
      setResizingNetwork(false);
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', finish);
      handle.removeEventListener('pointercancel', finish);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
  };
  const navigate = () => {
    const value = address.trim();
    if (!value) return;
    try {
      const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(value) ? value : `https://${value}`);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
      addressFocused.current = false;
      control({ type: 'navigate', url: url.href });
    } catch { setActionError('Nhập địa chỉ HTTP/HTTPS hợp lệ, không chứa username/password.'); }
  };

  const pasteClipboard = async () => {
    setActionError(undefined);
    try {
      if (!navigator.clipboard?.readText) throw new Error('Trình duyệt không hỗ trợ đọc clipboard trực tiếp. Hãy bấm vào màn hình remote rồi nhấn Ctrl+V.');
      const clipboardText = await navigator.clipboard.readText();
      if (!clipboardText) {
        toast.info('Clipboard không có nội dung văn bản.');
        return;
      }
      const result = sendRemoteText(send, clipboardText);
      if (result.truncated) toast.warning('Nội dung clipboard quá dài; đã dán 100.000 ký tự đầu tiên.');
      else toast.success('Đã dán nội dung vào trình duyệt từ xa.');
    } catch (error) {
      setActionError(error instanceof Error && error.message
        ? error.message
        : 'Không đọc được clipboard. Hãy cho phép quyền clipboard hoặc bấm vào màn hình remote rồi nhấn Ctrl+V.');
    }
  };

  const closeSession = async () => {
    closeRequestedRef.current = true;
    setCloseRequested(true);
    if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
    setClosing(true);
    setActionError(undefined);
    try {
      const response = await fetch(
        `/api/login-sessions/${encodeURIComponent(params.sessionId)}${session.data?.status === 'CLOSING' ? '?force=true' : ''}`,
        { method: 'DELETE' },
      );
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as {
          message?: string;
        };
        throw new Error(payload.message ?? 'Không thể đóng browser');
      }
      socketRef.current?.close();
      await session.refetch();
      toast.success('Đã yêu cầu đóng browser');
      setClosing(false);
    } catch (caught) {
      closeRequestedRef.current = false;
      setCloseRequested(false);
      setActionError(caught instanceof Error ? caught.message : String(caught));
      setClosing(false);
    }
  };


  const wideWithSideNetwork = networkOpen && !networkCollapsed && effectiveDock === 'right';
  const workspaceClassName = [
    'browser-workspace',
    networkOpen ? 'has-network' : '',
    networkOpen && networkCollapsed ? 'is-collapsed' : '',
    networkOpen && !networkCollapsed ? `is-dock-${effectiveDock}` : '',
    resizingNetwork ? 'is-resizing' : '',
  ].filter(Boolean).join(' ');
  const workspaceStyle = {
    '--network-width': `${networkWidth}px`,
    '--network-height': `${networkHeight}px`,
  } as CSSProperties;

  return (
    <main className={`session-page${wideWithSideNetwork ? ' has-network-side' : ''}`}>
      <Flex justify="space-between" align="center" wrap="wrap" gap={16}>
        <div>
          <Typography.Text className="eyebrow">PHIÊN TRÌNH DUYỆT</Typography.Text>
          <Typography.Title level={2}>Trình duyệt từ xa</Typography.Title>
          <Space wrap>
            {session.data?.status ? <StatusTag value={session.data.status} /> : <Tag>Đang tải</Tag>}
            <Tag color={connected ? 'green' : !stopping && connection === 'error' ? 'red' : 'default'}>
              {connectionLabel(terminal ? 'closed' : stopping ? 'closing' : connection)}
            </Tag>
            {session.data?.expiresAt ? (
              <Typography.Text type="secondary">
                Hết hạn {new Date(session.data.expiresAt).toLocaleTimeString('vi-VN')}
              </Typography.Text>
            ) : null}
          </Space>
        </div>
        <Space>
          <Button icon={<Icon name="back" />} onClick={() => router.push('/#accounts')}>Về Profiles</Button>
          <Button
            danger
            type="primary"
            aria-label={session.data?.status === 'CLOSING' ? 'Ép đóng browser' : 'Đóng browser'}
            loading={closing}
            onClick={() => void closeSession()}
            disabled={!session.data || terminal}
          >
            {session.data?.status === 'CLOSING' ? 'Ép đóng browser' : 'Đóng browser'}
          </Button>
        </Space>
      </Flex>


      <div ref={shell} className={`remote-shell${fullscreen ? ' is-fullscreen' : ''}`}>
      {connected && fileChooser ? <RemoteImageUpload key={fileChooser.chooserId} chooser={fileChooser}
        container={() => shell.current ?? document.body}
        onCancel={() => { control({ type: 'cancelFileChooser', chooserId: fileChooser.chooserId }); setFileChooser(undefined); }}
        send={command => {
          if (socketRef.current?.readyState !== WebSocket.OPEN || activeTab.current !== fileChooser.tabId) return false;
          socketRef.current.send(JSON.stringify(command)); return true;
        }} /> : null}
      {session.data ? <SessionRenewalPrompt
        key={`${params.sessionId}:${session.data.expiresAt}`}
        sessionId={params.sessionId}
        expiresAt={session.data.expiresAt}
        enabled={session.data.renewalAvailable === true && ['RUNNING', 'IDLE'].includes(session.data.status) && !stopping}
        container={() => shell.current ?? document.body}
        onRenewed={() => { void session.refetch(); }}
      /> : null}
      <Card className="browser-card" styles={{ body: { padding: 0 } }}>
        <div className="browser-tabs-bar">
          <div className="browser-tabs" role="tablist" aria-label="Các tab trình duyệt">
            {(browserState?.tabs ?? []).map(tab => <div className={`browser-tab${tab.id === browserState?.activeTabId ? ' is-active' : ''}`} key={tab.id}>
              <button role="tab" aria-selected={tab.id === browserState?.activeTabId} disabled={!connected} title={tab.url} onClick={() => control({ type: 'selectTab', tabId: tab.id })}><Icon name="open" size={14} /><span>{tab.title || (tab.url === 'about:blank' ? 'Tab mới' : tab.url)}</span></button>
              <button className="browser-tab-close" aria-label={`Đóng tab ${tab.title || 'Tab mới'}`} disabled={!connected} onClick={() => control({ type: 'closeTab', tabId: tab.id })}><Icon name="close" size={13} /></button>
            </div>)}
            {!browserState?.tabs.length ? <span className="browser-tabs-placeholder">Đang kết nối trình duyệt…</span> : null}
          </div>
          <Tooltip title="Mở tab mới"><Button type="text" aria-label="Mở tab mới" icon={<Icon name="plus" />} disabled={!connected || (browserState?.tabs.length ?? 0) >= 20} onClick={() => control({ type: 'newTab' })} /></Tooltip>
          <Tooltip title={fullscreen ? 'Thoát toàn màn hình' : 'Toàn màn hình'}><Button type="text" aria-label={fullscreen ? 'Thoát toàn màn hình' : 'Toàn màn hình'} icon={<Icon name={fullscreen ? 'collapse' : 'expand'} />} onClick={() => void toggleFullscreen()} /></Tooltip>
        </div>
        <div className="browser-toolbar">
          <Tooltip title={networkOpen ? 'Ẩn/đóng bảng Network (F12)' : 'Mở bảng Network (F12)'}>
            <Button type={networkOpen ? 'primary' : 'default'} disabled={!connected} onClick={toggleNetwork}>Network</Button>
          </Tooltip>
          <Tooltip title="Quay lại"><Button type="text" aria-label="Quay lại trang trước" icon={<Icon name="back" />} disabled={!connected || !browserState?.canGoBack} onClick={() => control({ type: 'navigation', action: 'back' })} /></Tooltip>
          <Tooltip title="Tiến tới"><Button type="text" aria-label="Tiến tới trang sau" icon={<Icon name="arrow" />} disabled={!connected || !browserState?.canGoForward} onClick={() => control({ type: 'navigation', action: 'forward' })} /></Tooltip>
          <Tooltip title="Tải lại trang"><Button type="text" aria-label="Tải lại trang" icon={<Icon name="refresh" />} disabled={!connected} onClick={() => control({ type: 'navigation', action: 'reload' })} /></Tooltip>
          <form className="browser-url-form" onSubmit={event => { event.preventDefault(); navigate(); }}>
            <Input aria-label="Địa chỉ trang web" value={address === 'about:blank' ? '' : address} placeholder="Nhập địa chỉ trang web…" disabled={!connected} onFocus={() => { addressFocused.current = true; }} onBlur={() => { addressFocused.current = false; }} onChange={event => setAddress(event.target.value)} suffix={<button type="submit" className="browser-go" aria-label="Đi đến địa chỉ" disabled={!connected}><Icon name="arrow" size={16} /></button>} />
          </form>
          <Tooltip title="Kết nối lại màn hình"><Button aria-label="Kết nối lại màn hình" type="text" icon={<Icon name="test" />} onClick={() => setConnectionAttempt(value => value + 1)} disabled={terminal || stopping} /></Tooltip>
        </div>
        <div ref={workspaceRef} className={workspaceClassName} style={workspaceStyle}>
          <div className="browser-stage">
            <RemoteViewport enabled={connected && Boolean(frame)} inputSize={frameInputSize} send={send} onOpenNetwork={openNetwork}>
              {!terminal && !session.error ? <RemoteFrame ref={frameView} onReady={frameReady} /> : null}
              {terminal ? <div className="browser-loading"><Icon name="close" size={32} /><strong>Phiên trình duyệt đã kết thúc</strong><small>Mở phiên mới từ Profiles để tiếp tục.</small></div> : session.error ? <div className="browser-loading"><strong>Không thể tải phiên trình duyệt</strong><small>Kiểm tra kết nối hoặc quay về Profiles.</small></div> : frame ? null : (
                <div className="browser-loading">
                  <Spin size="large" />
                  <strong>{session.data?.status === 'STARTING' ? 'Đang khởi động Chromium...' : 'Đang chờ khung hình đầu tiên...'}</strong>
                  <small>Phiên có thể cần vài giây để khôi phục profile.</small>
                </div>
              )}
            </RemoteViewport>
          </div>
          {networkOpen && !networkCollapsed ? (
            <div
              role="separator"
              aria-label="Thay đổi kích thước bảng Network"
              aria-orientation={effectiveDock === 'right' ? 'vertical' : 'horizontal'}
              className={`network-resizer${resizingNetwork ? ' is-resizing' : ''}`}
              onPointerDown={startNetworkResize}
            />
          ) : null}
          <RemoteNetworkPanel
            ref={networkView}
            open={networkOpen}
            connected={connected}
            tabId={browserState?.activeTabId}
            dock={effectiveDock}
            collapsed={networkCollapsed}
            canDockRight={!narrowScreen}
            onClose={() => setNetworkOpen(false)}
            onDockChange={handleNetworkDockChange}
            onCollapsedChange={setNetworkCollapsed}
            send={send}
            container={() => shell.current ?? document.body}
          />
        </div>
        <div className="remote-actions">
        <div className="remote-actions-heading"><strong>Điều khiển nhanh</strong><span>Ctrl+A/C/V/X/Z/Y, phím điều hướng, Delete, Insert · F12 hoặc chuột phải để mở Network</span></div>
        <Flex gap={8} className="remote-input" wrap="wrap">
          <Input
            aria-label="Nội dung gửi vào trình duyệt"
            value={text}
            disabled={!connected}
            placeholder="Nhập nội dung rồi gửi vào trường đang focus trong browser"
            onChange={(event) => setText(event.target.value)}
            onPressEnter={() => {
              if (!text) return;
              send({ type: 'text', text });
              setText('');
            }}
          />
          <Button disabled={!connected || !text} onClick={() => {
            send({ type: 'text', text });
            setText('');
          }}>Gửi</Button>
          <Button disabled={!connected} onClick={() => void pasteClipboard()}>Dán clipboard</Button>
          {(['Tab', 'Enter', 'Backspace', 'Escape'] as const).map((key) => (
            <Button key={key} disabled={!connected} onClick={() => send({ type: 'key', key })}>{key}</Button>
          ))}
          <Button
            disabled={!connected}
            onClick={() => send({ type: 'key', key: 'Tab', shift: true })}
          >
            Shift + Tab
          </Button>
        </Flex>
        </div>
      </Card>
      </div>
    </main>
  );
}

function connectionLabel(status: string) {
  return {
    waiting: 'Đang chờ browser',
    connecting: 'Đang kết nối',
    connected: 'Đã kết nối',
    disconnected: 'Mất kết nối',
    error: 'Lỗi kết nối',
    reconnecting: 'Đang kiểm tra kết nối',
    closing: 'Đang đóng browser',
    closed: 'Màn hình đã đóng',
  }[status] ?? status;
}
