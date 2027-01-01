const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const launch = require('./chromium.cjs');

async function recordingFixture(context, rollingDir) {
  const popup = await context.newPage();
  await popup.goto('chrome://extensions');
  const id = await popup.locator('extensions-item').filter({hasText:'FreedomTTV'}).getAttribute('id');
  await popup.goto('chrome-extension://' + id + '/popup.html');
  await popup.waitForSelector('#vod:checked');
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  // A content-script exception can leave playback running with stale controls.
  const errors = [];
  const runtime = await context.newCDPSession(page);
  runtime.on('Runtime.exceptionThrown', ({exceptionDetails: e}) => {
    errors.push(e.exception?.description || e.text);
  });
  await runtime.send('Runtime.enable');
  const headers = {'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Client-ID, Content-Type'};
  const cdn='https://d123.cloudfront.net/current/160p/';
  const opened = [];
  let mediaRequests=0;
  let firstRequest;
  let available=true;
  let unexpected=0;
  await context.route('**/*', async route => {
    const req=route.request();
    const u=new URL(req.url());
    const reply=body=>route.fulfill({body,headers});
    if (req.method()==='OPTIONS') return reply('');
    if (u.host==='www.twitch.tv') return route.fulfill({contentType:'text/html',body:
      '<div class="video-player" style="width:600px;height:400px;position:relative"><video muted autoplay></video></div>'});
    if (u.host==='gql.twitch.tv') {
      const query=JSON.parse(req.postData());
      const createdAt=new Date(Date.now()-36000).toISOString();
      const user={login:'example',stream:{id:'42',type:'live',createdAt},
        videos:{edges:[{node:{id:'321',status:available?'RECORDING':'RECORDED',broadcastType:'ARCHIVE',lengthSeconds:36,createdAt}}]}};
      opened.push(query.variables.isVod ? 'grant' : 'metadata');
      return reply(JSON.stringify({data:query.variables.isVod?{videoPlaybackAccessToken:{signature:'signed',value:'anonymous'}}:{user}}));
    }
    if (u.host==='usher.ttvnw.net' && u.pathname==='/vod/321.m3u8')
      return reply('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=160x90,CODECS="avc1.64001F,mp4a.40.2"\n'+cdn+'index-dvr.m3u8');
    if (u.href===cdn+'index-dvr.m3u8') {
      mediaRequests++;
      if (rollingDir) {
        firstRequest ??= Date.now();
        const count=6+Math.floor((Date.now()-firstRequest)/6000);
        return reply('#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXT-X-MEDIA-SEQUENCE:0\n'+
          '#EXT-X-TWITCH-TOTAL-SECS:'+count*6+'\n#EXT-X-MAP:URI="init-0.mp4"\n'+
          Array.from({length:count},(_,i)=>'#EXTINF:6,\n'+i+'.mp4\n').join(''));
      }
      const playlist=fs.readFileSync('tests/fixtures/playlist.m3u8','utf8')
        .replace('#EXT-X-ENDLIST','').replace('#EXTM3U','#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXT-X-TWITCH-TOTAL-SECS:36');
      return reply(playlist);
    }
    if (u.href.startsWith(cdn) && /^(?:init-0|\d+)\.mp4$/.test(u.href.slice(cdn.length)))
      return reply(fs.readFileSync((rollingDir || 'tests/fixtures')+'/'+u.href.slice(cdn.length)));
    unexpected++;
    return route.abort();
  });
  await page.goto('https://www.twitch.tv/example');
  await page.waitForSelector('html[data-fttv-vod]');
  return {popup,page,errors,opened,get mediaRequests(){return mediaRequests;},
    get unexpected(){return unexpected;},set available(value){available=value;}};
}

