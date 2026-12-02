import { useCallback, useEffect, useRef, useState } from "react";
import type { ModuleStatusReport, NavSection } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon, StatusBadge } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import { useDismiss } from "../../hooks/useDismiss.ts";
import type { Connection } from "../../hooks/useOverview.ts";
import { activeAppPickerItem, resolveAppPickerItems } from "./appPickerModel.ts";

export function AppPicker({
  route,
  modules,
  reports,
  connection,
  onSelect
}: {
  route: NavSection;
  modules: readonly ModuleDefinition[];
  reports: readonly ModuleStatusReport[] | undefined;
  connection: Connection;
  onSelect: (route: NavSection) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const items = resolveAppPickerItems(route, modules, reports, connection);
  const active = activeAppPickerItem(route, items);

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  useDismiss(containerRef, open, () => close(true));

  useEffect(() => {
    if (!open) return;
    const selectedIndex = Math.max(0, items.findIndex((item) => item.selected));
    requestAnimationFrame(() => itemRefs.current[selectedIndex]?.focus());
  }, [open]);

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const count = items.length;
    const currentIndex = itemRefs.current.findIndex((el) => el === document.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      itemRefs.current[(currentIndex + 1 + count) % count]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      itemRefs.current[(currentIndex - 1 + count) % count]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      itemRefs.current[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      itemRefs.current[count - 1]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      close(true);
    }
  };

  const handleSelect = (target: NavSection) => {
    close(true);
    onSelect(target);
  };

  return (
    <div className="dm-app-picker" ref={containerRef}>
      <button
        ref={triggerRef}
        type="button"
        className="dm-app-picker__trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="dm-app-picker-menu"
        aria-label={`${t("picker.label")}: ${active.name}`}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="dm-logo__mark dm-app-picker__mark" aria-hidden="true">
          <Icon name={active.icon} size={16} />
        </span>
        <span className="dm-app-picker__title">
          {active.id === "home" ? (
            <>DevMoter <b>HOME</b></>
          ) : (
            <>DevMoter <b>{active.shortName}</b></>
          )}
        </span>
        <Icon name="chevronDown" size={16} className={`dm-app-picker__chevron${open ? " is-open" : ""}`} />
      </button>
      {open ? (
        <div
          id="dm-app-picker-menu"
          className="dm-app-picker__menu"
          role="menu"
          aria-label={t("picker.menuLabel")}
          onKeyDown={handleMenuKeyDown}
        >
          {items.map((item, index) => (
            <button
              key={item.id}
              ref={(el) => { itemRefs.current[index] = el; }}
              type="button"
              role="menuitemradio"
              aria-checked={item.selected}
              className={`dm-app-picker__item${item.selected ? " is-selected" : ""}`}
              onClick={() => handleSelect(item.route)}
            >
              <span className="dm-app-picker__item-icon" aria-hidden="true">
                <Icon name={item.icon} size={18} />
              </span>
              <span className="dm-app-picker__item-body">
                <span className="dm-app-picker__item-head">
                  <span className="dm-app-picker__item-name">{item.name}</span>
                  <StatusBadge tone={item.statusTone} label={t(item.statusLabelKey)} />
                </span>
                <span className="dm-app-picker__item-role">{t(item.roleKey)}</span>
              </span>
              <span className="dm-app-picker__item-check" aria-hidden="true">
                {item.selected ? <Icon name="check" size={16} /> : null}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
