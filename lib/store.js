// Saved articles in Upstash Redis.
//
//   reader:index        sorted set, member = id, score = saved-at (ms)
//   reader:meta:<id>    JSON metadata
//   reader:epub:<id>    the EPUB, base64 (the REST API carries strings)
//   reader:highlights   sorted set of web clips, member = JSON, score = saved-at (ms)
//   reader:books        hash, book path on the reader -> its highlights, JSON
//
// Only the newest KEEP articles and everything from the last week are retained;
// the reader keeps its own copies, so the inbox is a delivery queue, not an archive.
import { Redis } from '@upstash/redis';

const KEEP = 300;
const WEEK = 7 * 24 * 60 * 60 * 1000; // Sunday Mag reads a week of saves
const HIGHLIGHTS_KEY = 'reader:highlights';
const BOOKS_KEY = 'reader:books';
// Upstash caps one request at 10MB; base64 inflates by a third.
export const MAX_EPUB_BYTES = 7 * 1024 * 1024;

let client;
function redis() {
  if (!client) {
    const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
    if (!url || !token) throw new Error('storage is not configured');
    client = new Redis({ url, token, automaticDeserialization: false });
  }
  return client;
}

export async function saveArticle(meta, epub) {
  if (epub.length > MAX_EPUB_BYTES) throw new Error('article is too large to store');
  const savedAt = Date.now();
  const record = { ...meta, savedAt };
  const r = redis();
  await r
    .pipeline()
    .set(`reader:epub:${meta.id}`, Buffer.from(epub).toString('base64'))
    .set(`reader:meta:${meta.id}`, JSON.stringify(record))
    .zadd('reader:index', { score: savedAt, member: meta.id })
    .exec();
  await prune(r);
  return record;
}

async function prune(r) {
  const count = await r.zcard('reader:index');
  if (count <= KEEP) return;
  const keep = Math.max(KEEP, await r.zcount('reader:index', Date.now() - WEEK, '+inf'));
  if (count <= keep) return;
  const old = await r.zrange('reader:index', 0, count - keep - 1);
  if (!old.length) return;
  const p = r.pipeline();
  for (const id of old) p.del(`reader:epub:${id}`, `reader:meta:${id}`);
  p.zrem('reader:index', ...old);
  await p.exec();
}

// Newest first.
export async function listArticles(limit = 100) {
  return metasOf(await redis().zrange('reader:index', 0, limit - 1, { rev: true }));
}

// Every article saved at or after a time (ms), newest first.
export async function listArticlesSince(since) {
  return metasOf(await redis().zrange('reader:index', '+inf', since, { byScore: true, rev: true }));
}

async function metasOf(ids) {
  if (!ids.length) return [];
  const metas = await redis().mget(...ids.map((id) => `reader:meta:${id}`));
  return metas.filter(Boolean).map((m) => JSON.parse(m));
}

export async function getEpub(id) {
  const b64 = await redis().get(`reader:epub:${id}`);
  return b64 ? Buffer.from(b64, 'base64') : null;
}

export async function getMeta(id) {
  const m = await redis().get(`reader:meta:${id}`);
  return m ? JSON.parse(m) : null;
}

export async function deleteArticle(id) {
  const r = redis();
  await r.pipeline().del(`reader:epub:${id}`, `reader:meta:${id}`).zrem('reader:index', id).exec();
}

export async function saveHighlight(highlight) {
  // A deterministic member makes retries idempotent. Trim within the same Redis transaction.
  await redis().multi()
    .zadd(HIGHLIGHTS_KEY, { nx: true }, { score: Date.now(), member: JSON.stringify(highlight) })
    .zremrangebyrank(HIGHLIGHTS_KEY, 0, -KEEP - 1)
    .exec();
}

// Oldest first. Redis returns alternating members and scores with WITHSCORES.
export async function listHighlights() {
  const entries = await redis().zrange(HIGHLIGHTS_KEY, -KEEP, -1, { withScores: true });
  const highlights = [];
  for (let i = 0; i < entries.length; i += 2) {
    highlights.push({ ...JSON.parse(entries[i]), savedAt: Number(entries[i + 1]) });
  }
  return highlights;
}

// Names the book of clips already saved. Ids stay the same, so a reader that
// fetched them in the meantime does not get them twice.
export async function setClipBook(ids, title) {
  const r = redis();
  const entries = await r.zrange(HIGHLIGHTS_KEY, -KEEP, -1, { withScores: true });
  const author = (await listHighlights()).findLast((clip) => clip.title === title && clip.author)?.author || '';
  const p = r.multi();
  let found = 0;
  for (let i = 0; i < entries.length; i += 2) {
    const record = JSON.parse(entries[i]);
    if (!ids.includes(record.id)) continue;
    found++;
    p.zrem(HIGHLIGHTS_KEY, entries[i]);
    p.zadd(HIGHLIGHTS_KEY, { score: Number(entries[i + 1]), member: JSON.stringify({ ...record, title, author }) });
  }
  if (found) await p.exec();
  return found;
}

// Replaces one book's highlights with what the reader has now. The reader does
// not date them, so each keeps the time it was first seen here.
export async function saveBook({ path, title, author, highlights }) {
  const r = redis();
  if (!highlights.length) {
    await r.hdel(BOOKS_KEY, path);
    return;
  }
  const previous = JSON.parse((await r.hget(BOOKS_KEY, path)) || '{}');
  const seen = new Map((previous.highlights || []).map((h) => [h.text, h.savedAt]));
  // A saved article still in the inbox knows its own source.
  const article = path.startsWith('/Articles/') ? (await listArticles(KEEP)).find((a) => a.title === title) : null;
  const now = Date.now();
  const record = {
    path,
    title,
    author: author || article?.author || previous.author || '',
    url: article?.url || previous.url || '',
    highlights: highlights.map((h) => ({ ...h, savedAt: seen.get(h.text) || now })),
  };
  await r.hset(BOOKS_KEY, { [path]: JSON.stringify(record) });
}

export async function listBooks() {
  const books = (await redis().hvals(BOOKS_KEY)) || [];
  return books.map((b) => JSON.parse(b)).sort((a, b) => a.title.localeCompare(b.title));
}