test('offline Chromium decodes a rolling recording, handles toggles, navigation and unavailable archives', {timeout:40000}, async () => {
  const context = await launch();
  try {
    const fixture=await recordingFixture(context);
    const {popup,page,errors,opened}=fixture;
    await page.evaluate(async () => {
      const original=document.querySelector('video');
      const canvas=document.createElement('canvas');
      const ctx=canvas.getContext('2d');
      original.srcObject=canvas.captureStream(10);
      setInterval(()=>ctx.fillRect(0,0,1,1),100);
      await original.play();
      window.emit = state => window.dispatchEvent(new CustomEvent('fttv-status',{detail:{channel:'example',state,height:720}}));
    });
    const emit = state=>page.evaluate(state=>window.emit(state),state);
    const host=page.locator('.fttv-recording[data-playing]');
    const stopped=()=>page.locator('.fttv-recording').waitFor({state:'detached'});
    const grant = page.waitForResponse(r=>r.url().startsWith('https://usher.ttvnw.net/vod/'));
    await emit('search');
    await grant;
    assert.deepEqual(opened,['metadata','grant']);
    assert.equal(fixture.mediaRequests,0);
    assert.equal(await page.locator('.fttv-recording').count(),0);
    await emit('covered');
    await host.waitFor();
    await page.waitForFunction(()=>document.querySelector('.fttv-recording')?.shadowRoot.querySelector('video').getVideoPlaybackQuality().totalVideoFrames>3);
    assert.deepEqual(errors,[]);
    assert.deepEqual(opened,['metadata','grant']);
    assert.equal(await host.evaluate(n=>getComputedStyle(n).opacity),'1');
    // The top-right player can arrive after the recording and before any
    // clean secondary feed poll. Its controls and padding belong to the slot.
    await page.evaluate(() => {
      const column = document.createElement('aside');
      column.className = 'channel-root__right-column';
      column.style.cssText = 'position:absolute;top:8px;left:608px;width:320px;height:700px;display:flex;flex-direction:column;gap:16px;overflow:hidden';
      column.innerHTML = `
        <div class="picture-by-picture-player" style="flex:none;padding-bottom:6px">
          <video style="display:block;width:320px;height:180px"></video><button>Preview</button>
        </div>
        <div class="stream-chat" style="display:flex;flex-direction:column;flex:1;overflow:hidden">
          <div class="stream-chat-header" style="height:40px">Chat</div>
          <div class="chat-room" style="flex:1"></div><input id="chat-input">
        </div>`;
      document.body.append(column);
    });
    const slot=page.locator('.picture-by-picture-player');
    const header=page.locator('.stream-chat-header');
    const checkChat=async()=>{
      await page.waitForSelector('.picture-by-picture-player[data-fttv-preview-source]');
      assert.equal(await slot.evaluate(e=>getComputedStyle(e).opacity),'0');
      assert.equal(await slot.locator('video').evaluate(v=>v.muted),true);
      assert.equal((await header.boundingBox()).y,8);
      assert.equal(await page.locator('#chat-input').evaluate(e=>e.getBoundingClientRect().bottom),708);
      await header.click({trial:true});
      assert.equal(await page.locator('.fttv-picture,.fttv-preview-sound').count(),0);
    };
    await checkChat();
    await popup.locator('#cover').click();
    await page.waitForSelector('html:not([data-fttv-cover])');
    await checkChat();
    await popup.locator('#cover').click();
    await page.waitForSelector('html[data-fttv-cover]');
    await checkChat();
    // A clean playlist can arrive seconds before Twitch clears the ad UI.
    await page.evaluate(() => {
      window.firstRecording = document.querySelector('.fttv-recording');
      const label = document.createElement('span');
      label.dataset.aTarget = 'video-ad-countdown';
      label.textContent = 'Ad · 4 seconds';
      document.querySelector('.video-player').append(label);
    });
    await emit('live');
    await page.waitForTimeout(500);
    const continuity = () => page.evaluate(() =>
      firstRecording.isConnected && firstRecording.hasAttribute('data-playing') &&
      document.querySelector('.video-player').hasAttribute('data-fttv-covered'));
    assert.equal(await continuity(),true, 'recording must remain visible while the countdown is active');
    await emit('covered');
    await page.evaluate(() => document.querySelector('[data-a-target="video-ad-countdown"]').remove());
    await emit('swapped');
    await page.waitForTimeout(400);
    await emit('covered');
    assert.equal(await continuity(),true, 'a transient clean response must not destroy the decoder');
    // With a clean playlist but a paused native player, time alone must
    // never complete the handoff.
    await page.evaluate(()=>document.querySelector('video').pause());
    const beforeStall = await host.locator('video').evaluate(v=>v.getVideoPlaybackQuality().totalVideoFrames);
    await emit('live');
    await page.waitForTimeout(2500);
    assert.equal(await continuity(),true);
    assert.ok(await host.locator('video').evaluate((v,n)=>!v.paused && v.getVideoPlaybackQuality().totalVideoFrames>n+5,beforeStall),
      'A hidden native pause must not freeze a working recording');
    await emit('covered');
    await page.evaluate(()=>document.querySelector('video').play());
    assert.deepEqual(opened,['metadata','grant']);
    assert.equal(await host.locator('video').evaluate(v=>v.muted),true);
    await page.evaluate(()=>{
      window.leaks=0;
      const player=document.querySelector('.video-player');
      const link=document.createElement('a');
      link.href='#ad';
      link.style.cssText='position:absolute;inset:0;z-index:999999';
      player.append(link);
      for (const type of ['pointerdown','click','dblclick','auxclick']) {
        player.addEventListener(type,e=>{e.preventDefault();window.leaks++;});
      }
    });
    const recordingVideo=host.locator('video');
    const control=name=>host.getByRole('button',{name,exact:true});
    await recordingVideo.click();
    assert.equal(await recordingVideo.evaluate(v=>v.paused),true);
    await page.evaluate(async()=>{const v=document.querySelector('video'); v.pause(); await v.play();});
    assert.equal(await recordingVideo.evaluate(v=>v.paused),true,'native play cannot undo a deliberate recording pause');
    assert.equal(await page.evaluate(()=>document.querySelector('video').paused),false);
    await control('Play').click();
    await control('Pause').click();
    await recordingVideo.press('Space');
    await control('Pause').waitFor();
    await control('Recording settings').click();
    await host.getByLabel('Speed').selectOption('0.75');
    assert.equal(await recordingVideo.evaluate(v=>v.playbackRate),0.75);
    await host.getByLabel('Picture').selectOption('cover');
    assert.equal(await recordingVideo.evaluate(v=>v.style.objectFit),'cover');
    await page.keyboard.press('Escape');
    await control('Fullscreen').click();
    await control('Exit fullscreen').click();
    await control('Unmute').click();
    await control('Mute').waitFor();
    await page.evaluate(()=>{document.querySelector('video').volume=0.65;});
    await page.waitForFunction(()=>firstRecording.shadowRoot.querySelector('input').value==='65');
    // Also exercise a first drop well after the recording started.
    await page.evaluate(async()=>{
      const live=document.querySelector('video');
      for (const level of [0,1]) {
        const changed=new Promise(resolve=>live.addEventListener('volumechange',resolve,{once:true}));
        live.volume=level;
        await changed;
      }
    });
    assert.deepEqual(await recordingVideo.evaluate(v=>[v.volume,v.muted]),[0.65,false]);
    await host.getByRole('slider').press('ArrowLeft');
    assert.equal(await recordingVideo.evaluate(v=>v.volume),0.64);
    assert.equal(await page.evaluate(()=>document.querySelector('video').volume),0.64);
    await recordingVideo.click({button:'middle'});
    assert.equal(await page.evaluate(()=>window.leaks),0);
    assert.equal(await host.locator('video').evaluate(v=>v.muted),false);
    assert.equal(await page.evaluate(()=>document.querySelector('video').muted),true);
    await popup.locator('#vod').click();
    await stopped();
    assert.equal(await slot.evaluate(e=>getComputedStyle(e).opacity),'1');
    assert.equal(await slot.locator('video').evaluate(v=>v.muted),false);
    assert.ok((await header.boundingBox()).y>190);
    assert.equal(await page.locator('[data-fttv-covered]').count(),1);
    await page.mouse.click(255,185);
    assert.equal(await page.evaluate(()=>window.leaks),0);
    // Promote a verified live preview, then switch straight to a recording.
    await slot.locator('video').evaluate(async v=>{
      const canvas=document.createElement('canvas');
      canvas.width=640;
      canvas.height=360;
      v.srcObject=canvas.captureStream(10);
      setInterval(()=>canvas.getContext('2d').fillRect(0,0,1,1),100);
      await v.play();
      for (const [feed,state,height] of [['main','covered',720],['side','live',360]]) {
        window.dispatchEvent(new CustomEvent('fttv-status',{
          detail:{channel:'example',feed,state,height,inputHeight:height}}));
      }
    });
    await page.waitForSelector('[data-fttv-picture="preview"]');
    assert.equal((await header.boundingBox()).y,8);
    await header.click({trial:true});
    await popup.locator('#vod').click();
    await host.waitFor();
    await checkChat();
    await emit('swapped');
    await stopped();
    assert.equal(await page.locator('[data-fttv-preview-source],[data-fttv-chat-fill],[data-fttv-chat-lift]').count(),0);
    assert.equal(await page.locator('[data-fttv-covered]').count(),0);
    assert.equal(await page.evaluate(()=>document.querySelector('video').muted),true);
    // An immediately following break must not be locked out by a prior success.
    await emit('covered');
    await host.waitFor();
    await popup.locator('#vod').click();
    await emit('covered');
    fixture.available=false;
    await popup.locator('#vod').click();
    await page.waitForTimeout(500);
    assert.deepEqual(opened,['metadata','grant','metadata','grant','metadata','grant','metadata']);
    await stopped();
    assert.equal(await page.locator('[data-fttv-covered]').count(),1);
    await emit('live');
    await popup.locator('#vod').click();
    fixture.available=true;
    await popup.locator('#vod').click();
    await page.waitForSelector('html[data-fttv-vod]');
    await emit('covered');
    await host.waitFor();
    await page.evaluate(()=>history.pushState({},'','/different'));
    await stopped();
    assert.equal(await page.locator('[data-fttv-preview-source],[data-fttv-chat-fill],[data-fttv-chat-lift]').count(),0);
    assert.equal(await page.locator('[data-fttv-covered]').count(),0);
    assert.equal(fixture.unexpected,0);
    assert.deepEqual(errors,[]);
  } finally {await context.close();}
});

