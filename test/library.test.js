import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { POST as save } from '../api/save.js';
import { GET as clips } from '../api/highlights.js';
import { GET as library, PUT } from '../api/library.js';
import { GET as epub, POST as upload } from '../api/epub.js';
import { GET as articles } from '../api/articles.js';
import { saveArticle } from '../lib/store.js';
import { splitPassage } from '../lib/highlight.js';

const inbox = 'https://reader-inbox.test';
const auth = { Authorization: 'Bearer test-reader-key' };
process.env.READER_KEY = 'test-reader-key';
process.env.KV_REST_API_URL = 'https://redis.test';
process.env.KV_REST_API_TOKEN = 'test-redis-token';

// A tiny Redis behind the real Upstash client, plus a canned answer from the vision model.
function mockServices(t) {
  const zsets = {};
  const hashes = {};
  const strings = {};
  const run = ([name, key, ...args]) => {
    const zset = (zsets[key] ??= new Map());
    const hash = (hashes[key] ??= new Map());
    const sorted = () => [...zset.entries()].sort((a, b) => a[1] - b[1]);
    switch (name) {
      case 'zadd': {
        const nx = args[0] === 'nx';
        const [score, member] = args.slice(nx ? 1 : 0);
        if (nx && zset.has(member)) return 0;
        zset.set(member, score);
        return 1;
      }
      case 'zrem': return args.filter((member) => zset.delete(member)).length;
      case 'zcard': return zset.size;
      case 'zcount': return [...zset.values()].filter((score) => score >= args[0]).length;
      case 'zremrangebyrank': return 0;
      case 'zrange': {
        if (args.includes('byscore')) {
          return sorted().reverse().filter(([, score]) => score >= args[1]).map(([member]) => member);
        }
        const [start, stop] = args.map(Number);
        const rows = (args.includes('rev') ? sorted().reverse() : sorted()).slice(start, stop + 1 || undefined);
        return args.includes('withscores') ? rows.flatMap(([m, s]) => [m, String(s)]) : rows.map(([m]) => m);
      }
      case 'set': strings[key] = args[0]; return 'OK';
      case 'get': return strings[key] ?? null;
      case 'del': return [key, ...args].filter((k) => delete strings[k]).length;
      case 'mget': return [key, ...args].map((k) => strings[k] ?? null);
      case 'hset': hash.set(args[0], args[1]); return 1;
      case 'hget': return hash.get(args[0]) ?? null;
      case 'hdel': return hash.delete(args[0]) ? 1 : 0;
      case 'hvals': return [...hash.values()];
      default: throw new Error(`unexpected command ${name}`);
    }
  };
  const encode = (value) =>
    Array.isArray(value) ? value.map(encode) : typeof value === 'string' ? Buffer.from(value).toString('base64') : value;
  const vision = { page: {}, request: null };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    if (String(url).startsWith('https://ai-gateway.vercel.sh/')) {
      vision.request = { headers: options.headers, body };
      const page = { text: '', book: '', author: '', guess: '', page: '', ...vision.page };
      return Response.json({ choices: [{ message: { content: JSON.stringify(page) } }] });
    }
    const many = Array.isArray(body[0]);
    if (!many) return Response.json({ result: encode(run(body)) });
    return Response.json(body.map((command) => ({ result: encode(run(command)) })));
  });
  return vision;
}

const photo = await sharp({ create: { width: 60, height: 80, channels: 3, background: '#fff' } }).jpeg().toBuffer();

async function sendPhoto() {
  const response = await save(new Request(`${inbox}/api/save`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'image/jpeg', 'x-vercel-oidc-token': 'oidc' },
    body: photo,
  }));
  return { status: response.status, ...(await response.json()) };
}

const nameBook = async (clip, book) =>
  (await save(new Request(`${inbox}/api/save`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ clip, book }),
  }))).json();

async function feed() {
  const body = await (await clips(new Request(`${inbox}/api/highlights`, { headers: auth }))).text();
  return body.trim() ? body.trim().split('\n').map(JSON.parse) : [];
}

const put = (body) => PUT(new Request(`${inbox}/api/library`, { method: 'PUT', headers: auth, body: JSON.stringify(body) }));
const get = (query = '') => library(new Request(`${inbox}/api/library${query}`, { headers: auth }));

test('a photo of a book page becomes a web clip that names the book and the page', async (t) => {
  const vision = mockServices(t);
  vision.page = { text: 'I went to the woods.', book: 'Walden', author: 'Henry David Thoreau', page: '112' };
  const saved = await sendPhoto();
  assert.equal(saved.message, 'Saved "I went to the woods.…" from Walden');
  assert.equal('clip' in saved, false);
  assert.equal(vision.request.headers.Authorization, 'Bearer oidc');
  const [clip] = await feed();
  assert.deepEqual([clip.text, clip.title, clip.author, clip.site, clip.tags],
    ['I went to the woods.', 'Walden', 'Henry David Thoreau', 'p. 112', ['book']]);
});

