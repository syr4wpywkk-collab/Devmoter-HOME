import { createPasskey, getPasskey } from "./passkey.ts";
import { type DetectionDisposition, HOME_API_PREFIX, type HomeDetection, type HomeAuthSession, type HomeAuthStatus, type HomeLoginActivity, type HomePasskey, type HomePermissions, type HomeTrustedDevice, type HomeVault, type HomeVaultLease, type HomeVaultStatus, type VaultCategory } from "@devmoter/contracts";

export class AuthApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterMs?: number;
  constructor(status: number, code: string, retryAfterMs?: number) {
    super(code);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${HOME_API_PREFIX}/auth${path}`, {
    method,
    signal,
    credentials: "same-origin",
    cache: "no-store",
    headers: body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const retry = typeof payload.retryAfterMs === "number" ? payload.retryAfterMs : undefined;
    throw new AuthApiError(response.status, typeof payload.error === "string" ? payload.error : `http-${response.status}`, retry);
  }
  return payload as T;
}

export function isAuthStatus(v: unknown): v is HomeAuthStatus {
  const s = v as Partial<HomeAuthStatus> | null;
  return (
    !!s &&
    (s.mode === "off" || s.mode === "required") &&
    typeof s.agent === "string" &&
    typeof s.configured === "boolean" &&
    (s.passkeyRpId === null || typeof s.passkeyRpId === "string") &&
    Array.isArray(s.passkeyOrigins) &&
    s.passkeyOrigins.every((o) => typeof o === "string")
  );
}

export async function fetchAuthStatus(signal?: AbortSignal): Promise<HomeAuthStatus> {
  const s = await call<unknown>("GET", "/status", undefined, signal);
  if (!isAuthStatus(s)) throw new AuthApiError(502, "unexpected-response");
  return s;
}

export const login = (user: string, password: string, code?: string, remember = false) =>
  call<{ session: HomeAuthSession }>("POST", "/login", code ? { user, password, code, remember } : { user, password });
export const listDevices = () => call<{ devices: HomeTrustedDevice[] }>("GET", "/devices").then((r) => r.devices);
export const removeDevice = (id: string) => call<{ removed: number }>("POST", "/devices/remove", { id });
export const logout = () => call<{ ok: true }>("POST", "/logout", {});
export const listSessions = () => call<{ sessions: HomeAuthSession[] }>("GET", "/sessions").then((r) => r.sessions);
export const listActivity = () => call<{ activity: HomeLoginActivity[] }>("GET", "/activity").then((r) => r.activity);
export const revokeSession = (id: string) => call<{ revoked: number }>("POST", "/revoke", { id });
export const revokeOtherSessions = () => call<{ revoked: number }>("POST", "/revoke", { others: true });
export const revokeSuspiciousSessions = () => call<{ revoked: number }>("POST", "/revoke", { suspicious: true });

type Options = { publicKey: Record<string, unknown> | null };
const publicKey = (r: Options) => {
  if (!r.publicKey) throw new AuthApiError(502, "unexpected-response");
  return r.publicKey;
};

/** Signs in with a discoverable passkey: no user name or password. */
export async function passkeyLogin() {
  const options = publicKey(await call<Options>("POST", "/passkey/options", {}));
  return call<{ session: HomeAuthSession }>("POST", "/passkey/login", await getPasskey(options));
}
export const listPasskeys = () => call<{ passkeys: HomePasskey[] }>("GET", "/passkeys").then((r) => r.passkeys);
export async function addPasskey(name: string) {
  const options = publicKey(await call<Options>("POST", "/passkeys/register/options", {}));
  return call<{ ok: true }>("POST", "/passkeys/register", { ...(await createPasskey(options)), name });
}
export const getMfa = () => call<{ enabled: boolean; pending: boolean }>("GET", "/mfa");
export const enrollMfa = (password: string) => call<{ otpauthUri: string; secret: string }>("POST", "/mfa/enroll", { password });
export const confirmMfa = (code: string) => call<{ enabled: boolean; revoked: number; session: HomeAuthSession }>("POST", "/mfa/confirm", { code });
export const disableMfa = (password: string, code: string) => call<{ enabled: boolean; revoked: number }>("POST", "/mfa/disable", { password, code });
export const removePasskey = (id: string) => call<{ removed: number; revoked: number }>("POST", "/passkeys/remove", { id });

export type PrincipalInput = { kind: string; id: string };
export const listPermissions = () => call<HomePermissions>("GET", "/permissions");
export const grantPermission = (input: { subject: PrincipalInput; actions: string[]; resource: PrincipalInput; effect: "allow" | "deny"; ttlMs?: number }) =>
  call<{ grant: unknown }>("POST", "/permissions/grant", input);
export const revokeGrant = (id: string) => call<{ revoked: number }>("POST", "/permissions/revoke", { id });
export const revokeSubject = (subject: PrincipalInput) => call<{ revoked: number }>("POST", "/permissions/revoke", { subject });
export const checkPermission = (input: { subject: PrincipalInput; action: string; resource: PrincipalInput; mfa?: boolean }) =>
  call<{ allowed: boolean; reason: string }>("POST", "/permissions/check", input);

export const getVault = () => call<HomeVault>("GET", "/vault");
export const unlockVault = (passphrase: string) => call<HomeVaultStatus>("POST", "/vault/unlock", { passphrase });
export const lockVault = () => call<{ ok: true }>("POST", "/vault/lock", {});
export const addSecret = (input: { name: string; category: VaultCategory; value: string; expiresAt?: number }) => call<{ id: string }>("POST", "/vault/secrets", input);
export const revealSecret = (id: string, password: string, code?: string) => call<{ value: string }>("POST", "/vault/secrets/reveal", { id, password, code });
export const revokeSecret = (id: string) => call<{ leasesRevoked: number }>("POST", "/vault/secrets/revoke", { id });
export const rotateVaultKey = (password: string, passphrase: string, code?: string) => call<HomeVaultStatus>("POST", "/vault/rotate", { password, passphrase, code });
export const revokeLease = (id: string) => call<{ leasesRevoked: number }>("POST", "/vault/leases/revoke", { id });
export type LeaseInput = { secretId: string; holder: string; purpose: string; destinations: string[]; operations: string[]; paths: string[]; ttlMinutes: number; maxUses: number; inject: HomeVaultLease["inject"] };
export const grantLease = (input: LeaseInput) => call<{ lease: HomeVaultLease | null }>("POST", "/vault/leases", input);
export const setLeaseBudget = (id: string, maxUses: number) => call<{ lease: HomeVaultLease | null }>("POST", "/vault/leases/budget", { id, maxUses });

export const getDetection = () => call<HomeDetection>("GET", "/detection");
export const markFinding = (input: { key: string; state: DetectionDisposition; reason: string; days: number }) => call<{ ok: true }>("POST", "/detection/mark", input);
export const reopenFinding = (key: string) => call<{ ok: true }>("POST", "/detection/reopen", { key });