// The fixture has a 500 Hz AAC tone. Measure both decoded signals before the
// silent output gain, so this works headlessly without using a sound device.
const soak=process.env.FTTV_MIDROLL_SOAK==='1';
test('early Twitch silence, replacement videos and viewer mutes during backup search', {timeout:30000}, async () => {
  const context = await launch();
  try {
    const {page,errors} = await recordingFixture(context);
    await page.evaluate(async () => {
      window.live = document.querySelector('video');
      const canvas = document.createElement('canvas');
      live.srcObject = canvas.captureStream(10);
      setInterval(() => canvas.getContext('2d').fillRect(0,0,1,1), 100);
      await live.play();
      window.emit = state => window.dispatchEvent(new CustomEvent('fttv-status',
        {detail:{channel:'example', state, height:720}}));
      const mute = document.createElement('button');
      mute.dataset.aTarget = 'player-mute-unmute-button';
      mute.textContent = 'Toggle mute';
      mute.onclick = () => { live.muted = !live.muted; };
      live.parentElement.append(mute);
      live.volume = 0.37;
      live.muted = false;
      emit('live');
    });
    const host = page.locator('.fttv-recording[data-playing]');
    const check = async (muted, level) => {
      await host.waitFor();
      assert.deepEqual(await host.locator('video').evaluate(v => [v.muted,v.volume,live.muted]),
        [muted,level,true]);
      await page.evaluate(() => emit('live'));
      await host.waitFor({state:'detached'});
      assert.deepEqual(await page.evaluate(() => [live.muted,live.volume]), [muted,level]);
    };
    await page.waitForFunction(() => live.currentTime > 0.4);
    await page.evaluate(() => { live.muted = true; live.volume = 0; });
    await page.waitForTimeout(180);
    await page.evaluate(() => { emit('search'); emit('covered'); });
    await check(false,0.37);

    // The visible player can still be muted by the viewer during a search.
    await page.evaluate(() => emit('search'));
    await page.getByText('Toggle mute').click();
    await page.evaluate(() => emit('covered'));
    await check(true,0.37);
    await page.evaluate(() => emit('search'));
    await page.getByText('Toggle mute').click();
    await page.evaluate(() => emit('covered'));
    await check(false,0.37);

    await page.evaluate(async () => {
      emit('search');
      const next = document.createElement('video');
      next.muted = true;
      next.volume = 0;
      next.srcObject = live.srcObject;
      live.replaceWith(next);
      window.live = next;
      await next.play();
      emit('covered');
    });
    await check(false,0.37);
    await page.getByText('Toggle mute').click();
    await page.evaluate(() => emit('covered'));
    await check(true,0.37);
    assert.deepEqual(errors,[]);
  } finally { await context.close(); }
});

