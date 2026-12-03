import { createHash } from 'node:crypto';

export function standaloneHttpUrl(value) {
  if (!/^https?:\/\/\S+$/i.test(value) || !URL.canParse(value)) return '';
  return value;
}

function cleanText(value, label, limit) {
  if (value == null) return '';
  if (typeof value !== 'string') throw new Error(`${label} must be text`);
  const cleaned = value.toWellFormed().replace(/\r\n?|\f/g, '\n').replace(/[\x00-\x08\x0b\x0e-\x1f\x7f]/g, '').trim();
  if (Buffer.byteLength(cleaned) > limit) throw new Error(`${label} exceeds ${limit} UTF-8 bytes`);
  return cleaned;
}

export function createHighlight({ text, url, title, tags = [] }) {
  const passage = cleanText(text, 'Highlight', 3000);
  if (!passage) throw new Error('No highlight text was sent');
  const source = cleanText(url, 'Source URL', 512);
  if (source && !standaloneHttpUrl(source)) throw new Error('Source URL must be an HTTP or HTTPS link');
  if (!Array.isArray(tags) || tags.length > 8 || tags.some((tag) => typeof tag !== 'string')) {
    throw new Error('Provide up to 8 tags as an array of text values');
  }
  const record = {
    text: passage,
    url: source,
    title: cleanText(title, 'Source title', 160),
    tags: [...new Set(tags.map((tag) => cleanText(tag, 'Tag', 48)).filter(Boolean))].sort(),
  };
  const id = createHash('sha256').update(JSON.stringify(record)).digest('hex').slice(0, 24);
  return { id, ...record };
}
