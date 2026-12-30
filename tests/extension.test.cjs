const { test } = require('node:test');
const assert = require('node:assert/strict');
const launch = require('./chromium.cjs');

test('popup shows the live breakdown on hover and focus and collapses secondary settings', {timeout:15000}, async () => {
  const context = await launch();
  try {
    const popup = await context.newPage();
    popup.setDefaultTimeout(3000);
    await popup.goto('chrome://extensions');
    const id = await popup.locator('extensions-item').filter({hasText:'FreedomTTV'}).getAttribute('id');
    await popup.goto('chrome-extension://' + id + '/popup.html');
    await popup.waitForSelector('#block:checked');
    await popup.getByText('Protection activity', {exact:true}).waitFor();
    const bar = popup.locator('#bar');
    const tip = popup.locator('#breakdown');
    assert.equal(await tip.isVisible(), false);
    assert.equal(await bar.locator('span:visible').count(), 0);
    await bar.hover();
    assert.deepEqual(await tip.locator('span:visible').allTextContents(),
      ['Swaps: 0', 'Masked breaks: 0', 'Display: 0']);
    await popup.evaluate(() => chrome.storage.local.set({adsBlocked:27}));
    await popup.getByText('27', {exact:true}).waitFor();
    assert.equal(await bar.locator('span:visible').count(), 0);
    assert.deepEqual(await tip.locator('span').allTextContents(),
      ['Swaps: 0', 'Masked breaks: 0', 'Display: 0']);
    await popup.evaluate(() => chrome.storage.local.set({adsBlocked:34, swaps:2, masks:3, displays:2}));
    await tip.getByText('Masked breaks: 3').waitFor();
    assert.equal(await popup.locator('#blockedCount').innerText(), '34');
    assert.deepEqual(await tip.locator('span:visible').allTextContents(),
      ['Swaps: 2', 'Masked breaks: 3', 'Display: 2']);
    const fractions = await bar.locator('span').evaluateAll(nodes =>
      nodes.map(node => node.offsetWidth / node.parentElement.offsetWidth));
    assert.equal(fractions.length, 3);
    [2,3,2].forEach((value, i) => assert.ok(Math.abs(fractions[i] - value/7) < .01));
    await popup.locator('header').hover();
    assert.equal(await tip.isVisible(), false);
    await popup.locator('#block').focus();
    await popup.keyboard.press('Tab');
    await tip.waitFor();
    await popup.keyboard.press('Escape');
    assert.equal(await tip.isVisible(), false);
    await popup.evaluate(() => chrome.storage.local.set({displays:29}));
    await bar.hover();
    await tip.getByText('Display: 29').waitFor();
    assert.equal(await popup.locator('#blockedCount').innerText(), '34');
    assert.equal(await bar.locator('span:visible').count(), 3);

    const layout = popup.locator('summary');
    const chat = popup.locator('#chat');
    assert.equal(await chat.isVisible(), false);
    await layout.click();
    assert.equal(await popup.locator('details input:visible').count(), 4);
    await chat.click();
    await layout.press('Enter');
    assert.equal(await chat.isVisible(), false);
    await popup.reload();
    await popup.waitForSelector('#block:checked');
    assert.equal(await chat.isVisible(), false);
    await layout.press('Space');
    assert.equal(await chat.isChecked(), true);
  } finally { await context.close(); }
});

