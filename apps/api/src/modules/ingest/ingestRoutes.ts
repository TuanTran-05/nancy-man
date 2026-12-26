import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { OpsAdmissionError } from '../../../../../packages/db/src/opsSchemaAdmission.js';
import { RETIRED_BROWSER_ORIGINS } from './browserIngest.js';
import {
  recordIngestProvenanceBestEffort,
  recordIngestRequestBestEffort,
  resolveIngestIngress,
  type IngestIngressResolver,
  type IngestProvenanceDependencies,
  type IngestProvenanceOutcome,
  type IngestProvenanceRoute
} from './ingestProvenance.js';

type ItemProvenance = {
  producer: string;
  outcome: Extract<IngestProvenanceOutcome, 'rejected_4xx' | 'failed_5xx'>;
};

type BrowserResult =
  | { status: number; accepted: true; duplicate: boolean; eventId: string }
  | { status: number; accepted: false; code: string; provenance?: ItemProvenance };
type ServerResult =
  | { status: number; accepted: true; duplicate: boolean; eventId: string }
  | { status: number; accepted: false; code: string; provenance?: ItemProvenance };
type ServerBatchResult =
  | {
      status: number;
      accepted: number;
      rejected: number;
      results: Array<
        | { accepted: true; eventId: string; duplicate: boolean }
        | { accepted: false; code: string; provenance?: ItemProvenance }
      >;
    }
  | {
      status: number;
      accepted: false;
      code: string;
      provenance?: ItemProvenance | ItemProvenance[];
    };

type RequestBody = {
  keyId?: string;
  signature?: string;
  timestamp?: string;
  nonce?: string;
  clientIp: string;
  rawBody: string;
  ingress?: ReturnType<typeof resolveIngestIngress>;
};

function rawBody(request: Request): string {
  return Buffer.isBuffer(request.body) ? request.body.toString('utf8') : '';
}

function clientIp(request: Request): string {
  return request.ip || request.socket.remoteAddress || 'unknown';
}

function setBrowserCors(response: Response, origin: string): void {
  response.setHeader('Access-Control-Allow-Origin', origin);
  response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  response.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, X-Ops-Project-Key, X-Ops-Telemetry-Context'
  );
  response.setHeader('Access-Control-Max-Age', '600');
  response.setHeader('Vary', 'Origin');
}

function send(response: Response, result: BrowserResult | ServerResult | ServerBatchResult): void {
  const { status, ...payload } = result;
  if ('provenance' in payload) delete payload.provenance;
  if (status === 503) response.setHeader('Retry-After', '1');
  if ('results' in payload && Array.isArray(payload.results)) {
    payload.results = payload.results.map((item) => {
      const publicItem = { ...item };
      if ('provenance' in publicItem) delete publicItem.provenance;
      return publicItem;
    });
  }
  response.status(status).json(payload);
}

function ingestRoute(method: string, path: string): IngestProvenanceRoute | null {
  if (method !== 'POST') return null;
  if (path === '/browser') return 'ingest_browser';
  if (path === '/server') return 'ingest_server';
  if (path === '/server/batch') return 'ingest_server_batch';
  return null;
}

// One line per failed request. Never the message, stack, headers or body: they can carry event content.
function logIngestFailure(route: IngestProvenanceRoute | null, error: unknown): void {
  if (error instanceof OpsAdmissionError && error.code === 'OPS_ADMISSION_CLOSED') return;
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  const token = (value: unknown): string =>
    typeof value === 'string' && /^\w{1,64}$/.test(value) ? value : 'UNKNOWN';
  console.error(
    JSON.stringify({
      event: 'INGEST_REQUEST_FAILED',
      route: route ?? 'ingest_other',
      status: 500,
      error: token(name),
      code: token(code)
    })
  );
}

async function recordRejectedResults(
  dependencies: IngestProvenanceDependencies | undefined,
  route: IngestProvenanceRoute,
  ingress: ReturnType<typeof resolveIngestIngress>,
  result: BrowserResult | ServerResult | ServerBatchResult,
  at: Date
): Promise<void> {
  if (!dependencies) return;
  const candidates: Array<{ producer: string; outcome: ItemProvenance['outcome'] }> = [];
  if ('results' in result && Array.isArray(result.results)) {
    for (const item of result.results) {
      if (item.accepted) continue;
      candidates.push(
        item.provenance ?? { producer: 'unauthenticated', outcome: 'rejected_4xx' }
      );
    }
  } else if ('accepted' in result && result.accepted === false) {
    const attached = result.provenance;
    if (Array.isArray(attached)) candidates.push(...attached);
    else if (attached) candidates.push(attached);
    else {
      candidates.push({
        producer: 'unauthenticated',
        outcome: result.status >= 500 ? 'failed_5xx' : 'rejected_4xx'
      });
    }
  }

  const counts = new Map<string, { producer: string; outcome: ItemProvenance['outcome']; n: number }>();
  for (const candidate of candidates) {
    const key = `${candidate.producer}\n${candidate.outcome}`;
    const current = counts.get(key);
    if (current) current.n += 1;
    else counts.set(key, { ...candidate, n: 1 });
  }
  await Promise.all(
    [...counts.values()].map(({ producer, outcome, n }) =>
      recordIngestProvenanceBestEffort(dependencies.database, {
        route,
        ingress,
        producer,
        outcome,
        at,
        n
      }, dependencies.onWriteFailure
      )
    )
  );
}

