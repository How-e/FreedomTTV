'use strict';

class RecordingPlayer {
  state = 'loading';
  height = 0;

  constructor(player, native, channel, height, audio, refresh, pending) {
    this.controller = pending?.controller || new AbortController();
    this.player = player;
    this.native = native;
    this.channel = channel;
    this.audio = audio;
    this.refresh = refresh;
    this.tryPlay(height, pending?.promise).catch(() => this.fail());
  }

  async tryPlay(height, prepared) {
    if (!Hls.isSupported()) return this.fail();
    const {signal} = this.controller;
    const startedPlaying = !this.native.paused;
    this.deadline = setTimeout(() => this.fail(), 14000);
    const info = await (prepared || recordings.resolve(this.channel, height, signal));
    if (signal.aborted) return;
    if (!info) return this.fail();
    this.height = info.height;

    const host = this.host = document.createElement('div');
    host.className = 'fttv-recording';
    const shadow = host.attachShadow({mode:'open'});
    const video = this.video = document.createElement('video');
    video.playsInline = true;
    video.muted = true;
    video.disablePictureInPicture = true;
    video.style.cssText = 'width:100%;height:100%;object-fit:contain;background:#000;display:block';
    shadow.append(video);
    const sync = () => {
      const muted = this.state !== 'vod' || !(this.audible ?? this.audio.audible);
      if (video.volume !== this.audio.volume) video.volume = this.audio.volume;
      if (video.muted !== muted) video.muted = muted;
      updateControls();
    };
    const updateControls = recordingControls(this, shadow, sync);
    // The recording starts silent until the native ad is covered. A late
    // decoder reset must not override the recording's own mute and slider.
    video.addEventListener('volumechange', sync, {signal});
    this.player.append(host);

    const hls = this.hls = new Hls({
      loader:recordings.loaderFor(info, () => this.fail(),()=>{
        if(signal.aborted||this.state!=='vod'||video.paused||video.seeking||document.hidden)return null;
        const b=video.buffered,t=video.currentTime;
        for(let i=0;i<b.length;i++)if(b.start(i)<=t&&b.end(i)>=t)return b.end(i)-t;
        return 0;
      }), enableWorker:false,
      lowLatencyMode:false, liveSyncDuration:12, liveMaxLatencyDuration:26,
      maxBufferLength:22, backBufferLength:5, debug:false
    });
    // The first playlist may already be most of a segment old. Schedule
    // its refresh against the publication clock, then use normal HLS cadence.
    hls.on(Hls.Events.MANIFEST_LOADED, (_, data) => {
      const details = data.levels[0]?.details;
      if (details && info.refreshIn) details.requestScheduled = performance.now() + info.refreshIn * 1000;
    });
    hls.on(Hls.Events.ERROR, (_, error) => { if (error.fatal) this.fail(); });
    let busy=false,waiting=false,retried=false,manual=false;
    const valid=()=>!signal.aborted&&this.state==='loading'&&!this.userPaused&&
      this.native.isConnected&&host.isConnected&&this.player.contains(this.native);
    const play=(mode='auto')=>{
      if(!valid()||busy||this.startButton||waiting||
          mode==='auto'&&!startedPlaying&&this.native.paused)return;
      const hidden=document.hidden;
      busy=true;
      video.play().catch(error=>{
        if(!valid())return;
        const reason = error?.name;
        if(!retried&&!manual&&(hidden||document.hidden)&&['AbortError','NotAllowedError'].includes(reason)){
          waiting=true;
          // Keep the same, muted decoder under the original startup timeout.
          return;
        }
        if(reason!=='NotAllowedError'||manual||!this.player.hasAttribute('data-fttv-covered'))return this.fail();
        const button=this.startButton=document.createElement('button');
        button.type='button';
        button.textContent='Start recording';
        button.title='Play the delayed stream during this ad break';
        button.className = 'fttv-start-recording';
        button.addEventListener('click',event=>{
          event.preventDefault();event.stopPropagation();
          if(!event.isTrusted||document.hidden||!valid()||manual||busy||!this.player.hasAttribute('data-fttv-covered'))return;
          manual=true;
          button.remove();this.startButton=null;
          play('manual');
        },{signal});
        this.player.append(button);
      }).finally(()=>{busy=false;if(waiting&&!document.hidden)resume()});
    };
    function resume(){
      if(!waiting||busy||document.hidden||!valid())return;
      waiting=false;retried=true;
      play('visible');
    }
    document.addEventListener('visibilitychange',resume,{signal});
    // During a backup outage IVS pauses the hidden native video itself.
    // The visible recording owns its own play state until a verified handoff.
    video.addEventListener('pause', () => {
      if (this.state === 'vod') {
        this.userPaused = true;
        clearTimeout(this.deadline);
      }
    }, {signal});
    this.native.addEventListener('play', () => {
      if (this.state === 'loading') play();
    }, {signal});
    this.native.addEventListener('volumechange', () => {
      // Once the hidden player has zeroed its volume, ignore its resets
      // too. The recording slider always has the final say.
      if (!this.native.volume) this.audio.locked = true;
      if (this.state !== 'vod' || this.audio.locked || !this.audio.volume) return;
      this.audio.volume = this.native.volume;
      sync();
    }, {signal});
    video.addEventListener('error', () => this.fail(), {signal});
    video.addEventListener('ended', () => this.fail(), {signal});
    // One foreground progress check per second is sufficient for a
    // 12-second stall deadline. Avoid reading the frame counter twice.
    let frames, checked;
    const watchdog = (now=performance.now(), count=video.getVideoPlaybackQuality().totalVideoFrames) => {
      frames = count;
      checked = now;
      clearTimeout(this.deadline);
      if (!document.hidden) this.deadline = setTimeout(() => this.fail(), 12000);
    };
    // Browsers can suspend video decoding in a background tab.
    document.addEventListener('visibilitychange', () => {
      if (this.state === 'vod' && !video.paused) watchdog();
    }, {signal});
    video.addEventListener('playing', () => {
      waiting=false;
      this.startButton?.remove();this.startButton=null;
      this.userPaused = false;
      clearTimeout(this.deadline);
      this.state = 'vod';
      if (!this.native.volume) this.audio.locked = true;
      // Hide and mute the native player before exposing recording audio.
      this.refresh();
      if (signal.aborted) return;
      host.setAttribute('data-playing','');
      sync();
      watchdog();
    }, {signal});
    video.addEventListener('timeupdate', () => {
      if (document.hidden || video.paused || this.state !== 'vod') return;
      const now = performance.now();
      if (now - checked < 1000) return;
      checked = now;
      const count = video.getVideoPlaybackQuality().totalVideoFrames;
      if (count > frames) watchdog(now,count);
    }, {signal});
    hls.on(Hls.Events.MANIFEST_PARSED, ()=>play());
    hls.attachMedia(video);
    hls.loadSource(info.url.href);
  }

