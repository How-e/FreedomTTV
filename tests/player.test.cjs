const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const code = fs.readFileSync(require('node:path').join(process.env.FTTV_TEST_DIR || 'extension', 'player.js'), 'utf8');
const master = 'https://usher.ttvnw.net/api/v2/channel/hls/example.m3u8?sig=private';
const media = 'https://edge.playlist.ttvnw.net/v1/playlist/original.m3u8';
const backup = 'https://alt.playlist.ttvnw.net/v1/playlist/other.m3u8';
const bootstrap = "importScripts('https://assets.twitch.tv/assets/amazon-ivs-wasmworker.min-abc.js')";
const stream = (url, height = 720, family = 'avc1') =>
  '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x' + height + ',CODECS="' + family + '.64002A,mp4a.40.2",FRAME-RATE=60\n' + url;
const live = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:22\n#EXTINF:2.0,live\nhttps://video.hls.ttvnw.net/22.ts\n';
const ad = '#EXTM3U\n#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",ID="stitched-ad-12"\n#EXTINF:2.0,Amazon|17\nhttps://video.hls.ttvnw.net/17.ts\n';
const clean = live.replace('22.ts', 'direct.ts');

async function setup({ alt = clean, variant = stream(backup), primary = ad, original = stream(media), fail = false, waitForGrant, segmentStatus } = {}) {
  const states = [], calls = [], events = [];
  let configure, observe, favorite, clock = 100000;
  class Bus {
    addEventListener(_, fn) {
      favorite = favorite => fn({data:{favorite}});
      configure = enabled => fn({ data: { enabled } });
      observe = observe => fn({data:{observe}});
    }
    postMessage(data) { states.push(data.state); events.push(data); }
  }
  const page = { Blob, crypto, BroadcastChannel: Bus, Event, addEventListener() {}, dispatchEvent() {} };
  page.window = page;
  vm.runInNewContext(code, page);
  assert.equal(await new page.Blob(['importScripts("other.js")']).text(), 'importScripts("other.js")');
  const injected = await new page.Blob([bootstrap]).text();
  const worker = {
    crypto, Request, URL, URLSearchParams, Response, Headers, AbortController, setTimeout, clearTimeout,
    Date: { now: () => clock },
    BroadcastChannel: Bus, importScripts() {}, location: { href: 'blob:https://www.twitch.tv/test' },
    async fetch(input, init) {
      const url = String(input.url || input);
      calls.push({ url, init });
      if (segmentStatus && url.endsWith('/direct.ts')) return new Response('',{status:segmentStatus});
      if (url === master) return new Response(original);
      if (url.startsWith('https://gql.')) {
        const override = await waitForGrant?.(init.signal, JSON.parse(init.body).variables.playerType);
        if (override) return override;
        if (fail) throw Error('offline');
        return Response.json({ data: { streamPlaybackAccessToken: { value: 'new', signature: 'public' } } });
      }
      if (url.startsWith('https://usher.') && init) return new Response(typeof variant === 'function' ?
        variant(new URL(url).searchParams.get('token')) : variant);
      if (url === backup) return new Response(typeof alt === 'function' ? await alt(init.signal) : alt);
      return new Response(primary, { headers: { 'content-length': '100' } });
    }
  };
  worker.self = worker;
  vm.runInNewContext(injected, worker);
  configure(true);
  await worker.fetch(master);
  return { worker, configure, observe, favorite, states, calls, events, set: s => { primary = s; }, advance: ms => { clock += ms; },
    poll: async () => (await worker.fetch(media)).text() };
}

test('IVS only, no backup traffic on normal trigger tags, and pass through unrelated traffic', async () => {
  const primary = live.replace('#EXTINF', '#EXT-X-DATERANGE:CLASS="twitch-trigger"\n#EXTINF');
  const h = await setup({primary});
  assert.equal(await h.poll(), primary);
  assert.equal(h.states.at(-1), 'live');
  h.set(ad);
  for (const url of ['https://example.com/a.m3u8', media + '.ts', 'https://usher.ttvnw.net/vod/123.m3u8']) {
    assert.equal(await (await h.worker.fetch(url)).text(), ad);
  }
  assert.equal(h.calls.length, 5);
});

test('clean status refreshes and same-channel masters retain independent feed identities', async () => {
  const h = await setup({primary:live});
  await h.poll();
  const first = h.events.at(-1);
  assert.equal(first.inputHeight,720);
  assert.ok(first.feed);
  h.advance(2000);
  await h.poll();
  assert.equal(h.events.length,2);
  h.advance(2000);
  await h.poll();
  assert.equal(h.events.length,3);
  assert.equal(h.events.at(-1).feed,first.feed);
  await h.worker.fetch(master);
  h.observe(true);
  await h.poll();
  const second = h.events.at(-1);
  assert.notEqual(second.feed,first.feed);
  assert.equal(h.events.at(-2).feed,second.feed);
  assert.doesNotMatch(JSON.stringify(h.events),/private|https:|ttvnw/);
});

test('replace stitched ads, reuse the backup, and release it when clean', async () => {
  const h = await setup();
  const r = await h.worker.fetch(new Request(media + '?_HLS_msn=1'));
  assert.equal(await r.text(), clean);
  assert.equal(r.headers.has('content-length'), false);
  assert.equal(await h.poll(), clean);
  assert.deepEqual(h.states, ['ready','search','swapped','swapped']);
  assert.equal(h.calls.filter(c => c.url.includes('gql.twitch')).length, 1);
  for (const {url, init} of h.calls.filter(c => c.init)) {
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.doesNotMatch(url + JSON.stringify(init), /private|authorization/i);
  }
  h.set(live);
  assert.equal(await h.poll(), live);
  assert.equal(h.states.at(-1), 'live');
});

