import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ArchiveProjectBody,
  CreateProjectBody,
  CreateShotsBody,
  DeleteProjectBody,
  DeleteShotBody,
  PatchProjectBody,
  PatchShotBody,
  PinAssetBody,
  SetJoinBody,
  SetSceneCardBody,
  SetSceneLookBody,
  ShotMaterialsBody,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { notFound, parse } from '../lib/http.js';
import {
  archiveProject,
  createProject,
  deleteProject,
  getProject,
  listProjects,
  patchProject,
  pinAsset,
  projectAssetList,
  unpinAsset,
} from '../store/projects.js';
import { saveSceneCard } from '../store/cards.js';
import { setSceneLook } from '../store/looks.js';
import { setJoin } from '../store/joins.js';
import { createShots, deleteShot, getShot, patchShot, setMaterials } from '../store/shots.js';

const Id = z.object({ id: z.string() });
const PinParams = z.object({ id: z.string(), assetId: z.string() });

export async function projectRoutes(app: FastifyInstance, opts: { db: Db }) {
  const { db } = opts;

  app.get('/projects', async () => listProjects(db));

  app.post('/projects', async (req, reply) => {
    return reply.status(201).send(createProject(db, parse(CreateProjectBody, req.body)));
  });

  app.get('/projects/:id', async (req) => getProject(db, parse(Id, req.params).id));

  app.patch('/projects/:id', async (req) =>
    patchProject(db, parse(Id, req.params).id, parse(PatchProjectBody, req.body)),
  );

  app.delete('/projects/:id', async (req, reply) => {
    deleteProject(db, parse(Id, req.params).id, parse(DeleteProjectBody, req.body).confirmation);
    return reply.status(204).send();
  });

  app.put('/projects/:id/archived', async (req) =>
    archiveProject(db, parse(Id, req.params).id, parse(ArchiveProjectBody, req.body).archived),
  );

  // Assets brought into a project, each pinned at a version.
  app.get('/projects/:id/assets', async (req) => {
    const { id } = parse(Id, req.params);
    getProject(db, id);
    return projectAssetList(db, id);
  });

  app.put('/projects/:id/assets/:assetId', async (req) => {
    const p = parse(PinParams, req.params);
    return pinAsset(db, p.id, p.assetId, parse(PinAssetBody, req.body));
  });

  app.delete('/projects/:id/assets/:assetId', async (req) => {
    const p = parse(PinParams, req.params);
    return unpinAsset(db, p.id, p.assetId);
  });

  app.put('/projects/:id/scene-card', async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(SetSceneCardBody, req.body);
    if (!getProject(db, id).parts.some((p) => p.title === b.part)) throw notFound('Scene');
    saveSceneCard(db, id, b.part, b.card);
    return getProject(db, id);
  });

  app.put('/projects/:id/scene-look', async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(SetSceneLookBody, req.body);
    if (!getProject(db, id).parts.some((p) => p.title === b.part)) throw notFound('Scene');
    setSceneLook(db, id, b);
    return getProject(db, id);
  });

  // Shots
  app.post('/projects/:id/shots', async (req, reply) => {
    const result = createShots(db, parse(Id, req.params).id, parse(CreateShotsBody, req.body));
    return reply.status(result.deduplicated ? 200 : 201).send(result);
  });

  app.get('/shots/:id', async (req) => getShot(db, parse(Id, req.params).id));

  app.patch('/shots/:id', async (req) =>
    patchShot(db, parse(Id, req.params).id, parse(PatchShotBody, req.body)),
  );

  app.delete('/shots/:id', async (req, reply) => {
    deleteShot(db, parse(Id, req.params).id, parse(DeleteShotBody, req.body).expected_revision);
    return reply.status(204).send();
  });

  app.put('/shots/:id/join', async (req) =>
    setJoin(db, parse(Id, req.params).id, parse(SetJoinBody, req.body)),
  );

  app.put('/shots/:id/materials', async (req) =>
    setMaterials(db, parse(Id, req.params).id, parse(ShotMaterialsBody, req.body)),
  );
}
