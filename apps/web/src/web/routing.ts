import { useEffect, useState } from 'react';

export type OpsRoute =
  | '/'
  | '/realtime'
  | '/variables'
  | '/users'
  | '/issues'
  | '/bootstrap/mfa'
  | '/database';

function normalizePath(pathname: string): OpsRoute {
  if (
    pathname === '/realtime' ||
    pathname === '/variables' ||
    pathname === '/users' ||
    pathname === '/issues' ||
    pathname === '/bootstrap/mfa' ||
    pathname === '/database'
  ) {
    return pathname;
  }
  return '/';
}

export function readRoute(): OpsRoute {
  return normalizePath(window.location.pathname);
}

export function navigate(route: OpsRoute): void {
  if (window.location.pathname === route) return;
  window.history.pushState({}, '', route);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function useOpsRoute(): OpsRoute {
  const [route, setRoute] = useState<OpsRoute>(() => readRoute());
  useEffect(() => {
    const onPopState = () => setRoute(readRoute());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  return route;
}
