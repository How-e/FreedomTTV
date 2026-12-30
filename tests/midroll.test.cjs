const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const launch = require('./chromium.cjs');
const vm = require('node:vm');

function observer(){
  const script=fs.readFileSync(path.join(process.env.FTTV_TEST_DIR||'extension','midroll.js'),'utf8');
  let t=0, tick, handle, event, missing=false, dropped=0;
  const makeVideo=()=>({get currentTime(){return t;},readyState:4,paused:false,
    getVideoPlaybackQuality:()=>({totalVideoFrames:t*60,droppedVideoFrames:dropped})});
  let video=makeVideo();
  let mode='native';
  const player={querySelector:s=>s.startsWith('.video-ref')?video:null,hasAttribute:()=>false};
  const document={hidden:false,querySelector:()=>missing?null:player,querySelectorAll:()=>[]};
  const context={performance:{now:()=>t*1000},document,
    presentation:()=>({video:missing || ['still','masked'].includes(mode)?null:video,mode,
      input:720,height:mode==='backup'?360:720,decoded:mode==='backup'?360:720}),
    window:{addEventListener:(name,fn)=>{if(name==='fttv-status')event=fn;},dispatchEvent(){}},
    chrome:{runtime:{getManifest:()=>({version:'demo'}),onMessage:{addListener:fn=>{handle=fn;}}}},
    CustomEvent:class {},setInterval:fn=>{tick=fn;return 1;},clearInterval(){}};
  vm.runInNewContext(script+'\nmidrollTest(()=>"demo",()=>false,undefined,undefined,undefined,undefined,presentation)',context);
  const call=msg=>{let result;handle('test-'+msg,null,v=>{result=v;});return result;};
  const step=({delta=1,mode,poll={live:4}}={})=>{
    t+=delta;
    document.hidden=mode==='hidden';
    missing=mode==='missing';
    if(mode==='dropped') dropped+=60*delta;
    if(mode==='replacement') video=makeVideo();
    video.paused=mode==='paused';
    video.readyState=mode==='buffering'?2:4;
    if(poll)event({detail:{state:'measurement',channel:'demo',...poll}});
    tick();
  };
  call('start');
  for(let i=0;i<34;i++)step();
  return {step,save:()=>call('save'),surface:value=>{mode=value;}};
}

test('duration accounting partitions real intervals without credit across gaps or mode changes',()=>{
  const {step,save,surface}=observer();
  for(const mode of ['paused','buffering','dropped'])for(let i=0;i<3;i++)step({mode});
  for(const mode of ['backup','vod','preview','still','masked']){
    surface(mode);
    step();step();step();
  }
  step({delta:60});
  step({mode:'hidden'});
  step({mode:'missing'});
  const report=save(),s=report.playbackSeconds;
  assert.equal(s.paused,2);
  assert.equal(s.buffering,2);
  assert.equal(s.frozen,2);
  for(const key of ['lowerBackup','vod','preview','still','masked'])assert.equal(s[key],2,key);
  assert.equal(s.native,34);
  assert.equal(s.backup,0);
  assert.equal(Object.values(s).reduce((a,b)=>a+b),report.elapsed);
  assert.ok(s.unknown>=62);
});

for(const mode of ['hidden','gap','missing','dropped','replacement','paused','poll gap']){
  test('recovery requires fresh advancing video after '+mode,()=>{
    const {step,save}=observer();
    step({poll:{ads:2,mid:true}});
    step();
    if(mode==='gap') step({delta:60});
    else {
      for(let i=0;i<14;i++) step({mode,poll:mode==='poll gap'?null:undefined});
      step();
    }
    assert.equal(save().breaks[0].recoveredAt,undefined);
    for(let i=0;i<17;i++)step();
    // The final replacement arrives at t=50. All other uninterrupted
    // windows start at t=51, except the 60-second clock jump to t=96.
    assert.equal(save().breaks[0].recoveredAt,mode==='gap'?111:mode==='replacement'?65:66);
    if(mode==='paused') assert.equal(save().visiblePausedSamples,14);
    if(mode==='dropped') assert.equal(save().noProgressSamples,14);
  });
}

test('stale labelled segments cannot create a break or steal a later marked midroll',()=>{
  const {step,save}=observer();
  step({poll:{ads:2,live:3,historical:true}});
  assert.equal(save().historicalPolls,1);
  assert.equal(save().breaks.length,0);
  step(); step();
  step({poll:{ads:2,mid:true}});
  assert.equal(save().breaks[0].kind,'marked midroll');
  assert.equal(save().breaks[0].at,38);
});

