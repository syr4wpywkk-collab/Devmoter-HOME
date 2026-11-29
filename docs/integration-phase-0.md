# HOME integration: Phase 0

## Binding principles

- Self-hosted; no public network exposure by default.
- HOME becomes the development source of truth after a reviewed migration. Original repositories remain intact during transition.
- BYOK; no automatic external transmission of secrets or diagnostic data.
- Source integration must not merge runtime trust boundaries. Keep BASE, Security Agent, vault and recovery isolated; recovery cannot depend on HOME authentication, AI, BASE or Docker.
- Preserve upstream notices, source licenses and provenance; HOME remains private. Do not assume every module has the same license.

## Initial module map

| Module | Source |
| --- | --- |
| modules/fast | DevMoter-FAST |
| modules/base | DevMoter-Base |
| modules/office | devmoter-office |
| modules/math-engine | rust-math-engine |
| modules/security-agent | DevMoter-Security-Agent |

DevAgent is pending confirmation of its canonical GitHub source. The separate DevMoter repository overlaps the FAST product surface; review it before choosing whether to import it as an additional module.

## Import procedure

On the authorized Linux host, clone HOME, check out integration/home-foundation, and run bash scripts/import-foundations.sh. The script imports five tracked source snapshots without their Git histories, records exact source commits in modules/SOURCES.tsv, refuses submodules or oversized blobs, and does not run upstream code, stage, commit, push or change visibility.

Review source manifests, nested licenses, LFS pointers, tracked secrets, archive completeness and duplicated Office/Math code in FAST before staging. Do not copy local runtime data, credentials or .git directories. A repository-local git identity is sufficient. After review use git add -f -- modules/ (only the new snapshot directory), inspect staged contents and size, commit and push the integration branch. No direct push to main. Do not activate vendored CI workflows or build scripts automatically.

## Next gates

1. Verify imported paths and provenance; no credential leaks or missing required LFS/submodule data.
2. Establish component-specific build/test commands and license inventory.
3. Map ports, process identities, scoped APIs, secret broker and recovery CLI.
4. Introduce unified CLI and integration tests; avoid changing runtime behavior during source import.
5. Review the draft PR and merge only after gates pass; then redirect feature development to HOME.