test('a client-side ad cue over live footage does not cause a swap or strip other ranges', async () => {
  const cue='#EXT-X-DATERANGE:ID="example",CLASS="twitch-maf-ad",DURATION=30\n';
  const normal=live.replace('#EXTINF','#EXT-X-DATERANGE:CLASS="twitch-trigger"\n#EXTINF');
  const withCue=normal.replace('#EXTINF',cue+'#EXTINF');
  const h=await setup({primary:withCue,alt:withCue});
  assert.equal(await h.poll(),normal);
  assert.deepEqual(h.states,['ready','live']);
  assert.equal(h.calls.length,2);
  h.set(ad+cue);
  assert.equal(await h.poll(),normal);
  assert.equal(h.states.at(-1),'swapped');
  h.configure(false);
  h.set(withCue);
  assert.equal(await h.poll(),withCue);
});

test('two sustained client cue windows keep all 14 live segments and both prefetch hints', async () => {
  const h=await setup({original:stream(media,1440)});
  h.observe(true);
  const cue='#EXT-X-DATERANGE:ID="test",CLASS="twitch-maf-ad"\n';
  for(let i=0;i<195;i++) {
    const marked=(i>=55 && i<100) || i>=175;
    const body='#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:'+i+'\n'+
      Array.from({length:14},(_,j)=>'#EXTINF:2,live\n'+(i+j)+'.ts\n').join('')+
      '#EXT-X-TWITCH-PREFETCH:'+(i+14)+'.ts\n#EXT-X-TWITCH-PREFETCH:'+(i+15)+'.ts\n';
    h.set(marked?body.replace('#EXTINF',cue+'#EXTINF'):body);
    assert.equal(await h.poll(),body);
    h.advance(2000);
  }
  assert.equal(h.calls.length,196);
  assert.equal(h.events.filter(e=>e.maf).length,65);
  assert.equal(h.states.filter(s=>s==='cueFiltered').length,65);
  assert.ok(h.events.filter(e=>e.state==='measurement').every(e=>e.height===1440 &&
    e.codec==='avc1' && e.prefetch===2 && e.live===14 && e.ads===0));
  assert.ok(!h.states.some(s=>['swapped','covered','search'].includes(s)));
  h.set(ad+cue);
  assert.equal(await h.poll(),clean);
  assert.equal(h.states.at(-1),'swapped');
  assert.equal(h.states.filter(s=>s==='cueFiltered').length,65);
});

test('record an incompatible codec without exposing master URLs or relaxing compatibility', async () => {
  const h=await setup({original:stream(media,1440,'hvc1')});
  h.observe(true);
  assert.equal(await h.poll(),ad);
  const events=h.events.filter(e=>e.state==='incompatible');
  assert.equal(events.length,1);
  assert.ok(events.every(e=>!e.sameCodec));
  h.advance(44000);
  await h.poll();
  assert.equal(h.calls.filter(c=>c.url.includes('gql.')).length,1);
  h.advance(1001);
  await h.poll();
  assert.equal(h.calls.filter(c=>c.url.includes('gql.')).length,2);
  assert.doesNotMatch(JSON.stringify(h.events),/private|https:|ttvnw/);
});

test('defer only unclassified prefetch after a discontinuity on primary and replacement', async () => {
  const hint='#EXT-X-TWITCH-PREFETCH:https://edge.ttvnw.net/new.ts\n';
  for (const nl of ['\n','\r\n']) {
    const boundary=(live+'#EXT-X-DISCONTINUITY\n').replaceAll('\n',nl);
    const pending=boundary+(hint+hint).replaceAll('\n',nl);
    const h=await setup({primary:pending,alt:pending});
    assert.equal(await h.poll(),boundary);
    h.set(ad);
    assert.equal(await h.poll(),boundary);
    const ordinary=live.replace('#EXTINF','#EXT-X-DISCONTINUITY\n#EXTINF')+hint;
    h.set(ordinary);
    assert.equal(await h.poll(),ordinary);
  }
});

test('only master-listed IVS playlist subdomains are eligible, protected playlists pass through', async () => {
  for (const host of ['a.playlist.live-video.net','playlist.live-video.net.invalid','unrelated.live-video.net']) {
    const target='https://'+host+'/video.m3u8';
    const h=await setup({original:stream(target)});
    assert.equal(await (await h.worker.fetch(target)).text(),host==='a.playlist.live-video.net'?clean:ad);
    assert.equal(await (await h.worker.fetch(target+'-other')).text(),ad);
  }
  const protectedMedia=ad.replace('#EXTINF','#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"\n#EXTINF');
  const h=await setup({primary:protectedMedia});
  assert.equal(await h.poll(),protectedMedia);
  assert.equal(h.calls.length,2);
});

test('all backups marked, offline, invalid or incompatible lead to bounded fallback', async () => {
  for (const config of [{alt:ad}, {fail:true}, {alt:'bogus'}, {variant:stream(backup,720,'hvc1')},
    {alt:clean.replace('video.hls.ttvnw.net','evil.test')}, {alt:clean + '#EXT-X-TWITCH-PREFETCH:https://a.ttvnw.net/stitched/ad.ts'}]) {
    const h = await setup(config);
    assert.equal(await h.poll(), ad);
    assert.equal(await h.poll(), ad);
    assert.equal(h.states.at(-1), 'covered');
    assert.equal(h.calls.filter(c => c.url.includes('gql.twitch')).length, 6);
    h.set(live);
    assert.equal(await h.poll(), live);
    assert.equal(h.states.at(-1), 'live');
  }
});

