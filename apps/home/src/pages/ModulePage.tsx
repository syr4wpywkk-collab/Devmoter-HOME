import type { ModuleStatusReport } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon, StatusBadge } from "@devmoter/ui";
import { useI18n } from "../i18n/I18nProvider.tsx";
import type { MessageKey } from "../i18n/messages.ts";
import { reasonKey, STATE_TONE, stateLabelKey } from "../features/launcher/status.ts";

export function ModulePage({ module, report }: { module: ModuleDefinition; report: ModuleStatusReport | undefined }) {
  const { t, text, formatTime } = useI18n();
  return (
    <section className="dm-section" aria-labelledby="module-title">
      <div className="dm-page-head">
        <span className="dm-module-card__icon"><Icon name={module.icon} size={26} /></span>
        <div>
          <h1 id="module-title">{module.name}</h1>
          <p className="dm-muted">{text(module.description)}</p>
        </div>
      </div>
      <div className="dm-card">
        <dl className="dm-facts">
          <dt>{t("module.status")}</dt>
          <dd>
            <StatusBadge tone={STATE_TONE[report?.state ?? "unknown"]} label={t(stateLabelKey(report))} />{" "}
            <span className="dm-muted">{t(reasonKey(report), { env: module.health?.urlEnv ?? "" })}</span>
          </dd>
          <dt>{t("launcher.version")}</dt>
          <dd>{report?.version ?? t("launcher.versionUnknown")}</dd>
          <dt>{t("module.kind")}</dt>
          <dd>{t(`kind.${module.kind}` as MessageKey)}</dd>
          <dt>{t("module.directory")}</dt>
          <dd><code>{module.directory}</code></dd>
          {report ? (<><dt>{t("module.checkedAt")}</dt><dd>{formatTime(report.checkedAt)}</dd></>) : null}
        </dl>
        {report?.state === "running" && report.openUrl ? (
          <a className="dm-button dm-button--primary" href={report.openUrl} target="_blank" rel="noopener noreferrer">
            {t("launcher.open")} <Icon name="external" size={16} />
          </a>
        ) : null}
      </div>
      <div className="dm-card">
        <h2>{t("module.capabilities")}</h2>
        <ul className="dm-capabilities">
          {module.capabilities.map((capability) => (
            <li key={capability.id}>
              <span>{text(capability.label)}</span>
              <StatusBadge tone={capability.status === "available" ? "success" : "muted"}
                label={capability.status === "available" ? t("module.available") : t("module.planned")} />
            </li>
          ))}
        </ul>
      </div>
      {module.startHint ? (
        <div className="dm-card">
          <h2>{t("launcher.start")}</h2>
          <pre className="dm-code"><code>{`cd ${module.startHint.cwd}\n${module.startHint.command}`}</code></pre>
          {module.health ? <pre className="dm-code"><code>{`${module.health.urlEnv}=http://127.0.0.1:<port> npm run start  # HOME`}</code></pre> : null}
          <p className="dm-muted">{t("module.startNote")}</p>
        </div>
      ) : null}
    </section>
  );
}
