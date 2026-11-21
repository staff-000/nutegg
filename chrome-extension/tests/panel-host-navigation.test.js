const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { code } = require('./helpers/extractor-harness');

function fixture(t) {
  const dom = new JSDOM('<main><video></video></main>', {
    url: 'https://example.com/first', runScripts: 'outside-only',
  });
  t.after(() => dom.window.close());
  const win = dom.window;
  const timers = new Map();
  let sequence = 0, poll;
  win.setTimeout = fn => { timers.set(++sequence, fn); return sequence; };
  win.clearTimeout = id => timers.delete(id);
  win.setInterval = fn => { poll = fn; };
  win.NutEggPageIdentity = { capturePageKey: url => new URL(url).pathname };
  win.NutEggI18n = { t: key => key, initI18n() {} };
  win.NutEggPanelPageLayout = class { dispose() {} };
  win.chrome = { runtime: {
    id: 'extension', getURL: path => `chrome-extension://extension/${path}`,
    sendMessage: async () => ({}),
  } };
  win.eval(code('src/panel/content-host.js'));
  const send = data => win.__nuteggPanelMessage(data, { id: 'extension' }, () => {});
  const show = () => send({ action: 'nutegg-panel-show', grant: 'grant', automatic: true,
    settings: { side: 'right', width: 420 } });
  return { win, poll: () => poll(), send, show, host: () => win.document.querySelector('[data-nutegg-ui]') };
}

test('a fast cached opening after SPA navigation survives the later URL poll and video hydration', t => {
  const f = fixture(t);
  f.show();
  const previous = f.host();
  f.win.history.pushState(null, '', '/cached-video');
  // The worker can deliver the cached opening before the 750ms host poll.
  f.show();
  const current = f.host();
  assert.notEqual(current, previous);
  f.poll();
  assert.equal(f.host(), current);
  f.send({ action: 'capture-navigation' });
  f.win.document.querySelector('video').dispatchEvent(new f.win.Event('loadedmetadata'));
  f.poll();
  assert.equal(f.host(), current);
});

test('navigation notifications remove only the old page panel and later polls preserve the new one', t => {
  const f = fixture(t);
  f.show();
  f.win.history.pushState(null, '', '/second');
  f.send({ action: 'capture-navigation' });
  assert.equal(f.host(), null);
  f.show();
  const current = f.host();
  f.poll();
  assert.equal(f.host(), current);
  f.win.history.replaceState(null, '', '/second?tracking=changed');
  f.poll();
  assert.equal(f.host(), current);
  f.win.history.pushState(null, '', '/third');
  f.poll();
  assert.equal(f.host(), null);
});