test('reject expired backups, try next profile and resolve relative HLS references', async () => {
  let attempts = 0;
  const h = await setup({alt: () => ++attempts === 1 ? ad :
    '#EXTM3U\r\n#EXT-X-MAP:URI="init.mp4"\r\n#EXTINF:2.0,live\r\n1.m4s\r\n#EXT-X-TWITCH-PREFETCH:2.m4s\r\n'});
  const body = await h.poll();
  const lines = body.split(/\r?\n/);
  assert.ok(lines.includes('#EXT-X-MAP:URI="https://alt.playlist.ttvnw.net/v1/playlist/init.mp4"'));
  assert.ok(lines.includes('https://alt.playlist.ttvnw.net/v1/playlist/1.m4s'));
  assert.ok(lines.includes('#EXT-X-TWITCH-PREFETCH:https://alt.playlist.ttvnw.net/v1/playlist/2.m4s'));
  assert.ok(attempts >= 2 && attempts <= 3);
});

test('disabled, ended and malformed playlists are unmodified', async () => {
  const h = await setup();
  h.configure(false);
  assert.equal(await h.poll(), ad);
  h.configure(true);
  for (const body of [ad + '#EXT-X-ENDLIST', 'not a playlist', '#EXTM3U\n']) {
    h.set(body);
    assert.equal(await h.poll(), body);
  }
  assert.equal(h.calls.length, 5);
});

test('concurrent requests share one search and prefer lower compatible quality over higher', async () => {
  const h = await setup({variant: stream('https://alt.ttvnw.net/high',1080) + '\n' + stream(backup,480)});
  assert.deepEqual(await Promise.all([h.poll(),h.poll()]), [clean, clean]);
  assert.equal(h.calls.filter(c => c.url.includes('gql.twitch')).length, 1);
  assert.equal(h.calls.filter(c => c.url === backup).length, 1);
});

test('avoid switching fMP4 to TS during a break, recognize title-only ads', async () => {
  const h = await setup({primary:live.replace('#EXTINF', '#EXT-X-MAP:URI="init.mp4"\n#EXTINF')});
  await h.poll();
  const titleOnly = live.replace(',live', ',Amazon|434');
  h.set(titleOnly);
  assert.equal(await h.poll(), titleOnly);
  assert.equal(h.states.at(-1), 'covered');
});

test('cancelling the first rendition keeps a shared search alive for the new quality', async () => {
  let ready, release;
  const started = new Promise(resolve=>{ready=resolve;});
  const gate = new Promise(resolve=>{release=resolve;});
  const lower = media.replace('original','lower');
  const h=await setup({original:stream(media)+'\n'+stream(lower,480), variant:stream(backup,480),
    waitForGrant:signal=>{ready(signal);return gate;}});
  const first = new AbortController();
  const old = h.worker.fetch(media,{signal:first.signal});
  const shared = await started;
  const current = h.worker.fetch(lower);
  await new Promise(done=>setImmediate(done));
  first.abort();
  assert.equal(await (await old).text(),ad);
  assert.equal(shared.aborted,false);
  release();
  assert.equal(await (await current).text(),clean);
  assert.deepEqual(h.states,['ready','search','swapped']);
  assert.equal(h.events.at(-1).height,480);
  assert.equal(h.calls.filter(c=>c.url.includes('gql.')).length,1);
});

test('cancelling the only consumer aborts grant work and leaves unused profiles available', async () => {
  let ready;
  const started=new Promise(resolve=>{ready=resolve;});
  const h=await setup({waitForGrant:(signal,profile)=>{
    if (profile!=='embed') return;
    ready(signal);
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('cancelled'))));
  }});
  const controller=new AbortController();
  const pending=h.worker.fetch(media,{signal:controller.signal});
  const signal=await started;
  controller.abort();
  await pending;
  assert.ok(signal.aborted);
  assert.equal(await h.poll(),clean);
  assert.equal(h.events.at(-1).source,'frontpage');
});

test('search the full rotation before VOD, then back off and retry only in pairs', async () => {
  const h = await setup({alt: ad});
  const profiles = () => h.calls.filter(c => c.url.includes('gql.twitch'))
    .map(c => JSON.parse(c.init.body).variables.playerType);
  await h.poll();
  assert.equal(new Set(profiles()).size, 6);
  h.advance(5999);
  await h.poll();
  assert.equal(profiles().length, 6);
  h.advance(1);
  await h.poll();
  assert.equal(profiles().length, 8);
  h.set(live);
  await h.poll();
  h.set(ad);
  await h.poll();
  assert.equal(profiles()[8], 'embed');
});

test('a later clean profile wins the first poll, without triggering VOD', async () => {
  const h = await setup({waitForGrant:(_,profile) =>
    profile === 'picture-by-picture' ? undefined : Response.json({data:{}})});
  assert.equal(await h.poll(),clean);
  assert.equal(h.events.at(-1).source,'picture-by-picture');
  assert.deepEqual(h.states,['ready','search','swapped']);
});

test('a slow first request cannot starve the next profile, and losing requests are cancelled', async () => {
  let stalled;
  const h = await setup({waitForGrant:(signal,profile) => {
    if (profile !== 'embed') return;
    stalled = signal;
    return new Promise((_,reject) => signal.addEventListener('abort',()=>reject(Error('cancelled'))));
  }});
  assert.equal(await h.poll(),clean);
  assert.equal(h.events.at(-1).source,'frontpage');
  assert.ok(stalled.aborted);
  assert.equal(h.calls.filter(c=>c.url.includes('gql.')).length,2);
});

test('prefer a close full-size response over a faster 360p result, but keep a usable lower feed', async () => {
  for (const full of [true,false]) {
    const h=await setup({
      waitForGrant:async (_,profile)=>{
        if (profile==='embed') return Response.json({data:{}});
        if (profile==='frontpage') await new Promise(done=>setTimeout(done,45));
        return Response.json({data:{streamPlaybackAccessToken:{value:profile,signature:'test'}}});
      },
      variant:profile=>profile==='frontpage' ? (full ? stream(backup) : '') : stream(backup,360)
    });
    assert.equal(await h.poll(),clean);
    assert.equal(h.events.at(-1).height,full ? 720 : 360);
    assert.equal(h.calls.filter(c=>c.url.includes('gql.')).length,3);
  }
});

