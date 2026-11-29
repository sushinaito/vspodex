import { waitUntil as vercelWaitUntil } from '@vercel/functions';

/**
 * The per-request Cloudflare Workers context, when the web app runs on
 * Workers through OpenNext (`@opennextjs/cloudflare`).
 *
 * OpenNext keeps `{ env, ctx, cf }` in an AsyncLocalStorage and exposes the
 * current store through this global getter (see its `cloudflare/init.js`
 * template, which `getCloudflareContext()` also reads). Reading the symbol
 * directly keeps `@tsukimi/db` free of an adapter dependency; outside Workers
 * (Vercel, the Render worker, CLIs, tests) it is simply undefined.
 */
export interface CloudflareRequestContext {
  env: Record<string, unknown>;
  ctx: { waitUntil(promise: Promise<unknown>): void };
}

const CLOUDFLARE_CONTEXT = Symbol.for('__cloudflare-context__');

export function cloudflareRequestContext(): CloudflareRequestContext | undefined {
  return (globalThis as unknown as Record<symbol, CloudflareRequestContext | undefined>)[
    CLOUDFLARE_CONTEXT
  ];
}

/**
 * Keep `promise` running after the response, on whichever platform serves it.
 *
 * `@vercel/functions` silently drops the promise when no Vercel request
 * context exists, which on Workers would let the isolate cancel cache fills
 * and query cancellation mid-flight. Workers get `ctx.waitUntil` instead.
 */
export function waitUntil(promise: Promise<unknown>): void {
  const cloudflare = cloudflareRequestContext();
  if (cloudflare) {
    cloudflare.ctx.waitUntil(promise);
    return;
  }
  vercelWaitUntil(promise);
}
