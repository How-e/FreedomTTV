const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const folder = process.env.FTTV_TEST_DIR || 'extension';
const source = fs.readFileSync(path.join(folder,'recording.js'),'utf8');
const now = Date.now();
const start = now - 60000;
const createdAt = new Date(start).toISOString();
const user = () => ({login:'example',stream:{id:'42',type:'live',createdAt},
  videos:{edges:[{node:{id:'123',status:'RECORDING',lengthSeconds:60,broadcastType:'ARCHIVE',createdAt}}]}});
const cdn = 'https://d123.cloudfront.net/current/720p60/index-dvr.m3u8';
const master = '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1.4D4020,mp4a.40.2"\n' + cdn;
const body = '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-TWITCH-TOTAL-SECS:60.0\n' +
  Array.from({length:10},(_,i) => '#EXTINF:6.0,\n' + i + '.ts\n').join('');
function load(fetch) {
  return vm.runInNewContext(source+'\nrecordings', {URL,URLSearchParams,Blob,fetch,Date});
}
const rec = load();

test('only the current recording of the requested live channel is eligible', () => {
  assert.equal(rec.identify(user(),'example',now).id,'123');
  for (const mutate of [u => u.login='another',u => u.stream=null,u => u.stream.createdAt='2020-01-01',u=>u.videos.edges=[],
    u => u.videos.edges[0].node.status='RECORDED',u=>u.videos.edges[0].node.broadcastType='HIGHLIGHT',
    u => u.videos.edges[0].node.id='../other',u => u.videos.edges[0].node.lengthSeconds=20]) {
    const value = user();
    mutate(value);
    assert.throws(()=>rec.identify(value,'example',now));
  }
  assert.throws(()=>rec.identify(user(),'example',now+500000));
});

test('choose a compatible AVC variant, reject foreign hosts, credentials and upscaling', () => {
  assert.equal(rec.select(master,1080).height,720);
  assert.throws(()=>rec.select(master,360));
  for (const bad of [cdn.replace('https','http'),cdn.replace('d123.', 'pass@d123.'),cdn.replace('.net/','.net.example/'),
    cdn.replace('.net/','.net:8888/'), 'https://example.test/index-dvr.m3u8']) {
    assert.throws(()=>rec.select(master.replace(cdn,bad),720));
  }
  assert.throws(()=>rec.select(master.replace('avc1','hvc1'),720));
});

