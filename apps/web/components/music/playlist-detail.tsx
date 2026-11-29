'use client';

import { useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { actionErrorText } from '@/lib/action-error';
import { useFocusTrap } from '@/components/use-focus-trap';
import {
  confirmYouTubePlaylistImportAction,
  importPlaylistJsonAction,
  previewYouTubePlaylistImportAction,
  updateMusicPlaylistSharingAction,
} from '@/lib/actions/playlists';
import { useMusicPlaylists } from '@/components/music-playlist-provider';
import type {
  MusicPlaylist,
  MusicPlaylistTrack,
  MusicRepeatMode,
  YouTubePlaylistImportPreview,
} from '@/lib/playlists/types';
import { thumbAt } from '@/lib/img';
import { EqGlyph } from './eq-glyph';
import { playbackBridge, usePlaybackState } from './playback-bridge';
import { formatDuration, hueFromChannel, hueOffset } from './utils';

interface Props {
  onAddToPlaylist: (track: MusicPlaylistTrack, anchor: HTMLElement | null) => void;
}

export function PlaylistDetail({ onAddToPlaylist }: Props) {
  const playlists = useMusicPlaylists();
  const { t } = useI18n();
  const playback = usePlaybackState();
  const [creatingName, setCreatingName] = useState<string | null>(null);
  const [editingName, setEditingName] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<MusicPlaylist | null>(null);
  const createInputRef = useRef<HTMLInputElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const active = playlists.activePlaylist;

  useEffect(() => {
    if (creatingName !== null) createInputRef.current?.focus();
  }, [creatingName]);

  useEffect(() => {
    if (editingName !== null) renameInputRef.current?.select();
  }, [editingName]);

  function commitCreate(name: string | null) {
    if (!playlists.canSave) {
      setCreatingName(null);
      return;
    }
    if (name === null) {
      setCreatingName(null);
      return;
    }
    const trimmed = name.trim();
    if (!trimmed) {
      setCreatingName(null);
      return;
    }
    const id = playlists.createPlaylist(trimmed);
    if (id) playlists.setActivePlaylist(id);
    setCreatingName(null);
  }

  function commitRename(name: string) {
    if (!active || !playlists.canSave) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed === active.name) {
      setEditingName(null);
      return;
    }
    playlists.renamePlaylist(active.id, trimmed);
    setEditingName(null);
  }

  function requestDeleteActive() {
    if (!active || !playlists.canSave) return;
    if (playlists.playlists.length <= 1) return;
    setPendingDelete(active);
  }

  function confirmDelete() {
    if (!pendingDelete || !playlists.canSave) return;
    playlists.deletePlaylist(pendingDelete.id);
    setPendingDelete(null);
  }

  if (!playlists.canSave) {
    return (
      <div className="ts-music-pl__empty">
        <Icon name="list" size={20} />
        <p>{t('music.loginToUseMusicPlaylists')}</p>
      </div>
    );
  }

  return (
    <div className="ts-music-pl">
      <aside className="ts-music-pl__rail" aria-label={t('music.playlistRailAria')}>
        <header className="ts-music-pl__rail-head">
          <h3>{t('music.playlistRailAria')}</h3>
          <button
            type="button"
            className="ts-iconbtn"
            onClick={() => setCreatingName(t('music.newPlaylist'))}
            disabled={creatingName !== null}
            aria-label={t('music.addPlaylist')}
            title={t('music.addPlaylist')}
          >
            <Icon name="plus" size={13} />
          </button>
        </header>

        {creatingName !== null && (
          <form
            className="ts-music-pl__rail-form"
            onSubmit={(event) => {
              event.preventDefault();
              commitCreate(creatingName);
            }}
          >
            <input
              ref={createInputRef}
              value={creatingName}
              onChange={(event) => setCreatingName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setCreatingName(null);
                }
              }}
              maxLength={48}
              aria-label={t('music.newPlaylistNameAria')}
              placeholder={t('music.playlistName')}
            />
            <button type="submit" aria-label={t('music.create')}>
              <Icon name="check" size={11} />
            </button>
          </form>
        )}

        {playlists.playlists.length === 0 ? (
          <p className="ts-music-pl__rail-empty">{t('music.noMusicPlaylists')}</p>
        ) : (
          <ul className="ts-music-pl__rail-list">
            {playlists.playlists.map((playlist) => (
              <PlaylistRailItem
                key={playlist.id}
                playlist={playlist}
                isActive={playlist.id === playlists.activePlaylistId}
                isPlayingFrom={playback.trackId != null && playlist.items.some((item) => item.id === playback.trackId)}
                onSelect={() => playlists.setActivePlaylist(playlist.id)}
              />
            ))}
          </ul>
        )}
      </aside>

      <section className="ts-music-pl__main" aria-label={t('music.playlistContentAria')}>
        {active ? (
          <PlaylistMain
            playlist={active}
            isCurrentSource={
              playback.trackId != null
              && active.items.some((item) => item.id === playback.trackId)
            }
            editingName={editingName}
            setEditingName={setEditingName}
            renameInputRef={renameInputRef}
            commitRename={commitRename}
            onDelete={requestDeleteActive}
            canDelete={playlists.playlists.length > 1}
            onAddToPlaylist={onAddToPlaylist}
          />
        ) : (
          <div className="ts-music-pl__empty">
            <Icon name="list" size={20} />
            <p>{t('music.selectOrCreatePlaylist')}</p>
          </div>
        )}
      </section>

      {pendingDelete && (
        <DeletePlaylistModal
          playlist={pendingDelete}
          onCancel={() => setPendingDelete(null)}
          onConfirm={confirmDelete}
        />
      )}
    </div>
  );
}

