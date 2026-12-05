import type { HomeAuthStatus, ModuleStatusReport, NavSection, SecurityPosture } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { useCallback, useRef, useState } from "react";
import { Icon, StatusBadge } from "@devmoter/ui";
import { useI18n } from "../i18n/I18nProvider.tsx";
import { useDismiss } from "../hooks/useDismiss.ts";
import { routeHref } from "../hooks/route.ts";
import type { Notice } from "../features/notifications/notifications.ts";
import type { Connection } from "../hooks/useOverview.ts";
import type { MessageKey } from "../i18n/messages.ts";
import { securitySummary, securityTone } from "../features/security/summary.ts";
import { AppPicker } from "../features/app-picker/AppPicker.tsx";

function Popover({ id, label, title, icon, badge, children }: { id: string; label: string; title?: string; icon: "bell" | "user"; badge?: number; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);
  return (
    <div className="dm-popover" ref={ref}>
      <button type="button" className="dm-icon-button" aria-label={label} title={title} aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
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

const CHIP: Record<ReturnType<typeof securitySummary>, MessageKey> = {
  unavailable: "security.chip.offline",
  "not-connected": "security.chip.unknown",
  unreachable: "security.chip.unreachable",
  partial: "security.chip.unknown",
  attention: "security.chip.attention",
  ok: "security.chip.ok"
};

export function Header({ route, modules, reports, auth, connection, security, notices, onSelectRoute, onOpenPalette, onOpenDrawer }: {
  route: NavSection;
  modules: readonly ModuleDefinition[];
  reports: readonly ModuleStatusReport[] | undefined;
  auth: HomeAuthStatus | null;
  connection: Connection;
  security?: SecurityPosture;
  notices: Notice[];
  onSelectRoute: (route: NavSection) => void;
  onOpenPalette: (query?: string) => void;
  onOpenDrawer: () => void;
}) {
  const { t } = useI18n();
  const summary = connection === "disconnected" ? "unavailable" : securitySummary(security);
  const chipLabel = t(CHIP[summary]);
  const isMac = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
  const showSecurityChip = connection === "connected" && summary !== "unavailable" && summary !== "not-connected";
  const firstNotice = notices[0];
  const noticeTitle = firstNotice ? `${t("header.notifications")} (${notices.length}): ${t(firstNotice.key, firstNotice.vars)}` : t("header.notifications");
  return (
    <header className="dm-header">
      <button type="button" className="dm-icon-button dm-header__menu" onClick={onOpenDrawer} aria-label={t("nav.open")} aria-controls="dm-sidebar">
        <Icon name="menu" />
      </button>
      <AppPicker route={route} modules={modules} reports={reports} connection={connection} onSelect={onSelectRoute} />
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
        <Popover id="dm-notifications" label={t("header.notifications")} title={noticeTitle} icon="bell" badge={notices.length}>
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
        {showSecurityChip ? (
          <a className="dm-security-chip" href={routeHref("security")} aria-label={`${t("overview.security")}: ${chipLabel}`}>
            <Icon name="shield" size={16} />
            <StatusBadge tone={securityTone(summary)} label={chipLabel} />
          </a>
        ) : null}
        <Popover id="dm-user" label={t("header.user")} icon="user">
          {auth?.session ? (
            <>
              <p><strong>{t("header.userSignedIn", { user: auth.session.user })}</strong></p>
              <a className="dm-button" href={routeHref("settings")}>{t("auth.title")}</a>
            </>
          ) : (
            <>
              <p><strong>{t("header.userLocal")}</strong></p>
              <p className="dm-muted">{t("header.userDetail")}</p>
            </>
          )}
        </Popover>
      </div>
    </header>
  );
}
