/**
 * Skeleton for the watch page. Mirrors the real layout (16:9 player, title row,
 * channel row) so navigation feels instant — the shell paints in <50ms while
 * the RSC payload streams. Without this, clicks on a stream card sit on the
 * previous page until the watch RSC payload arrives (~150–300ms).
 */
export default function Loading() {
  return (
    <div className="ts-watch" aria-busy="true" aria-live="polite">
      <div className="ts-watch-meta">
        <div className="ts-watch-player">
          <div
            className="ts-skeleton-block"
            style={{ aspectRatio: '16 / 9', width: '100%', borderRadius: 8 }}
          />
        </div>
        <div className="ts-watch-titlerow">
          <div style={{ flex: '1 1 14rem', minWidth: 0 }}>
            <div className="ts-skeleton-line ts-skeleton-line--title" />
            <div className="ts-skeleton-line ts-skeleton-line--meta" />
          </div>
        </div>
        <div className="ts-watch-channelrow">
          <div className="ts-watch-channel" style={{ pointerEvents: 'none' }}>
            <div
              className="ts-skeleton-block"
              style={{ width: 48, height: 48, borderRadius: '50%', flex: '0 0 auto' }}
            />
            <div style={{ flex: '1 1 auto', minWidth: 0 }}>
              <div className="ts-skeleton-line" style={{ width: '40%', marginTop: 0 }} />
              <div className="ts-skeleton-line" style={{ width: '25%' }} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
