// A tiny history-based router for two routes: the list ("/") and Add ("/add"). Any other path
// shows the list. Moving to Add pushes a history entry, so the Android back gesture returns.
import { type AnchorHTMLAttributes, type MouseEvent, useSyncExternalStore } from "react";

export type Route = "/" | "/add";

export function routeFor(pathname: string): Route {
  return pathname === "/add" || pathname === "/add/" ? "/add" : "/";
}

const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of [...listeners]) listener();
};

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener("popstate", notify);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("popstate", notify);
  };
}

/** The current route. Re-renders on navigate() and on the back and forward gestures. */
export function useRoute(): Route {
  return routeFor(useSyncExternalStore(subscribe, () => window.location.pathname));
}

/** Go to a route. A push by default; `replace` swaps the current entry instead. */
export function navigate(to: Route, options: { replace?: boolean } = {}): void {
  if (routeFor(window.location.pathname) === to && window.location.pathname === to) return;
  if (options.replace) history.replaceState({ app: true }, "", to);
  else history.pushState({ app: true }, "", to);
  notify();
}

/**
 * Back to the list. Uses the browser's back when this app pushed the current entry, so the history
 * does not grow; a screen opened directly (a reload on /add) replaces itself with the list.
 */
export function goBack(): void {
  if (history.state?.app === true) history.back();
  else navigate("/", { replace: true });
}

/** A real link: opens in a new tab on a modified click, otherwise navigates in place. */
export function Link({
  to,
  onClick,
  ...rest
}: { to: Route } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href">) {
  const handle = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    navigate(to);
  };
  return <a href={to} onClick={handle} {...rest} />;
}
