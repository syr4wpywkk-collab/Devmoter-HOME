import { useEffect, useState } from "react";
import type { HomeSandbox, SandboxStatus } from "@devmoter/contracts";
import { Icon, StatusBadge } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import { fetchSandboxStatus } from "../../services/home-api.ts";

const REFRESH_MS = 30_000;

/** Countermeasures area: sandbox backends, isolation self-test, recent runs and isolated agents. Read-only. */
export function SandboxPanel() {
  const { t } = useI18n();
  const [state, setState] = useState<HomeSandbox | "loading">("loading");
  useEffect(() => {
    const controller = new AbortController();
    const load = (background = false) =>
      fetchSandboxStatus(controller.signal, background).then(setState, () => {
        if (!controller.signal.aborted) setState({ agent: "unreachable" });
      });
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load(true);
    }, REFRESH_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, []);
  const sandbox = state !== "loading" && state.agent === "connected" ? state.sandbox : null;
  return (
    <div className="dm-security__sandbox" aria-labelledby="sandbox-title">
      <div className="dm-security__row">
        <h3 id="sandbox-title">
          <Icon name="radar" size={16} /> {t("sandbox.title")}
        </h3>
        <VerificationBadge sandbox={sandbox} />
      </div>
      {sandbox ? <SandboxView sandbox={sandbox} /> : <p className="dm-muted">{state === "loading" ? t("sandbox.loading") : t(`sandbox.state.${state.agent}` as MessageKey)}</p>}
    </div>
  );
}

function VerificationBadge({ sandbox }: { sandbox: SandboxStatus | null }) {
  const { t } = useI18n();
  const v = sandbox?.verification;
  if (!v) return <StatusBadge tone="warning" label={t("sandbox.unverified")} />;
  return v.passed ? <StatusBadge tone="success" label={t("sandbox.verified")} /> : <StatusBadge tone="danger" label={t("sandbox.verifyFailed")} />;
}

function SandboxView({ sandbox }: { sandbox: SandboxStatus }) {
  const { t, formatTime } = useI18n();
  const v = sandbox.verification;
  return (
    <div className="dm-security__report">
      <div>
        <h4>{t("sandbox.backends")}</h4>
        <p className="dm-muted">{sandbox.checkedAt ? t("sandbox.checkedAt", { time: formatTime(sandbox.checkedAt) }) : t("sandbox.neverChecked")}</p>
        {sandbox.backends.length ? (
          <ul className="dm-security__list">
            {sandbox.backends.map((b) => (
              <li key={b.backend}>
                <span>
                  <code>{b.backend}</code>
                  {b.version ? <span className="dm-muted"> {b.version}</span> : null}
                  <span className="dm-muted"> — {b.enforces.length ? t("sandbox.enforces", { list: b.enforces.map((e) => t(`sandbox.enforce.${e}` as MessageKey)).join("・") }) : t("sandbox.noEnforcement")}</span>
                  {b.note ? <span className="dm-muted"> ({b.note})</span> : null}
                </span>
                <StatusBadge tone={b.available ? "success" : "muted"} label={b.available ? t("sandbox.available") : t("sandbox.unavailable")} />
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <div>
        <h4>{t("sandbox.verification")}</h4>
        {v ? (
          <>
            <p className="dm-muted">{t("sandbox.verifiedAt", { time: formatTime(v.checkedAt), backend: v.backend, platform: v.arch && v.os ? `${v.os}/${v.arch}` : t("sandbox.platformUnknown") })}</p>
            <ul className="dm-security__list">
              {v.checks.map((c) => (
                <li key={c.name}>
                  <Icon name={c.passed ? "check" : "alert"} size={14} />
                  <span>
                    <code>{c.name}</code>
                    {c.detail ? <span className="dm-muted"> — {c.detail}</span> : null}
                  </span>
                  <StatusBadge tone={c.passed ? "success" : "danger"} label={c.passed ? t("securityCenter.pass") : t("sandbox.checkFailed")} />
                </li>
              ))}
            </ul>
          </>
        ) : (
          <>
            <p className="dm-muted">{t("sandbox.neverVerified")}</p>
            <code>devmoter security sandbox verify</code>
          </>
        )}
        {v && !v.passed ? <code>devmoter security sandbox verify</code> : null}
      </div>
      <div>
        <h4>{t("sandbox.runs")}</h4>
        {sandbox.runs.length ? (
          <ul className="dm-security__list">
            {sandbox.runs.map((r) => (
              <li key={r.id}>
                <StatusBadge tone={r.outcome === "ok" ? "success" : r.outcome === "refused" ? "muted" : "danger"} label={t(`sandbox.outcome.${r.outcome}` as MessageKey)} />
                <span>
                  <code>{r.command.join(" ")}</code>{" "}
                  <span className="dm-muted">
                    {r.agent ?? t("sandbox.noAgent")}{r.backend ? ` · ${r.backend}` : ""} · {t(`sandbox.network.${r.network}` as MessageKey)} · {formatTime(r.startedAt)}
                    {r.finishedAt ? ` · ${formatDuration(Date.parse(r.finishedAt) - Date.parse(r.startedAt))}` : ` · ${t("sandbox.running")}`}
                    {r.exitCode !== null ? ` · exit ${r.exitCode}` : ""}
                    {r.detail ? ` — ${r.detail}` : ""}
                  </span>
                </span>
                {r.staging !== "none" ? <StatusBadge tone={r.staging === "rolled_back" ? "warning" : "muted"} label={t(`sandbox.staging.${r.staging}` as MessageKey)} /> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="dm-muted">{t("sandbox.noRuns")}</p>
        )}
      </div>
      <div>
        <h4>{t("sandbox.isolated", { count: sandbox.isolated.length })}</h4>
        {sandbox.isolated.length ? (
          <ul className="dm-security__isolated">
            {sandbox.isolated.map((m) => (
              <li key={m.id}>
                <div className="dm-security__row">
                  <StatusBadge tone="danger" label={t(`sandbox.measure.${m.measure}` as MessageKey)} />
                  <strong>{m.target ?? t("sandbox.allAgents")}</strong>
                  <span className="dm-muted">{formatTime(m.appliedAt)}</span>
                </div>
                <p>{t("sandbox.reason", { reason: m.reason })}</p>
                <p className="dm-muted">{t("sandbox.releaseHint")}</p>
                <pre className="dm-code">
                  <code>{`devmoter-security counter release --id ${m.id} --confirm ${m.id}`}</code>
                </pre>
              </li>
            ))}
          </ul>
        ) : (
          <p className="dm-muted">{t("sandbox.noneIsolated")}</p>
        )}
      </div>
    </div>
  );
}

function formatDuration(ms: number): string {
  ms = Math.max(0, ms);
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}
