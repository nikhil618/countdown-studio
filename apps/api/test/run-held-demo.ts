// Dev helper: a build with views on hold, for checking the Build, Queue and Library screens.
// Run: pnpm --filter @studio/api exec tsx test/run-held-demo.ts  (studio on 8791)
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { fakeLlm } from './fake-llm.js';
import { startFakeComfy } from './fake-comfy.js';

const BUILTINS = path.resolve(import.meta.dirname, '../../../workflows/builtin');
const classes = new Set<string>();
for (const f of readdirSync(BUILTINS).filter((x) => x.endsWith('.json'))) {
  const g = JSON.parse(readFileSync(path.join(BUILTINS, f), 'utf8')).graph;
  for (const n of Object.values(g) as { class_type: string }[]) classes.add(n.class_type);
}

const fake = fakeLlm((p) => {
  const last = JSON.stringify(p.messages.at(-1)!.content);
  if (last.includes('tool_result'))
    return {
      content: [{ type: 'text', text: 'Four options are on their way. Pick one when they land.' }],
    };
  return {
    content: [
      {
        type: 'tool_use',
        id: `t${p.messages.length}`,
        name: 'make_looks',
        input: { prompt: 'A teenage boy, grey hoodie, hood up, soaked', note: 'First idea' },
      },
    ],
  };
});

const pod = await startFakeComfy({ password: 'sesame' });
pod.ext = 'png';
pod.pollsToFinish = 0;
pod.classes = [...classes];
process.env.DEMO_POD_PASSWORD = 'sesame';
const app = await buildApp(
  loadConfig({
    LOG_LEVEL: 'warn',
    DATA_DIR: await mkdtemp(path.join(os.tmpdir(), 'studio-held-')),
    PORT: '8791',
    BUILTIN_WORKFLOWS_DIR: BUILTINS,
    WEB_DIST: path.resolve(import.meta.dirname, '../../web/dist'),
  }),
  { llm: () => fake.client, dispatcher: { tickMs: 300 } },
);
await app.listen({ port: 8791, host: '127.0.0.1' });
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({
    method: method as 'GET',
    url: `/api${url}`,
    payload: payload as object,
  });
  return r.body ? r.json() : null;
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const project = (await call('POST', '/projects', { name: 'Countdown' })).project;
const podRow = await call('POST', '/pods', {
  name: 'RTX 5090',
  url: pod.url,
  username: 'studio',
  password_env: 'DEMO_POD_PASSWORD',
  max_concurrent: 4,
});
await call('POST', `/pods/${podRow.id}/check`);

// June: made and saved, to show Redo in the Library.
let june = await call('POST', '/asset-builds', {
  kind: 'character',
  name: 'June Mercer',
  project_id: project.id,
});
await call('POST', `/asset-builds/${june.id}/messages`, { text: 'June: older woman, red scarf' });
for (
  let i = 0;
  i < 30 &&
  (await call('GET', `/asset-builds/${june.id}`)).rounds[0].options.some(
    (o: { status: string }) => o.status !== 'ready',
  );
  i++
)
  await wait(300);
june = await call('GET', `/asset-builds/${june.id}`);
await call('POST', `/asset-builds/${june.id}/look`, { job_id: june.rounds[0].options[0].job_id });
for (
  let i = 0;
  i < 30 &&
  (await call('GET', `/asset-builds/${june.id}`)).views.some(
    (v: { status: string }) => v.status !== 'ready',
  );
  i++
)
  await wait(300);
await call('POST', `/asset-builds/${june.id}/views/all/accept`);
const saved = await call('POST', `/asset-builds/${june.id}/save`, { add_to_project: true });

// The pod goes away; Kai's options wait, and his views line up on hold.
await call('DELETE', `/pods/${podRow.id}`);
const kai = await call('POST', '/asset-builds', {
  kind: 'character',
  name: 'Kai Mercer',
  project_id: project.id,
});
await call('POST', `/asset-builds/${kai.id}/messages`, {
  text: 'Kai: teenage boy, hood up, soaked',
});
await call('POST', `/asset-builds/${kai.id}/views/Bust/retry`, { note: 'Less smile, eyes wide' });
await call('POST', `/asset-builds/${kai.id}/views`, {
  name: 'Hood down',
  ask: 'a close-up of the face with the hood pushed back',
});
console.log(JSON.stringify({ project: project.id, kai: kai.id, june: saved.asset.id }));
