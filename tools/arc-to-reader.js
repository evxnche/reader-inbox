// Arc to Reader: sends selected text (as a web clip with full page metadata)
// or the whole article open in Arc's current tab to the Reader Inbox.
const INBOX = 'https://reader-inbox.vercel.app/api/save';
const KEY_FILE = '~/Library/Application Support/ReaderInbox/reader_key';

function quote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

function sendJson(app, payload) {
  const keyExpr = KEY_FILE.replace('~', '"$HOME"').replace(/ /g, '\\ ');
  const cmd =
    `printf '%s' ${quote(JSON.stringify(payload))} | ` +
    `curl -sS -m 90 -X POST -H "Authorization: Bearer $(cat ${keyExpr})" ` +
    `-H "Content-Type: application/json" --data-binary @- ${INBOX}`;
  try {
    return JSON.parse(app.doShellScript(cmd)).message || 'Sent';
  } catch (e) {
    return "Couldn't reach the inbox. Check the internet connection.";
  }
}

const PAGE_PROBE_JS = `(() => {
  const meta = (...sels) => {
    for (const s of sels) {
      const el = document.querySelector(s);
      const v = el && (el.getAttribute('content') || el.getAttribute('datetime') || el.textContent);
      if (v && v.trim()) return v.trim();
    }
    return '';
  };
  return JSON.stringify({
    text: (window.getSelection() ? window.getSelection().toString() : '').trim(),
    url: location.href,
    title: meta('meta[property="og:title"]', 'meta[name="twitter:title"]') || document.title || '',
    site: meta('meta[property="og:site_name"]', 'meta[name="application-name"]') || location.hostname.replace(/^www\\./, ''),
    author: meta('meta[name="author"]', 'meta[property="article:author"]', 'meta[name="twitter:creator"]', '[rel="author"]'),
    published: meta('meta[property="article:published_time"]', 'meta[name="date"]', 'time[datetime]'),
  });
})()`;

function run(argv) {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  let payload = null;
  if (argv && argv[0]) {
    payload = { url: argv[0] };
  } else {
    try {
      const tab = Application('Arc').windows[0].activeTab;
      const url = tab.url();
      let tabTitle = '';
      try { tabTitle = tab.title() || ''; } catch (e) {}
      let probed = null;
      try {
        const raw = tab.execute({ javascript: PAGE_PROBE_JS });
        if (raw) probed = JSON.parse(raw);
      } catch (e) {
        // View -> Developer -> Allow JavaScript from Apple Events may be off.
      }
      if (probed && probed.text) {
        payload = {
          text: probed.text,
          url: probed.url || url,
          title: probed.title || tabTitle,
          author: probed.author || '',
          site: probed.site || '',
          published: probed.published || '',
        };
      } else {
        payload = { url };
      }
    } catch (e) {
      app.displayNotification('Open the article in Arc first.', { withTitle: 'Arc to Reader' });
      return;
    }
  }
  app.displayNotification(payload.text ? 'Saving web clip...' : 'Sending...', { withTitle: 'Arc to Reader' });
  app.displayNotification(sendJson(app, payload), { withTitle: 'Arc to Reader' });
}
