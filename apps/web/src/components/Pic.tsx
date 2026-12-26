import { useCallback, useState } from 'react';
import { previewUrl, type PreviewSide } from '@studio/shared';

type Props = Omit<React.ComponentProps<'img'>, 'src'> & {
  src: string;
  /** Longest side to load: 480 for thumbnails, 1280 for a picture that fills a panel. */
  side?: PreviewSide;
};

/**
 * A stored picture at the size a page needs, with a spinner until it shows. The files themselves
 * can be 30 MB, so only the zoom viewer loads those, from `data-full`.
 */
export function Pic(props: Props) {
  // A new picture in the same place starts over with its own spinner.
  return <Loading key={props.src} {...props} />;
}

function Loading({ src, side = 480, className = '', ...rest }: Props) {
  const [done, setDone] = useState(false);
  const finish = () => setDone(true);
  // One the browser already has can be there before React listens for it.
  const ref = useCallback((el: HTMLImageElement | null) => {
    if (el?.complete && el.naturalWidth > 0) setDone(true);
  }, []);
  return (
    <img
      decoding="async"
      loading="lazy"
      {...rest}
      ref={ref}
      src={previewUrl(src, side)}
      data-full={src}
      aria-busy={!done}
      onLoad={finish}
      onError={finish}
      className={`${className} ${done ? '' : 'pic-loading'}`}
    />
  );
}