test('simulated midroll preserves recording audio through native silence and returns sound to live', {timeout:soak?220000:35000}, async t => {
  let rollingDir;
  if (soak) {
    fs.mkdirSync('dist',{recursive:true});
    rollingDir=fs.mkdtempSync('dist/rolling-');
    require('node:child_process').execFileSync('ffmpeg',[
      '-v','error','-f','lavfi','-i','color=c=blue:size=160x90:rate=5:duration=210',
      '-f','lavfi','-i','sine=frequency=500:sample_rate=16000:duration=210',
      '-c:v','libx264','-g','30','-c:a','aac','-b:a','16k','-hls_time','6','-hls_list_size','0',
      '-hls_segment_type','fmp4','-hls_fmp4_init_filename','init-0.mp4','-hls_segment_filename','%d.mp4','playlist.m3u8'
    ],{cwd:rollingDir,windowsHide:true});
  }
  const context=await launch();
  try {
    const {page,popup,errors}=await recordingFixture(context,rollingDir);
    const report=action=>popup.evaluate(async action=>{
      const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
      return chrome.tabs.sendMessage(tab.id,action,{frameId:0});
    },action);
    await report('test-start');
    const media=Buffer.concat(['init-0',0,1,2,3,4,5].map(n=>fs.readFileSync('tests/fixtures/'+n+'.mp4')));
    await page.evaluate(async bytes=>{
      const ac=new AudioContext();
      const output=ac.createGain();
      output.gain.value=0;
      output.connect(ac.destination);
      await ac.resume();
      window.levelFor=v=>{
        const analyser=ac.createAnalyser();
        ac.createMediaElementSource(v).connect(analyser).connect(output);
        const samples=new Float32Array(analyser.fftSize);
        return ()=>{
          analyser.getFloatTimeDomainData(samples);
          return Math.max(...samples);
        };
      };
      const live=window.live=document.querySelector('video');
      window.livePeak=levelFor(live);
      live.src=URL.createObjectURL(new Blob([Uint8Array.from(atob(bytes),c=>c.charCodeAt(0))],{type:'video/mp4'}));
      live.volume=0.42;
      live.muted=false;
      await live.play();
      window.emit=state=>window.dispatchEvent(new CustomEvent('fttv-status',{detail:{channel:'example',state,height:720}}));
      emit('live');
    },media.toString('base64'));
    await page.waitForFunction(()=>livePeak()>0.02 && live.currentTime>0.2);
    const host=page.locator('.fttv-recording[data-playing]');
    await page.evaluate(()=>{
      emit('search');
      // Twitch drops its native level before the replacement has even loaded.
      live.volume=0;
      emit('covered');
    });
    await host.waitFor();
    const start=await host.locator('video').evaluate(v=>{
      window.vod=v;
      window.vodPeak=levelFor(v);
      return [v.volume,v.muted,live.muted];
    });
    assert.deepEqual(start,[0.42,false,true],'recording should start at the clean live volume');
    await page.waitForFunction(()=>vodPeak()>0.02 && livePeak()<0.001);
    await page.evaluate(()=>{vod.muted=true;vod.volume=0;});
    await page.waitForFunction(()=>!vod.muted && vod.volume===0.42 && vodPeak()>0.02);
    await page.evaluate(()=>{
      live.pause();
      live.volume=1;
      window.samples=[];
      window.timer=setInterval(()=>{
        if (vod.isConnected) samples.push([vodPeak(),livePeak(),vod.volume,vod.muted,live.muted]);
      },75);
    });
    await page.waitForTimeout(200);
    await page.evaluate(()=>{live.volume=0;emit('covered');});
    if (soak) {
      for (let i=0;i<31;i++) {
        await page.waitForTimeout(5000);
        await page.evaluate(()=>emit('covered'));
        assert.equal(await host.count(),1);
      }
    }
    await page.waitForTimeout(1300);
    const during=(await report('test-save')).finalVideo;
    assert.deepEqual([during.muted,during.volume,during.recordingMuted,during.recordingVolume],[true,0,false,42]);
    await page.evaluate(async()=>{emit('live');await live.play();});
    await host.waitFor({state:'detached'});
    const readings=await page.evaluate(()=>{clearInterval(timer);return samples;});
    assert.ok(readings.length>=(soak?1900:25));
    for (const [signal,hidden,volume,muted,protectedLive] of readings) {
      assert.deepEqual([volume,muted,protectedLive],[0.42,false,true]);
      assert.ok(signal>0.02 && hidden<0.001,'recording tone alone should be audible during cover: '+[signal,hidden]);
    }
    await page.waitForFunction(()=>livePeak()>0.02 && vodPeak()<0.001);
    if (soak) {
      const position=await page.evaluate(()=>live.currentTime);
      await page.waitForTimeout(15000);
      assert.ok(await page.evaluate(start=>live.currentTime>start+13 && livePeak()>0.02 && vodPeak()<0.001,position));
    }
    assert.deepEqual(await page.evaluate(()=>[live.volume,live.muted,live.paused,vod.paused]),[0.42,false,false,true]);
    await report('test-stop');
    const after=(await report('test-save')).finalVideo;
    assert.deepEqual([after.muted,after.volume,after.recordingVolume],[false,42,null]);
    t.diagnostic(readings.length+' covered samples, minimum recording peak '+Math.min(...readings.map(r=>r[0])).toFixed(4)+
      ', maximum live peak '+Math.max(...readings.map(r=>r[1])).toFixed(4));
    assert.deepEqual(errors,[]);
  } finally {await context.close();}
});