export function DeletePlaylistModal({
  playlist,
  onCancel,
  onConfirm,
}: {
  playlist: MusicPlaylist;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const [mounted, setMounted] = useState(false);
  const panelRef = useFocusTrap<HTMLDivElement>(mounted, { initialFocus: cancelRef, onEscape: onCancel });

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) return null;

  const node = (
    <div
      className="ts-music-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ts-music-modal-title"
      onClick={onCancel}
    >
      <div
        className="ts-music-modal__panel"
        ref={panelRef}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="ts-music-modal__icon" aria-hidden>
          <Icon name="x" size={18} />
        </div>
        <h2 id="ts-music-modal-title" className="ts-music-modal__title">
          {t('music.deletePlaylistTitle', { name: playlist.name })}
        </h2>
        <p className="ts-music-modal__body">
          {playlist.items.length > 0
            ? t('music.deletePlaylistWithTracks', { count: playlist.items.length })
            : t('music.deletePlaylistBody')}
        </p>
        <div className="ts-music-modal__actions">
          <button
            type="button"
            className="ts-btn ts-btn--ghost"
            ref={cancelRef}
            onClick={onCancel}
          >
            {t('music.cancel')}
          </button>
          <button
            type="button"
            className="ts-btn ts-music-modal__danger"
            onClick={onConfirm}
          >
            {t('music.delete')}
          </button>
        </div>
      </div>
    </div>
  );

  return createPortal(node, document.body);
}

export function PlaylistToolModal({
  title,
  icon,
  onClose,
  children,
}: {
  title: string;
  icon: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [mounted, setMounted] = useState(false);
  const panelRef = useFocusTrap<HTMLDivElement>(mounted, { onEscape: onClose });

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) return null;

  return createPortal(
    <div
      className="ts-music-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ts-playlist-tool-title"
      onClick={onClose}
    >
      <div
        className="ts-music-modal__panel ts-playlist-tool"
        ref={panelRef}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="ts-music-modal__icon" aria-hidden>
          {icon}
        </div>
        <h2 id="ts-playlist-tool-title" className="ts-music-modal__title">
          {title}
        </h2>
        <button type="button" className="ts-btn ts-btn--ghost" onClick={onClose}>
          {t('music.close')}
        </button>
        {children}
      </div>
    </div>,
    document.body,
  );
}

