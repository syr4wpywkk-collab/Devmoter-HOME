# Integration QA plan

This document is the QA-owned integration gate for the multi-track modularization
program. It records what is verified, what is only inventoried, and what remains
blocked by unmerged owner PRs. It must not be read as evidence that the full
integrated product already works.

## Gate principles

- Do not merge implementation fixes belonging to another track from this branch.
- Do not report a successful end-to-end integration that was not run.
- Treat missing adoption explicitly: a missing `devmoter.module.json` is not the
  same as a passing integration.
- Do not make a `planned` or `not-integrated` capability look available.
- Integration endpoints must stay loopback-only by default, carry no secrets,
  and keep authentication and authorization decisions server-side.
- Static architecture inventory is not a substitute for executable x86_64 and
  ARM64 results.

## PR dependency matrix as observed

All tracked integration PRs target `main`; they are not yet merged. The matrix
below is a QA dependency map, not an approval statement.

| PR | Track | Contract dependency | Notes for merge ordering |
| --- | --- | --- | --- |
| #219 | integration core / contract v1 | none | Required foundation. Currently has unresolved automated review findings in event byte measurement, nested summary secret scanning and the manifest module-id JSON Schema. |
| #217 | DevAgent / Hermes | contract v1 expected | Existing `apps/agent/devmoter.module.json` is provisional and invalid as v1; owner reconciliation is required. |
| #220 | FAST | contract v1 | Service integration manifest and HOME/Security Agent boundary. Must be tested against #219 and #225. |
| #221 | BASE | contract v1 | Service/data boundary. Review findings remain owner-owned. |
| #222 | Office | contract v1 | Library-only boundary; no service endpoint should be expected. |
| #223 | math-engine | contract v1 | Library/WASM boundary; review findings remain owner-owned. |
| #224 | Wrapper | contract v1 | Service boundary and generation/reporting integration. |
| #225 | Security Agent | contract v1 | Canonical Rust integration endpoints and token/countermeasure enforcement. |
| #226 | HOME UI | contract v1 + module manifests | UI must consume API truthfully and never invent availability. |
| #227 | HOME API | contract v1 + #217/#220-#225 interoperability | Aggregation/probing/events layer. Hard dependency declared by owner. |
| runtime track 11 | runtime / service orchestration | contract v1 + service PRs | No open PR was found during QA reconnaissance; the track worktree was incomplete/dirty. Live service orchestration verification is therefore blocked. |

Because several PRs stack the same contract-core commits while all target `main`,
merge order and duplicated commit resolution must be handled explicitly. QA should
re-run the static audit after every base-branch update.

## Verification layers

### 1. Contract and registry conformance — implemented in this branch

Command:

```sh
node packages/integration-qa/src/cli.ts audit --root .
```

The static audit checks:

- module-owned `devmoter.module.json` files against contract v1;
- module registry/manifest consistency;
- dependency graph and version requirements where versions are discoverable;
- `planned`/`not-integrated` capabilities that improperly expose endpoint
  extensions;
- non-loopback inbound declarations;
- provenance rows and expected license/notice inventory;
- nested duplicate source-tree inventory (`modules/fast/base`,
  `modules/fast/math-engine`);
- secret-shaped literals on a bounded set of integration-boundary files;
- platform-sensitive dependency inventory and ARM64 CI presence.

Before all owner PRs merge, missing adoption is a warning. After the integration
set is assembled, enforcement is manual/CI-input controlled:

```sh
node packages/integration-qa/src/cli.ts audit --root . --require-manifests
```

A zero-exit lenient audit means only that the currently present integration
artifacts have no blocking static defects. It does not mean all modules are
integrated.

### 1a. Cross-PR merge compatibility — implemented in this branch

Command shape:

```sh
node packages/integration-qa/src/cli.ts merge-check \
  --root . --base origin/main --temp-dir /path/with/free-disk \
  --ref refs/heads/pr/219 --ref refs/heads/pr/217 \
  --command 'npm ci --ignore-scripts --no-audit --no-fund && npm run check'
```

The command creates a temporary detached worktree, merges the requested refs in
order, reports conflicts without resolving them, optionally runs one verification
command, and removes the temporary worktree unless `--keep` is used. Use a temp
directory on a filesystem with several GB free; small `/tmp` tmpfs filesystems are
not large enough for this repository.

### 2. Live canonical endpoint probing — harness implemented, module execution pending

Command shape:

```sh
node packages/integration-qa/src/cli.ts probe \
  --module fast=http://127.0.0.1:8787 \
  --module base=http://127.0.0.1:8791 \
  --service-token-file /path/to/service-token \
  --require-live
```

The probe checks `/v1/integration/health`, `/readiness`, `/capabilities` and
`/summary` in parallel across modules. It validates canonical payload shape,
module identity, response byte caps, malformed JSON, secret-looking payload keys
and auth separation. It never prints service tokens.

Unit fixtures demonstrate that one stopped module can be unavailable while another
continues to pass. This is harness evidence, not yet evidence about the real FAST,
BASE, Security Agent, DevAgent or Wrapper implementations.

### 3. HOME aggregation/API compatibility — dependent on #226/#227

Required checks once those PRs are assembled:

- module registry loading rejects malformed and inconsistent manifests;
- state/reason vocabulary remains canonical;
- health/readiness/capability/summary failures are isolated per module;
- `/api/home/v1/integration/modules`, `/modules/:id` and `/events` expose only
  safe metadata;
- malformed module payloads become `error`/`degraded` states rather than silent
  positives;
- CloudEvents are bounded and malformed events are not retained wholesale;
- service-token file permissions and non-disclosure are tested;
- the UI renders unavailable/not-integrated states truthfully.

These tests are owner implementation tests first. QA re-runs them in the merged
integration tree and adds cross-module combinations that single-owner tests do
not cover.

### 4. Failure isolation, restart and concurrency — partially implemented as harness fixtures

Required real-service scenarios:

1. Start HOME plus at least two service modules; stop one module; verify HOME and
   the other module remain usable and the stopped module is explicitly degraded or
   unreachable.
2. Restart one module and verify recovery without HOME restart.
3. Corrupt or replace a module-owned state file with malformed data and verify the
   module reports a truthful non-ready/error state rather than exposing internals.
4. Run concurrent probes and verify positive authentication decisions are not
   cached across requests unless the contract explicitly permits a cache.
5. Fill a slow module response beyond the documented byte/time cap and verify it
   does not block other module probes.

The current QA package contains fixture-level tests for parallel probing, stopped
process isolation, malformed JSON, secret-shaped payload rejection and no positive
authentication caching. Real-service execution remains blocked on the module and
runtime PRs.

### 5. Security boundary and secret hygiene

Required real-service scenarios:

- unauthenticated capabilities/summary requests return 401/403 where protected;
- wrong bearer tokens are rate-limited/fail closed;
- tokens are read only from approved files/environment handoffs, never from the
  browser or logs;
- countermeasure lockdown re-checks happen on privileged integration endpoints;
- no integration endpoint exposes owner tokens, API keys, cookies, recovery keys,
  raw upstream logs or secret values;
- outbound network use remains user-configured/required only as declared in the
  trust boundary.

The static audit's secret scan is intentionally narrow and deterministic. It is a
regression net, not a complete secret scanner.

### 6. Architecture compatibility

The prepared integration QA workflow template in
`docs/qa/integration-ci-workflow.yml` runs the HOME/contract/QA regression suite
on both `ubuntu-24.04` and `ubuntu-24.04-arm` once a maintainer installs it as
`.github/workflows/integration-qa.yml`. Until then it is configuration evidence
only, not executed CI evidence. The workflow covers TypeScript integration code
but does not prove Rust engine portability, native npm binaries, Docker images,
WASM output, Playwright browsers or PostgreSQL/DuckDB/Valkey builds.

Existing Security Agent CI covers Rust on x86_64 and ARM64. Module-specific
heavy verification remains owner-owned and must be reported before final merge.

### 7. Licensing and provenance

The audit verifies `modules/SOURCES.tsv` rows and expected license/notice
inventory. It is not a full legal audit. Before release, owners must confirm that
vendored upstream notices remain intact and that duplicated legacy trees do not
hide divergent upstream copies.

## Current merge-gate interpretation

The integration set is **not mergeable as a whole** while any of the following is
true:

- contract PR #219 is unmerged or its unresolved correctness findings remain open;
- any module PR is unmerged or has an unresolved contract/auth/truthfulness defect;
- runtime orchestration has no mergeable PR;
- strict static audit reports blockers;
- real multi-service failure-isolation/auth/probing evidence is absent;
- executable ARM64 and x86_64 evidence is absent for the relevant runtime code;
- owner test claims have not been reproduced in the integrated tree.

A module PR may still be individually mergeable when its owner demonstrates that
its defects are unrelated to integration safety, but QA cannot certify the product
family until the above gates are resolved.
