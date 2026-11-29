/**
 * Classify newly-ingested streams with the LLM and stage collaborator
 * candidates for review. Designed to run as a one-shot CLI AND as a tick
 * called from the poll loop after each batch — the function shape is the
 * same, just different scheduling.
 *
 * Idempotent: a stream that already has a stream_classification row is
 * skipped. Skip-if-classified is the only mode; there is no --reclassify
 * flag. Failures (network, parse, schema) are logged and skipped — the
 * next tick re-picks the row and tries again.
 *
 * Pipeline implementation lives under `lib/classify/`; this file is the CLI
 * entrypoint.
 */
import { log } from '../lib/log';
import { classifyStreamsTick, DEFAULT_MODEL } from '../lib/classify/tick';
import type { NativeClassifierRuntime } from '../lib/classify/runtime-store';

/** CLI entrypoint — keeps draining batches until none remain or signal aborts. */
export async function runClassifyStreams({ signal, storage }: { signal: AbortSignal; storage?: NativeClassifierRuntime }) {
  if (process.env.STREAM_CLASSIFY_ENABLED !== 'true') {
    log.warn('classify: STREAM_CLASSIFY_ENABLED is not "true", exiting');
    return;
  }
  log.info('classify: starting drain', { model: DEFAULT_MODEL });
  while (!signal.aborted) {
    const result = await classifyStreamsTick({ signal, storage });
    if (result.picked === 0) {
      log.info('classify: queue empty, exiting');
      return;
    }
    if (result.classified === 0 && result.skipped === result.picked) {
      log.warn('classify: every row in the batch failed; backing off', { ...result });
      return;
    }
  }
}
