/** Dependency-free so the Worker entry (cloudflare/news-mcp.ts) can share it. */
export const NEWS_KINDS = ['event', 'collab', 'merch', 'campaign', 'stream', 'game', 'announcement', 'milestone'] as const;
export type NewsKind = (typeof NEWS_KINDS)[number];

export const NEWS_LOCALES = ['ja', 'en', 'zh-Hant', 'zh-Hans'] as const;
export type NewsLocale = (typeof NEWS_LOCALES)[number];

/** Per-locale text, written as `{"ja": …, "en": …, "zh-Hant": …, "zh-Hans": …}`. */
export type NewsText = Partial<Record<NewsLocale, string>>;
