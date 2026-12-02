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
      <ul className="dm-actions dm-actions--compact">
        {QUICK_ACTIONS.map((action) => {
          const detailId = `action-${action.id}-detail`;
          const label = t(action.label);
          const planned = t("actions.planned");
          return (
            <li key={action.id}>
              <a
                className="dm-action dm-action--icon"
                href={routeHref(action.target)}
                aria-label={`${label} (${planned})`}
                aria-describedby={detailId}
                title={t(action.detail)}
              >
                <span className="dm-action__icon-wrap" aria-hidden="true">
                  <Icon name={action.icon} size={20} />
                </span>
                <span className="dm-action__label">{label}</span>
                <span className="dm-pill">{planned}</span>
                <span id={detailId} className="dm-sr-only">
                  {t(action.detail)} — {t("actions.openRelated", { destination: t(action.destinationLabel) })}
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
