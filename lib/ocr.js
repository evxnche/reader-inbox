// Reads the passage off a photo of a paper book page, with a vision model on
// Vercel AI Gateway.
import sharp from 'sharp';

const GATEWAY = 'https://ai-gateway.vercel.sh/v1/chat/completions';
// Allowed on the gateway's free plan. Of the free vision models tried it was the
// one that copied exactly and never invented a book.
const MODEL = 'google/gemini-2.5-flash';
const MAX_SIDE = 1568;

const PROMPT = `This is a photo of a page in a printed book, sent by a reader who wants to keep a passage from it.

text: the passage.
- If part of the page is marked (highlighter, underline, bracket, circle, a line in the margin), return only the marked part, extended to whole sentences.
- If nothing is marked, return all the body text on the page in reading order.
- Copy the wording exactly. Join words that were hyphenated across lines, join lines into paragraphs, and put a blank line between paragraphs.
- Leave out running headers, page numbers, footnote markers, and slivers of the facing page.
- Return an empty string if there is no readable text.

book, author: the book's title and its author. Use what is printed on the page (a running header is often the book title, the chapter title or the author). If the page does not show them, fill them in only when you are certain which book this passage is from. Otherwise return empty strings. Never return a chapter title as the book.

guess: when book is empty, the most likely book title, from the header or from the passage itself, or an empty string. The reader is asked to confirm it.

page: the printed page number, or an empty string.`;

const field = { type: 'string' };
const SCHEMA = {
  type: 'object',
  properties: { text: field, book: field, author: field, guess: field, page: field },
  required: ['text', 'book', 'author', 'guess', 'page'],
  additionalProperties: false,
};

// token: the function's Vercel OIDC token, which AI Gateway accepts as a key.
export async function readPage(photo, token) {
  const jpeg = await sharp(photo, { failOn: 'none' })
    .rotate()
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer();
  const response = await fetch(GATEWAY, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 4000,
      temperature: 0,
      response_format: { type: 'json_schema', json_schema: { name: 'page', strict: true, schema: SCHEMA } },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg.toString('base64')}` } },
            { type: 'text', text: PROMPT },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(45000),
  });
  if (!response.ok) throw new Error(`text recognition answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const { choices } = await response.json();
  const page = JSON.parse(choices[0].message.content);
  return Object.fromEntries(Object.keys(SCHEMA.properties).map((key) => [key, String(page[key] || '').trim()]));
}
