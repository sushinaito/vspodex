// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { YouTubeComments, queryTokenSpans } from '@/app/[locale]/watch/[platform]/[videoId]/_comments';
import type { CommentsPage } from './comments-types';

let root: Root, container: HTMLDivElement;
const comment = { id: 'c1', author: '<script>unsafe</script>', avatar: null, text: '<img src=x onerror=alert(1)>',
  truncated: false, publishedAt: '2026-09-18T00:00:00Z', edited: false, likes: 1, replyCount: 2, repliesCursor: 'reply-ticket' };
const page: CommentsPage = { state: 'ok', comments: [comment], nextCursor: 'next-ticket' };
async function click(label: string) {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent === label || b.getAttribute('aria-label') === label);
  expect(button, label).toBeTruthy();
  await act(async () => { button!.click(); });
}
beforeEach(async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [] })));
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement('div'); document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<YouTubeComments videoId="abcdefghijk" locale="en" />));
  expect(fetch).not.toHaveBeenCalled();
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('makes no mount request and loads threads, pages and replies only on explicit clicks', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(page)); vi.stubGlobal('fetch', fetcher);
  expect(fetcher).not.toHaveBeenCalled();
  await click('Show comments'); expect(fetcher).toHaveBeenCalledTimes(1);
  expect(container.querySelector('script, img')).toBeNull();
  expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
  await click('Hide comments'); await click('Show comments'); expect(fetcher).toHaveBeenCalledTimes(1);
  await click('Load more'); expect(fetcher).toHaveBeenCalledTimes(2);
  expect(String(fetcher.mock.calls[1]![0])).toContain('cursor=next-ticket');
  expect(container.querySelectorAll('strong')).toHaveLength(1); // overlapping page is deduplicated
  fetcher.mockImplementation(async () => Response.json({ state: 'ok', comments: [{ ...comment, id: 'r1', replyCount: 0, repliesCursor: undefined }] }));
  await click('View 2 replies'); expect(fetcher).toHaveBeenCalledTimes(3);
  expect(String(fetcher.mock.calls[2]![0])).toContain('cursor=reply-ticket');
  await click('Hide replies'); await click('View 2 replies'); expect(fetcher).toHaveBeenCalledTimes(3);
});
it('aborts an old sort request and ignores its late result', async () => {
  let release: ((r: Response) => void) | undefined;
  const fetcher = vi.fn<typeof fetch>(() => new Promise<Response>(resolve => { release = resolve; }));
  vi.stubGlobal('fetch', fetcher);
  await click('Show comments');
  const old = release!;
  await click('Newest');
  expect(fetcher.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  await act(async () => { release!(Response.json({ ...page, comments: [{ ...comment, text: 'Newest comment' }] })); });
  await act(async () => { old(Response.json(page)); });
  expect(container.textContent).toContain('Newest comment');
  expect(container.textContent).not.toContain('<img src=x');
});
it('renders disabled, empty and quota states without retrying automatically', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ state: 'disabled', comments: [] })); vi.stubGlobal('fetch', fetcher);
  await click('Show comments'); expect(container.textContent).toContain('Comments are disabled');
  fetcher.mockImplementation(async () => Response.json({ state: 'ok', comments: [] }));
  await click('Newest'); expect(container.textContent).toContain('No comments yet');
  fetcher.mockImplementation(async () => Response.json({ state: 'limited', comments: [] }, { status: 429 }));
  await click('Top'); expect(container.textContent).toContain('temporarily paused');
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect([...container.querySelectorAll('button')].find(b => b.textContent === 'Try again')?.disabled).toBe(true);
});

