import { useCallback, useEffect, useState } from "react";
import type { NavSection } from "@devmoter/contracts";
import { routeFromHistory, routeFromLink, ROUTE_STATE_KEY } from "./route.ts";

const readRoute = () => routeFromHistory(location.hash, history.state);
const currentAddress = () => location.pathname + location.search;
const stateFor = (section: NavSection) => ({ ...history.state, [ROUTE_STATE_KEY]: section });

export function useRoute(): [NavSection, (section: NavSection) => void] {
  const [route, setRoute] = useState<NavSection>(readRoute);
  const navigate = useCallback((section: NavSection) => {
    if (section !== readRoute() || location.hash) {
      history.pushState(stateFor(section), "", currentAddress());
    }
    setRoute(section);
  }, []);

  useEffect(() => {
    // Preserve legacy bookmarked hash routes, without leaving the hash in the address bar.
    if (location.hash && routeFromLink(location.hash) !== null) {
      history.replaceState(stateFor(readRoute()), "", currentAddress());
    }
    const onChange = () => setRoute(readRoute());
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target.closest("a") : null;
      if (!target || target.hasAttribute("download") || (target.target && target.target !== "_self")) return;
      const section = routeFromLink(target.getAttribute("href") ?? "");
      if (section === null) return;
      event.preventDefault();
      navigate(section);
    };
    window.addEventListener("popstate", onChange);
    window.addEventListener("hashchange", onChange);
    document.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("popstate", onChange);
      window.removeEventListener("hashchange", onChange);
      document.removeEventListener("click", onClick);
    };
  }, [navigate]);
  return [route, navigate];
}
