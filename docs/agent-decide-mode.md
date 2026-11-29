# DevMoter Agent Decide mode

Structured, local-first decision analysis. Jev (TypeSafe System One) gives typed judgments; all aggregation,
charts, sensitivity analysis and history run locally. Manual Decide needs no API key and no network.

## Layout

| Path | Role |
|---|---|
| `packages/decision-engine` | Pure TS engine: weight normalization, 0-100 normalization, cost/benefit direction, ordinal level values, mandatory rules, budget, missing values, ties, sensitivity (weight sweep, crossovers, stability), uncertainty bounds, seeded Monte Carlo, Pareto front, scenarios. No dependencies. |
| `packages/visualization` | Builds Chart.js configs plus a same-numbers table for every chart (bar, horizontal bar, pie/donut, radar, stacked bar, line, scatter, waterfall, heatmap cells). Values only come from the analysis. Reusable by FAST/Office/BASE. |
| `services/decision` | Localhost service (127.0.0.1, session token, host check): Decision Provider adapters (TypeSafe Direct, OpenCode Console, OpenRouter Decisions, offline mock), strict Choice/Score/Noul validation, SSRF allowlist, budget ledger, cache, retries/timeouts/rate limit, redacted history, MD/JSON/CSV export, Agent Decide gate. |
| `apps/agent/decide/src/features/decide` | Decision Canvas UI (Problem, Options, Criteria, Evidence, Analysis, Sensitivity, Risks, Conclusion, Decision Record). Desktop 3-column, mobile tabs. |

## Run

```sh
cd apps/agent/decide && npm ci
npm test          # engine, visualization, service, UI state (mock providers only)
npm run start     # builds the UI and serves it; open the printed http://127.0.0.1:8765/?token=... URL
```

Dev: `DECIDE_TOKEN=dev node services/decision/src/cli.ts` and `DECIDE_TOKEN=dev npm run dev` in `apps/agent/decide` (port 5179).

Env: `TYPESAFE_API_KEY`, `OPENCODE_API_KEY`, `OPENROUTER_API_KEY` (read only by the service; never sent to the page or stored),
`DECIDE_DATA_DIR` (default `~/.devmoter/decide`), `DECIDE_PORT`, `DECIDE_SECURITY_AGENT_HEALTH_URL` (loopback only).

## Safety defaults

- External Jev calls are off until enabled in settings; paid models need a second explicit opt-in. No automatic model fallback (free never silently becomes paid).
- Monthly budget defaults to USD 5 and a daily request cap; unknown model prices fail closed. Usage marks each cost as `reported`, `computed` (configured price x API tokens) or `estimated`. Default prices ($0.042/M input tokens, output free) are configuration, not guarantees.
- Only option names/descriptions, criteria and evidence summaries are sent to Jev.
- Agent Decide ranks candidate actions but never executes them. Privileged actions are refused unless the Security Agent reports running; high-risk and irreversible actions always need a human.
- Jev probabilities, Jev confidence, aggregate scores and Monte Carlo win shares are shown as separate values; none is a real-world success probability.

## Method

`S_i = Σ w_j · s_ij`, weights normalized to 1, `s_ij` on 0-100 where higher is better (cost criteria reversed).
Ordinal levels map to user-set values; without them they are equally spaced and the UI says so. A Jev Score is mapped
through its level probabilities (`Σ p_k · value_k`). Missing values renormalize over the covered weight and lower coverage;
under 60% coverage, a tie at the top, or no eligible option, Decide asks for more information instead of recommending.

## Not connected yet

- PDF/XLSX/PPTX export through `modules/office` (only MD/JSON/CSV and PNG of the shown chart are offered).
- Hermes/devagent hookup: DevMoter Agent (`apps/agent`, on the `modules/devagent` engine) does not call Decide yet. It should call `POST /api/decide/agent` and `/evaluate` on the local service; the module registry entry can point its health check at `GET /api/health`.
- LLM problem structuring and explanation (Quick/Deep/Research/Consensus currently share the canvas; Hermes supplies the LLM side once integrated).