test('recording respects silent starts, recording-only mute and slider choices across consecutive breaks', {timeout:30000}, async () => {
  const context=await launch();
  try {
    const {page,errors}=await recordingFixture(context);
    await page.evaluate(async()=>{
      window.live=document.querySelector('video');
      const canvas=document.createElement('canvas');
      live.srcObject=canvas.captureStream(10);
      setInterval(()=>canvas.getContext('2d').fillRect(0,0,1,1),100);
      await live.play();
      window.emit=state=>window.dispatchEvent(new CustomEvent('fttv-status',{detail:{channel:'example',state,height:720}}));
    });
    const host=page.locator('.fttv-recording[data-playing]');
    const start=async (volume,muted)=>{
      await page.evaluate(([volume,muted])=>{
        live.volume=volume;
        live.muted=muted;
        emit('live');
        emit('covered');
        live.volume=0;
      },[volume,muted]);
      await host.waitFor();
      assert.deepEqual(await host.locator('video').evaluate(v=>[v.volume,v.muted,live.muted]),[volume,muted,true]);
    };
    const finish=async (volume,muted)=>{
      await page.evaluate(()=>emit('live'));
      await host.waitFor({state:'detached'});
      assert.deepEqual(await page.evaluate(()=>[live.volume,live.muted]),[volume,muted]);
    };
    await start(0.35,true);
    await host.getByRole('button',{name:'Unmute'}).click();
    assert.equal(await host.locator('video').evaluate(v=>v.muted),false);
    await finish(0.35,true);
    await start(0,false);
    await page.evaluate(()=>{live.volume=0.8;});
    await page.waitForTimeout(150);
    assert.equal(await host.locator('video').evaluate(v=>v.volume),0);
    await finish(0,false);
    await start(0.42,false);
    await host.getByRole('slider').press('ArrowLeft');
    await page.evaluate(()=>{live.volume=0;});
    await host.getByRole('button',{name:'Mute',exact:true}).click();
    await page.evaluate(()=>{live.volume=0.9;});
    await page.waitForTimeout(150);
    assert.deepEqual(await host.locator('video').evaluate(v=>[v.volume,v.muted]),[0.41,true]);
    await finish(0.41,false);
    await start(0.41,false);
    await host.getByRole('slider').press('Home');
    await page.evaluate(()=>{live.volume=0.41;});
    await page.waitForTimeout(150);
    assert.equal(await host.locator('video').evaluate(v=>v.volume),0);
    await finish(0,false);
    assert.deepEqual(errors,[]);
  } finally {await context.close();}
});

