/**
 * Keep the OpenTelemetry API outside the server bundle so Node resolves the
 * workspace-pinned runtime package. This is a candidate containment for the
 * observed ContextAPI.with recursion; duplicate bundling was not reproduced.
 * Preserve all three @opentelemetry/api pins required by Drizzle peer types.
 */
export const SENTRY_OTEL_SERVER_EXTERNALS = ['@opentelemetry/api'];
