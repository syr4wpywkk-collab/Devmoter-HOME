const PATTERNS: RegExp[] = [
  /\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g,
  /\b(ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{16,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
  /\b([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD))\s*[=:]\s*\S+/gi,
];

/** Mask credential-shaped substrings before text leaves the control plane. */
export function redact(text: string): string {
  let out = text;
  for (const p of PATTERNS) {
    out = out.replace(p, (m, name: string | undefined) =>
      typeof name === 'string' && /[=:]/.test(m) && /[A-Z_]/.test(name) ? `${name}=[REDACTED]` : '[REDACTED]',
    );
  }
  return out;
}
