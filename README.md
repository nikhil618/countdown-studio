# Countdown Studio

A local studio for directing AI video. A cloud LLM (the Director) turns a story into shots,
and the shots render on your own ComfyUI workflows running on rented RunPod GPUs. Everything
except the rendering and the LLM calls stays on your machine.

Plans: [build plan](docs/plans/build-plan-cloud-gpu-harness.md) ·
[API shortlist](docs/plans/lean-api-cloud-gpu-harness.md)

## Layout

| Folder            | What it is                                                             |
| ----------------- | ---------------------------------------------------------------------- |
| `apps/api`        | Fastify server: the `/api` routes, and serves the built web app at `/` |
| `apps/web`        | React + Vite single-page app (TanStack Router and Query, Tailwind)     |
| `packages/shared` | zod schemas shared by the API and the web app                          |

## Getting started

Needs Node 22 and pnpm 10 (`corepack enable` installs pnpm).

```bash
pnpm install
cp .env.example .env    # fill in keys and pod passwords; never committed
pnpm dev                # API on :8790, web on :5173 (proxies /api)
```

Production-style run, one process on http://127.0.0.1:8790:

```bash
pnpm build
pnpm start
```

## Checks

```bash
pnpm lint && pnpm format:check && pnpm typecheck && pnpm test
```

## Secrets

Pod passwords and API keys live only in `.env`. A pod is registered with the **name** of its
password variable (for example `POD_1_PASSWORD`); the value is read when needed and is never
stored in the database or returned by the API.
