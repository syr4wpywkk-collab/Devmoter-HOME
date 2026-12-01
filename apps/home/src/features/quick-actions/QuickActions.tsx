import { Icon } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import { routeHref } from "../../hooks/route.ts";
import { QUICK_ACTIONS } from "./actions.ts";

export function QuickActions() {
  const { t } = useI18n();
  return (
    <section className="dm-section" aria-labelledby="actions-title">
      <div className="dm-section__head">
        <h2 id="actions-title">{t("actions.title")}</h2>
      </div>
      <p className="dm-muted">{t("actions.intro")}</p>
      <ul className="dm-actions">
        {QUICK_ACTIONS.map((action) => {
          const detailId = `action-${action.id}-detail`;
          return (
            <li key={action.id}>
              <a className="dm-action" href={routeHref(action.target)} aria-describedby={detailId}>
                <Icon name={action.icon} size={18} />
                <span className="dm-action__label">{t(action.label)}</span>
                <span className="dm-pill">{t("actions.planned")}</span>
                <span id={detailId} className="dm-action__detail">{t(action.detail)}</span>
                <span className="dm-action__open">
                  {t("actions.openRelated", { destination: t(action.destinationLabel) })}
                  <Icon name="arrowRight" size={14} />
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
