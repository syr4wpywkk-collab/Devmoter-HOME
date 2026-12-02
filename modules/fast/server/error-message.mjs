import { redactSecretPatternsInText } from "./secret-redaction.mjs";

const MAX_PUBLIC_MESSAGE_LENGTH = 500;

/**
 * The message to show a client for a caught value. Only an Error's own
 * `message` is used; anything else that was thrown (a string, an object, a
 * stack dump) is replaced by `fallback`, so stack traces never reach a response.
 * The public form is one bounded line with common credential shapes redacted.
 */
export function errorMessage(error, fallback = "Unexpected error") {
  const raw = error instanceof Error && typeof error.message === "string" && error.message ? error.message : fallback;
  const firstLine = String(raw).split(/[\r\n]/, 1)[0].replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  const redacted = redactSecretPatternsInText(firstLine).replace(/\s+/g, " ").trim();
  return Array.from(redacted || fallback).slice(0, MAX_PUBLIC_MESSAGE_LENGTH).join("");
}
