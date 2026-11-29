# DevMoter Agent — Phase 0 findings (Hermes Agent in `modules/devagent/`)

Source: `modules/devagent/` (Hermes Agent, MIT, © Nous Research), imported from
Devv-Agent `f78c953` on branch `integration/add-devagent` (not yet on `main`).

## Integration seam chosen: Hermes API server (`gateway/platforms/api_server*.py`)

Hermes already ships an authenticated HTTP surface designed for external UIs
(`hermes gateway` with `API_SERVER_ENABLED=true`, default `127.0.0.1:8642`,
bearer `API_SERVER_KEY`). DevMoter Agent reuses it instead of re-implementing
the engine:

| Need | Hermes endpoint |
|---|---|
| Liveness / readiness | `GET /health`, `GET /health/detailed` |
| Feature discovery | `GET /v1/capabilities` |
| Sessions (list/create/get/rename/delete) | `/api/sessions`, `/api/sessions/{id}` |
| History | `GET /api/sessions/{id}/messages` |
| Branching | `POST /api/sessions/{id}/fork` |
| Turn with events | `POST /v1/runs` (`input`, `session_id`, `instructions`, `model`, `provider`, `model_options`) |
| Event stream | `GET /v1/runs/{id}/events` (SSE: `run.*`, `message.delta`, `message.interim`, `reasoning.available`, `tool.started/progress/completed/failed`, `subagent.start/complete`, `approval.request/responded`) |
| Stop | `POST /v1/runs/{id}/stop` |
| Approvals / clarify | `POST /v1/runs/{id}/approval`, `/clarify` (`request_id`, `execution_generation`, `choice`) |
| Models | `GET /api/model/options` (providers, models, capabilities, pricing) |
| Skills / toolsets | `GET /v1/skills`, `GET /v1/toolsets` |
| Cron jobs | `/api/jobs` CRUD + pause/resume/run |

Not used: the TUI JSON-RPC gateway (`/api/ws`, `hermes-gateway-v1`) — it needs
native control tickets and is the Desktop/TUI contract; the dashboard
(`hermes dashboard`) embeds the real TUI over a PTY and is not a chat API.

## Findings that shape the design

- API sessions are their own sessions: a run cannot bind a CLI/TUI/Desktop
  session (409 `permission_denied`). DevMoter Agent sessions are API sessions.
- Requests cannot narrow Hermes toolsets per call; tool restriction per mode is
  enforced by DevMoter's control plane (instructions + approval gate + run
  stop on a disallowed `tool.started`) and by Hermes' own approval policy.
  Real per-mode toolset narrowing needs per-mode Hermes profiles (`/p/<profile>/`)
  — designed as the `profile` field on a mode, not wired yet.
- Private reasoning is never exposed; only `reasoning.available` /
  reasoning summaries the provider publishes.
- `/v1/models` only advertises the agent; real inventory is `/api/model/options`.
- Hermes keeps API keys in its own `.env`; DevMoter Agent never reads or
  forwards them. The control plane holds only `API_SERVER_KEY`, server-side.
- Hermes' web dashboard UI (`web/`) and Electron desktop (`apps/desktop/`) are
  left untouched; DevMoter Agent is a separate UI in `apps/agent/`.

## Verified wire facts (live Hermes gateway + stub OpenAI-compatible model)

- `POST /v1/runs` → `{run_id, status}`; `model`/`provider` in the body switch the model per run.
- Run SSE frames carry `id:` and replay from the backlog; `Last-Event-ID` resumes.
- `approval.request` carries `prompt_id`, `execution_generation`, `command`, `description`, `choices`;
  answer with `POST /v1/runs/{id}/approval` `{choice, request_id, execution_generation}`;
  Hermes then emits `approval.settled`.
- `tool.started` is emitted before the approval prompt for approval-gated commands, so the
  control plane can deny before execution. Non-gated tools may already be running when
  `tool.started` arrives; DevMoter then stops the run (best effort). Hard pre-execution
  enforcement needs a Hermes-side policy hook (Phase 5).
- `/v1/runs/{id}/stop` ends the run with `run.cancelled` (`interrupted_during_api_call`).
- Hermes refuses models with a context window under 64K tokens.
