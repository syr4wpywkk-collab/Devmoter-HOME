import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { HomeAuthSession, HomeAuthStatus, HomeLoginActivity, HomePasskey, HomeTrustedDevice, SecurityRecoveryStatus } from "@devmoter/contracts";
import { StatusBadge } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import { AuthApiError, addPasskey, confirmMfa, disableMfa, enrollMfa, getMfa, listActivity, listDevices, listPasskeys, listSessions, logout, removeDevice, removePasskey, revokeOtherSessions, revokeSession, revokeSuspiciousSessions } from "../../services/auth-api.ts";
import { passkeysSupported } from "../../services/passkey.ts";
import { recoverySteps } from "./recovery-methods.ts";

const EVENTS: Record<string, MessageKey> = {
  login: "auth.event.login",
  login_failed: "auth.event.loginFailed",
  login_blocked: "auth.event.blocked",
  session_revoked: "auth.event.revoked",
  session_suspicious: "auth.event.suspicious",
  password_init: "auth.event.passwordInit",
  password_passwd: "auth.event.passwordChanged",
  recovery_reset: "auth.event.recoveryReset",
  passkey_added: "auth.event.passkeyAdded",
  passkey_removed: "auth.event.passkeyRemoved",
  passkey_cloned: "auth.event.passkeyCloned",
  mfa_enabled: "auth.event.mfaEnabled",
  mfa_disabled: "auth.event.mfaDisabled"
};

const MFA_ERRORS: Record<string, MessageKey> = {
  "invalid-credentials": "auth.mfa.error.password",
  "invalid-code": "auth.mfa.error.code",
  "invalid-request": "auth.mfa.error.code",
  "mfa-required": "auth.mfa.error.session",
  locked: "auth.mfa.error.locked"
};

/** Authenticator-app second factor: set up (password, then a code from the app) or turn off. */
function MfaSection({ onChanged }: { onChanged: () => void }) {
  const { t } = useI18n();
  const [state, setState] = useState<{ enabled: boolean; pending: boolean } | null>(null);
  const [setup, setSetup] = useState<{ otpauthUri: string; secret: string } | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<MessageKey | null>(null);
  const load = useCallback(() => {
    getMfa().then(setState, () => setState(null));
  }, []);
  useEffect(load, [load]);
  const run = (task: () => Promise<unknown>) => (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    task()
      .then(() => {
        setPassword("");
        setCode("");
        load();
      })
      .catch((err: unknown) => setError((err instanceof AuthApiError && MFA_ERRORS[err.code]) || "auth.mfa.error.failed"))
      .finally(onChanged);
  };
  const codeField = (
    <label className="dm-field">
      <span>{t("auth.mfa.code")}</span>
      <input value={code} inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required onChange={(e) => setCode(e.target.value.trim())} />
    </label>
  );
  const passwordField = (
    <label className="dm-field">
      <span>{t("auth.mfa.password")}</span>
      <input type="password" value={password} autoComplete="current-password" required onChange={(e) => setPassword(e.target.value)} />
    </label>
  );
  return (
    <>
      <h3>{t("auth.mfa.title")}</h3>
      {state === null ? (
        <p className="dm-muted">{t("overview.connecting")}</p>
      ) : state.enabled ? (
        <form className="dm-auth__add" onSubmit={run(() => disableMfa(password, code))}>
          <p className="dm-muted">{t("auth.mfa.on")}</p>
          {passwordField}
          {codeField}
          <button type="submit" className="dm-button dm-auth__danger">{t("auth.mfa.disable")}</button>
        </form>
      ) : setup ? (
        <form className="dm-auth__add" onSubmit={run(() => confirmMfa(code).then(() => setSetup(null)))}>
          <p>{t("auth.mfa.scan")}</p>
          <code className="dm-auth__secret">{setup.secret}</code>
          <a className="dm-muted" href={setup.otpauthUri}>{t("auth.mfa.openApp")}</a>
          {codeField}
          <button type="submit" className="dm-button">{t("auth.mfa.confirm")}</button>
        </form>
      ) : (
        <form className="dm-auth__add" onSubmit={run(() => enrollMfa(password).then(setSetup))}>
          <p className="dm-muted">{t(state.pending ? "auth.mfa.pending" : "auth.mfa.off")}</p>
          {passwordField}
          <button type="submit" className="dm-button">{t("auth.mfa.start")}</button>
        </form>
      )}
      {error ? <p className="dm-login__error" role="alert">{t(error)}</p> : null}
    </>
  );
}