test('at most two probes overlap and a rate limit stops the rotation', async () => {
  let active=0, peak=0;
  const h=await setup({waitForGrant:async () => {
    peak=Math.max(peak,++active);
    await new Promise(done=>setTimeout(done,10));
    active--;
    return Response.json({data:{}});
  }});
  assert.equal(await h.poll(),ad);
  assert.equal(peak,2);
  const limited=await setup({waitForGrant:()=>new Response('',{status:429})});
  await limited.poll();
  limited.advance(10000);
  await limited.poll();
  assert.equal(limited.calls.filter(c=>c.url.includes('gql.')).length,1);
});

test('replace a dirty backup immediately, then reuse only the winning profile on the next break', async () => {
  let count=0;
  const h=await setup({alt:()=>++count===2 ? ad : clean});
  assert.equal(await h.poll(), clean);
  assert.equal(h.events.at(-1).source,'embed');
  assert.equal(await h.poll(), clean);
  assert.equal(h.events.at(-1).source,'frontpage');
  h.set(live);
  await h.poll();
  h.set(ad);
  assert.equal(await h.poll(), clean);
  assert.equal(h.events.at(-1).source,'frontpage');
  assert.deepEqual(h.calls.filter(c=>c.url.includes('gql.')).map(c=>JSON.parse(c.init.body).variables.playerType),
    ['embed','frontpage','frontpage']);
  assert.ok(!h.states.includes('covered'));
});

test('a hanging backup playlist leaves room for a different live session', async () => {
  let count=0;
  const h=await setup({alt:signal=>++count===2 ?
    new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('cancelled')))) : clean});
  assert.equal(await h.poll(),clean);
  assert.equal(await h.poll(),clean);
  assert.equal(h.events.at(-1).source,'frontpage');
  assert.ok(!h.states.includes('covered'));
});

test('abandon a previously clean backup if all profiles start serving ads', async () => {
  let body = clean;
  const h = await setup({alt: () => body});
  assert.equal(await h.poll(), clean);
  body = ad;
  assert.equal(await h.poll(), ad);
  assert.equal(h.states.at(-1), 'covered');
  h.configure(false);
  h.configure(true);
  body = clean;
  assert.equal(await h.poll(), clean);
  assert.equal(h.calls.filter(c => c.url.includes('gql.twitch')).length, 7);
});

test('release the cover for a live tail even when old ads are still in the playlist window', async () => {
  const h = await setup({alt: ad});
  await h.poll();
  assert.equal(h.states.at(-1), 'covered');
  h.set(ad + '#EXTINF:2.0,live\none.ts\n#EXTINF:2.0,live\ntwo.ts\n');
  await h.poll();
  assert.equal(h.states.at(-1), 'live');
});

function numbered(body, mediaSeq, liveSeq) {
  return body.replace('#EXT-X-MEDIA-SEQUENCE:22',
    '#EXT-X-MEDIA-SEQUENCE:' + mediaSeq + '\n#EXT-X-TWITCH-LIVE-SEQUENCE:' + liveSeq);
}

test('keep the media sequence continuous when a replacement fails before or during the live tail', async()=>{
  const windowAt=(n,offset,adEnd)=>{
    let body=numbered(live.split('#EXTINF')[0],n+offset,n);
    for(let i=n;i<n+4;i++){
      if(i===adEnd) body+='#EXT-X-DISCONTINUITY\n';
      body+='#EXTINF:2,'+(i<adEnd?'Amazon|17':'live')+'\nhttps://video.hls.ttvnw.net/'+i+'.ts\n';
    }
    return body;
  };
  for (const failure of [5625,5626,Infinity]) {
    let n=5624;
    const h=await setup({alt:()=>windowAt(n,0,n>=failure?5640:0)});
    const sequences=[];
    for(;n<=5629;n++){
      const original=windowAt(n,-5607,5628);
      h.set(original);
      const result=await h.poll();
      sequences.push(Number(result.match(/MEDIA-SEQUENCE:(\d+)/)[1]));
      if(n>=failure || n>=5628)
        assert.equal(result.split('#EXT-X-TWITCH-LIVE-SEQUENCE')[1],original.split('#EXT-X-TWITCH-LIVE-SEQUENCE')[1]);
      h.advance(2000);
    }
    assert.deepEqual(sequences,[5624,5625,5626,5627,5628,5629]);
    assert.equal(h.states.at(-1),'live');
  }
});

test('after a swap, align a disabled fallback only with a usable shared reference',async()=>{
  const h=await setup({alt:numbered(clean,5624,5624)});
  await h.poll();
  h.configure(false);
  const dirty=live.replace(',live',',Amazon|8');
  for(const text of [dirty,numbered(dirty,18,5625).replace('5625','invalid'),
      numbered(dirty,18,5625)+'#EXT-X-ENDLIST\n',numbered(dirty,18,5625)+'#EXT-X-KEY:METHOD=AES-128\n']){
    h.set(text);
    assert.equal(await h.poll(),text);
  }
  h.set(numbered(dirty,18,5625));
  assert.equal(await h.poll(),numbered(dirty,5625,5625));
  assert.equal(h.calls.filter(c=>c.url.includes('gql.')).length,1);
});

