# DevMoter Agent (`apps/agent`)

DevMoter's own UI and local control plane for the Hermes Agent engine in `modules/devagent/`.

The Decide mode Decision Canvas (a separate Vite app served by `services/decision`) lives in `decide/`; see `docs/agent-decide-mode.md`.

```
Browser UI (React, apps/agent/web)  ──cookie──▶  Control plane (Node, apps/agent/server, 127.0.0.1:8650)
                                                   ├─ mode policy, tool risk registry, approval matching, budgets
                                                   ├─ Security Agent authorizer (fail closed when absent)
                                                   ├─ audit log ($DATA_DIR/audit.jsonl, no message content)
                                                   └─ Bearer API_SERVER_KEY ──▶ Hermes API server (127.0.0.1:8642)
```

The browser never sees the Hermes key or provider keys. Phase 0 findings: `docs/phase-0-findings.md`.

## Run

```bash
# 1. Hermes API server (in modules/devagent, after `source ./activate`; use ./hermes: the activated
#    `hermes` function refuses to run when the git root is the HOME repo, not modules/devagent)
API_SERVER_ENABLED=true API_SERVER_KEY=<random> ./hermes gateway run
# 2. DevMoter Agent
cd apps/agent && npm ci && npm run build
HERMES_API_KEY=<same random> npm start          # or: npm run start:mock (no Hermes, demo engine)
```

Open http://127.0.0.1:8650 and sign in with the token in `~/.devmoter/agent/access-token`.

| Variable | Default | Purpose |
|---|---|---|
| `DEVMOTER_AGENT_PORT` / `_HOST` | `8650` / `127.0.0.1` | Non-loopback binds are refused unless `DEVMOTER_AGENT_ALLOW_NON_LOOPBACK=1` |
| `DEVMOTER_AGENT_DATA_DIR` | `~/.devmoter/agent` | Token, settings, audit log (0600) |
| `HERMES_API_URL` / `HERMES_API_KEY` | `http://127.0.0.1:8642` / – | Hermes API server |
| `DEVMOTER_SECURITY_AGENT_URL` | unset | Security Agent; unset means privileged actions are denied |
| `DEVMOTER_AGENT_ENGINE=mock` | – | Demo engine, labeled in the UI |

## Status

| Area | State |
|---|---|
| Chat: sessions, search, history, branch, streaming, Markdown/math/code, stop, approvals, model/reasoning select, tool and sub-agent events, token use | Connected to Hermes |
| Skills, Tools (with DevMoter risk policy), Models, Activity, Security, Settings | Connected (read-only where Hermes is) |
| Automations | Shown when Hermes enables `jobs_admin`; read-only |
| Agents, Tasks, Memory, MCP, Projects; Decide/Automation modes; file attachments; pause/resume; FAST/BASE/Office/Math adapters | Not connected (shown as such) |

Enforcement limit: DevMoter can deny before execution only for tools Hermes routes through approval; other
disallowed tools are stopped as soon as `tool.started` arrives. Hard pre-execution enforcement needs a Hermes-side
policy hook (Phase 5).

## Checks

`npm run typecheck && npm test && npm run build`
