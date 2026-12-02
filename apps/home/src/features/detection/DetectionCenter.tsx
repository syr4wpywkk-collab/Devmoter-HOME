import { useCallback, useEffect, useMemo, useState } from "react";
import { DETECTION_MAX_REASON, FINDING_SEVERITIES, type DetectionDisposition, type DetectionFinding, type FindingSeverity, type HomeDetection } from "@devmoter/contracts";
import { StatusBadge } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import { AuthApiError, getDetection, markFinding, reopenFinding } from "../../services/auth-api.ts";
import { coverageGaps, dayChoices, groupFindingsByPriority, paginateFindings, visibleFindings, type DetectionView } from "./model.ts";

const VIEWS: DetectionView[] = ["open", "handled", "all"];

const errorKey = (e: unknown): MessageKey =>
  e instanceof AuthApiError
    ? e.code === "mfa-required"
      ? "detection.error.mfa"
      : e.code === "finding-not-found"
        ? "detection.error.gone"
        : e.code === "invalid-request"
          ? "detection.error.invalid"
          : e.code === "blocked-by-countermeasure"
            ? "detection.error.blocked"
            : "detection.error.failed"
    : "detection.error.failed";

/** Detection Center: the last scan's findings, recorded false positives and accepted risks, and what changed. */
export function DetectionCenter() {
  const { t, locale } = useI18n();
  const [data, setData] = useState<HomeDetection | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [view, setView] = useState<DetectionView>("open");
  const [severity, setSeverity] = useState<FindingSeverity | "all">("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [lowExpanded, setLowExpanded] = useState(false);
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [state, setState] = useState<DetectionDisposition>("false_positive");
  const [reason, setReason] = useState("");
  const [days, setDays] = useState(30);
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const when = (iso: string | null) => (iso ? date.format(new Date(iso)) : "-");

  const load = useCallback(() => {
    getDetection()
      .then((d) => {
        setData(d);
        setLoadFailed(false);
      })
      .catch(() => setLoadFailed(true));
  }, []);
  useEffect(load, [load]);

  const shown = useMemo(() => (data ? visibleFindings(data.findings, view, severity, query) : []), [data, view, severity, query]);
  const paged = useMemo(() => paginateFindings(shown, page), [shown, page]);
  const groups = useMemo(() => groupFindingsByPriority(paged.items), [paged.items]);
  const gaps = useMemo(() => (data ? coverageGaps(data.coverage) : []), [data]);
  const handled = data?.findings.filter((f) => f.disposition).length ?? 0;
  const run = (op: () => Promise<unknown>) => {
    setError(null);
    op().then(
      () => {
        setEditing(null);
        load();
      },
      (e: unknown) => setError(errorKey(e))
    );
  };
  const edit = (f: DetectionFinding) => {
    setEditing(f.key);
    setState("false_positive");
    setReason("");
    setDays(30);
  };
  const pickState = (s: DetectionDisposition) => {
    setState(s);
    setDays((d) => Math.min(d, Math.max(...dayChoices(s))));
  };
  const trimmed = reason.trim();

  return (
    <section className="dm-section" aria-labelledby="detection-title">
      <div className="dm-section__head">
        <h2 id="detection-title">{t("detection.title")}</h2>
      </div>
      <div className="dm-card dm-auth dm-detect">
        <p className="dm-muted">{t("detection.intro")}</p>
        {loadFailed ? <p role="alert">{t("detection.loadFailed")}</p> : null}
        {error ? <p role="alert">{t(error)}</p> : null}
        {data ? (
          <>
            <p className="dm-muted">{data.scannedAt ? t("securityCenter.scannedAt", { time: when(data.scannedAt) }) : t("detection.neverScanned")}</p>
            {gaps.length > 0 ? (
              <div>
                <h3>{t("detection.gaps", { count: gaps.length })}</h3>
                <ul className="dm-auth__list">
                  {gaps.map((g) => (
                    <li key={`${g.source}:${g.target}`}>
                      <span>
                        {g.source} <span className="dm-muted">{g.target}</span>
                      </span>
                      <StatusBadge tone="warning" label={g.truncated ? t("detection.truncated") : t(`coverage.${g.coverage}` as MessageKey)} />
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div>
              <div className="dm-detect__bar">
                <h3>{t("detection.findings", { open: data.findings.length - handled, handled })}</h3>
                <div className="dm-detect__filters">
                  <div className="dm-segmented" role="group" aria-label={t("detection.view")}>
                    {VIEWS.map((v) => (
                      <label key={v}>
                        <input
                          type="radio"
                          name="detection-view"
                          value={v}
                          checked={view === v}
                          onChange={() => {
                            setView(v);
                            setPage(1);
                          }}
                        />
                        <span>{t(`detection.view.${v}` as MessageKey)}</span>
                      </label>
                    ))}
                  </div>
                  <label className="dm-field">
                    <select
                      aria-label={t("detection.severity")}
                      value={severity}
                      onChange={(e) => {
                        setSeverity(e.target.value as FindingSeverity | "all");
                        setPage(1);
                      }}
                    >
                      <option value="all">{t("detection.severity.all")}</option>
                      {[...FINDING_SEVERITIES].reverse().map((s) => (
                        <option key={s} value={s}>
                          {t(`severity.${s}` as MessageKey)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="dm-field">
                    <input
                      type="search"
                      aria-label={t("detection.search")}
                      placeholder={t("detection.searchPlaceholder")}
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setPage(1);
                      }}
                    />
                  </label>
                </div>
              </div>
              {shown.length === 0 ? <p className="dm-muted">{t("detection.none")}</p> : null}
              {(() => {
                const renderFinding = (f: DetectionFinding) => (
                  <li key={f.key}>
                    <div className="dm-detect__finding">
                      <StatusBadge tone={f.disposition ? "neutral" : f.severity === "high" || f.severity === "critical" ? "danger" : "warning"} label={t(`severity.${f.severity}` as MessageKey)} />
                      <div>
                        <div>
                          <code>{f.ruleId}</code> {f.target}
                          {f.line !== null ? `:${f.line}` : ""}
                        </div>
                        <div className="dm-muted">{f.message}</div>
                        <div className="dm-muted">{t("detection.firstSeen", { time: when(f.firstSeen || null) })}</div>
                        {f.disposition ? (
                          <div className="dm-detect__mark">
                            <strong>{t(`detection.state.${f.disposition.state}` as MessageKey)}</strong> {f.disposition.reason}
                            <span className="dm-muted"> — {t("detection.markedBy", { who: f.disposition.by, until: when(f.disposition.expiresAt) })}</span>
                          </div>
                        ) : null}
                        {detailKey === f.key ? (
                          <div className="dm-detect__mark">
                            <span className="dm-muted">
                              {t("detection.fingerprint")}: <code>{f.fingerprint}</code>
                            </span>
                          </div>
                        ) : null}
                      </div>
                      <div className="dm-detect__actions">
                        <button type="button" className="dm-button" onClick={() => setDetailKey(detailKey === f.key ? null : f.key)}>
                          {detailKey === f.key ? t("detection.detailsHide") : t("detection.details")}
                        </button>
                        {f.disposition ? (
                          <button type="button" className="dm-button" onClick={() => run(() => reopenFinding(f.key))}>
                            {t("detection.reopen")}
                          </button>
                        ) : editing !== f.key ? (
                          <button type="button" className="dm-button" onClick={() => edit(f)}>
                            {t("detection.record")}
                          </button>
                        ) : null}
                      </div>
                    </div>
                    {editing === f.key ? (
                      <form
                        className="dm-perm__form dm-detect__form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          run(() => markFinding({ key: f.key, state, reason: trimmed, days }));
                        }}
                      >
                        <label className="dm-field">
                          {t("detection.state")}
                          <select value={state} onChange={(e) => pickState(e.target.value as DetectionDisposition)}>
                            <option value="false_positive">{t("detection.state.false_positive")}</option>
                            <option value="accepted_risk">{t("detection.state.accepted_risk")}</option>
                          </select>
                        </label>
                        <label className="dm-field">
                          {t("detection.days")}
                          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
                            {dayChoices(state).map((d) => (
                              <option key={d} value={d}>
                                {t("detection.daysValue", { count: d })}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="dm-field dm-detect__reason">
                          {t("detection.reason")}
                          <textarea value={reason} maxLength={DETECTION_MAX_REASON} rows={2} required onChange={(e) => setReason(e.target.value)} />
                        </label>
                        <p className="dm-muted dm-detect__reason">{t("detection.mfaNote")}</p>
                        <div className="dm-detect__actions">
                          <button type="submit" className="dm-button dm-button--primary" disabled={!trimmed}>
                            {t("detection.save")}
                          </button>
                          <button type="button" className="dm-button" onClick={() => setEditing(null)}>
                            {t("detection.cancel")}
                          </button>
                        </div>
                      </form>
                    ) : null}
                  </li>
                );
                return (
                  <>
                    {groups.highPriority.length > 0 ? (
                      <div>
                        <h4>{t("detection.group.highPriority", { count: groups.highPriority.length })}</h4>
                        <ul className="dm-detect__list">{groups.highPriority.map(renderFinding)}</ul>
                      </div>
                    ) : null}
                    {groups.lowPriority.length > 0 ? (
                      <div>
                        <button type="button" className="dm-button" aria-expanded={lowExpanded} onClick={() => setLowExpanded((v) => !v)}>
                          {t("detection.group.lowPriority", { count: groups.lowPriority.length })}
                        </button>
                        {lowExpanded ? <ul className="dm-detect__list">{groups.lowPriority.map(renderFinding)}</ul> : null}
                      </div>
                    ) : null}
                  </>
                );
              })()}
              {paged.totalPages > 1 ? (
                <div className="dm-detect__bar">
                  <span className="dm-muted">{t("detection.pageInfo", { page: paged.page, totalPages: paged.totalPages, total: paged.total })}</span>
                  <div className="dm-detect__actions">
                    <button type="button" className="dm-button" disabled={paged.page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                      {t("detection.prevPage")}
                    </button>
                    <button type="button" className="dm-button" disabled={paged.page >= paged.totalPages} onClick={() => setPage((p) => Math.min(paged.totalPages, p + 1))}>
                      {t("detection.nextPage")}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            <div>
              <h3>{t("detection.scanHistory")}</h3>
              {data.scans.length === 0 ? <p className="dm-muted">{t("detection.noScans")}</p> : null}
              <ul className="dm-auth__list">
                {data.scans.slice(0, 20).map((s, i) => (
                  <li key={`${s.at}:${i}`}>
                    <span>{when(s.at)}</span>
                    <span className="dm-muted">{t("detection.scanLine", { total: s.findings, critical: s.critical, high: s.high, added: s.newTotal, resolved: s.resolvedTotal })}</span>
                    {s.notClean > 0 ? <StatusBadge tone="warning" label={t("detection.notClean", { count: s.notClean })} /> : <StatusBadge tone="success" label={t("coverage.scanned")} />}
                  </li>
                ))}
              </ul>
            </div>

            <div>
              <h3>{t("detection.history")}</h3>
              {data.history.length === 0 ? <p className="dm-muted">{t("detection.noHistory")}</p> : null}
              <ul className="dm-auth__list">
                {data.history.slice(0, 50).map((h, i) => (
                  <li key={`${h.at}:${h.fingerprint}:${i}`}>
                    <span>
                      {h.kind === "mark" && h.state ? t(`detection.state.${h.state}` as MessageKey) : t("detection.reopened")} <code>{h.ruleId}</code>
                      {h.reason ? <span className="dm-muted"> — {h.reason}</span> : null}
                    </span>
                    <span className="dm-muted">
                      {h.actor} · {when(h.at)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
}