async function startNative(page) {
  await page.evaluate(async()=>{
    const v=document.querySelector('video'), canvas=document.createElement('canvas');
    const g=canvas.getContext('2d');
    setInterval(()=>g.fillRect(0,0,1,1),100);
    v.srcObject=canvas.captureStream(10);
    await v.play();
    window.emit=(state,extra={})=>dispatchEvent(new CustomEvent('fttv-status',{
      detail:{channel:'example',feed:'fixture',inputHeight:1080,height:1080,state,...extra}}));
  });
}

test('corroborated midroll primes playlist text only and uses it once under cover',async t=>{
  const ctx=await launch();
  t.after(()=>ctx.close());
  const f=await recordingFixture(ctx);
  const {page,popup,errors,opened}=f;
  await startNative(page);
  let fragments=0;
  page.on('request',r=>{if(r.url().endsWith('.mp4')) fragments++});
  const primed=page.waitForResponse(r=>r.url().endsWith('/index-dvr.m3u8'));
  await page.evaluate(()=>{
    emit('search',{height:0});
    emit('prepareMidroll');
    emit('prepareMidroll');
    emit('live',{warmRecording:true,primeManifest:true});
  });
  await primed;
  assert.equal(fragments,0);
  assert.equal(await page.locator('.fttv-recording').count(),0);
  await page.evaluate(()=>emit('covered'));
  await page.waitForSelector('.fttv-recording[data-playing]');
  assert.equal(f.mediaRequests,1);
  assert.deepEqual(opened,['metadata','grant']);
  assert.ok(fragments>0);
  await popup.waitForFunction(()=>document.getElementById('decoded').textContent==='90p');
  assert.deepEqual(await popup.locator('#quality b').allTextContents(),['90p','90p','1080p']);
  assert.match(await page.locator('.fttv-recording .tag').innerText(),/90p/);
  assert.deepEqual(errors,[]);
});