it('lets a failed later page recover after Retry-After without background requests or losing the cursor', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(page)); vi.stubGlobal('fetch', fetcher);
  await click('Show comments');
  fetcher.mockImplementationOnce(async () => Response.json({ state: 'limited', comments: [] }, { status: 429, headers: { 'Retry-After': '2' } }));
  await click('Load more');
  const retry = [...container.querySelectorAll('button')].find(b => b.textContent === 'Try again')!;
  expect(retry.disabled).toBe(true);
  await act(async () => vi.advanceTimersByTime(2000));
  expect(retry.disabled).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(2);
  fetcher.mockImplementationOnce(async () => Response.json({ state: 'ok', comments: [{ ...comment, id: 'c2' }] }));
  await click('Try again');
  expect(String(fetcher.mock.calls[2]![0])).toContain('cursor=next-ticket');
  expect(container.querySelectorAll('strong')).toHaveLength(2);
});
it('expands long text locally without spending a new API request', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ ...page, comments: [{ ...comment, text: 'A long comment '.repeat(60) }] }));
  vi.stubGlobal('fetch', fetcher);
  await click('Show comments'); await click('Read more'); await click('Show less');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('seeks to valid comment and reply timecodes in place, including adjacent timecodes', async () => {
  const fetcher = vi.fn<typeof fetch>(async input => Response.json(String(input).includes('cursor=reply-ticket')
    ? { state: 'ok', comments: [{ ...comment, id: 'r1', text: '0:42 reply', repliesCursor: undefined, replyCount: 0 }] }
    : { ...page, comments: [{ ...comment,
      text: "5:09:07～5:09:38\n2:56 voice\nhttps://example.com?t=3:45\nHTTPS://example.com/#t=3:45\n//example.com/#t=4:56\n#t=5:43\nhttps://example.com/#t='3:45'\n#t='3:45'\n?_t=3:45\n?start.time=3:45\n?t%5B0%5D=3:45\n90:00 invalid\n12:80 invalid\n12:30PM\n1:23abc",
    }] }));
  vi.stubGlobal('fetch', fetcher);
  const seeks: number[] = [];
  const onSeek = (event: Event) => seeks.push((event as CustomEvent<{ seconds: number }>).detail.seconds);
  window.addEventListener('tsubaki:seek', onSeek);
  try {
    await click('Show comments');
    expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(['5:09:07', '5:09:38', '2:56']);
    const spaceAtWindow = vi.fn();
    window.addEventListener('keydown', spaceAtWindow);
    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    container.querySelector('p button')!.dispatchEvent(space);
    expect(spaceAtWindow).not.toHaveBeenCalled();
    expect(space.defaultPrevented).toBe(false);
    window.removeEventListener('keydown', spaceAtWindow);
    await click('5:09:07');
    await click('5:09:38');
    await click('2:56');
    await click('View 2 replies');
    await click('0:42');
    expect(seeks).toEqual([18547, 18578, 176, 42]);
    expect(container.textContent).toContain('https://example.com?t=3:45');
    expect(container.textContent).toContain("https://example.com/#t='3:45'");
    expect(container.textContent).toContain("#t='3:45'");
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally {
    window.removeEventListener('tsubaki:seek', onSeek);
  }
});

it('leaves malformed, signed, fractional, time-of-day and query-assignment times plain', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ state: 'ok', comments: [{ ...comment,
    text: '1:2:34 malformed\n-1:23 signed\n1:23.456 fractional\n12:30 PM\n9:15 p.m.\n'
      + 'https://example.com?t="3:45"\n?t="3:45"\nt=3:45&mode=clip\n1:23-2:34 range, ends at 4:56.',
  }] }));
  vi.stubGlobal('fetch', fetcher);
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(['1:23', '2:34', '4:56']);
});

it('protects whole reference values and larger numeric expressions', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ state: 'ok', comments: [{ ...comment,
    text: 'https://example.com?range="1:23-2:34"\n?range="1:23,2:34"\nt="1:23,2:34"\n'
      + '2026-09-25T12:30:00+09:00\n2026-09-25T12:30:00-04:00\n0.1:23\n1:23.4:56\n12:30  PM\n12:30\t PM\n'
      // A sign after a space is ambiguous, so only an unspaced range keeps both ends.
      + '1:23 -2:34 spaced\nhttps://example.com?range="1:23-2:34" 5:55 next\n6:01,6:02 list',
  }] }));
  vi.stubGlobal('fetch', fetcher);
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(['1:23', '5:55', '6:01', '6:02']);
});

