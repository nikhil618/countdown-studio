import { createRootRoute, createRoute, createRouter, Outlet } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { TopBar } from './components/TopBar';
import { Placeholder } from './components/Placeholder';
import { ProjectsScreen } from './screens/Projects';
import { NewProjectScreen } from './screens/NewProject';
import { LibraryScreen } from './screens/Library';
import { WorkflowsScreen } from './screens/Workflows';
import { SettingsScreen } from './screens/Settings';
import { PromptsScreen } from './screens/Prompts';
import { api } from './api';
import { useCurrent } from './state';

function Shell() {
  const { projectId } = useCurrent();
  const p = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.project(projectId!),
    enabled: !!projectId,
    retry: false,
  });
  return (
    <div className="flex min-h-screen flex-col">
      <TopBar project={p.data?.project.name} />
      <Outlet />
    </div>
  );
}

const rootRoute = createRootRoute({
  component: Shell,
  notFoundComponent: () => <Placeholder title="Page not found" milestone={0} />,
});

const route = <P extends string>(path: P, component: () => React.ReactNode) =>
  createRoute({ getParentRoute: () => rootRoute, path, component });
const later = (title: string, milestone: number) => () => (
  <Placeholder title={title} milestone={milestone} />
);

// One route per screen in the Countdown Studio design.
const routeTree = rootRoute.addChildren([
  route('/', ProjectsScreen),
  route('/projects/new', NewProjectScreen),
  route('/library', LibraryScreen),
  route('/direct', later('Direct', 3)),
  route('/direct/$shotId/takes', later('Takes and prompt', 3)),
  route('/render', later('Render', 4)),
  route('/library/build', later('Build an asset', 3)),
  route('/workflows', WorkflowsScreen),
  route('/prompts', PromptsScreen),
  route('/settings', SettingsScreen),
]);

export function makeRouter() {
  return createRouter({ routeTree });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof makeRouter>;
  }
}