test('a clean replacement cancels midroll preparation without starting a recording',async t=>{
  const ctx=await launch();
  t.after(()=>ctx.close());
  const {page,errors,opened}=await recordingFixture(ctx);
  await startNative(page);
  const manifest=page.waitForRequest(r=>r.url().endsWith('/index-dvr.m3u8'));
  const requests=[];
  page.on('request',r=>{if(r.url().endsWith('.mp4'))requests.push(r.url())});
  await page.evaluate(()=>{
    emit('search',{height:0});
    emit('prepareMidroll',{feed:'other'});
    emit('prepareMidroll');
  });
  await manifest;
  await page.evaluate(()=>emit('swapped',{source:'embed',delivered:true}));
  await page.waitForTimeout(250);
  assert.equal(await page.locator('.fttv-recording,[data-fttv-covered]').count(),0);
  assert.deepEqual(requests,[]);
  assert.deepEqual(opened,['metadata','grant']);
  assert.deepEqual(errors,[]);
});

test('a hidden startup interruption retries once and autoplay denial requires a trusted click',async t=>{
  const ctx=await launch();
  t.after(()=>ctx.close());
  const {page,errors,opened}=await recordingFixture(ctx);
  await startNative(page);
  const runtime=await ctx.newCDPSession(page);
  let contextId;
  runtime.on('Runtime.executionContextCreated',({context})=>{
    if(context.origin.startsWith('chrome-extension:'))contextId=context.id;
  });
  await runtime.send('Runtime.enable');
  assert.ok(contextId);
  const evaluate=async expression=>{
    const {result,exceptionDetails}=await runtime.send('Runtime.evaluate',{contextId,expression});
    assert.equal(exceptionDetails,undefined);
    return result.value;
  };
  await evaluate(`
    globalThis.isHidden=true;
    globalThis.attempts=0;
    Object.defineProperty(document,'hidden',{get:()=>isHidden});
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){
      if(this.getRootNode().host?.classList.contains('fttv-recording') && ++attempts<=2)
        return Promise.reject(new DOMException('',attempts===1?'AbortError':'NotAllowedError'));
      return play.call(this);
    };
  `);
  await page.evaluate(()=>emit('covered'));
  await page.waitForSelector('.fttv-recording video',{state:'attached'});
  for(let i=0;i<40&&!await evaluate('attempts');i++)await page.waitForTimeout(50);
  assert.equal(await evaluate('attempts'),1);
  await evaluate("isHidden=false;document.dispatchEvent(new Event('visibilitychange'));document.dispatchEvent(new Event('visibilitychange'))");
  const button=page.getByRole('button',{name:'Start recording',exact:true});
  await button.waitFor();
  await button.evaluate(el=>el.click());
  assert.equal(await evaluate('attempts'),2);
  await button.click();
  await page.waitForSelector('.fttv-recording[data-playing]');
  assert.equal(await button.count(),0);
  assert.equal(await evaluate('attempts'),3);
  assert.deepEqual(opened,['metadata','grant']);
  assert.deepEqual(errors,[]);
});
