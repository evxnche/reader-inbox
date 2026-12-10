// One saved article as an EPUB file. POST ?title=&author=&site= with a ready-made
// EPUB as the body queues it for the reader like any saved article.
import { authorized, unauthorized } from '../lib/auth.js';
import { articleId } from '../lib/convert.js';
import { getEpub, saveArticle } from '../lib/store.js';

export async function GET(request) {
  if (!authorized(request)) return unauthorized();
  const id = new URL(request.url).searchParams.get('id') || '';
  if (!/^[\w-]{6,32}$/.test(id)) return new Response('bad id', { status: 400 });
  const epub = await getEpub(id);
  if (!epub) return new Response('not found', { status: 404 });
  return new Response(epub, {
    headers: {
      'Content-Type': 'application/epub+zip',
      'Content-Length': String(epub.length),
      'Content-Disposition': `attachment; filename="${id}.epub"`,
    },
  });
}

export async function POST(request) {
  if (!authorized(request)) return unauthorized();
  const params = new URL(request.url).searchParams;
  const title = (params.get('title') || '').trim();
  const epub = Buffer.from(await request.arrayBuffer());
  if (!title) return Response.json({ ok: false, message: 'title is missing' }, { status: 400 });
  if (epub.subarray(0, 4).toString('latin1') !== 'PK\x03\x04') {
    return Response.json({ ok: false, message: 'the body is not an EPUB' }, { status: 400 });
  }
  const site = params.get('site') || '';
  const saved = await saveArticle(
    {
      id: articleId(`${site}:${title}`),
      url: '',
      title,
      author: params.get('author') || site,
      site,
      published: new Date().toISOString(),
      excerpt: '',
      size: epub.length,
    },
    epub,
  );
  return Response.json({ ok: true, message: `Saved "${title}" for the reader`, ...saved });
}
