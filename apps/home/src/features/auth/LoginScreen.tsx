import { useState, type FormEvent } from "react";
import type { HomeAuthStatus } from "@devmoter/contracts";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import { AuthApiError, login, passkeyLogin } from "../../services/auth-api.ts";
import { passkeysSupported } from "../../services/passkey.ts";

export function loginErrorKey(error: unknown): MessageKey {
  if (!(error instanceof AuthApiError)) return "login.error.network";
  if (error.code === "invalid-credentials") return "login.error.credentials";
  if (error.code === "mfa-required") return "login.error.mfaRequired";
  if (error.code === "invalid-code") return "login.error.code";
  if (error.code === "locked") return "login.error.locked";
  if (error.status === 403) return "login.error.blocked";
  if (error.status === 503) return "login.error.agent";
  return "login.error.network";
}

export function passkeyErrorKey(error: unknown): MessageKey {
  if (error instanceof DOMException) return "login.error.passkeyCancelled";
  if (error instanceof AuthApiError && (error.code === "invalid-credentials" || error.code === "challenge-expired")) return "login.error.passkey";
  return loginErrorKey(error);
}

/** Full-page sign-in shown while HOME requires a login. The password never leaves this form except to HOME's own API. */
export function LoginScreen({ status, onSignedIn }: { status: HomeAuthStatus | null; onSignedIn: () => void }) {
  const { t } = useI18n();
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needsCode, setNeedsCode] = useState(false);
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const agentDown = status === null || status.agent !== "connected";
  const notice: MessageKey | null = status === null ? "login.error.network" : agentDown ? "login.error.agent" : !status.configured ? "login.notConfigured" : null;

  const passkeyOrigins = status?.passkeyOrigins ?? [];
  const passkeyRpId = status?.passkeyRpId ?? null;
  const offerPasskey = !agentDown && passkeysSupported(passkeyRpId, passkeyOrigins);
  const passkeyUnsupported = !agentDown && passkeyRpId !== null && !offerPasskey;

  async function signInWithPasskey() {
    setBusy(true);
    setError(null);
    try {
      await passkeyLogin();
      onSignedIn();
    } catch (e) {
      setError(passkeyErrorKey(e));
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(user.trim(), password, needsCode ? code : undefined, remember);
      setPassword("");
      setCode("");
      onSignedIn();
    } catch (e) {
      const key = loginErrorKey(e);
      if (key === "login.error.mfaRequired" || key === "login.error.code") setNeedsCode(true);
      setCode("");
      setError(key);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="dm-login" id="dm-main">
      <form className="dm-login__form" onSubmit={submit} aria-describedby={error ? "dm-login-error" : undefined}>
        <h1>{t("login.title")}</h1>
        <p className="dm-muted">{t("login.body")}</p>
        {notice ? <p className="dm-login__notice" role="status">{t(notice)}</p> : null}
        <label className="dm-field">
          <span>{t("login.user")}</span>
          <input name="username" autoComplete="username" value={user} onChange={(e) => {
            setUser(e.target.value);
            setNeedsCode(false);
            setCode("");
          }} required maxLength={64} disabled={busy} />
        </label>
        <label className="dm-field">
          <span>{t("login.password")}</span>
          <input name="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required maxLength={1024} disabled={busy} />
        </label>
        {needsCode ? (
          <label className="dm-field">
            <span>{t("login.code")}</span>
            <input name="one-time-code" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} required autoFocus disabled={busy} />
          </label>
        ) : null}
        {needsCode ? (
          <label className="dm-login__remember">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} disabled={busy} />
            <span>{t("login.remember")}</span>
          </label>
        ) : null}
        {error ? <p id="dm-login-error" className="dm-login__error" role="alert">{t(error)}</p> : null}
        <button type="submit" className="dm-button dm-button--primary" disabled={busy || agentDown}>{t(busy ? "login.submitting" : "login.submit")}</button>
        {offerPasskey ? (
          <>
            <p className="dm-login__or dm-muted">{t("login.passkeyOr")}</p>
            <button type="button" className="dm-button" onClick={() => void signInWithPasskey()} disabled={busy}>{t("login.passkey")}</button>
          </>
        ) : passkeyUnsupported ? (
          <p className="dm-muted">{t("auth.passkeyUnsupported", { current: window.location.origin, origins: passkeyOrigins.join(" / ") || "-" })}</p>
        ) : null}
        <a className="dm-login__recovery" href="/recovery.html">{t("login.recovery")}</a>
      </form>
    </main>
  );
}
