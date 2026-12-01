/** Browser side of WebAuthn: base64url JSON from the Security Agent in, base64url JSON back. */

export function toB64url(buf: ArrayBuffer | ArrayBufferView): string {
  const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(v: string): Uint8Array<ArrayBuffer> {
  const s = atob(v.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (v.length % 4)) % 4));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** The page's host may use the RP ID: the same name or a subdomain of it (never an IP address). */
export function hostMatchesRpId(host: string, rpId: string): boolean {
  const h = host.toLowerCase();
  const r = rpId.toLowerCase();
  return r !== "" && (h === r || h.endsWith(`.${r}`));
}

/** Pure check used both by the browser helpers and tests: the exact serialized origin must be configured. */
export function passkeyOriginAccepted(origin: string, rpId: string | null, origins: readonly string[], secureContext: boolean): boolean {
  if (!rpId || !secureContext || !origins.includes(origin)) return false;
  try {
    return hostMatchesRpId(new URL(origin).hostname, rpId);
  } catch {
    return false;
  }
}

/**
 * Browsers offer passkeys only in a secure context (https with a trusted certificate, or
 * http://localhost), for an RP ID the page's host belongs to, and the agent checks the
 * exact serialized origin. http://127.0.0.1 or a LAN IP cannot use a `localhost` / domain
 * RP ID; even a matching host is refused when its origin is not explicitly configured.
 */
export function passkeysSupported(rpId: string | null, origins: readonly string[] = []): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.PublicKeyCredential === "function" &&
    passkeyOriginAccepted(window.location.origin, rpId, origins, window.isSecureContext)
  );
}

type Json = Record<string, unknown>;
const ids = (list: unknown) =>
  (Array.isArray(list) ? list : []).flatMap((c) => (c && typeof (c as Json).id === "string" ? [{ type: "public-key" as const, id: fromB64url((c as Json).id as string) }] : []));

export async function createPasskey(options: Json): Promise<{ id: string; clientData: string; attestation: string }> {
  const user = options.user as Json;
  const publicKey = {
    ...options,
    challenge: fromB64url(options.challenge as string),
    user: { ...user, id: fromB64url(user.id as string) },
    excludeCredentials: ids(options.excludeCredentials)
  } as unknown as PublicKeyCredentialCreationOptions;
  const cred = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null;
  if (!cred) throw new DOMException("no credential", "NotAllowedError");
  const r = cred.response as AuthenticatorAttestationResponse;
  return { id: toB64url(cred.rawId), clientData: toB64url(r.clientDataJSON), attestation: toB64url(r.attestationObject) };
}

export async function getPasskey(options: Json): Promise<{ id: string; clientData: string; authenticatorData: string; signature: string; userHandle?: string }> {
  const publicKey = {
    ...options,
    challenge: fromB64url(options.challenge as string),
    allowCredentials: ids(options.allowCredentials)
  } as unknown as PublicKeyCredentialRequestOptions;
  const cred = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
  if (!cred) throw new DOMException("no credential", "NotAllowedError");
  const r = cred.response as AuthenticatorAssertionResponse;
  return {
    id: toB64url(cred.rawId),
    clientData: toB64url(r.clientDataJSON),
    authenticatorData: toB64url(r.authenticatorData),
    signature: toB64url(r.signature),
    userHandle: r.userHandle ? toB64url(r.userHandle) : undefined
  };
}
