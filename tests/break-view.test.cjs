const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const launch = require('./chromium.cjs');

// Read the composited player, including the closed shadow root. A status
// change alone doesn't prove that the right video is visible above the ad.
async function pixel(page, x=460, y=255) {
  const shot = await page.screenshot({clip:{x,y,width:4,height:4}});
  return page.evaluate(async png => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + png;
    await image.decode();
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.drawImage(image,0,0);
    return [...ctx.getImageData(1,1,1,1).data].slice(0,3).map(n=>Math.round(n/255));
  }, shot.toString('base64'));
}

test('a muted MediaSource preview respects main volume, handles denied playback and releases its capture', {timeout:20000}, async () => {
  const ctx = await launch();
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(4000);
    await page.setContent('<div id="player"></div><aside class="right-column"><video muted id="side"></video></aside>');
    await page.addScriptTag({path:path.join(process.env.FTTV_TEST_DIR || 'extension','break-view.js')});
    const media = Buffer.concat(['init-0','0','1'].map(n=>fs.readFileSync('tests/fixtures/'+n+'.mp4')));
    await page.evaluate(async bytes=>{
      const mse = new MediaSource();
      side.src = URL.createObjectURL(mse);
      await new Promise(resolve=>mse.addEventListener('sourceopen',resolve,{once:true}));
      const buffer = mse.addSourceBuffer('video/mp4; codecs="avc1.64000a, mp4a.40.2"');
      buffer.appendBuffer(Uint8Array.from(atob(bytes),c=>c.charCodeAt(0)));
      await side.play();
      window.view = new BreakView(player,{volume:0.35,paused:false});
      view.preview = side;
      view.audible = false;
      view.promote();
      window.sound = view.audio;
      window.track = view.track;
    },media.toString('base64'));
    await page.waitForFunction(()=>view.sound==='muted');
    assert.deepEqual(await page.evaluate(()=>[sound.paused,sound.volume,side.muted]),[true,0.35,true]);
    await page.evaluate(()=>{
      sound.play = ()=>Promise.reject(new DOMException('Simulated autoplay restriction','NotAllowedError'));
      view.toggleSound();
    });
    await page.waitForFunction(()=>view.sound==='blocked' && view.button.hasAttribute('data-blocked'));
    await page.evaluate(()=>{delete sound.play;view.toggleSound();});
    await page.waitForFunction(()=>view.sound==='playing' && sound.currentTime>0);
    await page.evaluate(()=>{view.native.volume=0.17;view.syncSound();});
    assert.equal(await page.evaluate(()=>sound.volume),0.17);
    await page.evaluate(()=>{view.native.volume=0;view.syncSound();});
    assert.equal(await page.evaluate(()=>view.sound),'muted');
    await page.evaluate(()=>view.restorePreview());
    assert.deepEqual(await page.evaluate(()=>[track.readyState,sound.srcObject,side.paused,side.muted]),['ended',null,false,true]);
  } finally { await ctx.close(); }
});

test('preview selection rejects ambiguous matches and prefers the dedicated slot', {timeout:12000}, async () => {
  const ctx = await launch();
  try {
    const page = await ctx.newPage();
    await page.setContent('<style>body{margin:0;display:flex}video{width:160px;height:90px}</style>'+
      '<div id="player" style="width:800px;height:450px"></div>'+
      '<aside class="right-column"><video muted id="a"></video><div id="slot"><video muted id="b"></video></div></aside>');
    await page.addScriptTag({path:path.join(process.env.FTTV_TEST_DIR||'extension','break-view.js')});
    const result=await page.evaluate(async()=>{
      const view=new BreakView(player,{paused:false,volume:1});
      const canvas=document.createElement('canvas');
      canvas.width=640; canvas.height=360;
      const stream=canvas.captureStream(10);
      a.srcObject=b.srcObject=stream;
      const timer=setInterval(()=>canvas.getContext('2d').fillRect(0,0,1,1),50);
      await Promise.all([a.play(),b.play()]);
      const pick=()=>view.candidate(new Set([360]),'.ad',false)?.id || '';
      const tied=pick();
      slot.className='picture-by-picture-player';
      const dedicated=pick();
      slot.classList.add('ad');
      const rejected=pick();
      clearInterval(timer);
      stream.getTracks().forEach(t=>t.stop());
      return [tied,dedicated,rejected];
    });
    assert.deepEqual(result,['','b','a']);
  } finally {await ctx.close();}
});

