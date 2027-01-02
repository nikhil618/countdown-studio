import { z } from 'zod';
import { reportPageError } from './report';
import { noteBuild, useUpdate } from './update';
import {
  JobDetails,
  BlockoutPlay,
  ShotBlockouts,
  ShotStoryboards,
  StoryboardChat,
  StoryboardSummary,
  type UseStoryboardBody,
  type MakeBlockoutBody,
  Backup,
  Cleanup,
  type CleanupBody,
  CleanupResult,
  Backups,
  ProblemList,
  SystemInfo,
  SystemSettings,
  type PatchSystemSettings,
  type AcceptProposalBody,
  Batch,
  Costs,
  Preflight,
  ShotReady,
  ShotRender,
  PreflightProblem,
  ProjectBatches,
  StageResult,
  type RedoBody,
  type RedoPartBody,
  type StageBody,
  Asset,
  AssetDetail,
  type AssetKind,
  type CreateProjectBody,
  type CreateShotsBody,
  type SetJoinBody,
  HealthResponse,
  ImportResult,
  ImportDraft,
  ImportSummary,
  ImportUploaded,
  type ImportContent,
  type StartImportBody,
  CombineTagResult,
  type CombineTagBody,
  type PatchAssetBody,
  type EditAssetBody,
  type UseVersionBody,
  type CheckWordsBody,
  UploadedPicture,
  WordsCheck,
  type PatchProjectBody,
  Project,
  ProjectAsset,
  ProjectDetail,
  type ExportBody,
  Film,
  FilmExport,
  Trim,
  type TakeReason,
  Job,
  Pod,
  ProjectWorkflowDefaults,
  WorkflowDefaults,
  WorkflowDetail,
  WorkflowFamily,
  type CreatePodBody,
  type JobGroup,
  type JobStatus,
  type JobType,
  QueueCounts,
  type CreateWorkflowBody,
  type PatchPodBody,
  type HoldShotBody,
  type SubmitShotBody,
  type TestWorkflowBody,
  type MakeMusicBody,
  type WorkflowMapping,
  type WorkflowPurpose,
  LlmSettingsView,
  LlmTestResult,
  LlmDebugCall,
  AttachmentView,
  type Attachment,
  PromptInfo,
  PromptPreview,
  type PromptPurpose,
  AssetBuild,
  ChatHistory,
  ConversationList,
  type PatchConversationBody,
  Proposal,
  Shot,
  StoryAnalysis,
  type BuildKind,
  type BuildRef,
  type ChatEvent,
  type PatchShotBody,
  type SetSceneCardBody,
  type SetSceneLookBody,
  type DraftCardsBody,
  DraftCardsResult,
  type ShotMaterialsBody,
  type UpscaleBody,
} from '@studio/shared';

/** An API error carrying the server's `detail` (a string or a `{ code, message }` object). */
export class ApiError extends Error {
  constructor(
    public status: number,
    public detail: unknown,
    /** For unexpected failures: the request's id in the studio's log file. */
    public ref?: string,
  ) {
    const text =
      typeof detail === 'string'
        ? detail
        : ((detail as { message?: string } | null)?.message ?? `Request failed (${status})`);
    super(ref ? `${text} The log has the details under ${ref}.` : text);
    this.name = 'ApiError';
  }
  get code(): string | undefined {
    return (this.detail as { code?: string } | null)?.code;
  }
}

const HEALTH = '/api/health';

