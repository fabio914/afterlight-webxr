// Local HTTPS proxy that serves the Afterlight demo with a WebXR driver injected.
//
//   node server.mjs            -> https://<this-mac>:8443/
//
// Everything is fetched from the original site on first request and cached in
// ./cache. Two files are patched on the way out:
//   - index.html: loads /xr/xr.js (our WebXR driver), drops the Cloudflare beacon
//   - assets/index-*.js: always publishes the demo's own debug hook
//     (window.afterlight = { renderer, camera, pipeline, walker, ... }), which
//     the original only exposes with ?qa
//
// Personal/local use only: the demo's code and art belong to its authors.

import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const UPSTREAM = process.env.UPSTREAM || 'afterlight-piscine-des-ormes.openai.chatgpt.site';
const PORT = Number(process.env.PORT || 8443);
// OFFLINE=1: serve only the local snapshot in ./cache and never contact the
// original site (so a redeploy upstream can't mix new files into the snapshot).
const OFFLINE = /^(1|true|yes)$/i.test(process.env.OFFLINE || '');
const CACHE = path.join(ROOT, 'cache');
const PUBLIC = path.join(ROOT, 'public');
const CERTS = path.join(ROOT, 'certs');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webp': 'image/webp', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.bin': 'application/octet-stream', '.wasm': 'application/wasm',
  '.pem': 'application/x-x509-ca-cert', '.svg': 'image/svg+xml',
};

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
}

// A local CA (installable on the headset as a profile) signs a separate server
// certificate. Apple's TLS stack is stricter with a single self-signed
// certificate that is both CA and server.
function ensureCert() {
  const f = (n) => path.join(CERTS, n);
  const read = () => ({ key: fs.readFileSync(f('key.pem')), cert: Buffer.concat([fs.readFileSync(f('cert.pem')), fs.readFileSync(f('ca.pem'))]) });
  if (['ca.pem', 'key.pem', 'cert.pem'].every((n) => fs.existsSync(f(n)))) return read();
  fs.rmSync(CERTS, { recursive: true, force: true });
  fs.mkdirSync(CERTS, { recursive: true });
  let host = 'localhost';
  try { host = execFileSync('scutil', ['--get', 'LocalHostName']).toString().trim() + '.local'; } catch {}
  const san = ['DNS:localhost', `DNS:${host}`, 'IP:127.0.0.1', ...lanAddresses().map((ip) => `IP:${ip}`)].join(',');
  console.log('Creating a local CA and a server certificate for', san);
  const ssl = (...args) => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'inherit'] });
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '800',
    '-keyout', f('ca-key.pem'), '-out', f('ca.pem'), '-subj', '/CN=Afterlight WebXR Local CA',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', f('key.pem'), '-out', f('server.csr'),
    '-subj', `/CN=${lanAddresses()[0] || 'localhost'}`);
  fs.writeFileSync(f('server.ext'), [
    'basicConstraints=critical,CA:FALSE',
    'keyUsage=critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    `subjectAltName=${san}`,
  ].join('\n') + '\n');
  ssl('x509', '-req', '-in', f('server.csr'), '-CA', f('ca.pem'), '-CAkey', f('ca-key.pem'), '-CAcreateserial',
    '-days', '397', '-sha256', '-extfile', f('server.ext'), '-out', f('cert.pem'));
  return read();
}

function fetchUpstream(pathname, redirects = 0) {
  return new Promise((resolve, reject) => {
    const req = https.get({
      host: UPSTREAM, path: pathname,
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Safari/605.1.15', 'accept-encoding': 'identity' },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
        res.resume();
        const next = new URL(res.headers.location, `https://${UPSTREAM}${pathname}`);
        return resolve(fetchUpstream(next.pathname + next.search, redirects + 1));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('upstream timeout')));
  });
}

const inflight = new Map();
async function getCached(pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.join(CACHE, rel);
  if (!file.startsWith(CACHE + path.sep)) throw Object.assign(new Error('bad path'), { status: 400 });
  if (fs.existsSync(file) && fs.statSync(file).isFile()) {
    const meta = fs.existsSync(file + '.meta') ? JSON.parse(fs.readFileSync(file + '.meta', 'utf8')) : {};
    return { status: 200, type: meta.type, body: fs.readFileSync(file) };
  }
  if (OFFLINE) {
    console.warn('!! not in the snapshot:', pathname);
    return { status: 404, type: 'text/plain', body: Buffer.from('not in the local snapshot') };
  }
  if (inflight.has(file)) return inflight.get(file);
  const job = fetchUpstream(pathname).then((r) => {
    // The site answers unknown paths with its index.html (200). Don't cache that
    // as e.g. a .js file: report it as missing instead.
    if (r.status === 200 && rel !== 'index.html' && /text\/html/.test(r.type || '') && !rel.endsWith('.html')) {
      return { status: 404, type: 'text/plain', body: Buffer.from('not found upstream') };
    }
    if (r.status === 200) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, r.body);
      fs.writeFileSync(file + '.meta', JSON.stringify({ type: r.type }));
    }
    return r;
  }).finally(() => inflight.delete(file));
  inflight.set(file, job);
  return job;
}

