import { useCallback, useEffect, useMemo, useState } from "react";
import { VAULT_CATEGORIES, type HomeVault, type VaultCategory } from "@devmoter/contracts";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import { addSecret, AuthApiError, getVault, grantLease, lockVault, revealSecret, revokeLease, revokeSecret, rotateVaultKey, setLeaseBudget, unlockVault, type LeaseInput } from "../../services/auth-api.ts";

const REVEAL_MS = 30_000;
const ERRORS: Record<string, MessageKey> = {
  "wrong-passphrase": "vault.error.passphrase",
  "unlock-locked-out": "vault.error.lockedOut",
  "invalid-credentials": "vault.error.password",
  "mfa-required": "vault.error.code",
  "invalid-code": "vault.error.code",
  locked: "vault.error.lockedOut",
  "vault-locked": "vault.error.locked",
  "invalid-request": "vault.error.invalid",
  "reveal-denied": "vault.error.denied",
  "secret-not-text": "vault.error.notText"
};
const LEASE_ERRORS: Record<string, MessageKey> = {
  ...ERRORS,
  "mfa-required": "vault.error.mfaSession",
  "secret-unusable": "vault.error.secretUnusable",
  "too-many-leases": "vault.error.tooManyLeases",
  "lease-ended": "vault.error.leaseEnded",
  "max_uses must be between the uses so far and 1000": "vault.error.budget"
};
const INJECTS: LeaseInput["inject"][] = ["bearer", "x_api_key", "x_goog_api_key"];
const errorKey = (e: unknown, map = ERRORS): MessageKey => (e instanceof AuthApiError && map[e.code]) || "vault.error.failed";
const csv = (v: string) => v.split(",").map((x) => x.trim()).filter(Boolean);
const EMPTY_LEASE = { secretId: "", holder: "", purpose: "", destination: "", operations: "", paths: "", ttl: "60", maxUses: "100", inject: "bearer" as LeaseInput["inject"] };

