/**
 * A spinner with what is loading beside it. It fades in after a moment, so a page that opens
 * right away doesn't flash one.
 */
export function Spinner({ label }: { label: string }) {
  return (
    <span
      role="status"
      className="inline-flex animate-[arrive_200ms_ease-out_250ms_both] items-center gap-2.5 text-sm text-muted"
    >
      <img src="/spinner.svg" alt="" width={24} height={24} data-no-zoom />
      {label}…
    </span>
  );
}

/** For a page that has nothing to show yet. */
export function PageSpinner({ label }: { label: string }) {
  return (
    <main className="flex flex-1 items-center justify-center p-8">
      <Spinner label={label} />
    </main>
  );
}
