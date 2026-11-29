import type { NavSection } from "@devmoter/contracts";
import { Icon } from "@devmoter/ui";
import { useI18n } from "../i18n/I18nProvider.tsx";
import { routeHref } from "../hooks/route.ts";
import { NAV_ITEMS } from "./nav-items.ts";

export function Sidebar({ route, collapsed, drawerOpen, onToggleCollapsed, onCloseDrawer }: {
  route: NavSection;
  collapsed: boolean;
  drawerOpen: boolean;
  onToggleCollapsed: () => void;
  onCloseDrawer: () => void;
}) {
  const { t } = useI18n();
  return (
    <>
      {drawerOpen ? <div className="dm-scrim" onClick={onCloseDrawer} aria-hidden="true" /> : null}
      <nav
        id="dm-sidebar"
        className={`dm-sidebar${collapsed ? " is-collapsed" : ""}${drawerOpen ? " is-open" : ""}`}
        aria-label={t("nav.label")}
      >
        <div className="dm-sidebar__mobile-head">
          <span className="dm-logo">DevMoter <b>HOME</b></span>
          <button type="button" className="dm-icon-button" onClick={onCloseDrawer} aria-label={t("nav.close")}>
            <Icon name="close" />
          </button>
        </div>
        <ul className="dm-nav">
          {NAV_ITEMS.map((item) => (
            <li key={item.section}>
              <a
                href={routeHref(item.section)}
                className="dm-nav__link"
                aria-current={route === item.section ? "page" : undefined}
                title={collapsed ? t(item.label) : undefined}
                onClick={onCloseDrawer}
              >
                <Icon name={item.icon} />
                <span className="dm-nav__label">{t(item.label)}</span>
              </a>
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="dm-nav__collapse"
          onClick={onToggleCollapsed}
          aria-label={collapsed ? t("nav.expand") : t("nav.collapse")}
          aria-expanded={!collapsed}
          aria-controls="dm-sidebar"
        >
          <Icon name="sidebar" />
          <span className="dm-nav__label">{collapsed ? t("nav.expand") : t("nav.collapse")}</span>
        </button>
      </nav>
    </>
  );
}

export function MobileTabBar({ route, items, onMore }: { route: NavSection; items: readonly NavSection[]; onMore: () => void }) {
  const { t } = useI18n();
  return (
    <nav className="dm-tabbar" aria-label={t("nav.label")}>
      {NAV_ITEMS.filter((item) => items.includes(item.section)).map((item) => (
        <a key={item.section} href={routeHref(item.section)} aria-current={route === item.section ? "page" : undefined}>
          <Icon name={item.icon} />
          <span>{t(item.label)}</span>
        </a>
      ))}
      <button type="button" onClick={onMore} aria-controls="dm-sidebar" aria-label={t("nav.open")}>
        <Icon name="menu" />
        <span>{t("nav.more")}</span>
      </button>
    </nav>
  );
}
