import { useCallback, useEffect, useState } from "react";
import { defaultLocale, parsePreferences, PREFERENCES_KEY, serializePreferences, type Preferences } from "./preferences.ts";

function load(): Preferences {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(PREFERENCES_KEY);
  } catch {
    // Storage may be blocked; use defaults.
  }
  return parsePreferences(raw, defaultLocale(navigator.languages ?? [navigator.language]));
}

export function usePreferences() {
  const [preferences, setPreferences] = useState<Preferences>(load);

  useEffect(() => {
    try {
      localStorage.setItem(PREFERENCES_KEY, serializePreferences(preferences));
    } catch {
      // Not persisted; the session keeps working.
    }
    const root = document.documentElement;
    if (preferences.theme === "system") delete root.dataset.theme;
    else root.dataset.theme = preferences.theme;
  }, [preferences]);

  const update = useCallback((patch: Partial<Preferences>) => setPreferences((current) => ({ ...current, ...patch })), []);
  return { preferences, update };
}
