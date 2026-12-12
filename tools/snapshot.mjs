// Keep a private, local snapshot of the demo so this project keeps working if
// the original site changes or disappears. The snapshot itself is the ./cache
// folder the proxy fills; it is never committed (the demo's code and art belong
// to its authors). Only snapshot-manifest.json (file names + SHA-256) is.
//
//   node tools/snapshot.mjs manifest        write snapshot-manifest.json from ./cache
//   node tools/snapshot.mjs verify          check ./cache against the manifest
//   node tools/snapshot.mjs pack            verify, then archive ./cache to snapshots/afterlight-<date>.tar.gz
//   node tools/snapshot.mjs restore <file>  unpack an archive into ./cache and verify it
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, 'cache');
const MANIFEST = path.join(ROOT, 'snapshot-manifest.json');
const ARCHIVES = path.join(ROOT, 'snapshots');

function listCache(dir = CACHE, base = '') {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const rel = base + '/' + e.name;
    if (e.isDirectory()) return listCache(path.join(dir, e.name), rel);
    return e.name.endsWith('.meta') ? [] : [rel];
  }).sort();
}
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function scan() {
  const files = {};
  for (const rel of listCache()) {
    const file = path.join(CACHE, rel);
    files[rel] = { size: fs.statSync(file).size, sha256: sha256(file) };
  }
  return files;
}

function verify() {
  if (!fs.existsSync(MANIFEST)) throw new Error('No snapshot-manifest.json yet: run `manifest` first.');
  const want = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).files;
  const have = scan();
  const missing = Object.keys(want).filter((k) => !have[k]);
  const changed = Object.keys(want).filter((k) => have[k] && have[k].sha256 !== want[k].sha256);
  const extra = Object.keys(have).filter((k) => !want[k]);
  console.log(`${Object.keys(want).length} files in the manifest, ${Object.keys(have).length} in ./cache`);
  for (const [label, list] of [['missing', missing], ['changed', changed], ['not in manifest', extra]]) {
    if (list.length) console.log(`  ${label}: ${list.length}\n    ${list.slice(0, 20).join('\n    ')}`);
  }
  const ok = !missing.length && !changed.length;
  console.log(ok ? 'Snapshot matches the manifest.' : 'Snapshot does NOT match the manifest.');
  return ok;
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'manifest') {
  const files = scan();
  if (!Object.keys(files).length) throw new Error('./cache is empty: load the page through the proxy first.');
  const entry = Object.keys(files).find((k) => /^\/assets\/index-[\w-]+\.js$/.test(k));
  const bytes = Object.values(files).reduce((a, f) => a + f.size, 0);
  fs.writeFileSync(MANIFEST, JSON.stringify({ upstream: 'https://afterlight-piscine-des-ormes.openai.chatgpt.site', entry, created: new Date().toISOString(), totalBytes: bytes, files }, null, 2) + '\n');
  console.log(`Wrote snapshot-manifest.json: ${Object.keys(files).length} files, ${(bytes / 1e6).toFixed(1)} MB, entry ${entry}`);
} else if (cmd === 'verify') {
  process.exit(verify() ? 0 : 1);
} else if (cmd === 'pack') {
  if (!verify()) process.exit(1);
  fs.mkdirSync(ARCHIVES, { recursive: true });
  const out = path.join(ARCHIVES, `afterlight-${new Date().toISOString().slice(0, 10)}.tar.gz`);
  execFileSync('tar', ['-czf', out, '-C', ROOT, 'cache']);
  console.log(`Archived ./cache to ${out} (${(fs.statSync(out).size / 1e6).toFixed(1)} MB). Keep it somewhere private.`);
} else if (cmd === 'restore') {
  if (!arg || !fs.existsSync(arg)) throw new Error('Usage: node tools/snapshot.mjs restore <archive.tar.gz>');
  if (fs.existsSync(CACHE)) fs.renameSync(CACHE, CACHE + '.before-restore-' + Date.now());
  execFileSync('tar', ['-xzf', path.resolve(arg), '-C', ROOT]);
  console.log('Restored ./cache (the previous one, if any, was renamed, not deleted).');
  process.exit(verify() ? 0 : 1);
} else {
  console.log('Usage: node tools/snapshot.mjs manifest | verify | pack | restore <archive>');
}
