import { createHash } from 'node:crypto';
import { canonicalUrl } from './convert.js';
import { extractPageMetadata, fetchPage, formatShortDate } from './extract.js';
import { extractXPost, isXUrl } from './x.js';

const LIMITS = {
  text: 3000,
  url: 512,
  title: 160,
  author: 120,
  site: 80,
  published: 32,
  tag: 48,
};

export function standaloneHttpUrl(value) {
  if (!/^https?:\/\/\S+$/i.test(value) || !URL.canParse(value)) return '';
  return value;
}

function hostFromUrl(url) {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '').slice(0, LIMITS.site);
  } catch {
    return '';
  }
}

function normalizeChars(value) {
  return value.toWellFormed().replace(/\r\n?|\f/g, '\n').replace(/[\x00-\x08\x0b\x0e-\x1f\x7f]/g, '').trim();
}

function cleanText(value, label, limit) {
  if (value == null) return '';
  if (typeof value !== 'string') throw new Error(`${label} must be text`);
  const cleaned = normalizeChars(value);
  if (Buffer.byteLength(cleaned) > limit) throw new Error(`${label} exceeds ${limit} UTF-8 bytes`);
  return cleaned;
}

function truncateUtf8(value, limit) {
  if (!value || typeof value !== 'string') return '';
  const cleaned = normalizeChars(value).replace(/\s+/g, ' ');
  if (Buffer.byteLength(cleaned) <= limit) return cleaned;
  let out = '';
  for (const ch of cleaned) {
    if (Buffer.byteLength(out + ch) > limit) break;
    out += ch;
  }
  return out.trimEnd();
}

// If shared text carries a standalone source URL on its first or last non-empty
// line, split it out as the clip's link while keeping inline URLs inside prose.
export function extractSourceLink(rawInput) {
  if (typeof rawInput !== 'string') return { text: rawInput, url: '' };
  const lines = rawInput.replace(/\r\n?|\f/g, '\n').split('\n');
  let start = 0;
  let end = lines.length - 1;
  while (start <= end && !lines[start].trim()) start++;
  while (end >= start && !lines[end].trim()) end--;
  if (end <= start) return { text: rawInput, url: '' };

  const lastUrl = standaloneHttpUrl(lines[end].trim());
  if (lastUrl) {
    const rest = lines.slice(start, end).join('\n').trim();
    if (rest) return { text: rest, url: lastUrl };
  }
  const firstUrl = standaloneHttpUrl(lines[start].trim());
  if (firstUrl) {
    const rest = lines.slice(start + 1, end + 1).join('\n').trim();
    if (rest) return { text: rest, url: firstUrl };
  }
  return { text: rawInput, url: '' };
}

export async function enrichHighlightMetadata({ url, title, author, site, published } = {}) {
  if (typeof url !== 'string' || !url.trim()) {
    return { url, title, author, site, published };
  }
  const rawUrl = normalizeChars(url);
  if (!standaloneHttpUrl(rawUrl)) {
    return { url, title, author, site, published };
  }

  let resolvedUrl = canonicalUrl(rawUrl);
  const existingTitle = typeof title === 'string' ? normalizeChars(title) : '';
  const existingAuthor = typeof author === 'string' ? normalizeChars(author) : '';
  const existingSite = typeof site === 'string' ? normalizeChars(site) : '';
  const existingPublished = typeof published === 'string' ? normalizeChars(published) : '';

  // Clients with live DOM access (bookmarklet, Arc app) send title + site directly.
  if (existingTitle && existingSite) {
    return {
      url: resolvedUrl,
      title,
      author,
      site,
      published: existingPublished ? formatShortDate(existingPublished) : published,
    };
  }

  let fetched = null;
  try {
    if (isXUrl(resolvedUrl)) {
      const post = await extractXPost(resolvedUrl);
      fetched = {
        url: post.url || resolvedUrl,
        title: post.title || '',
        author: post.author || '',
        site: post.site || 'X',
        published: formatShortDate(post.published),
      };
    } else {
      const page = await fetchPage(resolvedUrl, { timeoutMs: 8000, readerTimeoutMs: 12000 });
      const finalUrl = canonicalUrl(page.url || resolvedUrl);
      fetched = {
        ...extractPageMetadata(page.html, finalUrl),
        url: finalUrl,
      };
    }
  } catch {
    // Metadata fetch is best-effort: never fail saving a clip if the source blocks or times out.
  }

  if (fetched?.url && Buffer.byteLength(fetched.url) <= LIMITS.url && standaloneHttpUrl(fetched.url)) {
    resolvedUrl = fetched.url;
  }

  return {
    url: resolvedUrl,
    title: existingTitle ? title : truncateUtf8(fetched?.title, LIMITS.title),
    author: existingAuthor ? author : truncateUtf8(fetched?.author, LIMITS.author),
    site: existingSite ? site : truncateUtf8(fetched?.site, LIMITS.site) || hostFromUrl(resolvedUrl),
    published: existingPublished ? formatShortDate(existingPublished) : truncateUtf8(fetched?.published, LIMITS.published),
  };
}

export function createHighlight({ text, url, title, author, site, published, tags = [] }) {
  const passage = cleanText(text, 'Highlight', LIMITS.text);
  if (!passage) throw new Error('No highlight text was sent');
  const rawSource = cleanText(url, 'Source URL', LIMITS.url);
  if (rawSource && !standaloneHttpUrl(rawSource)) throw new Error('Source URL must be an HTTP or HTTPS link');
  const source = rawSource ? canonicalUrl(rawSource) : '';
  if (!Array.isArray(tags) || tags.length > 8 || tags.some((tag) => typeof tag !== 'string')) {
    throw new Error('Provide up to 8 tags as an array of text values');
  }
  const cleanSite = cleanText(site, 'Source site', LIMITS.site);
  const record = {
    text: passage,
    url: source,
    title: cleanText(title, 'Source title', LIMITS.title),
    author: cleanText(author, 'Source author', LIMITS.author),
    site: cleanSite || hostFromUrl(source),
    published: cleanText(published, 'Published date', LIMITS.published),
    tags: [...new Set(tags.map((tag) => cleanText(tag, 'Tag', LIMITS.tag)).filter(Boolean))].sort(),
  };
  const id = createHash('sha256').update(JSON.stringify(record)).digest('hex').slice(0, 24);
  return { id, ...record };
}

// A whole book page can exceed one clip. Splits between paragraphs, then
// sentences, then words, so that every part fits.
export function splitPassage(text) {
  const parts = [];
  let part = '';
  const fits = (value) => Buffer.byteLength(value) <= LIMITS.text;
  const add = (piece, joiner) => {
    const joined = part ? part + joiner + piece : piece;
    if (fits(joined)) {
      part = joined;
      return;
    }
    if (part) parts.push(part);
    part = piece;
  };
  for (const paragraph of text.split(/\n{2,}/)) {
    if (fits(paragraph)) {
      add(paragraph, '\n\n');
      continue;
    }
    paragraph.split(/(?<=[.!?]["'”’)]?)\s+/).forEach((sentence, i) => {
      if (fits(sentence)) add(sentence, i ? ' ' : '\n\n');
      else sentence.split(/\s+/).forEach((word) => add(word, ' '));
    });
  }
  if (part) parts.push(part);
  return parts;
}
