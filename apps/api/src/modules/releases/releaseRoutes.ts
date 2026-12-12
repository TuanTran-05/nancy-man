import { captureOpsException } from '../../telemetry/runtimeTelemetry.js';

import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import {
  recordIngestProvenanceBestEffort,
  recordIngestRequestBestEffort,
  releaseIngestProducer,
  resolveIngestIngress,
  type IngestIngressResolver,
  type IngestProvenanceDependencies
} from '../ingest/ingestProvenance.js';

type ReleaseResult =
  | { status: 201; accepted: true; releaseId: string }
  | { status: 400 | 401 | 403 | 413; accepted: false; code: string };

function rawBody(request: Request): string {
  return Buffer.isBuffer(request.body) ? request.body.toString('utf8') : '';
}

function send(response: Response, result: ReleaseResult): void {
  const { status, ...payload } = result;
  response.status(status).json(payload);
}

export function createReleaseRouter(input: {
  register: (request: {
    keyId?: string;
    signature?: string;
    timestamp?: string;
    nonce?: string;
    rawBody: string;
  }) => Promise<ReleaseResult>;
  ingress?: IngestIngressResolver;
  provenance?: IngestProvenanceDependencies;
}): Router {
  const router = express.Router();
  const body = express.raw({ type: 'application/json', limit: '25mb' });
  const now = input.provenance?.now ?? (() => new Date());
  const resolveIngress = input.ingress ?? resolveIngestIngress;
  const ingressFor = (request: Request) =>
    resolveIngress({
      peerAddress: request.socket.remoteAddress,
      forwardedIngress: request.get('X-Ops-Ingress')
    });

  router.use((request, response, next) => {
    if (request.method === 'POST' && request.path === '/') {
      const ingress = ingressFor(request);
      response.once('finish', () => {
        if (!input.provenance) return;
        void recordIngestRequestBestEffort(input.provenance.database, {
          route: 'releases',
          ingress,
          httpStatus: response.statusCode,
          at: now()
        }, input.provenance.onWriteFailure);
      });
    }
    next();
  });

  router.post('/', body, async (request, response, next) => {
    try {
      const keyId = request.get('X-Ops-Key-Id');
      const signature = request.get('X-Ops-Signature');
      const timestamp = request.get('X-Ops-Timestamp');
      const nonce = request.get('X-Ops-Nonce');
      const requestBody = rawBody(request);
      const result = await input.register({
          ...(keyId ? { keyId } : {}),
          ...(signature ? { signature } : {}),
          ...(timestamp ? { timestamp } : {}),
          ...(nonce ? { nonce } : {}),
          rawBody: requestBody
        });
      if (input.provenance) {
        let serviceName: string | undefined;
        try {
          const parsed: unknown = JSON.parse(requestBody);
          if (
            typeof parsed === 'object' &&
            parsed !== null &&
            !Array.isArray(parsed) &&
            typeof (parsed as Record<string, unknown>).serviceName === 'string'
          ) {
            serviceName = (parsed as Record<string, string>).serviceName;
          }
        } catch {
          // An unparseable body has no authenticated producer label.
        }
        const producer = result.status === 401 || !serviceName
          ? 'unauthenticated'
          : releaseIngestProducer(serviceName);
        const outcome = result.accepted
          ? 'accepted'
          : result.status >= 500
            ? 'failed_5xx'
            : 'rejected_4xx';
        await recordIngestProvenanceBestEffort(input.provenance.database, {
          route: 'releases',
          ingress: ingressFor(request),
          producer,
          outcome,
          at: now()
        }, input.provenance.onWriteFailure);
      }
      send(response, result);
    } catch (error) {
      captureOpsException(error, {
        code: 'UNHANDLED_OPS_EXCEPTION',
        source: 'api',
        status: 500,
        deferUntilHandled: true,
        requestId: () =>
          typeof response.locals?.requestId === 'string' ? response.locals.requestId : undefined,
        route: () => (request.originalUrl || request.url || '').split('?', 1)[0] || undefined,
        method: () => request.method
      });
      next(error);
    }
  });

  router.use(
    async (error: { type?: string }, request: Request, response: Response, next: NextFunction) => {
      if (error.type === 'entity.too.large') {
        if (input.provenance && request.method === 'POST' && request.path === '/') {
          await recordIngestProvenanceBestEffort(input.provenance.database, {
            route: 'releases',
            ingress: ingressFor(request),
            producer: 'unauthenticated',
            outcome: 'rejected_4xx',
            at: now()
          }, input.provenance.onWriteFailure);
        }
        response.status(413).json({ accepted: false, code: 'PAYLOAD_TOO_LARGE' });
        return;
      }
      next(error);
    }
  );

  return router;
}