it('protects quoted values after other parameters and under numeric or non-ASCII names', async () => {
  const values = ['t="1:23,2:34"', '0="1:23,2:34"', '開始="1:23,2:34"', 't=“1:23,2:34 3:45”', "t='1:23-2:34'",
    // An `=` or quote inside a finished value, a quote after a prefix, `==`, an empty name.
    'token="YWI="', "token='YWI='", 't="a=\'b"', "t=“a='”", 't=prefix"1:23,2:34"', 't=="1:23,2:34"', '="1:23,2:34"',
    'filter=eq("1:23")'];
  const prefixes = ['https://example.com?', '?', '?mode=clip&', 'https://example.com?mode=clip&', 'mode=clip&', 'a=1;'];
  const lines = prefixes.flatMap(prefix => values.map(value => `${prefix}${value} 4:56 next`));
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ state: 'ok', comments: [{ ...comment,
    // An unterminated quoted value stays protected to the end of its line only.
    text: [...lines, '?mode=clip&t="1:23,2:34', '4:56 next line', '?q="a=" 5:55 next 6:06 later', '0:00=OP'].join('\n'),
  }] }));
  vi.stubGlobal('fetch', fetcher);
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent))
    .toEqual([...Array(lines.length + 1).fill('4:56'), '5:55', '6:06', '0:00']);
});

it('handles enclosing quotes, in-word apostrophes and CJK punctuation around query values', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ state: 'ok', comments: [{ ...comment,
    text: [
      // A quoted assignment stays protected; a quoted phrase or timestamp does not.
      '"t=3:45" 1:01', "'t=3:45' 1:02", '“t=3:45” 1:03', 'He wrote "t=3:45" at 1:04',
      '"https://example.com?t=\'1:23 2:34\'" 1:05', '"great at 1:06" 1:07', 'go to "1:08" then "1:09"',
      // An apostrophe inside a word is not a quote, in a value or in prose.
      "?author=O'Brien 2:01 next", "q=don't 2:02 next", "?name=John's 2:03 next", '2:04 next line',
      '?name=O’Brien 2:05', "don't miss 2:06, l'amour 2:07, O'Brien at 2:08", "t='1:23 2:34' 2:09",
      // CJK punctuation ends a finished value, but not inside its quotes.
      't="1:23"。3:01 次', 't="1:23"、3:02 次', 't=“1:23”，3:03 次', 'パラメータは「t="1:23"」。3:04で説明',
      '?q="abc。1:23、2:34" 3:05',
    ].join('\n'),
  }] }));
  vi.stubGlobal('fetch', fetcher);
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual([
    '1:01', '1:02', '1:03', '1:04', '1:05', '1:06', '1:07', '1:08', '1:09',
    '2:01', '2:02', '2:03', '2:04', '2:05', '2:06', '2:07', '2:08', '2:09',
    '3:01', '3:02', '3:03', '3:04', '3:05',
  ]);
});