async function call<T>(
  method: string,
  url: string,
  schema: { parse: (v: unknown) => T } | null,
  body?: unknown,
): Promise<T> {
  const init: RequestInit = { method, headers: { accept: 'application/json' } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
  }
  const res = await fetch(url, init);
  if (!res.ok) {
    const err = (await res.json().catch(() => ({ detail: res.statusText }))) as {
      detail?: unknown;
      ref?: string;
    };
    throw new ApiError(res.status, err.detail, err.ref);
  }
  if (res.status === 204 || !schema) return undefined as T;
  const data: unknown = await res.json();
  try {
    return schema.parse(data);
  } catch (e) {
    // An answer the web app can't read is a studio bug, even when the screen copes with it. Unless
    // the studio was updated under this page; then the page only needs a reload.
    const bad = new Error(`${method} ${url.split('?')[0]} came back in the wrong shape: ${e}`);
    if (url === HEALTH) reportPageError(bad);
    else
      void api
        .health()
        .catch(() => undefined)
        .then(() => useUpdate.getState().updated || reportPageError(bad));
    throw e;
  }
}

const upload = (fields: Record<string, string | undefined>, file: File) => {
  // Text fields must come before the file.
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) fd.append(k, v);
  fd.append('file', file);
  return fd;
};

const chatQuery = (shotId?: string) =>
  shotId ? `?${new URLSearchParams({ shot_id: shotId })}` : '';

