import { useCallback, useRef, useState } from "react";
import { Icon, StatusBadge } from "@devmoter/ui";
import { useI18n } from "../i18n/I18nProvider.tsx";
import { useDismiss } from "../hooks/useDismiss.ts";
import { routeHref } from "../hooks/route.ts";
import type { Notice } from "../features/notifications/notifications.ts";
import type { Connection } from "../hooks/useOverview.ts";

function Popover({ id, label, icon, badge, children }: { id: string; label: string; icon: "bell" | "user"; badge?: number; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);
  return (
    <div className="dm-popover" ref={ref}>
      <button type="button" className="dm-icon-button" aria-label={label} aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <Icon name={icon} />
        {badge ? <span className="dm-count" aria-hidden="true">{badge}</span> : null}
      </button>
      {open ? (
        <div id={id} className="dm-popover__panel" role="region" aria-label={label}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

export function Header({ connection, notices, onOpenPalette, onOpenDrawer }: {
  connection: Connection;
  notices: Notice[];
  onOpenPalette: (query?: string) => void;
  onOpenDrawer: () => void;
}) {
  const { t } = useI18n();
  const isMac = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
  return (
    <header className="dm-header">
      <button type="button" className="dm-icon-button dm-header__menu" onClick={onOpenDrawer} aria-label={t("nav.open")} aria-controls="dm-sidebar">
        <Icon name="menu" />
      </button>
      <a className="dm-logo" href={routeHref("home")} aria-label="DevMoter HOME">
        <svg className="dm-logo__mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 11l8-7 8 7v9H4z" /><path d="M9 20v-5h6v5" /></svg>
        <span>DevMoter <b>HOME</b></span>
      </a>
      <button type="button" className="dm-search" onClick={() => onOpenPalette("")} aria-label={t("header.search")} aria-keyshortcuts="/">
        <Icon name="search" size={16} />
        <span>{t("header.searchPlaceholder")}</span>
        <kbd>/</kbd>
      </button>
      <div className="dm-header__tools">
        <button type="button" className="dm-icon-button dm-header__search-mobile" onClick={() => onOpenPalette("")} aria-label={t("header.search")}>
          <Icon name="search" />
        </button>
        <button type="button" className="dm-icon-button dm-header__desktop-only" onClick={() => onOpenPalette("")} aria-label={t("header.commands")}
          aria-keyshortcuts={isMac ? "Meta+K" : "Control+K"} title={`${t("header.commands")} (${isMac ? "⌘K" : "Ctrl+K"})`}>
          <Icon name="command" />
        </button>
        <Popover id="dm-notifications" label={t("header.notifications")} icon="bell" badge={notices.length}>
          {notices.length === 0 ? (
            <p className="dm-muted">{t("notifications.empty")}</p>
          ) : (
            <ul className="dm-notices">
              {notices.map((notice) => (
                <li key={notice.id} className={`dm-notice dm-notice--${notice.tone}`}>
                  <Icon name={notice.tone === "info" ? "info" : "alert"} size={16} />
                  <span>{t(notice.key, notice.vars)}</span>
                </li>
              ))}
            </ul>
          )}
        </Popover>
        <a className="dm-security-chip" href={routeHref("security")} aria-label={`${t("overview.security")}: ${connection === "disconnected" ? t("security.chip.offline") : t("security.chip.unknown")}`}>
          <Icon name="shield" size={16} />
          <StatusBadge tone={connection === "disconnected" ? "danger" : "warning"} label={connection === "disconnected" ? t("security.chip.offline") : t("security.chip.unknown")} />
        </a>
        <a className="dm-icon-button dm-header__desktop-only" href={routeHref("settings")} aria-label={t("header.settings")}>
          <Icon name="settings" />
        </a>
        <Popover id="dm-user" label={t("header.user")} icon="user">
          <p><strong>{t("header.userLocal")}</strong></p>
          <p className="dm-muted">{t("header.userDetail")}</p>
        </Popover>
      </div>
    </header>
  );
}
