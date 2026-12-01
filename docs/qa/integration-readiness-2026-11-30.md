# Integration readiness report — 2026-11-30 QA snapshot

This is a point-in-time QA record. It distinguishes executed evidence from owner
claims and from verification that remains blocked. It is not a release approval.

## Executed by Integration QA

### Repository and PR inventory

Executed with `git` and `gh` against `syr4wpywkk-collab/Devmoter-HOME`.

- Open integration PRs observed: #217, #219, #220, #221, #222, #223, #224,
  #225, #226 and #227.
- Runtime track 11 had no open PR during reconnaissance. Its worktree existed but
  was incomplete/dirty, so runtime orchestration evidence is absent.
- Contract v1 exists in PR #219 and is included in this QA branch only as a merge
  dependency for developing and validating the harness. This does not approve or
  modify that contract.

### QA harness unit/regression tests

Executed in `wt-12-qa`:

```sh
npm run typecheck
node --test packages/integration-qa/test/**/*.test.ts
```

Result: typecheck passed; 8/8 QA tests passed.

Covered fixture-level behavior:

- valid/invalid manifest audit behavior;
- enforcement-mode difference for pre-adoption branches;
- endpoints advertised for unimplemented capabilities;
- canonical health/readiness/capabilities/summary validation;
- authentication separation for protected discovery/summary endpoints;
- parallel module probing with one stopped module (`failureIsolation: demonstrated` in the fixture);
- malformed JSON and secret-shaped payload rejection;
- no positive authentication caching across concurrent probes;
- temporary-worktree merge assembly and truthful conflict reporting.

### Lenient static audit of owner worktrees

Executed read-only with the QA audit command against the existing track
worktrees. No owner worktree source file was edited.

Observed manifest state:

| Module | Result in its owner branch/worktree |
| --- | --- |
| FAST | valid v1 manifest, registry-consistent |
| BASE | valid v1 manifest, registry-consistent; public capability-discovery is informational and must stay metadata-only |
| Office | valid v1 manifest, registry-consistent |
| math-engine | valid v1 manifest, registry-consistent |
| Security Agent | valid v1 manifest, registry-consistent |
| Wrapper | valid v1 manifest, registry-consistent; public capability-discovery is informational and must stay metadata-only |
| DevAgent | existing `apps/agent/devmoter.module.json` is provisional and invalid as contract v1 |

The lenient audit intentionally reports missing cross-module adoption as warnings
on isolated owner branches. That zero-blocker result must not be interpreted as
full integration.

### Cross-PR merge compatibility

Executed with the QA `merge-check` harness against `origin/main` and PR refs in
this order:

`#219 → #217 → #220 → #221 → #222 → #223 → #224 → #225 → #226 → #227`

Result: all ten refs merged without textual conflicts in a temporary detached
worktree. This proves textual merge compatibility for those snapshots only; it is
not semantic integration approval.

In that merged tree the following command completed with exit code 0:

```sh
npm ci --ignore-scripts --no-audit --no-fund && npm run check
```

Observed result: typecheck passed, 145/145 root/HOME/contract/module-registry
tests passed, and the HOME production build passed.

### Strict static audit of the merged PR snapshot

Executed:

```sh
node packages/integration-qa/src/cli.ts audit \
  --root /home/hatch/workspace/home-tracks/devmoter-integration-merge-s7pu57 \
  --require-manifests
```

Result: exit code 1; 8 blockers, 2 warnings, 2 informational findings.

All 8 blockers are the invalid provisional DevAgent manifest:

- invalid `schemaVersion`;
- invalid `kind`;
- invalid `boundary.inbound` / `boundary.egress`;
- telemetry not declared as disabled;
- invalid authentication and secret-handling boundary arrays;
- invalid capabilities array.

The other six module manifests present in the merged snapshot were valid and
registry-consistent: FAST, BASE, Office, math-engine, Security Agent and Wrapper.

Warnings: `modules/fast/base` and `modules/fast/math-engine` still duplicate or
shadow the canonical top-level `modules/base` and `modules/math-engine` source
trees. This is integration debt/provenance risk, not proof of runtime use.

## Owner-reported but not independently reproduced here

The following claims came from PR descriptions and were not treated as QA
evidence:

- #217: DevAgent typecheck/build and 28/28 tests;
- #226: HOME UI 129/129 tests;
- #227: HOME API 135/135 tests.

The merged root check does execute the HOME/API/contract tests included in the
root test glob, but it does not execute every module-local toolchain test.

In the merged snapshot, `npm ci --ignore-scripts --no-audit --no-fund && npm test`
also exited 0 for `modules/wrapper` and `modules/office`. These exit-code results
are recorded as smoke evidence only; this QA pass did not independently audit every
individual assertion count from their logs.

## Automated review findings requiring owner disposition

Automated PR review comments were inventoried. QA did not verify each proposed
fix and did not modify owner code. Integration-significant examples include:

- #219 contract: event encoded-size measurement counts UTF-16 units rather than
  UTF-8 bytes; nested summary extensions can bypass secret-field scanning; the
  manifest JSON Schema module-id pattern is broader than the reference validator;
- #217: recovery replay/live policy separation and clarification UI semantics;
- #220: backend health timeout isolation and session-status/timestamp handling;
- #221: settings query filtering/pagination, session transaction recheck,
  workspace-independent tests and recovery without opening a damaged live DB;
- #222: PDF bytes/text ordering, calculation cache/error-cell handling and PDF
  overflow behavior;
- #223: resource-limit enforcement for array construction, timeout range and
  volatile invalidation;
- #224: persisted proposal compatibility, network countermeasure checks and
  generation-state export;
- #225: audit-store usability and sandbox-backend availability truthfulness;
- #226: runtime capability requirements, timestamp range, event byte measurement
  and empty-vs-unreported activity distinction;
- #227: event-stream error isolation, SSE comments, version provenance and event
  extension bounds.

These are owner-owned dispositions. Their existence reinforces the no-merge
recommendation for the complete integration set until triaged/fixed.

## Not verified / blocked

- No live multi-service end-to-end environment was built or run. FAST, BASE,
  Security Agent, DevAgent/Hermes and Wrapper were not simultaneously started.
- Real-service failure isolation, restart recovery, data corruption and rollback
  remain unverified. Only fixture-level harness behavior was executed.
- Runtime orchestration is blocked because track 11 has no open PR and its
  worktree was incomplete/dirty.
- ARM64: the new workflow is configured for x86_64 and ARM64 CI, but no CI run
  has completed yet and no local ARM64 hardware result exists.
- Rust Security Agent/math-engine tests, FAST browser tests, BASE engine builds,
  Docker/container builds and Playwright/browser coverage were not run in this
  QA pass.
- Secret scanning is a deterministic regression net, not a full repository or
  history scan.
- License/provenance audit is an inventory check, not a complete legal audit.
- The runtime track and module owners must still supply executable evidence for
  their own heavy test matrices.

## Merge recommendation

**Do not merge the complete integration set yet.**

Blocking reasons:

1. The strict merged-tree audit fails because DevAgent's existing manifest is
   not a valid contract-v1 manifest.
2. Contract PR #219 has unresolved automated correctness findings.
3. Runtime orchestration has no mergeable PR/evidence.
4. Real multi-service integration, auth boundary, failure isolation, restart and
   data-corruption tests have not been executed.
5. ARM64 execution evidence is not yet available for this integration branch.

Positive evidence: the PR snapshots are textually merge-compatible in the tested
order, the merged root/HOME/contract suite passes 145/145 tests, and six module
manifests are valid and registry-consistent. This is meaningful progress but not
release-ready integration.