test('emit only the latest six TS or fMP4 segments, respecting muted filenames and updated maps', () => {
  const roll = rec.windowOf(body.replace('8.ts','8-muted.ts'),start,now);
  assert.equal(roll.count,10);
  assert.match(roll.body,/MEDIA-SEQUENCE:4\n/);
  assert.match(roll.body,/8-muted.ts/);
  assert.doesNotMatch(roll.body,/3\.ts|EVENT|ENDLIST/);
  const mp4 = body.replaceAll('.ts','.mp4').replace('#EXTINF','#EXT-X-MAP:URI="init-0.mp4"\n#EXTINF')
    .replace('#EXTINF:6.0,\n7.mp4','#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="init-1.mp4"\n#EXTINF:6.0,\n7.mp4');
  assert.match(rec.windowOf(mp4.replaceAll('\n','\r\n'),start,now).body,/MEDIA-SEQUENCE:7\n#EXT-X-MAP:URI="init-1.mp4"/);
});

test('refuse incomplete, stale, encrypted, ad-labelled and nonlocal segment windows', () => {
  for (const bad of [body.replace('EVENT','VOD'),body+'#EXT-X-ENDLIST',body+'#EXTINF:2,\n',
    body+'#EXT-X-DATERANGE:ID="stitched-ad-1"',body.replace('6.0,','6.0,Amazon|12'),
    body+'#EXT-X-KEY:METHOD=AES-128', body.replace('1.ts','../1.ts'),body.replace('1.ts','https://evil.test/1.ts'),
    body.replace('TOTAL-SECS:60','TOTAL-SECS:120'),body.replace('1.ts','1.mp4')]) {
    assert.throws(()=>rec.windowOf(bad,start,now));
  }
  assert.throws(()=>rec.windowOf(body,start,now+100000));
});

test('start nearer the published edge only when the next batch is due soon', () => {
  const playlist = body.split('#EXTINF')[0] +
    Array.from({length:6},(_,i) => '#EXTINF:10.0,\n' + i + '.ts\n').join('');
  const batch = (age, text=playlist) => rec.windowOf(text + '#ID3-EQUIV-TDTG:' +
    new Date(now-age*1000).toISOString().slice(0,-1)+'\n',start,now);
  assert.match(batch(8).body,/TIME-OFFSET=-5\.000,PRECISE=YES/);
  assert.equal(batch(8).refreshIn,2.6);
  assert.match(batch(9.9).body,/TIME-OFFSET=-4\.000,/);
  assert.equal(batch(9.9).refreshIn,1);
  assert.match(batch(8,playlist.replace('10.0,','10.001,')).body,/TIME-OFFSET=-5\.000,/);
  for (const sample of [batch(0),batch(-1),batch(12),batch(8,playlist.replace('10.0,','8.0,')),
    rec.windowOf(playlist,start,now)]) {
    assert.match(sample.body,/TIME-OFFSET=-12\.500,/);
    assert.equal(sample.refreshIn,10);
  }
});

test('metadata, VOD grant and master use only anonymous Twitch requests', async () => {
  const calls = [];
  const r = load(async (url,init) => {
    calls.push({url:new URL(url),init});
    if (calls.length===1) return Response.json({data:{user:user()}});
    if (calls.length===2) return Response.json({data:{videoPlaybackAccessToken:{signature:'sig',value:'grant'}}});
    return new Response(master);
  });
  assert.equal((await r.resolve('example',720)).url.href,cdn);
  assert.deepEqual(calls.map(c=>c.url.hostname),['gql.twitch.tv','gql.twitch.tv','usher.ttvnw.net']);
  assert.equal(JSON.parse(calls[1].init.body).variables.vodID,'123');
  assert.equal(calls[2].url.pathname,'/vod/123.m3u8');
  for (const {init} of calls) {
    assert.equal(init.credentials,'omit');
    assert.equal(init.redirect,'error');
    assert.equal(init.referrerPolicy,'no-referrer');
    assert.doesNotMatch(JSON.stringify(init),/authorization|cookie/i);
  }
});

test('stop on a denied grant, bad metadata or an oversized response', async () => {
  for (const denied of [Response.json({errors:[{message:'denied'}]}), new Response('blocked',{status:403}),
    Response.json({data:{user:null}}),new Response('bad',{headers:{'content-length':'4000000'}})]) {
    let n=0;
    const r=load(async()=>{ n++; return n===1?Response.json({data:{user:user()}}):denied; });
    await assert.rejects(r.resolve('example',720));
    assert.equal(n,2);
  }
});

test('packaged decoder and license match the pinned npm dependency', () => {
  for (const [src,dest] of [['dist/hls.light.min.js','hls.light.min.js'],['LICENSE','hls.LICENSE.txt']]) {
    assert.ok(fs.readFileSync(path.join(folder,'vendor',dest)).equals(fs.readFileSync(path.join('node_modules/hls.js',src))));
  }
});

function harness(fetch,readBuffer) {
  let clock = now;
  class Loader {
    stats = {loading:{}};
    abort() {}
    destroy() {}
  }
  const api = vm.runInNewContext(source+'\nrecordings', {URL,URLSearchParams,Blob,fetch,
    Date:class extends Date {static now(){return clock;}}, AbortController,performance,setTimeout,clearTimeout,
    Hls:{DefaultConfig:{loader:Loader}}});
  let end;
  const info={url:new URL(cdn),start};
  const RecordingLoader = api.loaderFor(info,()=>end('stopped'),readBuffer);
  const read = (url=cdn,responseType='')=>new Promise(resolve=>{
    end=resolve;
    new RecordingLoader().load({url,responseType},{},{onSuccess:r=>resolve(r.data)});
  });
  return {RecordingLoader,read,prime:signal=>api.prime(info,signal),advance:ms=>clock+=ms};
}

test('unchanged recording windows expire and a shrinking sequence fails closed', async () => {
  let playlist = body;
  const h = harness(async()=>new Response(playlist));
  assert.match(await h.read(), /#EXTM3U/);
  h.advance(10000);
  assert.match(await h.read(), /#EXTM3U/);
  h.advance(21000);
  assert.equal(await h.read(),'stopped');
  playlist = body.replace('TOTAL-SECS:60','TOTAL-SECS:66')+'#EXTINF:6,\n10.ts\n';
  assert.match(await h.read(), /MEDIA-SEQUENCE:5/);
  playlist = body;
  assert.equal(await h.read(),'stopped');
});

test('recover a late playlist without feeding a stale window to the decoder', async () => {
  const updated = body.replace('TOTAL-SECS:60','TOTAL-SECS:66')+'#EXTINF:6,\n10.ts\n';
  const windows = [body,body,updated];
  const h = harness(async()=>new Response(windows.shift()));
  assert.match(await h.read(),/MEDIA-SEQUENCE:4/);
  h.advance(6000);
  assert.match(await h.read(),/MEDIA-SEQUENCE:5/);
  assert.equal(windows.length,0);
});

test('retry a transient segment failure once and leave denied or rate-limited media alone', async () => {
  const url = new URL('9.ts',cdn).href;
  for (const statuses of [[503,200],[502,502],[403],[429]]) {
    let attempts=0;
    const h=harness(async()=>new Response('segment',{status:statuses[attempts++]}));
    const result=await h.read(url,'arraybuffer');
    assert.equal(attempts,statuses.length);
    if (statuses.at(-1)===200) assert.equal(new TextDecoder().decode(result),'segment');
    else assert.equal(result,'stopped');
  }
});

test('fragment fetches stay in the chosen directory and omit cookies', async () => {
  const requests=[];
  const h=harness(async(url,options)=>{requests.push({url,options});return new Response('segment');});
  for (const bad of ['../0.ts','https://example.com/0.ts','evil.js','0.ts?key=value','//other.cloudfront.net/0.ts']) {
    assert.equal(await h.read(new URL(bad,cdn).href,'arraybuffer'),'stopped');
  }
  assert.equal(requests.length,0);
  const data=await h.read(new URL('0-muted.ts',cdn).href,'arraybuffer');
  assert.equal(new TextDecoder().decode(data),'segment');
  assert.equal(requests[0].options.credentials,'omit');
  assert.equal(requests[0].options.redirect,'error');
});

test('destroy and abort cancel pending recording requests without late callbacks', async () => {
  for (const action of ['destroy','abort']) {
    let signal;
    const h=harness((url,options)=>new Promise((_,reject)=>{
      signal=options.signal;
      signal.addEventListener('abort',()=>reject(Error('aborted')));
    }));
    const instance=new h.RecordingLoader();
    let success=false;
    instance.load({url:cdn},{},{onSuccess:()=>{success=true;}});
    instance[action]();
    await new Promise(resolve=>setImmediate(resolve));
    assert.ok(signal.aborted);
    assert.equal(success,false);
  }
});

test('one rescue per late publication, only while active and low on buffer',async()=>{
  for (const ahead of [1,10,null]) {
    let requests=0;
    const h=harness(async()=>{requests++;return new Response(body)},()=>ahead);
    await h.read();
    h.advance(6000);
    await h.read();
    await h.read();
    assert.equal(requests,ahead===1?6:5);
  }
});

test('an early playlist denial is not retried and primed media is validated',async()=>{
  for(const [status,text] of [[403,''],[429,''],[200,body+'#EXT-X-ENDLIST']]){
    let requests=0;
    const h=harness(async()=>{requests++;return new Response(text,{status})});
    h.prime(new AbortController().signal);
    assert.equal(await h.read(),'stopped');
    assert.equal(requests,1);
  }
});

test('one stale CDN rollback gets a recheck without passing older media to HLS',async()=>{
  const current=body.replace('TOTAL-SECS:60','TOTAL-SECS:66')+'#EXTINF:6,\n10.ts\n';
  const latest=current.replace('TOTAL-SECS:66','TOTAL-SECS:72')+'#EXTINF:6,\n11.ts\n';
  for (const retry of [latest,body]) {
    const windows=[current,body,retry];
    const h=harness(async()=>new Response(windows.shift()));
    assert.match(await h.read(),/MEDIA-SEQUENCE:5/);
    h.advance(6000);
    const result=await h.read();
    if (retry===latest) assert.match(result,/MEDIA-SEQUENCE:6/);
    else assert.equal(result,'stopped');
    assert.equal(windows.length,0);
  }
});