// Decode the worker's actual playlist outputs using a local browser player.
// This exercises a real decoder boundary without depending on Twitch or IVS.
test('a rolling fMP4 player advances past the last backup fragment after a failed handoff', {timeout:35000},async t=>{
  const base='https://edge.playlist.ttvnw.net/';
  function windowAt(n,replacement=false){
    const lines=['#EXTM3U','#EXT-X-VERSION:7','#EXT-X-TARGETDURATION:6',
      '#EXT-X-MEDIA-SEQUENCE:'+(n+(replacement?5624:17)),
      '#EXT-X-TWITCH-LIVE-SEQUENCE:'+(n+5624),'#EXT-X-MAP:URI="'+base+'init-0.mp4"'];
    for(let i=n;i<n+3;i++){
      lines.push('#EXTINF:6,'+(!replacement && i<2?'Amazon|17':'live'),base+i+'.mp4');
    }
    return lines.join('\n')+'\n';
  }
  let n=0;
  const h=await setup({alt:()=>windowAt(0,n===0)});
  const ctx=await require('./chromium.cjs')();
  t.after(()=>ctx.close());
  const windows=[], errors=[], segments=[];
  const headers={'access-control-allow-origin':'*'};
  await ctx.route(/^https?:/,async route=>{
    const url=route.request().url();
    if(url==='https://demo.invalid/')return route.fulfill({contentType:'text/html',body:'<video muted autoplay></video>'});
    if(url===base+'active.m3u8'){
      h.set(windowAt(Math.min(n,3)));
      h.advance(6000);
      const body=await h.poll();
      n++;
      windows.push([Number(body.match(/MEDIA-SEQUENCE:(\d+)/)[1]),h.states.at(-1)]);
      return route.fulfill({body,headers});
    }
    const file=url.slice(base.length);
    if(url.startsWith(base) && /^(init-0|[0-5])\.mp4$/.test(file)){
      segments.push(file);
      return route.fulfill({body:fs.readFileSync('tests/fixtures/'+file),headers});
    }
    return route.abort();
  });
  const page=await ctx.newPage();
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto('https://demo.invalid/');
  await page.addScriptTag({path:require('node:path').join(process.env.FTTV_TEST_DIR||'extension','vendor/hls.light.min.js')});
  await page.evaluate(uri=>{
    window.v=document.querySelector('video');
    window.trace={errors:[],waiting:0};
    const hls=new Hls({enableWorker:false,lowLatencyMode:false,liveSyncDurationCount:2,liveMaxLatencyDurationCount:6});
    hls.on(Hls.Events.ERROR,(_,e)=>trace.errors.push(e.details));
    v.addEventListener('waiting',()=>trace.waiting++);
    hls.attachMedia(v);
    hls.loadSource(uri);
  },base+'active.m3u8');
  await page.waitForFunction(()=>v.currentTime>0 && v.getVideoPlaybackQuality().totalVideoFrames>2,null,{timeout:8000});
  const samples=[];
  for(let i=0;i<=16;i++){
    if(i)await page.waitForTimeout(1000);
    samples.push(await page.evaluate(()=>{
      const q=v.getVideoPlaybackQuality();
      return {time:v.currentTime,frames:q.totalVideoFrames-q.droppedVideoFrames,error:v.error?.code};
    }));
  }
  const trace=await page.evaluate(()=>window.trace);
  t.diagnostic(JSON.stringify({windows,segments,trace,first:samples[0],last:samples.at(-1)}));
  assert.deepEqual(errors,[]);
  assert.deepEqual(trace.errors,[]);
  assert.deepEqual(windows.slice(0,3),[[5624,'swapped'],[5625,'live'],[5626,'live']]);
  assert.ok(segments.includes('3.mp4') && samples.at(-1).time>18);
  assert.ok(samples.every((x,i)=>!x.error && (!i ||
    x.time>samples[i-1].time && x.frames>samples[i-1].frames)),JSON.stringify(samples));
});

test('share strong and weak evidence with diagnostics without logging raw titles', async()=>{
  const weak=live.replace(',live',',Chapter|123');
  const h=await setup({primary:weak});
  h.observe(true);
  assert.equal(await h.poll(),weak);
  assert.equal(h.calls.length,2);
  h.set(weak.replace('22.ts','ads/22.ts'));
  assert.equal(await h.poll(),clean);
  h.set(live);
  await h.poll();
  h.set(ad.replace('Amazon|17','Chapter|123'));
  assert.equal(await h.poll(),clean);
  const events=h.events.filter(e=>e.state==='measurement');
  assert.deepEqual(events.map(e=>[e.reason,e.ads,e.weak]),[['weak',0,1],['path',1,1],['',0,0],['corroborated',1,1]]);
  assert.doesNotMatch(JSON.stringify(events),/Chapter|123\\.ts|https:/);
});

test('strip only unsafe prefetch when every backup fails, preserve timing and segment bytes', async()=>{
  const safe='#EXT-X-TWITCH-PREFETCH:good.ts\n';
  const hint='#EXT-X-TWITCH-PREFETCH:ads/next.ts\n';
  for (const nl of ['\n','\r\n']) {
    const lines = text=>text.replaceAll('\n',nl);
    const h=await setup({primary:lines(ad+safe+hint),fail:true});
    assert.equal(await h.poll(),lines(ad+safe));
    assert.equal(h.states.at(-1),'covered');
    h.set(lines(ad+'#EXT-X-DISCONTINUITY\n'+hint+safe));
    assert.equal(await h.poll(),lines(ad+'#EXT-X-DISCONTINUITY\n'));
    h.set(lines(live+safe.replace('good.ts','good.ts?redirect=/ads/next.ts')));
    assert.equal(await h.poll(),lines(live+safe.replace('good.ts','good.ts?redirect=/ads/next.ts')));
  }
});

