// Smoke test: load the proxied page in Chrome with a fake headset, enter VR,
// pinch-walk forward, grab both eyes, exit VR.
//   node test/smoke.mjs <path-to-playwright-core> <out-dir>
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const [pwPath, outDir = '.'] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)(pwPath);
const here = path.dirname(fileURLToPath(import.meta.url));
const url = process.env.URL || 'https://localhost:8443/';

const browser = await chromium.launch({ channel: 'chrome', headless: false, args: ['--headless=new', '--ignore-certificate-errors', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, ignoreHTTPSErrors: true });
const logs = [];
page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.stack || e}`));
await page.addInitScript({ path: path.join(here, 'fake-xr.js') });
await page.goto(url);
try {
  await page.waitForFunction(() => document.getElementById('xr-status')?.textContent === 'Ready', null, { timeout: 180000 });
} catch (e) {
  console.log('status:', await page.textContent('#xr-status').catch(() => '?'), '| loader:', await page.textContent('#loading').catch(() => '?'));
  await page.screenshot({ path: path.join(outDir, 'stuck.png') });
  console.log(logs.join('\n'));
  await browser.close();
  process.exit(1);
}
console.log('hook ready; status:', await page.textContent('#xr-status'));
const scenario = process.env.SCENARIO === 'hand' ? { handFrom: 5, shotAt: [50, 90], pinchHandAt: 60 } : { pinchFrom: 20, pinchTo: 70, shotAt: [Number(process.env.SHOTAT || 90)] };
await page.evaluate((sc) => Object.assign(window.__fakeXR, sc), scenario);
const before = await page.evaluate(() => ({ ...window.afterlight.walker.motion.position, yaw: window.afterlight.walker.motion.yaw }));
await page.click('#xr-enter');
await page.waitForTimeout(500);
await page.evaluate(() => { window.dispatchEvent(new Event('blur')); document.dispatchEvent(new Event('visibilitychange')); }); // what Safari does when the immersive space opens
await page.waitForFunction((n) => (window.__fakeXR.shots || []).length >= n || window.__fakeXR.errors.length, scenario.shotAt.length, { timeout: 300000 });
const result = await page.evaluate(() => ({ frames: window.__fakeXR.frames, stats: window.__fakeXR.stats, errors: window.__fakeXR.errors, status: document.getElementById('xr-status').textContent, size: [window.afterlight.pipeline.width, window.afterlight.pipeline.height] }));
const after = await page.evaluate(() => ({ ...window.afterlight.walker.motion.position, yaw: window.afterlight.walker.motion.yaw }));
const shots = await page.evaluate(() => window.__fakeXR.shots || []);
shots.forEach((shot, i) => fs.writeFileSync(path.join(outDir, `xr-eyes-${i}.jpg`), Buffer.from(shot.split(',')[1], 'base64')));
await page.evaluate(() => { /* exit */ return navigator.xr.requestSession().then((s) => s.end()); });
await page.waitForTimeout(1500);
const exitState = await page.evaluate(() => ({ status: document.getElementById('xr-status').textContent, size: [window.afterlight.pipeline.width, window.afterlight.pipeline.height], hasOwnRender: Object.prototype.hasOwnProperty.call(window.afterlight.pipeline, 'render') }));
await page.screenshot({ path: path.join(outDir, 'after-exit.png') });
console.log(JSON.stringify({ before, after, result, exitState }, null, 2));
console.log(logs.filter((l) => !/Download the React DevTools/.test(l)).slice(-25).join('\n'));
await browser.close();
