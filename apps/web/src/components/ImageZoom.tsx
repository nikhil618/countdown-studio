import { useCallback, useEffect, useRef, useState } from 'react';
import { previewUrl } from '@studio/shared';
import { Spinner } from './Spinner';

/**
 * Click any picture in the studio to see it full screen and zoom in.
 *
 * Mounted once in the app shell; it listens on the document, so screens don't need to opt in.
 * - A picture on its own: a click opens it.
 * - A picture inside a button or link (an option you pick, a card you open): the click keeps
 *   doing what it did, and a small zoom button shows on the picture while the pointer is over
 *   it. A double click opens it too.
 * - Leave a picture out with `data-no-zoom` on it or on any parent.
 *
 * In the viewer: the wheel or + / − zoom (around the pointer), drag to move, a click on the
 * picture switches between fit and 2.5×, ← / → step through the other pictures on the page, Esc closes.
 */

const MIN_SIDE = 40; // icons and avatars stay out
const MAX_SCALE = 8;
const INTERACTIVE = 'button, a, label, summary, [role="button"], [role="link"]';

function zoomable(el: EventTarget | null): HTMLImageElement | null {
  if (!(el instanceof HTMLImageElement)) return null;
  if (!el.currentSrc && !el.src) return null;
  if (el.closest('[data-no-zoom], [data-zoom-viewer]')) return null;
  const r = el.getBoundingClientRect();
  if (r.width < MIN_SIDE || r.height < MIN_SIDE) return null;
  return el;
}

/** The whole picture: pages show small copies, which name the file they came from. */
const fullOf = (img: HTMLImageElement) => img.dataset.full || img.currentSrc || img.src;

function pagePictures(): HTMLImageElement[] {
  return [...document.querySelectorAll('img')].filter(
    (i): i is HTMLImageElement => zoomable(i) !== null,
  );
}

type Open = { src: string; alt: string; list: string[]; index: number };

export function ImageZoom() {
  const [open, setOpen] = useState<Open | null>(null);
  const [hover, setHover] = useState<{ img: HTMLImageElement; rect: DOMRect } | null>(null);

  const show = useCallback((img: HTMLImageElement) => {
    const pics = pagePictures();
    const list = [...new Set(pics.map(fullOf))];
    const src = fullOf(img);
    setHover(null);
    setOpen({ src, alt: img.alt, list, index: Math.max(0, list.indexOf(src)) });
  }, []);

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const img = zoomable(e.target);
      if (!img || img.closest(INTERACTIVE)) return;
      e.preventDefault();
      show(img);
    };
    const onDouble = (e: MouseEvent) => {
      const img = zoomable(e.target);
      if (!img || !img.closest(INTERACTIVE)) return;
      e.preventDefault();
      show(img);
    };
    const onOver = (e: MouseEvent) => {
      const img = zoomable(e.target);
      if (img && img.closest(INTERACTIVE)) setHover({ img, rect: img.getBoundingClientRect() });
    };
    const onOut = (e: MouseEvent) => {
      const to = e.relatedTarget as Element | null;
      if (to?.closest?.('[data-zoom-hint]')) return;
      if (e.target instanceof HTMLImageElement) setHover((h) => (h?.img === e.target ? null : h));
    };
    const clear = () => setHover(null);
    document.addEventListener('click', onClick, true);
    document.addEventListener('dblclick', onDouble, true);
    document.addEventListener('mouseover', onOver);
    document.addEventListener('mouseout', onOut);
    window.addEventListener('scroll', clear, true);
    window.addEventListener('resize', clear);
    return () => {
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('dblclick', onDouble, true);
      document.removeEventListener('mouseover', onOver);
      document.removeEventListener('mouseout', onOut);
      window.removeEventListener('scroll', clear, true);
      window.removeEventListener('resize', clear);
    };
  }, [show]);

  return (
    <>
      {hover && !open && (
        <button
          type="button"
          data-zoom-hint
          aria-label={`Zoom in on ${hover.img.alt || 'this picture'}`}
          title="Zoom in (or double click the picture)"
          onMouseLeave={() => setHover(null)}
          onClick={(e) => {
            e.stopPropagation();
            show(hover.img);
          }}
          style={{ top: hover.rect.top + 6, left: hover.rect.right - 6 - 30 }}
          className="fixed z-40 flex size-[30px] items-center justify-center rounded-md bg-black/60 text-white hover:bg-black/80"
        >
          <MagnifierIcon />
        </button>
      )}
      {open && (
        <Viewer
          key={open.list[open.index] ?? open.src}
          src={open.list[open.index] ?? open.src}
          alt={open.alt}
          position={open.list.length > 1 ? `${open.index + 1} of ${open.list.length}` : null}
          step={
            open.list.length > 1
              ? (d) =>
                  setOpen((o) =>
                    o ? { ...o, index: (o.index + d + o.list.length) % o.list.length } : o,
                  )
              : null
          }
          close={() => setOpen(null)}
        />
      )}
    </>
  );
}

