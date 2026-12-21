// Checks for one scenario of tests/smoke.sh, over the DevTools protocol (Node 22+).
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';

const { SMOKE_SCENARIO: scenario, SMOKE_PORT: port, SMOKE_HOME: home, SMOKE_APP_PID: appPid } = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const x = (cmd) => execSync(`xdotool ${cmd}`);
const pass = (what) => console.log(`  ok ${what}`);
setTimeout(() => { console.error('timed out'); process.exit(1); }, 90000).unref();

async function until(what, ms, check) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) {
    const value = await Promise.resolve().then(check).catch(() => null);
    if (value) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Evaluates JavaScript in the first DevTools target of this type.
async function attach(type) {
  const target = await until(`${type} target`, 40000, async () =>
    (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
      .find((t) => t.type === type && t.url.startsWith('https://web.whatsapp.com/')));
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (pending.has(m.id)) pending.get(m.id)(m.result);
  };
  let id = 0;
  return (expression) => new Promise((resolve, reject) => {
    pending.set(++id, (r) => (r.exceptionDetails ? reject(new Error(JSON.stringify(r.exceptionDetails))) : resolve(r.result.value)));
    ws.send(JSON.stringify({
      id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true },
    }));
  });
}

const page = await attach('page');
const items = () => (fs.existsSync(`${home}/items`) ? fs.readFileSync(`${home}/items`, 'utf8').trim() : '');

const scenarios = {
  // Started in the tray: must count as hidden, or nothing is throttled or reclaimed.
  async hidden() {
    await sleep(5000);
    assert.equal(await page('document.visibilityState'), 'hidden');
    pass('a window that starts in the tray is hidden for the page');
    const [bus, path] = (await until('tray icon', 5000, items)).split('\n').pop().split(' ');
    execSync(`gdbus call --session --dest ${bus} --object-path ${path} --method org.kde.StatusNotifierItem.Activate 0 0`);
    await until('visible page', 5000, async () => (await page('document.visibilityState')) === 'visible');
    pass('a tray click shows it');
  },

  // The panel starts 8 s after the app.
  async latetray() {
    await until('tray icon', 25000, items);
    pass('the tray icon registers when the panel starts later');
  },

  async crash() {
    await until('login page', 20000, () => page('document.readyState === "complete"'));
    process.kill(Number(appPid), 0);
    pass('recovers from a renderer crash while starting');
  },

  async visible() {
    const ua = await page('navigator.userAgent');
    assert.match(ua, /Chrome\/\d+\.0\.0\.0 Safari/);
    assert.equal(await (await attach('service_worker'))('navigator.userAgent'), ua);
    pass('page and service worker send the same Chrome user agent');

    assert.equal(await page('Notification.permission'), 'granted');
    assert.equal(await page('Notification.maxActions'), 0);
    assert.equal(await page('navigator.storage.persist()'), true);
    assert.equal(await page(`navigator.permissions.query({ name: 'geolocation' }).then((p) => p.state)`), 'denied');
    pass('permissions: notifications and persistent storage granted, location denied');

    assert.equal(await page(`(async () => {
      const ready = new Promise((r) => addEventListener('message', (e) => e.data === 'voipPopoutReady' && r('ready')));
      const w = open(location.origin + '/call/popout', '', 'width=640,height=544');
      const result = w ? await Promise.race([ready, new Promise((r) => setTimeout(r, 8000, 'not ready'))]) : 'blocked';
      if (w) w.close();
      return result;
    })()`), 'ready');
    assert.equal(await page(`open('https://web.whatsapp.com/other', '', 'width=640') === null`), true);
    pass('the call window opens, other popups do not');

    const share = page(`navigator.mediaDevices.getDisplayMedia({ video: true })
      .then((s) => { s.getTracks().forEach((t) => t.stop()); return 'shared'; }, (e) => e.name)`);
    await sleep(1500);
    x('key Down sleep 0.2 key Return');
    assert.equal(await share, 'shared');
    pass('a screen can be chosen and shared');

    const ratio = () => page('devicePixelRatio');
    const before = await ratio();
    x('mousemove 640 450 keydown ctrl click 4 keyup ctrl');
    await until('zoom in', 3000, async () => (await ratio()) > before);
    x('key ctrl+0');
    await until('zoom reset', 3000, async () => (await ratio()) === before);
    pass('Ctrl+wheel zooms, Ctrl+0 resets');

    fs.mkdirSync(`${home}/Downloads`, { recursive: true });
    await page(`for (let i = 0; i < 2; i++) {
      const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob(['file ' + i])), download: 'smoke.txt' });
      document.body.append(a); a.click(); a.remove();
    }`);
    const find = (name) => [home, `${home}/Downloads`].some((d) => fs.existsSync(`${d}/${name}`));
    await until('two downloads', 5000, () => find('smoke.txt') && find('smoke (1).txt'));
    pass('two downloads with the same name are both kept');
  },
};
await scenarios[scenario]();
process.exit(0);
