import { authorized, unauthorized } from '../lib/auth.js';
import { listHighlights } from '../lib/store.js';

export async function GET(request) {
  if (!authorized(request)) return unauthorized();
  try {
    const highlights = await listHighlights();
    // The device's file downloader requires a body even when the inbox is empty.
    const body = Buffer.from(highlights.map((record) => JSON.stringify(record)).join('\n') + '\n');
    return new Response(body, {
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Content-Length': String(body.length),
        'Cache-Control': 'private, no-store, no-transform',
      },
    });
  } catch {
    console.error('Highlight storage read failed');
    return new Response('could not load highlights', { status: 502 });
  }
}
