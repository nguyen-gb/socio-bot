'use client';

import { forwardRef, memo, useEffect, useImperativeHandle, useRef, useState } from 'react';

export interface RemoteFrameHandle {
  push(data: string): void;
  clear(): void;
}

/** Frame updates stay inside this component, not the full session UI. */
export const RemoteFrame = memo(forwardRef<RemoteFrameHandle, { onReady: () => void }>(function RemoteFrame({ onReady }, ref) {
  const [source, setSource] = useState<string>();
  const pending = useRef<string | undefined>(undefined);
  const animation = useRef(0);
  const ready = useRef(false);
  useImperativeHandle(ref, () => ({
    push(data) {
      pending.current = data;
      // Consume only the most recent image per display refresh. Background
      // tabs keep one pending frame instead of scheduling React for each one.
      if (!animation.current) animation.current = requestAnimationFrame(() => {
        animation.current = 0;
        const data = pending.current;
        pending.current = undefined;
        if (data !== undefined) setSource(`data:image/jpeg;base64,${data}`);
      });
    },
    clear() {
      cancelAnimationFrame(animation.current);
      animation.current = 0;
      pending.current = undefined;
      ready.current = false;
      setSource(undefined);
    },
  }), []);
  useEffect(() => () => cancelAnimationFrame(animation.current), []);
  return <img src={source} style={source ? undefined : { display: 'none' }}
    alt="Khung hình browser trực tiếp" draggable={false}
    onLoad={() => { if (!ready.current) { ready.current = true; onReady(); } }} />;
}));
