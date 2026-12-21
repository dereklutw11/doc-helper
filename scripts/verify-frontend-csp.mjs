import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT_DIR, 'web');

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2']
]);

function parseCloudflareHeaders(headersPath) {
  const result = {};
  if (!fs.existsSync(headersPath)) return result;
  const lines = fs.readFileSync(headersPath, 'utf8').split(/\r?\n/);
  let inGlobalBlock = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
      inGlobalBlock = trimmed === '/*';
      continue;
    }
    if (!inGlobalBlock) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const val = trimmed.slice(colonIdx + 1).trim();
    if (key && val) result[key] = val;
  }
  return result;
}

function startStaticServer(headers) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let relPath = decodeURIComponent(reqUrl.pathname);
      if (relPath === '/') relPath = '/index.html';
      if (relPath.startsWith('/cdn-cgi/')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      const filePath = path.resolve(WEB_DIR, `.${relPath}`);
      if (!filePath.startsWith(WEB_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const mime = MIME_TYPES.get(ext) || 'application/octet-stream';
      res.writeHead(200, { ...headers, 'Content-Type': mime });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

async function main() {
  const cfHeaders = parseCloudflareHeaders(path.join(WEB_DIR, '_headers'));
  if (!cfHeaders['Content-Security-Policy']) {
    console.warn('WARN: No Content-Security-Policy header found in web/_headers');
  }
  const { server, url } = await startStaticServer(cfHeaders);
  let browser;
  try {
    const pw = process.env.PLAYWRIGHT_DIR
      ? createRequire(path.join(process.env.PLAYWRIGHT_DIR, 'package.json'))('playwright')
      : await import('playwright');
    const { chromium } = pw;
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();

    const cspViolations = [];
    const pageErrors = [];
    const failedAssets = [];

    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', e => {
        window.__cspViolations.push({
          directive: e.violatedDirective,
          blockedURI: e.blockedURI,
          sourceFile: e.sourceFile
        });
      });
    });

    page.on('pageerror', err => {
      pageErrors.push(err.message || String(err));
    });

    page.on('console', msg => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (/content security policy|refused to load|refused to execute/i.test(text)) {
          cspViolations.push({ console: text });
        }
      }
    });

    page.on('requestfailed', req => {
      const reqUrl = req.url();
      const type = req.resourceType();
      if (reqUrl.includes('/cdn-cgi/') || reqUrl.includes('workers.dev') || reqUrl.includes('generativelanguage.googleapis.com')) {
        return;
      }
      if (['stylesheet', 'script', 'font'].includes(type)) {
        failedAssets.push({ url: reqUrl, type, reason: req.failure()?.errorText || 'failed' });
      }
    });

    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
    await page.waitForTimeout(1500);

    const domViolations = await page.evaluate(() => window.__cspViolations || []);
    for (const v of domViolations) cspViolations.push(v);

    if (cspViolations.length > 0 || pageErrors.length > 0 || failedAssets.length > 0) {
      console.error('Frontend CSP / runtime smoke check FAILED:');
      if (cspViolations.length > 0) console.error('CSP violations:', JSON.stringify(cspViolations, null, 2));
      if (pageErrors.length > 0) console.error('Page errors:', JSON.stringify(pageErrors, null, 2));
      if (failedAssets.length > 0) console.error('Failed assets:', JSON.stringify(failedAssets, null, 2));
      process.exitCode = 1;
    } else {
      console.log('PASS: No CSP violations, uncaught JS errors, or failed CSS/JS/font assets detected.');
    }
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

main().catch(err => {
  console.error('Smoke check crashed:', err);
  process.exit(1);
});
