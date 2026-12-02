import { useCallback, useEffect, useMemo, useState } from "react";
import type { HomePermissions } from "@devmoter/contracts";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import { AuthApiError, checkPermission, grantPermission, listPermissions, revokeGrant, revokeSubject } from "../../services/auth-api.ts";
import { ACTIONS, collapseHistory, DURATIONS, PRINCIPAL_KINDS, RESOURCE_KINDS, depthOf, groupBySubject, splitPrincipal } from "./model.ts";

const FINDINGS: Record<string, MessageKey> = {
  ai_admin: "perm.finding.aiAdmin",
  wildcard_destructive: "perm.finding.wildcardDestructive",
  wildcard_secret_access: "perm.finding.wildcardSecret",
  non_expiring_ai_grant: "perm.finding.nonExpiring",
  delegable_root_to_ai: "perm.finding.delegableRoot",
  orphaned_delegation: "perm.finding.orphaned",
  delegation_cycle: "perm.finding.cycle",
  cross_module_escalation: "perm.finding.crossModule"
};
const CHANGES: Record<string, MessageKey> = {
  bootstrap: "perm.change.bootstrap",
  grant: "perm.change.grant",
  delegate: "perm.change.delegate",
  revoke: "perm.change.revoke",
  bind_role: "perm.change.bindRole",
  define_role: "perm.change.defineRole"
};

const errorKey = (e: unknown): MessageKey =>
  e instanceof AuthApiError
    ? e.code === "mfa-required"
      ? "perm.error.mfa"
      : e.code === "self-escalation"
        ? "perm.error.self"
        : e.code === "cannot-revoke-own-owner-grant"
          ? "perm.error.ownOwner"
          : e.code === "invalid-request" || e.code === "invalid-ttl"
            ? "perm.error.invalid"
            : "perm.error.failed"
    : "perm.error.failed";