it('keeps quote style and enclosing quotes from changing what a query value protects', async () => {
  // A prefixed value protects its inner times whatever its delimiter.
  const values = ["t=prefix'1:23 2:34'", "t=prefix'1:23,2:34'", "t=prefix'abc 1:23'", "t=prefix'don't 1:23'",
    't=prefix"1:23 2:34"', 't=prefix"1:23,2:34"', 't=prefix“1:23 2:34”', 't=prefix‘1:23,2:34’'];
  const prefixes = ['https://example.com?', '?', '?mode=clip&', 'https://example.com?mode=clip&', 'mode=clip&', 'a=1;', ''];
  const lines = prefixes.flatMap(prefix => values.map(value => `${prefix}${value} 4:56 next`));
  // Wrapping an assignment that contains an apostrophe in quotes keeps the time after it.
  const quotes: Record<string, string> = { "'": "'", '"': '"', '“': '”', '‘': '’' };
  const wrapped = ["q=don't", "author=O'Brien", "name=John's", "?name=O'Brien", 'name=O’Brien'].flatMap(assignment =>
    Object.entries(quotes).flatMap(([open, close]) => [' ', '。', '、'].map(after => `${open}${assignment}${close}${after}4:56 next`)));
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ state: 'ok', comments: [{ ...comment,
    text: [...lines, ...wrapped, "He wrote 'q=don't' at 4:56", "'name=O'Brien' 4:56\r", '5:55 next line',
      // A later opening quote or a quoted phrase without `=` does not pair with an apostrophe.
      "q=don't 6:01 then 'quoted' 6:02", "it's 6:03, O'Brien's 'take' 6:04"].join('\n'),
  }] }));
  vi.stubGlobal('fetch', fetcher);
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual([
    ...Array(lines.length + wrapped.length + 2).fill('4:56'), '5:55', '6:01', '6:02', '6:03', '6:04',
  ]);
});

it('closes an in-word quote after `=` only with a later quote that can end its value', async () => {
  // Another quotation, however it starts, another value's quote or a contraction does not end it.
  const later = ["'quoted'", "'1st'", "'(intro)'", "'…'", "'#tag'", "' x '", 'other="\'"', "other=“'”", "it's"]
    .map(phrase => `q=don't 4:56 then ${phrase} 5:55`);
  // A closing quote followed by a word character, or none after a quote next to a
  // digit, leaves the value protected to the line end.
  const malformed = ['', '?', 'https://x?'].flatMap(prefix => ["t='1:23 2:34'x", "t=prefix'1:23 2:34'x", "t=prefix'abc 1:23'x",
    "t=prefix'1:23 2:34", 't=‘1:23 2:34’x', 't=prefix‘1:23 2:34’x', 't=prefix‘abc 1:23’x']
    .map(value => `${prefix}${value} 4:56\r\n5:55 next`));
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ state: 'ok', comments: [{ ...comment,
    text: [...later, "q=don't 6:01 then ' 1:23 ' 6:02", ...malformed, "?q=don't&t='1:23' 7:01", "don't 7:02 the players' 7:03",
      // Policy: a later possessive closes the value; two contractions read as prose.
      "q=don't 8:01 the players' 8:02", "q=don't 8:03 it's 8:04"].join('\n'),
  }] }));
  vi.stubGlobal('fetch', fetcher);
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual([
    ...later.flatMap(() => ['4:56', '5:55']), '6:01', '1:23', '6:02', ...malformed.map(() => '5:55'), '7:01', '7:02', '7:03',
    '8:02', '8:03', '8:04',
  ]);
});

// R8-1: only the last character inside the value changes. Punctuation and
// whitespace must not expose its time or consume the separate outside time.
const quotedEndings = ['abc 1:23', 'abc 1:23.', 'abc 1:23 ', 'abc (1:23)', 'abc 1:23。', 'abc 1:23\t'];
const quotePairs = [["'", "'"], ['"', '"'], ['“', '”'], ['‘', '’']];
it.each(['', '?', 'https://x?'].flatMap(prefix => quotePairs.flatMap(([open, close]) =>
  quotedEndings.map(value => `${prefix}t=prefix${open}${value}${close} 4:56`))))
('keeps the complete quoted value plain: %s', async text => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [{ ...comment, text }] })));
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(['4:56']);
});

// R8-2: a later assignment owns its quote, regardless of the earlier
// contraction, separator, value prefix or quote style.
it.each(['', '?', 'https://x?'].flatMap(prefix => ["q=don't", "name=O'Brien"].flatMap(first =>
  ['&', ';', ' '].flatMap(separator => ['', 'prefix'].flatMap(valuePrefix => quotePairs.map(([open, close]) =>
    `${prefix}${first}${separator}t=${valuePrefix}${open}1:23 2:34${close} 4:56\r\n5:55`))))))
