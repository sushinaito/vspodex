/**
 * Workers entry: the OpenNext handler plus the one rule Vercel's domain
 * settings used to own — the apex answers with a permanent redirect to the
 * canonical `www` origin (see docs/runbook-vspodex-domain.md).
 */
import openNext from '../.open-next/worker.js';
import { cachedPublicResponse } from './response-cache.mjs';
import { collectProductUsage } from './product-usage';
import { handleNewsMcp } from './news-mcp';
import { channelIndexTrial } from './d1-roster-trial.mjs';
import { handleRemoteD1Request } from '@tsukimi/db/d1/remote-handler';
import { withWebBackend } from './native-backend';
import { cleanIpHeaders, withSearchBudget } from './search-budget';

export { DOQueueHandler } from '../.open-next/worker.js';

const APEX_HOST = 'vspodex.app';
const CANONICAL_HOST = 'www.vspodex.app';

const worker = {
  async fetch(incoming, env, ctx) {
    // Every request: the application sees Cloudflare's client address only.
    const request = cleanIpHeaders(incoming);
    const url = new URL(request.url);
    if (url.hostname === APEX_HOST) {
      url.hostname = CANONICAL_HOST;
      return Response.redirect(url.toString(), 308);
    }
    if (url.pathname === '/api/internal/d1') return handleRemoteD1Request(request, env);
    if (url.pathname === '/api/product-usage') return collectProductUsage(request, env);
    // The hourly Grok Bot news routine's MCP connector; see docs/automations/vspo-news/.
    if (url.pathname === '/api/news/mcp') return handleNewsMcp(request, env);
    // Every rendered request runs under the backend this deployment selects
    // (PostgreSQL unless APP_DATABASE_BACKEND says otherwise); see native-backend.ts.
    // On D1, a search that misses the cache first reserves rows in the search
    // ledger; see search-budget.ts. A D1 render that refuses a statement after
    // its response started withholds that response from the cache.
    const next = () => cachedPublicResponse(request, env, ctx, (req, bindings, context, withhold) =>
      withSearchBudget(req, bindings, context, (admission) =>
        withWebBackend(bindings, () => openNext.fetch(req, bindings, context), admission, withhold)));
    return (await channelIndexTrial(request, env, ctx, next)) ?? next();
  },
};

export default worker;