function SharePlaylistModal({
  playlist,
  onClose,
  onChanged,
}: {
  playlist: MusicPlaylist;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const [visibility, setVisibility] = useState(playlist.visibility);
  const [description, setDescription] = useState(playlist.description ?? '');
  const [shareToken, setShareToken] = useState<string | null>(playlist.shareToken);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shareUrl = shareToken
    ? `${typeof window === 'undefined' ? '' : window.location.origin}/playlist/shared/${shareToken}`
    : null;

  async function save(nextVisibility = visibility) {
    setPending(true);
    setError(null);
    setMessage(null);
    const result = await updateMusicPlaylistSharingAction(playlist.id, {
      visibility: nextVisibility,
      description: description.trim() || null,
    });
    setPending(false);
    if (!result.ok) {
      setError(actionErrorText(t, result.error));
      return;
    }
    setVisibility(result.data.visibility);
    setShareToken(result.data.shareToken);
    setMessage(result.data.visibility === 'unlisted' ? t('music.shareLinkUpdated') : t('music.shareLinkDisabled'));
    onChanged();
  }

  async function copyLink() {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setMessage(t('music.shareLinkCopied'));
    } catch {
      setError(t('music.shareLinkCopyFailed'));
    }
  }

  return (
    <PlaylistToolModal title={t('music.sharePlaylistTitle')} icon={<Icon name="link" size={18} />} onClose={onClose}>
      <div className="ts-playlist-tool__body">
        <label className="ts-playlist-tool__field">
          <span>{t('music.description')}</span>
          <textarea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            maxLength={280}
            rows={3}
            placeholder={t('music.shareDescriptionPlaceholder')}
          />
        </label>

        <div className="ts-playlist-tool__seg" role="group" aria-label={t('music.shareStatusAria')}>
          <button
            type="button"
            className={visibility === 'private' ? 'is-active' : ''}
            onClick={() => setVisibility('private')}
          >
            {t('music.private')}
          </button>
          <button
            type="button"
            className={visibility === 'unlisted' ? 'is-active' : ''}
            onClick={() => setVisibility('unlisted')}
          >
            {t('music.unlisted')}
          </button>
        </div>

        {shareUrl && visibility === 'unlisted' && (
          <div className="ts-playlist-tool__copy">
            <input readOnly value={shareUrl} aria-label={t('music.shareLinkAria')} />
            <button type="button" className="ts-btn ts-btn--ghost" onClick={copyLink}>
              <Icon name="link" size={11} /> {t('music.copy')}
            </button>
          </div>
        )}

        {error && <p className="ts-playlist-tool__error">{error}</p>}
        {message && <p className="ts-playlist-tool__status">{message}</p>}

        <div className="ts-music-modal__actions">
          <button type="button" className="ts-btn ts-btn--ghost" onClick={onClose}>
            {t('music.close')}
          </button>
          <button
            type="button"
            className="ts-btn ts-btn--primary"
            onClick={() => save()}
            disabled={pending}
          >
            <Icon name="check" size={11} /> {t('music.save')}
          </button>
        </div>
      </div>
    </PlaylistToolModal>
  );
}

