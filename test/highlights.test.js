import test from 'node:test';
import assert from 'node:assert/strict';
import { POST, GET as saveLink } from '../api/save.js';
import { GET as getHighlights } from '../api/highlights.js';

const key = 'test-reader-key';
const inbox = 'https://reader-inbox.test';
const redisOrigin = 'https://redis.test';
const articleUrl = 'https://example.test/story';
const articleHtml =
  '<html lang="en"><head>' +
  '<title>One story | Example</title>' +
  '<meta property="og:title" content="One story">' +
  '<meta property="og:site_name" content="Example Journal">' +
  '<meta name="author" content="By Jane Doe">' +
  '<meta property="article:published_time" content="2026-12-03T18:45:00Z">' +
  '</head><body><article><h1>One story</h1><p>' +
  'An article for the existing EPUB pipeline. '.repeat(12) +
  '</p></article></body></html>';
const jsonLdUrl = 'https://blog.example.test/essay';
const jsonLdHtml =
  '<html><head><script type="application/ld+json">' +
  JSON.stringify({
    '@type': 'BlogPosting',
    headline: 'Thinking in Ink',
    author: { '@type': 'Person', name: 'Alan Kay' },
    publisher: { '@type': 'Organization', name: 'Ink Notes' },
    datePublished: '2026-11-20T09:00:00Z',
  }) +
  '</script></head><body><p>Short note</p></body></html>';
const blockedUrl = 'https://paywalled.example.test/secret';
const xUrl = 'https://x.com/paulg/status/1234567890?s=20&t=abc';

process.env.READER_KEY = key;
process.env.KV_REST_API_URL = redisOrigin;
process.env.KV_REST_API_TOKEN = 'test-redis-token';

function post(body, bearer = key) {
  return POST(new Request(`${inbox}/api/save`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

function feed(password = key) {
  return getHighlights(new Request(`${inbox}/api/highlights`, {
    headers: { Authorization: `Basic ${Buffer.from(`reader:${password}`).toString('base64')}` },
  }));
}

async function records() {
  const response = await feed();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/x-ndjson/);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const body = await response.text();
  assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(body)));
  assert.ok(body.endsWith('\n'));
  return body.trim() ? body.trimEnd().split('\n').map(JSON.parse) : [];
}

// Exercise the actual Upstash SDK contract without reaching a deployed inbox.
function mockUpstash(t) {
  const clips = new Map();
  const encoded = (value) => Buffer.from(String(value)).toString('base64');
  const byAge = () => [...clips.entries()].sort((a, b) => a[1] - b[1]);
  return t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === articleUrl) return new Response(articleHtml, { headers: { 'Content-Type': 'text/html' } });
    if (url === jsonLdUrl) return new Response(jsonLdHtml, { headers: { 'Content-Type': 'text/html' } });
    if (url === blockedUrl || url === `https://r.jina.ai/${blockedUrl}`) return new Response('forbidden', { status: 403 });
    if (url === 'https://api.fxtwitter.com/status/1234567890') {
      return Response.json({
        tweet: {
          text: 'Write like you talk.',
          created_at: 'Thu Dec 03 12:00:00 +0000 2026',
          author: { name: 'Paul Graham', screen_name: 'paulg' },
        },
      });
    }

    const commands = JSON.parse(options.body);
    if (url === `${redisOrigin}/multi-exec`) {
      const [[add, set, mode, score, member], trim] = commands;
      assert.deepEqual([add, set, mode], ['zadd', 'reader:highlights', 'nx']);
      assert.deepEqual(trim, ['zremrangebyrank', set, 0, -301]);
      const inserted = clips.has(member) ? 0 : 1;
      if (inserted) clips.set(member, score);
      const discard = Math.max(0, clips.size - 300);
      for (const [oldest] of byAge().slice(0, discard)) clips.delete(oldest);
      return Response.json([{ result: inserted }, { result: discard }]);
    }
    if (url === `${redisOrigin}/pipeline`) {
      if (commands[0][0] === 'zcard') {
        assert.deepEqual(commands, [['zcard', 'reader:index']]);
        return Response.json([{ result: 1 }]);
      }
      assert.deepEqual(commands.map(([command]) => command), ['set', 'set', 'zadd']);
      return Response.json([{ result: encoded('OK') }, { result: encoded('OK') }, { result: 1 }]);
    }
    assert.equal(url, redisOrigin);
    assert.deepEqual(commands, ['zrange', 'reader:highlights', -300, -1, 'withscores']);
    return Response.json({ result: byAge().flatMap(([member, score]) => [encoded(member), encoded(score)]) });
  });
}

test('highlight writes and reads require the existing Reader Inbox key', async (t) => {
  const fetch = mockUpstash(t);
  assert.equal((await post({ input: 'Private text' }, 'wrong-key')).status, 401);
  assert.equal((await feed('wrong-key')).status, 401);
  assert.equal(fetch.mock.callCount(), 0);
});

