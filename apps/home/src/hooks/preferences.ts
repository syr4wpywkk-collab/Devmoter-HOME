import type { Locale } from "@devmoter/contracts";

export type ThemePreference = "system" | "light" | "dark";

export interface Preferences {
  theme: ThemePreference;
  locale: Locale;
  sidebarCollapsed: boolean;
}

export const PREFERENCES_KEY = "devmoter-home:preferences";

export function defaultLocale(languages: readonly string[]): Locale {
  return languages.some((lang) => lang.toLowerCase().startsWith("ja")) || languages.length === 0 ? "ja" : "en";
}

/** Accepts only the known non-sensitive fields; anything else in storage is ignored. */
export function parsePreferences(raw: string | null, fallbackLocale: Locale): Preferences {
  const result: Preferences = { theme: "system", locale: fallbackLocale, sidebarCollapsed: false };
  if (!raw) return result;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (value.theme === "light" || value.theme === "dark" || value.theme === "system") result.theme = value.theme;
    if (value.locale === "ja" || value.locale === "en") result.locale = value.locale;
    if (typeof value.sidebarCollapsed === "boolean") result.sidebarCollapsed = value.sidebarCollapsed;
  } catch {
    // Corrupt storage falls back to defaults.
  }
  return result;
}

export function serializePreferences(preferences: Preferences): string {
  const { theme, locale, sidebarCollapsed } = preferences;
  return JSON.stringify({ theme, locale, sidebarCollapsed });
}
