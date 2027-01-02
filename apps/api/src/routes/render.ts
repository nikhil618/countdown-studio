import type { FastifyInstance } from 'fastify';
import { shotsReady } from '../store/ready.js';
import { z } from 'zod';
import {
  DeleteTakesBody,
  CreatePodBody,
  CutBody,
  RedoBody,
  RedoPartBody,
  StageBody,
  type StudioEvent,
  CreateWorkflowBody,
  DuplicateWorkflowBody,
  JobGroup,
  JobStatus,
  JobType,
  MakeMusicBody,
  MoveJobBody,
  PatchJobBody,
  PatchPodBody,
  SIZE_PRESETS,
  SetWorkflowDefaultBody,
  HoldShotBody,
  SubmitShotBody,
  TestWorkflowBody,
  WorkflowPurpose,
  UpscaleBody,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { parse } from '../lib/http.js';
import type { Dispatcher } from '../render/dispatcher.js';
import type { EventHub } from '../render/events.js';
import {
  projectBatches,
  projectCosts,
  resumeBatch,
  sendBatch,
  stageShots,
  stopBatch,
  unstageJob,
} from '../store/batches.js';
import {
  cancelableJob,
  getJob,
  preflight,
  redoJob,
  redoPart,
  removeUpscale,
  upscaleTake,
  setCut,
  listJobs,
  queueCounts,
  deleteTakes,
  listTakes,
  patchJob,
  previewShot,
  submitRun,
  submitShot,
  testWorkflow,
  queueMusicJobs,
} from '../store/jobs.js';
import {
  checkPod,
  createPod,
  deletePod,
  getPod,
  listPods,
  patchPod,
  pingPod,
} from '../store/pods.js';
import {
  createWorkflow,
  deleteWorkflowFamily,
  duplicateWorkflow,
  getWorkflow,
  globalDefaults,
  listWorkflows,
  projectDefaults,
  setDefault,
  setMapping,
  useVersion,
} from '../store/workflows.js';
import { holdJob, holdShot, releaseJob } from '../store/holds.js';
import { queueGroups } from '../store/queue.js';
import { jobDetails } from '../store/jobdetails.js';

const Id = z.object({ id: z.string() });

export async function renderRoutes(
  app: FastifyInstance,
  opts: { db: Db; dispatcher: Dispatcher; events: EventHub },
) {
  const { db, dispatcher, events } = opts;
  const kick = () => void dispatcher.tick();

  // ---------- Pods ----------
  app.get('/pods', async () => listPods(db));
  app.post('/pods', async (req, reply) => {
    const pod = createPod(db, parse(CreatePodBody, req.body));
    void pingPod(db, pod.id).then(kick, () => {});
    return reply.status(201).send(pod);
  });
  app.get('/pods/:id', async (req) => getPod(db, parse(Id, req.params).id));
  app.patch('/pods/:id', async (req) => {
    const id = parse(Id, req.params).id;
    const pod = patchPod(db, id, parse(PatchPodBody, req.body));
    void pingPod(db, id).then(kick, () => {});
    return pod;
  });
  app.delete('/pods/:id', async (req, reply) => {
    deletePod(db, parse(Id, req.params).id);
    return reply.status(204).send();
  });
  /** Pings the pod and checks it has the nodes and models the workflows need. */
  app.post('/pods/:id/check', async (req) => {
    const body = parse(z.object({ workflow_ids: z.array(z.string()).optional() }), req.body);
    const pod = await checkPod(db, parse(Id, req.params).id, body.workflow_ids);
    kick();
    return pod;
  });

  // ---------- Workflows ----------
  app.get('/workflows', async (req) => {
    const q = parse(
      z.object({
        purpose: WorkflowPurpose.optional(),
        source: z.enum(['builtin', 'custom']).optional(),
      }),
      req.query,
    );
    return listWorkflows(db, q);
  });
  app.post('/workflows', { bodyLimit: 20 * 1024 * 1024 }, async (req, reply) => {
    return reply.status(201).send(createWorkflow(db, parse(CreateWorkflowBody, req.body)));
  });
  app.get('/workflows/:id', async (req) => getWorkflow(db, parse(Id, req.params).id));
  app.put('/workflows/:id/mapping', async (req) =>
    setMapping(db, parse(Id, req.params).id, req.body),
  );
  app.post('/workflows/:id/duplicate', async (req, reply) => {
    const b = parse(DuplicateWorkflowBody, req.body);
    return reply.status(201).send(duplicateWorkflow(db, parse(Id, req.params).id, b.name));
  });
  /** Use this version from now on (moves defaults that point at the workflow too). */
  app.post('/workflows/:id/use', async (req) => useVersion(db, parse(Id, req.params).id));
  app.delete('/workflows/:id', async (req, reply) => {
    deleteWorkflowFamily(db, parse(Id, req.params).id);
    return reply.status(204).send();
  });
  app.get('/workflows/:id/preview', async (req) => {
    const q = parse(z.object({ shot_id: z.string() }), req.query);
    return previewShot(db, parse(Id, req.params).id, q.shot_id);
  });
  app.post('/workflows/:id/test', async (req, reply) => {
    const job = testWorkflow(db, parse(Id, req.params).id, parse(TestWorkflowBody, req.body));
    kick();
    return reply.status(202).send(job);
  });

  app.get('/workflow-defaults', async () => globalDefaults(db));
  app.put('/workflow-defaults', async (req) => {
    const b = parse(SetWorkflowDefaultBody, req.body);
    setDefault(db, 'global', b.purpose, b.workflow_id);
    return globalDefaults(db);
  });
  app.get('/projects/:id/workflow-defaults', async (req) =>
    projectDefaults(db, parse(Id, req.params).id),
  );
  app.put('/projects/:id/workflow-defaults', async (req) => {
    const id = parse(Id, req.params).id;
    projectDefaults(db, id);
    const b = parse(SetWorkflowDefaultBody, req.body);
    setDefault(db, id, b.purpose, b.workflow_id);
    return projectDefaults(db, id);
  });

  // ---------- Jobs ----------
  app.post('/shots/:id/submit', async (req, reply) => {
    const job = submitShot(db, parse(Id, req.params).id, parse(SubmitShotBody, req.body));
    kick();
    return reply.status(202).send(job);
  });
  /** Every shot of the unbroken take this one is in that needs a render, each after the last. */
  app.post('/shots/:id/submit-run', async (req, reply) => {
    const list = submitRun(db, parse(Id, req.params).id);
    kick();
    return reply.status(202).send(list);
  });
  app.post('/music', async (req, reply) => {
    const list = queueMusicJobs(db, parse(MakeMusicBody, req.body));
    kick();
    return reply.status(202).send(list);
  });
  app.get('/shots/:id/takes', async (req) => listTakes(db, parse(Id, req.params).id));
  app.delete('/shots/:id/takes', async (req) => {
    const b = parse(DeleteTakesBody, req.body);
    return deleteTakes(db, parse(Id, req.params).id, b.job_ids, b.reason);
  });
  app.get('/jobs', async (req) => {
    const q = parse(
      z.object({
        project_id: z.string().optional(),
        shot_id: z.string().optional(),
        status: JobStatus.optional(),
        active: z
          .enum(['true', 'false'])
          .transform((v) => v === 'true')
          .optional(),
        group: JobGroup.optional(),
        type: JobType.optional(),
        before: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(1000).optional(),
      }),
      req.query,
    );
    return listJobs(db, q);
  });
  app.get('/queue/counts', async (req) => {
    const q = parse(z.object({ type: JobType.optional() }), req.query);
    return queueCounts(db, q.type);
  });
  app.get('/jobs/:id', async (req) => getJob(db, parse(Id, req.params).id));
  /** What the job sends to its pod: prompt, files, where each value goes, the workflow. */
  app.get('/jobs/:id/details', async (req) => jobDetails(db, parse(Id, req.params).id));
  app.get('/queue/groups', async () => queueGroups(db));
  app.patch('/jobs/:id', async (req) =>
    patchJob(db, parse(Id, req.params).id, parse(PatchJobBody, req.body).note),
  );
  app.post('/jobs/:id/cancel', async (req) => {
    const id = parse(Id, req.params).id;
    cancelableJob(db, id);
    await dispatcher.cancel(id);
    kick();
    return getJob(db, id);
  });

  /** Queues the shot on hold, until what it needs is in the library and it passes the checks. */
  app.post('/shots/:id/hold', async (req, reply) => {
    const job = holdShot(db, parse(Id, req.params).id, parse(HoldShotBody, req.body ?? {}));
    kick();
    return reply.status(202).send(job);
  });
  app.post('/jobs/:id/hold', async (req) => holdJob(db, parse(Id, req.params).id));
  app.post('/jobs/:id/release', async (req) => {
    const job = releaseJob(db, parse(Id, req.params).id);
    kick();
    return job;
  });

  /** Render on another pod: the one named, or any but the current one. */
  app.post('/jobs/:id/move', async (req) => {
    const id = parse(Id, req.params).id;
    await dispatcher.move(id, parse(MoveJobBody, req.body ?? {}).pod_id);
    kick();
    return getJob(db, id);
  });

  /** Another take: same workflow version and size, a new seed unless same_seed. */
  app.post('/jobs/:id/redo', async (req, reply) => {
    const job = redoJob(db, parse(Id, req.params).id, parse(RedoBody, req.body));
    kick();
    return reply.status(202).send(job);
  });

  /** Another take that keeps this one and makes only some of its frames again. */
  app.post('/jobs/:id/redo-part', async (req, reply) => {
    const job = redoPart(db, parse(Id, req.params).id, parse(RedoPartBody, req.body));
    kick();
    return reply.status(202).send(job);
  });

  /** Draws a finished take bigger, with the same action and sound. */
  app.post('/jobs/:id/upscale', async (req, reply) => {
    const job = upscaleTake(db, parse(Id, req.params).id, parse(UpscaleBody, req.body ?? {}));
    kick();
    return reply.status(202).send(job);
  });
  /** Goes back to the take as it was rendered. */
  app.delete('/jobs/:id/upscale', async (req) => removeUpscale(db, parse(Id, req.params).id));

  // ---------- Preflight, batches, cut, costs ----------
  app.get('/shots/:id/preflight', async (req) => {
    const q = parse(z.object({ workflow_id: z.string().optional() }), req.query);
    return preflight(db, parse(Id, req.params).id, q);
  });
  /** Where some shots stand on the way to a render, for a scene directed in the chat. */
  app.get('/projects/:id/ready', async (req) => {
    const q = parse(z.object({ shots: z.string().min(1).max(20000) }), req.query);
    return shotsReady(db, parse(Id, req.params).id, q.shots.split(','));
  });
  app.put('/shots/:id/cut', async (req) =>
    setCut(db, parse(Id, req.params).id, parse(CutBody, req.body).job_id),
  );
  app.get('/projects/:id/batch', async (req) => projectBatches(db, parse(Id, req.params).id));
  /** Stages shots (all of them when shot_ids is left out) into the draft batch. */
  app.post('/projects/:id/batch/stage', async (req) =>
    stageShots(db, parse(Id, req.params).id, parse(StageBody, req.body)),
  );
  app.post('/projects/:id/batch/send', async (req) => {
    const b = sendBatch(db, parse(Id, req.params).id);
    kick();
    return b;
  });
  /** Renders already on pods finish; the rest wait until keep going. */
  app.post('/projects/:id/batch/stop', async (req) => stopBatch(db, parse(Id, req.params).id));
  app.post('/projects/:id/batch/resume', async (req) => {
    const b = resumeBatch(db, parse(Id, req.params).id);
    kick();
    return b;
  });
  /** Takes a staged shot out of the draft batch. */
  app.delete('/projects/:id/batch/:job_id', async (req, reply) => {
    const p = parse(z.object({ id: z.string(), job_id: z.string() }), req.params);
    unstageJob(db, p.id, p.job_id);
    return reply.status(204).send();
  });
  app.get('/projects/:id/costs', async (req) => {
    const q = parse(z.object({ batch_id: z.string().optional() }), req.query);
    return projectCosts(db, parse(Id, req.params).id, q.batch_id);
  });

  /** One stream of live updates: jobs, pods, batches and project edits. */
  app.get('/events', async (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    const stop = events.subscribe(
      (e: StudioEvent) => res.write(`data: ${JSON.stringify(e)}\n\n`),
      () => res.end(),
    );
    res.on('close', () => {
      clearInterval(ping);
      stop();
    });
  });

  // ---------- Meta ----------
  app.get('/meta/sizes', async () => SIZE_PRESETS);
}
