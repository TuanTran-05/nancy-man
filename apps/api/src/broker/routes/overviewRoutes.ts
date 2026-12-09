import { z } from 'zod';

import { realtimeBrowserMetricsQuerySchema } from '../../modules/monitoring/realtimeBrowserMetrics.js';
import type { BrokerDependencies } from '../brokerDependencies.js';
import {
  parseJsonBody,
  READ_FLAGS,
  requireFlags,
  runWrite,
  sendError,
  WRITE_FLAGS,
  type BrokerHandlerMap
} from './context.js';

// Supported by the ops-web monitoring receiver (MonitoringClientV2); 6h/30d are not served there.
const infrastructureRange = z.enum(['1h', '24h', '7d']);
const ackBody = z.object({ note: z.string().trim().min(1).max(500) }).strict();

export function createOverviewRoutes(
  deps: Pick<BrokerDependencies, 'flags' | 'monitoring' | 'realtime' | 'admission' | 'identities'>
): BrokerHandlerMap {
  return {
    'GET overview': async (context, _request, response) => {
      if (!(await requireFlags(deps, context, response, READ_FLAGS))) return;
      response.status(200).json(await deps.monitoring.getOverview(context.principal.ref));
    },
    'GET infrastructure/history': async (context, request, response) => {
      if (!(await requireFlags(deps, context, response, READ_FLAGS))) return;
      const range = infrastructureRange.safeParse(request.query.range);
      if (!range.success) {
        sendError(response, context.requestId, 400, 'INVALID_REQUEST');
        return;
      }
      response
        .status(200)
        .json(await deps.monitoring.getInfrastructureHistory(context.principal.ref, range.data));
    },
    'GET realtime-browser': async (context, request, response) => {
      if (!(await requireFlags(deps, context, response, READ_FLAGS))) return;
      const filters = realtimeBrowserMetricsQuerySchema.safeParse(request.query);
      if (!filters.success) {
        sendError(response, context.requestId, 400, 'INVALID_REQUEST');
        return;
      }
      response.status(200).json(await deps.realtime.read(filters.data));
    },
    'POST incidents/:incidentId/ack': async (context, request, response) => {
      if (!(await requireFlags(deps, context, response, WRITE_FLAGS))) return;
      const body = parseJsonBody(request, response, context.requestId, ackBody);
      if (!body) return;
      const incidentId = context.params[0] ?? '';
      const result = await runWrite(deps, context, response, () =>
        deps.monitoring.acknowledgeIncident(context.principal.ref, { incidentId, note: body.note })
      );
      if (result) response.status(200).json(result.value ?? { ok: true });
    }
  };
}