export const api = {
  health: async () => {
    const h = await call('GET', HEALTH, HealthResponse);
    noteBuild(h.build);
    return h;
  },
  system: () => call('GET', '/api/system', SystemInfo),
  systemSettings: () => call('GET', '/api/settings/system', SystemSettings),
  setSystemSettings: (body: PatchSystemSettings) =>
    call('PUT', '/api/settings/system', SystemSettings, body),
  problems: (q: { unseen?: boolean; limit?: number } = {}) => {
    const qs = new URLSearchParams();
    if (q.unseen) qs.set('unseen', 'true');
    if (q.limit) qs.set('limit', String(q.limit));
    return call('GET', `/api/problems${qs.size ? `?${qs}` : ''}`, ProblemList);
  },
  markProblemsSeen: (ids?: string[]) =>
    call('POST', '/api/problems/seen', z.object({ marked: z.number() }), { ids }),
  deleteProblem: (id: string) => call('DELETE', `/api/problems/${id}`, null),
  clearProblems: () => call('POST', '/api/problems/delete', z.object({ deleted: z.number() }), {}),
  cleanup: (days: number) => call('GET', `/api/cleanup?older_than_days=${days}`, Cleanup),
  /** Deletes old takes and files for good. */
  cleanUp: (body: CleanupBody) => call('POST', '/api/cleanup', CleanupResult, body),
  backups: () => call('GET', '/api/backups', Backups),
  backupNow: () => call('POST', '/api/backups', Backup),

  projects: () => call('GET', '/api/projects', z.array(Project)),
  project: (id: string) => call('GET', `/api/projects/${id}`, ProjectDetail),
  createProject: (body: CreateProjectBody) => call('POST', '/api/projects', ProjectDetail, body),
  patchProject: (id: string, body: PatchProjectBody) =>
    call('PATCH', `/api/projects/${id}`, ProjectDetail, body),
  /** Puts a project away, or brings it back. */
  archiveProject: (id: string, archived: boolean) =>
    call('PUT', `/api/projects/${id}/archived`, ProjectDetail, { archived }),
  deleteProject: (id: string, confirmation: string) =>
    call('DELETE', `/api/projects/${id}`, null, { confirmation }),
  pinAsset: (projectId: string, assetId: string, version?: number) =>
    call('PUT', `/api/projects/${projectId}/assets/${assetId}`, z.array(ProjectAsset), { version }),
  /** Brings a library asset into the project under the name the project uses for it. */
  useAssetAs: (projectId: string, assetId: string, name?: string) =>
    call('PUT', `/api/projects/${projectId}/assets/${assetId}`, z.array(ProjectAsset), { name }),
  unpinAsset: (projectId: string, assetId: string) =>
    call('DELETE', `/api/projects/${projectId}/assets/${assetId}`, z.array(ProjectAsset)),

  library: (q: { kind?: AssetKind; project_id?: string } = {}) => {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]);
    return call('GET', `/api/library${qs.size ? `?${qs}` : ''}`, z.array(Asset));
  },
  asset: (kind: AssetKind, id: string) => call('GET', `/api/library/${kind}/${id}`, AssetDetail),
  importAsset: (
    fields: { kind: AssetKind; name?: string; project_id?: string; tags?: string },
    file: File,
  ) => call('POST', '/api/library/import', ImportResult, upload(fields, file)),
  patchAsset: (kind: AssetKind, id: string, body: PatchAssetBody) =>
    call('PATCH', `/api/library/${kind}/${id}`, AssetDetail, body),
  /** Stores a picture for an edit; it is on no asset until the edit is saved. */
  uploadPicture: (file: File) =>
    call('POST', '/api/library/pictures', UploadedPicture, upload({}, file)),
  editAsset: (kind: AssetKind, id: string, body: EditAssetBody) =>
    call('POST', `/api/library/${kind}/${id}/edit`, AssetDetail, body),
  useVersion: (kind: AssetKind, id: string, body: UseVersionBody) =>
    call('POST', `/api/library/${kind}/${id}/current`, AssetDetail, body),
  checkWords: (body: CheckWordsBody) => call('POST', '/api/library/check-words', WordsCheck, body),
  replaceAsset: (kind: AssetKind, id: string, file: File) =>
    call('POST', `/api/library/${kind}/${id}/versions`, ImportResult, upload({}, file)),
  deleteAsset: (kind: AssetKind, id: string) => call('DELETE', `/api/library/${kind}/${id}`, null),
  tags: () =>
    call('GET', '/api/library/tags', z.array(z.object({ tag: z.string(), count: z.number() }))),
  combineTag: (body: Partial<CombineTagBody> & { tag: string }) =>
    call('POST', '/api/library/combine', CombineTagResult, body),

  pods: () => call('GET', '/api/pods', z.array(Pod)),
  createPod: (body: CreatePodBody) => call('POST', '/api/pods', Pod, body),
  patchPod: (id: string, body: PatchPodBody) => call('PATCH', `/api/pods/${id}`, Pod, body),
  deletePod: (id: string) => call('DELETE', `/api/pods/${id}`, null),
  checkPod: (id: string) => call('POST', `/api/pods/${id}/check`, Pod, {}),

  workflows: () => call('GET', '/api/workflows', z.array(WorkflowFamily)),
  workflow: (id: string) => call('GET', `/api/workflows/${id}`, WorkflowDetail),
  createWorkflow: (body: CreateWorkflowBody) =>
    call('POST', '/api/workflows', WorkflowDetail, body),
  setMapping: (id: string, m: WorkflowMapping) =>
    call('PUT', `/api/workflows/${id}/mapping`, WorkflowDetail, m),
  duplicateWorkflow: (id: string) =>
    call('POST', `/api/workflows/${id}/duplicate`, WorkflowDetail, {}),
  useWorkflow: (id: string) => call('POST', `/api/workflows/${id}/use`, WorkflowDetail),
  deleteWorkflow: (id: string) => call('DELETE', `/api/workflows/${id}`, null),
  makeMusic: (body: MakeMusicBody) => call('POST', '/api/music', z.array(Job), body),
  testWorkflow: (id: string, body: TestWorkflowBody) =>
    call('POST', `/api/workflows/${id}/test`, Job, body),
  previewShot: (workflowId: string, shotId: string) =>
    call(
      'GET',
      `/api/workflows/${workflowId}/preview?shot_id=${encodeURIComponent(shotId)}`,
      z.object({
        inputs: z.object({
          prompt: z.string(),
          width: z.number(),
          height: z.number(),
          frames: z.number().optional(),
          seed: z.number(),
          pictures: z.array(z.object({ filename: z.string() })),
          audios: z.array(z.object({ filename: z.string() })),
        }),
      }),
    ),
  defaults: () => call('GET', '/api/workflow-defaults', WorkflowDefaults),
  setDefault: (purpose: WorkflowPurpose, workflow_id: string | null) =>
    call('PUT', '/api/workflow-defaults', WorkflowDefaults, { purpose, workflow_id }),
  projectDefaults: (projectId: string) =>
    call('GET', `/api/projects/${projectId}/workflow-defaults`, ProjectWorkflowDefaults),
  setProjectDefault: (projectId: string, purpose: WorkflowPurpose, workflow_id: string | null) =>
    call('PUT', `/api/projects/${projectId}/workflow-defaults`, ProjectWorkflowDefaults, {
      purpose,
      workflow_id,
    }),

  job: (id: string) => call('GET', `/api/jobs/${id}`, Job),
  jobDetails: (id: string) => call('GET', `/api/jobs/${id}/details`, JobDetails),
  jobs: (
    q: {
      project_id?: string;
      shot_id?: string;
      status?: JobStatus;
      active?: 'true';
      group?: JobGroup;
      type?: JobType;
      before?: string;
      limit?: string;
    } = {},
  ) => {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]);
    return call('GET', `/api/jobs${qs.size ? `?${qs}` : ''}`, z.array(Job));
  },
  queueCounts: (type?: JobType) =>
    call('GET', `/api/queue/counts${type ? `?type=${type}` : ''}`, QueueCounts),
  submitShot: (shotId: string, body: SubmitShotBody = {}) =>
    call('POST', `/api/shots/${shotId}/submit`, Job, body),
  /** Queues the shot on hold until it can render. */
  holdShot: (shotId: string, body: HoldShotBody = {}) =>
    call('POST', `/api/shots/${shotId}/hold`, Job, body),
  holdJob: (id: string) => call('POST', `/api/jobs/${id}/hold`, Job),
  releaseJob: (id: string) => call('POST', `/api/jobs/${id}/release`, Job),
  submitRun: (shotId: string) => call('POST', `/api/shots/${shotId}/submit-run`, z.array(Job)),
  redoPart: (id: string, body: RedoPartBody) =>
    call('POST', `/api/jobs/${id}/redo-part`, Job, body),
  /** Draws a finished take bigger. */
  upscaleTake: (id: string, body: UpscaleBody = {}) =>
    call('POST', `/api/jobs/${id}/upscale`, Job, body),
  /** Upscales every clip the film plays that isn't full HD yet. */
  upscaleFilm: (projectId: string, body: UpscaleBody = {}) =>
    call('POST', `/api/projects/${projectId}/upscale`, z.array(Job), body),
  /** Stops the upscales that haven't finished. */
  stopUpscales: (projectId: string) =>
    call('DELETE', `/api/projects/${projectId}/upscale`, z.unknown()),
  /** Goes back to the take as it was rendered. */
  removeUpscale: (id: string) => call('DELETE', `/api/jobs/${id}/upscale`, Job),
  cancelJob: (id: string) => call('POST', `/api/jobs/${id}/cancel`, Job),
  redoJob: (id: string, body: RedoBody = {}) => call('POST', `/api/jobs/${id}/redo`, Job, body),
  preflight: (shotId: string) => call('GET', `/api/shots/${shotId}/preflight`, Preflight),
  shotsReady: (projectId: string, ids: string[]) =>
    call('GET', `/api/projects/${projectId}/ready?shots=${ids.join(',')}`, z.array(ShotReady)),
  setCut: (shotId: string, job_id: string | null) =>
    call('PUT', `/api/shots/${shotId}/cut`, Shot, { job_id }),
  batches: (projectId: string) => call('GET', `/api/projects/${projectId}/batch`, ProjectBatches),
  stage: (projectId: string, body: StageBody = {}) =>
    call('POST', `/api/projects/${projectId}/batch/stage`, StageResult, body),
  sendBatch: (projectId: string) => call('POST', `/api/projects/${projectId}/batch/send`, Batch),
  stopBatch: (projectId: string) => call('POST', `/api/projects/${projectId}/batch/stop`, Batch),
  resumeBatch: (projectId: string) =>
    call('POST', `/api/projects/${projectId}/batch/resume`, Batch),
  unstage: (projectId: string, jobId: string) =>
    call('DELETE', `/api/projects/${projectId}/batch/${jobId}`, null),
  costs: (projectId: string, batchId?: string) =>
    call('GET', `/api/projects/${projectId}/costs${batchId ? `?batch_id=${batchId}` : ''}`, Costs),
  /** Render on the pod named, or on any pod but its current one. */
  moveJob: (id: string, pod_id: string | null = null) =>
    call('POST', `/api/jobs/${id}/move`, Job, { pod_id }),
  noteJob: (id: string, note: string) => call('PATCH', `/api/jobs/${id}`, Job, { note }),

  llmSettings: () => call('GET', '/api/director/model', LlmSettingsView),
  setLlmSettings: (body: Partial<Omit<LlmSettingsView, 'key_set'>>) =>
    call('PUT', '/api/director/model', LlmSettingsView, body),
  testLlm: () => call('POST', '/api/director/model/test', LlmTestResult, {}),
  debugCalls: (q: { turn_id?: string; build_id?: string; project_id?: string; limit?: number }) => {
    const qs = new URLSearchParams(
      Object.entries(q)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, String(v)]),
    );
    return call('GET', `/api/director/debug?${qs}`, z.array(LlmDebugCall));
  },
  clearDebug: () => call('DELETE', '/api/director/debug', null),

  prompts: (projectId?: string) =>
    call(
      'GET',
      `/api/prompts${projectId ? `?project_id=${encodeURIComponent(projectId)}` : ''}`,
      z.array(PromptInfo),
    ),
  savePrompt: (purpose: PromptPurpose, text: string, project_id?: string) =>
    call('POST', `/api/prompts/${purpose}/versions`, PromptInfo, { text, project_id }),
  activatePrompt: (purpose: PromptPurpose, version: number, project_id?: string) =>
    call('POST', `/api/prompts/${purpose}/activate`, PromptInfo, { version, project_id }),
  resetPrompt: (purpose: PromptPurpose, project_id?: string) =>
    call('POST', `/api/prompts/${purpose}/reset`, PromptInfo, { project_id }),
  keepPrompt: (purpose: PromptPurpose, project_id?: string) =>
    call('POST', `/api/prompts/${purpose}/keep`, PromptInfo, { project_id }),
  previewPrompt: (
    purpose: PromptPurpose,
    body: { text?: string; project_id?: string; shot_id?: string },
  ) => call('POST', `/api/prompts/${purpose}/preview`, PromptPreview, body),

  shot: (id: string) => call('GET', `/api/shots/${id}`, Shot),
  patchShot: (id: string, body: PatchShotBody) => call('PATCH', `/api/shots/${id}`, Shot, body),
  /** Deletes a shot for good, with its takes and its chat. */
  deleteShot: (id: string, expected_revision: number) =>
    call('DELETE', `/api/shots/${id}`, null, { expected_revision }),
  /** Whether a shot starts or ends on the take beside it. */
  setJoin: (id: string, body: SetJoinBody) => call('PUT', `/api/shots/${id}/join`, Shot, body),
  createShots: (projectId: string, body: CreateShotsBody) =>
    call('POST', `/api/projects/${projectId}/shots`, z.object({ shots: z.array(Shot) }), body),
  setMaterials: (id: string, body: ShotMaterialsBody) =>
    call('PUT', `/api/shots/${id}/materials`, Shot, body),
  /** How a shot meets the ones beside it, and how far its render is. */
  shotRender: (id: string) => call('GET', `/api/shots/${id}/render`, ShotRender),
  blockouts: (shotId: string) => call('GET', `/api/shots/${shotId}/blockouts`, ShotBlockouts),
  /** Describes a new version, or a change to one. It is written and drawn in the background. */
  makeBlockout: (shotId: string, body: MakeBlockoutBody) =>
    call('POST', `/api/shots/${shotId}/blockouts`, ShotBlockouts, body),
  /** Draws a version again at the length its shot has now. */
  fitBlockout: (id: string) => call('POST', `/api/blockouts/${id}/fit`, ShotBlockouts),
  /** The 3D scene of a version, to play it live. */
  blockoutScene: (id: string) => call('GET', `/api/blockouts/${id}/scene`, BlockoutPlay),
  cancelBlockout: (id: string) => call('POST', `/api/blockouts/${id}/cancel`, ShotBlockouts),
  /** The version the shot's renders follow, or none. */
  setGuide: (shotId: string, blockout_id: string | null) =>
    call('PUT', `/api/shots/${shotId}/guide`, ShotBlockouts, { blockout_id }),
  /** Every shot's storyboard, for the Library. */
  allStoryboards: () => call('GET', '/api/storyboards', z.array(StoryboardSummary)),
  storyboards: (shotId: string) => call('GET', `/api/shots/${shotId}/storyboards`, ShotStoryboards),
  /** The chat where a shot's storyboard is planned and drawn. */
  storyboardChat: (shotId: string) =>
    call('GET', `/api/shots/${shotId}/storyboard-chat`, StoryboardChat),
  storyboardMessage: (shotId: string, text: string, attachments: Attachment[]) =>
    call('POST', `/api/shots/${shotId}/storyboard-chat`, StoryboardChat, { text, attachments }),
  /** Draws one panel, for the first time or again, with new words when given. */
  drawPanel: (id: string, n: number, view?: string) =>
    call('POST', `/api/storyboards/${id}/panels/${n}/retake`, ShotStoryboards, { view }),
  /** Which take of a panel goes in the storyboard. */
  pickPanel: (id: string, n: number, job_id: string) =>
    call('PUT', `/api/storyboards/${id}/panels/${n}/pick`, ShotStoryboards, { job_id }),
  deleteStoryboard: (id: string) => call('DELETE', `/api/storyboards/${id}`, ShotStoryboards),
  mergeStoryboard: (id: string) =>
    call('POST', `/api/storyboards/${id}/merge`, ShotStoryboards, {}),
  /** The merged storyboard a shot follows, or none. */
  useStoryboard: (shotId: string, body: UseStoryboardBody) =>
    call('PUT', `/api/shots/${shotId}/storyboard`, ShotStoryboards, body),
  takes: (shotId: string) => call('GET', `/api/shots/${shotId}/takes`, z.array(Job)),
  /** Deletes finished takes for good; the shot stays. */
  deleteTakes: (shotId: string, job_ids: string[], reason?: TakeReason) =>
    call('DELETE', `/api/shots/${shotId}/takes`, Shot, { job_ids, reason }),
  film: (projectId: string) => call('GET', `/api/projects/${projectId}/film`, Film),
  /** Puts the newest take of every shot in the cut. */
  cutLatest: (projectId: string) => call('POST', `/api/projects/${projectId}/cut/latest`, Film),
  /** What the film leaves out at each end of a take. The clip file never changes. */
  trimTake: (jobId: string, trim: Trim) => call('PUT', `/api/jobs/${jobId}/trim`, Trim, trim),
  exports: (projectId: string) =>
    call('GET', `/api/projects/${projectId}/exports`, z.array(FilmExport)),
  exportFilm: (projectId: string, body: ExportBody = {}) =>
    call('POST', `/api/projects/${projectId}/exports`, FilmExport, body),
  /** Stops an export, or deletes a finished one and its file. */
  deleteExport: (id: string) => call('DELETE', `/api/exports/${id}`, z.unknown()),
  setSceneCard: (projectId: string, body: SetSceneCardBody) =>
    call('PUT', `/api/projects/${projectId}/scene-card`, ProjectDetail, body),
  /** Settles what a character wears in a scene; its shots then use that picture. */
  setSceneLook: (projectId: string, body: SetSceneLookBody) =>
    call('PUT', `/api/projects/${projectId}/scene-look`, ProjectDetail, body),
  /** Has the model write a scene's cards. Saved as they come; the ones there stay. */
  draftCards: (projectId: string, body: DraftCardsBody) =>
    call('POST', `/api/projects/${projectId}/draft-cards`, DraftCardsResult, body),
  assistShot: (id: string, request: string) =>
    call('POST', `/api/shots/${id}/assist`, z.object({ description: z.string() }), { request }),
  writePrompt: (id: string, notes = '') =>
    call(
      'POST',
      `/api/shots/${id}/write-prompt`,
      z.object({
        prompt_sections: z.record(z.string(), z.string()),
        /** The shot's revision it was written for: adding a voice moves it on. */
        revision: z.number(),
        chars: z.number(),
        rewritten: z.boolean().optional(),
        problems: z.array(PreflightProblem).default([]),
        warnings: z.array(PreflightProblem).default([]),
      }),
      { notes },
    ),
  storyAnalysis: (projectId: string) =>
    call('POST', `/api/projects/${projectId}/story-analysis`, StoryAnalysis, {}),

  /** One Director chat: a shot's own, or with no shot, Whole film. */
  chatHistory: (projectId: string, shotId?: string) =>
    call('GET', `/api/projects/${projectId}/chat/history${chatQuery(shotId)}`, ChatHistory),
  freshChat: (projectId: string, shotId?: string) =>
    call(
      'POST',
      `/api/projects/${projectId}/chat/fresh${chatQuery(shotId)}`,
      z.object({ cleared: z.number() }),
      {},
    ),
  cancelChat: (projectId: string) =>
    call('POST', `/api/projects/${projectId}/chat/cancel`, z.object({ running: z.boolean() }), {}),
  compactChat: (projectId: string) =>
    call(
      'POST',
      `/api/projects/${projectId}/chat/compact`,
      z.object({ compacted: z.number() }),
      {},
    ),
  restorePrompt: (projectId: string, id: string) =>
    call(
      'POST',
      `/api/projects/${projectId}/chat/proposals/${id}/restore`,
      z.object({ proposal: Proposal, shot: Shot.nullable() }),
    ),
  decideProposal: (
    projectId: string,
    id: string,
    accept: boolean,
    edits: AcceptProposalBody = {},
  ) =>
    call(
      'POST',
      `/api/projects/${projectId}/chat/proposals/${id}/${accept ? 'accept' : 'decline'}`,
      z.object({ proposal: Proposal, shot: Shot.nullable() }),
      edits,
    ),

  builds: (projectId?: string, assetId?: string) => {
    const q = new URLSearchParams({
      ...(projectId && { project_id: projectId }),
      ...(assetId && { asset_id: assetId }),
    }).toString();
    return call('GET', `/api/asset-builds${q ? `?${q}` : ''}`, z.array(AssetBuild));
  },
  conversations: (projectId: string) =>
    call('GET', `/api/projects/${projectId}/conversations`, ConversationList),
  patchConversation: (key: string, body: PatchConversationBody) =>
    call(
      'PATCH',
      `/api/conversations/${encodeURIComponent(key)}`,
      z.object({
        key: z.string(),
        starred: z.boolean(),
        tags: z.array(z.string()),
        archived: z.boolean(),
      }),
      body,
    ),
  /** Deletes a chat for good: a build with its pictures, or the Director chat. */
  deleteConversation: (key: string) =>
    call(
      'DELETE',
      `/api/conversations/${encodeURIComponent(key)}`,
      z.object({ key: z.string(), deleted: z.boolean(), pictures: z.number() }),
    ),
  build: (id: string) => call('GET', `/api/asset-builds/${id}`, AssetBuild),
  createBuild: (body: {
    kind: BuildKind;
    name?: string;
    project_id?: string;
    edit_asset_id?: string;
    edit_from_current?: boolean;
    view_name?: string;
  }) => call('POST', '/api/asset-builds', AssetBuild, body),
  patchBuild: (
    id: string,
    body: {
      kind?: BuildKind;
      name?: string;
      exact_words?: string;
      view_name?: string;
      hold_views?: boolean;
      refs?: BuildRef[];
    },
  ) => call('PATCH', `/api/asset-builds/${id}`, AssetBuild, body),
  addView: (id: string, body: { name: string; ask?: string; note?: string }) =>
    call('POST', `/api/asset-builds/${id}/views`, AssetBuild, body),
  buildMessage: (id: string, text: string, attachments: Attachment[] = []) =>
    call('POST', `/api/asset-builds/${id}/messages`, AssetBuild, { text, attachments }),
  imports: () => call('GET', '/api/imports', z.array(ImportSummary)),
  importDraft: (id: string) => call('GET', `/api/imports/${id}`, ImportDraft),
  uploadImportFile: (file: File) =>
    call('POST', '/api/imports/files', ImportUploaded, upload({}, file)),
  startImport: (body: StartImportBody) => call('POST', '/api/imports', ImportDraft, body),
  saveImport: (id: string, body: ImportContent) =>
    call('PUT', `/api/imports/${id}`, ImportDraft, body),
  setImportStory: (id: string, path: string) =>
    call('PUT', `/api/imports/${id}/story`, ImportDraft, { path }),
  sortImport: (id: string) => call('POST', `/api/imports/${id}/sort`, ImportDraft),
  createFromImport: (id: string) => call('POST', `/api/imports/${id}/create`, ProjectDetail),
  deleteImport: (id: string) => call('DELETE', `/api/imports/${id}`, null),
  uploadAttachment: (file: File) =>
    call('POST', '/api/attachments', AttachmentView, upload({}, file)),
  acceptLook: (id: string, job_id: string) =>
    call('POST', `/api/asset-builds/${id}/look`, AssetBuild, { job_id }),
  dropLook: (id: string) => call('DELETE', `/api/asset-builds/${id}/look`, AssetBuild),
  removeView: (id: string, name: string) =>
    call('DELETE', `/api/asset-builds/${id}/views/${encodeURIComponent(name)}`, AssetBuild),
  resetViews: (id: string) => call('POST', `/api/asset-builds/${id}/views/reset`, AssetBuild),
  retryView: (id: string, name: string, note = '') =>
    call('POST', `/api/asset-builds/${id}/views/${encodeURIComponent(name)}/retry`, AssetBuild, {
      note,
    }),
  acceptView: (id: string, name: string | 'all') =>
    call(
      'POST',
      `/api/asset-builds/${id}/views/${encodeURIComponent(name)}/accept`,
      AssetBuild,
      {},
    ),
  saveBuild: (id: string, add_to_project: boolean, cover?: string) =>
    call(
      'POST',
      `/api/asset-builds/${id}/save`,
      z.object({ build: AssetBuild, asset: AssetDetail }),
      { add_to_project, cover },
    ),
};

/**
 * Sends a message to the Director and reads its events as they stream. With no text, reattaches
 * to a turn that is already running. Resolves when the turn ends.
 */
export async function streamChat(
  projectId: string,
  /** The shot whose own chat this is; with none, Whole film. */
  chatShotId: string | undefined,
  body: { text: string; shot_id?: string; attachments?: Attachment[] } | null,
  onEvent: (e: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const url = `/api/projects/${projectId}/chat/stream${chatQuery(chatShotId)}`;
  const res = await fetch(
    url,
    body
      ? {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
          body: JSON.stringify({
            ...body,
            ...(chatShotId ? { chat: 'shot', shot_id: chatShotId } : { chat: 'film' }),
          }),
          signal,
        }
      : { headers: { accept: 'text/event-stream' }, signal },
  );
  if (res.status === 204) return;
  if (!res.ok) {
    const err = (await res.json().catch(() => ({ detail: res.statusText }))) as {
      detail?: unknown;
      ref?: string;
    };
    throw new ApiError(res.status, err.detail, err.ref);
  }
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (chunk.startsWith('data: ')) onEvent(JSON.parse(chunk.slice(6)) as ChatEvent);
    }
  }
}
