const REDACTED_MARKER = "[REDACTED]";

export function redactSecretsInText(value, secrets = []) {
  let text = String(value);
  for (const secret of secrets) {
    const normalized = String(secret || "");
    if (normalized) text = text.split(normalized).join(REDACTED_MARKER);
  }
  return text;
}

/**
 * Redact common Authorization, Cookie, API key, credentialed URL, and token
 * patterns without otherwise rewriting the text. Exact deployment secrets are
 * handled separately by the caller.
 */
export function redactSecretPatternsInText(value) {
  let text = String(value);
  text = text.replace(
    /\b(authorization\s*[:=]\s*["']?(?:bearer|basic)\s+)([^\s"',;]+)/gi,
    "$1[REDACTED]"
  );
  text = text.replace(
    /\b((?:set-)?cookie\s*[:=]\s*)([^\r\n]+)/gi,
    "$1[REDACTED]"
  );
  text = text.replace(
    /\b((?:x-api-key|x-devmoter-device-token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)\s*[:=]\s*["']?)([^\s"',;]+)/gi,
    "$1[REDACTED]"
  );
  text = text.replace(/(https?:\/\/)([^\s/@:]+:[^\s/@]+)@/gi, "$1[REDACTED]@");
  text = text.replace(
    /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]+|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g,
    "[REDACTED]"
  );
  // A Basic credential can also appear without an "Authorization:" label
  // (raw header dumps); redact the token in that form too.
  return text.replace(/\b(basic\s+)([A-Za-z0-9+/=]{8,})/gi, "$1[REDACTED]");
}
