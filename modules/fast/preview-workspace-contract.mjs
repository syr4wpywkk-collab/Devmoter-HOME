// Contract only. No IO, credentials, process launch or authorization.
export const PREVIEW_LIMITS = Object.freeze({
  minTtlSeconds: 60,
  maxTtlSeconds: 1800,
  maxConcurrentPerProject: 2,
  cpuCount: 1,
  memoryBytes: 512 * 1024 * 1024,
  diskBytes: 1024 * 1024 * 1024,
  maxProcesses: 64,
  network: "deny"
});

const PROJECT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const FIELDS = ["projectId", "commitSha", "ttlSeconds"];

function invalidIntent() {
  return Object.assign(new Error("Invalid preview intent"), {
    code: "invalid_preview_intent"
  });
}

// Accept JSON-decoded data only; projectId must still resolve on the server.
export function parsePreviewIntent(input) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      Object.keys(input).length !== FIELDS.length ||
      !FIELDS.every(key => Object.hasOwn(input, key))) {
    throw invalidIntent();
  }
  const { projectId, commitSha, ttlSeconds } = input;
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId) ||
      typeof commitSha !== "string" || !COMMIT_SHA.test(commitSha) ||
      !Number.isSafeInteger(ttlSeconds) ||
      ttlSeconds < PREVIEW_LIMITS.minTtlSeconds ||
      ttlSeconds > PREVIEW_LIMITS.maxTtlSeconds) {
    throw invalidIntent();
  }
  return Object.freeze({ projectId, commitSha, ttlSeconds });
}

const READ_ACTIONS = new Set(["screenshot", "dom"]);
const ACT_ACTIONS = new Set([
  "navigate", "click", "type", "press", "scroll",
  "back", "forward", "reload"
]);

// Describes requirements, never grants permission or executes an action.
export function browserIntentRequirement(type) {
  if (READ_ACTIONS.has(type)) return "explicit-read-grant";
  if (ACT_ACTIONS.has(type)) return "per-action-approval";
  return "deny";
}

// Deliberately unavailable until the OS isolation adapter is implemented.
export function previewRuntimeStatus() {
  return Object.freeze({
    available: false,
    reason: "isolated_preview_runtime_not_implemented"
  });
}

export async function startIsolatedPreview(input) {
  parsePreviewIntent(input);
  throw Object.assign(new Error("Isolated preview runtime unavailable"), {
    code: "isolated_preview_runtime_not_implemented"
  });
}
