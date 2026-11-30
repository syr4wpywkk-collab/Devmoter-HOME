import { useCallback, useEffect, useState } from "react";
import type { HomeAuthStatus } from "@devmoter/contracts";
import { fetchAuthStatus } from "../services/auth-api.ts";

export type AuthState = { phase: "loading" } | { phase: "error" } | { phase: "ready"; status: HomeAuthStatus };

/** HOME's login state. "error" means HOME itself did not answer; a locked-out UI is never shown as signed in. */
export function useAuth(): AuthState & { reload: () => void } {
  const [state, setState] = useState<AuthState>({ phase: "loading" });
  const reload = useCallback(() => {
    fetchAuthStatus()
      .then((status) => setState({ phase: "ready", status }))
      .catch(() => setState({ phase: "error" }));
  }, []);
  useEffect(reload, [reload]);
  return { ...state, reload };
}

export function needsLogin(state: AuthState): boolean {
  return state.phase === "ready" && state.status.mode === "required" && state.status.session === null;
}
