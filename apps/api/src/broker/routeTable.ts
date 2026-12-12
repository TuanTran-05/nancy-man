// Broker route table (ops-merge OM-12d). Each entry is the pair (method, suffix, maxBodyBytes) the Platform BFF
// ALLOWLIST holds for the same route; packages/contracts/src/opsConsoleRoutes.json is the shared fixture and
// routeTable.test.ts keeps this table identical to it. P2–P4 append entries here and to the fixture together.
export const BROKER_DEFAULT_MAX_BODY_BYTES = 65_536;

export type BrokerRouteEntry = {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  pattern: RegExp;
  suffix: string;
  mutation: boolean;
  maxBodyBytes: number;
  stream?: boolean;
  fresh?: boolean;
  grantHeader?: boolean;
};

const ID = '([A-Za-z0-9_-]{1,128})';
const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})';

function entry(
  method: BrokerRouteEntry['method'],
  pattern: string,
  suffix: string
): BrokerRouteEntry {
  return Object.freeze({
    method,
    pattern: new RegExp(pattern),
    suffix,
    mutation: method !== 'GET',
    maxBodyBytes: BROKER_DEFAULT_MAX_BODY_BYTES
  });
}

export const BROKER_ROUTES: ReadonlyArray<BrokerRouteEntry> = Object.freeze([
  entry('GET', '^flags$', 'flags'),
  entry('GET', '^overview$', 'overview'),
  { ...entry('GET', '^audit$', 'audit'), mutation: false, stream: false },
  entry('GET', '^infrastructure/history$', 'infrastructure/history'),
  entry('GET', '^realtime-browser$', 'realtime-browser'),
  entry('GET', '^issues$', 'issues'),
  entry('GET', `^issues/${ID}$`, 'issues/:issueId'),
  entry('PATCH', `^issues/${ID}/status$`, 'issues/:issueId/status'),
  entry('POST', `^issues/${ID}/comments$`, 'issues/:issueId/comments'),
  entry('POST', `^issues/${ID}/assign$`, 'issues/:issueId/assign'),
  { ...entry('POST', '^issues/export$', 'issues/export'), mutation: false, stream: true },
  entry('POST', `^incidents/${ID}/ack$`, 'incidents/:incidentId/ack'),
  { ...entry('POST', '^logs/query$', 'logs/query'), mutation: false, stream: false },
  entry('GET', '^logs/coverage$', 'logs/coverage'),
  { ...entry('GET', '^logs/tail$', 'logs/tail'), mutation: false, stream: true },
  { ...entry('POST', '^logs/export$', 'logs/export'), mutation: false, stream: true },
  { ...entry('GET', '^database/targets$', 'database/targets'), mutation: false, stream: false },
  { ...entry('GET', '^database/(edutrack_production|ops)/schema$', 'database/:targetId/schema'), mutation: false, stream: false },
  { ...entry('POST', '^database/(edutrack_production|ops)/rows/query$', 'database/:targetId/rows/query'), mutation: false, stream: false, fresh: true },
  { ...entry('POST', '^database/(edutrack_production|ops)/relations/query$', 'database/:targetId/relations/query'), mutation: false, stream: false, fresh: true },
  { ...entry('POST', '^database/pii-reveal$', 'database/pii-reveal'), mutation: true, stream: false, fresh: true, grantHeader: true },
  { ...entry('DELETE', '^database/pii-reveal$', 'database/pii-reveal'), mutation: true, stream: false, fresh: true },
  { ...entry('POST', '^sql/read-preview$', 'sql/read-preview'), mutation: true, stream: false, fresh: true, grantHeader: true },
  entry('GET', '^variables/catalog$', 'variables/catalog'),
  { ...entry('GET', '^variables$', 'variables'), mutation: true, grantHeader: true },
  entry('POST', '^config-changes$', 'config-changes'),
  { ...entry('PUT', `^config-changes/${UUID}/items$`, 'config-changes/:changeId/items'), maxBodyBytes: 131_072 },
  entry('POST', `^config-changes/${UUID}/validate$`, 'config-changes/:changeId/validate'),
  entry('POST', `^config-changes/${UUID}/save$`, 'config-changes/:changeId/save'),
  { ...entry('POST', `^config-changes/${UUID}/apply$`, 'config-changes/:changeId/apply'), grantHeader: true },
  entry('GET', `^config-changes/${UUID}$`, 'config-changes/:changeId'),
  { ...entry('GET', `^config-changes/${UUID}/events$`, 'config-changes/:changeId/events'), mutation: false, stream: true },
  entry('DELETE', `^config-changes/${UUID}$`, 'config-changes/:changeId'),
  entry('GET', '^zalo/link$', 'zalo/link'),
  entry('POST', '^zalo/link-code$', 'zalo/link-code'),
  entry('DELETE', '^zalo/link$', 'zalo/link')
]);

export type BrokerRouteMatch =
  | { kind: 'match'; entry: BrokerRouteEntry; params: string[] }
  | { kind: 'method-not-allowed'; allow: string[] }
  | { kind: 'not-found' };

/** `path` is the raw path after `/broker/v1/` with no query string. */
export function matchBrokerRoute(
  method: string,
  path: string,
  routes: ReadonlyArray<BrokerRouteEntry> = BROKER_ROUTES
): BrokerRouteMatch {
  const upper = method.toUpperCase();
  const onPath = routes.flatMap((candidate) => {
    const found = candidate.pattern.exec(path);
    return found ? [{ candidate, params: found.slice(1) }] : [];
  });
  if (onPath.length === 0) return { kind: 'not-found' };
  const hit = onPath.find((item) => item.candidate.method === upper);
  if (hit) return { kind: 'match', entry: hit.candidate, params: hit.params };
  return {
    kind: 'method-not-allowed',
    allow: [...new Set(onPath.map((item) => item.candidate.method))]
  };
}
