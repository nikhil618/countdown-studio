import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ImageZoom } from './ImageZoom';

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 200,
    height: 120,
    top: 10,
    left: 10,
    right: 210,
    bottom: 130,
    x: 10,
    y: 10,
    toJSON: () => ({}),
  } as DOMRect);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ImageZoom', () => {
  it('opens a picture on click and steps to the next one', () => {
    render(
      <>
        <img src="/a.png" alt="Wide" />
        <img src="/b.png" alt="Close detail" />
        <ImageZoom />
      </>,
    );
    fireEvent.click(screen.getByAltText('Wide'));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('1 of 2');
    fireEvent.click(screen.getByLabelText('Next picture'));
    expect(screen.getByRole('dialog')).toHaveTextContent('2 of 2');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps a button picture clickable and offers a zoom button on hover', () => {
    const pick = vi.fn();
    render(
      <>
        <button type="button" onClick={pick}>
          <img src="/opt.png" alt="Option 1" />
        </button>
        <ImageZoom />
      </>,
    );
    const img = screen.getByAltText('Option 1');
    fireEvent.click(img);
    expect(pick).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.mouseOver(img);
    fireEvent.click(screen.getByLabelText('Zoom in on Option 1'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('leaves out pictures marked data-no-zoom', () => {
    render(
      <>
        <img src="/x.png" alt="Logo" data-no-zoom />
        <ImageZoom />
      </>,
    );
    fireEvent.click(screen.getByAltText('Logo'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens the whole picture behind a small copy, which shows until it loads', () => {
    render(
      <>
        <img src="/api/files/a/preview?side=480" data-full="/api/files/a" alt="Tunnel" />
        <ImageZoom />
      </>,
    );
    fireEvent.click(screen.getByAltText('Tunnel'));
    const dialog = screen.getByRole('dialog');
    const srcs = () =>
      [...dialog.querySelectorAll('img:not([data-no-zoom])')].map((i) => i.getAttribute('src'));
    expect(srcs()).toEqual(['/api/files/a/preview?side=1280', '/api/files/a']);
    expect(screen.getByRole('status')).toHaveTextContent('Loading full size');
    fireEvent.load(dialog.querySelector('img[src="/api/files/a"]')!);
    expect(srcs()).toEqual(['/api/files/a']);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
