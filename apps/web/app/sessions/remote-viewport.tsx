'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { Dropdown } from 'antd';

const forwardedKeys = new Set([
  'Backspace', 'Enter', 'Tab', 'Escape', 'Delete', 'Insert',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'PageUp', 'PageDown', 'Home', 'End',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6',
  'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
]);
const clamp = (value: number, min = 0, max = 1) => Math.max(min, Math.min(max, value));
const remoteTextChunkSize = 20_000;
const remoteTextMaximum = 100_000;

export function sendRemoteText(send: (command: object) => void, value: string): { sent: number; truncated: boolean } {
  const text = value.slice(0, remoteTextMaximum);
  for (let offset = 0; offset < text.length; offset += remoteTextChunkSize) {
    send({ type: 'text', text: text.slice(offset, offset + remoteTextChunkSize) });
  }
  return { sent: text.length, truncated: value.length > text.length };
}

export function RemoteViewport({ enabled, inputSize, send, children, onOpenNetwork }: {
  enabled: boolean;
  inputSize?: { width: number; height: number };
  send: (command: object) => void;
  children: ReactNode;
  onOpenNetwork?: () => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = viewport.current;
    if (!element || !enabled) return;
    let pointer: number | undefined;
    let animation = 0;
    let moveTimer: ReturnType<typeof setTimeout> | undefined;
    let lastMoveSentAt = 0;
    let move: { x: number; y: number; ctrl: boolean; alt: boolean; meta: boolean; shift: boolean } | undefined;
    let wheel: { x: number; y: number; deltaX: number; deltaY: number } | undefined;
    const contentRect = () => {
      // The streamed JPEG keeps the native page aspect ratio. In headed mode
      // that ratio is not necessarily 16:9 because the Chrome window frame
      // reduces the page height. Use the rendered image box itself so clicks
      // remain aligned with object-fit/letterboxing at every screen size.
      const image = element.querySelector('img');
      if (image) {
        const imageRect = image.getBoundingClientRect();
        if (imageRect.width > 0 && imageRect.height > 0) return imageRect;
      }
      const rect = element.getBoundingClientRect();
      const sourceWidth = inputSize?.width ?? 1280;
      const sourceHeight = inputSize?.height ?? 720;
      const scale = Math.min(rect.width / sourceWidth, rect.height / sourceHeight);
      const width = sourceWidth * scale, height = sourceHeight * scale;
      return { left: rect.left + (rect.width - width) / 2, top: rect.top + (rect.height - height) / 2, width, height };
    };
    const inside = (event: MouseEvent) => { const r = contentRect(); return event.clientX >= r.left && event.clientX <= r.left + r.width && event.clientY >= r.top && event.clientY <= r.top + r.height; };
    const position = (event: MouseEvent) => {
      const rect = contentRect();
      return { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) };
    };
    const clearScheduled = () => {
      if (animation) { cancelAnimationFrame(animation); animation = 0; }
      if (moveTimer !== undefined) { clearTimeout(moveTimer); moveTimer = undefined; }
    };
    const flush = () => {
      clearScheduled();
      if (move) { send({ type: 'mouse', action: 'move', ...move }); move = undefined; lastMoveSentAt = Date.now(); }
      if (wheel) { send({ type: 'wheel', ...wheel }); wheel = undefined; }
    };
    const schedule = () => {
      if (pointer !== undefined || wheel) {
        if (moveTimer !== undefined) { clearTimeout(moveTimer); moveTimer = undefined; }
        if (!animation) animation = requestAnimationFrame(flush);
        return;
      }
      if (animation || moveTimer !== undefined) return;
      const waitMs = Math.max(0, 33 - (Date.now() - lastMoveSentAt));
      if (waitMs === 0) {
        animation = requestAnimationFrame(flush);
      } else {
        moveTimer = setTimeout(() => {
          moveTimer = undefined;
          if (!animation) animation = requestAnimationFrame(flush);
        }, waitMs);
      }
    };
    const release = () => {
      clearScheduled();
      move = undefined; wheel = undefined;
      const captured = pointer; pointer = undefined;
      send({ type: 'release' });
      if (captured !== undefined && element.hasPointerCapture(captured)) element.releasePointerCapture(captured);
    };
    const onWheel = (event: WheelEvent) => {
      // Browser zoom is local, not a remote scroll gesture.
      if (event.ctrlKey || event.metaKey || !inside(event)) return;
      event.preventDefault();
      const rect = contentRect();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      wheel = { ...position(event),
        deltaX: clamp((wheel?.deltaX ?? 0) + event.deltaX * unit * (inputSize?.width ?? 1280) / rect.width, -4000, 4000),
        deltaY: clamp((wheel?.deltaY ?? 0) + event.deltaY * unit * (inputSize?.height ?? 720) / rect.height, -4000, 4000),
      };
      schedule();
    };
    const down = (event: PointerEvent) => {
      if (event.button === 2 && onOpenNetwork) return;
      if (![0, 1, 2].includes(event.button) || !event.isPrimary || !inside(event)) return;
      event.preventDefault(); flush();
      element.focus({ preventScroll: true });
      pointer = event.pointerId;
      element.setPointerCapture(pointer);
      send({
        type: 'mouse', action: 'down', ...position(event),
        button: event.button === 1 ? 'middle' : event.button === 2 ? 'right' : 'left',
        clickCount: Math.max(1, Math.min(3, event.detail || 1)),
        ctrl: event.ctrlKey, alt: event.altKey, meta: event.metaKey, shift: event.shiftKey,
      });
    };
    const moving = (event: PointerEvent) => {
      if (!event.isPrimary || pointer !== undefined && event.pointerId !== pointer || pointer === undefined && !inside(event)) return;
      move = {
        ...position(event),
        ctrl: event.ctrlKey, alt: event.altKey, meta: event.metaKey, shift: event.shiftKey,
      };
      schedule();
    };
    const up = (event: PointerEvent) => {
      if (pointer !== event.pointerId) return;
      event.preventDefault(); flush();
      send({
        type: 'mouse', action: 'up', ...position(event),
        button: event.button === 1 ? 'middle' : event.button === 2 ? 'right' : 'left',
        clickCount: Math.max(1, Math.min(3, event.detail || 1)),
        ctrl: event.ctrlKey, alt: event.altKey, meta: event.metaKey, shift: event.shiftKey,
      });
      const captured = pointer; pointer = undefined;
      if (element.hasPointerCapture(captured)) element.releasePointerCapture(captured);
    };
    const lost = () => { if (pointer !== undefined) release(); };
    const visibility = () => { if (document.hidden) release(); };
    element.addEventListener('wheel', onWheel, { passive: false });
    element.addEventListener('pointerdown', down);
    element.addEventListener('pointermove', moving);
    element.addEventListener('pointerup', up);
    element.addEventListener('pointercancel', release);
    element.addEventListener('lostpointercapture', lost);
    const contextMenu = (event: MouseEvent) => { if (inside(event)) event.preventDefault(); };
    element.addEventListener('contextmenu', contextMenu);
    window.addEventListener('blur', release);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      release();
      element.removeEventListener('wheel', onWheel);
      element.removeEventListener('pointerdown', down);
      element.removeEventListener('pointermove', moving);
      element.removeEventListener('pointerup', up);
      element.removeEventListener('pointercancel', release);
      element.removeEventListener('lostpointercapture', lost);
      element.removeEventListener('contextmenu', contextMenu);
      window.removeEventListener('blur', release);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [enabled, inputSize?.height, inputSize?.width, send, onOpenNetwork]);

  return <Dropdown trigger={['contextMenu']} disabled={!enabled || !onOpenNetwork}
    getPopupContainer={trigger => (trigger.closest('.remote-shell') as HTMLElement | null) ?? document.body}
    menu={{ items: [{ key: 'network', label: 'Mở Network của tab này', onClick: onOpenNetwork }] }}>
    <div ref={viewport} className="browser-viewport" tabIndex={0} role="application" aria-label="Trình duyệt điều khiển từ xa" aria-disabled={!enabled}
    onPaste={event => {
      if (!enabled) return;
      const text = event.clipboardData.getData('text/plain');
      if (!text) return;
      event.preventDefault();
      event.stopPropagation();
      sendRemoteText(send, text);
    }}
    onKeyDown={event => {
      if (!enabled) return;
      if (event.key === 'F12' && onOpenNetwork) { event.preventDefault(); onOpenNetwork(); return; }
      const shortcut = event.ctrlKey || event.metaKey || event.altKey;
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      // Keep paste in the local browser so its clipboard data reaches onPaste,
      // which then inserts the text into the remote browser.
      if ((event.ctrlKey || event.metaKey) && key === 'v') return;
      if ((event.ctrlKey || event.metaKey) && (key === 'c' || key === 'x')) {
        event.preventDefault();
        send({ type: 'clipboard', action: key === 'c' ? 'copy' : 'cut' });
      } else if (((event.ctrlKey || event.metaKey) && key === 'r') || event.key === 'F5') {
        event.preventDefault(); send({ type: 'navigation', action: 'reload' });
      } else if (event.altKey && event.key === 'ArrowLeft') {
        event.preventDefault(); send({ type: 'navigation', action: 'back' });
      } else if (event.altKey && event.key === 'ArrowRight') {
        event.preventDefault(); send({ type: 'navigation', action: 'forward' });
      } else if ((event.ctrlKey || event.metaKey) && key === 't') {
        event.preventDefault(); send({ type: 'newTab' });
      } else if (shortcut || forwardedKeys.has(event.key)) {
        event.preventDefault();
        send({
          type: 'key', key: event.key === ' ' ? 'Space' : key,
          ctrl: event.ctrlKey || event.metaKey,
          alt: event.altKey,
          shift: event.shiftKey,
        });
      } else if (event.key.length === 1) {
        event.preventDefault(); sendRemoteText(send, event.key);
      }
    }}>{children}</div></Dropdown>;
}