test('a new feed resets recovery and sequence comparisons without exporting identities',()=>{
  const {step,save}=observer();
  step({poll:{ads:4,feed:'private-old',sequence:402}});
  for(let i=0;i<12;i++)step({poll:{live:4,feed:'private-old',sequence:403+i}});
  for(let i=0;i<15;i++)step({poll:{live:3,feed:'private-new',sequence:10+i}});
  assert.equal(save().breaks[0].recoveredAt,undefined);
  step({poll:{live:3,feed:'private-new',sequence:25}});
  const report=save();
  assert.equal(report.breaks[0].recoveredAt,63);
  assert.equal(report.sequenceRollbacks,0);
  assert.equal(report.timeline.filter(e=>e.type==='feed changed').length,1);
  assert.doesNotMatch(JSON.stringify(report),/private-/);
});

test('establish advancing playback before midroll classification, require recovery, stop on channel change',()=>{
  const script=fs.readFileSync(path.join(process.env.FTTV_TEST_DIR||'extension','midroll.js'),'utf8');
  let t=0,tick,handle,active='demo',event;
  const video={get currentTime(){return t;},getVideoPlaybackQuality:()=>({totalVideoFrames:t*60,droppedVideoFrames:0}),readyState:4,videoHeight:720};
  const player={querySelector:s=>s.startsWith('.video-ref')?video:null,hasAttribute:()=>false};
  const context={performance:{now:()=>t*1000},channel:()=>active,
    document:{querySelector:()=>player,querySelectorAll:()=>[]},
    window:{addEventListener:(name,fn)=>{if(name==='fttv-status')event=fn;},dispatchEvent(){}},
    chrome:{runtime:{getManifest:()=>({version:'demo'}),onMessage:{addListener:fn=>{handle=fn;}}}},
    CustomEvent:class {},setInterval:fn=>{tick=fn;return 1;},clearInterval(){}};
  vm.runInNewContext(script+'\nmidrollTest(channel,()=>false)',context);
  function message(msg) {
    let result;
    handle('test-'+msg,null,r=>{result=r;});
    return result;
  }
  function step(detail={live:14}) {
    t++;
    event({detail:{channel:active,state:'measurement',...detail}});
    tick();
  }
  message('start');
  for(let i=0;i<35;i++) step({live:14,maf:true});
  assert.equal(message('save').breaks.length,0);
  assert.equal(message('save').clientCueWindows,1);
  assert.equal(message('save').finalVideo.clock,t);
  assert.equal(message('save').noProgressSamples,0);
  step({ads:8,mid:true,stitched:true});
  step({live:2,ads:6});
  assert.equal(message('save').breaks[0].kind,'marked midroll');
  for(let i=0;i<15;i++) step();
  assert.equal(message('save').breaks[0].recoveredAt,undefined);
  step();
  assert.equal(message('save').breaks[0].recoveredAt,t);
  step({live:14,maf:true});
  assert.equal(message('save').clientCueWindows,2);
  assert.equal(message('save').timeline.at(-1).type,'video');
  for(let i=0;i<20;i++) step();
  step({ads:4});
  assert.equal(message('save').breaks[1].kind,'midstream candidate');
  active='other';
  step();
  assert.equal(message('save').end,'channel changed');
  assert.equal(message('status').running,false);
});