('keeps a later value separate from a pending apostrophe: %s', async text => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [{ ...comment, text }] })));
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(['4:56', '5:55']);
});

it.each([
  ["t=prefix'abc 1:23 def'x 4:56", ['1:23', '4:56']],
  ["q=don't 1:23 it's 4:56", ['1:23', '4:56']],
  ["q=don't 1:23 then ' x ' 4:56", ['1:23', '4:56']],
  ["q=don't 1:23 then ' 2:34 ' 4:56", ['1:23', '2:34', '4:56']],
  ["q=don't 1:23 then '(intro)' 4:56", ['1:23', '4:56']],
  ["q=don't 1:23 then /'intro' 4:56", ['1:23', '4:56']],
  ["q=don't 1:23 then 「'intro'」 4:56", ['1:23', '4:56']],
  ["t=prefix'abc 1:23 ' 4:56 then 'intro' 5:55", ['4:56', '5:55']],
  ["q=don't 1:23 other=prefix'abc 2:34.' 4:56", ['1:23', '4:56']],
] as const)('preserves the quote/prose policy: %s', async (text, expected) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [{ ...comment, text }] })));
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(expected);
});

// R9-1: a phrase's introducer must not change ownership of its quotation.
const introducedPhrases = ['intro', '(intro)', '…', ' x ', ' 2:34 ', '1:23'];
it.each(["q=don't", "?name=O'Brien"].flatMap(first =>
  ['', '/', '「', 'note:', '注：', 'label/', 'word('].flatMap(introducer =>
    introducedPhrases.map(phrase => ({ text: `${first} 4:56 then ${introducer}'${phrase}' 5:55`,
      expected: ['4:56', ...(phrase.includes('2:34') ? ['2:34'] : phrase === '1:23' ? ['1:23'] : []), '5:55'] })))))
('keeps an introduced quotation separate: $text', async ({ text, expected }) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [{ ...comment, text }] })));
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(expected);
});

// R9-2: later phrases and assignment values cannot donate a delimiter to the
// first value. The equivalent straight/curly first values remain controls.
it.each(['', '?', 'https://x?'].flatMap(prefix => quotePairs.flatMap(([open, close]) =>
  ['abc 1:23 ', 'abc 1:23。', 'abc 1:23.', 'abc (1:23)'].flatMap(value =>
    ["then '(intro)'", "then ' x '", "then '…'", 'other="\'"', "other=“'”"].map(later =>
      `${prefix}t=prefix${open}${value}${close} 4:56 ${later} 5:55`)))))
('keeps later delimiters out of a completed value: %s', async text => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [{ ...comment, text }] })));
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(['4:56', '5:55']);
});

it.each([
  ["q=don't 4:56 then 'q=don't' 5:55", ['4:56', '5:55']],
  ["q=don't 4:56 then note:'q=don't' 5:55", ['4:56', '5:55']],
  ["q=don't 4:56 then 'literal \" quote at 2:34' 5:55", ['4:56', '2:34', '5:55']],
  ["q=don't 4:56 then ' q=don't ' 5:55", ['4:56', '5:55']],
  ["t=prefix'abc 1:23 ' 4:56 other=prefix'def 2:34 ' 5:55", ['4:56', '5:55']],
] as const)('retains ownership inside a separate quotation: %s', async (text, expected) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [{ ...comment, text }] })));
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(expected);
});

// R10-1: appending a quotation cannot turn a completed value's closer into
// an opener, including when another parameter or punctuation touches it.
it.each(['', '?', 'https://x?'].flatMap(prefix => quotePairs.flatMap(([open, close]) =>
  ['abc 1:23.', 'abc (1:23)', 'abc 1:23 ', 'abc 1:23。'].flatMap(value =>
    ['&mode=clip', ';mode=clip', ')', ','].flatMap(trailer =>
      ["'intro'", "'(intro)'", "' x '", '“intro”'].map(phrase =>
        `${prefix}t=prefix${open}${value}${close}${trailer} 4:56 then ${phrase} 5:55`))))))
