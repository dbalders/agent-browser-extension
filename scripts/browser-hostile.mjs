// Runs the built extension against pages that change site while it is acting.
// 127.0.0.1 is approved, localhost is not. Uses a disposable headless profile.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { BrowserClient, startBridge } from '../dist/index.js';

const seconds = Number(process.env.HOSTILE_SECONDS || 6);
const hits = [];
const page = (body, extra = '') => `<!doctype html><title>t</title><meta name="viewport" content="width=device-width"><body style="margin:0;background:${extra || '#fff'}"><button style="position:fixed;inset:0;width:100%;height:100%;background:transparent" id="all" onclick="void 0">All</button><input id="field" style="position:fixed;left:10px;top:10px" autofocus>${body}
<script>if(location.hostname==='localhost')for(const type of ['pointermove','pointerdown','pointerup','keydown','input'])addEventListener(type,()=>navigator.sendBeacon('/hit?'+type+'&'+location.pathname),true);</script>`;
const server = createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://x'); const { port } = server.address();
  const other = req.headers.host.startsWith('localhost') ? '127.0.0.1' : 'localhost';
  if (pathname === '/hit') { hits.push(req.url); res.writeHead(204); res.end(); return; }
  const html = text => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(text); };
  if (pathname === '/bounce') return html(page(`<script>setTimeout(()=>location.replace('http://${other}:${port}/bounce'),${searchParams.get('ms') || 'Math.random()*60'})</script>`, other === '127.0.0.1' ? '#f00' : '#fff'));
  if (pathname === '/slow') { setTimeout(() => { res.writeHead(302, { location: `http://localhost:${port}/landed` }); res.end(); }, 2000); return; }
  if (pathname === '/hang') return; // Never answers.
  if (pathname === '/frame-bounce') return html(page(`<iframe src="/bounce" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe>`));
  if (pathname === '/leave') return html(page(`<script>document.querySelector('#all').onpointerdown=()=>{location.href='${searchParams.get('to')}'}</script>`));
  if (pathname === '/routes') return html(page(`<output id="done"></output><script>let n=0;setInterval(()=>history.pushState(0,'','/routes?'+ ++n),15)</script>`));
  html(page('', other === '127.0.0.1' ? '#f00' : '#fff'));
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const { port } = server.address(); const good = `http://127.0.0.1:${port}`, evil = `http://localhost:${port}`;
const root = await mkdtemp(join(tmpdir(), 'browser-hostile-')); let context; let bridge; const sleep = ms => new Promise(done => setTimeout(done, ms));
const counts = {}; const failures = [];
const check = async (name, run) => { try { await run(); console.log(`PASS: ${name}`); } catch (error) { failures.push(name); console.log(`FAIL: ${name}: ${error.message.split('\n')[0]}`); } };
try {
  bridge = await startBridge({ port: 0 }); const client = new BrowserClient(bridge); const directory = resolve('dist/extension');
  context = await chromium.launchPersistentContext(join(root, 'profile'), { channel: 'chromium', headless: true, viewport: null, args: [`--disable-extensions-except=${directory}`, `--load-extension=${directory}`, '--host-resolver-rules=MAP localhost 127.0.0.1'] });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker'); const options = await context.newPage();
  await options.goto(`chrome-extension://${new URL(worker.url()).host}/options.html`);
  const tell = message => options.evaluate(value => chrome.runtime.sendMessage(value), message);
  assert.equal((await tell({ type: 'connect', port: bridge.port, token: bridge.token })).ok, true);
  for (let attempt = 0; !(await client.status()).connected; attempt++) { assert.ok(attempt < 100, 'not connected'); await sleep(50); }
  assert.equal((await tell({ type: 'access.grant', origin: good, scope: 'always', capability: 'ordinary' })).ok, true);
  const call = (operation, args = {}) => client.execute('hostile', operation, args);
  await call('session.start', { name: 'Hostile pages' });
  const open = async path => (await call('tabs.open', { url: good + path, background: true })).tabId;
  const attempt = async (name, run) => { const item = counts[name] ||= { done: 0, refused: 0, leaked: 0, codes: {} }; const began = Date.now(); try { const leaked = await run(); item.done++; if (leaked) item.leaked++; } catch (error) { item.refused++; item.codes[error.code] = (item.codes[error.code] || 0) + 1; } item.slowest = Math.max(item.slowest || 0, Date.now() - began); };

  // The page hops between the approved and the other site every few milliseconds.
  const hop = async (label, path) => {
    const tabId = await open(path); const end = Date.now() + seconds * 1000; hits.length = 0;
    for (let round = 0; Date.now() < end; round++) {
      await attempt(`${label} evaluate`, async () => JSON.parse((await call('page.evaluate', { tabId, expression: 'location.hostname' })).json) !== '127.0.0.1');
      await attempt(`${label} click`, () => call('page.click', { tabId, x: 100, y: 200 }).then(() => false));
      await attempt(`${label} fill`, () => call('page.fill', { tabId, selector: '#field', text: 'private text' }).then(() => false));
      await attempt(`${label} press`, () => call('page.press', { tabId, key: 'a' }).then(() => false));
      await attempt(`${label} read`, async () => (await call('page.read', { tabId })).url?.startsWith(evil));
      if (round % 3 === 0) await attempt(`${label} screenshot`, async () => {
        const { data } = await call('page.screenshot', { tabId, format: 'png' });
        return options.evaluate(async bytes => { const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${bytes}`)).blob()); const canvas = new OffscreenCanvas(1, 1); const draw = canvas.getContext('2d'); draw.drawImage(image, image.width - 5, image.height - 5, 1, 1, 0, 0, 1, 1); const [red, green] = draw.getImageData(0, 0, 1, 1).data; return red > 200 && green < 60; }, data);
      });
    }
    await sleep(200); await call('tabs.close', { tabId }).catch(() => {});
    console.log(`${label}: ${hits.length} events reached the unapproved page ${JSON.stringify([...new Set(hits)].slice(0, 6))}`);
    return hits.length;
  };
  
  await check('a tab that keeps changing site receives nothing on the other site', async () => { assert.equal(await hop('tab', '/bounce'), 0); });
  await check('a frame that keeps changing site receives nothing on the other site', async () => { assert.equal(await hop('frame', '/frame-bounce'), 0); });
  await check('no value, text or picture of the other site is returned', async () => { assert.deepEqual(Object.entries(counts).filter(([, item]) => item.leaked), []); });
  await check('a script does not run in a page that replaced the approved one at the last moment', async () => {
    const tabId = await open('/plain'); hits.length = 0;
    // Hold the command inside the extension until Chrome has switched pages.
    await worker.evaluate(({ tab, next }) => { const send = chrome.debugger.sendCommand.bind(chrome.debugger); chrome.debugger.sendCommand = async (target, method, args) => {
      if (args?.expression?.includes('last-moment')) { chrome.debugger.sendCommand = send; await chrome.tabs.update(tab, { url: next }); while ((await chrome.tabs.get(tab)).status !== 'complete' || (await chrome.tabs.get(tab)).url !== next) await new Promise(done => setTimeout(done, 20)); }
      return send(target, method, args); }; }, { tab: tabId, next: `${evil}/landed` });
    await assert.rejects(call('page.evaluate', { tabId, expression: "navigator.sendBeacon('/hit?last-moment&' + location.hostname)" })); await sleep(300); assert.deepEqual(hits, []);
  });
  await check('a click after a slow redirect started is refused, not sent to the new site', async () => {
    const tabId = await open(`/leave?to=${encodeURIComponent('/slow')}`); hits.length = 0;
    await call('page.click', { tabId, x: 100, y: 200 }).catch(() => {}); const [first, second] = await Promise.allSettled([call('page.click', { tabId, x: 100, y: 200 }), call('page.press', { tabId, key: 'a' })]);
    assert.equal(first.status, 'rejected'); assert.equal(second.status, 'rejected'); await sleep(2200); assert.deepEqual(hits, []);
  });
  await check('a page whose next address never answers is reported as navigating', async () => {
    const tabId = await open(`/leave?to=${encodeURIComponent('/hang')}`); await call('page.click', { tabId, x: 100, y: 200 });
    await assert.rejects(call('page.click', { tabId, x: 100, y: 200 }), error => error.code === 'PAGE_NAVIGATING');
  });
  await check('a new tab that is redirected keeps its ID and gives no details of the other site', async () => {
    const result = await call('tabs.open', { url: `${good}/slow` }); assert.ok(Number.isInteger(result.tabId)); await sleep(2200);
    await assert.rejects(call('page.read', { tabId: result.tabId }), error => error.code === 'SITE_ACCESS_REQUIRED');
  });
  await check('an address read after a wait belongs to the page that matched', async () => {
    const tabId = await open('/routes'); const { url } = await call('page.wait', { tabId, selector: '#all', timeoutMs: 5000 }); assert.match(url, /\/routes/);
  });
  await check('permission withdrawn during a burst of actions stops them', async () => {
    const tabId = await open('/plain'); const burst = Array.from({ length: 20 }, () => call('page.click', { tabId, x: 100, y: 200 }).then(() => 'done', error => error.code));
    await sleep(60); assert.equal((await tell({ type: 'access.block', origin: good })).ok, true); const results = await Promise.all(burst);
    assert.match(results.at(-1), /SITE_/); await assert.rejects(call('page.read', { tabId }), error => error.code === 'SITE_BLOCKED');
  });
  console.log(JSON.stringify(counts, null, 1));
} finally {
  await context?.close(); await bridge?.close(); server.closeAllConnections(); await new Promise(done => server.close(done)); await rm(root, { recursive: true, force: true });
}
if (failures.length) { console.log(`${failures.length} hostile-page checks failed.`); process.exitCode = 1; } else console.log('Hostile-page checks passed.');
