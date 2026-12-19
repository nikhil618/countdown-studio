import { useRef } from 'react';
import { CHAT_WIDTH, useCurrent } from '../state';

/** Drag (or use the arrow keys on) the chat's right edge to resize it on wide screens. */
export function ChatResizer() {
  const { chatWidth, setChatWidth } = useCurrent();
  const drag = useRef<{ x: number; w: number } | null>(null);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the chat"
      aria-valuemin={CHAT_WIDTH.min}
      aria-valuemax={CHAT_WIDTH.max}
      aria-valuenow={chatWidth}
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, w: chatWidth };
      }}
      onPointerMove={(e) => {
        if (drag.current) setChatWidth(drag.current.w + e.clientX - drag.current.x);
      }}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
      onDoubleClick={() => setChatWidth(CHAT_WIDTH.initial)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 64 : 16;
        const next =
          e.key === 'ArrowLeft'
            ? chatWidth - step
            : e.key === 'ArrowRight'
              ? chatWidth + step
              : e.key === 'Home'
                ? CHAT_WIDTH.min
                : e.key === 'End'
                  ? CHAT_WIDTH.max
                  : null;
        if (next === null) return;
        e.preventDefault();
        setChatWidth(next);
      }}
      className="group absolute top-0 -right-[7px] bottom-0 z-20 hidden w-3.5 cursor-col-resize touch-none outline-none xl:block"
    >
      <span className="mx-auto block h-full w-0.5 bg-transparent transition-colors group-hover:bg-accent-strong group-focus-visible:bg-accent group-active:bg-accent" />
    </div>
  );
}
