import { createRootRoute, createRoute, createRouter, Outlet } from '@tanstack/react-router';
import { TopBar } from './components/TopBar';
import { Placeholder } from './components/Placeholder';

const rootRoute = createRootRoute({
  component: () => (
    <div className="flex min-h-screen flex-col">
      <TopBar />
      <Outlet />
    </div>
  ),
  notFoundComponent: () => <Placeholder title="Page not found" milestone={0} />,
});

// One route per screen in the Countdown Studio design.
const screens = [
  { path: '/', title: 'Projects', milestone: 1 },
  { path: '/projects/new', title: 'New project', milestone: 1 },
  { path: '/direct', title: 'Direct', milestone: 3 },
  { path: '/direct/$shotId/takes', title: 'Takes and prompt', milestone: 3 },
  { path: '/render', title: 'Render', milestone: 4 },
  { path: '/library', title: 'Library', milestone: 1 },
  { path: '/library/build', title: 'Build an asset', milestone: 3 },
  { path: '/workflows', title: 'Workflows', milestone: 2 },
  { path: '/prompts', title: 'Prompts', milestone: 3 },
  { path: '/settings', title: 'Settings', milestone: 2 },
] as const;

const routeTree = rootRoute.addChildren(
  screens.map((s) =>
    createRoute({
      getParentRoute: () => rootRoute,
      path: s.path,
      component: () => <Placeholder title={s.title} milestone={s.milestone} />,
    }),
  ),
);

export function makeRouter() {
  return createRouter({ routeTree });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof makeRouter>;
  }
}
