// Everything kept while reading: highlights made on the reader, and web clips.
//
//   PUT /api/library              one book's highlights, as the reader stores them
//   GET /api/library              {books, clips}
//   GET /api/library?format=md    the same as a Markdown file (Obsidian, Notes)
import { authorized, unauthorized } from '../lib/auth.js';
import { listBooks, listHighlights, saveBook } from '../lib/store.js';

const str = (value) => (typeof value === 'string' ? value.toWellFormed().trim() : '');

export async function PUT(request) {
  if (!authorized(request)) return unauthorized();
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, message: 'Could not read the request' }, { status: 400 });
  }
  const path = str(body?.book);
  if (!path || !Array.isArray(body.highlights)) {
    return Response.json({ ok: false, message: 'Expected {book, title, highlights}' }, { status: 400 });
  }
  const highlights = body.highlights
    .map((h) => ({ text: str(h?.t), at: Math.round(Math.min(1, Math.max(0, Number(h?.p) || 0)) * 100) }))
    .filter((h) => h.text);
  const title = str(body.title) || path.split('/').pop().replace(/\.\w+$/, '');
  await saveBook({ path, title, author: str(body.author), highlights });
  return Response.json({ ok: true });
}

const quote = (text) => text.split('\n').map((line) => `> ${line}`.trimEnd()).join('\n');

function markdown({ books, clips }) {
  const out = ['# Highlights'];
  for (const book of books) {
    out.push(`## ${book.title}`);
    const source = [book.author && `*${book.author}*`, book.url].filter(Boolean).join(' · ');
    if (source) out.push(source);
    for (const h of book.highlights) out.push(`${quote(h.text)}\n>\n> — ${h.at}%`);
  }
  if (clips.length) out.push('# Web clips');
  for (const clip of clips) {
    const source = [clip.title, clip.author, clip.site, clip.url].filter(Boolean).join(' · ');
    out.push(source ? `${quote(clip.text)}\n>\n> — ${source}` : quote(clip.text));
  }
  return out.join('\n\n') + '\n';
}

export async function GET(request) {
  if (!authorized(request)) return unauthorized();
  const [books, clips] = await Promise.all([listBooks(), listHighlights()]);
  const library = { books, clips: clips.reverse() };
  const headers = { 'Cache-Control': 'private, no-store' };
  if (new URL(request.url).searchParams.get('format') !== 'md') return Response.json(library, { headers });
  return new Response(markdown(library), {
    headers: {
      ...headers,
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': 'attachment; filename="highlights.md"',
    },
  });
}