test('text shares round-trip UTF-8, enriched source metadata and tags as NDJSON rows', async (t) => {
  mockUpstash(t);
  assert.equal(await (await feed()).text(), '\n');
  let now = 1700000000000;
  t.mock.method(Date, 'now', () => now);

  const quote = 'Café ☕\nA selection mentioning https://example.test/story';
  const first = await (await post({ input: `  ${quote}  ` })).json();
  assert.equal(first.ok, true);
  assert.match(first.id, /^[0-9a-f]{24}$/);

  now += 100;
  const explicit = { text: articleUrl, url: `${articleUrl}?utm_source=test`, title: 'Source page', tags: ['web', 'ideas'] };
  const second = await (await post(explicit)).json();
  assert.equal(second.ok, true);
  assert.equal(second.author, 'Jane Doe');
  assert.equal(second.site, 'Example Journal');
  assert.equal(second.published, '2026-12-03');
  assert.equal(second.url, articleUrl);

  now += 100;
  const repeat = await (await post({ ...explicit, tags: ['ideas', 'web', 'ideas'] })).json();
  assert.equal(repeat.id, second.id);

  assert.deepEqual(await records(), [
    { id: first.id, text: quote, url: '', title: '', author: '', site: '', published: '', tags: [], savedAt: 1700000000000 },
    {
      id: second.id,
      text: articleUrl,
      url: articleUrl,
      title: 'Source page',
      author: 'Jane Doe',
      site: 'Example Journal',
      published: '2026-12-03',
      tags: ['ideas', 'web'],
      savedAt: 1700000000100,
    },
  ]);
});

test('pulls metadata from trailing source URL, JSON-LD, X posts, and falls back when blocked', async (t) => {
  mockUpstash(t);
  let now = 1700000001000;
  t.mock.method(Date, 'now', () => now);

  const withTrailingUrl = await (await post({ input: `The best way to predict the future.\n\n${jsonLdUrl}` })).json();
  assert.equal(withTrailingUrl.ok, true);
  assert.equal(withTrailingUrl.title, 'Thinking in Ink');
  assert.equal(withTrailingUrl.author, 'Alan Kay');
  assert.equal(withTrailingUrl.site, 'Ink Notes');
  assert.equal(withTrailingUrl.published, '2026-11-20');
  assert.equal(withTrailingUrl.url, jsonLdUrl);
  assert.match(withTrailingUrl.message, /Thinking in Ink/);

  now += 100;
  const xClip = await (await post({ text: 'Write like you talk.', url: xUrl })).json();
  assert.equal(xClip.ok, true);
  assert.equal(xClip.url, 'https://x.com/paulg/status/1234567890');
  assert.equal(xClip.author, 'Paul Graham (@paulg)');
  assert.equal(xClip.site, 'X');
  assert.equal(xClip.published, '2026-12-03');

  now += 100;
  const fallback = await (await post({ text: 'Paywalled quote', url: blockedUrl })).json();
  assert.equal(fallback.ok, true);
  assert.equal(fallback.url, blockedUrl);
  assert.equal(fallback.site, 'paywalled.example.test');
  assert.equal(fallback.title, '');

  const rows = await records();
  assert.equal(rows[0].text, 'The best way to predict the future.');
  assert.equal(rows[0].url, jsonLdUrl);
  assert.equal(rows[1].site, 'X');
  assert.equal(rows[2].site, 'paywalled.example.test');
});

test('validates UTF-8 limits and metadata before storing', async (t) => {
  const fetch = mockUpstash(t);
  for (const invalid of [
    { input: ' \t\n' },
    { input: { text: 'wrong type' } },
    { text: '🌍'.repeat(751) },
    { text: 'selection', url: 'file:///path' },
    { text: 'selection', title: 'é'.repeat(81) },
    { text: 'selection', tags: 'wrong' },
    { text: 'selection', tags: ['é'.repeat(25)] },
  ]) {
    const response = await post(invalid);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).ok, false);
  }
  assert.equal(fetch.mock.callCount(), 0);
  const accepted = await post({ text: '🌍'.repeat(750) });
  assert.equal(accepted.status, 200);
  assert.equal((await records())[0].text.length, 1500);
});

test('standalone URL shares and legacy mixed URL payloads still save EPUBs', async (t) => {
  mockUpstash(t);
  const newShare = await (await post({ input: `\n${articleUrl}\n` })).json();
  assert.equal(newShare.ok, true);
  assert.equal(newShare.url, articleUrl);
  assert.ok(newShare.size > 0);
  const legacy = await (await post({ url: `Read this ${articleUrl}`, html: articleHtml })).json();
  assert.equal(legacy.id, newShare.id);
  const safari = await (await post({ text: ' ', url: articleUrl, title: 'One story' })).json();
  assert.equal(safari.id, newShare.id);
  const legacyGet = await saveLink(new Request(`${inbox}/api/save?k=${key}&url=${encodeURIComponent(articleUrl)}`));
  assert.equal((await legacyGet.json()).id, newShare.id);
  assert.deepEqual(await records(), []);
});

test('form bookmarks with DOM metadata skip redundant source fetches', async (t) => {
  const fetch = mockUpstash(t);
  const response = await POST(new Request(`${inbox}/api/save?k=${key}`, {
    method: 'POST',
    body: new URLSearchParams({
      text: 'Selection on a website',
      url: articleUrl,
      title: 'One story',
      site: 'Example Journal',
      author: 'Jane Doe',
      published: '2026-12-03T12:00:00Z',
    }),
  }));
  assert.match(response.headers.get('content-type'), /^text\/html/);
  assert.match(await response.text(), /Saved web clip from &quot;One story&quot;/);
  assert.equal(fetch.mock.callCount(), 1);
  const [first] = await records();
  assert.equal(first.url, articleUrl);
  assert.equal(first.title, 'One story');
  assert.equal(first.site, 'Example Journal');
  assert.equal(first.author, 'Jane Doe');
  assert.equal(first.published, '2026-12-03');
});
