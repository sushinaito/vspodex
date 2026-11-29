/**
 * Skeleton for /channel/[slug]. The page hits getChannelBySlug,
 * listChannelStreams (with three buckets), favorite status, and member
 * metadata — typically 150–250ms of server work. The skeleton mirrors the
 * banner + identity + feed shape so the layout doesn't reflow when the real
 * page hydrates.
 */
export default function Loading() {
  return (
    <div className="ts-cs-main" aria-busy="true" aria-live="polite">
      <div className="ts-cs-topbar" aria-hidden />
      <div style={{ padding: '0 clamp(1rem, 3vw, 2rem)' }}>
        <div
          className="ts-skeleton-block"
          style={{ width: '100%', height: 180, borderRadius: 12, marginTop: '0.75rem' }}
        />
        <div style={{ display: 'flex', gap: '1rem', alignItems: 'center', marginTop: '1rem' }}>
          <div
            className="ts-skeleton-block"
            style={{ width: 88, height: 88, borderRadius: '50%', flex: '0 0 auto' }}
          />
          <div style={{ flex: '1 1 auto', minWidth: 0 }}>
            <div className="ts-skeleton-line ts-skeleton-line--title" style={{ marginTop: 0 }} />
            <div className="ts-skeleton-line ts-skeleton-line--meta" />
          </div>
        </div>
        <div className="ts-feed-skeleton" style={{ marginTop: '1.5rem' }}>
          <div className="ts-feed-skeleton__head" />
          <div className="ts-feed-skeleton__rows">
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="ts-feed-skeleton__row" />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
