import { describe, expect, it } from 'vitest';
import { buildDiscordPayload, parseAccentColor, webhookUrlFor } from './discord-notify';
import type { PendingNotification } from './discord-notify';

const BASE: PendingNotification = {
  id: '00000000-0000-0000-0000-000000000001',
  kind: 'live',
  attempts: 0,
  streamTitle: 'Apex Legends ランク',
  platform: 'youtube',
  platformVideoId: 'dQw4w9WgXcQ',
  thumbnailUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg',
  scheduledStartAt: null,
  channelName: '空澄セナ -Asumi Sena-',
  channelSlug: 'asumi-sena',
  channelAvatarUrl: 'https://yt3.example/avatar.jpg',
  accentColor: '#7fd4ff',
};

type Embed = Record<string, unknown>;

/** Unwrap the single embed, asserting its presence so the tests stay readable. */
function embedOf(payload: Record<string, unknown>): Embed {
  const embeds = payload.embeds as Embed[];
  expect(embeds).toHaveLength(1);
  return embeds[0] as Embed;
}

describe('webhookUrlFor', () => {
  it('prefers the per-kind override so the two kinds can target different channels', () => {
    const env = {
      DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/base',
      DISCORD_WEBHOOK_URL_LIVE: 'https://discord.com/api/webhooks/live',
    } as NodeJS.ProcessEnv;
    expect(webhookUrlFor('live', env)).toBe('https://discord.com/api/webhooks/live');
    expect(webhookUrlFor('scheduled', env)).toBe('https://discord.com/api/webhooks/base');
  });

  it('treats a whitespace-only value as unset', () => {
    // Render env vars are edited in a web form; a stray space would otherwise
    // POST to an unparseable URL on every notification forever.
    const env = { DISCORD_WEBHOOK_URL: '   ' } as NodeJS.ProcessEnv;
    expect(webhookUrlFor('live', env)).toBeNull();
  });
});

describe('parseAccentColor', () => {
  it('parses the channel accent with and without the leading hash', () => {
    expect(parseAccentColor('#7fd4ff')).toBe(0x7fd4ff);
    expect(parseAccentColor('7fd4ff')).toBe(0x7fd4ff);
  });

  it('rejects anything malformed rather than producing NaN', () => {
    for (const bad of [null, '', 'red', '#fff', '#gggggg', '#7fd4ff00']) {
      expect(parseAccentColor(bad)).toBeNull();
    }
  });
});

describe('buildDiscordPayload', () => {
  it('links to our watch page when PUBLIC_APP_URL is known', () => {
    const embed = embedOf(buildDiscordPayload(BASE, { appUrl: 'https://tsubaki.example' }));
    expect(embed.url).toBe('https://tsubaki.example/watch/youtube/dQw4w9WgXcQ');
    expect((embed.author as Embed).url).toBe('https://tsubaki.example/channel/asumi-sena');
  });

  it('falls back to the upstream platform URL when no app URL is configured', () => {
    const embed = embedOf(buildDiscordPayload(BASE));
    expect(embed.url).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    // No app URL means no channel page to link, so the key is omitted rather
    // than emitted as undefined (Discord rejects a null author.url).
    expect((embed.author as Embed).url).toBeUndefined();
  });

  it('neutralises mentions embedded in an upstream stream title', () => {
    // Titles are ingested verbatim from YouTube/Twitch. This is the guard that
    // stops a stream title from pinging an entire Discord server.
    const payload = buildDiscordPayload(
      { ...BASE, streamTitle: '@everyone come watch!', channelName: '@here' },
      { appUrl: 'https://tsubaki.example' },
    );
    expect(payload.allowed_mentions).toEqual({ parse: [] });
  });

  it('renders a scheduled slot as a Discord timestamp, not a fixed timezone', () => {
    const payload = buildDiscordPayload(
      {
        ...BASE,
        kind: 'scheduled',
        scheduledStartAt: new Date('2026-08-22T12:00:00.000Z'),
      },
      { appUrl: 'https://tsubaki.example' },
    );
    expect(payload.content).toContain('<t:1787400000:F>');
    expect(payload.content).toContain('<t:1787400000:R>');
    expect(payload.content).toContain('scheduled a stream');
  });

  it('omits the timestamp for a live post', () => {
    const payload = buildDiscordPayload(BASE, { appUrl: 'https://tsubaki.example' });
    expect(payload.content).not.toContain('<t:');
    expect(payload.content).toContain('is live');
  });

  it('uses the channel accent colour, falling back to the per-kind default', () => {
    expect(embedOf(buildDiscordPayload(BASE)).color).toBe(0x7fd4ff);
    expect(embedOf(buildDiscordPayload({ ...BASE, accentColor: null })).color).toBe(0xff4d4d);
  });

  it('truncates a title past Discord’s 256-char embed cap', () => {
    const embed = embedOf(buildDiscordPayload({ ...BASE, streamTitle: 'あ'.repeat(400) }));
    expect((embed.title as string).length).toBe(256);
    expect(embed.title as string).toMatch(/…$/);
  });

  it('omits the image key entirely when a stream has no thumbnail', () => {
    const embed = embedOf(buildDiscordPayload({ ...BASE, thumbnailUrl: null }));
    expect('image' in embed).toBe(false);
  });

  it('labels the source platform', () => {
    const twitch = embedOf(
      buildDiscordPayload({ ...BASE, platform: 'twitch', platformVideoId: '123' }),
    );
    expect((twitch.footer as Embed).text).toBe('Twitch');
    expect(twitch.url).toBe('https://www.twitch.tv/videos/123');
  });
});
