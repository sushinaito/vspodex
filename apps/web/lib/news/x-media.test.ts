import { describe, expect, it } from 'vitest';
import { MEDIA_BODY_LIMIT, mediaFrom, readPostMedia, syndicationToken } from './x-media';

// Trimmed from the embed JSON X served for these posts on 2026-10-09: the four items then on
// /events without a picture came from posts like these.
const textOnly = {
  id_str: '2108392436691271901',
  user: { screen_name: 'GALLERIA_GM', profile_image_url_https: 'https://pbs.twimg.com/profile_images/2105209892588154880/MiWTDe-q_normal.jpg' },
  mediaDetails: [],
};
const quote = {
  id_str: '2107765497110638745',
  user: { screen_name: 'GENDA_GiGO', profile_image_url_https: 'https://pbs.twimg.com/profile_images/1909824457981698048/vuBraVmp_normal.jpg' },
  mediaDetails: [],
  quoted_tweet: {
    id_str: '2098320925494280651',
    user: { screen_name: 'GENDA_GiGO', profile_image_url_https: 'https://pbs.twimg.com/profile_images/1909824457981698048/vuBraVmp_normal.jpg' },
    mediaDetails: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/HR67whSaEAA4A5f.jpg' }],
  },
};
const video = {
  id_str: '2106323387337388167',
  user: { screen_name: 'Vspo77', profile_image_url_https: 'https://pbs.twimg.com/profile_images/1609136052459155457/d7d0d8FR_normal.jpg' },
  mediaDetails: [
    { type: 'video', media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/2105925266916925440/img/zECJKSs7mP-P8_Px.jpg' },
    { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/HTnAC7LbQAAhIec.jpg' },
  ],
};
const VSPO_AVATAR = 'https://pbs.twimg.com/profile_images/1609136052459155457/d7d0d8FR_400x400.jpg';

describe('mediaFrom', () => {
  it("takes the post's first attachment, a video's still included", () => {
    expect(mediaFrom(video, video.id_str)).toEqual({
      image: 'https://pbs.twimg.com/amplify_video_thumb/2105925266916925440/img/zECJKSs7mP-P8_Px.jpg',
      avatar: VSPO_AVATAR,
      author: 'Vspo77',
      // Every attachment of the post itself, so a picture named from it can be checked against them.
      media: ['https://pbs.twimg.com/amplify_video_thumb/2105925266916925440/img/zECJKSs7mP-P8_Px.jpg', 'https://pbs.twimg.com/media/HTnAC7LbQAAhIec.jpg'],
    });
  });

  it("falls back to the quoted post's media", () => {
    expect(mediaFrom(quote, quote.id_str)).toMatchObject({ image: 'https://pbs.twimg.com/media/HR67whSaEAA4A5f.jpg', author: 'GENDA_GiGO', media: [] });
  });

  it("gives a text-only post no image and its author's 400×400 picture", () => {
    expect(mediaFrom(textOnly, textOnly.id_str)).toEqual({
      image: null,
      avatar: 'https://pbs.twimg.com/profile_images/2105209892588154880/MiWTDe-q_400x400.jpg',
      author: 'GALLERIA_GM',
      media: [],
    });
  });

  it('refuses JSON for another post, and anything off pbs.twimg.com', () => {
    expect(mediaFrom(video, '1')).toBeNull();
    expect(mediaFrom(null, video.id_str)).toBeNull();
    expect(mediaFrom('text', video.id_str)).toBeNull();
    const elsewhere = {
      id_str: '5',
      user: { profile_image_url_https: 'https://evil.example/profile_images/1/a_normal.jpg' },
      mediaDetails: [{ media_url_https: 'https://evil.example/media/a.jpg' }, { media_url_https: 'https://pbs.twimg.com/media/../x.jpg?a=1' }],
    };
    expect(mediaFrom(elsewhere, '5')).toEqual({ image: null, avatar: null, author: null, media: [] });
  });
});

describe('readPostMedia', () => {
  const answer = (body: unknown, init: ResponseInit = {}) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), init);

  it("asks the embed endpoint for the post with the widget's token", async () => {
    let asked = '';
    const media = await readPostMedia(video.id_str, async (url) => { asked = String(url); return new Response(JSON.stringify(video)); });
    expect(asked).toBe(`https://cdn.syndication.twimg.com/tweet-result?id=${video.id_str}&lang=en&token=${syndicationToken(video.id_str)}`);
    expect(media?.avatar).toBe(VSPO_AVATAR);
  });

  it('names itself: X answers 400 to a request with no User-Agent, which is what a Worker sends', async () => {
    let init: RequestInit | undefined;
    await readPostMedia(video.id_str, async (_url, given) => { init = given; return new Response(JSON.stringify(video)); });
    expect(new Headers(init?.headers).get('user-agent')).toBe('VspoDexBot/1.0 (+https://www.vspodex.app/events)');
  });

  it('answers null for a post X does not have, and throws when X cannot answer', async () => {
    await expect(readPostMedia(video.id_str, answer('', { status: 404 }))).resolves.toBeNull();
    await expect(readPostMedia(video.id_str, answer({ __typename: 'TweetTombstone' }))).resolves.toBeNull();
    // Round 2: an answer that is not this post (another post, an error envelope, a changed shape) is a
    // failed read to retry, never "no picture".
    await expect(readPostMedia(video.id_str, answer({ ...video, id_str: '1' }))).rejects.toThrow(/not this post/);
    await expect(readPostMedia(video.id_str, answer({ error: 'temporarily unavailable' }))).rejects.toThrow(/not this post/);
    await expect(readPostMedia(video.id_str, answer({ data: video }))).rejects.toThrow(/not this post/);
    await expect(readPostMedia(video.id_str, answer('busy', { status: 503 }))).rejects.toThrow();
    await expect(readPostMedia(video.id_str, answer('{not json'))).rejects.toThrow();
    await expect(readPostMedia(video.id_str, answer('x'.repeat(MEDIA_BODY_LIMIT + 1)))).rejects.toThrow(/too large/);
  });

  it('gives up after its deadline', async () => {
    const hang = (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    await expect(readPostMedia(video.id_str, hang, 20)).rejects.toThrow();
  });

  it('derives the token the widget sends', () => {
    expect(syndicationToken('2106323387337388167')).toBe('53t7k9haqti');
  });
});
