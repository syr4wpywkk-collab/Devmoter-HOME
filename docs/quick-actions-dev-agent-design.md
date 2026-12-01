# Quick Actions Design: New Project (#351), AI Session (#352), Agent Launch (#353)

## 1. Scope & Principles
- **Issues**: Refs #351, #352, #353
- **Principles**: Local-first / Self-host / BYOK, least privilege, no secrets in frontend/logs/Git, explicit user confirmation before mutations or agent execution, honest status reporting (never fake success), failure isolation.
- **Current Baseline**:
  - `apps/home/src/features/quick-actions/actions.ts` defines `new-project` (`development` / `fast`), `ai-session` (`development` / `fast`), and `launch-agent` (`agent` / `devagent`) with `status: "planned"`.
  - `apps/home/src/pages/ModulePage.tsx` exposes existing same-origin HTTPS entrypoints:
    - FAST (`fast`): `/apps/fast/` and `<FastWorkspace />`
    - DevAgent (`devagent`): `/apps/agent/` (when `report?.state === "running"`)

## 2. Gap Analysis & Design per Issue

### #351: `[PDF改善][Quick] 新規プロジェクト`
- **Existing**: Routes to `development` (`ModulePage` for `fast`), which links to `/apps/fast/`.
- **Gaps / Pending (#121)**:
  - Direct project creation modal/form from HOME Quick Actions is not yet implemented.
  - Needs explicit target directory/registration destination display, confirmation, cancellation, duplicate-name detection, and failure handling before calling FAST.
- **Policy**: Keep `status: "planned"` in HOME Quick Actions; route to `development` (`/apps/fast/`). Never fake project creation success.

### #352: `[PDF改善][Quick] AIセッション開始`
- **Existing**: Routes to `development` (`ModulePage` for `fast`), which hosts `<FastWorkspace />` and `/apps/fast/`.
- **Gaps / Pending (#121)**:
  - Direct provider selection, project selection, and new-session launch from HOME Quick Actions are not yet implemented.
  - Unconnected/unconfigured provider or stopped FAST runtime must be explicitly shown as unavailable/unconnected.
- **Policy**: Keep `status: "planned"` in HOME Quick Actions; route to `development`. Explicitly surface unconnected/stopped states.

### #353: `[PDF改善][Quick] エージェント起動`
- **Existing**: Routes to `agent` (`ModulePage` for `devagent`), which links to `/apps/agent/` when `running`.
- **Gaps / Pending (#121)**:
  - Direct agent launch from HOME Quick Actions is not yet implemented.
  - Must display execution summary and required permissions for explicit user confirmation before launching.
- **Policy**: Keep `status: "planned"` in HOME Quick Actions; route to `agent` (`/apps/agent/`). Require explicit confirmation and least-privilege scope.

## 3. Verification Status
- Unit tests for Quick Action policy evaluation (running, stopped, unconfigured, unauthorized, cancelled) are covered in `apps/home/test/quick-actions-policy.test.ts`.
- End-to-end browser/runtime verification against live FAST and DevAgent instances: **実機未検証** (not verified on live hardware/runtime in this environment).
