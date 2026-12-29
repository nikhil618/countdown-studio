import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Job } from '@studio/shared';
import { ClipFlag, ClipReport } from './ClipCheck';

const job = (clip_check: Job['clip_check']) =>
  ({ kind: 'shot_video', prompt: 'One take.', clip_check }) as Job;

describe('Clip check', () => {
  it('lists cuts and bars, and jumps to a cut', () => {
    const seek = vi.fn();
    const j = job({
      cuts: [0.71, 64.96],
      bars: [{ side: 'left', percent: 13 }],
      error: null,
    });
    render(
      <>
        <ClipReport job={j} onSeek={seek} />
        <ClipFlag job={j} />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Go to the cut at 1:05.0' }));
    expect(seek).toHaveBeenCalledWith(64.96);
    expect(screen.getByRole('button', { name: 'Go to the cut at 0:00.7' })).toBeInTheDocument();
    expect(screen.getByText('Black bars: left 13% of the frame.')).toBeInTheDocument();
    expect(screen.getByText('Has 2 cuts, black bars')).toBeInTheDocument();
  });

  it('flags only the cuts the prompt didn’t ask for', () => {
    const cuts = (found: number[]) => ({
      ...job({ cuts: found, bars: [], error: null }),
      prompt:
        '[Shot 1] They run. [Shot 2] At 00:01.300, the camera cuts. [Shot 3] At 00:02.500, it cuts.',
    });
    const shown = render(<ClipReport job={cuts([1.4, 2.4])} onSeek={() => {}} />).container;
    expect(shown.textContent).toBe(
      '2 of the 2 cuts the prompt asks for found. No others, and no black bars.',
    );
    render(<ClipFlag job={cuts([1.4, 2.4, 4.1])} />);
    expect(screen.getByText('Has 1 cut')).toBeInTheDocument();
  });

  it('says when a clip is clean, waiting, or unreadable', () => {
    const show = (c: Job['clip_check']) =>
      render(<ClipReport job={job(c)} onSeek={() => {}} />).container.textContent;
    expect(show({ cuts: [], bars: [], error: null })).toBe('No cuts or black bars found.');
    expect(show(null)).toBe('Checking for cuts and black bars.');
    expect(show({ cuts: [], bars: [], error: 'x' })).toMatch(/^Couldn’t check/);
  });
});
