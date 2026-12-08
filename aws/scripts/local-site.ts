/**
 * Run the AWS version locally: the static site (../out) and the Lambda's API
 * router on one port, with an in-memory cache instead of DynamoDB.
 *
 *   cd aws && npm run local        # http://localhost:8787
 *
 * Real providers are live (same default as the Lambda). Build the site first
 * with `npm run build:static` in the repo root.
 */
import http from 'http';
import fs from 'fs';
import path from 'path';
import { routeRequest, type ResponseWriter } from '../lambda/src/api';
import { context } from '../lambda/src/handler';

const PORT = Number(process.env.PORT ?? 8787);
const SITE = path.join(__dirname, '..', '..', 'out');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.xml': 'application/xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (url.pathname.startsWith('/api/')) {
      const w: ResponseWriter = {
        start: (s, h) => res.writeHead(s, h),
        write: (c) => res.write(c),
        end: () => res.end(),
      };
      return routeRequest(req.method ?? 'GET', url.pathname, url.search.slice(1), w, context).catch((e) => {
        console.error(e);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    }
    // Same origin locally: an empty config makes the page call /api/... here.
    if (url.pathname === '/config.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    // S3 website semantics: directory -> index.html, missing -> 404.html.
    let file = path.join(SITE, decodeURIComponent(url.pathname));
    if (!file.startsWith(SITE)) return res.writeHead(400).end();
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    if (!fs.existsSync(file)) {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      return fs.createReadStream(path.join(SITE, '404.html')).pipe(res);
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  })
  .listen(PORT, () => console.log(`YoGolf (AWS build, local) on http://localhost:${PORT}`));