test('a healthy backup spans an old ad tail but a failed one does not trigger another search',async()=>{
  let failing=false;
  const h=await setup({alt:()=>failing?ad:clean});
  assert.equal(await h.poll(),clean);
  const tail=ad+'#EXTINF:2,live\none.ts\n#EXTINF:2,live\ntwo.ts\n';
  h.set(tail);
  assert.equal(await h.poll(),clean);
  failing=true;
  assert.equal(await h.poll(),tail);
  h.advance(25000);
  assert.equal(await h.poll(),tail);
  assert.equal(h.calls.filter(c=>c.url.includes('gql.')).length,1);
  h.set(tail+'#EXTINF:2,Amazon|3\nnew.ts\n');
  await h.poll();
  assert.equal(h.states.at(-1),'covered');
});

test('preroll return keeps IVS advancing even when the original feed resets to 18', async () => {
  const h = await setup({alt: numbered(clean, 5624, 5624)});
  assert.equal(await h.poll(), numbered(clean, 5624, 5624));
  h.set(numbered(live, 18, 5625));
  assert.equal(await h.poll(), numbered(live, 5625, 5625));
  h.set(numbered(live, 20, 5627));
  assert.equal(await h.poll(), numbered(live, 5627, 5627));
  h.configure(false);
  h.set(numbered(live, 21, 5628));
  assert.equal(await h.poll(), numbered(live, 5628, 5628));
});

test('midroll holds the original player numbering on both feeds', async () => {
  const h = await setup({primary: numbered(live, 102, 300), alt: numbered(clean, 301, 301)});
  assert.equal(await h.poll(), numbered(live, 102, 300));
  h.set(ad);
  assert.equal(await h.poll(), numbered(clean, 103, 301));
  h.set(numbered(live, 144, 302));
  assert.equal(await h.poll(), numbered(live, 104, 302));
});

test('disabling the blocker or receiving a clean poll cancels the outstanding grant', async () => {
  for (const disable of [true,false]) {
    let start;
    const started = new Promise(done => { start = done; });
    const h = await setup({waitForGrant:signal=>new Promise((_,reject)=>{
      start(signal);
      signal.addEventListener('abort',()=>reject(Error('cancelled')));
    })});
    const pending = h.poll();
    const signal = await started;
    if (disable) h.configure(false);
    else {
      h.set(live);
      assert.equal(await h.poll(),live);
    }
    assert.equal(signal.aborted,true);
    assert.equal(await pending,ad);
    assert.equal(h.calls.filter(c=>c.url.includes('gql.')).length,1);
    assert.ok(!h.states.some(s=>s==='covered'||s==='swapped'));
  }
});

test('do not pass unsupported URI-bearing tags through a direct backup', async () => {
  for (const tag of ['PART','PRELOAD-HINT','SESSION-KEY','RENDITION-REPORT','UNKNOWN']) {
    const h = await setup({alt:clean+'#EXT-X-'+tag+':URI="https://example.test/media"\n'});
    assert.equal(await h.poll(),ad);
    assert.equal(h.states.at(-1),'covered');
  }
});

test('a three-minute break rotates pairs, records each rejection and recovers on the original feed',async()=>{
  const h=await setup({alt:ad});
  h.observe(true);
  for(let i=0;i<90;i++){
    assert.equal(await h.poll(),ad);
    h.advance(2000);
  }
  h.set(live);
  assert.equal(await h.poll(),live);
  assert.equal(h.states.at(-1),'live');
  const probes=h.events.filter(e=>e.state==='probe');
  const started=probes.filter(e=>e.outcome==='started');
  assert.equal(started.length,24);
  assert.ok(started.every(e=>e.method==='fresh' && e.id===e.sessionId));
  assert.ok(probes.some(e=>e.progress==='first' && e.sameAsLastFresh && e.sameAsPrimary));
  assert.equal(new Set(started.slice(6,12).map(e=>e.source)).size,6);
  for(const e of started){
    assert.ok(probes.some(p=>p.id===e.id && p.outcome==='adEvidence' && p.ads===1 && p.stage==='validation'));
  }
  assert.ok(probes.some(p=>p.outcome==='cooldown' && p.waitMs===8000));
  assert.doesNotMatch(JSON.stringify(probes),/private|https:|ttvnw|Amazon/);
});

test('honor Retry-After and distinguish network, grant, rate limit and timeout failures',async()=>{
  const h=await setup({waitForGrant:(signal,profile)=>{
    if(profile==='frontpage') throw Error('private');
    if(profile==='embed') return Response.json({data:{}});
    if(profile==='channel_home_live') return new Response('',{status:429,headers:{'Retry-After':'75'}});
  }});
  h.observe(true);
  await h.poll();
  h.advance(30000);
  await h.poll();
  for(const outcome of ['network','noGrant','rateLimit','limited']) assert.ok(h.events.some(e=>e.outcome===outcome),JSON.stringify(h.events.filter(e=>e.outcome)));
  assert.ok(h.events.some(e=>e.outcome==='limited' && e.waitMs===45000));
  assert.equal(h.calls.filter(e=>e.url.includes('gql.')).length,3);
  h.advance(45000);
  assert.equal(await h.poll(),clean);
  const slow=await setup({waitForGrant:signal=>new Promise((_,reject)=>
    signal.addEventListener('abort',()=>reject(Error('private'))))});
  slow.observe(true);
  await slow.poll();
  assert.ok(slow.events.some(e=>e.outcome==='timeout' && e.stage==='grant'));
  assert.ok(slow.events.some(e=>e.outcome==='deadline'));
  assert.ok(slow.events.some(e=>e.outcome==='cancelled'));
});

