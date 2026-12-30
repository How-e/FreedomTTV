const { test } = require('node:test');
const assert = require('node:assert/strict');
const launch = require('./chromium.cjs');

const releases = 'https://github.com/How-e/FreedomTTV/releases';

async function setup(t) {
  const ctx = await launch();
  t.after(() => ctx.close());
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const popup = await ctx.newPage();
  popup.setDefaultTimeout(6000);
  await popup.goto(new URL('/popup.html',worker.url()).href);
  await popup.click('#diagnostics');
  await popup.waitForSelector('#checkDaily:enabled');
  await worker.evaluate(() => {
    self.requests = [];
    self.fetch = async (url,options) => {
      requests.push([url,options.method]);
      return self.reply;
    };
  });
  const check = async (url,ok=true) => {
    await worker.evaluate(result => { self.reply = result; }, {url,ok});
    await popup.click('#checkNow');
    await popup.waitForSelector('#checkNow:enabled');
  };
  const badge = () => worker.evaluate(() => chrome.action.getBadgeText({}));
  return {worker,popup,check,badge};
}

test('the popup has one rounded surface and keeps the playback switches text only', async t => {
  const {popup} = await setup(t);
  assert.deepEqual(await popup.locator('main > label').allTextContents(),
    ['Live VOD fallback','Hide and mute remaining ads','Hide display ads']);
  assert.equal(await popup.locator('main > label svg').count(),0);
  assert.deepEqual(await popup.evaluate(() => [document.documentElement,document.body].map(el =>
    getComputedStyle(el).backgroundColor)), ['rgba(0, 0, 0, 0)','rgba(0, 0, 0, 0)']);
  assert.equal(await popup.locator('.popup').evaluate(el => getComputedStyle(el).borderRadius),'14px');
});

test('daily checks can be disabled independently of manual release notices', async t => {
  const {worker,popup,check,badge} = await setup(t);
  await popup.waitForFunction(async () => (await chrome.alarms.get('release-check'))?.periodInMinutes === 1440);
  await popup.uncheck('#checkDaily');
  await popup.waitForFunction(async () => !await chrome.alarms.get('release-check'));
  await check(releases+'/tag/v12.10.1');
  const link = popup.locator('#release');
  await link.waitFor();
  assert.equal(await link.getAttribute('href'),releases+'/tag/v12.10.1');
  assert.equal(await badge(),'↑');
  assert.deepEqual(await worker.evaluate(() => self.requests),[[releases+'/latest','HEAD']]);
  await popup.reload();
  await link.waitFor();
  await popup.click('#diagnostics');
  assert.equal(await popup.isChecked('#checkDaily'),false);
  await popup.check('#checkDaily');
  await popup.waitForFunction(async () => !!await chrome.alarms.get('release-check'));
  await check(releases);
  assert.equal(await badge(),'');
  assert.equal(await link.isVisible(),false);
});

test('private, malformed and older releases never produce an untrusted update link', async t => {
  const {popup,worker,check,badge} = await setup(t);
  const version = await worker.evaluate(() => chrome.runtime.getManifest().version);
  for (const url of [releases+'/tag/v0.0.1', releases+'/tag/v'+version, releases+'/tag/v14.0.0-rc',
    'https://example.invalid/releases/tag/v11.0.0',releases+'/tag/v12.3.4/extra']) {
    await check(url);
    assert.equal(await badge(),'');
    assert.equal(await popup.isVisible('#release'),false);
  }
  await check(releases+'/latest',false);
  assert.match(await popup.innerText('#releaseStatus'),/sign-in/);
  await check(releases+'/tag/v13.0.0');
  await check('https://github.com/login');
  assert.equal(await popup.getAttribute('#release','href'),releases+'/tag/v13.0.0');
});
