import { useCallback, useEffect, useState } from "react";
import type { HomeAuthSession, HomeAuthStatus, HomeLoginActivity, HomePasskey, HomeTrustedDevice } from "@devmoter/contracts";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import { AuthApiError, addPasskey, listActivity, listDevices, listPasskeys, listSessions, logout, removeDevice, removePasskey, revokeOtherSessions, revokeSession, revokeSuspiciousSessions } from "../../services/auth-api.ts";
import { passkeysSupported } from "../../services/passkey.ts";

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
  passkey_cloned: "auth.event.passkeyCloned"
};

/** Authentication Center: who is signed in, from where, and what happened recently. */
export function AuthCenter({ status, onChanged }: { status: HomeAuthStatus; onChanged: () => void }) {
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
  const passkeyNotice: MessageKey | null = !status.passkeyRpId ? "auth.passkeyAgentOff" : !passkeysSupported(status.passkeyRpId) ? "auth.passkeyUnsupported" : null;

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
        <p className="dm-muted">{t(passkeyNotice)}</p>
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