/** Permission Center: who may do what, what looks over-privileged, and what changed. */
export function PermissionCenter() {
  const { t, locale } = useI18n();
  const [data, setData] = useState<HomePermissions | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [subjectKind, setSubjectKind] = useState<string>("agent");
  const [subjectId, setSubjectId] = useState("");
  const [actions, setActions] = useState<string[]>(["read"]);
  const [resourceKind, setResourceKind] = useState<string>("project");
  const [resourceId, setResourceId] = useState("*");
  const [duration, setDuration] = useState<string>("1h");
  const [effect, setEffect] = useState<"allow" | "deny">("allow");
  const [checkMfa, setCheckMfa] = useState(true);
  const [verdicts, setVerdicts] = useState<{ action: string; allowed: boolean; reason: string }[]>([]);
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const when = (iso: string) => (iso ? date.format(new Date(iso)) : "-");

  const load = useCallback(() => {
    listPermissions()
      .then((d) => {
        setData(d);
        setLoadFailed(false);
      })
      .catch(() => setLoadFailed(true));
  }, []);
  useEffect(load, [load]);

  const groups = useMemo(() => (data ? groupBySubject(data.grants, data.findings) : []), [data]);
  const byId = useMemo(() => new Map((data?.grants ?? []).map((g) => [g.id, g])), [data]);
  const run = (op: () => Promise<unknown>) => {
    setError(null);
    op().then(load, (e: unknown) => setError(errorKey(e)));
  };
  const form = () => ({
    subject: { kind: subjectKind, id: subjectId.trim() },
    resource: { kind: resourceKind, id: resourceId.trim() }
  });
  const grant = () =>
    run(() => grantPermission({ ...form(), actions, effect, ttlMs: DURATIONS.find((d) => d.key === duration)?.ms }).then(() => setSubjectId("")));
  const check = () => {
    setError(null);
    setVerdicts([]);
    Promise.all(actions.map((action) => checkPermission({ ...form(), action, mfa: checkMfa }).then((v) => ({ action, ...v })))).then(setVerdicts, (e: unknown) =>
      setError(errorKey(e))
    );
  };
  // A check evaluates one concrete resource; "*" would test a resource literally named "*".
  const concrete = resourceId.trim() !== "" && !resourceId.includes("*");
  const toggle = (a: string) => setActions((cur) => (cur.includes(a) ? cur.filter((x) => x !== a) : [...cur, a]));

  return (
    <div className="dm-card dm-auth dm-perm">
      <h2>{t("perm.title")}</h2>
      <p className="dm-muted">{t("perm.intro")}</p>
      {loadFailed ? <p className="dm-login__error" role="alert">{t("perm.loadFailed")}</p> : null}
      {data === null && !loadFailed ? <p className="dm-muted">{t("overview.connecting")}</p> : null}
      {data ? (
        <>
          <h3>{t("perm.findings")}</h3>
          {data.findings.length === 0 ? (
            <p className="dm-muted">{t("perm.noFindings")}</p>
          ) : (
            <ul className="dm-auth__list">
              {data.findings.map((f, i) => (
                <li key={`${f.grantId}-${f.kind}-${i}`}>
                  <span>
                    <strong className="dm-auth__warn">{FINDINGS[f.kind] ? t(FINDINGS[f.kind]!) : f.kind}</strong>
                    <span className="dm-muted">{t("perm.findingOf", { subject: f.subject, severity: f.severity })}</span>
                  </span>
                  <button type="button" className="dm-button" onClick={() => run(() => revokeGrant(f.grantId))}>{t("perm.revoke")}</button>
                </li>
              ))}
            </ul>
          )}
          <h3>{t("perm.grants")}</h3>
          {groups.map((g) => (
            <details key={g.subject} className="dm-perm__subject" open={!g.owner}>
              <summary>
                <strong>{g.subject}</strong>
                <span className="dm-muted">
                  {g.owner ? t("perm.owner") : t("perm.grantCount", { count: g.grants.length })}
                  {g.findings.length > 0 ? ` · ${t("perm.warnCount", { count: g.findings.length })}` : ""}
                </span>
              </summary>
              <ul className="dm-auth__list">
                {g.grants.map((x) => (
                  <li key={x.id} style={{ paddingInlineStart: `${depthOf(x, byId) * 16}px` }}>
                    <span>
                      <strong className={x.effect === "deny" ? "dm-auth__warn" : undefined}>
                        {x.effect === "deny" ? `${t("perm.deny")}: ` : ""}
                        {x.actions.join(", ")} → {x.resource}
                      </strong>
                      <span className="dm-muted">
                        {x.expiresAt ? t("perm.until", { time: when(x.expiresAt) }) : t("perm.noExpiry")}
                        {x.parent ? ` · ${t("perm.delegated", { from: byId.get(x.parent)?.subject ?? x.parent })}` : ` · ${t("perm.grantedBy", { by: x.grantedBy })}`}
                        {x.delegable ? ` · ${t("perm.delegable")}` : ""}
                      </span>
                    </span>
                    {g.owner ? null : <button type="button" className="dm-button" onClick={() => run(() => revokeGrant(x.id))}>{t("perm.revoke")}</button>}
                  </li>
                ))}
              </ul>
              {g.owner ? null : (
                <button type="button" className="dm-button dm-auth__danger" onClick={() => run(() => revokeSubject(splitPrincipal(g.subject)))}>
                  {t("perm.revokeAll", { count: g.grants.length })}
                </button>
              )}
            </details>
          ))}
          <h3>{t("perm.add")}</h3>
          <div className="dm-perm__form dm-perm__pickers">
            <div className="dm-field">
              <span>{t("perm.subject")}</span>
              <div className="dm-picker" role="radiogroup" aria-label={t("perm.subjectKind")}>
                {PRINCIPAL_KINDS.map((k) => (
                  <button
                    key={k}
                    type="button"
                    role="radio"
                    aria-checked={subjectKind === k}
                    className={`dm-picker__chip${subjectKind === k ? " is-selected" : ""}`}
                    onClick={() => setSubjectKind(k)}
                  >
                    {k}
                  </button>
                ))}
              </div>
              <input value={subjectId} maxLength={128} placeholder="fast/coder-1" onChange={(e) => setSubjectId(e.target.value)} aria-label={t("perm.subjectId")} />
            </div>
            <div className="dm-field">
              <span>{t("perm.resource")}</span>
              <div className="dm-picker" role="radiogroup" aria-label={t("perm.resourceKind")}>
                {RESOURCE_KINDS.map((k) => (
                  <button
                    key={k}
                    type="button"
                    role="radio"
                    aria-checked={resourceKind === k}
                    className={`dm-picker__chip${resourceKind === k ? " is-selected" : ""}`}
                    onClick={() => setResourceKind(k)}
                  >
                    {k}
                  </button>
                ))}
              </div>
              <input value={resourceId} maxLength={128} onChange={(e) => setResourceId(e.target.value)} aria-label={t("perm.resourceId")} />
            </div>
            <div className="dm-field">
              <span>{t("perm.actions")}</span>
              <div className="dm-picker" role="group" aria-label={t("perm.actions")}>
                {ACTIONS.map((a) => {
                  const selected = actions.includes(a);
                  return (
                    <button
                      key={a}
                      type="button"
                      aria-pressed={selected}
                      className={`dm-picker__chip${selected ? " is-selected" : ""}`}
                      onClick={() => toggle(a)}
                    >
                      {a}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="dm-field">
              <span>{t("perm.duration")}</span>
              <div className="dm-picker" role="radiogroup" aria-label={t("perm.duration")}>
                {DURATIONS.map((d) => (
                  <button
                    key={d.key}
                    type="button"
                    role="radio"
                    aria-checked={duration === d.key}
                    className={`dm-picker__chip${duration === d.key ? " is-selected" : ""}`}
                    onClick={() => setDuration(d.key)}
                  >
                    {t(`perm.duration.${d.key}` as MessageKey)}
                  </button>
                ))}
              </div>
            </div>
            <div className="dm-field">
              <span>{t("perm.effect")}</span>
              <div className="dm-picker" role="radiogroup" aria-label={t("perm.effect")}>
                {(["allow", "deny"] as const).map((eff) => (
                  <button
                    key={eff}
                    type="button"
                    role="radio"
                    aria-checked={effect === eff}
                    className={`dm-picker__chip${effect === eff ? " is-selected" : ""}`}
                    onClick={() => setEffect(eff)}
                  >
                    {t(eff === "allow" ? "perm.allow" : "perm.deny")}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="dm-auth__add">
            <button type="button" className="dm-button" disabled={!subjectId.trim() || !resourceId.trim() || actions.length === 0} onClick={grant}>{t("perm.grant")}</button>
            <button type="button" className="dm-button" disabled={!subjectId.trim() || !concrete || actions.length === 0} onClick={check}>{t("perm.check")}</button>
          </div>
          <label className="dm-check">
            <input type="checkbox" checked={checkMfa} onChange={(e) => setCheckMfa(e.target.checked)} />
            <span>{t("perm.checkMfa")}</span>
          </label>
          {!concrete && resourceId.trim() ? <p className="dm-muted">{t("perm.checkNeedsId")}</p> : null}
          <div className="dm-auth__add">
          </div>
          {verdicts.length > 0 ? (
            <ul className="dm-auth__list" role="status">
              {verdicts.map((v) => (
                <li key={v.action} className={v.allowed ? undefined : "dm-auth__warn"}>
                  {t(v.allowed ? "perm.checkAllowed" : "perm.checkDenied", { action: v.action, reason: v.reason })}
                </li>
              ))}
            </ul>
          ) : null}
          {error ? <p className="dm-login__error" role="alert">{t(error)}</p> : null}
          <h3>{t("perm.history")}</h3>
          {data.history.length === 0 ? (
            <p className="dm-muted">{t("perm.noHistory")}</p>
          ) : (
            <ul className="dm-auth__list dm-auth__activity">
              {collapseHistory(data.history, (id) => byId.get(id)?.subject ?? id).slice(0, 20).map((h, i) => (
                <li key={`${h.at}-${i}`}>
                  <span>
                    {CHANGES[h.kind] ? t(CHANGES[h.kind]!) : h.kind} · {h.subject}
                    {h.count > 1 ? ` ×${h.count}` : ""}
                    <span className="dm-muted">{t("perm.by", { actor: h.actor })}</span>
                  </span>
                  <time className="dm-muted dm-num" dateTime={h.at}>{when(h.at)}</time>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
    </div>
  );
}