test('fill the 190px chat reservation and keep the first live frame full size through late ad layout changes', {timeout:20000}, async () => {
  const ctx=await launch();
  try {
    const page=await ctx.newPage();
    page.setDefaultTimeout(5000);
    await page.setViewportSize({width:1913,height:962});
    await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:`
      <style>
      body {margin:0}
      #player {position:absolute;left:235px;top:50px;width:1340px;height:754px}
      #layer, .video-ref, video {width:100%;height:100%}
      #layer {position:absolute;transition:height 3s,transform 3s}
      #controls {transition:opacity 1s}
      aside {position:absolute;top:50px;left:1575px;bottom:0;width:338px;overflow:hidden}
      #side {position:absolute;top:0;height:190px}
      .chat-shell {height:100%;padding-top:190px;box-sizing:border-box}
      .stream-chat {display:flex;flex-direction:column;height:100%;position:relative}
      .stream-chat-header {height:40px;flex:none}
      .chat-room {flex:auto}
      #input {height:60px;flex:none}
      </style>
      <div class="video-player" id="player"><div id="layer" class="video-player__container">
        <div class="video-ref"><video id="main" muted></video></div></div>
        <div id="controls"></div></div>
      <aside class="channel-root__right-column">
        <video id="side" muted></video>
        <div class="chat-shell"><div class="stream-chat"><div class="stream-chat-header" id="heading">Stream Chat</div>
        <div class="chat-room"></div><div id="input"></div></div></div>
      </aside>`}));
    await page.goto('https://www.twitch.tv/example');
    await page.waitForSelector('html[data-fttv-block]');
    await page.evaluate(async()=>{
      window.emit=(feed,state,height)=>window.dispatchEvent(new CustomEvent('fttv-status',{
        detail:{channel:'example',feed,state,inputHeight:height,height}}));
      for (const el of [main,side]) {
        const canvas=document.createElement('canvas');
        canvas.width=el===main?1280:640;
        canvas.height=el===main?720:360;
        const g=canvas.getContext('2d');
        el.srcObject=canvas.captureStream(10);
        setInterval(()=>g.fillRect(0,0,1,1),100);
        await el.play();
      }
      emit('original','live',720);
      const label=document.createElement('div');
      label.dataset.aTarget='video-ad-countdown';
      label.textContent='Ad';
      player.append(label);
    });
    await page.waitForSelector('#player[data-fttv-covered]');
    const chat=()=>page.evaluate(()=>[heading.getBoundingClientRect().top,input.getBoundingClientRect().bottom]);
    assert.deepEqual(await chat(),[240,962]);
    await page.evaluate(()=>emit('other','swapped',360));
    await page.waitForSelector('#player[data-fttv-picture="preview"]');
    assert.deepEqual(await chat(),[50,962]);
    assert.ok(await page.evaluate(()=>heading.contains(document.elementFromPoint(1700,70))));
    // Twitch can replace the shell with a padded reservation during playback.
    await page.evaluate(()=>{
      const old=document.querySelector('.chat-shell');
      const shell=document.createElement('div');
      shell.className='chat-shell';
      shell.style.paddingTop='210px';
      shell.append(old.firstElementChild);
      old.replaceWith(shell);
      side.style.cssText='width:300px;left:19px;height:169px';
    });
    await page.waitForFunction(()=>heading.getBoundingClientRect().top===50);
    assert.deepEqual(await chat(),[50,962]);
    await page.locator('#heading').click({trial:true});
    const frames=await page.evaluate(async()=>{
      const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
      const samples=[];
      player.querySelector('[data-a-target]').remove();
      for (let i=0; i<32; i++) {
        await frame();
        const box=main.getBoundingClientRect();
        samples.push([box.x,box.y,box.width,box.height]);
        if (i===2) layer.style.height='688px';
        if (i===4) layer.style.height='669px';
        if (i===6) layer.style.transform='scale(0.88)';
        if (i===12) layer.removeAttribute('style');
      }
      return samples;
    });
    for (const box of frames) assert.deepEqual(box,[235,50,1340,754]);
    assert.deepEqual(await chat(),[260,962]);
    assert.equal(await page.locator('[data-fttv-chat-fill],[data-fttv-chat-lift]').count(),0);
    assert.equal(await page.evaluate(()=>getComputedStyle(controls).transitionDuration),'1s');
    await page.evaluate(()=>history.pushState({},'', '/different'));
    await page.waitForSelector('[data-fttv-recover],[data-fttv-fit]',{state:'detached'});
    assert.match(await page.evaluate(()=>getComputedStyle(layer).transitionDuration),/3s/);
  } finally {await ctx.close();}
});

