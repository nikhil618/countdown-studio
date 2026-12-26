import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Pic } from './Pic';

afterEach(cleanup);

describe('Pic', () => {
  it('loads a small copy, with a spinner until it shows', () => {
    const { rerender } = render(<Pic src="/api/files/abc" alt="Kai" />);
    const img = screen.getByAltText('Kai');
    expect(img).toHaveAttribute('src', '/api/files/abc/preview?side=480');
    expect(img).toHaveAttribute('data-full', '/api/files/abc');
    expect(img).toHaveClass('pic-loading');
    fireEvent.load(img);
    expect(img).not.toHaveClass('pic-loading');
    // Another picture in the same place loads with its own spinner.
    rerender(<Pic src="/api/files/def" side={1280} alt="Kai" />);
    expect(screen.getByAltText('Kai')).toHaveAttribute('src', '/api/files/def/preview?side=1280');
    expect(screen.getByAltText('Kai')).toHaveClass('pic-loading');
  });

  it('leaves other addresses alone, and stops the spinner when a picture fails', () => {
    render(<Pic src="/api/jobs/j/frame?n=0" alt="Frame" />);
    const img = screen.getByAltText('Frame');
    expect(img).toHaveAttribute('src', '/api/jobs/j/frame?n=0');
    fireEvent.error(img);
    expect(img).not.toHaveClass('pic-loading');
  });
});