test('widening Twitch keeps native controls inside the clipped player and clickable', {timeout:20000}, async () => {
  const context = await launch();
  try {
    const popup = await context.newPage();
    await popup.goto('chrome://extensions');
    const id = await popup.locator('extensions-item').filter({hasText:'FreedomTTV'}).getAttribute('id');
    await popup.goto('chrome-extension://' + id + '/popup.html');
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    await page.setViewportSize({width:1913,height:962});
    await context.route('**/*', route => route.fulfill({contentType:'text/html',body:`
      <style>
        body {display:flex;margin:50px 0 0}
        .side-nav {width:240px} .right-column {width:340px}
        .persistent-player {flex:1;overflow:hidden;max-height:calc(100vh - 160px)}
        .tw-aspect {position:relative;overflow:hidden}
        .spacer {padding-bottom:56.25%}
        .video-player,video {position:absolute;inset:0;width:100%;height:100%}
        .player-controls {position:absolute;bottom:0;display:flex;justify-content:space-between;width:100%;height:50px}
      </style>
      <div class="side-nav"></div>
      <div class="persistent-player"><div class="tw-aspect">
        <div class="spacer"></div><div class="video-player"><video></video>
          <div class="player-controls"><button>Pause</button><input type="range"><button>Settings</button></div>
        </div>
      </div></div><div class="right-column"></div>`}));
    await page.goto('https://www.twitch.tv/example');
    await page.waitForSelector('html[data-fttv-block]');
    await popup.locator('summary').click();
    for (const [toggle,width] of [['sidebar',1573],['chat',1913],['sidebar',1673],['chat',1333]]) {
      await popup.locator('#'+toggle).click();
      await page.waitForFunction(w => document.querySelector('.video-player').offsetWidth===w,width);
      const box = await page.locator('.video-player').boundingBox();
      assert.ok(Math.abs(box.height - Math.min(802,width*9/16)) < 1);
      for (const control of ['button:first-child','input','button:last-child']) {
        await page.locator(control).click({trial:true});
      }
    }
  } finally { await context.close(); }
});

