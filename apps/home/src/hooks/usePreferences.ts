import { useCallback, useEffect, useRef, useState } from "react";
import { HOME_API_PREFIX } from "@devmoter/contracts";
import { defaultLocale, parsePreferences, PREFERENCES_KEY, serializePreferences, type Preferences } from "./preferences.ts";

const PREFERENCES_API = `${HOME_API_PREFIX}/settings/preferences`;

function load(): Preferences {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(PREFERENCES_KEY);
  } catch {
    // Storage may be blocked; use defaults.
  }
  return parsePreferences(raw, defaultLocale(navigator.languages ?? [navigator.language]));
}

async function savePreferencesToServer(preferences: Preferences): Promise<void> {
  try {
    await fetch(PREFERENCES_API, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: serializePreferences(preferences)
    });
  } catch {
    // Offline or unauthenticated; local cache remains active.
  }
}

export function usePreferences() {
  const [preferences, setPreferences] = useState<Preferences>(load);
  const loadedFromServer = useRef(false);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch(PREFERENCES_API);
        if (!res.ok || !active) return;
        const data = (await res.json()) as { preferences?: unknown; persisted?: boolean };
        if (!active || !data.persisted || !data.preferences) return;
        const parsed = parsePreferences(
          JSON.stringify(data.preferences),
          defaultLocale(navigator.languages ?? [navigator.language])
        );
        loadedFromServer.current = true;
        setPreferences(parsed);
      } catch {
        // Keep local preferences when server is unreachable.
      }
    })();
    return () => {
      active = false;
    };
  }, []);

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

  const update = useCallback((patch: Partial<Preferences>) => {
    setPreferences((current) => {
      const next = { ...current, ...patch };
      void savePreferencesToServer(next);
      return next;
    });
  }, []);

  return { preferences, update };
}
