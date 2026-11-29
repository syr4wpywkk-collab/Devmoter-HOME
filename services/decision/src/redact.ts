const SECRET_KEY = /^(api[_-]?key|apikey|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|password|authorization|cookie|credentials?)$/i;
const SECRET_VALUE = /\b(sk-[A-Za-z0-9_-]{8,}|sk_[A-Za-z0-9_-]{8,}|(?:ghp|gho|github_pat)_[A-Za-z0-9_]{10,}|xox[abpr]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{8,}|AKIA[0-9A-Z]{16})/g;

/** Deep copy with secret-looking keys dropped and secret-looking values masked. */
export function redact<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return v.replace(SECRET_VALUE, "[REDACTED]");
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object")
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !SECRET_KEY.test(k)).map(([k, x]) => [k.replace(SECRET_VALUE, "[REDACTED]"), walk(x)]));
    return v;
  };
  return walk(value) as T;
}