export function createIngestRouter(input: {
  browser: {
    ingest: (request: {
      origin?: string;
      projectKey?: string;
      clientIp: string;
      rawBody: string;
      telemetryContextToken?: string;
      ingress?: ReturnType<typeof resolveIngestIngress>;
    }) => Promise<BrowserResult>;
  };
  server: {
    ingest: (request: RequestBody) => Promise<ServerResult>;
    ingestBatch: (request: RequestBody) => Promise<ServerBatchResult>;
  };
  browserCorsOrigins: readonly string[];
  ingress?: IngestIngressResolver;
  provenance?: IngestProvenanceDependencies;
}): Router {
  const router = express.Router();
  const browserBody = express.raw({ type: 'application/json', limit: '64kb' });
  const serverBody = express.raw({ type: 'application/json', limit: '5mb' });
  const browserOrigins = new Set(
    input.browserCorsOrigins.filter((origin) => !RETIRED_BROWSER_ORIGINS.has(origin))
  );
  const now = input.provenance?.now ?? (() => new Date());
  const resolveIngress = input.ingress ?? resolveIngestIngress;
  const ingressFor = (request: Request) =>
    resolveIngress({
      peerAddress: request.socket.remoteAddress,
      forwardedIngress: request.get('X-Ops-Ingress')
    });

  router.use((request, response, next) => {
    const route = ingestRoute(request.method, request.path);
    const provenance = input.provenance;
    if (route && provenance) {
      const ingress = ingressFor(request);
      response.once('finish', () => {
        void recordIngestRequestBestEffort(provenance.database, {
          route,
          ingress,
          httpStatus: response.statusCode,
          at: now()
        }, provenance.onWriteFailure);
      });
    }
    next();
  });

  router.options('/browser', (request, response) => {
    const origin = request.get('origin');
    if (!origin || !browserOrigins.has(origin)) {
      response.status(403).json({ accepted: false, code: 'ORIGIN_NOT_ALLOWED' });
      return;
    }
    setBrowserCors(response, origin);
    response.status(204).end();
  });

  router.post('/browser', browserBody, async (request, response, next) => {
    try {
      const origin = request.get('origin');
      const projectKey = request.get('X-Ops-Project-Key');
      const telemetryContextToken = request.get('X-Ops-Telemetry-Context');
      const result = await input.browser.ingest({
        ...(origin ? { origin } : {}),
        ...(projectKey ? { projectKey } : {}),
        clientIp: clientIp(request),
        rawBody: rawBody(request),
        ...(telemetryContextToken ? { telemetryContextToken } : {}),
        ingress: ingressFor(request)
      });
      if (origin && browserOrigins.has(origin)) {
        setBrowserCors(response, origin);
      }
      await recordRejectedResults(
        input.provenance,
        'ingest_browser',
        ingressFor(request),
        result,
        now()
      );
      send(response, result);
    } catch (error) {
      next(error);
    }
  });

  const serverRequest = (request: Request): RequestBody => {
    const keyId = request.get('X-Ops-Key-Id');
    const signature = request.get('X-Ops-Signature');
    const timestamp = request.get('X-Ops-Timestamp');
    const nonce = request.get('X-Ops-Nonce');
    return {
      ...(keyId ? { keyId } : {}),
      ...(signature ? { signature } : {}),
      ...(timestamp ? { timestamp } : {}),
      ...(nonce ? { nonce } : {}),
      clientIp: clientIp(request),
      rawBody: rawBody(request),
      ingress: ingressFor(request)
    };
  };

  router.post('/server', serverBody, async (request, response, next) => {
    try {
      const result = await input.server.ingest(serverRequest(request));
      await recordRejectedResults(
        input.provenance,
        'ingest_server',
        ingressFor(request),
        result,
        now()
      );
      send(response, result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/server/batch', serverBody, async (request, response, next) => {
    try {
      const result = await input.server.ingestBatch(serverRequest(request));
      await recordRejectedResults(
        input.provenance,
        'ingest_server_batch',
        ingressFor(request),
        result,
        now()
      );
      send(response, result);
    } catch (error) {
      next(error);
    }
  });

  router.use(
    async (error: { type?: string }, request: Request, response: Response, next: NextFunction) => {
      if (error.type === 'entity.too.large') {
        const route = ingestRoute(request.method, request.path);
        if (route && input.provenance) {
          await recordIngestProvenanceBestEffort(input.provenance.database, {
            route,
            ingress: ingressFor(request),
            producer: 'unauthenticated',
            outcome: 'rejected_4xx',
            at: now()
          }, input.provenance.onWriteFailure);
        }
        response.status(413).json({ accepted: false, code: 'PAYLOAD_TOO_LARGE' });
        return;
      }
      logIngestFailure(ingestRoute(request.method, request.path), error);
      next(error);
    }
  );

  return router;
}
