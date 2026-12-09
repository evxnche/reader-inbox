// Page -> article: the "reader mode" step.
//
// Mozilla's Readability (the engine behind Firefox Reader View) finds the
// article inside a page and drops navigation, ads, comments and share bars.
// The page is either fetched here or handed over already rendered by the
// browser that saw it, which is how logged-in and paywalled pages get through.
import { JSDOM, VirtualConsole } from 'jsdom';
import { Readability } from '@mozilla/readability';

// A real browser's UA: many sites serve bots a stub or a consent wall.
export const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

// Bot shields (Cloudflare and the like) refuse requests from server IPs with
// these codes, though the same page opens fine on a phone.
const BLOCKED = new Set([401, 403, 429, 503]);

// Jina's reader fetches the page in a real browser and hands back its HTML.
async function fetchViaReader(url, timeoutMs = 40000) {
  const res = await fetch(`https://r.jina.ai/${url}`, {
    headers: { 'X-Return-Format': 'html' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`the page refused the server, and the reader fallback answered ${res.status}`);
  return { html: await res.text(), url };
}

export async function fetchPage(url, { timeoutMs = 15000, readerTimeoutMs = 40000 } = {}) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-GB,en;q=0.9',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (BLOCKED.has(res.status)) return fetchViaReader(url, readerTimeoutMs);
  if (!res.ok) throw new Error(`the page answered ${res.status}`);
  const type = res.headers.get('content-type') || '';
  if (!/html|xml/i.test(type)) throw new Error(`not a web page (${type || 'unknown type'})`);
  return { html: await res.text(), url: res.url || url };
}

// Lazy-loading sites park the real image URL in a data attribute and leave a
// placeholder in src. Readability keeps whatever is in src, so promote first.
function promoteLazyImages(doc) {
  for (const img of doc.querySelectorAll('img')) {
    const lazy =
      img.getAttribute('data-src') ||
      img.getAttribute('data-lazy-src') ||
      img.getAttribute('data-original') ||
      img.getAttribute('data-url');
    const src = img.getAttribute('src') || '';
    if (lazy && (!src || src.startsWith('data:') || /blank|placeholder|spacer/i.test(src))) {
      img.setAttribute('src', lazy);
    }
    if (!img.getAttribute('src')) {
      const set = img.getAttribute('srcset') || img.getAttribute('data-srcset') || '';
      const first = bestFromSrcset(set);
      if (first) img.setAttribute('src', first);
    }
  }
  // <picture><source srcset> with an empty <img> fallback.
  for (const picture of doc.querySelectorAll('picture')) {
    const img = picture.querySelector('img');
    if (!img || img.getAttribute('src')) continue;
    for (const source of picture.querySelectorAll('source')) {
      const best = bestFromSrcset(source.getAttribute('srcset') || '');
      if (best) {
        img.setAttribute('src', best);
        break;
      }
    }
  }
}

// The widest candidate up to ~1200px: the reader is 480 wide, but a little
// headroom keeps diagrams legible after downscaling.
export function bestFromSrcset(srcset) {
  const candidates = srcset
    .split(/,\s+(?=\S)/)
    .map((part) => {
      const [u, size = ''] = part.trim().split(/\s+/);
      const w = parseInt(size, 10);
      return { u, w: Number.isFinite(w) ? w : 0 };
    })
    .filter((c) => c.u);
  if (!candidates.length) return '';
  const fitting = candidates.filter((c) => c.w && c.w <= 1200).sort((a, b) => b.w - a.w);
  return (fitting[0] || candidates[0]).u;
}

function metaContent(doc, selectors) {
  for (const sel of selectors) {
    const el = doc.querySelector(sel);
    const v = el && (el.getAttribute('content') || el.getAttribute('datetime') || el.textContent);
    if (v && v.trim()) return v.trim();
  }
  return '';
}

function cleanLine(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function cleanAuthor(value) {
  const line = cleanLine(value);
  return line.replace(/^by\s+/i, '').trim();
}

export function formatShortDate(value) {
  const raw = cleanLine(value);
  if (!raw) return '';
  const iso = raw.match(/^(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString().slice(0, 10);
  return raw.slice(0, 32);
}

function extractJsonLd(doc) {
  const out = { title: '', author: '', site: '', published: '' };
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (Array.isArray(node['@graph'])) visit(node['@graph']);
    if (!out.title && typeof node.headline === 'string') out.title = cleanLine(node.headline);
    if (!out.title && typeof node.name === 'string' && /Article|BlogPosting|NewsArticle|WebPage/i.test(String(node['@type'] || ''))) {
      out.title = cleanLine(node.name);
    }
    if (!out.author && node.author) {
      const authors = Array.isArray(node.author) ? node.author : [node.author];
      const names = authors
        .map((a) => (typeof a === 'string' ? a : a && typeof a.name === 'string' ? a.name : ''))
        .map(cleanAuthor)
        .filter(Boolean);
      if (names.length) out.author = names.join(', ');
    }
    if (!out.site && node.publisher) {
      const pub = Array.isArray(node.publisher) ? node.publisher[0] : node.publisher;
      if (typeof pub === 'string') out.site = cleanLine(pub);
      else if (pub && typeof pub.name === 'string') out.site = cleanLine(pub.name);
    }
    if (!out.published && typeof node.datePublished === 'string') out.published = formatShortDate(node.datePublished);
  };
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      visit(JSON.parse(script.textContent || ''));
    } catch {
      // Ignore malformed JSON-LD blocks.
    }
  }
  return out;
}

// Lightweight page metadata extraction that works on any HTML document without requiring Readability.
export function extractPageMetadata(html, url) {
  const dom = new JSDOM(html, { url, virtualConsole: new VirtualConsole() });
  const doc = dom.window.document;
  const ld = extractJsonLd(doc);
  const host = new URL(url).hostname.replace(/^www\./, '');
  const title = cleanLine(
    metaContent(doc, ['meta[property="og:title"]', 'meta[name="twitter:title"]']) ||
      ld.title ||
      metaContent(doc, ['title', 'h1']),
  );
  const site = cleanLine(
    metaContent(doc, ['meta[property="og:site_name"]', 'meta[name="application-name"]']) || ld.site || host,
  );
  const author = cleanAuthor(
    metaContent(doc, ['meta[name="author"]', 'meta[property="article:author"]', 'meta[name="twitter:creator"]', '[rel="author"]']) ||
      ld.author,
  );
  const published = formatShortDate(
    metaContent(doc, ['meta[property="article:published_time"]', 'meta[name="date"]', 'meta[name="pubdate"]', 'time[datetime]']) ||
      ld.published,
  );
  return { url, title, author, site, published };
}

export function extractArticle(html, url) {
  const dom = new JSDOM(html, { url, virtualConsole: new VirtualConsole() });
  const doc = dom.window.document;
  promoteLazyImages(doc);

  // Read the page's own metadata before Readability rewrites the document.
  const meta = {
    title: metaContent(doc, ['meta[property="og:title"]', 'meta[name="twitter:title"]', 'title']),
    site: metaContent(doc, ['meta[property="og:site_name"]', 'meta[name="application-name"]']),
    author: metaContent(doc, ['meta[name="author"]', 'meta[property="article:author"]', '[rel="author"]']),
    published: metaContent(doc, ['meta[property="article:published_time"]', 'meta[name="date"]', 'time[datetime]']),
    image: metaContent(doc, ['meta[property="og:image"]', 'meta[name="twitter:image"]']),
    lang: (doc.documentElement.getAttribute('lang') || '').split('-')[0].toLowerCase(),
  };

  const article = new Readability(doc, { charThreshold: 250 }).parse();
  if (!article || !article.content || (article.textContent || '').trim().length < 200) {
    throw new Error('could not find an article on this page');
  }

  const host = new URL(url).hostname.replace(/^www\./, '');
  return {
    url,
    title: (article.title || meta.title || host).trim(),
    author: (article.byline || meta.author || '').trim(),
    site: (article.siteName || meta.site || host).trim(),
    published: article.publishedTime || meta.published || '',
    excerpt: (article.excerpt || '').trim(),
    lang: article.lang?.split('-')[0] || meta.lang || 'en',
    leadImage: meta.image ? new URL(meta.image, url).href : '',
    html: article.content,
  };
}