/** Authentication Center: who is signed in, from where, and what happened recently. */
function RecoverySection({ recovery, user }: { recovery: SecurityRecoveryStatus | null; user: string }) {
  const { t } = useI18n();
  return (
    <>
      <h3>{t("auth.recovery.title")}</h3>
      <p className="dm-muted">{t("auth.recovery.note")}</p>
      {recovery ? (
        <p>{t("securityCenter.recoveryKeys", { count: recovery.keysActive })}</p>
      ) : (
        <p className="dm-muted">{t("auth.recovery.unknown")}</p>
      )}
      <ul className="dm-auth__list">
        {recoverySteps(recovery, user).map((s) => (
          <li key={s.label}>
            <span>
              {t(s.label)}
              <code className="dm-muted">{s.command}</code>
            </span>
            {s.due ? <StatusBadge tone="warning" label={t("auth.recovery.due")} /> : null}
          </li>
        ))}
      </ul>
    </>
  );
}

export function AuthCenter({ status, recovery, onChanged }: { status: HomeAuthStatus; recovery: SecurityRecoveryStatus | null; onChanged: () => void }) {
  const { t, locale } = useI18n();
  const eventLabel = (e: string) => {
    const key = EVENTS[e];
    return key ? t(key) : e;
  };
  const [sessions, setSessions] = useState<HomeAuthSession[] | null>(null);
  const [activity, setActivity] = useState<HomeLoginActivity[] | null>(null);
  const [devices, setDevices] = useState<HomeTrustedDevice[]>([]);
  const [passkeys, setPasskeys] = useState<HomePasskey[]>([]);
  const [passkeyName, setPasskeyName] = useState("");
  const [passkeyError, setPasskeyError] = useState<MessageKey | null>(null);
  const [failed, setFailed] = useState(false);
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const when = (iso: string) => (iso ? date.format(new Date(iso)) : "-");

  const load = useCallback(() => {
    Promise.all([listSessions(), listActivity(), listDevices().catch((): HomeTrustedDevice[] => []), listPasskeys().catch((): HomePasskey[] => [])])
      .then(([s, a, d, p]) => {
        setSessions(s);
        setActivity(a);
        setDevices(d);
        setPasskeys(p);
        setFailed(false);
      })
      .catch(() => setFailed(true));
  }, []);
  useEffect(load, [load]);

  const act = (run: () => Promise<unknown>) => () => {
    run().then(load, () => setFailed(true)).finally(onChanged);
  };

  const add = () => {
    setPasskeyError(null);
    addPasskey(passkeyName.trim() || t("auth.passkeyDefaultName"))
      .then(() => {
        setPasskeyName("");
        load();
      })
      .catch((e: unknown) =>
        setPasskeyError(e instanceof DOMException ? "login.error.passkeyCancelled" : e instanceof AuthApiError && e.code === "mfa-required" ? "auth.passkeyMfa" : "auth.passkeyFailed")
      )
      .finally(onChanged);
  };
  const passkeyNotice: MessageKey | null = !status.passkeyRpId
    ? "auth.passkeyAgentOff"
    : !passkeysSupported(status.passkeyRpId, status.passkeyOrigins)
      ? "auth.passkeyUnsupported"
      : null;
  const passkeyNoticeVars = { current: window.location.origin, origins: status.passkeyOrigins.join(" / ") || "-" };

  if (status.mode === "off" && !status.session) {
    return (
      <div className="dm-card">
        <h2>{t("auth.title")}</h2>
        <p>{t(status.agent === "connected" ? "auth.off" : "auth.offNoAgent")}</p>
      </div>
    );
  }
  const me = status.session;
  const others = (sessions ?? []).filter((s) => s.state === "active" && !s.current);
  const suspicious = others.filter((s) => s.suspicious);
  return (
    <div className="dm-card dm-auth">
      <div className="dm-section__head">
        <h2>{t("auth.title")}</h2>
        <button type="button" className="dm-button" onClick={act(logout)}>{t("auth.logout")}</button>
      </div>
      {me ? (
        <dl className="dm-facts">
          <dt>{t("auth.user")}</dt><dd>{me.user}</dd>
          <dt>{t("auth.signedInAt")}</dt><dd>{when(me.issuedAt)}</dd>
          <dt>{t("auth.expiresAt")}</dt><dd>{when(me.expiresAt)}</dd>
          <dt>{t("auth.failed24h")}</dt><dd className="dm-num">{status.failedLogins24h ?? "-"}</dd>
        </dl>
      ) : null}
      {failed ? <p className="dm-login__error" role="alert">{t("auth.loadFailed")}</p> : null}
      <h3>{t("auth.sessions")}</h3>
      {sessions === null ? (
        <p className="dm-muted">{t("overview.connecting")}</p>
      ) : (
        <ul className="dm-auth__list">
          {sessions.filter((s) => s.state === "active").map((s) => (
            <li key={s.id}>
              <span>
                <strong>{t(s.current ? "auth.thisSession" : s.thisDevice ? "auth.thisBrowser" : "auth.otherDevice")}</strong>
                <span className="dm-muted">{t("auth.lastSeen", { time: when(s.lastSeen) })}</span>
                {s.suspicious ? <span className="dm-auth__warn">{t("auth.suspicious")}</span> : null}
              </span>
              {s.current ? null : <button type="button" className="dm-button" onClick={act(() => revokeSession(s.id))}>{t("auth.revoke")}</button>}
            </li>
          ))}
        </ul>
      )}
      {suspicious.length > 0 ? (
        <button type="button" className="dm-button dm-auth__danger" onClick={act(revokeSuspiciousSessions)}>{t("auth.revokeSuspicious", { count: suspicious.length })}</button>
      ) : null}
      {others.length > 0 ? (
        <button type="button" className="dm-button dm-auth__danger" onClick={act(revokeOtherSessions)}>{t("auth.revokeOthers", { count: others.length })}</button>
      ) : null}
      {devices.length > 0 ? (
        <>
          <h3>{t("auth.devices")}</h3>
          <ul className="dm-auth__list">
            {devices.map((d) => (
              <li key={d.id}>
                <span>
                  <strong>{t(d.thisBrowser ? "auth.deviceThis" : "auth.deviceOther")}</strong>
                  <span className="dm-muted">{t("auth.deviceUntil", { time: when(d.expiresAt) })}</span>
                </span>
                <button type="button" className="dm-button" onClick={act(() => removeDevice(d.id))}>{t("auth.deviceRemove")}</button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <MfaSection
        onChanged={() => {
          load();
          onChanged();
        }}
      />
      <h3>{t("auth.passkeys")}</h3>
      {passkeys.length > 0 ? (
        <ul className="dm-auth__list">
          {passkeys.map((p) => (
            <li key={p.id}>
              <span>
                <strong>{p.name}</strong>
                <span className="dm-muted">
                  {p.lastUsedAt ? t("auth.passkeyUsed", { time: when(p.lastUsedAt) }) : t("auth.passkeyNeverUsed")}
                  {p.synced ? ` · ${t("auth.passkeySynced")}` : ""}
                </span>
              </span>
              <button type="button" className="dm-button" onClick={act(() => removePasskey(p.id))}>{t("auth.passkeyRemove")}</button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="dm-muted">{t("auth.passkeysNone")}</p>
      )}
      {passkeyNotice ? (
        <p className="dm-muted">{t(passkeyNotice, passkeyNoticeVars)}</p>
      ) : (
        <div className="dm-auth__add">
          <label className="dm-field">
            <span>{t("auth.passkeyName")}</span>
            <input value={passkeyName} maxLength={64} placeholder={t("auth.passkeyDefaultName")} onChange={(e) => setPasskeyName(e.target.value)} />
          </label>
          <button type="button" className="dm-button" onClick={add}>{t("auth.passkeyAdd")}</button>
        </div>
      )}
      {passkeyError ? <p className="dm-login__error" role="alert">{t(passkeyError)}</p> : null}
      <RecoverySection recovery={recovery} user={me?.user ?? ""} />
      <h3>{t("auth.activity")}</h3>
      {activity && activity.length > 0 ? (
        <ul className="dm-auth__list dm-auth__activity">
          {activity.slice(0, 20).map((a, i) => (
            <li key={`${a.at}-${i}`} className={a.success ? undefined : "is-failed"}>
              <span>{eventLabel(a.event)}</span>
              <time className="dm-muted dm-num" dateTime={a.at}>{when(a.at)}</time>
            </li>
          ))}
        </ul>
      ) : (
        <p className="dm-muted">{t("auth.noActivity")}</p>
      )}
    </div>
  );
}