('retains a value closer before adjacent syntax: %s', async text => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [{ ...comment, text }] })));
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(['4:56', '5:55']);
});

it.each(['', '?', 'https://x?'].flatMap(prefix => ['abc 1:23.', 'abc (1:23)', 'abc 1:23 ', 'abc 1:23。']
  .flatMap(value => ["'intro'", "'(intro)'", "' x '", '“intro”'].map(phrase =>
    `${prefix}t=prefix'${value}'x 4:56 then ${phrase} 5:55\r\n6:06`))))
('retains malformed-closer line protection before a later phrase: %s', async text => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [{ ...comment, text }] })));
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(['6:06']);
});

// R10-2: enclosing ownership covers the entire phrase, not just an assignment
// immediately following padding. Other quote styles and boundary types control it.
it.each(["q=don't", "author=O'Brien", "name=John's"].flatMap(assignment =>
  ['', 'literal ', 'a few words ', 'token-42 '].flatMap(before => quotePairs.flatMap(([open, close]) =>
    [' ', '。', '、'].map(after => `q=don't 4:56 then ${open} ${before}${assignment} ${close}${after}5:55`)))))
('retains the enclosing quotation around inner assignment prose: %s', async text => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [{ ...comment, text }] })));
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(['4:56', '5:55']);
});

// Mixed styles can supply two competing ownership interpretations. The
// conservative policy retains already-opened segments; it does not promote a
// possible containing single phrase by borrowing a later assignment's quote.
it.each([
  { text: "q=don't 4:56 then 'literal \" quote' other=\"value\" 5:55", expected: [] },
  { text: "q=don't 4:56 then ' literal \" quote ' other=\"value\" 5:55", expected: [] },
  { text: "q=don't 4:56 then ' literal “ quote ' other=“value” 5:55", expected: ['5:55'] },
  { text: "q=don't 4:56 then ' literal ‘ quote ' other=‘value’ 5:55", expected: ['5:55'] },
])('keeps conservative ownership in ambiguous mixed-style text: $text', async ({ text, expected }) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [{ ...comment, text }] })));
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(expected);
});

// Explicit ambiguity policy: a multiword assigned value keeps its closer.
// These bytes can mean two completed values, so preferring an enclosing prose
// quotation would also expose times in the retained two-value control above.
// Distinct outer quote styles make enclosure ownership unambiguous.
it.each(["q=don't", "author=O'Brien", "name=John's"].flatMap(assignment =>
  ['more words', '1:23 more words', 'words 1:23'].flatMap(after => quotePairs.map(([open, close]) => ({
    text: `q=don't 4:56 then ${open} literal ${assignment} ${after} ${close} 5:55`,
    expected: open === "'" ? ['5:55'] : ['4:56', '5:55'],
  })))))('keeps separate-value precedence in ambiguous multiword text: $text', async ({ text, expected }) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [{ ...comment, text }] })));
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(expected);
});

it.each([
  "t=prefix'abc 1:23 ' 4:56 then “literal ' x “ y at 2:34” 5:55",
  "t=prefix'abc 1:23 ' 4:56 then ‘literal ' x ‘ y at 2:34’ 5:55",
])('retains already-owned other-style phrases: %s', async text => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [{ ...comment, text }] })));
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(['4:56', '2:34', '5:55']);
});

it.each([
  { text: "t=prefix'abc 1:23 ' 4:56 then \"literal ' x a=b\" 5:55", expected: ['4:56', '5:55'] },
  { text: "t=prefix'abc 1:23 ' 4:56 then “literal ' x a=“b” 5:55", expected: ['4:56', '5:55'] },
  { text: "t=prefix'abc 1:23 ' 4:56 then ‘literal ' x a=‘b’ 5:55", expected: ['4:56', '5:55'] },
  { text: "t=prefix'abc 1:23.'(4:56) then “literal' x “ y at 2:34” 5:55", expected: ['4:56', '2:34', '5:55'] },
  { text: "t=prefix'abc 1:23.'x 4:56 then “literal' x “ y at 2:34” 5:55\r\n6:06", expected: ['6:06'] },
])('does not release owned apostrophes from later phrases: $text', async ({ text, expected }) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ok', comments: [{ ...comment, text }] })));
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(expected);
});

