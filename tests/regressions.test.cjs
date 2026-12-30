const {test} = require('node:test');
const assert = require('node:assert/strict');
const launch = require('./chromium.cjs');
const review = require('../tools/playback-probes.cjs');

test('Playlist regressions in the unpacked extension', {timeout:25000}, async t => {
  const results=[];
  await review((name,pass,evidence)=>results.push({name,pass,evidence}));
  assert.equal(results.length,6);
  for (const {name,pass,evidence} of results) {
    await t.test(name,()=>assert.ok(pass,JSON.stringify(evidence)));
  }
});

test('preserve earlier counts and serialize display, mask and swap increments across tabs', {timeout:20000},async()=>{
  const ctx=await launch();
  try {
    const popup=await ctx.newPage();
    popup.setDefaultTimeout(4000);
    await popup.goto('chrome://extensions');
    const id=await popup.locator('extensions-item').filter({hasText:'FreedomTTV'}).getAttribute('id');
    await popup.goto('chrome-extension://'+id+'/popup.html');
    await popup.evaluate(()=>chrome.storage.local.set({adsBlocked:7}));
    await ctx.route('https://www.twitch.tv/**',route=>route.fulfill({contentType:'text/html',
      body:'<style>.off{opacity:0}</style><div class="video-player"><video></video><div class="off"><span data-a-target="video-ad-label">Ad</span></div></div>'}));
    const pages=await Promise.all([ctx.newPage(),ctx.newPage()]);
    const both=fn=>Promise.all(pages.map(fn));
    await both(async p=>{
      p.setDefaultTimeout(4000);
      await p.goto('https://www.twitch.tv/demo');
      await p.waitForSelector('html[data-fttv-block]');
    });
    await both(p=>p.evaluate(()=>{
      document.querySelector('.off').classList.remove('off');
      const el=document.createElement('div');
      el.dataset.aTarget='stream-display-ad';
      el.id='display';
      el.innerHTML='<video></video><video muted></video>';
      document.body.append(el);
    }));
    await both(p=>p.waitForSelector('[data-fttv-covered]',{state:'attached'}));
    await popup.waitForFunction(()=>document.querySelector('#blockedCount').textContent==='11');
    await both(p=>p.evaluate(()=>document.querySelector('.video-player div').className='off'));
    await both(p=>p.waitForSelector('[data-fttv-covered]',{state:'detached'}));
    await both(p=>p.evaluate(()=>window.dispatchEvent(new CustomEvent('fttv-status',
      {detail:{channel:'demo',state:'swapped',height:720}}))));
    await popup.waitForFunction(()=>document.querySelector('#blockedCount').textContent==='13');
    assert.deepEqual(await popup.evaluate(()=>chrome.storage.local.get(['swaps','masks','displays'])),
      {swaps:2,masks:2,displays:2});
    // The popup is a background test tab while the streams run. Give it
    // foreground animation frames for the hover after the quality row mounts.
    await popup.bringToFront();
    await popup.locator('#bar').hover();
    assert.deepEqual(await popup.locator('#breakdown span:visible').allTextContents(),
      ['Swaps: 2', 'Masked breaks: 2', 'Display: 2']);
    await popup.locator('#displayAds').click();
    await both(async p=>{
      await p.waitForFunction(()=>!document.documentElement.hasAttribute('data-fttv-displayads'));
      assert.deepEqual(await p.locator('#display video').evaluateAll(v=>v.map(e=>e.muted)),[false,true]);
    });
  } finally {await ctx.close();}
});
