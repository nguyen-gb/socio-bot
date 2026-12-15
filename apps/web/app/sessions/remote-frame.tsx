'use client';

import { forwardRef, memo, useEffect, useImperativeHandle, useRef, useState } from 'react';

export interface RemoteFrameHandle {
  push(data: string): void;
  clear(): void;
}

/** Frame updates mutate the image element directly instead of triggering React renders. */
export const RemoteFrame = memo(forwardRef<RemoteFrameHandle, { onReady: () => void }>(function RemoteFrame({ onReady }, ref) {
  const imageRef = useRef<HTMLImageElement>(null);
  const [visible, setVisible] = useState(false);
  const visibleRef = useRef(false);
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
        const nextData = pending.current;
        pending.current = undefined;
        if (nextData !== undefined && imageRef.current) {
          imageRef.current.src = `data:image/jpeg;base64,${nextData}`;
          if (!visibleRef.current) {
            visibleRef.current = true;
            setVisible(true);
          }
        }
      });
    },
    clear() {
      cancelAnimationFrame(animation.current);
      animation.current = 0;
      pending.current = undefined;
      ready.current = false;
      visibleRef.current = false;
      setVisible(false);
      imageRef.current?.removeAttribute('src');
    },
  }), []);
  useEffect(() => () => cancelAnimationFrame(animation.current), []);
  return <img ref={imageRef} style={visible ? undefined : { display: 'none' }}
    alt="Khung hình browser trực tiếp" draggable={false}
    onLoad={() => { if (!ready.current) { ready.current = true; onReady(); } }} />;
}));
