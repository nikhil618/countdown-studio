# Build plan: cloud GPU clip harness

Dec 18, 2026 · @Nikhil Hukkerikar

Build a new Node.js harness in seven milestones (0 to 6), proving one GPU end to end (milestone 2) before scaling out. No code starts until you sign off on this plan. The API surface comes from [Lean API for a cloud GPU clip harness](lean-api-cloud-gpu-harness.md).

## Assumptions

- Single user, local-first, no auth (same as the legacy app).
- Everything runs locally except the render itself. Rented GPUs are RunPod pods running ComfyUI with your custom nodes and models; you start them and give the harness each pod’s URL.
- You bring your own ComfyUI workflows and tweak them; the harness maps, tests, versions and runs them.
- The legacy Python backend is reference only. Nothing is ported line by line.

## Proposed stack

| Piece | Choice | Why |
| --- | --- | --- |
| Language | TypeScript on Node 22 | Matches your Node rebuild goal; one type system front to back. |
| HTTP server | Fastify | Fast, schema-first, good SSE support. |
| Schemas | zod in a shared package | Typed requests, responses and the job event stream, shared with any UI. |
| State | SQLite (Drizzle ORM) | One file, no server to run. Holds projects, shots, assets, jobs, GPUs. |
| Job queue | Table-backed queue in SQLite | Enough for one user and tens of GPUs; avoids running Redis. |
| File storage | Local disk first - any output generated on the pod is stored on disk on job completion | Outputs survive pod shutdown. |
| GPU talk | ComfyUI HTTP + WebSocket API | `/upload/image`, `/prompt`, `/ws` progress, `/history`, `/view`. |
| Director LLM | Cloud LLM behind a small provider adapter (default: Anthropic Claude via the official TypeScript SDK); keys in .env | Tool calling and streaming are what the agent needs; the adapter keeps the model and provider swappable at runtime. |

## Milestones

| # | Milestone | What gets built | Done when |
| --- | --- | --- | --- |
| 0 | Skeleton | Monorepo (`api`, `shared`, `dispatcher`, `director`), lint, tests, CI, config and `.env` loading | `GET /health` passes in CI. |
| 1 | Projects, shots, library | Project and shot CRUD with `expected_*` guards; library import with sha256 dedupe; edit and remove assets; file serving | You can create a project, import assets and build shots that reference them. |
| 2 | One GPU end to end | Register one RunPod pod by URL; upload a workflow, map it, test render; submit one shot; poll; store the clip | A real clip comes back from a rented GPU and is attached to its shot. |
| 3 | Director agent | Cloud LLM provider adapter; in-process agent loop with the MVP tool set; chat SSE stream, history, session lock and cancel, compaction; shot assist, ref suggestions and H3 prompt writing | From a screenplay, the agent builds the storyboard, picks refs, writes prompts and stages a render that comes back from the GPU. |
| 4 | GPU pool and dispatcher | Many pods with per-pod concurrency and health checks; asset sync cached by sha256; retry on another pod when one dies; resume | 20 shots spread across 3 pods, surviving one pod being killed mid-run. |
| 5 | Batch and feedback | Preflight; stage, send, stop, discard; redo; job history; `GET /events` SSE stream | A whole storyboard stages and sends in two calls, with live progress. |
| 6 | Cost and hardening | GPU-seconds and LLM tokens per job, turn and batch; timeouts; logging | A batch report shows clips, failures and what the run cost. |

Milestones 0 to 5 are the MVP.

Tier 2 features (asset generation, managed runs, Layouts, video context, storyboard import) come after milestone 5, in the order you need them.

## Key design rules

- Every job records the GPU, the exact workflow version and seed it ran with, so any take can be reproduced.
- Writes that can race carry `expected_*` guards; creates carry `request_id` for idempotency.
- A job interrupted by a restart or a dead pod is marked, then retried by the dispatcher only if it never started rendering; otherwise it waits for a manual resume.
- Assets upload to each GPU once and are cached by hash, never re-sent per job.

## Risks

| Risk | Mitigation |
| --- | --- |
| Pods drift (different custom nodes or models) and workflows fail on some GPUs | Health check verifies the nodes and models the active workflow needs; build pods from one template. |
| Spot or community pods get preempted mid-render | Dispatcher detects lost pods via the WebSocket and heartbeat and requeues on another GPU. |
| Upload bandwidth to pods slows big batches | Hash-cached asset sync; send each asset once per pod. |
| ComfyUI API quirks across versions | Pin one ComfyUI version in the pod template; test render on every new workflow version. |
| LLM cost and long turns grow with big storyboards | Max steps per turn, history compaction, prompt caching, and token cost tracked per turn. |

## Decisions

Settled on 18 Dec 2026.

| Topic | Decision |
| --- | --- |
| GPU provider | RunPod. You start each pod and register its ComfyUI URL; the harness never provisions pods. |
| Where things run | Everything runs locally except the render. Outputs are saved to local disk when a job finishes. |
| Pod auth | Each pod needs a password. Passwords live in a local `.env` file (git-ignored), referenced by name when a pod is registered, never stored in the database or returned by the API. |
| Interface | API first. You build the frontend later, and new routes (batch queue views, job history, editing and removing assets) are added as the UI needs them. |
| Code location | The GitHub repo countdown-studio, set up for this work. |
| Shot authoring | The Director agent, using a cloud LLM to author shots and direct them, is part of the MVP (milestone 3). |

Open question: which cloud LLM provider or providers should the Director use first?
