import type { HomeOverview } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon, StatusBadge, type IconName } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import { routeHref } from "../../hooks/route.ts";

const AREA_ICONS: Record<string, IconName> = {
  permissions: "users",
  recovery: "lifebuoy",
  secrets: "key",
  logins: "lock",
  detection: "eye",
  countermeasures: "radar"
};

export function SecurityCenter({ data, module, compact = false }: { data: HomeOverview | null; module: ModuleDefinition | undefined; compact?: boolean }) {
  const { t, text } = useI18n();
  const security = data?.security;
  return (
    <section className="dm-section" aria-labelledby="security-title">
      <div className="dm-section__head">
        <h2 id="security-title">{t("securityCenter.title")}</h2>
        {compact ? (
          <a className="dm-link" href={routeHref("security")}>
            {t("securityCenter.open")}
          </a>
        ) : null}
      </div>
      <div className="dm-card dm-security">
        <div className="dm-security__status" role="status">
          <Icon name="alert" size={22} className="dm-security__icon" />
          <div>
            <div className="dm-security__row">
              <strong>{t("securityCenter.agent")}</strong>
              <StatusBadge tone="muted" label={security?.agent === "connected" ? t("overview.connected") : t("securityCenter.notConnected")} />
            </div>
            <p>{security ? t("securityCenter.unknown") : t("overview.unavailable")}</p>
          </div>
        </div>
        {module ? (
          <ul className="dm-security__areas" aria-label={t("securityCenter.capabilities")}>
            {module.capabilities.map((capability) => (
              <li key={capability.id}>
                <Icon name={AREA_ICONS[capability.id] ?? "shield"} size={16} />
                <span>{text(capability.label)}</span>
                <span className="dm-pill">{capability.status === "available" ? t("module.available") : t("module.planned")}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {!compact && security ? (
          <div className="dm-security__checks">
            <h3>{t("securityCenter.selfChecks")}</h3>
            <p className="dm-muted">{t("securityCenter.selfChecksNote")}</p>
            <ul>
              {security.selfChecks.map((check) => (
                <li key={check.id}>
                  <Icon name={check.state === "pass" ? "check" : "alert"} size={16} />
                  <span>{t(`check.${check.id}` as MessageKey)}</span>
                  <StatusBadge tone={check.state === "pass" ? "success" : "warning"} label={check.state === "pass" ? t("securityCenter.pass") : t("securityCenter.fail")} />
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="dm-security__recovery">
          <a className="dm-button" href="/recovery.html">
            <Icon name="lifebuoy" size={16} />
            {t("securityCenter.recovery")}
          </a>
          <p className="dm-muted">{t("securityCenter.recoveryNote")}</p>
        </div>
      </div>
    </section>
  );
}