test('prefer a saved profile, verify segment delivery, reject unsupported and mixed backup media',async()=>{
  const h=await setup();
  h.favorite('site');
  h.observe(true);
  assert.equal(await h.poll(),clean);
  assert.equal(h.events.at(-1).source,'site');
  assert.equal(h.events.at(-1).delivered,false);
  await h.worker.fetch('https://video.hls.ttvnw.net/direct.ts');
  await h.poll();
  assert.equal(h.events.at(-1).delivered,true);
  assert.ok(h.events.some(e=>e.outcome==='segment' && e.http===200));
  for(const [alt,outcome] of [[clean+'#EXT-X-PART:DURATION=1,URI="part"\n','unsupported'],
    [clean.replace(',live',',unknown')+clean.slice(clean.indexOf('#EXTINF')),'unclassified'],
    [clean+'#EXT-X-KEY:METHOD=AES-128\n','protected']]){
    const other=await setup({alt});
    other.observe(true);
    assert.equal(await other.poll(),ad);
    assert.ok(other.events.some(e=>e.outcome===outcome));
  }
  const deferred=await setup({alt:clean+'#EXT-X-DISCONTINUITY\n#EXT-X-TWITCH-PREFETCH:https://a.ttvnw.net/ads/ad.ts\n'});
  assert.equal(await deferred.poll(),clean+'#EXT-X-DISCONTINUITY\n');
});

test('a denied backup segment retires its session before the next poll',async()=>{
  const h=await setup({segmentStatus:403});
  h.observe(true);
  assert.equal(await h.poll(),clean);
  await h.worker.fetch('https://video.hls.ttvnw.net/direct.ts');
  assert.ok(h.events.some(e=>e.outcome==='segment' && e.source==='embed' && e.http===403));
  await h.poll();
  assert.equal(h.events.at(-1).source,'frontpage');
  assert.equal(h.events.at(-1).delivered,false);
});

const openingAds=(n,seq=0,roll='PREROLL')=>'#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:'+seq+
  '\n#EXT-X-TWITCH-LIVE-SEQUENCE:450\n#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",X-ROLL="'+roll+'"\n'+
  Array.from({length:n},(_,i)=>'#EXTINF:1.75,Amazon|private\nsecret'+i+'.ts?sig=private\n').join('');

