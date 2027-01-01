const {test}=require('node:test');
const assert=require('node:assert/strict');
const launch=require('./chromium.cjs');
const site='https://www.twitch.tv';
const channel=site+'/Example';

async function fixture(t){
  const ctx=await launch();
  t.after(()=>ctx.close());
  ctx.setDefaultTimeout(5000);
  const popup=await ctx.newPage();
  await popup.goto('chrome://extensions');
  const id=await popup.locator('extensions-item').filter({hasText:'FreedomTTV'}).getAttribute('id');
  await popup.goto('chrome-extension://'+id+'/popup.html');
  await popup.waitForSelector('#block:checked');
  const errors=[];
  popup.on('pageerror',e=>errors.push(e.message));
  await ctx.route(/^https?:/,r=>{
    if (r.request().resourceType()!=='document') return r.abort();
    return r.fulfill({contentType:'text/html',body:
      '<style>.video-player{position:relative;width:640px;height:360px}video{width:100%;height:100%}</style>'+
      '<div class="video-player"><div class="video-ref"><video muted></video></div></div>'+
      '<aside class="right-column">Chat</aside><div class="extension-overlay"></div>'});
  });
  const open=async(url=channel)=>{
    const page=await ctx.newPage();
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(url);
    await page.waitForSelector('html[data-fttv-overlays]');
    await page.evaluate(()=>{
      window.video=document.querySelector('video');
      window.emit=(state,extra={})=>window.dispatchEvent(new CustomEvent('fttv-status',{
        detail:{state,channel:'example',feed:'fixture',inputHeight:720,height:360,...extra}}));
      window.makeStream=async()=>{
        const c=document.createElement('canvas');
        c.width=1280;c.height=720;
        const g=c.getContext('2d');
        let n=0;
        video.srcObject=c.captureStream(10);
        setInterval(()=>g.fillRect(n++%1280,0,2,2),100);
        video.volume=.37;
        await video.play();
      };
    });
    return page;
  };
  const page=await open();
  const send=msg=>popup.evaluate(async msg=>{
    const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
    return chrome.tabs.sendMessage(tab.id,msg,{frameId:0});
  },msg);
  t.after(()=>assert.deepEqual(errors,[]));
  return {ctx,popup,page,open,send};
}

test('display protection requires placement evidence and releases moved videos',async t=>{
  const {page,popup}=await fixture(t);
  await page.evaluate(()=>{
    const editor=document.createElement('video');
    editor.id='editorial';
    editor.src='https://images.media-amazon.com/ordinary.mp4';
    const placement=document.createElement('div');
    placement.dataset.aTarget='stream-display-ad';
    placement.innerHTML='<video id="placed"></video>';
    document.body.append(editor,placement);
  });
  await page.waitForSelector('#placed[data-fttv-ad]',{state:'attached'});
  const read=()=>page.evaluate(()=>['editorial','placed'].map(id=>{
    const v=document.getElementById(id);
    return [v.muted,v.hasAttribute('data-fttv-ad'),!!v.getClientRects().length];
  }));
  assert.deepEqual(await read(),[[false,false,true],[true,true,false]]);
  await popup.waitForFunction(()=>document.querySelector('#blockedCount').textContent==='1');
  await page.evaluate(()=>document.body.append(document.querySelector('#placed')));
  await page.waitForSelector('#placed:not([data-fttv-ad])');
  assert.deepEqual((await read())[1],[false,false,true]);
});

test('diagnostics refuse unsupported routes and missing or offline players',async t=>{
  const {page,send}=await fixture(t);
  const offered=[];
  for(const path of ['/','/directory','/videos/123','/example/clip/demo','/settings','/example/videos']){
    await page.evaluate(path=>history.pushState({},'',path),path);
    if((await send('test-start')).running)offered.push(path);
    await send('test-stop');
  }
  await page.evaluate(()=>{
    history.pushState({},'','/example');
    document.querySelector('.video-player').dataset.aTarget='offline-channel-main-content';
  });
  if((await send('test-start')).running)offered.push('offline');
  await send('test-stop');
  await page.evaluate(()=>document.querySelector('.video-player').remove());
  if((await send('test-start')).running)offered.push('missing');
  assert.deepEqual(offered,[]);
});

