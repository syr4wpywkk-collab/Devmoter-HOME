// Semantic version and API-version helpers. Dependency ranges intentionally
// support only the small, explicit grammar used between DevMoter modules:
// "*", exact versions, "=x.y.z", ">=x.y.z", "^x.y.z" and "~x.y.z".

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const RANGE_PATTERN = /^(\*|(=|>=|\^|~)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?)$/;

export interface SemVerParts {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  build: string[];
}

export function parseSemVer(value: unknown): SemVerParts | null {
  if (typeof value !== "string") return null;
  const match = SEMVER_PATTERN.exec(value);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return {
    major,
    minor,
    patch,
    prerelease: match[4] ? match[4].split(".") : [],
    build: match[5] ? match[5].split(".") : []
  };
}

export function isSemVer(value: unknown): value is string {
  return parseSemVer(value) !== null;
}

function compareIdentifier(a: string, b: string): number {
  const an = /^\d+$/.test(a);
  const bn = /^\d+$/.test(b);
  if (an && bn) {
    if (a.length !== b.length) return a.length > b.length ? 1 : -1;
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (an) return -1;
  if (bn) return 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

/** SemVer precedence. Build metadata is ignored as required by semver.org. */
export function compareSemVer(a: unknown, b: unknown): -1 | 0 | 1 | null {
  const av = parseSemVer(a);
  const bv = parseSemVer(b);
  if (!av || !bv) return null;
  for (const key of ["major", "minor", "patch"] as const) {
    if (av[key] !== bv[key]) return av[key] < bv[key] ? -1 : 1;
  }
  if (av.prerelease.length === 0 && bv.prerelease.length === 0) return 0;
  if (av.prerelease.length === 0) return 1;
  if (bv.prerelease.length === 0) return -1;
  const length = Math.max(av.prerelease.length, bv.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const left = av.prerelease[index];
    const right = bv.prerelease[index];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const compared = compareIdentifier(left, right);
    if (compared !== 0) return compared as -1 | 1;
  }
  return 0;
}

export interface VersionRequirement {
  operator: "any" | "exact" | "at-least" | "caret" | "tilde";
  version: string | null;
}

export function parseVersionRequirement(value: unknown): VersionRequirement | null {
  if (typeof value !== "string" || !RANGE_PATTERN.test(value)) return null;
  if (value === "*") return { operator: "any", version: null };
  const operator = value.startsWith(">=") ? "at-least" : value.startsWith("^") ? "caret" : value.startsWith("~") ? "tilde" : "exact";
  const version = value.replace(/^(=|>=|\^|~)/, "");
  return isSemVer(version) ? { operator, version } : null;
}

export function isVersionRequirement(value: unknown): value is string {
  return parseVersionRequirement(value) !== null;
}

function withinUpperBound(version: string, lower: string, upper: string): boolean {
  return compareSemVer(version, lower) !== -1 && compareSemVer(version, upper) === -1;
}

/** Evaluates the deliberate small range grammar; invalid input is false. */
export function satisfiesVersionRequirement(versionValue: unknown, requirementValue: unknown): boolean {
  if (typeof versionValue !== "string" || !isSemVer(versionValue)) return false;
  const requirement = parseVersionRequirement(requirementValue);
  if (!requirement) return false;
  if (requirement.operator === "any") return true;
  const required = requirement.version;
  if (!required) return false;
  const requiredParts = parseSemVer(required);
  if (!requiredParts) return false;
  if (requirement.operator === "exact") return compareSemVer(versionValue, required) === 0;
  if (requirement.operator === "at-least") return compareSemVer(versionValue, required) !== -1;
  const upper = requirement.operator === "caret"
    ? requiredParts.major > 0
      ? `${requiredParts.major + 1}.0.0`
      : requiredParts.minor > 0
        ? `0.${requiredParts.minor + 1}.0`
        : `0.0.${requiredParts.patch + 1}`
    : `${requiredParts.major}.${requiredParts.minor + 1}.0`;
  return withinUpperBound(versionValue, required, upper);
}

/** Extracts a path segment such as /v1/ or /api/home/v1/ as a positive integer. */
export function apiMajorFromPath(path: unknown): number | null {
  if (typeof path !== "string") return null;
  for (const segment of path.split("/")) {
    const match = /^v([1-9][0-9]*)$/.exec(segment);
    if (match) return Number(match[1]);
  }
  return null;
}

/** Cross-module clients and servers are compatible only inside the same API major. */
export function apiMajorsCompatible(clientMajor: unknown, serverMajor: unknown): boolean {
  return Number.isInteger(clientMajor) && Number.isInteger(serverMajor) && (clientMajor as number) > 0 && clientMajor === serverMajor;
}
