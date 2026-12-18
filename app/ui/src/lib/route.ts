import { useEffect, useState } from "react";

const current = () => location.hash || "#/welcome";

/** The current `location.hash` (e.g. "#/people"), re-rendering on change. */
export function useRoute(): string {
  const [route, setRoute] = useState(current);
  useEffect(() => {
    const on = () => setRoute(current());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}

export function navigate(route: string) {
  location.hash = route;
}
