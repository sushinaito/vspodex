import { clipChannel, sql, type ClipLanguage } from '@tsukimi/db';

/**
 * Resolve the language viewers filter on.
 *
 * Clip channels are effectively monolingual. Per-video classification feeds
 * the channel vote, but never becomes viewer-facing: if the channel is still
 * unclassified, its clips stay unclassified rather than scattering across
 * language tabs.
 */
export function getViewerFacingClipLanguage(
  channelLanguage: ClipLanguage | null,
  legacyVideoLanguage: ClipLanguage | null,
): ClipLanguage | null {
  // Keep the discarded value in the API so this precedence is explicit and
  // regression tests can cover conflicting persisted rows.
  void legacyVideoLanguage;
  return channelLanguage;
}

/** SQL twin used by every server-side clip language filter. */
export function clipLanguageIn(languages: readonly ClipLanguage[]) {
  return sql`${clipChannel.language} IN (${sql.join(
    languages.map((language) => sql`${language}`),
    sql`, `,
  )})`;
}
