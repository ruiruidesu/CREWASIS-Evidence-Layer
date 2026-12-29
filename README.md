# CREWASIS

Competitive intelligence for small consumer brands. CREWASIS reads the public prices and reviews of a brand's competitors, proposes strategies with an LLM, simulates each one, and links every recommendation to the records it came from.

The analysis engine started as a hackathon project by Yash Nayi and Rui Fan ([CREWASIS-Hackathon](https://github.com/yashnayi234/CREWASIS-Hackathon)). This repository puts a multi-tenant web platform around it.

## How it fits together

```
React + TypeScript ──► Express API ──► MongoDB
        ▲  live progress    │ queue
        └── (SSE) ──── Redis / BullMQ ──► worker ──► Python engine ──► public stores, Claude API
```

| Part | Where | What it does |
|---|---|---|
| Web app | `apps/web` | React 19, React Router, TanStack Query, Vite |
| API | `apps/server/src/app.ts` | Express 5: sign-in, roles, workspaces, projects, runs |
| Worker | `apps/server/src/worker.ts` | Runs analysis steps from a BullMQ flow |
| Engine | `services/engine` | FastAPI: collection, LLM calls, scoring, 10,000-iteration simulation. Keeps no state |

An analysis is six jobs. Collection and momentum run side by side, the rest in order:

```
pricing ─► reviews ─┐
           cadence ─┴─► drivers ─► recommendations ─► simulate
```

- **Retries:** temporary failures (network, timeout, overload) are tried up to 3 times with growing waits. Permanent ones (bad answer, no API key) are not. If one source stays down, the run finishes as "complete with gaps" and says what is missing.
- **Deduplication:** a unique index allows one live run per project, so pressing the button twice returns the same run. Model steps are skipped while their evidence is unchanged.
- **Isolation:** all workspace data goes through `WorkspaceScope`, which adds the workspace to every query. Roles are read from the database on each request. People outside a workspace get "not found".
- **Sessions:** 15-minute JWT and rotating refresh token, both in httpOnly cookies. Replaying an old refresh token ends that session.
- **Outbound requests:** customers choose which websites are read, so the engine only connects to public addresses, and in the Docker setup it has no route to the databases.

## Run it on your computer

Needs Node.js 22+ and Python 3.12+. No Docker or database installation; the first `npm install` downloads MongoDB and Redis (large).

```bash
npm install
python -m venv services/engine/.venv
services/engine/.venv/Scripts/python -m pip install -r services/engine/requirements.txt   # bin/python on macOS and Linux
npm run dev        # http://localhost:5173, reloads as you edit
npm run preview    # http://localhost:4000, the production build
```

Strategies need a Claude API key in `ANTHROPIC_API_KEY`. Without one, everything else works and the two model steps are marked as skipped.

## Checks

```bash
npm run typecheck && npm test                               # real MongoDB and Redis, fake engine
cd services/engine && pip install -r requirements-dev.txt && bash run_tests.sh
```

CI also builds the images, starts the full stack and tests it over HTTPS. To deploy, see [docs/deploy.md](docs/deploy.md).

## What the numbers mean

The simulation is a scenario model, not a forecast. It assumes one change can move sales by at most 20%, and that limit has not been checked against real sales. Use the results to decide what to test first. If a competitor's review dates are more than 7 days old, momentum counts as unknown, so older results score lower.
