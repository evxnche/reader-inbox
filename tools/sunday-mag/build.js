// Turns an issue folder into an EPUB, and puts it in the inbox with --send.
//
//   node build.js <folder> [--send]
//
// The folder holds issue.json: {title, sections: [{title?, page} | {title?, text}]}
//   page: an HTML file, rendered as one full-screen picture (page.css is added)
//   text: an HTML file that becomes ordinary text, which can be highlighted
// A title starts a new chapter; a section without one continues the chapter before it.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import sharp from 'sharp';
import { escapeXml, toXhtml } from '../../lib/xhtml.js';
import { inbox } from './shared.js';

// The reader's picture area in portrait, measured on the X4 Pro with a screen margin
// of 10 and the status bar on. A picture this size is shown dot for dot.
const WIDTH = 446;
const HEIGHT = 748;
const AUTHOR = 'Sunday Mag';

const here = fileURLToPath(new URL('.', import.meta.url));
const folder = resolve(process.argv[2]);
const issue = JSON.parse(readFileSync(join(folder, 'issue.json'), 'utf8'));
const preview = join(folder, 'preview');
rmSync(preview, { recursive: true, force: true });
mkdirSync(preview);

function findChrome() {
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  const shell = readdirSync(cache).filter((name) => name.startsWith('chromium_headless_shell-')).sort().pop();
  return join(cache, shell, 'chrome-headless-shell-mac-arm64/chrome-headless-shell');
}
const chrome = findChrome();

// Runs inside the page: swaps each photo for a copy already reduced to the
// screen's four greys at its exact size, so nothing downstream blurs the dots.
function ditherPhotos() {
  for (const img of document.images) {
    const { width, height } = img.getBoundingClientRect();
    const style = getComputedStyle(img);
    const w = Math.round(width);
    const h = Math.round(height);
    const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
    const ctx = canvas.getContext('2d');
    const fit = style.objectFit === 'contain' ? Math.min : Math.max;
    const scale = fit(w / img.naturalWidth, h / img.naturalHeight);
    const [px, py] = style.objectPosition.split(' ').map((v) => parseFloat(v) / 100);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingQuality = 'high';
    ctx.filter = style.filter;
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    ctx.drawImage(img, (w - dw) * px, (h - dh) * py, dw, dh);
    const pixels = ctx.getImageData(0, 0, w, h);
    const grey = new Float32Array(w * h);
    for (let i = 0; i < grey.length; i++) {
      const [r, g, b] = pixels.data.subarray(i * 4, i * 4 + 3);
      grey[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    }
    const spread = (x, y, amount) => {
      if (x >= 0 && x < w && y < h) grey[y * w + x] += amount;
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const level = Math.max(0, Math.min(3, Math.round(grey[i] / 85))) * 85;
        const error = grey[i] - level;
        spread(x + 1, y, (error * 7) / 16);
        spread(x - 1, y + 1, (error * 3) / 16);
        spread(x, y + 1, (error * 5) / 16);
        spread(x + 1, y + 1, error / 16);
        pixels.data.fill(level, i * 4, i * 4 + 3);
      }
    }
    ctx.putImageData(pixels, 0, 0);
    img.src = canvas.toDataURL();
    img.style.filter = 'none';
    img.style.objectFit = 'fill';
    img.style.imageRendering = 'pixelated';
  }
}

const temp = mkdtempSync(join(tmpdir(), 'sunday-mag-'));
async function screenshot(file, { dither }) {
  const css = readFileSync(join(here, 'page.css'), 'utf8');
  const script = dither ? `<script>addEventListener('load', ${ditherPhotos})</script>` : '';
  const base = pathToFileURL(join(folder, '/')).href;
  const input = join(temp, 'page.html');
  const output = join(temp, 'page.png');
  writeFileSync(
    input,
    `<!doctype html><meta charset="utf-8"><base href="${base}"><style>${css}</style>${script}${readFileSync(join(folder, file), 'utf8')}`,
  );
  execFileSync(
    chrome,
    [
      '--headless', '--hide-scrollbars', '--allow-file-access-from-files', '--virtual-time-budget=5000',
      `--window-size=${WIDTH},${HEIGHT}`, `--screenshot=${output}`, pathToFileURL(input).href,
    ],
    { stdio: 'ignore' },
  );
  return sharp(readFileSync(output)).greyscale();
}