test('a hidden player cannot start diagnostics or contribute visible playback time',async t=>{
  const {page,send}=await fixture(t);
  await page.evaluate(async()=>{await makeStream();emit('live');});
  assert.equal((await send('test-start')).running,true);
  await page.evaluate(()=>document.querySelector('.video-player').hidden=true);
  await page.waitForTimeout(2200);
  await send('test-stop');
  const report=await send('test-save');
  assert.equal((await send('test-start')).running,false);
  assert.equal(report.playbackSeconds.unknown,report.elapsed);
});

test('status distinguishes selected backup resolution from decoded frames and times one break',async t=>{
  const {page,send}=await fixture(t);
  await page.evaluate(async()=>{await makeStream();emit('live');emit('swapped');});
  const first=await send('status');
  assert.deepEqual([first.state,first.height,first.decoded,first.input],['swapped',360,720,720]);
  await page.waitForTimeout(1100);
  await page.evaluate(()=>emit('swapped',{height:480}));
  const next=await send('status');
  assert.ok(next.breakSeconds>=1);
  assert.equal(next.height,480);
  await page.evaluate(()=>emit('live'));
  assert.equal((await send('status')).breakSeconds,null);
});

test('exceptions follow exact channels across tabs, SPA navigation and embeds, with full removal', {timeout:30000},async t=>{
  const {page,popup,open}=await fixture(t);
  await page.evaluate(async()=>{
    await makeStream();
    video.muted=false;
    window.signals=[];
    addEventListener('fttv-enable',e=>signals.push(e.detail));
    const slot=document.createElement('div');
    slot.dataset.aTarget='ad-banner';
    slot.innerHTML='<video id="banner"></video>';
    document.body.append(slot);
    emit('covered');
  });
  await page.waitForSelector('[data-fttv-covered]');
  await popup.waitForFunction(()=>document.querySelector('#channelName').textContent==='example');
  await popup.locator('#allow').check();
  const off='html[data-fttv-overlays]:not([data-fttv-block]):not([data-fttv-displayads])';
  const on='html[data-fttv-block][data-fttv-displayads]';
  await page.waitForSelector(off);
  assert.deepEqual(await page.evaluate(()=>{
    emit('covered');
    return [video.muted,video.volume,document.querySelector('#banner').muted,
      !!document.querySelector('[data-fttv-covered],.fttv-recording'),signals.at(-1)];
  }),[false,.37,false,false,false]);
  const second=await open(site+'/example2');
  await second.waitForSelector(on);
  const embedded=await open('https://player.twitch.tv/?channel=EXAMPLE&parent=example.invalid');
  await embedded.waitForSelector(off);
  await page.evaluate(()=>history.pushState({},'','/example2'));
  await page.waitForSelector(on);
  assert.equal(await page.evaluate(()=>signals.at(-1)),true);
  await page.evaluate(()=>history.back());
  await page.waitForSelector(off);
  await page.reload();
  await page.waitForSelector(off);
  await second.bringToFront();
  await popup.waitForFunction(()=>document.querySelector('#channelName').textContent==='example2');
  await popup.locator('#allow').check();
  await second.waitForSelector(off);
  await popup.locator('#manage').click();
  await popup.getByRole('button',{name:'Remove example',exact:true}).click();
  await embedded.waitForSelector(on);
  await page.waitForSelector(on);
  await second.waitForSelector(off);
  await popup.locator('#clearAll').click();
  await second.waitForSelector(on);
  assert.deepEqual(await popup.evaluate(async()=>Object.keys(await chrome.storage.local.get(null)).filter(k=>k.startsWith('allow:'))),[]);
});

test('tab pause stays local, preserves diagnostic export and resets on reload',async t=>{
  const {page,popup,send,open}=await fixture(t);
  await popup.waitForSelector('#pauseHere');
  assert.equal((await send('test-start')).running,true);
  await popup.locator('#pauseHere').click();
  await page.waitForSelector('html:not([data-fttv-block]):not([data-fttv-displayads])');
  assert.equal((await send('test-start')).running,false);
  assert.equal((await send('test-save')).end,'protection paused');
  await popup.locator('#diagnostics').click();
  await popup.waitForSelector('#saveTest');
  assert.equal(await popup.locator('#toggleTest').isVisible(),false);
  await page.evaluate(()=>history.pushState({},'','/another'));
  await page.waitForSelector('html[data-fttv-overlays]:not([data-fttv-block])');
  const other=await open();
  await other.waitForSelector('html[data-fttv-block]');
  await page.reload();
  await page.waitForSelector('html[data-fttv-block]');
});

