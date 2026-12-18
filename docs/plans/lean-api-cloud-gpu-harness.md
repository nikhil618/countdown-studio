# Lean API for a cloud GPU clip harness

Dec 18, 2026 · @Nikhil Hukkerikar

## Summary

The legacy Director Studio backend has 146 endpoints. A harness whose job is to submit clip jobs to rented cloud GPUs at scale needs about **82 of them** in the first build, a further handful later, including the Director agent that uses a cloud LLM to author and direct shots, and none of the local GPU sharing routes.

The recommended spine is: **projects → shots that reference library assets → preflight → stage many jobs → send to a pool of GPUs → poll or stream job status**. Numbers in brackets below (like #85) are row numbers from the legacy endpoint index.

| Tier | What | Legacy routes | Lean routes |
| --- | --- | --- | --- |
| 1. Build first | Projects, shots, library, H3 jobs, batch dispatch, ComfyUI workflows, Director LLM, pods, asset builder, versioned library | \~66 | \~82 |
| 2. Add when needed | Workflow profiles, asset generation, continuity, Layouts | \~20 | \~8 |
| 3. Only with an agent | Agent tools API | 11 | 4 or an MCP server |
| Drop | Director runtime, local VRAM sharing, music, library extras | \~25 | 0 |

## Screens in the Countdown Studio design

Each screen in the [Countdown Studio design](https://claude.ai/artifact/R9qpUNyhqYo9AF18BXUiwJ) and the routes it calls. Routes marked **new** are not in the legacy backend; they are listed under Tier 1, “Added for the design”.

| Screen | What the person does there | Routes it needs |
| --- | --- | --- |
| Top bar | Switch screens, see the project and how many pods are working | `GET /projects/{id}`, `GET /pods`, `GET /events` |
| Projects | See the current project’s progress, open another, start a new one | `GET /projects` (with planned and rendered counts), `GET /projects/{id}` |
| New project | Name, paste a story or idea, set the direction (look and feel, or copy another project’s), bring in library references, see the cast and voices the story needs, build what’s missing | `POST /projects`, **new** `POST /story-analysis`, `GET /library`, **new** `PUT /projects/{id}/assets/{asset_id}` |
| Direct | Chat with the Director; accept or keep your own version of a proposed change; browse the shot strip by part; edit a shot’s description, refs and voices; see preflight checks; render one shot or stage all; stop a render | `POST /projects/{id}/chat/stream`, `GET …/chat/history`, **new** `POST …/chat/proposals/{id}/accept` and `/decline`, `GET/PATCH /shots/{id}`, `PUT /shots/{id}/materials`, `GET /shots/{id}/preflight`, `POST /projects/{id}/batch/stage`, `POST /jobs/{id}/cancel`, `GET/PUT /director/model` |
| Takes and prompt | Play takes, choose the one in the cut, note a take, read or edit the six-section H3 prompt, make the next take with a seed and size | `GET /shots/{id}/video-generations`, **new** `PUT /shots/{id}/cut`, **new** `PATCH /jobs/{id}` (note), `POST /shots/{id}/prompt`, `PATCH /shots/{id}`, `POST /jobs/{id}/redo`, `GET /meta/h3` |
| Render | Watch the batch, stop it or keep going, see finished clips on disk, see pod health, move a stuck render to another pod or discard it, add a pod (URL, password name in `.env`, shots at once), see GPU time and Director tokens per shot | `GET /projects/{id}/batch`, `POST …/batch/stop`, **new** `POST …/batch/resume`, **new** `POST /jobs/{id}/move`, `POST /jobs/{id}/cancel`, **new** `GET/POST/PATCH/DELETE /pods`, **new** `GET /projects/{id}/costs`, `GET /files/{path}` |
| Library | Filter by kind or this project, import files, see where an asset is used, replace its file (a new version), lock its exact prompt words, bring it into or out of this project, remove it (refused while shots use it) | `GET /library`, `POST /library/import`, `GET/PATCH/DELETE /library/{kind}/{id}`, **new** `GET/POST /library/{kind}/{id}/versions`, **new** `PUT/DELETE /projects/{id}/assets/{asset_id}` |
| Build an asset | Describe an asset to the Director, get looks generated on the pods, try again or accept, see everything tried, name it, set the exact prompt words, pass the checks, save it to the library | **new** `/asset-builds` routes (create, read, chat stream, make variants, accept, save) |
| Workflows | See versions, upload a new one, map studio inputs to nodes with a live example for a shot, test render, use a version, check each pod has the nodes and models | `GET/POST /workflows`, `PUT /workflows/{id}/mapping`, **new** `GET /workflows/{id}/preview?shot_id`, `POST /workflows/{id}/test`, `POST /workflows/{id}/activate`, **new** `GET /pods/{id}/check` |

Two things in the design change the data model: library assets are **versioned**, and a project **pins** the version it started with until you switch it. The Director’s token use is also counted per shot, next to GPU time.

## Tier 1: build first

### System

| Keep | Legacy | Notes |
| --- | --- | --- |
| `GET /health` | #1 | Add GPU pool status to the response. |
| `GET /meta/h3` | #66, #67 | Merge resolution presets and provider info into one call. |
| `GET /files/{path}` | #3 | Serves assets and clips from local disk. |

### Projects

| Keep | Legacy | Notes |
| --- | --- | --- |
| `GET /projects`, `POST /projects` | #4, #5 | Drop `mode`/`authoring_mode`; one mode is enough. |
| `GET/PATCH/DELETE /projects/{id}` | #6–8 | Keep the typed delete confirmation. |

### Shots

| Keep | Legacy | Notes |
| --- | --- | --- |
| `POST /projects/{id}/shots` | #117 | Accept an array so a whole storyboard can be created in one call. Keep `request_id` idempotency. |
| `GET/PATCH /shots/{id}` | #23, #24 | PATCH covers prompt sections, duration, status (replaces the separate approve route #36). |
| `DELETE /shots/{id}` | #118 | Keep `expected_shot` guard. Archive/restore (#119) is optional. |
| `PUT /shots/{id}/materials` | #35 / #127 | The ordered Picture refs (library `asset_id` + `file_key`). Keep `expected_refs`. |
| `GET /shots/{id}/preflight` | #129 | **Asset validation.** Reports missing or unregistered refs, bad duration, no prompt. Stage and submit run the same check. |
| `POST /shots/{id}/submit` | #37 | Single-shot shortcut that stages and sends in one step. |
| `GET /shots/{id}/video-generations` | #38 | All takes for a shot. |

### Library (asset registry)

| Keep | Legacy | Notes |
| --- | --- | --- |
| `GET /library?kind&project_id` | #107 |  |
| `GET/PATCH/DELETE /library/{kind}/{id}` | #108–110 |  |
| `POST /library/import` | #113 | **Auto-register.** Hash the file (sha256) and return the existing asset if it is already registered. |

### H3 jobs

| Keep | Legacy | Notes |
| --- | --- | --- |
| `GET /jobs?project_id&shot_id&status` | #68 | One jobs resource for every job kind. |
| `GET /jobs/{id}` | #69 | Add which GPU ran it, timings and cost. |
| `POST /jobs/{id}/cancel` | #70 |  |
| `POST /jobs/{id}/resume` | #71 | Matters more on rented GPUs, where pods get preempted. |
| `POST /jobs/{id}/redo` | #89 | New seed or edited prompt, keeps the original take. |

### Batch dispatch (the “at scale” part)

| Keep | Legacy | Notes |
| --- | --- | --- |
| `GET /projects/{id}/batch` | #82 | Drafts plus the last run. |
| `POST /projects/{id}/batch/stage` | #85 | Accept many `shot_ids` per call, not one. |
| `POST /projects/{id}/batch/send` | #86 | Fan out across the GPU pool instead of one endpoint. |
| `POST /projects/{id}/batch/stop` | #87 |  |
| `DELETE /projects/{id}/batch/{job_id}` | #88 |  |
| `GET /pods` | #84 | Replaces the per-project gpu-status with a pool view. |

### ComfyUI workflows

You run your own ComfyUI workflows on the rented GPUs and tweak them often, so workflow profiles are core. The legacy flow (import, analyse, map, validate, test, activate) is right; it just needs fewer routes and versioning.

| Keep | Legacy | Notes |
| --- | --- | --- |
| `POST /workflows` | #73 | Upload the ComfyUI API-format JSON. Each upload of the same workflow becomes a new **version**, never an overwrite. |
| `GET /workflows`, `GET /workflows/{id}` | #72, #74 | List versions; the detail includes the graph analysis (nodes, inputs, candidate output nodes). |
| `PUT /workflows/{id}/mapping` | #75, #76 | Output node plus `H3BoundaryMapping` (prompt, size, frames, seed, Pictures, audio ports) in one call. Validation (#77) runs on save. |
| `POST /workflows/{id}/test` | #78, #79 | One test render on a GPU from the pool, so a tweak can be checked before a full batch. |
| `POST /workflows/{id}/activate` | #80, #81 | Makes this version the project default. |

Stage and send take an optional `workflow_id`, and every job records the exact workflow version it ran, so a take can be reproduced after the workflow changes. Your custom nodes and model files must also be on each GPU, which is part of the GPU pool setup below.

### Director: LLM shot authoring and directing

The Director agent is part of the MVP. A cloud LLM writes the screenplay into shots, picks Picture refs, writes each H3 prompt and stages renders, all through tools that call the same routes as above. The agent loop runs in-process in Node, so the legacy sidecar protocol goes away, but its envelope checks stay.

| Keep | Legacy | Notes |
| --- | --- | --- |
| `POST /projects/{id}/chat/stream` | #16, #17 | SSE turn with optional image and Markdown attachments (one multipart route replaces two). Same `ChatStreamEvent` types. |
| `GET /projects/{id}/chat/history` | #18 | Server-saved conversation. |
| `GET /projects/{id}/chat/session`, `POST …/session/cancel` | #21, #22 | One active Director session per project; closing the stream doesn’t stop the turn. |
| `POST /projects/{id}/chat/compact` | #20 | Summarise long history to fit the context window. Can also run automatically. |
| `GET/PUT /director/model` | #102, #103 | Pick the cloud provider and model at runtime. API keys come from `.env`. |
| `POST /projects/{id}/plan` | #9 | One-shot storyboard plan from the screenplay. |
| `POST /shots/{id}/assist` | #122, #123 | LLM proposes a better shot description. Returns a proposal; nothing is saved until you accept it. |
| `POST /shots/{id}/materials/suggest` | #126 | LLM suggests Picture refs from the library. |
| `POST /shots/{id}/prompt` | #130, #132–133 | `202`: writes the six-section H3 prompt in the background; poll or cancel through the chat session routes. |

**MVP tool set for the agent** (from the legacy catalogue of 23): `set_script`, `review_asset_coverage`, `plan_shots`, `save_storyboard`, `confirm_storyboard_replacement`, `append_shots`, `revise_shot`, `patch_shot_refs`, `set_shot_scene_ref`, `write_prompt`, `inspect_asset`, `get_status`, and `start_h3_video` rewritten as `stage_render` (stages into the batch instead of starting one local job). The actor-design, Layout, tail-frame and video-context tools join when their Tier 2 features do.

Keep the legacy agent rules: propose then confirm for destructive or costly actions, `expected_*` guards on every write, and `concludes_turn` to end a turn without another model call.

### Added for the design

Routes the design needs that the legacy backend never had.

| Route | Screen | Notes |
| --- | --- | --- |
| `GET/POST /pods`, `PATCH/DELETE /pods/{id}` | Render, Top bar | A pod is a ComfyUI URL, the name of its password variable in `.env`, shots at once, and an optional hourly rate. |
| `GET /pods/{id}/check` | Workflows | Confirms the pod has the custom nodes and models the active workflow needs. |
| `POST /jobs/{id}/move` | Render | Render on another pod. |
| `PATCH /jobs/{id}` | Takes | A note on a take. |
| `POST /projects/{id}/batch/resume` | Render | Keep going after a stop; stop lets running shots finish and holds the rest. |
| `GET /projects/{id}/costs` | Render | GPU time, Director tokens and dollars per shot and in total. |
| `PUT /shots/{id}/cut` | Takes | Which take is in the cut. |
| `POST /projects/{id}/chat/proposals/{pid}/accept`, `/decline` | Direct | Accept change or Keep mine on a change the Director proposed. |
| `GET/POST /library/{kind}/{id}/versions` | Library | Replace file makes a new version; old ones are kept. |
| `PUT/DELETE /projects/{id}/assets/{asset_id}` | Library, New project | Bring an asset into a project at a pinned version, switch the version, or take it out. |
| `POST /story-analysis` | New project | The LLM reads the story and returns the cast, places, props and voices it needs, matched against the library. |
| `POST /asset-builds`, `GET /asset-builds/{id}` | Build an asset | One build per asset being designed, with every look tried so far. |
| `POST /asset-builds/{id}/chat/stream` | Build an asset | The Director chat scoped to this asset. |
| `POST /asset-builds/{id}/variants`, `POST …/variants/{vid}/accept` | Build an asset | Make looks on the pods with an image workflow (Try again makes more), then accept one. |
| `POST /asset-builds/{id}/save` | Build an asset | Runs the checks and saves the asset to the library with its exact prompt words. |
| `GET /workflows/{id}/preview?shot_id` | Workflows | Shows the values the studio would put in each mapped node for that shot. |
| `GET /events` | All screens | One SSE stream for job, batch, pod and chat updates. |

Workflows also get a `kind` (`video` for H3 shots, `image` for asset looks), since Build an asset renders images on the same pods.

### Built-in and custom workflows

The studio ships **built-in** workflows, already mapped, for each purpose: shot video (H3), character, scene, prop. They live in the repo under `workflows/builtin/`, are read-only, and update with app releases. You make a **custom** one by uploading your own or duplicating a built-in and tweaking it. Each purpose has one default, set globally with an optional per-project override, and every job records the workflow and version it ran.

| Route | Notes |
| --- | --- |
| `GET /workflows?purpose&source` | Filter by purpose (`shot_video`, `character`, `scene`, `prop`) and `builtin` or `custom`. Replaces the plain list. |
| `POST /workflows/{id}/duplicate` | Copy a built-in (or custom) workflow and its mapping as a new custom workflow. |
| `GET/PUT /workflow-defaults`, `PUT /projects/{id}/workflow-defaults` | Default workflow per purpose, globally and per project. Replaces the single activate route. |

### System prompts

Every LLM job has its own system prompt, stored as a versioned template rather than in code: **director** (the main agent), **shot prompt writer** (the six-section H3 prompt), **asset builder** (one each for character, scene and prop), **story analysis**, **shot assist** and **compaction**. Built-in defaults ship in the repo under `prompts/builtin/`; your edits are saved as new versions, and you can reset to the built-in at any time. Templates take variables such as `{{project.direction}}` and `{{shot.description}}`, and every LLM call records the prompt version it used next to its token count.

| Route | Notes |
| --- | --- |
| `GET /prompts` | Every purpose with its active version and whether it is built-in or edited. |
| `GET /prompts/{purpose}`, `GET /prompts/{purpose}/versions` | The active template and its history. |
| `POST /prompts/{purpose}/versions` | Save an edited template as a new version and make it active. |
| `POST /prompts/{purpose}/activate`, `POST …/reset` | Switch to an older version, or back to the built-in. |
| `POST /prompts/{purpose}/preview` | Fill the template with a real project or shot to see exactly what the model will get. |
| `PUT /projects/{id}/prompts/{purpose}` | Optional per-project override, for example a different director voice for one film. |

The design has no screen for either yet. A **Prompts** screen (list of purposes, editor with variables and preview, version history) and Built-in and Custom tabs on Workflows would cover them.

Keep the legacy guard model throughout: `expected_*` revisions for writes that can race, `request_id` for idempotent creates, and the `draft → queued → uploading → running → succeeded | failed | cancelled` job lifecycle.

## Tier 2: add when needed

| Feature | Legacy routes | Lean version | Add it when |
| --- | --- | --- | --- |
| Managed runs (tail-frame chaining) | #90–94 (5) | Same 4–5 routes | Shots must continue from the previous shot’s last frame. |
| Video context | #39–41 (3) | Same | You continue clips from earlier video. Still experimental in legacy. |
| Layouts (reference frames, gate 1) | #26–34 (9) | `POST/DELETE /shots/{id}/layouts`, `POST …/layouts/{id}/select` | You generate a still first and approve it before spending on video. |
| JSON production storyboard | #95–100 (6) | One `POST /projects/{id}/import` that turns a storyboard JSON into shots | You author storyboards outside the app and want bulk import. |

## Tier 3: only if an agent drives the harness

The native agent-tools API (#136–146) lets an outside LLM run tools with idempotent, recoverable tasks. If Claude or another agent will drive the harness, expose the Tier 1 routes as an MCP server instead, and keep only the task record pattern (`request_id` → task id, `interrupted` never auto-replays).

## Drop

| Legacy area | Routes | Why |
| --- | --- | --- |
| Director runtime, wake, VRAM, free-comfy | #101, #104–106 | Only exists because a local LLM and ComfyUI shared one GPU. A cloud LLM and rented GPUs remove that. |
| Harness sidecar protocol | (§7) | The agent loop runs in-process in Node instead; the context, llm and tool boundary and its envelope checks stay as plain functions. |
| Music video segments and master | #10–14 | Drop unless you make music videos. |
| Library extras | #112, #114–116 | Bulk assign, vision descriptions, version replace/restore. Easy to add back later. |
| Pipelines list, `/meta/*-defaults` | #2, #42, #50, #58 | Fold into `GET /meta/h3` or the pipeline routes if Tier 2 is built. |

## New pieces the legacy API lacks

The legacy backend assumed one local GPU. Running at scale on rented GPUs needs a few things it never had:

- **GPU pool.** `POST/GET/DELETE /gpus` to register rented endpoints (base URL, provider, max concurrent jobs), with a health check on each. The health check should also confirm the GPU has the custom nodes and models your active workflow needs, ideally by building every pod from one image or template.
- **Dispatcher.** A queue that hands staged jobs to whichever GPU is free, retries on a different GPU when a pod dies, and respects per-GPU concurrency.
- **Asset sync.** Upload each referenced asset to a GPU once and cache it by sha256, so a 200-shot batch doesn’t re-upload the same character sheet 200 times. This is also where preflight catches unregistered assets.
- **Push updates.** One `GET /events` SSE stream for job progress instead of polling every job.
- **Output storage.** Download each finished clip from the pod to local disk right away, so outputs survive the pod being shut down.
- **Cost tracking.** GPU-seconds per job and per batch, so you can see what a run cost.
