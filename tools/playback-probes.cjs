// Offline review probes. All site/worker responses are local. Exit 1 for
// unmet expectations, 2 for a broken fixture. Also exercised by npm test.
const launch = require('../tests/chromium.cjs');

async function review(report) {
  const ctx = await launch();
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    let primary, grants = 0;
    const media = 'https://demo.playlist.ttvnw.net/main.m3u8';
    const master = 'https://usher.ttvnw.net/api/channel/hls/demo.m3u8';
    const live = '#EXTM3U\n#EXTINF:2,live\none.ts\n#EXTINF:2,live\ntwo.ts\n';
    await ctx.route('**/*', route => {
      const url = new URL(route.request().url());
      const reply = (body,contentType='text/plain') => route.fulfill({
        body, contentType, headers:{'Access-Control-Allow-Origin':'*'}
      });
      if (url.hostname === 'www.twitch.tv') return reply(`
        <div class="video-player"><video></video>
          <span style="display:none" data-a-target="video-ad-countdown">15</span>
        </div>`, 'text/html');
      if (url.hostname === 'assets.twitch.tv') return reply(
        'onmessage=async e=>postMessage(await (await fetch(e.data)).text())', 'text/javascript');
      if (url.href === master) return reply('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1.64002A"\n'+media);
      if (url.href === media) return reply(primary);
      if (url.hostname === 'gql.twitch.tv') {
        if (route.request().method() === 'POST') grants++;
        return route.fulfill({body:'{}', headers:{
          'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'POST'
        }});
      }
      return route.abort();
    });
    const check = (name, pass, evidence) => {
      if (report) return report(name,pass,evidence);
      console.log(pass ? 'PASS' : 'FAIL', name, JSON.stringify(evidence));
      if (!pass) process.exitCode = 1;
    };
    await page.goto('https://www.twitch.tv/demo');
    await page.waitForSelector('html[data-fttv-block][data-fttv-displayads]');
    const hidden = await page.evaluate(async () => {
      for (const name of ['sda-wrapper','stream-display-ad','ad-banner','video-ad-overlay']) {
        const el = document.createElement('div');
        el.dataset[name==='sda-wrapper'?'testSelector':'aTarget'] = name;
        el.append(document.createElement('video'));
        document.body.append(el);
      }
      await new Promise(requestAnimationFrame);
      return [...document.querySelectorAll('body > div:not(.video-player)')].map(el => ({
        name:el.dataset.aTarget || el.dataset.testSelector,
        hidden:getComputedStyle(el).display==='none', muted:el.firstChild.muted
      }));
    });
    check('hidden display ad videos are muted', hidden.length===4 && hidden.every(v=>v.hidden && v.muted), hidden);
    await page.locator('span').evaluate(el=>el.style.display='inline');
    await page.waitForTimeout(1000);
    const state = () => page.evaluate(()=>({
      covered: !!document.querySelector('[data-fttv-covered]'),
      muted: document.querySelector('.video-player video').muted
    }));
    const shown = await state();
    check('existing countdown made visible by style', shown.covered && shown.muted, shown);
    await page.locator('span').evaluate(el=>el.remove());
    await page.evaluate(()=>{
      window.events=[];
      window.addEventListener('fttv-status',e=>events.push(e.detail.state));
      const bootstrap = "importScripts('https://assets.twitch.tv/assets/amazon-ivs-wasmworker.min-test.js')";
      const worker = new Worker(URL.createObjectURL(new Blob([bootstrap])));
      window.poll = url => new Promise((resolve,reject)=>{
        const timer = setTimeout(()=>reject(Error('Worker timeout')),5000);
        worker.onmessage = e=>{clearTimeout(timer); resolve(e.data);};
        worker.postMessage(url);
      });
    });
    await page.waitForFunction(()=>events.includes('ready'));
    await page.evaluate(url=>poll(url),master);
    async function probe(text) {
      primary=text;
      grants=0;
      await page.evaluate(()=>{events.length=0;});
      const body=await page.evaluate(url=>poll(url),media);
      // Wait for worker delivery even if a fixed version suppresses a
      // redundant 'live' message when it discards a false positive.
      await page.waitForTimeout(100);
      return {events:await page.evaluate(()=>window.events), grants, ...await state(), body};
    }
    const control = await probe(live.replaceAll(',live',',Amazon|01'));
    if (!control.covered || !control.muted || !control.grants || !control.events.includes('covered'))
      throw Error('Positive control failed '+JSON.stringify(control));
    const clean = await probe(live);
    if (clean.covered || clean.muted || clean.grants || clean.body!==live || !clean.events.includes('live'))
      throw Error('Negative control failed '+JSON.stringify(clean));
    const hint = await probe(live+'#EXT-X-DISCONTINUITY\n#EXT-X-TWITCH-PREFETCH:https://demo.ttvnw.net/ads/next.ts\n');
    check('no known ad hint returned after failed search', !hint.body.includes('/ads/'), hint);
    await probe(live);
    const title = await probe(live.replace('2,live\ntwo','2,Chapter|123\ntwo'));
    check('unknown numeric title alone does not black out stream', !title.covered && !title.grants, title);
    await probe(live);
    const old = await probe(live.replace('#EXTINF', '#EXTINF:2,Amazon|1\nold.ts\n#EXTINF'));
    check('no new probes for purely historical label', !old.grants && !old.covered, old);
    await probe(live);
    // One player, no preview. A refresh of the same master gets a new ID.
    await page.evaluate(url=>poll(url),master);
    const renewed = await probe(live.replaceAll(',live',',Amazon|02'));
    check('failed swap after same-channel master refresh covers the player',
      renewed.events.includes('covered') && renewed.covered && renewed.muted, renewed);
  } finally { await ctx.close(); }
}

module.exports = review;
if (require.main === module) review().catch(error=>{console.error(error); process.exitCode=2;});