test('1440p midroll and parallel 360p preview with VOD off, including the late secondary swap', {timeout:45000}, async () => {
  const ctx = await launch();
  try {
    const popup = await ctx.newPage();
    await popup.goto('chrome://extensions');
    const id = await popup.locator('extensions-item').filter({hasText:'FreedomTTV'}).getAttribute('id');
    await popup.goto('chrome-extension://' + id + '/popup.html');
    await popup.waitForSelector('#vod:checked');
    await popup.locator('#vod').click();
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror',e=>errors.push(e.message));
    const edge = 'https://edge.playlist.ttvnw.net/';
    const master = 'https://usher.ttvnw.net/api/channel/hls/example.m3u8';
    let dirty = false, recordings = 0;
    await ctx.route('**/*',route=>{
      const req = route.request(), url = new URL(req.url());
      const text = body => route.fulfill({body,headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*'}});
      if (url.host==='www.twitch.tv') return route.fulfill({contentType:'text/html',body:`
        <style>body{margin:0}.right-column{position:absolute;left:960px;top:60px;width:320px}
        #player{position:relative;width:960px;height:540px;background:black}
        .video-ref,video{display:block;width:100%;height:100%}
        #player a{position:absolute;inset:0;background:red;z-index:99999}</style>
        <aside class="right-column"><div class="video-player"><video id="side" muted></video></div>
        <div id="chat" style="height:400px;background:magenta">Stream Chat</div></aside>
        <div class="video-player" id="player"><div class="video-ref"><video id="main" muted></video></div></div>`});
      if (url.host==='assets.twitch.tv') return route.fulfill({contentType:'text/javascript',body:
        'onmessage=async e=>{await(await fetch(e.data)).text();postMessage("ok")}'});
      if (req.method()==='OPTIONS') return text('');
      if (url.host==='gql.twitch.tv') {
        if (!JSON.parse(req.postData()).variables.isLive) recordings++;
        return text(JSON.stringify({data:{streamPlaybackAccessToken:{signature:'signed',value:'public'}}}));
      }
      if (url.host==='usher.ttvnw.net') {
        const kind = url.searchParams.get('test') || 'backup';
        const variant = kind==='main' ? '2560x1440,CODECS="hev1.1"' : '640x360,CODECS="avc1.4D402A"';
        return text('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION='+variant+'\n'+edge+kind+'.m3u8');
      }
      if (url.href.startsWith(edge)) {
        const ad = dirty && url.pathname!=='/backup.m3u8';
        return text('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:'+(url.pathname==='/side.m3u8'?5:100)+'\n'+
          (ad?'#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",X-ROLL="MIDROLL"\n#EXTINF:2,Amazon|99\nad.ts':
            '#EXTINF:2,live\nsegment.ts'));
      }
      return route.abort();
    });
    await page.goto('https://www.twitch.tv/example');
    await page.waitForSelector('html[data-fttv-block]:not([data-fttv-vod])');
    await page.evaluate(async ({edge,master})=>{
      const bootstrap = URL.createObjectURL(new Blob(["importScripts('https://assets.twitch.tv/assets/amazon-ivs-wasmworker.min-test.js')"]));
      const worker = new Worker(bootstrap);
      const fetchMedia = url => new Promise(done=>{worker.onmessage=()=>done(true);worker.postMessage(url);});
      window.poll = name => fetchMedia(edge+name+'.m3u8');
      window.colors = {main:'blue',side:'lime'};
      for (const name of ['main','side']) {
        const v = document.getElementById(name);
        const canvas = document.createElement('canvas');
        canvas.width = name==='main'?2560:640;
        canvas.height = name==='main'?1440:360;
        const g = canvas.getContext('2d');
        v.srcObject = canvas.captureStream(8);
        setInterval(()=>{g.fillStyle=colors[name];g.fillRect(0,0,canvas.width,canvas.height);},125);
        await v.play();
        await fetchMedia(master+'?test='+name);
      }
    },{edge,master});
    await page.click('#main');
    await page.evaluate(()=>{main.muted=false;});
    const send = msg=>popup.evaluate(async msg=>{
      const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
      return chrome.tabs.sendMessage(tab.id,msg,{frameId:0});
    },msg);
    const poll = name => page.evaluate(n=>poll(n),name);
    const picture = mode=>page.waitForSelector('#player[data-fttv-picture="'+mode+'"]');
    const sampled = async field=>{
      for (let i=0; i<25; i++) {
        if ((await send('test-save'))[field] > 0) return;
        await page.waitForTimeout(150);
      }
      assert.fail('Missing diagnostic sample for '+field);
    };
    await send('test-start');
    await poll('main');
    await poll('side');
    await sampled('secondaryPolls');
    assert.equal((await send('status')).state,'live');
    dirty = true;
    await poll('main');
    await picture('still');
    await page.evaluate(()=>{
      colors.main='red';
      const label = document.createElement('div');
      label.dataset.aTarget='video-ad-countdown';
      label.textContent='Ad';
      player.append(label,document.createElement('a'));
      window.leaks=0;
      player.onclick=()=>window.leaks++;
    });
    await poll('side');
    await picture('preview');
    await poll('main');
    await poll('side');
    assert.deepEqual(await pixel(page),[0,1,0]);
    assert.deepEqual(await pixel(page,1100,150),[1,0,1]);
    assert.equal((await page.locator('#chat').boundingBox()).y,60);
    await page.evaluate(()=>{colors.side='cyan';});
    await page.waitForTimeout(600);
    assert.deepEqual(await pixel(page),[0,1,1]);
    await page.mouse.click(350,210);
    assert.deepEqual(await page.evaluate(()=>[main.muted,side.muted,leaks]),[true,true,0]);
    assert.equal((await send('status')).state,'preview');
    assert.equal((await send('status')).sound,'unavailable');
    await sampled('previewSamples');
    await page.evaluate(()=>{side.pause();});
    await picture('still');
    assert.equal((await send('test-save')).finalVideo.previewLoss.reason,'paused');
    // The most recent verified preview replaces the older pre-break still briefly.
    assert.deepEqual(await pixel(page),[0,1,1]);
    await page.waitForTimeout(4100);
    assert.deepEqual(await pixel(page),[0,0,1]);
    assert.deepEqual(await pixel(page,1100,150),[0,1,1]);
    assert.equal((await page.locator('#chat').boundingBox()).y,240);
    assert.equal((await send('status')).state,'still');
    await sampled('stillSamples');
    await page.evaluate(async()=>{
      const ctx = new AudioContext();
      const dst = ctx.createMediaStreamDestination();
      const tone = ctx.createOscillator();
      tone.connect(dst);
      tone.start();
      side.srcObject.addTrack(dst.stream.getAudioTracks()[0]);
      await ctx.resume();
      await side.play();
    });
    await picture('preview');
    await sampled('previewAudioSamples');
    assert.equal((await send('status')).sound,'playing');
    await page.evaluate(() => { main.volume=0; main.pause(); });
    assert.equal((await send('status')).sound,'playing');
    await page.evaluate(() => main.play());
    assert.deepEqual(await page.evaluate(()=>[main.muted,side.muted]),[true,true]);
    await page.getByRole('button',{name:'Mute preview'}).click();
    assert.equal((await send('status')).sound,'muted');
    await page.getByRole('button',{name:'Enable preview sound'}).click();
    assert.equal((await send('status')).sound,'playing');
    assert.equal(await page.evaluate(()=>leaks),0);
    dirty=false;
    await poll('main');
    dirty=true;
    await poll('side');
    await picture('preview');
    await page.evaluate(()=>{
      colors.main='blue';
      document.querySelector('.video-ref').style.cssText='height:calc(100% - 64px);width:88%;margin:auto';
      player.querySelector('a').remove();
      player.querySelector('[data-a-target]').style.display='none';
    });
    await page.waitForSelector('[data-fttv-covered]',{state:'detached'});
    assert.equal(await page.locator('.fttv-picture').count(),0);
    assert.equal(await page.locator('.fttv-preview-sound, [data-fttv-preview-source]').count(),0);
    assert.equal((await page.locator('#chat').boundingBox()).y,240);
    assert.equal(await page.evaluate(()=>side.srcObject.getAudioTracks()[0].readyState),'live');
    assert.deepEqual(await page.locator('#main').boundingBox(),{x:0,y:0,width:960,height:540});
    assert.deepEqual(await page.evaluate(()=>[main.muted,side.muted]),[false,true]);
    assert.equal(await page.evaluate(()=>main.volume),1);
    assert.equal((await send('status')).state,'live');
    await page.evaluate(()=>history.replaceState({},'', '?referrer=home'));
    await page.waitForTimeout(12500);
    assert.equal((await send('status')).state,'live');
    assert.equal(await popup.locator('#status').textContent(),'Live · Original Twitch stream');
    const report = await send('test-save');
    assert.equal(report.secondaryPolls,4);
    assert.equal(report.finalVideo.vod,false);
    assert.equal(report.secondary.filter(e=>e.state==='measurement').length,4);
    assert.ok(report.secondary.some(e=>e.state==='swapped' && e.height===360));
    assert.ok(report.probes.some(e=>e.secondary && e.outcome==='clean'));
    assert.ok(report.probes.some(e=>!e.secondary && e.outcome==='codec'));
    assert.ok(report.timeline.some(e=>e.previewReason==='selected'));
    assert.equal(report.polls,4);
    assert.equal(report.sequenceRollbacks,0);
    assert.equal(report.finalVideo.fit,true);
    assert.equal(report.finalVideo.videoWidth,960);
    assert.equal(report.finalVideo.height,1440);
    assert.equal(report.recordingSamples,0);
    assert.equal(await popup.locator('#blockedCount').textContent(),'1');
    assert.equal(recordings,0);
    assert.deepEqual(errors,[]);
    await page.evaluate(()=>history.pushState({},'', '/different'));
    await page.waitForSelector('[data-fttv-fit]',{state:'detached'});
    assert.equal((await send('status')).state,'waiting');
  } finally { await ctx.close(); }
});

test('a verified preview keeps audio without hidden paints and releases it on loss of evidence', async () => {
  const ctx=await launch();
  try {
    const page=await ctx.newPage();
    page.setDefaultTimeout(5000);
    await page.setContent('<style>body{margin:0;display:flex}video{width:160px;height:90px}</style>'+
      '<div id="player" style="width:800px;height:450px"></div>'+
      '<aside class="right-column"><video muted id="side"></video></aside>');
    await page.addScriptTag({path:path.join(process.env.FTTV_TEST_DIR||'extension','break-view.js')});
    const media=Buffer.concat(['init-0',0,1].map(n=>fs.readFileSync('tests/fixtures/'+n+'.mp4')));
    await page.evaluate(async bytes=>{
      const mse=new MediaSource();
      side.src=URL.createObjectURL(mse);
      await new Promise(r=>mse.addEventListener('sourceopen',r,{once:true}));
      const buffer=mse.addSourceBuffer('video/mp4; codecs="avc1.64000a, mp4a.40.2"');
      buffer.appendBuffer(Uint8Array.from(atob(bytes),c=>c.charCodeAt(0)));
      await side.play();
      window.view=new BreakView(player,{volume:0.35,paused:false});
      window.tick=(clean=true)=>view.update(true,new Set(clean?[side.videoHeight]:[]),
        '.ad',{volume:0.35,playing:true,audible:true});
      tick();
    },media.toString('base64'));
    await page.waitForFunction(()=>view.sound==='playing' && view.audio.currentTime>0);
    const result=await page.evaluate(async()=>{
      const audio=view.audio, start=audio.currentTime, paint=view.lastFrame;
      Object.defineProperty(document,'hidden',{get:()=>true});
      for(let i=0;i<5;i++){
        await new Promise(resolve=>setTimeout(resolve,500));
        tick();
      }
      const checks=[view.sound,view.audio===audio,audio.currentTime>start,view.lastFrame===paint];
      tick(false);
      return [...checks,view.sound,audio.srcObject===null];
    });
    assert.deepEqual(result,['playing',true,true,true,'unavailable',true]);
  } finally { await ctx.close(); }
});