test('a photo that does not show the book asks for it, then keeps the same clips', async (t) => {
  const vision = mockServices(t);
  let now = 1700000000000;
  t.mock.method(Date, 'now', () => now++);
  const long = Array.from({ length: 90 }, (_, i) => `Sentence number ${i} of a very long page.`).join(' ');
  vision.page = { text: long, guess: 'A Chapter' };
  const saved = await sendPhoto();
  assert.equal(saved.guess, 'A Chapter');
  const before = await feed();
  assert.equal(before.length, 2);
  // Newest first on the reader, so the page still starts at the top.
  assert.equal(`${before[1].text} ${before[0].text}`, long);

  assert.equal((await nameBook(saved.clip, 'Real Book')).ok, true);
  const after = await feed();
  assert.deepEqual(after.map((c) => [c.id, c.savedAt, c.title]), before.map((c) => [c.id, c.savedAt, 'Real Book']));

  // The next unknown page most likely comes from the book just named.
  vision.page = { text: 'Another page.', guess: 'Some Header' };
  assert.equal((await sendPhoto()).guess, 'Real Book');
});

test('a photo without text saves nothing', async (t) => {
  mockServices(t);
  const saved = await sendPhoto();
  assert.equal(saved.status, 422);
  assert.deepEqual(await feed(), []);
});

test('long passages split at sentence ends and lose nothing', () => {
  const text = `${'Short one. '.repeat(400).trim()}\n\n${'x'.repeat(2999)} ${'y'.repeat(20)}`;
  const parts = splitPassage(text);
  assert.ok(parts.every((part) => Buffer.byteLength(part) <= 3000));
  assert.equal(parts.join(' ').replace(/\s+/g, ' '), text.replace(/\s+/g, ' '));
});

test('book highlights sync up, keep their first date, and export as Markdown', async (t) => {
  mockServices(t);
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const book = { book: '/Books/High Agency.epub', title: 'High Agency', author: 'George Mack' };
  assert.equal((await put({ ...book, highlights: [{ s: 1, a: 2, b: 3, t: 'Find a way.', p: 0.25 }] })).status, 200);
  now = 2000;
  await put({ ...book, highlights: [{ t: 'Find a way.', p: 0.25 }, { t: 'Second\nline', p: 0.5 }] });
  const { books } = await (await get()).json();
  assert.deepEqual(books[0].highlights, [
    { text: 'Find a way.', at: 25, savedAt: 1000 },
    { text: 'Second\nline', at: 50, savedAt: 2000 },
  ]);
  assert.equal(await (await get('?format=md')).text(),
    '# Highlights\n\n## High Agency\n\n*George Mack*\n\n> Find a way.\n>\n> — 25%\n\n> Second\n> line\n>\n> — 50%\n');

  await put({ ...book, highlights: [] });
  assert.deepEqual((await (await get()).json()).books, []);
});

test('the library needs the key', async (t) => {
  mockServices(t);
  assert.equal((await library(new Request(`${inbox}/api/library`))).status, 401);
  assert.equal((await PUT(new Request(`${inbox}/api/library`, { method: 'PUT', body: '{}' }))).status, 401);
  assert.equal((await put({ title: 'no path' })).status, 400);
});

test('a ready-made EPUB can be queued and downloaded again', async (t) => {
  mockServices(t);
  const file = Buffer.from('PK\x03\x04 pretend epub', 'latin1');
  const send = (body, query) => upload(new Request(`${inbox}/api/epub?${query}`, { method: 'POST', headers: auth, body }));
  assert.equal((await send('not a zip', 'title=x')).status, 400);
  const saved = await (await send(file, 'title=Sunday%20Mag&site=Sunday%20Mag')).json();
  assert.equal(saved.ok, true);
  const back = await epub(new Request(`${inbox}/api/epub?id=${saved.id}`, { headers: auth }));
  assert.deepEqual(Buffer.from(await back.arrayBuffer()), file);
});

test('the reader gets the newest 100 articles and Sunday Mag gets the whole week', async (t) => {
  mockServices(t);
  const day = 24 * 60 * 60 * 1000;
  const start = 1700000000000;
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const saveMany = async (name, count) => {
    for (let i = 0; i < count; i++) await saveArticle({ id: `${name}-${i}`, title: name }, Buffer.from('epub'));
  };
  const ids = async (query = '') => {
    const response = await articles(new Request(`${inbox}/api/articles${query}`, { headers: auth }));
    return (await response.json()).articles.map((a) => a.id);
  };

  await saveMany('before', 5);
  now = start + day;
  await saveMany('monday', 200);
  now = start + 5 * day;
  await saveMany('friday', 150);
  assert.equal((await ids()).length, 100);
  const week = await ids(`?since=${start + day}`);
  assert.equal(week.length, 350);
  assert.equal(week[0].startsWith('friday'), true);
  assert.equal(week.some((id) => id.startsWith('before')), false);

  // Once they are more than a week old, only the newest 300 stay.
  now = start + 13 * day;
  await saveMany('later', 1);
  assert.equal((await ids('?since=1')).length, 300);
});
