// Turns a Markdown document (with its images) into a readable A4 PDF, using
// Electron's own print engine: the same rendering as the app, no extra tools.
//
//   npm run docs:pdf -w @apitest/desktop -- <input.md> [output.pdf]
//
// Images are resolved relative to the Markdown file. Headings get GitHub-style
// ids, so a contents list with #anchors stays clickable in the PDF.
import { readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow } from 'electron';
import { Marked } from 'marked';

const [input, output] = process.argv.slice(2).filter((a) => !a.startsWith('--') && !a.endsWith('md-to-pdf.mjs') && !/electron(\.exe)?$/i.test(a));
if (!input) {
  console.error('Usage: md-to-pdf <input.md> [output.pdf]');
  process.exit(2);
}
// Electron fires "ready" only after the entry module has finished: awaiting it at the top level
// would wait forever. So the work runs in main(), started without an await.
app.disableHardwareAcceleration(); // printing only: no GPU needed
void main();

async function main() {
  const src = path.resolve(input);
  const dest = path.resolve(output ?? src.replace(/\.md$/i, '.pdf'));

  /** GitHub's heading ids: lower case, punctuation dropped, spaces to "-". */
  const slug = (text) =>
    text
      .toLowerCase()
      .replace(/<[^>]+>/g, '')
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s/g, '-');

  const marked = new Marked({ gfm: true });
  marked.use({
    renderer: {
      heading({ tokens, depth, text }) {
        return `<h${depth} id="${slug(text)}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
      image({ href, title, text }) {
        // Each screenshot with its caption (the alt text) under it.
        return `<figure><img src="${href}" alt="${text}"${title ? ` title="${title}"` : ''}><figcaption>${text}</figcaption></figure>`;
      },
    },
  });

  const md = await readFile(src, 'utf8');
  const title = /^#\s+(.+)$/m.exec(md)?.[1] ?? path.basename(src, '.md');
  // A paragraph that is only an image would be wrapped in <p>: unwrap it so the figure can keep to one page.
  const body = (await marked.parse(md)).replace(/<p>\s*(<figure>[\s\S]*?<\/figure>)\s*<\/p>/g, '$1');

  const css = `
@page { size: A4; margin: 18mm 16mm 20mm; }
:root { color-scheme: light; }
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { font: 10.5pt/1.55 "Segoe UI", system-ui, -apple-system, Roboto, sans-serif; color: #1d1d22; margin: 0; }
h1, h2, h3, h4 { line-height: 1.25; break-after: avoid; page-break-after: avoid; }
h1 { font-size: 24pt; margin: 0 0 10pt; color: #1b1b5e; }
h2 { font-size: 16pt; margin: 22pt 0 8pt; padding-bottom: 4pt; border-bottom: 2px solid #e3e3f3; color: #1b1b5e; break-before: page; page-break-before: always; }
/* The intro and its comparison table fill page 1; the contents and section 1 share page 2. */
/* Attribute selectors: an id starting with a digit is not a valid #selector (the whole rule would be dropped). */
h2[id="choose-how-your-team-collaborates"], h2[id="1-before-you-start"] { break-before: auto; page-break-before: auto; }
h3 { font-size: 12.5pt; margin: 16pt 0 6pt; }
h4 { font-size: 11pt; margin: 12pt 0 4pt; }
p, ul, ol { margin: 0 0 8pt; }
li { margin: 2pt 0; }
a { color: #3b49c4; text-decoration: none; }
strong { color: #111; }
code { font-family: Consolas, "Cascadia Mono", monospace; font-size: 9pt; background: #f1f1f6; padding: 1px 4px; border-radius: 3px; }
pre { background: #f4f4f8; border: 1px solid #e3e3ec; border-radius: 6px; padding: 8pt 10pt; overflow: hidden; white-space: pre-wrap; word-break: break-all; break-inside: avoid; }
pre code { background: none; padding: 0; }
blockquote { margin: 8pt 0; padding: 6pt 12pt; border-left: 4px solid #5b5bd6; background: #f3f3fd; border-radius: 0 6px 6px 0; break-inside: avoid; }
blockquote p { margin: 0; }
table { width: 100%; border-collapse: collapse; margin: 6pt 0 12pt; font-size: 9.5pt; break-inside: avoid; }
th, td { border: 1px solid #d9d9e3; padding: 5pt 7pt; text-align: left; vertical-align: top; }
th { background: #ededf7; }
tr:nth-child(even) td { background: #fafafd; }
hr { display: none; }
figure { margin: 8pt 0 14pt; break-inside: avoid; page-break-inside: avoid; text-align: center; }
figure img { max-width: 100%; max-height: 120mm; border: 1px solid #d0d0dc; border-radius: 6px; }
figcaption { margin-top: 4pt; font-size: 8.5pt; color: #666; font-style: italic; }
.cover { border-bottom: 3px solid #5b5bd6; padding-bottom: 6pt; margin-bottom: 14pt; }
.cover small { color: #666; }
`;

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<base href="${pathToFileURL(path.dirname(src)).href}/">
<title>${title}</title><style>${css}</style></head>
<body><div class="cover"><small>apitest · ${new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}</small></div>${body}</body></html>`;

  // A temporary page next to the Markdown file, so its relative image paths work.
  const page = path.join(path.dirname(src), `.${path.basename(src, '.md')}.print.html`);
  await writeFile(page, html, 'utf8');

  await app.whenReady();
  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 1400,
    webPreferences: { sandbox: true },
  });
  try {
    await win.loadFile(page);
    // Every image decoded before printing.
    await win.webContents.executeJavaScript('Promise.all([...document.images].map((i) => i.complete ? 0 : new Promise((r) => { i.onload = i.onerror = r; })))');
    const missing = await win.webContents.executeJavaScript('[...document.images].filter((i) => !i.naturalWidth).map((i) => i.getAttribute("src"))');
    if (missing.length) throw new Error(`Images not found: ${missing.join(', ')}`);
    const pdf = await win.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate: `<div style="width:100%;font:8px 'Segoe UI',sans-serif;color:#888;padding:0 16mm;display:flex;justify-content:space-between"><span>${title.replace(/</g, '&lt;')}</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`,
      generateDocumentOutline: true,
    });
    await writeFile(dest, pdf);
    console.log(`Wrote ${path.relative(process.cwd(), dest) || dest} (${Math.round(pdf.length / 1024)} KB)`);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    await rm(page, { force: true });
    app.quit();
  }
}
