import type * as Workers from '@cloudflare/workers-types';

// Import only binding types. The ambient Workers runtime would overwrite DOM
// Element/Response/Buffer types used by this combined Next.js browser/server app.
declare global {
  type D1Database = Workers.D1Database;
  type KVNamespace = Workers.KVNamespace;
  type R2Bucket = Workers.R2Bucket;
  type Hyperdrive = Workers.Hyperdrive;
  type WorkerVersionMetadata = Workers.WorkerVersionMetadata;
  type RateLimit = Workers.RateLimit;
  type DurableObjectNamespace<T extends Workers.Rpc.DurableObjectBranded | undefined = undefined> = Workers.DurableObjectNamespace<T>;
  type Service<T extends Workers.ExportedHandler = Workers.ExportedHandler> = Workers.Service<T>;
}
