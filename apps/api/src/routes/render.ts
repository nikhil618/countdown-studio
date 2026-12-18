import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreatePodBody,
  CreateWorkflowBody,
  DuplicateWorkflowBody,
  JobStatus,
  MoveJobBody,
  PatchJobBody,
  PatchPodBody,
  SIZE_PRESETS,
  SetWorkflowDefaultBody,
  SubmitShotBody,
  TestWorkflowBody,
  WorkflowPurpose,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { parse } from '../lib/http.js';
import type { Dispatcher } from '../render/dispatcher.js';
import {
  cancelableJob,
  getJob,
  listJobs,
  listTakes,
  patchJob,
  previewShot,
  submitShot,
  testWorkflow,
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

const Id = z.object({ id: z.string() });

export async function renderRoutes(app: FastifyInstance, opts: { db: Db; dispatcher: Dispatcher }) {
  const { db, dispatcher } = opts;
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
  app.get('/shots/:id/takes', async (req) => listTakes(db, parse(Id, req.params).id));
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
        limit: z.coerce.number().int().min(1).max(1000).optional(),
      }),
      req.query,
    );
    return listJobs(db, q);
  });
  app.get('/jobs/:id', async (req) => getJob(db, parse(Id, req.params).id));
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

  /** Render on another pod: the one named, or any but the current one. */
  app.post('/jobs/:id/move', async (req) => {
    const id = parse(Id, req.params).id;
    await dispatcher.move(id, parse(MoveJobBody, req.body ?? {}).pod_id);
    kick();
    return getJob(db, id);
  });

  // ---------- Meta ----------
  app.get('/meta/sizes', async () => SIZE_PRESETS);
}
