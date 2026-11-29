import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from "react";
import type { Locale, LocalizedText } from "@devmoter/contracts";
import { translate, type MessageKey } from "./messages.ts";

interface I18n {
  locale: Locale;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
  text: (value: LocalizedText) => string;
  formatBytes: (bytes: number) => string;
  formatTime: (iso: string) => string;
}

const I18nContext = createContext<I18n | null>(null);

export function I18nProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  const t = useCallback((key: MessageKey, vars?: Record<string, string | number>) => translate(locale, key, vars), [locale]);
  const value = useMemo<I18n>(() => {
    const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
    const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    return {
      locale,
      t,
      text: (v) => v[locale],
      formatBytes: (bytes) => {
        const units = ["B", "KB", "MB", "GB", "TB"];
        let value = bytes;
        let unit = 0;
        while (value >= 1024 && unit < units.length - 1) {
          value /= 1024;
          unit += 1;
        }
        return `${number.format(value)} ${units[unit]}`;
      },
      formatTime: (iso) => time.format(new Date(iso))
    };
  }, [locale, t]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18n {
  const value = useContext(I18nContext);
  if (!value) throw new Error("useI18n outside I18nProvider");
  return value;
}
