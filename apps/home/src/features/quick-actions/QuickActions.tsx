import { Icon } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import { QUICK_ACTIONS } from "./actions.ts";

export function QuickActions() {
  const { t } = useI18n();
  return (
    <section className="dm-section" aria-labelledby="actions-title">
      <div className="dm-section__head">
        <h2 id="actions-title">{t("actions.title")}</h2>
      </div>
      <ul className="dm-actions">
        {QUICK_ACTIONS.map((action) => (
          <li key={action.id}>
            <button type="button" className="dm-action" disabled aria-describedby={`action-${action.id}-status`}>
              <Icon name={action.icon} size={18} />
              <span className="dm-action__label">{t(action.label)}</span>
              <span id={`action-${action.id}-status`} className="dm-pill">
                {t("actions.planned")}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
