// Unit tests for chromium-proto/util.js. Run: node --test tests/js/*.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  isWhatsApp, isCallPopout, wantsGpu, isSafeExternal, uniquePath, restoreBounds, unreadFromTitle, nextCrashDelay,
} = require('../../chromium-proto/util');

test('isWhatsApp accepts only WhatsApp Web itself', () => {
  assert.ok(isWhatsApp('https://web.whatsapp.com/'));
  assert.ok(isWhatsApp('https://web.whatsapp.com'));
  assert.ok(!isWhatsApp('https://whatsapp.com/foo'));
  assert.ok(!isWhatsApp('https://faq.whatsapp.com/'));
  assert.ok(!isWhatsApp('https://web.whatsapp.com:8443/'));
  assert.ok(isWhatsApp('https://WEB.WhatsApp.com/'));
  assert.ok(!isWhatsApp('http://web.whatsapp.com/'));
  assert.ok(!isWhatsApp('https://evilwhatsapp.com/'));
  assert.ok(!isWhatsApp('https://web.whatsapp.com.evil.org/'));
  assert.ok(!isWhatsApp('https://example.com/?next=https://web.whatsapp.com/'));
  assert.ok(!isWhatsApp('https://user@evil.org/web.whatsapp.com'));
  assert.ok(!isWhatsApp('about:blank'));
  assert.ok(!isWhatsApp('not a url'));
  assert.ok(!isWhatsApp(undefined));
});

test('isCallPopout matches only the call window', () => {
  assert.ok(isCallPopout('https://web.whatsapp.com/call/popout'));
  assert.ok(isCallPopout('https://web.whatsapp.com/call/popout?incoming_ring=1'));
  assert.ok(isCallPopout('https://web.whatsapp.com/web.whatsapp.com'));
  assert.ok(!isCallPopout('https://web.whatsapp.com/'));
  assert.ok(!isCallPopout('https://web.whatsapp.com/call/popout/../../x'));
  assert.ok(!isCallPopout('https://evil.org/call/popout'));
  assert.ok(!isCallPopout('about:blank'));
  assert.ok(!isCallPopout(''));
});

test('wantsGpu goes by screen size unless told otherwise', () => {
  assert.equal(wantsGpu({}, undefined), false); // first start: size not known yet
  assert.equal(wantsGpu({}, 1920 * 1080), false);
  assert.equal(wantsGpu({}, 2560 * 1440), false);
  assert.equal(wantsGpu({}, 3840 * 2160), true);
  assert.equal(wantsGpu({ WALITE_GPU: '1' }, 0), true);
  assert.equal(wantsGpu({ WALITE_GPU: '0' }, 3840 * 2160), false);
  assert.equal(wantsGpu({ WALITE_NO_GPU: '1' }, 3840 * 2160), false);
  assert.equal(wantsGpu({ WALITE_GPU: '' }, 3840 * 2160), true);
  assert.equal(wantsGpu({}, 'garbage'), false);
});

test('isSafeExternal allows only http(s), mailto and tel', () => {
  for (const ok of ['https://example.com', 'HTTP://example.com/x', 'mailto:a@b.c', 'tel:+994501234567']) {
    assert.ok(isSafeExternal(ok), ok);
  }
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'steam://run/1', 'smb://host/share',
    'data:text/html,hi', 'https:/broken', '', null, undefined, 42]) {
    assert.ok(!isSafeExternal(bad), String(bad));
  }
});

test('uniquePath never overwrites and never leaves the directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-test-'));
  try {
    assert.equal(uniquePath(dir, 'a.pdf'), path.join(dir, 'a.pdf'));
    fs.writeFileSync(path.join(dir, 'a.pdf'), '');
    assert.equal(uniquePath(dir, 'a.pdf'), path.join(dir, 'a (1).pdf'));
    fs.writeFileSync(path.join(dir, 'a (1).pdf'), '');
    assert.equal(uniquePath(dir, 'a.pdf'), path.join(dir, 'a (2).pdf'));
    assert.equal(uniquePath(dir, 'archive.tar.gz'), path.join(dir, 'archive.tar.gz'));
    assert.equal(uniquePath(dir, '../../etc/passwd'), path.join(dir, 'passwd'));
    assert.equal(uniquePath(dir, '..'), path.join(dir, 'whatsapp-download'));
    assert.equal(uniquePath(dir, '.'), path.join(dir, 'whatsapp-download'));
    assert.equal(uniquePath(dir, ''), path.join(dir, 'whatsapp-download'));
    assert.equal(uniquePath(dir, undefined), path.join(dir, 'whatsapp-download'));
    assert.equal(uniquePath(dir, '.bashrc'), path.join(dir, '.bashrc'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreBounds validates saved window bounds', () => {
  const screen = [{ x: 0, y: 0, width: 1920, height: 1080 }];
  assert.deepEqual(restoreBounds({ x: 10, y: 20, width: 1200, height: 800 }, screen),
    { x: 10, y: 20, width: 1200, height: 800 });
  // monitor that held the window is gone: keep the size, let the WM place it
  assert.deepEqual(restoreBounds({ x: 3000, y: 20, width: 1200, height: 800 }, screen),
    { width: 1200, height: 800 });
  assert.deepEqual(restoreBounds({ x: 0, y: 0, width: 100, height: 800 }, screen), { width: 1100, height: 760 });
  assert.deepEqual(restoreBounds({ x: 'a', y: 0, width: 1200, height: 800 }, screen), { width: 1100, height: 760 });
  assert.deepEqual(restoreBounds(undefined, screen), { width: 1100, height: 760 });
  assert.deepEqual(restoreBounds(null, []), { width: 1100, height: 760 });
});

test('unreadFromTitle parses the leading counter only', () => {
  assert.equal(unreadFromTitle('(3) WhatsApp'), 3);
  assert.equal(unreadFromTitle('(120) WhatsApp'), 120);
  assert.equal(unreadFromTitle('WhatsApp'), 0);
  assert.equal(unreadFromTitle('WhatsApp (2)'), 0);
  assert.equal(unreadFromTitle('(x) WhatsApp'), 0);
  assert.equal(unreadFromTitle(''), 0);
  assert.equal(unreadFromTitle(undefined), 0);
});

test('nextCrashDelay backs off on crash loops and resets after a quiet minute', () => {
  const st = { last: 0, delay: 0 };
  const delays = [];
  for (let i = 0; i < 9; i++) {
    st.delay = nextCrashDelay(st, 1e6 + i * 10000);
    delays.push(st.delay);
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  st.delay = nextCrashDelay(st, 1e6 + 80000 + 61000);
  assert.equal(st.delay, 1000);
});
