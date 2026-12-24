/**
 * Build the web page into site/: `npm run build:web`.
 *
 * Two HTML files, one stylesheet, and three scripts bundled by esbuild from
 * web/src and the same src/ files the MCP server is compiled from. Scripts and
 * styles get their content hash in the file name, so a page and its scripts
 * never come from different deploys.
 *
 * It also prints what the page weighs, and writes that to site/size.json for
 * the tests and the docs to read.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const root = path.join(import.meta.dirname, '..');
const web = path.join(root, 'web');
const out = path.join(root, 'site');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

/**
 * GitHub Pages cannot send headers, so the policy is a meta element. Nothing
 * may load from anywhere but this site, nothing inline runs, and the page may
 * not open a connection at all: `connect-src 'none'` is what makes "the file
 * never leaves your machine" something the browser enforces.
 */
export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "worker-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'none'",
  "media-src 'none'",
  "font-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const ICON =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">' +
      '<rect width="16" height="16" rx="3" fill="#1c1b19"/>' +
      '<path d="M4 12V8M8 12V2M12 12V6" stroke="#fbfaf7" stroke-width="2" stroke-linecap="round"/>' +
      '</svg>',
  );

async function bundle(entry, options) {
  const result = await build({
    entryPoints: [path.join(web, 'src', entry)],
    bundle: true,
    minify: true,
    write: false,
    target: ['es2020', 'chrome90', 'firefox90', 'safari15'],
    legalComments: 'none',
    logLevel: 'warning',
    ...options,
  });
  return Buffer.from(result.outputFiles[0].contents);
}

function emit(name, extension, data) {
  const hash = createHash('sha256').update(data).digest('hex').slice(0, 10);
  const file = `${name}.${hash}.${extension}`;
  writeFileSync(path.join(out, file), data);
  return file;
}

/** Prose that is the same on the page and too long to keep inside index.html. */
function fragment(name) {
  return readFileSync(path.join(web, 'fragments', `${name}.html`), 'utf8').trim();
}

export async function buildSite() {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  const { CHECKED } = await import('../src/targets.ts');
  const worker = emit('worker', 'js', await bundle('worker.ts', { format: 'iife' }));
  const main = emit(
    'main',
    'js',
    await bundle('main.ts', {
      format: 'esm',
      define: { __WORKER_URL__: JSON.stringify(worker) },
    }),
  );
  const dose = emit('dose', 'js', await bundle('dose.ts', { format: 'esm' }));
  const css = emit(
    'styles',
    'css',
    Buffer.from(
      (
        await build({
          entryPoints: [path.join(web, 'styles.css')],
          minify: true,
          write: false,
          logLevel: 'warning',
        })
      ).outputFiles[0].contents,
    ),
  );

  const fill = {
    csp: CSP,
    icon: ICON,
    version: pkg.version,
    // Which commit this is, so a test of the deployed page can tell it is looking at the right one.
    build: (process.env.GITHUB_SHA ?? 'local').slice(0, 12),
    checked: CHECKED,
    'styles.css': css,
    'main.js': main,
    'dose.js': dose,
    'decoding-differences': fragment('decoding-differences'),
    'format-support': fragment('format-support'),
    'size-limits': fragment('size-limits'),
  };
  const pages = {};
  for (const page of ['index.html', 'dose.html']) {
    const html = readFileSync(path.join(web, page), 'utf8').replace(
      /\{\{([\w.-]+)\}\}/g,
      (_, key) => {
        if (!(key in fill)) throw new Error(`${page}: nothing to put in {{${key}}}`);
        return fill[key];
      },
    );
    writeFileSync(path.join(out, page), html);
    pages[page] = Buffer.from(html);
  }
  // GitHub Pages would otherwise run the site through Jekyll.
  writeFileSync(path.join(out, '.nojekyll'), '');

  const files = { ...pages, [css]: readFileSync(path.join(out, css)) };
  for (const file of [main, worker, dose]) files[file] = readFileSync(path.join(out, file));
  const sizes = Object.fromEntries(
    Object.entries(files).map(([file, data]) => [
      file,
      { bytes: data.length, gzip: gzipSync(data, { level: 9 }).length },
    ]),
  );
  const total = (names) =>
    names.reduce(
      (sum, name) => ({ bytes: sum.bytes + sizes[name].bytes, gzip: sum.gzip + sizes[name].gzip }),
      { bytes: 0, gzip: 0 },
    );
  const report = {
    files: sizes,
    // What a visit to each page transfers.
    loudnessPage: total(['index.html', css, main, worker]),
    dosePage: total(['dose.html', css, dose]),
    assets: { main, worker, dose, css },
  };
  writeFileSync(path.join(out, 'size.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

if (process.argv[1] === import.meta.filename) {
  const report = await buildSite();
  const kb = (n) => `${(n / 1024).toFixed(1)} kB`;
  for (const [file, { bytes, gzip }] of Object.entries(report.files)) {
    console.log(`${file.padEnd(28)} ${kb(bytes).padStart(9)}  ${kb(gzip).padStart(8)} gzipped`);
  }
  console.log(
    `The loudness page: ${kb(report.loudnessPage.bytes)}, ${kb(report.loudnessPage.gzip)} gzipped, in four requests.`,
  );
  console.log(
    `The dose page: ${kb(report.dosePage.bytes)}, ${kb(report.dosePage.gzip)} gzipped, in three requests.`,
  );
}
