# @devmoter/module-registry

Shared module identity and dependency registry for DevMoter HOME.

- `ModuleDefinition` is HOME's static catalog fact: id, navigation section, directory, kind, health probe, capability claims and runtime dependencies.
- `builtinModules` is the active HOME registry and preserves current HOME behavior.
- `catalogModules` is the full product-module catalog and currently also includes Wrapper, whose HOME activation waits for health/navigation seams owned by other tracks.
- `validateModuleDependencyGraph` rejects duplicate modules/dependencies/capability references, self-dependencies, unknown modules or capabilities, capabilities not currently available, invalid ranges and cycles.
- `dependencyOrder` returns deterministic dependency-first ordering.
- `validateDependencyVersions` compares observed semantic versions and marks optional-dependency findings without hiding them.
- `validateDefinitionManifestConsistency` checks a module-owned `devmoter.module.json` against the static registry so module owners can detect drift without editing the registry themselves. The registry has only `available`/`planned` capability granularity; a registry `planned` capability may be refined in a manifest as `not-integrated`, but never as `available`.

The wire contract and adoption procedure live in `packages/contracts/INTEGRATION.md`.

Registry instances deep-freeze cloned definitions so accidental mutation cannot rewrite shared module facts after registration.