test('midroll observation is opt-in, stays on one tab and exports sanitized worker and playback evidence', {timeout:30000}, async()=>{
  const ctx=await launch();
  try {
    const popup=await ctx.newPage();
    await popup.goto('chrome://extensions');
    const id=await popup.locator('extensions-item').filter({hasText:'FreedomTTV'}).getAttribute('id');
    await popup.goto('chrome-extension://'+id+'/popup.html');
    const page=await ctx.newPage();
    const media='https://edge.playlist.ttvnw.net/test.m3u8';
    const segment='https://edge.ttvnw.net/signed-private-segment.ts?sig=private';
    let ad=false;
    await ctx.route('**/*',route=>{
      const url=new URL(route.request().url());
      const text=body=>route.fulfill({body,headers:{'Access-Control-Allow-Origin':'*'}});
      if (url.host==='www.twitch.tv') return route.fulfill({contentType:'text/html',body:
        '<button data-a-target="user-menu-toggle">private</button><button data-a-target="whispers-button">private</button><div class="video-player"><video></video></div>'});
      if (url.host==='assets.twitch.tv') return route.fulfill({contentType:'text/javascript',body:
        'onmessage=async e=>{await(await fetch(e.data)).text();postMessage("ok")}'});
      if (url.host==='usher.ttvnw.net') return text('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1.64002a"\n'+media);
      if (url.href===media) return text('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:55\n'+
        (ad?'#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",ID="private",X-ROLL="MIDROLL"\n#EXTINF:2,Amazon|private\n'+segment:
        '#EXT-X-DATERANGE:CLASS="twitch-maf-ad",ID="private"\n#EXTINF:2,live\nlive.ts'));
      if (url.href===segment) return text('ok');
      return route.abort();
    });
    await page.goto('https://www.twitch.tv/example');
    await page.waitForSelector('html[data-fttv-block]');
    await page.evaluate(async()=>{
      const url=URL.createObjectURL(new Blob(["importScripts('https://assets.twitch.tv/assets/amazon-ivs-wasmworker.min-test.js')"]));
      const worker=new Worker(url);
      window.poll=u=>new Promise(resolve=>{worker.onmessage=()=>resolve(true);worker.postMessage(u)});
      await poll('https://usher.ttvnw.net/api/channel/hls/example.m3u8');
    });
    const send=msg=>popup.evaluate(async action=>{
      const tab=(await chrome.tabs.query({active:true,currentWindow:true}))[0];
      return chrome.tabs.sendMessage(tab.id,action,{frameId:0});
    },msg);
    assert.equal((await send('test-status')).available,false);
    await popup.getByRole('button', {name:'Settings and diagnostics'}).click();
    await popup.locator('#toggleTest').click();
    await popup.locator('#saveTest').waitFor();
    const poll=url=>page.evaluate(u=>window.poll(u),url);
    await poll(media);
    ad=true;
    await poll(media);
    await poll(segment);
    await page.evaluate(()=>window.dispatchEvent(new CustomEvent('fttv-status',{
      detail:{channel:'example',state:'swapped',source:'private',height:'private'}})));
    await page.evaluate(()=>window.dispatchEvent(new CustomEvent('fttv-status',{
      detail:{channel:'example',state:'probe',outcome:'http',source:'private',feed:'private',
        stage:'private',reason:'private',ms:'private',method:'private',progress:'private',roll:'private',
        sessionId:'private',segmentCount:1,durationsMs:['private'],sameAsPrimary:'private',http:403,token:'private',url:'https://private'}})));
    await popup.locator('#toggleTest').click();
    const download=popup.waitForEvent('download');
    await popup.locator('#saveTest').click();
    const raw=fs.readFileSync(await (await download).path(),'utf8');
    assert.doesNotMatch(raw,/private|https:|\.ttvnw|example|Amazon/);
    const report=JSON.parse(raw);
    assert.equal(report.sessionUI,'signed-in controls visible');
    const denied=report.probes.find(e=>e.http===403);
    assert.deepEqual([denied.source,denied.stage,denied.reason,denied.ms],['','','',0]);
    assert.equal(report.methods.main.fresh.started,6);
    assert.equal(report.methods.main.fresh.network,6);
    assert.equal(denied.sessionId,0);
    assert.deepEqual(denied.durationsMs,[0]);
    const mid=report.timeline.find(e=>e.type==='playlist' && e.mid);
    assert.equal(mid.roll,'midroll');
    assert.equal(mid.adMs,2000);
    assert.equal(report.outcomes.started,6);
    assert.equal(report.outcomes.network,6);
    assert.equal(report.probes.find(e=>e.outcome==='network').stage,'grant');
    assert.equal(report.finalVideo.vod,true);
    assert.equal(report.clientCuePolls,1);
    assert.equal(report.clientCueWindows,1);
    assert.equal(report.filteredCuePolls,1);
    assert.equal(report.timeline.find(e=>e.type==='playlist').codec,'avc1');
    assert.equal(report.finalVideo.dropped,0);
    assert.equal(report.stitchedPolls,1);
    assert.equal(report.labelled,1);
    assert.equal(report.matched,1);
    assert.equal(report.responses,1);
    assert.equal(report.reasons.title,1);
    assert.equal(report.coverTransitions,1);
    assert.equal(report.breaks[0].kind,'unclassified');
    assert.equal(report.end,'manual');
    await poll(media);
    assert.equal((await send('test-status')).polls,2);
  } finally { await ctx.close(); }
});