test('manual resume respects viewer intent and refuses stale requests, gates and ad breaks',async t=>{
  const {page,send,popup}=await fixture(t);
  await page.evaluate(async()=>{await makeStream();emit('live');video.pause();});
  const request={type:'recover',channel:'example',action:'resume'};
  assert.equal((await send('status')).recovery,'resume');
  assert.equal(await send({...request,channel:'other'}),false);
  await page.evaluate(()=>emit('covered'));
  assert.equal(await send(request),false);
  await page.evaluate(()=>{emit('live');document.body.dataset.aTarget='player-overlay-content-gate';});
  assert.equal(await send(request),false);
  await page.evaluate(()=>delete document.body.dataset.aTarget);
  await popup.waitForSelector('#recover');
  assert.equal(await page.evaluate(()=>video.paused),true);
  await popup.locator('#recover').click();
  await page.waitForFunction(()=>!video.paused);
  assert.deepEqual(await page.evaluate(()=>[video.muted,video.volume,location.pathname]),[true,.37,'/Example']);
  assert.equal(await send(request),false);
});

test('popup shows quality independently, changes timer preference and hides it after return',async t=>{
  const {page,popup}=await fixture(t);
  await page.evaluate(async()=>{await makeStream();emit('swapped');});
  await popup.waitForSelector('#timer');
  assert.deepEqual(await popup.locator('#quality b').allTextContents(),['720p','360p','720p']);
  await popup.waitForFunction(()=>document.querySelector('#timer').textContent!=='0:00');
  if(process.env.FTTV_CAPTURE)await popup.locator('body').screenshot({path:process.env.FTTV_CAPTURE});
  await popup.locator('#diagnostics').click();
  await popup.locator('#showTimer').uncheck();
  await popup.locator('#timer').waitFor({state:'hidden'});
  await popup.reload();
  await popup.waitForSelector('#quality');
  assert.equal(await popup.locator('#timer').isVisible(),false);
  await popup.locator('#diagnostics').click();
  await popup.locator('#showTimer').check();
  await popup.waitForSelector('#timer');
  await page.evaluate(()=>emit('live'));
  await popup.locator('#timer').waitFor({state:'hidden'});
});

test('a moved display creative counts once and a new occupied slot counts separately',async t=>{
  const {page,popup}=await fixture(t);
  await page.evaluate(()=>{
    const slot=document.createElement('div');
    slot.dataset.aTarget='ad-banner';
    slot.innerHTML='<video id="spot"></video>';
    document.body.append(slot);
  });
  const count=n=>popup.waitForFunction(n=>document.querySelector('#blockedCount').textContent===String(n),n);
  await count(1);
  await page.evaluate(()=>{
    const slot=document.createElement('div');
    slot.dataset.aTarget='stream-display-ad';
    slot.append(document.getElementById('spot'));
    document.body.append(slot);
  });
  await page.waitForTimeout(200);
  assert.equal(await popup.evaluate(async()=>(await chrome.storage.local.get('displays')).displays),1);
  await page.evaluate(()=>document.querySelector('[data-a-target="ad-banner"]').append(document.createElement('canvas')));
  await count(2);
});

