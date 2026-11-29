'use client';

import { useState } from 'react';
import { useI18n } from '@/components/i18n-provider';
import {
  buildXShareIntentUrl,
  canUseNativeShare,
  copyTextWithFallback,
} from '@/lib/share';
import './share-menu.css';

/**
 * Lightweight client-side share control for channel profiles and events posts.
 * Zero server reads (safe inside TEMP-UNCACHE public pages).
 */
export function QuickShareButton({
  title,
  hash,
  variant = 'pill',
  showX = false,
}: {
  title: string;
  /** Optional fragment (without `#`), e.g. `item-123` for `/events#item-123`. */
  hash?: string;
  variant?: 'pill' | 'reader';
  showX?: boolean;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const resolveUrl = () => {
    const url = new URL(window.location.href);
    if (hash) {
      url.hash = hash;
    }
    return url.toString();
  };

  const handleShare = async () => {
    const url = resolveUrl();
    if (canUseNativeShare()) {
      try {
        await navigator.share({ title, url });
        return;
      } catch {
        // User dismissed or native share declined — fall back to copy if needed.
      }
    }
    const ok = await copyTextWithFallback(url, t('watch.copyLinkPrompt'));
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

  const openX = () => {
    const href = buildXShareIntentUrl({ url: resolveUrl(), title });
    window.open(href, '_blank', 'noopener,noreferrer');
  };

  const btnClass = variant === 'reader' ? 'ts-md-reader__share-btn' : 'ts-fav ts-chdet-head__chat-link';

  return (
    <>
      <button
        type="button"
        className={btnClass}
        onClick={() => void handleShare()}
        aria-label={copied ? t('watch.copiedLink') : t('watch.share')}
        title={copied ? t('watch.copiedLink') : t('watch.share')}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {copied ? (
            <path d="m5 12 4 4L19 6" />
          ) : (
            <>
              <path d="M12 16V3m-4 4 4-4 4 4" />
              <path d="M6 10H4v10h16V10h-2" />
            </>
          )}
        </svg>
        <span>{copied ? t('watch.copiedLink') : t('watch.share')}</span>
      </button>
      {showX && (
        <button
          type="button"
          className={btnClass}
          onClick={openX}
          aria-label={t('watch.shareOnX')}
          title={t('watch.shareOnX')}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M17.8 3h3.1l-6.8 7.7L22 21h-6.2l-4.9-6.3L5.3 21H2.2l7.2-8.3L1.8 3h6.4l4.4 5.8L17.8 3zm-1.1 16.2h1.7L7.4 4.7H5.6l11.1 14.5z" />
          </svg>
          <span>{t('watch.shareOnX')}</span>
        </button>
      )}
      <span role="status" aria-live="polite" className="ts-sr-only">
        {copied ? t('watch.copiedLink') : ''}
      </span>
    </>
  );
}