function ImportPlaylistModal({
  playlist,
  onClose,
  onImported,
}: {
  playlist: MusicPlaylist;
  onClose: () => void;
  onImported: () => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<'youtube' | 'json'>('youtube');
  const [target, setTarget] = useState<'new' | 'append'>('new');
  const [youtubeUrl, setYoutubeUrl] = useState('');
  const [jsonText, setJsonText] = useState('');
  const [preview, setPreview] = useState<YouTubePlaylistImportPreview | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const targetInput = target === 'append'
    ? { mode: 'append' as const, playlistId: playlist.id }
    : { mode: 'new' as const };

  async function previewYouTube() {
    setPending(true);
    setError(null);
    setMessage(null);
    const result = await previewYouTubePlaylistImportAction(youtubeUrl, 'music');
    setPending(false);
    if (!result.ok) {
      setPreview(null);
      setError(actionErrorText(t, result.error));
      return;
    }
    setPreview(result.data);
  }

  async function importYouTube() {
    setPending(true);
    setError(null);
    setMessage(null);
    const result = await confirmYouTubePlaylistImportAction(youtubeUrl, 'music', targetInput);
    setPending(false);
    if (!result.ok) {
      setError(actionErrorText(t, result.error));
      return;
    }
    setMessage(t('music.importedSummary', { imported: result.data.imported, skipped: result.data.skipped }));
    onImported();
  }

  async function importJson() {
    setPending(true);
    setError(null);
    setMessage(null);
    const result = await importPlaylistJsonAction(jsonText, targetInput);
    setPending(false);
    if (!result.ok) {
      setError(actionErrorText(t, result.error));
      return;
    }
    setMessage(t('music.importedSummary', { imported: result.data.imported, skipped: result.data.skipped }));
    onImported();
  }

  return (
    <PlaylistToolModal title={t('music.importPlaylistTitle')} icon={<Icon name="youtube" size={18} />} onClose={onClose}>
      <div className="ts-playlist-tool__body">
        <div className="ts-playlist-tool__seg" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'youtube'}
            className={tab === 'youtube' ? 'is-active' : ''}
            onClick={() => setTab('youtube')}
          >
            YouTube
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'json'}
            className={tab === 'json' ? 'is-active' : ''}
            onClick={() => setTab('json')}
          >
            JSON
          </button>
        </div>

        <div className="ts-playlist-tool__seg" role="group" aria-label={t('music.importTargetAria')}>
          <button
            type="button"
            className={target === 'new' ? 'is-active' : ''}
            onClick={() => setTarget('new')}
          >
            {t('music.newPlaylist')}
          </button>
          <button
            type="button"
            className={target === 'append' ? 'is-active' : ''}
            onClick={() => setTarget('append')}
          >
            {t('music.appendCurrentPlaylist')}
          </button>
        </div>

        {tab === 'youtube' ? (
          <>
            <label className="ts-playlist-tool__field">
              <span>{t('music.youtubePlaylistUrl')}</span>
              <input
                value={youtubeUrl}
                onChange={(event) => setYoutubeUrl(event.target.value)}
                placeholder="https://www.youtube.com/playlist?list=..."
              />
            </label>
            <div className="ts-playlist-tool__row-actions">
              <button type="button" className="ts-btn ts-btn--ghost" onClick={previewYouTube} disabled={pending || !youtubeUrl.trim()}>
                {t('music.preview')}
              </button>
              <button type="button" className="ts-btn ts-btn--primary" onClick={importYouTube} disabled={pending || !youtubeUrl.trim()}>
                <Icon name="check" size={11} /> {t('music.import')}
              </button>
            </div>
            {preview && (
              <div className="ts-playlist-tool__preview">
                <strong>{preview.sourceTitle ?? preview.playlistId}</strong>
                <span>{t('music.importPreviewSummary', {
                  matched: preview.matched,
                  total: preview.total,
                  skipped: preview.skipped,
                })}</span>
                <ul>
                  {preview.items.slice(0, 8).map((item) => (
                    <li key={item.platformVideoId}>
                      <span>{item.matchedTitle}</span>
                      <em>{item.channelDisplayName}</em>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        ) : (
          <>
            <label className="ts-playlist-tool__field">
              <span>{t('music.tsubakiJson')}</span>
              <textarea
                value={jsonText}
                onChange={(event) => setJsonText(event.target.value)}
                rows={7}
                placeholder={t('music.importJsonPlaceholder')}
              />
            </label>
            <input
              type="file"
              accept="application/json,.json"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                if (!file) return;
                void file.text().then(setJsonText);
              }}
            />
            <div className="ts-playlist-tool__row-actions">
              <button type="button" className="ts-btn ts-btn--primary" onClick={importJson} disabled={pending || !jsonText.trim()}>
                <Icon name="check" size={11} /> {t('music.importJson')}
              </button>
            </div>
          </>
        )}

        {error && <p className="ts-playlist-tool__error">{error}</p>}
        {message && <p className="ts-playlist-tool__status">{message}</p>}

        <div className="ts-music-modal__actions">
          <button type="button" className="ts-btn ts-btn--ghost" onClick={onClose}>
            {t('music.close')}
          </button>
        </div>
      </div>
    </PlaylistToolModal>
  );
}

function PlaylistRailItem({
  playlist,
  isActive,
  isPlayingFrom,
  onSelect,
}: {
  playlist: MusicPlaylist;
  isActive: boolean;
  isPlayingFrom: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const previewTracks = playlist.items.slice(0, 4);
  const dur = playlist.items.reduce(
    (acc, item) => acc + (playbackBridge.getKnownDuration(item.id) ?? item.durationSeconds ?? 0),
    0,
  );
  return (
    <li>
      <button
        type="button"
        className={`ts-music-pl__rail-item${isActive ? ' is-active' : ''}${isPlayingFrom ? ' is-playing-from' : ''}`}
        onClick={onSelect}
      >
        <span className="ts-music-pl__rail-collage" aria-hidden>
          {previewTracks.length === 0 ? (
            <span className="ts-music-pl__rail-collage-empty"><Icon name="music" size={11} /></span>
          ) : (
            previewTracks.map((track) => {
              const thumb = thumbAt(track.thumbnailUrl, 'mq');
              return thumb ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img key={track.id} src={thumb} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
              ) : (
                <span key={track.id} className="ts-music-pl__rail-collage-tile">
                  {track.channel.displayName.slice(0, 1)}
                </span>
              );
            })
          )}
        </span>
        <span className="ts-music-pl__rail-meta">
          <span className="ts-music-pl__rail-name">
            {playlist.name}
            {isPlayingFrom && (
              <span className="ts-music-pl__rail-eq" aria-hidden>
                <EqGlyph bars={3} size={10} />
              </span>
            )}
          </span>
          <span className="ts-music-pl__rail-stats">
            {dur > 0
              ? t('music.playlistCountDuration', { count: playlist.items.length, duration: formatDuration(dur) })
              : t('music.playlistCountOnly', { count: playlist.items.length })}
          </span>
        </span>
      </button>
    </li>
  );
}

function PlaylistMain({
  playlist,
  isCurrentSource,
  editingName,
  setEditingName,
  renameInputRef,
  commitRename,
  onDelete,
  canDelete,
  onAddToPlaylist,
}: {
  playlist: MusicPlaylist;
  isCurrentSource: boolean;
  editingName: string | null;
  setEditingName: (value: string | null) => void;
  renameInputRef: React.RefObject<HTMLInputElement | null>;
  commitRename: (name: string) => void;
  onDelete: () => void;
  canDelete: boolean;
  onAddToPlaylist: (track: MusicPlaylistTrack, anchor: HTMLElement | null) => void;
}) {
  const playlists = useMusicPlaylists();
  const { t } = useI18n();
  const playback = usePlaybackState();
  const [sharingOpen, setSharingOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [draggingTrackId, setDraggingTrackId] = useState<string | null>(null);
  const [dropTargetTrackId, setDropTargetTrackId] = useState<string | null>(null);
  const items = playlist.items;
  const totalDur = items.reduce(
    (acc, item) => acc + (playbackBridge.getKnownDuration(item.id) ?? item.durationSeconds ?? 0),
    0,
  );

  const heroTrack = items[0];
  const heroHue = useMemo(() => hueFromChannel(heroTrack), [heroTrack]);
  const heroHue2 = hueOffset(heroHue, 60);

  const collageTracks = items.slice(0, 4);
  const backdropSrc = heroTrack ? thumbAt(heroTrack.thumbnailUrl, 'mq') : null;
  const playlistCountLabel = totalDur > 0
    ? t('music.playlistCountDuration', { count: items.length, duration: formatDuration(totalDur) })
    : t('music.playlistCountOnly', { count: items.length });
  const repeatModeLabel = t(repeatModeLabelKey(playlist.repeatMode));
  const shuffleStateLabel = t(playlist.shuffleEnabled ? 'music.stateOn' : 'music.stateOff');

  function play(trackId?: string) {
    const track = items.find((item) => item.id === trackId) ?? items[0];
    if (!track) return;
    playlists.playPlaylist(playlist.id, track.id);
    playbackBridge.playTrack(track, { selection: 'prepared' });
  }

  function finishDrag() {
    setDraggingTrackId(null);
    setDropTargetTrackId(null);
  }

  return (
    <div className="ts-music-pl__detail">
      <header
        className="ts-music-pl__hero"
        style={{ '--ts-pl-h': heroHue, '--ts-pl-h2': heroHue2 } as CSSProperties}
      >
        {backdropSrc && (
          <div
            className="ts-music-pl__hero-backdrop"
            style={{ backgroundImage: `url("${backdropSrc}")` }}
            aria-hidden
          />
        )}
        <div className="ts-music-pl__hero-art" aria-hidden>
          {collageTracks.length === 0 ? (
            <span className="ts-music-pl__hero-art-empty">
              <Icon name="music" size={32} />
            </span>
          ) : (
            collageTracks.map((track) => {
              const thumb = thumbAt(track.thumbnailUrl, 'mq');
              return thumb ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img key={track.id} src={thumb} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
              ) : (
                <span key={track.id} className="ts-music-pl__hero-art-tile">
                  {track.channel.displayName.slice(0, 1)}
                </span>
              );
            })
          )}
        </div>
        <div className="ts-music-pl__hero-meta">
          <div className="ts-music-pl__hero-eyebrow">
            {isCurrentSource ? t('music.playingThisPlaylist') : t('music.playlistRailAria')}
          </div>
          {editingName !== null ? (
            <form
              className="ts-music-pl__hero-rename"
              onSubmit={(event) => {
                event.preventDefault();
                commitRename(editingName);
              }}
            >
              <input
                ref={renameInputRef}
                value={editingName}
                onChange={(event) => setEditingName(event.target.value)}
                onBlur={() => commitRename(editingName)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    setEditingName(null);
                  }
                }}
                maxLength={48}
                aria-label={t('music.renamePlaylist')}
              />
            </form>
          ) : (
            <h1 className="ts-music-pl__hero-title" onClick={() => setEditingName(playlist.name)}>
              {playlist.name}
            </h1>
          )}
          <div className="ts-music-pl__hero-sub">
            {playlistCountLabel}
            <span aria-hidden>·</span>
            {t('music.repeat', { mode: repeatModeLabel })}
            <span aria-hidden>·</span>
            {t('music.shuffleState', { state: shuffleStateLabel })}
          </div>
          <div className="ts-music-pl__hero-actions">
            <button
              type="button"
              className="ts-btn ts-btn--primary"
              onClick={() => play()}
              disabled={items.length === 0}
            >
              <Icon name="play" size={11} /> {isCurrentSource ? t('music.continuePlayback') : t('music.playFromStart')}
            </button>
            <button
              type="button"
              className="ts-btn ts-btn--ghost"
              onClick={() => {
                if (items.length === 0) return;
                const target = items[Math.floor(Math.random() * items.length)];
                if (target) play(target.id);
              }}
              disabled={items.length === 0}
            >
              <Icon name="shuffle" size={11} /> {t('music.shuffle')}
            </button>
            <button
              type="button"
              className="ts-btn ts-btn--ghost"
              onClick={() => setSharingOpen(true)}
            >
              <Icon name="link" size={11} /> {t('music.share')}
            </button>
            <a
              href={`/api/playlists/${playlist.id}/export`}
              className="ts-btn ts-btn--ghost"
            >
              <Icon name="list" size={11} /> {t('music.export')}
            </a>
            <button
              type="button"
              className="ts-btn ts-btn--ghost"
              onClick={() => setImportOpen(true)}
            >
              <Icon name="youtube" size={12} /> {t('music.import')}
            </button>
            <button
              type="button"
              className="ts-btn ts-btn--ghost"
              onClick={() => setEditingName(playlist.name)}
              aria-label={t('music.renamePlaylist')}
              title={t('music.renamePlaylist')}
            >
              <Icon name="sliders" size={12} />
            </button>
            <button
              type="button"
              className="ts-btn ts-btn--ghost"
              onClick={onDelete}
              disabled={!canDelete}
              aria-label={t('music.deletePlaylist')}
              title={canDelete ? t('music.deletePlaylist') : t('music.keepOnePlaylist')}
            >
              <Icon name="x" size={12} />
            </button>
          </div>
        </div>
      </header>

      <div className="ts-music-pl__list">
        <div className="ts-music-pl__row is-head" role="row">
          <span>#</span>
          <span></span>
          <span>{t('music.columnSong')}</span>
          <span>{t('music.columnChannel')}</span>
          <span>{t('music.columnAdded')}</span>
          <span style={{ textAlign: 'right' }}>{t('music.columnDuration')}</span>
        </div>
        {items.length === 0 ? (
          <p className="ts-music-pl__empty">
            {t('music.emptyPlaylistInstructionStart')} <Link href="/music">/music</Link> {t('music.emptyPlaylistInstructionEnd')}
          </p>
        ) : (
          items.map((item, index) => {
            const isCurrent = isCurrentSource && playback.trackId === item.id;
            return (
              <PlaylistRow
                key={item.id}
                index={index}
                item={item}
                isCurrent={isCurrent}
                isPlaying={isCurrent && playback.isPlaying}
                liveDurationSeconds={isCurrent && playback.duration > 0 ? playback.duration : null}
                draggable={items.length > 1}
                isDragging={draggingTrackId === item.id}
                isDropTarget={dropTargetTrackId === item.id}
                onDragStart={(event) => {
                  setDraggingTrackId(item.id);
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', item.id);
                }}
                onDragOver={(event) => {
                  if (!draggingTrackId || draggingTrackId === item.id) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setDropTargetTrackId(item.id);
                }}
                onDragLeave={() => {
                  setDropTargetTrackId((current) => (current === item.id ? null : current));
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  const sourceId = event.dataTransfer.getData('text/plain') || draggingTrackId;
                  if (sourceId && sourceId !== item.id) {
                    playlists.moveTrackTo(playlist.id, sourceId, item.id);
                  }
                  finishDrag();
                }}
                onDragEnd={finishDrag}
                onPlay={() => play(item.id)}
                onMoveUp={index > 0 ? () => playlists.moveTrack(playlist.id, item.id, -1) : undefined}
                onMoveDown={
                  index < items.length - 1
                    ? () => playlists.moveTrack(playlist.id, item.id, 1)
                    : undefined
                }
                onRemove={() => playlists.removeTrack(playlist.id, item.id)}
                onAdd={(anchor) => onAddToPlaylist(item, anchor)}
              />
            );
          })
        )}
      </div>

      {sharingOpen && (
        <SharePlaylistModal
          playlist={playlist}
          onClose={() => setSharingOpen(false)}
          onChanged={playlists.refresh}
        />
      )}

      {importOpen && (
        <ImportPlaylistModal
          playlist={playlist}
          onClose={() => setImportOpen(false)}
          onImported={playlists.refresh}
        />
      )}
    </div>
  );
}

