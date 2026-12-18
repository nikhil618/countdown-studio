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

## Frontend stack

The [Countdown Studio design](https://claude.ai/artifact/R9qpUNyhqYo9AF18BXUiwJ) has eight desktop screens, a streaming chat, a live render dashboard and video playback, all for one person on one machine. A single-page React app served by the local API fits that best; nothing needs server rendering.

| Piece | Choice | Why |
| --- | --- | --- |
| Framework | React 19 + TypeScript, built with Vite | Fast local dev; the design’s screens are client-side and interactive. Next.js adds server rendering this app doesn’t need. |
| Routing | TanStack Router | Type-safe routes for the eight screens and shot or take deep links (for example `/direct/S4-C1`). |
| Server state | TanStack Query | Caching, refetch and optimistic updates for shots, takes and library; `GET /events` messages invalidate the right queries. |
| Live updates | One `EventSource` on `GET /events`; `fetch` streaming for chat turns | Chat is a POST with a streamed reply, which `EventSource` can’t send. |
| Types | zod schemas from `packages/shared` | The same request and event types as the API, so a renamed field fails the build. |
| UI primitives | Radix UI | Accessible dialogs, menus, tabs and popovers without imposing a look. |
| Styling | Tailwind CSS with the design’s colors and type as tokens | Matches the design quickly and keeps spacing consistent. |
| Local UI state | Zustand | Small: selected shot, filters, chat draft. |
| Video | Native `<video>` playing clips from `GET /files/{path}` | Clips are local MP4s; no player library needed. |
| Tests | Vitest for components, Playwright for screen flows | Playwright also covers chat streaming and the render dashboard end to end. |

The API serves the built app at `/`, so the whole studio is one local process. If you later want a desktop app, Tauri can wrap the same build.

## Milestones

| # | Milestone | What gets built | Screens it unlocks | Done when |
| --- | --- | --- | --- | --- |
| 0 | Skeleton | pnpm monorepo (`apps/api`, `apps/web`, `packages/shared`), lint, tests, CI, `.env` loading | App shell and top bar | `GET /health` passes in CI and the web shell loads. |
| 1 | Projects, shots, library | Project and shot CRUD with `expected_*` guards; versioned library with sha256 dedupe; project pins asset versions; edit, replace and remove assets; file serving | Projects, Library, New project (without story analysis) | You can create a project, bring in pinned assets and build shots that reference them. |
| 2 | One pod end to end | Pods (URL, password name in `.env`, shots at once); built-in workflows for each purpose plus custom upload, duplicate, mapping, preview, test render and per-purpose defaults; submit one shot; poll; save the clip to disk | Workflows | A real clip comes back from a RunPod pod and is attached to its shot. |
| 3 | Director and asset builder | Cloud LLM adapter; versioned system prompts for every LLM job (built-in defaults, your edits, preview, reset); in-process agent loop with the MVP tool set; chat stream, history, session lock, proposals (accept or keep mine); story analysis; H3 prompt writing; asset builds with image-workflow looks | Direct, Takes and prompt, Build an asset, New project (complete), Prompts (to be designed) | From a story, the Director builds the shots and missing assets, writes prompts and stages a render that comes back from a pod. |
| 4 | Pod pool and dispatcher | Many pods with per-pod concurrency and health; node and model check; asset sync cached by sha256; move a render to another pod; retry when a pod dies; resume | Render (pods panel) | 20 shots spread across 3 pods, surviving one pod being killed mid-run. |
| 5 | Batch, takes and costs | Preflight; stage, send, stop, keep going, discard; redo; takes with cut and notes; GPU time and Director tokens per shot; `GET /events` | Render (complete), Takes (complete) | A whole storyboard stages and sends in two calls, with live progress and a cost table. |
| 6 | Hardening | Timeouts, logging, backups of the local database, error reporting in the UI | All | A week of real use without lost work. |

Milestones 0 to 5 are the MVP. Backend and frontend for a milestone ship together, so each screen is usable as soon as its routes exist.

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
| Frontend | Built from your Countdown Studio design: eight screens, served by the local API. Stack under Frontend stack (proposed, awaiting sign-off). |

Open question: which cloud LLM provider or providers should the Director use first?