test('unpacked Chromium extension applies settings, handles a failed swap, restores audio and survives navigation', {timeout: 30000}, async () => {
  const context = await launch();
  try {
    const popup = await context.newPage();
    await popup.goto('chrome://extensions');
    const ext = popup.locator('extensions-item').filter({hasText:'FreedomTTV'});
    const id = await ext.getAttribute('id', {timeout:5000});
    await popup.goto('chrome-extension://' + id + '/popup.html');
    await popup.waitForSelector('#block:checked');
    assert.equal(await popup.locator('label small').count(), 0);
    assert.equal(await popup.locator('#testState').isVisible(), false);
    assert.equal(await popup.locator('#blockedCount').textContent(), '0');
    if (process.env.POPUP_IMAGE) await popup.locator('body').screenshot({path:process.env.POPUP_IMAGE});
    const page = await context.newPage();
    const media = 'https://video.playlist.ttvnw.net/v1/demo.m3u8';
    let dirty = true;
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.protocol === 'chrome-extension:') return route.continue();
      const text = body => route.fulfill({ body, headers: {'Access-Control-Allow-Origin': '*'} });
      if (url.host === 'www.twitch.tv') return route.fulfill({contentType:'text/html', body:
        '<div class="video-player"><video></video><video muted></video><div class="extension-view">overlay</div><button>control</button></div>' +
        '<div class="extension-view" id="panel">panel</div><div class="side-nav">sidebar</div><div class="right-column">chat</div>' +
        '<div class="extensions-video-overlay-size-container">companion</div><div class="extensions-dock__layout">dock</div>' +
        '<div data-test-selector="sda-wrapper">ad</div><div class="front-page-carousel">home</div>'});
      if (url.host === 'assets.twitch.tv') return route.fulfill({contentType:'text/javascript', body:
        'onmessage = async ({data}) => {await (await fetch(data)).text(); postMessage("done")}'} );
      if (url.host === 'usher.ttvnw.net') return text('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1.4D402A"\n' + media);
      if (url.href === media) return text('#EXTM3U\n#EXTINF:2.0,' + (dirty?'Amazon|99':'live') + '\nhttps://v.ttvnw.net/segment.ts');
      return route.abort();
    });
    await page.goto('https://www.twitch.tv/example');
    await page.waitForSelector('html[data-fttv-overlays]');
    const visible = selector => page.locator(selector).isVisible();
    assert.equal(await visible('.video-player .extension-view'), false);
    assert.equal(await visible('.extensions-video-overlay-size-container'), false);
    assert.equal(await visible('.extensions-dock__layout'), false);
    assert.equal(await visible('#panel'), true);
    assert.equal(await visible('button'), true);
    assert.equal(await visible('[data-test-selector="sda-wrapper"]'), false);
    await popup.locator('summary').click();
    for (const [key, selector] of [['overlays','.video-player .extension-view'],['chat','.right-column'],['sidebar','.side-nav'],['carousel','.front-page-carousel']]) {
      await popup.locator('#' + key).click();
      await page.locator(selector).waitFor({ state: key === 'overlays' ? 'visible' : 'hidden', timeout: 2500 });
    }
    await page.evaluate(() => {
      const url = URL.createObjectURL(new Blob(["importScripts('https://assets.twitch.tv/assets/amazon-ivs-wasmworker.min-test.js')"]));
      window.worker = new Worker(url);
      window.poll = path => new Promise(done => { worker.onmessage = done; worker.postMessage(path); });
      return poll('https://usher.ttvnw.net/api/channel/hls/example.m3u8').then(()=>true);
    });
    const poll = () => page.evaluate(url => poll(url).then(()=>true), media);
    const audio = () => page.locator('video').evaluateAll(v => v.map(el=>el.muted));
    const waitBlocked = count => popup.waitForFunction(
      expected => document.getElementById('blockedCount').textContent === expected,
      String(count), {timeout: 3000}
    );
    await poll();
    await page.waitForSelector('[data-fttv-covered]', {state:'attached',timeout:3000});
    assert.deepEqual(await audio(), [true,true]);
    await waitBlocked(1);
    await popup.locator('#cover').click();
    await page.waitForSelector('[data-fttv-covered]', {state:'detached'});
    assert.deepEqual(await audio(), [false,true]);
    await popup.locator('#cover').click();
    await page.waitForSelector('[data-fttv-covered]', {state:'attached'});
    await waitBlocked(1);
    await page.evaluate(() => {
      history.pushState({}, '', '/different');
      document.body.append(document.createElement('main'));
    });
    await page.waitForSelector('[data-fttv-covered]', {state:'detached'});
    assert.deepEqual(await audio(), [false,true]);
    await poll();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => done(true))));
    assert.equal(await page.locator('[data-fttv-covered]').count(), 0);
    await page.evaluate(() => history.pushState({}, '', '/example'));
    await poll();
    await page.waitForSelector('[data-fttv-covered]', {state:'attached'});
    await waitBlocked(2);
    dirty = false;
    await poll();
    await page.waitForSelector('[data-fttv-covered]', {state:'detached'});
    assert.deepEqual(await audio(), [false,true]);
    await page.evaluate(() => {
      const label = document.createElement('div');
      label.dataset.aTarget = 'video-ad-countdown';
      label.innerText = '30';
      document.querySelector('.video-player').append(label);
    });
    await page.waitForSelector('[data-fttv-covered]', {state:'attached'});
    await waitBlocked(3);
    await page.evaluate(() => {
      const wrapper = document.createElement('div');
      wrapper.dataset.testSelector = 'sda-wrapper';
      const inner = document.createElement('div');
      inner.dataset.aTarget = 'stream-display-ad';
      const video = document.createElement('video');
      inner.append(video);
      wrapper.append(inner);
      document.body.append(wrapper);
    });
    await waitBlocked(4);
    await popup.locator('#block').click();
    await page.waitForSelector('[data-fttv-covered]', {state:'detached'});
    assert.deepEqual(await audio(), [false,true,true]);
    await page.reload();
    await page.waitForSelector('html[data-fttv-chat]');
    assert.equal(await visible('.video-player .extension-view'), true);
    assert.equal(await visible('.right-column'), false);
    assert.equal(await page.locator('html').getAttribute('data-fttv-block'), null);
    await popup.reload();
    await popup.waitForSelector('#blockedCount');
    await waitBlocked(4);
    await popup.locator('#block').click();
    await page.waitForSelector('html[data-fttv-block]');
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('fttv-status', {
        detail: { channel: 'example', state: 'swapped', source: 'embed', height: 1080 }
      }));
    });
    await waitBlocked(5);
    await popup.waitForFunction(
      () => document.getElementById('status').textContent === 'Ad break · Direct backup at 1080p',
      undefined, { timeout: 3000 }
    );
  } finally { await context.close(); }
});
