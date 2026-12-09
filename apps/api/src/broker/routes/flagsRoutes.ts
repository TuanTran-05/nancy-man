import { OPS_FEATURE_FLAG_KEYS } from '../../cli/flags.js';
import type { BrokerDependencies } from '../brokerDependencies.js';
import { sendError, type BrokerHandlerMap } from './context.js';

/**
 * GET /flags is not gated by console_read: the console needs it to tell "feature off" from "feature on",
 * and it only returns booleans to an already authorized admin.
 */
export function createFlagsRoutes(deps: Pick<BrokerDependencies, 'flags'>): BrokerHandlerMap {
  return {
    'GET flags': async (context, _request, response) => {
      let stored: Record<string, boolean>;
      try {
        stored = await deps.flags.read();
      } catch {
        sendError(response, context.requestId, 503, 'FLAGS_UNAVAILABLE');
        return;
      }
      const flags: Record<string, boolean> = {};
      for (const key of OPS_FEATURE_FLAG_KEYS) flags[key] = stored[key] === true;
      response.status(200).json({ flags });
    }
  };
}