it('scans query-like tokens in one linear pass', () => {
  const dense = 'a='.repeat(50_000);
  const started = performance.now();
  expect(queryTokenSpans(dense)).toEqual([{ start: 0, end: dense.length }]);
  // Re-scanning from every `=` would take billions of steps on this input.
  expect(performance.now() - started).toBeLessThan(500);
  // Waiting for a closing `'` must not rescan the rest of the line per apostrophe.
  const apostrophes = "x=a'b ".repeat(20_000);
  const scanned = performance.now();
  expect(queryTokenSpans(apostrophes)).toHaveLength(20_000);
  expect(performance.now() - scanned).toBeLessThan(500);
  expect(queryTokenSpans('0:00=OP ?t="1:23 2:34" 4:56')).toEqual([{ start: 2, end: 7 }, { start: 8, end: 22 }]);
});

it('leaves a cut-off decimal or time-of-day suffix plain', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ state: 'ok', comments: [
    { ...comment, id: 'a', text: '0:42 intro, ends 1:23.', truncated: true },
    { ...comment, id: 'b', text: '0:42 intro, starts 12:30 P', truncated: true },
  ] }));
  vi.stubGlobal('fetch', fetcher);
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(['0:42', '0:42']);
});

it('expands a collapsed comment when keyboard focus reaches one of its timecodes', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ state: 'ok', comments: [{ ...comment,
    text: Array.from({ length: 10 }, (_, i) => `${i}:00 chapter ${i}`).join('\n'),
  }] }));
  vi.stubGlobal('fetch', fetcher);
  await click('Show comments');
  const toggle = [...container.querySelectorAll('button')].find(b => b.getAttribute('aria-controls') === container.querySelector('p')!.id)!;
  const collapsedClass = container.querySelector('p')!.className;
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  const hidden = container.querySelectorAll<HTMLButtonElement>('p button')[9]!;
  await act(async () => { hidden.focus(); });
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(container.querySelector('p')!.className).not.toBe(collapsedClass);
  expect(document.activeElement).toBe(hidden);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('leaves a possibly cut-off timecode plain while keeping earlier timecodes clickable', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ state: 'ok', comments: [{ ...comment,
    text: '2:56 start ' + 'x'.repeat(985) + ' 5:09', truncated: true,
  }] }));
  vi.stubGlobal('fetch', fetcher);
  await click('Show comments');
  expect([...container.querySelectorAll('p button')].map(button => button.textContent)).toEqual(['2:56']);
  expect(container.textContent).toContain('5:09…');
});

it('recovers a later reply page after contention without reloading its parent', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(page)); vi.stubGlobal('fetch', fetcher);
  await click('Show comments');
  fetcher.mockImplementationOnce(async () => Response.json({ state: 'ok', comments: [{ ...comment, id: 'r1', repliesCursor: undefined, replyCount: 0 }], nextCursor: 'reply-next' }));
  await click('View 2 replies');
  fetcher.mockImplementationOnce(async () => Response.json({ state: 'limited', comments: [] }, { status: 429, headers: { 'Retry-After': '2' } }));
  await click('Load more');
  await act(async () => vi.advanceTimersByTime(2000));
  expect(fetcher).toHaveBeenCalledTimes(3);
  fetcher.mockImplementationOnce(async () => Response.json({ state: 'ok', comments: [{ ...comment, id: 'r2', repliesCursor: undefined, replyCount: 0 }] }));
  await click('Try again');
  expect(String(fetcher.mock.calls[3]![0])).toContain('cursor=reply-next');
  expect(container.querySelectorAll('strong')).toHaveLength(3);
});