function Viewer({
  src,
  alt,
  position,
  step,
  close,
}: {
  src: string;
  alt: string;
  position: string | null;
  step: ((d: number) => void) | null;
  close: () => void;
}) {
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const [loaded, setLoaded] = useState(false);
  const small = previewUrl(src, 1280);
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const [dragging, setDragging] = useState(false);
  const closeBtn = useRef<HTMLButtonElement>(null);

  /** Zooms to `scale`, keeping the point under (cx, cy) in place. */
  const zoomTo = useCallback((scale: number, cx?: number, cy?: number) => {
    setView((v) => {
      const s = Math.min(MAX_SCALE, Math.max(1, scale));
      if (s === 1) return { scale: 1, x: 0, y: 0 };
      const box = stage.current?.getBoundingClientRect();
      const px =
        (cx ?? (box ? box.left + box.width / 2 : 0)) - (box ? box.left + box.width / 2 : 0);
      const py =
        (cy ?? (box ? box.top + box.height / 2 : 0)) - (box ? box.top + box.height / 2 : 0);
      const k = s / v.scale;
      return { scale: s, x: px - (px - v.x) * k, y: py - (py - v.y) * k };
    });
  }, []);

  useEffect(() => {
    closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
      else if (e.key === 'ArrowRight' && step) step(1);
      else if (e.key === 'ArrowLeft' && step) step(-1);
      else if (e.key === '+' || e.key === '=') zoomTo(view.scale * 1.5);
      else if (e.key === '-') zoomTo(view.scale / 1.5);
      else if (e.key === '0') zoomTo(1);
      else return;
      e.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [close, step, zoomTo, view.scale]);

  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setView((v) => {
        const s = Math.min(MAX_SCALE, Math.max(1, v.scale * Math.exp(-e.deltaY * 0.0015)));
        if (s === 1) return { scale: 1, x: 0, y: 0 };
        const box = el.getBoundingClientRect();
        const px = e.clientX - (box.left + box.width / 2);
        const py = e.clientY - (box.top + box.height / 2);
        const k = s / v.scale;
        return { scale: s, x: px - (px - v.x) * k, y: py - (py - v.y) * k };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const place = {
    transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
    transition: dragging ? 'none' : 'transform 120ms ease-out',
  };
  const tool =
    'flex h-9 min-w-9 items-center justify-center rounded-md bg-white/10 px-2 text-sm text-white hover:bg-white/20 disabled:opacity-40';

  return (
    <div
      data-zoom-viewer
      role="dialog"
      aria-modal="true"
      aria-label={alt ? `Picture: ${alt}` : 'Picture'}
      className="fixed inset-0 z-[100] flex flex-col bg-[#08090e]"
    >
      <div className="flex items-center gap-2 p-3 text-white">
        <span className="min-w-0 flex-1 truncate text-sm text-white/80">
          {[alt, position].filter(Boolean).join(' · ')}
        </span>
        <button
          type="button"
          className={tool}
          aria-label="Zoom out"
          onClick={() => zoomTo(view.scale / 1.5)}
          disabled={view.scale <= 1}
        >
          −
        </button>
        <span className="w-12 text-center text-sm tabular-nums text-white/80">
          {Math.round(view.scale * 100)}%
        </span>
        <button
          type="button"
          className={tool}
          aria-label="Zoom in"
          onClick={() => zoomTo(view.scale * 1.5)}
          disabled={view.scale >= MAX_SCALE}
        >
          +
        </button>
        <button
          type="button"
          className={tool}
          onClick={() => zoomTo(1)}
          disabled={view.scale === 1}
        >
          Fit
        </button>
        <a href={src} target="_blank" rel="noreferrer" className={`${tool} no-underline`}>
          Full size
        </a>
        <button ref={closeBtn} type="button" className={tool} aria-label="Close" onClick={close}>
          ✕
        </button>
      </div>
      <div
        ref={stage}
        className={`relative min-h-0 flex-1 touch-none overflow-hidden select-none ${view.scale > 1 ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'}`}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          drag.current = { x: e.clientX, y: e.clientY, moved: false };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          const dx = e.clientX - d.x;
          const dy = e.clientY - d.y;
          if (!d.moved && Math.abs(dx) + Math.abs(dy) > 3) {
            d.moved = true;
            setDragging(true);
          }
          if (!d.moved || view.scale === 1) return;
          d.x = e.clientX;
          d.y = e.clientY;
          setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
        }}
        onPointerUp={(e) => {
          const d = drag.current;
          drag.current = null;
          setDragging(false);
          if (d?.moved) return;
          // A plain click on the dark area closes; on the picture it zooms in or back to fit.
          if (!(e.target instanceof HTMLImageElement)) close();
          else zoomTo(view.scale > 1 ? 1 : 2.5, e.clientX, e.clientY);
        }}
      >
        {/* The small copy shows at once, under the whole picture while that loads. */}
        {!loaded && small !== src && (
          <img
            src={small}
            alt=""
            draggable={false}
            className="pointer-events-none absolute inset-0 h-full w-full object-contain p-2"
            style={place}
          />
        )}
        <img
          src={src}
          alt={alt}
          draggable={false}
          decoding="async"
          onLoad={() => setLoaded(true)}
          onError={() => setLoaded(true)}
          className="absolute inset-0 h-full w-full object-contain p-2"
          style={place}
        />
        {!loaded && (
          <span className="pointer-events-none absolute right-4 bottom-4 rounded-lg bg-black/60 px-3 py-2">
            <Spinner label="Loading full size" />
          </span>
        )}
        {step && (
          <>
            <button
              type="button"
              aria-label="Previous picture"
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
              onClick={() => step(-1)}
              className={`${tool} absolute top-1/2 left-3 h-12 -translate-y-1/2`}
            >
              ‹
            </button>
            <button
              type="button"
              aria-label="Next picture"
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
              onClick={() => step(1)}
              className={`${tool} absolute top-1/2 right-3 h-12 -translate-y-1/2`}
            >
              ›
            </button>
          </>
        )}
      </div>
      <p className="m-0 p-2 text-center text-[12px] text-white/50">
        Scroll or + / − to zoom, click the picture to zoom in or back to fit, drag to move, ← → for
        the other pictures, Esc to close
      </p>
    </div>
  );
}

function MagnifierIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M10.5 10.5 14 14M7 5v4M5 7h4"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}