function PlaylistRow({
  index,
  item,
  isCurrent,
  isPlaying,
  liveDurationSeconds,
  draggable,
  isDragging,
  isDropTarget,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
  onPlay,
  onMoveUp,
  onMoveDown,
  onRemove,
  onAdd,
}: {
  index: number;
  item: MusicPlaylistTrack;
  isCurrent: boolean;
  isPlaying: boolean;
  liveDurationSeconds: number | null;
  draggable: boolean;
  isDragging: boolean;
  isDropTarget: boolean;
  onDragStart: (event: DragEvent<HTMLDivElement>) => void;
  onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  onDragLeave: () => void;
  onDrop: (event: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
  onPlay: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onRemove: () => void;
  onAdd: (anchor: HTMLElement | null) => void;
}) {
  const { t } = useI18n();
  const thumb = thumbAt(item.thumbnailUrl, 'mq');
  const addRef = useRef<HTMLButtonElement | null>(null);
  // YT-confirmed > stale DB row. See queue-rail for the same fallback chain.
  const displayDuration = liveDurationSeconds
    ?? playbackBridge.getKnownDuration(item.id)
    ?? item.durationSeconds;
  return (
    <div
      className={`ts-music-pl__row${isCurrent ? ' is-current' : ''}${isDragging ? ' is-dragging' : ''}${isDropTarget ? ' is-drop-target' : ''}`}
      role="row"
      draggable={draggable}
      title={draggable ? t('music.dragToReorder') : undefined}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
    >
      <span className="ts-music-pl__row-num">
        {isCurrent ? <EqGlyph bars={3} size={12} playing={isPlaying} /> : index + 1}
      </span>
      <button
        type="button"
        className="ts-music-pl__row-thumb"
        onClick={onPlay}
        aria-label={t('music.playTrack', { title: item.title })}
      >
        {thumb ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumb} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
        ) : (
          <span className="ts-music-pl__row-thumb-empty" aria-hidden>
            {item.channel.displayName.slice(0, 1)}
          </span>
        )}
        <span className="ts-music-pl__row-thumb-play" aria-hidden>
          <Icon name="play" size={14} />
        </span>
      </button>
      <button
        type="button"
        className="ts-music-pl__row-title"
        onClick={onPlay}
        // The channel column is hidden at mobile widths to fit the row in a
        // single line — surface the channel name under the title via a CSS
        // ::after pulling from this attribute.
        data-channel={item.channel.displayName}
      >
        <strong>{item.title}</strong>
      </button>
      <Link
        href={`/music/artist/${item.channel.slug}`}
        prefetch={false}
        className="ts-music-pl__row-chan"
      >
        <span>{item.channel.displayName}</span>
      </Link>
      <span className="ts-music-pl__row-added">
        <button
          ref={addRef}
          type="button"
          className="ts-iconbtn"
          onClick={() => onAdd(addRef.current)}
          aria-label={t('music.addTrackToPlaylist', { title: item.title })}
          title={t('music.addToPlaylistTitle')}
        >
          <Icon name="plus" size={12} />
        </button>
      </span>
      <span className="ts-music-pl__row-actions">
        <span className="ts-music-pl__row-dur">{formatDuration(displayDuration)}</span>
        <button
          type="button"
          className="ts-iconbtn"
          onClick={onMoveUp}
          disabled={!onMoveUp}
          aria-label={t('music.moveUp')}
          title={t('music.moveUp')}
        >
          <Icon name="chevD" size={11} style={{ transform: 'rotate(180deg)' }} />
        </button>
        <button
          type="button"
          className="ts-iconbtn"
          onClick={onMoveDown}
          disabled={!onMoveDown}
          aria-label={t('music.moveDown')}
          title={t('music.moveDown')}
        >
          <Icon name="chevD" size={11} />
        </button>
        <button
          type="button"
          className="ts-iconbtn"
          onClick={onRemove}
          aria-label={t('music.removeTrackFromPlaylist', { title: item.title })}
          title={t('music.removeTrackFromPlaylist', { title: item.title })}
        >
          <Icon name="x" size={11} />
        </button>
      </span>
    </div>
  );
}

function repeatModeLabelKey(mode: MusicRepeatMode) {
  switch (mode) {
    case 'all':
      return 'music.repeatAll';
    case 'one':
      return 'music.repeatOne';
    case 'off':
    default:
      return 'music.repeatOff';
  }
}
