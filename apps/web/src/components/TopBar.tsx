import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { api } from '../api';
import { useCurrent } from '../state';
import { ProblemsButton } from './problems';
import { Badge } from './ui';

const NAV = [
  { to: '/direct', label: 'Direct' },
  { to: '/library', label: 'Library' },
  { to: '/chats', label: 'Chats' },
  { to: '/render', label: 'Render' },
  { to: '/film', label: 'Film' },
  { to: '/workflows', label: 'Workflows' },
  { to: '/prompts', label: 'Prompts' },
  { to: '/settings', label: 'Settings' },
] as const;

export function podsLabel(pods: { total: number; working: number } | undefined): string {
  if (!pods) return 'Checking pods';
  if (pods.total === 0) return 'No pods yet';
  return `${pods.working} of ${pods.total} pods working`;
}

export function TopBar({ project }: { project?: string }) {
  const health = useQuery({ queryKey: ['health'], queryFn: api.health, refetchInterval: 15_000 });
  const counts = useQuery({
    queryKey: ['queue-counts', ''],
    queryFn: () => api.queueCounts(),
    refetchInterval: 3000,
  });
  const waiting = counts.data?.waiting ?? 0;
  const projectId = useCurrent((s) => s.projectId);
  const chats = useQuery({
    queryKey: ['conversations', projectId],
    queryFn: () => api.conversations(projectId!),
    enabled: !!projectId && !!project,
    refetchInterval: 5000,
  });
  const needsYou = chats.data?.needs_you ?? 0;
  const pid = project && projectId ? projectId : undefined;
  const prompts = useQuery({
    queryKey: ['prompts', pid ?? ''],
    queryFn: () => api.prompts(pid),
    staleTime: 5 * 60_000,
  });
  const behind = prompts.data?.filter((p) => p.builtin_change !== 'none').length ?? 0;
  const navLink =
    'inline-flex min-h-11 items-center px-3 text-sm font-medium text-muted no-underline hover:text-ink';

  return (
    <header className="sticky top-0 z-30 flex min-h-14 flex-wrap items-center gap-x-7 gap-y-1 border-b border-line bg-ground px-6">
      <Link
        to="/"
        className="inline-flex min-h-11 items-center gap-2.5 text-[15px] font-semibold text-ink no-underline"
      >
        <img src="/favicon.svg" alt="" width={28} height={28} className="shrink-0" />
        Countdown Studio
      </Link>
      {project && (
        <Link to="/" className="inline-flex min-h-11 items-center text-sm text-muted no-underline">
          {project}
        </Link>
      )}
      <nav aria-label="Main" className="ml-auto flex flex-wrap gap-1">
        {NAV.map((item) => (
          <Link
            key={item.to}
            to={item.to}
            className={navLink}
            activeProps={{
              className: 'text-ink! shadow-[inset_0_-2px_0_var(--color-accent-strong)]',
            }}
          >
            {item.label}
            {item.to === '/chats' && needsYou > 0 && (
              <span className="ml-1.5">
                <Badge n={needsYou} label="need you" />
              </span>
            )}
            {item.to === '/prompts' && behind > 0 && (
              <span className="ml-1.5">
                <Badge n={behind} label="to compare with a newer built-in" />
              </span>
            )}
            {item.to === '/render' && waiting > 0 && (
              <span className="ml-1.5">
                <Badge n={waiting} label="waiting for a pod" />
              </span>
            )}
          </Link>
        ))}
      </nav>
      <Link
        to="/render"
        className="inline-flex min-h-9 items-center gap-2 rounded-lg border border-line px-3 text-[13px] text-ink no-underline"
      >
        {health.isError ? 'API not answering' : podsLabel(health.data?.pods)}
      </Link>
      <ProblemsButton />
    </header>
  );
}
