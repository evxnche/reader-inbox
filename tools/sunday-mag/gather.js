// Collects the reading for the next Sunday Mag: every article saved since the
// last issue (a week at most) with its text and pictures, the new highlights,
// and every web clip no issue has printed yet.
//
//   node gather.js   -> prints the new issue's folder, which holds source.json and images/
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import sharp from 'sharp';
import { MAG_DIR, inbox } from './shared.js';

const DAYS = 7;
const MIN_IMAGE_WIDTH = 300; // smaller ones are icons and avatars

const today = new Date().toLocaleDateString('en-CA');
const dir = join(MAG_DIR, today);
mkdirSync(join(dir, 'images'), { recursive: true });

const json = async (path) => (await inbox(path)).json();

async function pictures(id) {
  const files = unzipSync(new Uint8Array(await (await inbox(`/api/epub?id=${id}`)).arrayBuffer()));
  // The text right after a picture is usually what it shows.
  const page = files['OEBPS/article.xhtml'] ? strFromU8(files['OEBPS/article.xhtml']) : '';
  const saved = [];
  for (const [name, data] of Object.entries(files)) {
    const image = name.match(/^OEBPS\/images\/(img\d+)\.jpg$/)?.[1];
    if (!image) continue;
    const { width, height } = await sharp(data).metadata();
    if (width < MIN_IMAGE_WIDTH) continue;
    const file = `images/${id}-${image}.jpg`;
    writeFileSync(join(dir, file), data);
    const alt = page.match(new RegExp(`images/${image}\\.jpg" alt="([^"]*)"`))?.[1];
    saved.push({ file, width, height, ...(alt && { alt }) });
  }
  return saved;
}

const issues = readdirSync(MAG_DIR)
  .filter((name) => /^\d{4}-\d\d-\d\d$/.test(name) && name < today)
  .sort();
const previous = issues.map((name) => JSON.parse(readFileSync(join(MAG_DIR, name, 'source.json'), 'utf8')));

// Letters and digits only, so a quote matches its printed copy whatever the
// tags, entities and punctuation around it.
const squash = (text) =>
  text
    .replace(/<[^>]*>|&[a-z]+;|&#\d+;/g, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
function printedText(name) {
  const issue = join(MAG_DIR, name);
  const files = [
    ...readdirSync(issue).filter((f) => f.endsWith('.html')),
    ...readdirSync(join(issue, 'pages'))
      .filter((f) => f.endsWith('.html'))
      .map((f) => join('pages', f)),
  ];
  return files.map((f) => squash(readFileSync(join(issue, f), 'utf8'))).join(' ');
}
const printed = issues.map(printedText).join(' ');
const gatheredAt = Date.now();
const since = Math.max(gatheredAt - DAYS * 24 * 60 * 60 * 1000, previous.at(-1)?.gatheredAt ?? 0);
const saved = (await json('/api/articles')).articles.filter((a) => a.savedAt >= since && a.site !== 'Sunday Mag');
const articles = [];
for (const { id, title, author, site } of saved) {
  const { paragraphs } = await json(`/api/text?id=${id}`);
  const text = paragraphs.map((p) => (p.heading ? `## ${p.text}` : p.text)).join('\n\n');
  articles.push({ id, title, author, site, words: text.split(/\s+/).length, images: await pictures(id), text });
}

const seen = new Set(previous.flatMap((issue) => issue.allHighlights));
const { books, clips } = await json('/api/library');
const bookHighlights = books.flatMap((b) =>
  b.highlights.map((h) => ({ text: h.text, title: b.title, author: b.author })),
);
const clipList = clips.map((c) => ({ text: c.text, title: c.title, author: c.author, site: c.site, url: c.url }));
const highlights = [...bookHighlights, ...clipList];
const newClips = clipList.filter((c) => !printed.includes(squash(c.text).slice(0, 40)));

writeFileSync(
  join(dir, 'source.json'),
  JSON.stringify(
    {
      date: today,
      gatheredAt,
      issue: previous.length + 1,
      articles,
      newHighlights: bookHighlights.filter((h) => !seen.has(h.text)),
      newClips,
      allHighlights: highlights.map((h) => h.text),
    },
    null,
    1,
  ),
);
console.log(
  `${dir}\n${articles.length} articles, ${articles.reduce((n, a) => n + a.images.length, 0)} pictures, ` +
    `${newClips.length} web clips`,
);
