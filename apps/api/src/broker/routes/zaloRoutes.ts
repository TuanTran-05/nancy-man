import type { BrokerDependencies } from '../brokerDependencies.js';
import { READ_FLAGS, requireFlags, runWrite, WRITE_FLAGS, type BrokerHandlerMap } from './context.js';

export function createZaloRoutes(
  deps: Pick<BrokerDependencies, 'flags' | 'zalo' | 'admission' | 'identities'>
): BrokerHandlerMap {
  return {
    'GET zalo/link': async (context, _request, response) => {
      if (!(await requireFlags(deps, context, response, READ_FLAGS))) return;
      response.status(200).json(await deps.zalo.getZaloLink(context.principal.ref));
    },
    'POST zalo/link-code': async (context, _request, response) => {
      if (!(await requireFlags(deps, context, response, WRITE_FLAGS))) return;
      const result = await runWrite(deps, context, response, () =>
        deps.zalo.createZaloLinkCode(context.principal.ref)
      );
      if (result) response.status(200).json(result.value);
    },
    'DELETE zalo/link': async (context, _request, response) => {
      if (!(await requireFlags(deps, context, response, WRITE_FLAGS))) return;
      const result = await runWrite(deps, context, response, () =>
        deps.zalo.disableZaloLink(context.principal.ref)
      );
      if (result) response.status(200).json({ ok: true });
    }
  };
}
