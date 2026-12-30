import { useEffect } from 'react';
import { createRootRoute, createRoute, createRouter, Outlet } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { TopBar } from './components/TopBar';
import { Placeholder } from './components/Placeholder';
import { ImageZoom } from './components/ImageZoom';
import { ProjectsScreen } from './screens/Projects';
import { NewProjectScreen } from './screens/NewProject';
import { ImportProjectScreen } from './screens/ImportProject';
import { LibraryScreen } from './screens/Library';
import { StoryboardScreen } from './screens/StoryboardPage';
import { WorkflowsScreen } from './screens/Workflows';
import { SettingsScreen } from './screens/Settings';
import { PromptsScreen } from './screens/Prompts';
import { DirectScreen } from './screens/Direct';
import { BuildAssetScreen } from './screens/BuildAsset';
import { TakesScreen } from './screens/Takes';
import { RenderScreen } from './screens/Render';
import { FilmScreen } from './screens/Film';
import { ChatsScreen } from './screens/Chats';
import { BuildKind, JobGroup, JobType, PromptPurpose } from '@studio/shared';
import { api } from './api';
import { useCurrent } from './state';
import { useLiveEvents } from './components/events';
import { CrashScreen, OfflineBanner, Toasts, UpdateBanner } from './components/problems';

export type BuildSearch = {
  kind?: BuildKind;
  name?: string;
  about?: string;
  build?: string;
  /** Start a new build instead of reopening the last one. */
  fresh?: boolean;
  /** Where the Build button was, for the way back after saving. */
  from?: 'direct';
  /** Redo this library asset: the build saves a new version of it. */
  edit?: string;
  /** With edit: start from scratch instead of the current picture. */
  scratch?: boolean;
};
export type DirectSearch = { shot?: string; turn?: string; chat?: 'film' | 'shot' };
export type ChatsSearch = { show?: ChatsShow; kind?: ChatsKind; tag?: string; q?: string };
export const CHATS_SHOW = [
  'active',
  'needs_you',
  'working',
  'saved',
  'starred',
  'archived',
] as const;
export type ChatsShow = (typeof CHATS_SHOW)[number];
export const CHATS_KIND = ['director', 'character', 'prop', 'scene', 'storyboard'] as const;
export type ChatsKind = (typeof CHATS_KIND)[number];
export type RenderSearch = { view?: 'queue'; group?: JobGroup; type?: JobType };

function Shell() {
  useLiveEvents();
  const { projectId, setProject } = useCurrent();
  const p = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.project(projectId!),
    enabled: !!projectId,
    retry: false,
  });
  // One archived in another window is no longer the open one here either.
  const archived = !!p.data?.project.archived_at;
  useEffect(() => {
    if (archived) setProject(undefined);
  }, [archived, setProject]);
  // A screen marked data-fit fills the window and scrolls inside, whatever banners are above it.
  return (
    <div className="flex min-h-screen flex-col lg:has-[>[data-fit]]:h-dvh lg:has-[>[data-fit]]:min-h-0">
      <TopBar project={p.data?.project.name} />
      <OfflineBanner />
      <UpdateBanner />
      <Outlet />
      <Toasts />
      <ImageZoom />
    </div>
  );
}

const rootRoute = createRootRoute({
  component: Shell,
  notFoundComponent: () => <Placeholder title="Page not found" milestone={0} />,
});

const route = <P extends string>(path: P, component: () => React.ReactNode) =>
  createRoute({ getParentRoute: () => rootRoute, path, component });

// One route per screen in the Countdown Studio design.
const routeTree = rootRoute.addChildren([
  route('/', ProjectsScreen),
  route('/projects/new', NewProjectScreen),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/import',
    component: ImportProjectScreen,
    // ?draft= opens an import that is being reviewed.
    validateSearch: (s: Record<string, unknown>): { draft?: string } =>
      typeof s.draft === 'string' && s.draft ? { draft: s.draft } : {},
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/library',
    component: LibraryScreen,
    validateSearch: (s: Record<string, unknown>): { show?: 'storyboards' } =>
      s.show === 'storyboards' ? { show: s.show } : {},
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/library/storyboards/$shotId',
    component: StoryboardScreen,
    validateSearch: (s: Record<string, unknown>): { version?: number } =>
      Number(s.version) > 0 ? { version: Number(s.version) } : {},
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/direct',
    component: DirectScreen,
    validateSearch: (s: Record<string, unknown>): DirectSearch => ({
      ...(typeof s.shot === 'string' && s.shot && { shot: s.shot }),
      ...(typeof s.turn === 'string' && s.turn && { turn: s.turn }),
      ...((s.chat === 'film' || s.chat === 'shot') && { chat: s.chat }),
    }),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/chats',
    component: ChatsScreen,
    validateSearch: (s: Record<string, unknown>): ChatsSearch => {
      const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.slice(0, 200) : undefined);
      const show = CHATS_SHOW.find((x) => x === s.show);
      const kind = CHATS_KIND.find((x) => x === s.kind);
      return {
        ...(show && show !== 'active' && { show }),
        ...(kind && { kind }),
        ...(str(s.tag) && { tag: str(s.tag) }),
        ...(str(s.q) && { q: str(s.q) }),
      };
    },
  }),
  route('/direct/$shotId/takes', TakesScreen),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/render',
    component: RenderScreen,
    // ?view=queue opens the Queue tab, with its filters in the address.
    validateSearch: (s: Record<string, unknown>): RenderSearch => {
      const group = JobGroup.safeParse(s.group);
      const type = JobType.safeParse(s.type);
      return {
        ...(s.view === 'queue' && { view: 'queue' as const }),
        ...(group.success && { group: group.data }),
        ...(type.success && { type: type.data }),
      };
    },
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/library/build',
    component: BuildAssetScreen,
    // Opened from the Director with what to build filled in.
    validateSearch: (s: Record<string, unknown>): BuildSearch => {
      const kind = BuildKind.safeParse(s.kind);
      const str = (v: unknown) =>
        typeof v === 'string' && v.trim() ? v.slice(0, 2000) : undefined;
      return {
        ...(kind.success && { kind: kind.data }),
        ...(str(s.name) && { name: str(s.name) }),
        ...(str(s.about) && { about: str(s.about) }),
        ...(str(s.build) && { build: str(s.build) }),
        ...((s.fresh === true || s.fresh === 'true' || s.fresh === 1) && { fresh: true }),
        ...(s.from === 'direct' && { from: 'direct' as const }),
        ...(str(s.edit) && { edit: str(s.edit) }),
        ...((s.scratch === true || s.scratch === 'true' || s.scratch === 1) && { scratch: true }),
      };
    },
  }),
  route('/film', FilmScreen),
  route('/workflows', WorkflowsScreen),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/prompts',
    component: PromptsScreen,
    // "Edit this prompt" from debug mode opens the job it came from.
    validateSearch: (s: Record<string, unknown>): { job?: PromptPurpose } => {
      const job = PromptPurpose.safeParse(s.job);
      return job.success ? { job: job.data } : {};
    },
  }),
  route('/settings', SettingsScreen),
]);

export function makeRouter() {
  return createRouter({ routeTree, defaultErrorComponent: CrashScreen });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof makeRouter>;
  }
}