test('unmarked titles stay unclassified and rejected sessions are discarded',async()=>{
  const bare=openingAds(3).replace(/^#EXT-X-DATERANGE:.*\n/m,'');
  const h=await setup({alt:bare});
  h.observe(true);
  await h.poll();
  h.advance(150001);
  await h.poll();
  h.set(live);
  await h.poll();
  h.set(ad);
  await h.poll();
  assert.ok(h.events.some(e=>e.roll==='unmarkedAdOnly' && e.ads===3));
  assert.ok(h.events.filter(e=>e.outcome==='started').every(e=>!e.cached));
  assert.equal(h.events.filter(e=>e.outcome==='started').length,14);
});

test('retry one pair promptly then wait twenty seconds, even with diagnostics off',async()=>{
  const h=await setup({alt:ad});
  const grants=()=>h.calls.filter(c=>c.url.includes('gql.')).length;
  await h.poll();
  h.advance(6000);
  await h.poll();
  assert.equal(grants(),8);
  h.advance(19999);
  await h.poll();
  assert.equal(grants(),8);
  h.advance(1);
  await h.poll();
  assert.equal(grants(),10);
  assert.equal(h.calls.filter(c=>c.url===backup).length,10);
  assert.ok(!h.states.includes('probe'));
});

test('monitor an active backup until an explicit midroll forces a new profile',async()=>{
  let polls=0;
  const h=await setup({alt:()=>++polls===2 ? openingAds(3,23,'MIDROLL') : clean});
  h.observe(true);
  await h.poll();
  h.advance(2000);
  await h.poll();
  const result=h.events.find(e=>e.method==='active' && e.outcome==='adEvidence');
  assert.equal(result.sessionId,1);
  assert.equal(result.roll,'midroll');
  assert.equal(result.progress,'advanced');
  assert.equal(result.adMs,5250);
  assert.equal(result.elapsedSinceCheckMs,2000);
  assert.equal(result.newSegments,3);
  assert.equal(h.events.at(-1).source,'frontpage');
  assert.doesNotMatch(JSON.stringify(h.events),/secret|private|Amazon|https:/);
});

test('an incompatible HEVC transition cannot inherit the AVC sequence origin', async () => {
  const high = media.replace('original','high');
  const original = stream(media,1080)+'\n'+stream(high,1440,'hev1');
  const h = await setup({original,variant:stream(backup,1080),alt:numbered(clean,12984,12984)});
  assert.equal(await h.poll(),numbered(clean,12984,12984));
  const request = h.calls.find(c=>c.url.startsWith('https://usher.') && c.init);
  assert.equal(new URL(request.url).searchParams.get('supported_codecs'),'hev1,avc1');
  const highPoll = async body=>{
    h.set(body);
    assert.equal(await (await h.worker.fetch(high)).text(),body);
  };
  await highPoll(ad.replace('#EXTM3U','#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0'));
  assert(h.states.includes('prepareCodec'));
  assert.equal(h.states.at(-1),'covered');
  await highPoll(numbered(live,0,13018));
  await highPoll(numbered(live,1,13019));
  h.set(numbered(live,48,13020));
  assert.equal(await h.poll(),numbered(live,13020,13020));
});

test('reject negative or backward mappings before announcing a swap and leave a resumed tail alone', async () => {
  for (const [base, prior, alternate] of [[0,1829,1828],[101,301,300]]) {
    const h = await setup({primary:numbered(live,base,prior),alt:numbered(clean,alternate,alternate)});
    await h.poll();
    const dirty = numbered(live.replace(',live',',Amazon|17'),base,prior);
    h.set(dirty);
    assert.equal(await h.poll(),dirty);
    assert(!h.states.includes('swapped'));
    const calls = h.calls.length;
    for (let n=0;n<3;n++) {
      h.advance(8000);
      const mixed = dirty+'#EXT-X-CUE-OUT:20\n'+live.slice(live.indexOf('#EXTINF'))+
        '#EXTINF:2,live\nhttps://video.hls.ttvnw.net/'+(n+23)+'.ts\n';
      h.set(mixed);
      assert.equal(await h.poll(),mixed);
    }
    assert.equal(h.states.at(-1),'live');
    assert.equal(h.calls.length,calls+3);
  }
});

test('prefetch delivery requires the same live segment, fresh response and active session', async () => {
  const uri = 'https://video.hls.ttvnw.net/future.ts';
  for (const scenario of ['valid','expired','aborted','other','reset']) {
    let body = clean+'#EXT-X-TWITCH-PREFETCH:'+uri+'\n';
    const h = await setup({alt:()=>body});
    await h.poll();
    const ctl = new AbortController();
    await h.worker.fetch(uri,{signal:ctl.signal});
    assert.equal(h.events.at(-1).delivered,false);
    if (scenario==='expired') h.advance(12001);
    if (scenario==='aborted') ctl.abort();
    if (scenario==='reset') { h.set(live); await h.poll(); h.set(ad); }
    body = clean+'#EXTINF:2,live\n'+(scenario==='other'?uri+'x':uri)+'\n';
    await h.poll();
    assert.equal(h.events.at(-1).delivered,scenario==='valid',scenario);
  }
});

test('prepare a marked midroll only after independent ad rejections, then reduce late retries', async () => {
  const warning = live.replace('#EXTINF','#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",ID="MIDROLL"\n#EXTINF')+
    live.slice(live.indexOf('#EXTINF')).replace('22.ts','23.ts');
  const double = ad+ad.slice(ad.indexOf('#EXTINF')).replace('17.ts','18.ts');
  for (const observe of [true,false]) {
    const h = await setup({primary:warning,alt:double});
    h.observe(observe);
    const checks = ()=>h.calls.filter(c=>c.url===backup).length;
    await h.poll();
    assert.equal(checks(),6);
    assert.equal(h.events.filter(e=>e.state==='prepareMidroll').length,1);
    assert.equal(h.events.findLast(e=>e.state==='live').primeManifest,true);
    h.set(double);
    h.advance(6500); await h.poll(); assert.equal(checks(),8);
    h.advance(21000); await h.poll(); assert.equal(checks(),9);
    h.set(live); await h.poll();
    h.set(ad); await h.poll(); assert.equal(checks(),15);
    assert.equal(h.states.filter(s=>s==='prepareMidroll').length,1);
  }
  const good = await setup({primary:warning});
  await good.poll();
  assert(!good.states.includes('prepareMidroll'));
  assert.equal(good.states.at(-1),'swapped');
});

test('clean return counts only distinct live paths with successful, uncancelled responses', async () => {
  const uri = n=>'https://video.hls.ttvnw.net/chunk'+n+'.ts';
  const windowAt = n=>numbered(live.split('#EXTINF')[0],n,n)+
    [n,n+1,n+2].map(k=>'#EXTINF:2,live\n'+uri(k)+'\n').join('');
  const h = await setup({alt:ad});
  await h.poll();
  for (let n=33;n<=37;n++) {
    h.advance(4100);
    h.set(windowAt(n));
    await h.poll();
    const last=h.events.at(-1);
    assert.equal(last.cleanPolls,n-32);
    assert.equal(last.cleanAdvances,n-33);
    assert.equal(last.cleanResponses,Math.max(0,n-34));
    const ctl = new AbortController();
    await h.worker.fetch(uri(n+2),{signal:ctl.signal});
    await h.worker.fetch(uri(n+2),{signal:ctl.signal});
    if (n===33) ctl.abort();
  }
  const id=h.events.at(-1).proofId;
  h.set(ad); await h.poll();
  h.set(windowAt(38)); await h.poll();
  assert.notEqual(h.events.at(-1).proofId,id);
  assert.equal(h.events.at(-1).cleanResponses,0);
});

test('a delayed native poll preserves the active offset without lowering the backup floor', async () => {
  let alt = numbered(clean,5624,5624);
  const h = await setup({alt:()=>alt});
  assert.equal(await h.poll(),alt);
  for (const n of [5625,5624]) {
    h.set(numbered(live,n-5607,n));
    assert.equal(await h.poll(),numbered(live,n,n));
  }
  alt = numbered(clean,5624,5624);
  const dirty = live.replace(',live',',Amazon|17');
  h.set(numbered(dirty,19,5626));
  assert.equal(await h.poll(),numbered(dirty,5626,5626));
  assert.equal(h.states.at(-1),'covered');
});

test('a resumed native tail cancels a pending retry before it can switch the player', async () => {
  let release, started, retry = false, signal;
  const gate = new Promise(resolve=>{release=resolve});
  const ready = new Promise(resolve=>{started=resolve});
  const h = await setup({alt:async s=>{
    if (!retry) return ad;
    signal=s;
    started();
    await gate;
    return clean;
  }});
  await h.poll();
  assert.equal(h.states.at(-1),'covered');
  retry=true;
  h.advance(7000);
  const older = h.poll();
  await ready;
  const tail = live.slice(live.indexOf('#EXTINF'));
  const resumed = ad+'#EXT-X-CUE-OUT:20\n'+tail+tail.replace('22.ts','23.ts');
  h.set(resumed);
  try {
    assert.equal(await h.poll(),resumed);
    assert.equal(h.states.at(-1),'live');
  } finally { release(); }
  assert.equal(await older,ad);
  assert.equal(signal.aborted,true);
  assert.equal(h.states.at(-1),'live');
  assert.ok(!h.states.includes('swapped'));
});