test('an exception stops actual worker probes, covers and recording lookups, then re-enables them', {timeout:20000},async t=>{
  const {ctx,page,popup,send}=await fixture(t);
  const media='https://edge.playlist.ttvnw.net/test.m3u8';
  let grants=0, recordings=0;
  await ctx.route(/^https:\/\/(assets\.twitch\.tv|usher\.ttvnw\.net|edge\.playlist\.ttvnw\.net|gql\.twitch\.tv)\//,r=>{
    const req=r.request(),u=new URL(req.url());
    const reply=(body,contentType='text/plain')=>r.fulfill({body,contentType,headers:{
      'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'POST'}});
    if(req.method()==='OPTIONS')return reply('');
    if(u.host==='assets.twitch.tv')return reply('onmessage=async e=>postMessage(await (await fetch(e.data)).text())','text/javascript');
    if(u.host==='usher.ttvnw.net')return reply('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1.4D402A"\n'+media);
    if(u.href===media)return reply('#EXTM3U\n#EXTINF:2,Amazon|1\nad.ts\n');
    if(JSON.parse(req.postData()).variables?.isLive)grants++;
    else recordings++;
    return reply('{}');
  });
  await popup.evaluate(()=>chrome.storage.local.set({'allow:example':true}));
  await page.waitForSelector('html:not([data-fttv-block])');
  await page.evaluate(async()=>{
    await makeStream();
    const worker=new Worker(URL.createObjectURL(new Blob(["importScripts('https://assets.twitch.tv/assets/amazon-ivs-wasmworker.min-test.js')"])));
    window.poll=u=>new Promise(done=>{worker.onmessage=e=>done(e.data);worker.postMessage(u)});
    await poll('https://usher.ttvnw.net/api/channel/hls/example.m3u8');
  });
  const poll=()=>page.evaluate(url=>poll(url),media);
  assert.match(await poll(),/Amazon/);
  assert.deepEqual([grants,recordings],[0,0]);
  assert.equal((await send('test-start')).running,false);
  await popup.evaluate(()=>chrome.storage.local.remove('allow:example'));
  await page.waitForSelector('html[data-fttv-block]');
  await poll();
  await page.waitForSelector('[data-fttv-covered]');
  assert.ok(grants>0);
  await popup.evaluate(()=>chrome.storage.local.set({'allow:example':true}));
  await page.waitForSelector('[data-fttv-covered]',{state:'detached'});
  const before=[grants,recordings];
  await poll();
  await page.waitForTimeout(900);
  assert.deepEqual([grants,recordings],before);
  assert.equal(await page.locator('[data-fttv-covered],.fttv-recording').count(),0);
});

test('jump to live requires a sustained stall and an explicit click on a seekable clean player', {timeout:18000},async t=>{
  const {page,send,popup}=await fixture(t);
  const bytes=['init-0',0,5].map(n=>require('node:fs').readFileSync('tests/fixtures/'+n+'.mp4').toString('base64'));
  await page.evaluate(async bytes=>{
    const source=new MediaSource();
    video.src=URL.createObjectURL(source);
    await new Promise(resolve=>source.onsourceopen=resolve);
    const sb=source.addSourceBuffer('video/mp4; codecs="avc1.64001f,mp4a.40.2"');
    for(const chunk of bytes){
      sb.appendBuffer(Uint8Array.from(atob(chunk),c=>c.charCodeAt(0)));
      await new Promise(resolve=>sb.onupdateend=resolve);
    }
    source.duration=Infinity;
    source.setLiveSeekableRange(0,36);
    video.currentTime=5;
    await video.play();
    emit('live');
  },bytes);
  const info=await send('status');
  assert.equal(info.recovery,'');
  await page.waitForFunction(()=>video.readyState<3 && video.currentTime>5.5);
  for(let n=0;n<6;n++){await send('status');await page.waitForTimeout(850);}
  const next=await send('status');
  assert.notEqual(next.recovery,'resume');
  assert.equal(await page.evaluate(()=>video.currentTime<12),true);
  assert.equal(next.recovery,'live');
  await popup.getByRole('button',{name:'Jump to live'}).click();
  await page.waitForFunction(()=>video.currentTime>=34);
});

async function bufferedPlayer(t){
  const {page,popup,send}=await fixture(t);
  await popup.evaluate(()=>chrome.storage.local.set({vod:false}));
  await page.waitForSelector('html:not([data-fttv-vod])');
  const bytes=['init-0',0,1].map(n=>require('node:fs').readFileSync('tests/fixtures/'+n+'.mp4').toString('base64'));
  await page.evaluate(async bytes=>{
    const source=new MediaSource();
    video.src=URL.createObjectURL(source);
    await new Promise(resolve=>source.onsourceopen=resolve);
    const sb=source.addSourceBuffer('video/mp4; codecs="avc1.64001f,mp4a.40.2"');
    window.append=i=>new Promise(resolve=>{
      sb.onupdateend=resolve;
      sb.appendBuffer(Uint8Array.from(atob(bytes[i]),c=>c.charCodeAt(0)));
    });
    await append(0);await append(1);
    video.currentTime=2;
    await video.play();
    emit('live');
    window.swap=delivered=>emit('swapped',{height:video.videoHeight,inputHeight:video.videoHeight,source:'site',delivered});
  },bytes);
  return {page,popup,send};
}

test('VOD off, a stale label clears only after verified delivery and playback beyond the old buffer',async t=>{
  const {page,popup,send}=await bufferedPlayer(t);
  await send('test-start');
  await page.evaluate(()=>{
    const label=document.createElement('div');
    label.dataset.aTarget='video-ad-countdown';
    label.textContent='Ad';
    document.querySelector('.video-player').append(label);
    swap(false);
  });
  await page.waitForSelector('[data-fttv-covered]');
  assert.equal((await send('test-save')).finalVideo.maskReason,'delivery');
  await page.evaluate(()=>swap(true));
  assert.equal((await send('test-save')).finalVideo.maskReason,'buffer');
  await page.evaluate(async()=>{await append(2);swap(true);});
  await page.waitForFunction(()=>video.currentTime>4.5);
  assert.equal(await page.locator('[data-fttv-covered]').count(),1);
  await page.waitForSelector('[data-fttv-covered]',{state:'detached',timeout:7000});
  assert.equal((await send('test-save')).finalVideo.maskReason,'confirmedSwap');
  assert.equal(await popup.evaluate(async()=>(await chrome.storage.local.get('backupProfile')).backupProfile),'site');
  await page.evaluate(()=>emit('covered'));
  await page.waitForSelector('[data-fttv-covered]');
});

test('VOD off, the exported report links a successful retry to the segment and active refresh', {timeout:25000},async t=>{
  const {ctx,page,popup,send}=await fixture(t);
  await popup.evaluate(()=>chrome.storage.local.set({vod:false}));
  await page.waitForSelector('html:not([data-fttv-vod])');
  const master='https://usher.ttvnw.net/api/channel/hls/example.m3u8';
  const edge='https://edge.playlist.ttvnw.net/';
  let grants=0,ads=false,ready=false,recordings=0;
  await ctx.route(/^https:\/\/(assets\.twitch\.tv|usher\.ttvnw\.net|edge\.playlist\.ttvnw\.net|gql\.twitch\.tv)\//,r=>{
    const req=r.request(),url=new URL(req.url());
    const reply=(body,contentType='text/plain')=>r.fulfill({body,contentType,headers:{
      'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'POST'}});
    if(req.method()==='OPTIONS')return reply('');
    if(url.host==='assets.twitch.tv')return reply('onmessage=async e=>postMessage(await (await fetch(e.data)).text())','text/javascript');
    if(url.host==='gql.twitch.tv'){
      if(!JSON.parse(req.postData()).variables.isLive) recordings++;
      return reply(JSON.stringify({data:{streamPlaybackAccessToken:{signature:'private',value:'private'+(++grants)}}}));
    }
    if(url.host==='usher.ttvnw.net'){
      const name=url.searchParams.get('token')||'main';
      return reply('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1.4D402A"\n'+edge+name+'.m3u8');
    }
    if(url.pathname==='/clean.ts') return reply('ok');
    const original=url.pathname==='/main.m3u8';
    const dirty=original ? ads : !ready;
    return reply('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n'+(dirty?
      '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",X-ROLL="'+(original?'MIDROLL':'PREROLL')+'"\n'+
      [1,2,3].map(i=>'#EXTINF:2,Amazon|private\nprivate'+i+'.ts\n').join('') :
      '#EXTINF:2,live\nclean.ts\n'));
  });
  await page.evaluate(async master=>{
    await makeStream();
    const worker=new Worker(URL.createObjectURL(new Blob(["importScripts('https://assets.twitch.tv/assets/amazon-ivs-wasmworker.min-test.js')"])));
    window.fetchInWorker=u=>new Promise(done=>{worker.onmessage=e=>done(e.data);worker.postMessage(u)});
    await fetchInWorker(master);
  },master);
  const poll=(name='main.m3u8')=>page.evaluate(url=>fetchInWorker(url),edge+name);
  await send('test-start');
  await poll();
  ads=true;
  assert.match(await poll(),/MIDROLL/);
  await page.waitForSelector('[data-fttv-covered]');
  assert.equal(grants,6);
  await page.waitForTimeout(6150);
  ready=true;
  assert.match(await poll(),/clean\.ts/);
  await poll('clean.ts');
  await poll();
  await page.waitForSelector('[data-fttv-covered]',{state:'detached'});
  const report=await send('test-save');
  assert.equal(report.finalVideo.vod,false);
  assert.equal(report.finalVideo.cleanDelivered,true);
  assert.equal(report.methods.main.fresh.adEvidence,6);
  assert.equal(report.methods.main.fresh.selected,1);
  const winner=report.probes.find(e=>e.outcome==='selected');
  const chain=report.probes.filter(e=>e.sessionId===winner.sessionId);
  assert.ok(report.probes.some(e=>e.roll==='preroll' && e.ads===3 && e.adMs===6000));
  assert.ok(chain.some(e=>e.outcome==='clean' && e.method==='fresh' && e.round===1));
  assert.ok(chain.some(e=>e.outcome==='clean' && e.method==='active'));
  assert.ok(chain.some(e=>e.outcome==='segment' && e.http===200));
  assert.doesNotMatch(JSON.stringify(report),/private|https:|\.ttvnw|example|Amazon/);
  assert.equal(grants,7);
  assert.equal(recordings,0);
});

test('native return needs a static label, fresh delivery and progress past the old buffer',async t=>{
  const {page}=await bufferedPlayer(t);
  const covered=page.locator('[data-fttv-covered]');
  await page.evaluate(async()=>{
    const label=document.createElement('div');
    label.dataset.aTarget='video-ad-label';
    label.textContent='Ad';
    document.querySelector('.video-player').append(label);
    const height=video.videoHeight;
    emit('covered',{height,inputHeight:height});
    window.livePoll=(polls,segments)=>emit('live',{height,inputHeight:height,proofId:1,
      cleanPolls:polls,cleanAdvances:polls-1,cleanResponses:segments,recentNative:true});
    livePoll(1,0);
    await append(2);
    livePoll(3,1);
  });
  await covered.waitFor();
  await page.waitForFunction(()=>video.currentTime>7.25,null,{timeout:8000});
  assert.equal(await covered.count(),1);
  await page.evaluate(()=>livePoll(4,2));
  await covered.waitFor({state:'detached',timeout:2500});
  await page.evaluate(()=>{document.querySelector('[data-a-target="video-ad-label"]').textContent='Next ad';});
  await covered.waitFor();
});

test('a swap becoming covered changes the category once across a retained route',async t=>{
  const {page,popup}=await fixture(t);
  await popup.locator('#vod').uncheck();
  await page.waitForSelector('html:not([data-fttv-vod])');
  await page.evaluate(async()=>{
    await makeStream();
    emit('swapped',{source:'embed'});
    const label=document.createElement('div');
    label.dataset.aTarget='video-ad-label';
    label.textContent='Ad';
    document.querySelector('.video-player').append(label);
    emit('covered');
    emit('covered');
    history.pushState(null,'','/another');
  });
  // The popup updates after storage commits. Poll its rendered count with
  // a synchronous predicate so a pending Promise cannot satisfy the wait.
  const waitForMasks=n=>popup.waitForFunction(expected=>
    document.querySelector('#breakdown .masks b').textContent===String(expected),n,{polling:50});
  await waitForMasks(1);
  await page.evaluate(()=>document.querySelector('[data-a-target="video-ad-label"]').remove());
  await page.waitForSelector('[data-fttv-covered]',{state:'detached'});
  await page.evaluate(()=>{
    const label=document.createElement('div');
    label.dataset.aTarget='video-ad-label';
    label.textContent='New ad';
    document.querySelector('.video-player').append(label);
  });
  await waitForMasks(2);
  const counts=await popup.evaluate(()=>chrome.storage.local.get(['adsBlocked','swaps','masks']));
  assert.deepEqual(counts,{adsBlocked:2,masks:2,swaps:0});
});
