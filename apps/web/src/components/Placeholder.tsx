/** Stand-in for a screen that a later milestone builds. */
export function Placeholder({
  title,
  milestone,
  children,
}: {
  title: string;
  milestone: number;
  children?: React.ReactNode;
}) {
  return (
    <main className="mx-auto max-w-5xl px-6 py-12">
      <h1 className="m-0 text-3xl font-semibold">{title}</h1>
      <p className="text-muted">Arrives in milestone {milestone}.</p>
      {children}
    </main>
  );
}