function patchHtml(html) {
  html = html.replace(/<script>\(function\(\)\{function c\(\)[\s\S]*?<\/script>/, '');
  return html.replace('</body>', '<script type="module" src="/xr/xr.js"></script>\n</body>');
}

function patchEntry(js) {
  const re = /[\w$]+&&\(window\.afterlight=/;
  if (!re.test(js)) console.warn('!! Could not find the afterlight debug hook in the entry bundle; the site may have changed.');
  js = js.replace(re, '(window.afterlight=');
  // The flashlight's shadow map and bounced-light update run inside the world's
  // draw call. Let xr.js skip them for the second eye (settings.xrShareTorch),
  // which then reuses the first eye's result.
  const torch = /(\w+)\.draw\((\w+),(\w+),(\w+)\.time\.value,(\w+),(\w+)\)/;
  if (!torch.test(js)) console.warn('!! Could not find the flashlight pass; both eyes will compute it.');
  return js.replace(torch, '($3.xrShareTorch||$1.draw($2,$3,$4.time.value,$5,$6))');
}

function send(res, status, type, body, cache = 'no-store') {
  res.writeHead(status, { 'content-type': type || 'application/octet-stream', 'cache-control': cache, 'content-length': body.length });
  res.end(body);
}

const server = https.createServer(ensureCert(), async (req, res) => {
  const t0 = Date.now();
  res.on('finish', () => {
    if (req.url === '/xr/log') return;
    const who = (req.socket.remoteAddress || '').replace('::ffff:', '');
    console.log(`${new Date().toISOString().slice(11, 19)} ${who} ${req.method} ${req.url} ${res.statusCode} ${Date.now() - t0}ms`);
  });
  const url = new URL(req.url, 'https://local');
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'text/plain', Buffer.from('bad path')); }
  try {
    if (pathname === '/xr/log' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { if (body.length < 20000) body += c; });
      req.on('end', () => { console.log('[headset]', body); send(res, 204, 'text/plain', Buffer.alloc(0)); });
      return;
    }
    if (pathname === '/xr/cert.pem') return send(res, 200, TYPES['.pem'], fs.readFileSync(path.join(CERTS, 'ca.pem')));
    if (pathname.startsWith('/xr/')) {
      const file = path.join(PUBLIC, pathname.slice(4));
      if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file)) return send(res, 404, 'text/plain', Buffer.from('not found'));
      return send(res, 200, TYPES[path.extname(file)], fs.readFileSync(file));
    }
    const r = await getCached(pathname);
    if (r.status !== 200) return send(res, r.status, r.type, r.body);
    const type = r.type || TYPES[path.extname(pathname)] || (pathname === '/' ? TYPES['.html'] : undefined);
    if (pathname === '/' || pathname === '/index.html') return send(res, 200, TYPES['.html'], Buffer.from(patchHtml(r.body.toString('utf8'))));
    if (/^\/assets\/index-[\w-]+\.js$/.test(pathname)) return send(res, 200, TYPES['.js'], Buffer.from(patchEntry(r.body.toString('utf8'))));
    send(res, 200, type, r.body, 'public, max-age=3600');
  } catch (e) {
    console.error(pathname, e.message);
    send(res, e.status || 502, 'text/plain', Buffer.from(String(e.message)));
  }
});

server.on('tlsClientError', (err, socket) => {
  console.log(`TLS error from ${(socket.remoteAddress || '').replace('::ffff:', '')}: ${err.code || ''} ${err.message}`);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(OFFLINE ? `\nAfterlight WebXR, offline: serving the snapshot in ./cache only` : `\nAfterlight WebXR proxy for https://${UPSTREAM}`);
  console.log(`  https://localhost:${PORT}/`);
  for (const ip of lanAddresses()) console.log(`  https://${ip}:${PORT}/   <- open this on the Vision Pro`);
  console.log('');
});