// Snapped to the four greys the screen can show, as an 8-bit greyscale PNG.
async function renderPage(file) {
  const { data, info } = await (await screenshot(file, { dither: true })).raw().toBuffer({ resolveWithObject: true });
  const raw = { width: info.width, height: info.height, channels: info.channels };
  return sharp(data.map((v) => Math.round(v / 85) * 85), { raw }).toColourspace('b-w').png({ compressionLevel: 9 }).toBuffer();
}

const xhtml = (title, body) => `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en" xml:lang="en">
<head><meta charset="utf-8"/><title>${escapeXml(title)}</title></head>
<body>
${body}
</body>
</html>
`;

const files = {};
const manifest = [];
const chapters = []; // one per titled section: {name, title, body}
let pageCount = 0;

for (const { title, page, text } of issue.sections) {
  if (title) chapters.push({ name: `part${chapters.length + 1}.xhtml`, title, body: '' });
  const chapter = chapters.at(-1);
  if (text) {
    chapter.body += toXhtml(readFileSync(join(folder, text), 'utf8'), 'file:///').body;
    continue;
  }
  const name = `page${String(++pageCount).padStart(2, '0')}`;
  const png = await renderPage(page);
  writeFileSync(join(preview, `${name}.png`), png);
  files[`OEBPS/images/${name}.png`] = png;
  manifest.push(`<item id="${name}" href="images/${name}.png" media-type="image/png"/>`);
  chapter.body += `<div><img src="images/${name}.png" alt=""/></div>\n`;
}

// The cover is also shown small on the home screen, where dither dots would turn to noise.
files['OEBPS/images/cover.jpg'] = await (await screenshot(issue.sections[0].page, { dither: false }))
  .jpeg({ quality: 80, progressive: false })
  .toBuffer();

for (const { name, title, body } of chapters) {
  files[`OEBPS/${name}`] = strToU8(xhtml(title, body));
  manifest.push(`<item id="${name}" href="${name}" media-type="application/xhtml+xml"/>`);
}

const uid = `urn:sunday-mag:${issue.title}`;
files['OEBPS/nav.xhtml'] = strToU8(
  xhtml(
    'Contents',
    `<nav epub:type="toc" id="toc"><ol>${chapters.map((c) => `<li><a href="${c.name}">${escapeXml(c.title)}</a></li>`).join('')}</ol></nav>`,
  ),
);
files['OEBPS/toc.ncx'] = strToU8(`<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head><meta name="dtb:uid" content="${escapeXml(uid)}"/><meta name="dtb:depth" content="1"/></head>
<docTitle><text>${escapeXml(issue.title)}</text></docTitle>
<navMap>
${chapters.map((c, i) => `<navPoint id="np${i + 1}" playOrder="${i + 1}"><navLabel><text>${escapeXml(c.title)}</text></navLabel><content src="${c.name}"/></navPoint>`).join('\n')}
</navMap>
</ncx>
`);
files['OEBPS/content.opf'] = strToU8(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="en">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="uid">${escapeXml(uid)}</dc:identifier>
<dc:title>${escapeXml(issue.title)}</dc:title>
<dc:creator>${AUTHOR}</dc:creator>
<dc:language>en</dc:language>
<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}</meta>
<meta name="cover" content="cover"/>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
<item id="cover" href="images/cover.jpg" media-type="image/jpeg" properties="cover-image"/>
${manifest.join('\n')}
</manifest>
<spine toc="ncx">
${chapters.map(({ name }) => `<itemref idref="${name}"/>`).join('\n')}
</spine>
</package>
`);
files['META-INF/container.xml'] = strToU8(`<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>
`);

// mimetype must be the first entry and stored uncompressed (EPUB OCF rule).
const epub = zipSync({ mimetype: [strToU8('application/epub+zip'), { level: 0 }], ...files });
rmSync(temp, { recursive: true });
writeFileSync(join(folder, 'issue.epub'), epub);
console.log(`${join(folder, 'issue.epub')}: ${pageCount} designed pages, ${Math.round(epub.length / 1024)} KB`);

if (process.argv.includes('--send')) {
  const params = new URLSearchParams({ title: issue.title, author: AUTHOR, site: AUTHOR });
  const res = await inbox(`/api/epub?${params}`, { method: 'POST', body: epub });
  console.log((await res.json()).message);
}
