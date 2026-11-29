import { useEffect, useState } from "react";
import type { NavSection } from "@devmoter/contracts";
import { parseRoute, routeHref } from "./route.ts";

export function useRoute(): [NavSection, (section: NavSection) => void] {
  const [route, setRoute] = useState<NavSection>(() => parseRoute(location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseRoute(location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return [route, (section) => (location.hash = routeHref(section))];
}
