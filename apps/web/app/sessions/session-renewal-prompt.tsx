'use client';

import { Button, Modal, Typography } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { useToast } from '../toast';
import { renewalPromptState } from '../../lib/session-renewal';

export function SessionRenewalPrompt({ sessionId, expiresAt, enabled, container, onRenewed }: {
  sessionId: string;
  expiresAt: string;
  enabled: boolean;
  container: () => HTMLElement;
  onRenewed: () => void;
}) {
  const toast = useToast();
  const [remaining, setRemaining] = useState(0);
  const [renewing, setRenewing] = useState(false);
  const submitting = useRef(false);
  const deadline = useRef<number | undefined>(undefined);
  const storageKey = `socio:renewal:${sessionId}:${expiresAt}`;

  const dismiss = () => {
    deadline.current = 0;
    try { localStorage.setItem(storageKey, '0'); } catch { /* Storage may be disabled. */ }
    setRemaining(0);
  };

  useEffect(() => {
    if (!enabled) { setRemaining(0); return; }
    const tick = () => {
      const now = Date.now();
      const untilExpiry = Date.parse(expiresAt) - now;
      if (!Number.isFinite(untilExpiry) || untilExpiry <= 0) { setRemaining(0); return; }
      if (untilExpiry > 5 * 60_000 || submitting.current) return;
      // Persist the deadline so polling, reloads and other tabs do not restart
      // the 30-second decision window for the same expiry.
      try {
        const stored = localStorage.getItem(storageKey);
        if (stored !== null && Number.isFinite(Number(stored))) deadline.current = Number(stored);
      } catch { /* In-memory deadline still works without storage. */ }
      const state = renewalPromptState(now, Date.parse(expiresAt), deadline.current);
      if (deadline.current === undefined && state.deadline !== undefined) {
        deadline.current = state.deadline;
        try { localStorage.setItem(storageKey, String(deadline.current)); } catch { /* Optional persistence. */ }
      }
      setRemaining(state.remaining);
    };
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [enabled, expiresAt, storageKey]);

  const renew = async () => {
    if (submitting.current || !enabled || !deadline.current || Date.now() >= deadline.current) return;
    submitting.current = true;
    setRenewing(true);
    try {
      const response = await fetch(`/api/login-sessions/${encodeURIComponent(sessionId)}/renew`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedExpiresAt: expiresAt }),
        signal: AbortSignal.timeout(15_000),
      });
      const payload = await response.json().catch(() => ({})) as { message?: string; expiresAt?: string };
      if (!response.ok) throw new Error(payload.message ?? 'Không thể gia hạn phiên.');
      dismiss();
      onRenewed();
      toast.success('Đã gia hạn phiên thêm 30 phút.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Không thể gia hạn phiên.');
      // Refresh even on a lost response: the server may have committed renewal.
      onRenewed();
    } finally {
      submitting.current = false;
      setRenewing(false);
    }
  };

  return <Modal
    title="Phiên trình duyệt sắp hết hạn"
    open={enabled && remaining > 0}
    getContainer={container}
    closable={false}
    keyboard={false}
    mask={{ closable: false }}
    centered
    footer={[
      <Button key="decline" disabled={renewing} onClick={dismiss}>Không ({remaining})</Button>,
      <Button key="renew" type="primary" loading={renewing} onClick={() => void renew()}>Gia hạn thêm 30 phút</Button>,
    ]}
  >
    <Typography.Paragraph>Phiên còn tối đa 5 phút. Bạn có muốn tiếp tục sử dụng trình duyệt từ xa không?</Typography.Paragraph>
    <Typography.Text type="secondary">Nếu không chọn trong 30 giây, phiên sẽ không được gia hạn và vẫn kết thúc theo giờ hết hạn hiện tại.</Typography.Text>
  </Modal>;
}