  fail() {
    if (this.controller.signal.aborted) return;
    this.state = 'unavailable';
    this.stop();
    this.refresh();
  }

  stop() {
    if(this.controller.signal.aborted)return;
    this.startButton?.remove();this.startButton=null;
    this.controller.abort();
    clearTimeout(this.deadline);
    this.video?.pause();
    this.host?.remove();
    this.hls?.destroy();
    this.hls = this.video = this.host = null;
  }
}

// Keep ad links outside the hit area. All interactive elements live in
// the recording's shadow root and disappear with it at handoff.
function recordingControls(owner, root, sync) {
  const {video, player, controller} = owner;
  const {signal} = controller;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    :host {color:white; font:14px system-ui; user-select:none; container-type:inline-size}
    .bar, .tag, .options {position:absolute; display:flex; align-items:center; gap:6px; color:white}
    .tag, .options {background:#101116ef; border-radius:6px; padding:7px 11px}
    .tag {top:12px; left:12px; font-weight:600; font-size:13px; pointer-events:none}
    .tag:before {content:""; width:7px; height:7px; border-radius:50%; background:#65f0cb}
    .bar {bottom:0; left:0; right:0; padding:30px 10px 10px; background:linear-gradient(transparent,#000c)}
    button,select {border:0; color:inherit; font:inherit; border-radius:5px; cursor:pointer}
    button {background:transparent; padding:6px; flex:none; display:grid; place-items:center}
    button:hover,button[aria-expanded=true] {background:#ffffff32}
    :focus-visible {outline:2px solid #65f0cb; outline-offset:-2px}
    input {width:clamp(44px,17%,105px); accent-color:#65f0cb; cursor:pointer; margin-right:auto}
    .options {bottom:55px; right:12px; flex-direction:column; align-items:stretch; padding:12px;
      max-height:calc(100% - 88px); overflow:auto; gap:12px; box-shadow:0 4px 16px #0008}
    [hidden] {display:none}
    label {display:flex; justify-content:space-between; align-items:center; gap:16px}
    select {padding:4px; background:#343640}
    :host([data-idle]) .bar {opacity:0}
    :host([data-idle]) video {cursor:none}
    @container (max-width:260px) { .bar {padding:4px;gap:0} input {width:30px} }
  `);
  root.adoptedStyleSheets = [sheet];
  function add(parent, name, className, text) {
    const node = document.createElement(name);
    if (className) node.className = className;
    if (text) node.textContent = text;
    parent.append(node);
    return node;
  }
  const tag=add(root,'span','tag','Delayed recording');
  const quality=()=>{tag.textContent='Delayed recording'+(video.videoHeight?' · '+video.videoHeight+'p':'')};
  video.addEventListener('resize',quality,{signal});
  quality();
  const bar = add(root,'div','bar');
  const svg = 'http://www.w3.org/2000/svg';
  function button(action) {
    const el = add(bar,'button');
    el.type = 'button';
    el.addEventListener('click',action);
    const icon = document.createElementNS(svg,'svg');
    icon.setAttribute('width','22');
    icon.setAttribute('height','22');
    icon.setAttribute('viewBox','0 0 24 24');
    icon.setAttribute('fill','currentColor');
    icon.setAttribute('aria-hidden','true');
    const path = document.createElementNS(svg,'path');
    path.setAttribute('fill-rule','evenodd');
    icon.append(path);
    el.append(icon);
    return {el, show(label,d) {
      el.title = label;
      el.setAttribute('aria-label',label);
      path.setAttribute('d',d);
    }};
  }
  // The original keeps advancing silently during a user pause so Twitch
  // can finish the break. The handoff waits for the viewer to resume.
  function toggle() {
    owner.userPaused = !video.paused;
    if (owner.userPaused) video.pause();
    else {
      if (owner.native.paused) owner.native.play().catch(()=>{});
      video.play().catch(()=>{ if (!signal.aborted && !owner.userPaused) owner.fail(); });
    }
    wake();
  }
  window.addEventListener('keydown', event => {
    if (owner.state !== 'vod' || event.repeat || !event.isTrusted ||
        !['MediaPlayPause','MediaPlay','MediaPause'].includes(event.key)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === 'MediaPlayPause' || (event.key === 'MediaPlay') === video.paused) toggle();
  }, {capture:true,signal});
  function mute() {
    owner.audible = video.muted || !video.volume;
    if (owner.audible && !owner.audio.volume) setVolume(0.5);
    sync();
  }
  function fullscreen() {
    const task = document.fullscreenElement ? document.exitFullscreen() : player.requestFullscreen();
    task.catch(()=>{ full.el.title = 'Fullscreen unavailable in this player'; });
  }
  const play = button(toggle);
  const sound = button(mute);
  const volume = add(bar,'input');
  volume.type = 'range';
  volume.setAttribute('aria-label','Volume');
  volume.max = 100;
  function setVolume(level) {
    owner.audio.edited=true;
    owner.audio.locked = true;
    owner.audio.volume = owner.native.volume = level;
    owner.audible = level > 0;
  }
  volume.oninput = () => {
    setVolume(volume.valueAsNumber / 100);
    sync();
  };
  const gear = button(() => menu(options.hidden));
  gear.show('Recording settings','M10 2h4l.6 2.6 2.4 1.4 2.6-.8 2 3.5-2 1.9v2.8l2 1.9-2 3.5-2.6-.8-2.4 1.4L14 22h-4l-.6-2.6L7 18l-2.6.8-2-3.5 2-1.9v-2.8l-2-1.9 2-3.5L7 6l2.4-1.4ZM16 12a4 4 0 1 0-8 0 4 4 0 0 0 8 0');
  gear.el.setAttribute('aria-expanded','false');
  const full = button(fullscreen);
  full.el.hidden = !document.fullscreenEnabled;
  const options = add(root,'div','options');
  options.hidden = true;
  add(options,'strong',null,'Recording · ' + owner.height + 'p');
  function select(label, items, change) {
    const el = add(add(options,'label',null,label),'select');
    for (const [name,value] of items) el.add(new Option(name,value));
    el.onchange = () => change(el.value);
  }
  select('Speed',[['Normal',1],['0.75×',0.75],['1.25×',1.25],['1.5×',1.5]],v=>video.playbackRate=Number(v));
  select('Picture',[['Fit','contain'],['Fill','cover']],v=>video.style.objectFit=v);
  function menu(open) {
    options.hidden = !open;
    gear.el.setAttribute('aria-expanded',String(open));
    if (open) options.querySelector('select').focus();
    else gear.el.focus();
    wake();
  }
  function update() {
    if (video.paused) play.show('Play','M6 3v18l15-9Z');
    else play.show('Pause','M5 3h5v18H5zm9 0h5v18h-5z');
    const speaker = 'M2 9h4l6-5v16l-6-5H2Z';
    if (video.muted || !video.volume) sound.show('Unmute',speaker+'M15 9l1-1 3 3 3-3 1 1-3 3 3 3-1 1-3-3-3 3-1-1 3-3Z');
    else sound.show('Mute',speaker+'M15 8a5 5 0 0 1 0 8v-2a3 3 0 0 0 0-4ZM18 4a10 10 0 0 1 0 16l-1-2a8 8 0 0 0 0-12Z');
    volume.value = Math.round(video.volume * 100);
    if (document.fullscreenElement) full.show('Exit fullscreen','M8 3h2v7H3V8h5zm6 0h2v5h5v2h-7zM3 14h7v7H8v-5H3zm11 0h7v2h-5v5h-2z');
    else full.show('Fullscreen','M3 3h7v2H5v5H3zm11 0h7v7h-2V5h-5zM3 14h2v5h5v2H3zm16 0h2v7h-7v-2h5z');
  }
  let timer;
  function wake() {
    clearTimeout(timer);
    root.host.removeAttribute('data-idle');
    if (!video.paused && options.hidden) timer = setTimeout(() => {
      if (!bar.matches(':hover') && !root.querySelector(':focus-visible')) root.host.setAttribute('data-idle','');
    },2600);
  }
  signal.addEventListener('abort',()=>clearTimeout(timer),{once:true});
  document.addEventListener('fullscreenchange',update,{signal});
  for (const type of ['play','pause']) video.addEventListener(type,()=>{update(); wake();});
  for (const type of ['pointermove','focusin','focusout','pointerleave','click']) root.addEventListener(type,wake);
  for (const type of ['click','auxclick','dblclick','pointerdown','pointerup','mousedown','mouseup','touchstart','touchend','keyup','keydown']) {
    root.addEventListener(type,event=>event.stopPropagation());
  }
  video.tabIndex = 0;
  video.setAttribute('aria-label','Delayed recording');
  video.onclick = event => {
    if (!options.hidden) return menu(false);
    if (event.detail < 2) toggle();
  };
  root.addEventListener('keydown',event=>{
    if (event.target.matches('select,input') && event.key !== 'Escape') return;
    if (event.altKey || event.metaKey || event.ctrlKey || event.repeat) return;
    const key = event.key.toLowerCase();
    if (key === 'escape' && !options.hidden) menu(false);
    else if (key === 'k' || (key === ' ' && event.target === video)) toggle();
    else if (key === 'm') mute();
    else if (key === 'f') fullscreen();
    else return;
    event.preventDefault();
    wake();
  });
  update();
  return update;
}
