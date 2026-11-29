import { cloneElement, isValidElement, use, type ReactNode, type ReactElement } from 'react';
import { PassThrough } from 'node:stream';
import { renderToPipeableStream } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HomeFeed } from './_home-feed';
import { maxDuration } from './page';
import { maxDuration as filteredMaxDuration } from './feed/page';

const reads = vi.hoisted(() => ({ snapshot: vi.fn(), freshness: vi.fn(), briefs: vi.fn() }));
vi.mock('@/lib/streams/queries', () => ({ listHomeFeedSnapshot: reads.snapshot, HOME_FEED_LIMITS: { live: 30, upcoming: 30, recent: 30 }, getPollFreshness: reads.freshness }));
vi.mock('@/lib/collaborators/queries', () => ({ getStreamCollaboratorBriefs: reads.briefs }));
vi.mock('./_ongoing-event-rail', () => ({ OngoingEventRail: () => null }));
vi.mock('@/components/console/page-shell', () => ({ ConsolePageShell: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock('@/components/console/types', () => ({ serializeStream: (row: unknown) => row }));
vi.mock('@/components/console/hero', () => ({ ConsoleHero: () => <div>live-card</div> }));
vi.mock('@/components/console/grid', () => ({ ConsoleGrid: () => <div>feed-cards</div> }));
vi.mock('@/components/feed-categories', () => ({ FeedCategories: ({ panels }: { panels: Record<string, ReactNode> }) => <div>{panels.live}{panels.upcoming}{panels.recent}</div> }));
vi.mock('@/components/home-feed-snapshot', () => ({ HomeFeedSnapshot: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/components/stale-banner', () => ({ StaleBanner: () => <div>stale</div> }));
vi.mock('@/lib/i18n-server', () => ({ tFor: () => (key: string) => key }));
vi.mock('next/link', () => ({ default: 'a' }));

// React DOM consumes the streamed RSC slots via use(). Materialize only the
// async server-component boundary here; no Next server, database or network.
function AwaitSlot({ promise }: { promise: Promise<ReactNode> }) { return use(promise); }
function slots(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map((child, index) => {
    const resolved = slots(child);
    return isValidElement(resolved) ? cloneElement(resolved, { key: resolved.key ?? index }) : resolved;
  });
  if (!isValidElement<{ children?: ReactNode }>(node)) return node;
  if (typeof node.type === 'function' && node.type.constructor.name === 'AsyncFunction') {
    const run = node.type as (props: unknown) => Promise<ReactNode>;
    return <AwaitSlot promise={run(node.props).then(slots)} />;
  }
  return cloneElement(node as ReactElement<{ children?: ReactNode }>, {}, slots(node.props.children));
}
async function streamHome(branch: 'JP' | null = null) {
  const errors: unknown[] = [];
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  const done = new Promise<string>((resolve, reject) => {
    output.on('data', (chunk: Buffer) => chunks.push(chunk));
    output.on('end', () => resolve(Buffer.concat(chunks).toString()));
    output.on('error', reject);
  });
  const tree = slots(await HomeFeed({ locale: 'en', branch, game: null }));
  const stream = renderToPipeableStream(tree, {
    onShellReady() { stream.pipe(output); },
    onError(error) { errors.push(error); },
  });
  await new Promise(setImmediate);
  return { done, errors, chunks };
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.clearAllMocks();
  reads.snapshot.mockResolvedValue({ snapshotAtMs: 123, live: [{ id: 'live' }], upcoming: [], recent: [] });
  reads.freshness.mockResolvedValue({ overdueCount: 0 }); reads.briefs.mockResolvedValue(new Map());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('finishes the complete streamed response when the required atomic snapshot hangs', async () => {
  reads.snapshot.mockReturnValue(new Promise(() => {}));
  const response = await streamHome();
  expect(response.chunks.length).toBeGreaterThan(0); // shell alone is insufficient
  await vi.advanceTimersByTimeAsync(8_000);
  const html = await response.done;
  expect(response.errors).toEqual([
    expect.objectContaining({ name: 'HomeReadTimeoutError', message: 'Home feed exceeded 8000ms' }),
  ]);
  expect(html).not.toContain('ts-empty__title');
  expect(reads.snapshot).toHaveBeenCalledOnce();
});
it.each([null, 'JP'] as const)('finishes optional stalled slots and retains feed cards (%s)', async (branch) => {
  let rejectBriefs!: (reason: Error) => void;
  reads.briefs.mockReturnValue(new Promise((_, reject) => { rejectBriefs = reject; }));
  reads.freshness.mockReturnValue(new Promise(() => {}));
  const response = await streamHome(branch);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(await response.done).toContain('live-card');
  rejectBriefs(new Error('late rejection'));
  await new Promise(setImmediate);
  expect(response.errors).toEqual([]);
  expect(reads.briefs).toHaveBeenCalledOnce(); expect(reads.freshness).toHaveBeenCalledOnce();
  expect(reads.snapshot).toHaveBeenCalledWith({ branchFilter: branch ?? undefined, gameFilter: undefined });
  expect(maxDuration).toBe(20); expect(filteredMaxDuration).toBe(20);
});