/** Vault: secret metadata, unlock/lock, add, show after re-entering the password, revoke, key rotation and Broker leases. */
export function VaultCenter() {
  const { t, locale } = useI18n();
  const [data, setData] = useState<HomeVault | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [query, setQuery] = useState("");
  const [name, setName] = useState("");
  const [category, setCategory] = useState<VaultCategory>("ai_api_key");
  const [value, setValue] = useState("");
  const [expires, setExpires] = useState("");
  const [revealing, setRevealing] = useState<string | null>(null);
  const [shown, setShown] = useState<{ id: string; value: string } | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [rotating, setRotating] = useState(false);
  const [lease, setLease] = useState(EMPTY_LEASE);
  const [budgets, setBudgets] = useState<Record<string, string>>({});
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const when = (iso: string) => (iso ? date.format(new Date(iso)) : t("vault.never"));

  const load = useCallback(() => {
    getVault().then(
      (d) => {
        setData(d);
        setLoadFailed(false);
      },
      () => setLoadFailed(true)
    );
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => setShown(null), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [shown]);

  const run = (op: () => Promise<unknown>, map = ERRORS) => {
    setError(null);
    op().then(load, (e: unknown) => setError(errorKey(e, map)));
  };
  const field = (k: keyof typeof EMPTY_LEASE) => (e: { target: { value: string } }) => setLease((l) => ({ ...l, [k]: e.target.value }));
  const clearAuth = () => {
    setPassword("");
    setCode("");
  };
  const names = useMemo(() => new Map((data?.secrets ?? []).map((s) => [s.id, s.name])), [data]);
  const secrets = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data?.secrets ?? []).filter((s) => !q || s.name.toLowerCase().includes(q) || s.category.includes(q));
  }, [data, query]);
  const mine = data?.status.unlockedByMe === true;
  const reauth = (
    <>
      <input type="password" autoComplete="current-password" value={password} maxLength={1024} placeholder={t("vault.password")} aria-label={t("vault.password")} onChange={(e) => setPassword(e.target.value)} />
      <input inputMode="numeric" autoComplete="one-time-code" value={code} maxLength={8} placeholder={t("vault.code")} aria-label={t("vault.code")} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
    </>
  );

  return (
    <div className="dm-card dm-auth dm-vault">
      <h2>{t("vault.title")}</h2>
      <p className="dm-muted">{t("vault.intro")}</p>
      <p className="dm-muted">{t("vault.securityNotice")}</p>
      {loadFailed ? <p className="dm-login__error" role="alert">{t("vault.loadFailed")}</p> : null}
      {data === null && !loadFailed ? <p className="dm-muted">{t("overview.connecting")}</p> : null}
      {data && !data.status.initialized ? <p className="dm-muted">{t("vault.notInitialized")} <code>devmoter security vault init</code></p> : null}
      {data?.status.initialized ? (
        <>
          <dl className="dm-facts">
            <dt>{t("vault.state")}</dt>
            <dd>{data.status.locked ? t("vault.locked") : mine ? t("vault.unlockedUntil", { time: when(data.status.locksAt) }) : t("vault.unlockedElsewhere")}</dd>
            <dt>{t("vault.key")}</dt>
            <dd>{t("vault.keyGeneration", { generation: data.status.keyGeneration ?? "-", time: when(data.status.keyRotatedAt) })}</dd>
          </dl>
          {data.status.locked ? (
            <form className="dm-auth__add" onSubmit={(e) => {
              e.preventDefault();
              run(() => unlockVault(passphrase).then(() => setPassphrase("")));
            }}>
              <input type="password" autoComplete="off" value={passphrase} maxLength={1024} placeholder={t("vault.passphrase")} aria-label={t("vault.passphrase")} onChange={(e) => setPassphrase(e.target.value)} />
              <button type="submit" className="dm-button" disabled={!passphrase}>{t("vault.unlock")}</button>
            </form>
          ) : mine ? (
            <div className="dm-auth__add">
              <button type="button" className="dm-button" onClick={() => run(() => lockVault().then(() => setShown(null)))}>{t("vault.lock")}</button>
            </div>
          ) : null}

          <h3>{t("vault.secrets")}</h3>
          <input type="search" value={query} placeholder={t("vault.search")} aria-label={t("vault.search")} onChange={(e) => setQuery(e.target.value)} />
          {secrets.length === 0 ? <p className="dm-muted">{t("vault.noSecrets")}</p> : (
            <ul className="dm-auth__list">
              {secrets.map((s) => (
                <li key={s.id}>
                  <span>
                    <strong>{s.name}</strong>
                    <span className="dm-muted">
                      {t(`vault.category.${s.category}` as MessageKey)} · {t("vault.reads", { count: s.reads, time: when(s.lastReadAt) })}
                    </span>
                    {s.revokedAt ? <span className="dm-auth__warn">{t("vault.revokedAt", { time: when(s.revokedAt) })}</span>
                      : s.expired ? <span className="dm-auth__warn">{t("vault.expired")}</span>
                      : s.expiringSoon ? <span className="dm-auth__warn">{t("vault.expiresSoon", { time: when(s.expiresAt) })}</span>
                      : s.expiresAt ? <span className="dm-muted">{t("vault.expires", { time: when(s.expiresAt) })}</span> : null}
                    {shown?.id === s.id ? <code className="dm-vault__value">{shown.value}</code> : null}
                    {revealing === s.id ? (
                      <form className="dm-auth__add" onSubmit={(e) => {
                        e.preventDefault();
                        setError(null);
                        revealSecret(s.id, password, code || undefined).then((r) => {
                          setShown({ id: s.id, value: r.value });
                          setRevealing(null);
                          clearAuth();
                          load();
                        }, (err: unknown) => setError(errorKey(err)));
                      }}>
                        {reauth}
                        <button type="submit" className="dm-button" disabled={!password}>{t("vault.show")}</button>
                      </form>
                    ) : null}
                  </span>
                  {s.mine && !s.revokedAt ? (
                    <span className="dm-vault__actions">
                      {shown?.id === s.id ? <button type="button" className="dm-button" onClick={() => setShown(null)}>{t("vault.hide")}</button>
                        : mine && !s.expired ? <button type="button" className="dm-button" onClick={() => { clearAuth(); setRevealing(revealing === s.id ? null : s.id); }}>{t("vault.show")}</button> : null}
                      {confirmRevoke === s.id ? (
                        <button type="button" className="dm-button dm-auth__danger" onClick={() => run(() => revokeSecret(s.id).then(() => setConfirmRevoke(null)))}>{t("vault.revokeConfirm")}</button>
                      ) : (
                        <button type="button" className="dm-button" onClick={() => setConfirmRevoke(s.id)}>{t("vault.revoke")}</button>
                      )}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}

          {mine ? (
            <>
              <h3>{t("vault.add")}</h3>
              <form className="dm-perm__form" onSubmit={(e) => {
                e.preventDefault();
                const at = expires ? new Date(`${expires}T23:59:59`).getTime() : undefined;
                run(() => addSecret({ name: name.trim(), category, value, expiresAt: at }).then(() => {
                  setName("");
                  setValue("");
                  setExpires("");
                }));
              }}>
                <label className="dm-field">
                  <span>{t("vault.name")}</span>
                  <input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
                </label>
                <label className="dm-field">
                  <span>{t("vault.categoryLabel")}</span>
                  <select value={category} onChange={(e) => setCategory(e.target.value as VaultCategory)}>
                    {VAULT_CATEGORIES.map((c) => <option key={c} value={c}>{t(`vault.category.${c}` as MessageKey)}</option>)}
                  </select>
                </label>
                <label className="dm-field">
                  <span>{t("vault.value")}</span>
                  <textarea className="dm-vault__input" rows={3} autoComplete="off" spellCheck={false} value={value} maxLength={16384} onChange={(e) => setValue(e.target.value)} />
                </label>
                <label className="dm-field">
                  <span>{t("vault.expiresOn")}</span>
                  <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
                </label>
                <div className="dm-auth__add">
                  <button type="submit" className="dm-button" disabled={!name.trim() || !value}>{t("vault.addButton")}</button>
                </div>
              </form>
            </>
          ) : null}

          <h3>{t("vault.leases")}</h3>
          <p className="dm-muted">{t("vault.leasesIntro")}</p>
          {data.leases.length === 0 ? <p className="dm-muted">{t("vault.noLeases")}</p> : (
            <ul className="dm-auth__list">
              {data.leases.map((l) => (
                <li key={l.id}>
                  <span>
                    <strong>{t("vault.leaseOf", { holder: l.holder, secret: names.get(l.secretId) ?? l.secretId })}</strong>
                    <span className="dm-muted">{l.purpose} · {l.destinations.join(", ")}</span>
                    <code>{l.id}</code>
                    <span className="dm-muted">{t("vault.leaseScope", { operations: l.operations.join(", "), paths: l.paths.length ? l.paths.join(", ") : t("vault.leaseAnyPath"), inject: l.inject })}</span>
                    <span className={l.state === "active" ? "dm-muted" : "dm-auth__warn"}>
                      {t(`vault.lease.${l.state}` as MessageKey)} · {t("vault.leaseUses", { uses: l.uses, max: l.maxUses, time: when(l.expiresAt) })}
                    </span>
                  </span>
                  {l.state === "active" || l.state === "exhausted" ? (
                    <form className="dm-auth__add" onSubmit={(e) => {
                      e.preventDefault();
                      run(() => setLeaseBudget(l.id, Number(budgets[l.id])).then(() => setBudgets((b) => ({ ...b, [l.id]: "" }))), LEASE_ERRORS);
                    }}>
                      <input type="number" min={Math.max(1, l.uses)} max={1000} value={budgets[l.id] ?? ""} placeholder={String(l.maxUses)} aria-label={t("vault.budget")} onChange={(e) => setBudgets((b) => ({ ...b, [l.id]: e.target.value }))} />
                      <button type="submit" className="dm-button" disabled={!budgets[l.id]}>{t("vault.budgetButton")}</button>
                      <button type="button" className="dm-button" onClick={() => run(() => revokeLease(l.id))}>{t("vault.revoke")}</button>
                    </form>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {mine && data.secrets.some((s) => !s.revokedAt && !s.expired) ? (
            <>
              <h3>{t("vault.grant")}</h3>
              <p className="dm-muted">{t("vault.grantIntro")}</p>
              <form className="dm-perm__form" onSubmit={(e) => {
                e.preventDefault();
                const input: LeaseInput = {
                  secretId: lease.secretId, holder: lease.holder.trim(), purpose: lease.purpose.trim(), destinations: [lease.destination.trim()],
                  operations: csv(lease.operations), paths: csv(lease.paths), ttlMinutes: Number(lease.ttl), maxUses: Number(lease.maxUses), inject: lease.inject
                };
                run(() => grantLease(input).then(() => setLease(EMPTY_LEASE)), LEASE_ERRORS);
              }}>
                <label>{t("vault.grantSecret")}
                  <select value={lease.secretId} onChange={field("secretId")}>
                    <option value="" />
                    {data.secrets.filter((s) => !s.revokedAt && !s.expired).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
                <label>{t("vault.grantHolder")}<input value={lease.holder} maxLength={136} placeholder="service:fast" onChange={field("holder")} /></label>
                <label>{t("vault.grantPurpose")}<input value={lease.purpose} maxLength={200} onChange={field("purpose")} /></label>
                <label>{t("vault.grantDestination")}<input type="url" value={lease.destination} maxLength={256} placeholder="https://api.openai.com" onChange={field("destination")} /></label>
                <label>{t("vault.grantOperations")}<input value={lease.operations} maxLength={300} placeholder="chat" onChange={field("operations")} /></label>
                <label>{t("vault.grantPaths")}<input value={lease.paths} maxLength={2000} placeholder="/v1/chat/completions" onChange={field("paths")} /></label>
                <label>{t("vault.grantTtl")}<input type="number" min={1} max={1440} value={lease.ttl} onChange={field("ttl")} /></label>
                <label>{t("vault.grantMaxUses")}<input type="number" min={1} max={1000} value={lease.maxUses} onChange={field("maxUses")} /></label>
                <label>{t("vault.grantInject")}
                  <select value={lease.inject} onChange={field("inject")}>
                    {INJECTS.map((i) => <option key={i} value={i}>{i}</option>)}
                  </select>
                </label>
                <div className="dm-auth__add">
                  <button type="submit" className="dm-button" disabled={!lease.secretId || !lease.holder.trim() || !lease.purpose.trim() || !lease.destination.trim() || !csv(lease.operations).length}>{t("vault.grantButton")}</button>
                </div>
              </form>
            </>
          ) : null}

          {mine ? (
            <>
              <h3>{t("vault.rotate")}</h3>
              <p className="dm-muted">{t("vault.rotateIntro")}</p>
              {rotating ? (
                <form className="dm-auth__add" onSubmit={(e) => {
                  e.preventDefault();
                  run(() => rotateVaultKey(password, passphrase, code || undefined).then(() => {
                    setRotating(false);
                    setPassphrase("");
                    clearAuth();
                  }));
                }}>
                  {reauth}
                  <input type="password" autoComplete="off" value={passphrase} maxLength={1024} placeholder={t("vault.passphrase")} aria-label={t("vault.passphrase")} onChange={(e) => setPassphrase(e.target.value)} />
                  <button type="submit" className="dm-button" disabled={!password || !passphrase}>{t("vault.rotateButton")}</button>
                </form>
              ) : (
                <button type="button" className="dm-button" onClick={() => { clearAuth(); setRotating(true); }}>{t("vault.rotateButton")}</button>
              )}
            </>
          ) : null}
          {error ? <p className="dm-login__error" role="alert">{t(error)}</p> : null}
        </>
      ) : null}
    </div>
  );
}
