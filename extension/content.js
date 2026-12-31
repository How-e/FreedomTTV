(() => {
  'use strict';
  const preferences = { ...defaults };
  const settings = { ...defaults };
  const allowances = new Set();
  let pausedHere = false, episodeStart, lastReading;
  const adSelector = '[data-a-target="video-ad-label"], [data-a-target="video-ad-countdown"]';
  const playerSelector = '.video-player, [data-a-target="video-player"]';
  const displayAdSelector = '[data-test-selector="sda-wrapper"], [data-a-target="stream-display-ad"], [data-test-selector="stream-display-ad"], [data-a-target="ad-banner"], [data-test-selector="ad-banner"], [data-a-target="video-ad-overlay"]';
  const muted = new Set();
  const countedAds = new WeakSet();
  let status = { state: 'waiting' };
  let expiry, scheduled, recording, breakAudio, hydrated = false, suspended = false;
  let lastAudible, audioControl, restoreWatch;
  let nextLookup = 0, lastLookupChannel;
  let preparation, releaseTimer, cleanSince, nextPreparation = 0;
  let path = location.pathname + location.search;
  let countedAction='',breakKey='';
  let lastChannel, breakCounted = false, awaitingResume = false;
  let primaryFeed, feedOwner, view, refreshBreak, breakStarted, repairUntil = 0;
  const otherFeeds = new Map();
  const heightOf = n => Number.isInteger(n) && n > 0 && n <= 8640 ? n : 0;

  let handoff, favorite = '', maskReason = '';
  const profile = name => ['embed','frontpage','channel_home_live','autoplay','site','picture-by-picture'].includes(name) ? name : '';
  function setFavorite(value) {
    favorite=profile(value);
    window.dispatchEvent(new CustomEvent('fttv-favorite',{detail:favorite}));
  }

  // A swap can arrive while IVS is still decoding ads. Require a clean
  // segment response, a subsequent matching poll and presented frames past
  // the buffered range observed on confirmation. Fail closed on uncertainty.
  function confirmedSwap(video, label) {
    const h=handoff;
    maskReason=label ? 'label' : status.state==='covered' ? 'covered' : '';
    if (!h || !video || !label || status.state!=='swapped') return false;
    maskReason='delivery';
    if (!h.delivered || h.video!==video || !h.source) return false;
    maskReason='buffer';
    if (video.seeking) h.invalid=true;
    if (video.paused || video.error || video.readyState<3 ||
        video.videoHeight!==status.height || !video.buffered.length || document.hidden) return false;
    const q=video.getVideoPlaybackQuality(), frames=q.totalVideoFrames-q.droppedVideoFrames;
    const clock=video.currentTime;
    if (h.edge==null) {
      h.edge=video.buffered.end(video.buffered.length-1);
      h.clock=clock;
      h.frames=frames;
      h.at=performance.now();
      h.polls=0;
    }
    if (clock<h.clock || frames<h.frames) h.invalid=true;
    if (h.invalid || !h.polls || performance.now()-h.at<1500 ||
        clock<Math.max(h.edge+0.25,h.clock+1.5) || frames<h.frames+10) return false;
    maskReason='confirmedSwap';
    return true;
  }

  // Only the exact, static label already present during a break can be
  // retired. All comparisons stay local. No label text leaves the page.
  let labelWatch,nativeGuard,releasedProof,priorLabel;
  function inspectLabel(player,label,native){
    if(!label){
      labelWatch=null;nativeGuard=null;return;
    }
    const nodes=[...player.querySelectorAll(adSelector)];
    const text=nodes.map(el=>el.textContent?.slice(0,96)).join('|');
    const now=performance.now();
    const replaced=!labelWatch||nodes.length!==labelWatch.nodes.length||nodes.some((n,i)=>n!==labelWatch.nodes[i]);
    if(replaced||labelWatch.text!==text){
      labelWatch={nodes,text,at:now,
        video:labelWatch?.video,breakFeed:!replaced&&!nativeGuard?.released?labelWatch?.breakFeed:null};
      nativeGuard=null;
    }
    if(status.state==='covered'||status.state==='swapped'){
      labelWatch.breakFeed=primaryFeed?.id;
      labelWatch.video=native;
    }
  }
  function releaseProof(){
    const feed=primaryFeed?.id,proofId=status.proofId;
    if(!feed||!proofId||releasedProof?.feed===feed&&releasedProof.proofId===proofId)return;
    releasedProof={feed,proofId};
    window.dispatchEvent(new CustomEvent('fttv-release-proof',{detail:releasedProof}));
  }
  function nativeConfirmed(player,v,label){

    if(!label||status.state!=='live'||!status.proofId||!v){
      nativeGuard=null;
      if(!label)releaseProof();
      return false;
    }
    const now=performance.now();
    if (!primaryFeed || v !== labelWatch?.video || primaryFeed.id !== labelWatch.breakFeed ||
        !settings.block || !settings.cover) {
      nativeGuard = null;
      return false;
    }
    if(nativeGuard?.id!==status.proofId||nativeGuard.video!==v||nativeGuard.label!==labelWatch)nativeGuard=null;
    if (nativeGuard?.released) return true;
    if(status.sealed||now-primaryFeed.at>8500){nativeGuard=null;return false}
    if(document.hidden||!v.isConnected||v.paused||v.seeking||v.error||v.ended||v.readyState<3||
        !v.buffered.length||v.videoHeight!==status.input||v.hasAttribute('data-fttv-ad')){
      nativeGuard=null;return false;
    }
    const time=v.currentTime,q=v.getVideoPlaybackQuality(),frames=q.totalVideoFrames-q.droppedVideoFrames;
    let edge;
    for(let i=0;i<v.buffered.length;i++)if(v.buffered.start(i)<=time&&v.buffered.end(i)>=time)edge=v.buffered.end(i);
    if(!Number.isFinite(edge)||edge-time<0.5){nativeGuard=null;return false}
    if(!nativeGuard||time<nativeGuard.lastTime||frames<nativeGuard.lastFrames){
      nativeGuard={id:status.proofId,video:v,label:labelWatch,edge,clock:time,frames,at:now,polls:status.cleanPolls};
    }
    const g=nativeGuard;
    g.lastTime=time;g.lastFrames=frames;
    if(!(status.cleanPolls>=3&&status.cleanPolls>g.polls&&status.cleanAdvances>=2))return false;
    if(!(status.cleanResponses>=2&&status.recentNative))return false;
    if(now-labelWatch.at<5000||now-g.at<3000)return false;
    if(time<Math.max(g.edge+0.25,g.clock+2)||frames-g.frames<20)return false;
    if(feedOwner?.deref()!==player||competingVideo(player,v,true)||!playerRendered(player)||!playerInView(player))return false;
    g.released=true;
    releaseProof();
    return true;
  }

  function resetPlayback() {
    nativeGuard=labelWatch=releasedProof=null;
    handoff=null;
    maskReason='';
    lastAudible = audioControl = restoreWatch = null;
    cancelPreparation();
    clearTimeout(expiry);
    clearTimeout(refreshBreak);
    primaryFeed = feedOwner = null;
    awaitingResume = false;
    otherFeeds.clear();
    view?.stop();
    view = null;
    breakStarted = null;
    repairUntil = 0;
    status = { state: 'waiting' };
    episodeStart = lastReading = null;
  }

  function rememberOther(feed) {
    otherFeeds.set(feed.id, feed);
    if (otherFeeds.size > 6) otherFeeds.delete(otherFeeds.keys().next().value);
  }

  // A retained player can have a video even after its entire root was
  // retired. Keep chat previews distinct even when we hide their slot.
  function competingVideo(player, main, verifying=false) {
    for (const v of document.querySelectorAll('video')) {
      if (v === main || v.closest(displayAdSelector)) continue;
      if(v===document.pictureInPictureElement)return true;
      // A lower-resolution chat preview cannot be the decoder being verified.
      if(v.closest(previewArea)){
        if(verifying&&v.videoHeight>0&&v.videoHeight<main.videoHeight)continue;
        return true;
      }
      const root = v.closest(playerSelector);
      if (!root) continue;
      if (root === player) return true;
      if (playerRendered(root) && (playerInView(root) || !player || !playerInView(player))) return true;
    }
    return false;
  }

  // Match the requested rendition, not the replacement height. During a
  // break the 1440p player can decode 1080p ads while chat plays 360p live.
  function selectFeed(detail) {
    if (typeof detail.feed !== 'string' || !detail.feed || detail.feed.length > 64) return true;
    const now = performance.now();
    const current = { id: detail.feed, at: now, input: heightOf(detail.inputHeight),
      height: heightOf(detail.height), state: detail.state };
    const changed = current.id !== primaryFeed?.id;
    const player = changed && mainPlayer();
    if (primaryFeed && current.id !== primaryFeed.id && detail.replaces !== primaryFeed.id) {
      const main = mainVideo(player);
      const decoded = main?.videoHeight;
      const matches = decoded && current.input === decoded && primaryFeed.input !== decoded;
      const expired = now - primaryFeed.at > 10000;
      const betterMatch = matches && status.state === 'live' && !adVisible(player);
      const secondaryVideo = competingVideo(player, main);
      // A preloaded successor may already have polled as secondary while
      // both roots were on screen. Reconsider it only on an owner change.
      const moved = player && feedOwner && feedOwner.deref() !== player;
      const renewal = !secondaryVideo && (moved || !otherFeeds.has(current.id)) &&
        (current.input === primaryFeed.input || current.input === decoded || now-primaryFeed.at > 4500);
      const takeover = renewal || (expired && (!secondaryVideo || !decoded || current.input === decoded));
      if (!betterMatch && !takeover) {
        if (detail.replaces) otherFeeds.delete(detail.replaces);
        rememberOther(current);
        return false;
      }
    }
    if (changed) {
      if(primaryFeed && detail.replaces===primaryFeed.id && labelWatch?.breakFeed===primaryFeed.id &&
          feedOwner?.deref()===player && labelWatch.video===mainVideo(player)){
        labelWatch.breakFeed=current.id;
        nativeGuard=null;
      }
      if (primaryFeed) rememberOther(primaryFeed);
      feedOwner = player ? new WeakRef(player) : null;
    }
    otherFeeds.delete(current.id);
    primaryFeed = current;
    return true;
  }

  function previewHeights() {
    const heights = new Set();
    for (const feed of otherFeeds.values()) {
      // The preview can start before the main ad label. Retain only a
      // recently verified feed, and immediately respect a dirty update.
      if (feed.at < breakStarted-2500 || performance.now() - feed.at > 8000) continue;
      if (feed.state === 'swapped') heights.add(feed.height);
      if (feed.state === 'live') heights.add(feed.input);
    }
    return heights;
  }

  function channel() {
    return liveRoute(location);
  }

  function signal() {
    if (hydrated) window.dispatchEvent(new CustomEvent('fttv-enable', { detail: settings.block }));
  }

  function configure(name) {
    const bypass = pausedHere || allowances.has(name);
    Object.assign(settings, preferences, {
      block: preferences.block && !bypass,
      displayAds: preferences.displayAds && !bypass
    });
    for (const key of Object.keys(defaults)) {
      document.documentElement.toggleAttribute('data-fttv-' + key.toLowerCase(), settings[key]);
    }
    if (!settings.block || !settings.vod) nextLookup = 0;
    if (!settings.block) resetPlayback();
    signal();
  }

  function offline() {
    return !!document.querySelector('[data-a-target="offline-channel-main-content"], [data-test-selector="channel-offline"], [data-a-target="player-overlay-content-gate"], [data-a-target="player-error"]');
  }

  // A retained, hidden root can keep decoding while the tab is visible.
  // Leave ordinary playback alone, but withhold visible recovery credit.
  function diagnosticPlayer() {
    const player = mainPlayer();
    return player && playerRendered(player) && playerInView(player) ? player : null;
  }

  function testUnavailable() {
    if (!channel()) return 'Open a live channel to start a test.';
    if (!settings.block || suspended || !hydrated) return 'Enable protection on this channel to start a test.';
    const native = mainVideo(diagnosticPlayer());
    if (!native || native.ended || native.error || offline()) return 'Waiting for a visible live player.';
    return '';
  }

  function adVisible(player) {
    return [...player.querySelectorAll(adSelector)].some(node => {
      if (!node.getClientRects().length || getComputedStyle(node).visibility !== 'visible') return false;
      for (let el=node; el; el=el.parentElement) {
        if (getComputedStyle(el).opacity === '0') return false;
        if (el===player) break;
      }
      return true;
    });
  }

  // Only watch style churn on a mounted ad control's own ancestor chain.
  const visibilityObserver = new MutationObserver(schedule);
  function watchControls(player) {
    for (const label of player.querySelectorAll(adSelector)) {
      // A changed countdown must immediately revoke an ignored static label.
      if(nativeGuard?.released)visibilityObserver.observe(label,{subtree:true,characterData:true,childList:true,
        attributes:true,attributeFilter:['style','class','hidden','data-a-target']});
      for (let el=nativeGuard?.released?label.parentElement:label; el; el=el.parentElement) {
        visibilityObserver.observe(el,{attributes:true,attributeFilter:['style','class','hidden','data-a-target']});
        if (el===player) break;
      }
    }
  }

  // A playlist can be clean while IVS is still decoding an ad. Preserve the
  // working player until the countdown clears AND native video has advanced.
  function keepRecording(native, player, label) {
    clearTimeout(releaseTimer);
    if (!recording || recording.native !== native || recording.player !== player ||
        recording.channel !== channel() || !settings.block || !settings.vod ||
        !(status.expired || ['live','swapped','search','covered'].includes(status.state))) {
      cleanSince = null;
      return false;
    }
    if (status.state === 'covered' || status.state === 'search') {
      cleanSince = null;
      return true;
    }
    const countdown = !nativeGuard?.released && maskReason!=='confirmedSwap' && label;
    if (recording.state !== 'vod' && !(countdown && recording.state === 'loading')) return false;
    const now = performance.now();
    if (countdown || recording.userPaused || native.readyState < 3 || native.seeking || native.paused || native.ended) {
      cleanSince = null;
    } else {
      cleanSince ??= {at: now, time: native.currentTime};
      if (now - cleanSince.at >= 2200 && native.currentTime - cleanSince.time >= 1) {
        cleanSince = null;
        return false;
      }
    }
    // The cover already checks the countdown twice per second. Poll
    // faster only during the short, advancing handoff to the live decoder.
    if (cleanSince) releaseTimer = setTimeout(render, 200);
    return true;
  }

  function prepareLookup(native,height,reason,delay,prime=false){
    if(preparation||!native||!height||recording||!settings.vod||!settings.block||suspended||
        Date.now()<nextPreparation||Date.now()<nextLookup&&channel()===lastLookupChannel)return;
    const pending=preparation={channel:channel(),native,height,reason,controller:new AbortController()};
    pending.timer=setTimeout(()=>{
      if(preparation!==pending)return;
      if(pending.channel!==channel()||!settings.block||!settings.vod||!native.isConnected)return cancelPreparation();
      if(reason==='startup' && status.state==='swapped' && (handoff?.delivered||native.readyState>=3))
        return cancelPreparation();
      nextPreparation=Date.now()+15000;
      pending.promise=recordings.resolve(pending.channel,height,pending.controller.signal).catch(()=>null).then(info=>{
        if(!pending.controller.signal.aborted){
          pending.ready=!!info;
          if(info&&prime&&preparation===pending&&!document.hidden&&native.isConnected&&channel()===pending.channel)
            recordings.prime(info,pending.controller.signal);
        }
        return info;
      });
    },delay);
    pending.expire=setTimeout(()=>{if(preparation===pending)cancelPreparation()},6000);
  }

  function cancelPreparation() {
    if (!preparation) return;
    clearTimeout(preparation.timer);
    clearTimeout(preparation.expire);
    preparation.controller.abort();
    preparation = null;
  }

  // IVS can silence or replace the live element just before the first
  // playlist warning. Only remember sound from advancing, uncovered video.
  function rememberSound(video) {
    if (video.paused || video.muted || !video.volume || !video.currentTime ||
        video.readyState < 2 || video.hasAttribute('data-fttv-ad')) return;
    lastAudible = {volume:video.volume, at:performance.now()};
  }

  // A deliberate mute or slider change wins even right before a break.
  function audioGesture(event) {
    if (!settings.block || !event.isTrusted || event.target.closest?.('[data-fttv-covered], .fttv-recording')) return;
    const control = event.target.closest?.('[data-a-target="player-mute-unmute-button"], [data-a-target="player-volume-slider"], video[controls]');
    const shortcut = event.type === 'keydown' && !event.target.closest?.('input, textarea, [contenteditable]') &&
      ['m','M','ArrowUp','ArrowDown'].includes(event.key);
    if (!control && !shortcut) return;
    const player = mainPlayer();
    if (!player || (control && !player.contains(control)) || player.hasAttribute('data-fttv-covered')) return;
    lastAudible = null;
    restoreWatch=null;
    audioControl = {native:mainVideo(player), at:performance.now()};
  }
  for (const type of ['pointerdown','click','input','keydown']) document.addEventListener(type,audioGesture,true);

  // Correct at most one immediate return to pre-break volume after
  // a slider edit. Never override a new gesture or unmute on a timer.
  function restoreSound(native,a) {
    const desired=a.volume, old=a.originalVolume;
    const token=restoreWatch={};
    native.volume=desired;
    native.muted=!a.audible;
    if(!a.used || !a.edited){restoreWatch=null;return}
    setTimeout(()=>{
      if(restoreWatch!==token)return;
      restoreWatch=null;
      if(suspended||breakAudio||!native.isConnected||!settings.block||channel()!==a.channel||
          native!==mainVideo(mainPlayer())||muted.has(native)||native.closest('[data-fttv-covered]'))return;
      const observed=native.volume;
      const repair=!!(a.edited && a.audible && !native.muted && observed>0 &&
        Math.abs(observed-old)<.001 && Math.abs(observed-desired)>.001);
      if(repair){
        native.volume=desired;
      }
    },130);
  }

  function captureSound(native, activeChannel, breaking) {
    if(breaking)restoreWatch=null;
    if (breakAudio && breakAudio.channel !== activeChannel) breakAudio = null;
    if (!native) {
      if (!breaking) breakAudio = null;
      return;
    }
    const now = performance.now();
    if (audioControl && now - audioControl.at >= 750) audioControl = null;
    const viewerChanged = audioControl?.native === native;
    if (breaking && !breakAudio) {
      // Bridge one playlist poll, never infer a preference from an old break.
      const recent = !viewerChanged && lastAudible && now - lastAudible.at < 2500 &&
        (native.muted || !native.volume);
      const volume = recent ? lastAudible.volume : native.volume;
      breakAudio = {
        channel:activeChannel, native, volume, originalVolume:volume,
        audible:!!recent || muted.has(native) || !native.muted,
        playing:!!recent || !native.paused, locked:!!recent
      };
      lastAudible = null;
    }
    if (!breakAudio) return;
    if (breakAudio.native !== native) {
      // A new decoder's startup defaults aren't the viewer's preferences.
      breakAudio.native = native;
      breakAudio.locked = true;
    }
    if (viewerChanged && !breakAudio.used && !muted.has(native)) {
      breakAudio.volume = native.volume;
      breakAudio.audible = !native.muted;
    }
  }

  function render() {
    scheduled = false;
    const root = document.documentElement;
    if (!root || !hydrated || suspended) return;
    path = location.pathname + location.search;
    const activeChannel = channel();
    if (activeChannel !== lastChannel) {
      const retained=breakCounted && priorLabel?.isConnected&&priorLabel.closest(playerSelector)===mainPlayer()&&adVisible(mainPlayer());
      resetPlayback();
      lastChannel = activeChannel;
      breakCounted=!!retained;
      configure(activeChannel);
    }
    const eligible = settings.block && settings.vod;
    const primary = mainPlayer();
    const native = mainVideo(primary);
    const label = !!primary && adVisible(primary);
    inspectLabel(primary,label,native);
    priorLabel=labelWatch?.nodes[0]||null;
    if (!label && handoff) handoff.edge=null;
    const recovered=nativeConfirmed(primary,native,label);
    const primaryShown=label&&!recovered&&!confirmedSwap(native,label);
    if(recovered)maskReason='nativeConfirmed';
    if (!label) maskReason=status.state==='covered' ? 'covered' : '';
    const breaking = settings.block && (status.state === 'search' || status.state === 'covered' ||
      (settings.cover && primaryShown));
    captureSound(native, activeChannel, breaking);
    if(preparation){
      const retain=status.state==='swapped' &&
        (preparation.reason==='transition' || preparation.reason==='startup'&&!handoff?.delivered&&status.input<=480);
      if(!eligible)cancelPreparation();
      else if(!native||preparation.channel!==activeChannel||preparation.native!==native)cancelPreparation();
      else if(status.state==='covered' && preparation.ready!==false && Math.min(1080,status.height)!==Math.min(1080,preparation.height))
        cancelPreparation();
      else if(!retain&&!status.warmRecording&&!['search','covered'].includes(status.state))
        cancelPreparation();
    }
    if (!keepRecording(native, primary, label) || (recording?.host && !recording.host.isConnected)) {
      if (recording?.state === 'vod') nextLookup = 0;
      recording?.stop();
      recording = null;
    }
    const canStart = eligible && native && !recording &&
      (Date.now() >= nextLookup || channel() !== lastLookupChannel);
    // Overlap lookup with slow direct probes. No recording segments are
    // downloaded unless the live replacement actually fails.
    if(canStart && (status.state==='search'||status.warmRecording) && status.height && (!status.primeManifest || !document.hidden)){
      if(status.anticipateHevc)prepareLookup(native,1080,'startup',500);
      else prepareLookup(native,status.height,status.warmRecording?'hevc':'search',status.warmRecording?0:700,status.primeManifest);
    }
    if (canStart && status.state === 'covered' && (native.readyState || native.srcObject || native.currentSrc)) {
      const pending = preparation;
      preparation = null;
      clearTimeout(pending?.timer);
      clearTimeout(pending?.expire);
      lastLookupChannel = channel();
      nextLookup = Date.now() + 15000;
      recording = new RecordingPlayer(primary, native, channel(), status.height, breakAudio, render, pending);
    }
    const wanted = new Set();
    let displays = 0;
    let primaryPlaying = false;
    visibilityObserver.disconnect();
    for (const player of document.querySelectorAll(playerSelector)) {
      if (settings.block && settings.cover) watchControls(player);
      const shown = player === primary ? primaryShown : adVisible(player);
      const playing = recording?.player === player && recording.state === 'vod';
      if (player === primary) primaryPlaying = playing;
      const cover = playing || (settings.block && settings.cover &&
        (shown || (status.state === 'covered' && player === primary)));
      player.toggleAttribute('data-fttv-covered', !!cover);
      if (cover) for (const video of player.querySelectorAll('video')) wanted.add(video);
    }
    clearTimeout(refreshBreak);
    const needView = native && settings.block && (settings.cover || primaryPlaying);
    if (view && (!needView || view.native !== native || view.player !== primary)) {
      view.stop();
      view = null;
      breakStarted = null;
    }
    if (!view && needView) view = new BreakView(primary, native);
    if (view) {
      const covered = primary.hasAttribute('data-fttv-covered');
      if (covered) breakStarted ??= performance.now();
      else breakStarted = null;
      const preview = view.update(covered, covered ? previewHeights() : undefined, displayAdSelector, breakAudio, primaryPlaying);
      if (preview) wanted.add(preview);
      if (covered) {
        view.resetFit();
        repairUntil = performance.now() + 15000;
        // Countdown visibility and video placement can change without
        // inserting/removing a node. Check only during the break.
        refreshBreak = setTimeout(render, 500);
      } else {
        if (status.state === 'live' && !status.expired) view.remember();
        if (settings.displayAds && primary.querySelector(displayAdSelector)) repairUntil = performance.now() + 15000;
        if (performance.now() < repairUntil) view.watchFit(repairUntil);
      }
    }
    const isBreakBlocked = settings.block && (
      primaryPlaying ||
      status.state === 'swapped' ||
      (settings.cover && (primaryShown || status.state === 'covered'))
    );
    if (settings.block && (isBreakBlocked || breaking || primaryShown)) episodeStart ??= performance.now();
    else episodeStart = null;
    let action = '',correction='';
    if (isBreakBlocked) {
      if (!breakCounted) {
        breakCounted = true;breakKey=crypto.randomUUID();
        countedAction=action=status.state==='swapped'&&!primaryPlaying&&!primaryShown?'swap':'mask';
      }else if(countedAction==='swap' && (primaryPlaying||settings.cover&&(primaryShown||status.state==='covered'))){
        countedAction=correction='mask';
      }else if(countedAction==='mask' && status.state==='swapped' && handoff?.delivered &&
          !primaryPlaying && !primaryShown && native && !native.paused && native.readyState>=3 &&
          native.videoHeight===status.height && !primary?.hasAttribute('data-fttv-covered')){
        countedAction=correction='swap';
      }
    } else if (!awaitingResume && !status.expired && !['search', 'swapped', 'covered'].includes(status.state)) {
      breakCounted = false;
    }
    for (const video of document.querySelectorAll('video')) {
      const wrapper = video.closest(displayAdSelector);
      // CDN names alone also match editorial media. Require the same
      // placement evidence as the stylesheet, including for nested slots.
      const sideAd = settings.displayAds && !!wrapper;
      video.toggleAttribute('data-fttv-ad', !!sideAd);
      if (sideAd) {
        wanted.add(video);
      }
    }
    if (settings.displayAds) {
      for (const el of document.querySelectorAll(displayAdSelector)) {
        if (el.parentElement?.closest(displayAdSelector)) continue;
        const media = [...el.querySelectorAll('video, img, iframe, canvas, picture')];
        if (!media.length) { countedAds.delete(el); continue; }
        if (!countedAds.has(el) && media.some(item=>!countedAds.has(item))) displays++;
        countedAds.add(el);
        for (const item of media) countedAds.add(item);
      }
    }
    if (correction || action || displays) {
      try {
        const message = correction ? {type:'reclassify',action:correction,episode:breakKey} :
          {type:'intervention',action,displays,episode:action ? breakKey : undefined};
        chrome.runtime.sendMessage(message).catch(()=>{});
      } catch { /* Unloaded extension. Continue protecting the page. */ }
      if (correction && displays) {
        try { chrome.runtime.sendMessage({type:'intervention',displays}).catch(()=>{}); } catch {}
      }
    }
    if (breakAudio && native) {
      if (primary.hasAttribute('data-fttv-covered')) breakAudio.used = true;
      if (!wanted.has(native) && (breakAudio.used || status.state === 'swapped')) {
        // Restore after recording, preview, still frame or direct backup.
        // IVS may have muted itself before we took ownership of the mute.
        muted.delete(native);
        restoreSound(native,breakAudio);
        breakAudio = null;
      } else if (!breaking && !recording && !breakAudio.used) breakAudio = null;
    }
    for (const video of muted) {
      if (!wanted.has(video)) {
        muted.delete(video);
        video.muted = false;
      }
    }
    for (const video of wanted) {
      if (!video.muted) {
        muted.add(video);
        video.muted = true;
      }
    }
  }

  function schedule() {
    if (!suspended && !scheduled) {
      scheduled = true;
      queueMicrotask(render);
    }
  }

  function apply() {
    if (suspended || !hydrated || !document.documentElement) return;
    if (channel() === lastChannel) configure(lastChannel);
    render();
  }

  window.addEventListener('fttv-ready', signal);
  // A cover's pseudo-element targets its parent. Stop Twitch handling that
  // click as a visit to the hidden ad, even while the recording is loading.
  for (const type of ['click','auxclick','dblclick','pointerdown','pointerup','mousedown','mouseup','touchstart','touchend']) {
    window.addEventListener(type, event => {
      if (!event.target.closest?.('[data-fttv-covered]')) return;
      if (recording?.host && event.composedPath().includes(recording.host)) return;
      if(recording?.startButton && event.composedPath().includes(recording.startButton))return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.isTrusted && type === 'click' && event.target === view?.button) {
        view.toggleSound();
      }
    }, {capture:true,passive:false});
  }
  document.addEventListener('seeking',event=>{
    if(nativeGuard && !nativeGuard.released && event.target===nativeGuard.video)nativeGuard=null;
    if (handoff && event.target===handoff.video) { handoff.invalid=true; schedule(); }
  },true);
  window.addEventListener('fttv-status', ({ detail }) => {
    if (detail?.state === 'prepareMidroll') {
      if (!suspended && hydrated && settings.cover && !document.hidden && status.state === 'search' &&
          detail.channel === channel() && primaryFeed?.id && detail.feed === primaryFeed.id &&
          heightOf(detail.height) === status.input) {
        prepareLookup(mainVideo(mainPlayer()),status.input,'midroll',0,true);
      }
      return;
    }
    if(!suspended&&hydrated&&detail?.state==='prepareCodec'&&detail.channel===channel()&&
        primaryFeed?.id && detail.feed===primaryFeed.id && status.state==='swapped' && heightOf(detail.height)>=720){
      prepareLookup(mainVideo(mainPlayer()),heightOf(detail.height),'transition',0,detail.primeManifest===true);
      return;
    }
    if (suspended || !hydrated || !detail || !['ready', 'live', 'search', 'swapped', 'covered'].includes(detail.state)) return;
    if (lastChannel !== channel()) render();
    if (!settings.block) return;
    if (detail.state === 'ready') {
      if (status.state === 'waiting') status = { state: 'ready' };
      return;
    }
    if (!detail.channel || detail.channel !== channel()) return;
    if (!selectFeed(detail)) {
      if (view?.player.hasAttribute('data-fttv-covered')) schedule();
      return;
    }
    if (detail.state==='swapped') {
      const video=mainVideo(mainPlayer()), source=profile(detail.source);
      if (!handoff || handoff.video!==video || handoff.feed!==detail.feed ||
          handoff.source!==source || status.height!==detail.height || !detail.delivered) {
        handoff={video,feed:detail.feed,source,polls:0};
      }
      handoff.delivered=detail.delivered===true;
      handoff.polls++;
      if (source && source!==favorite && handoff.delivered && detail.height===detail.inputHeight &&
          video && !video.paused && !video.error && video.readyState>=3 && video.videoHeight===detail.height) {
        setFavorite(source);
        chrome.storage.local.set({backupProfile:source}).catch(()=>{});
      }
    } else handoff=null;
    if (detail.state !== 'search') awaitingResume = false;
    if(detail.state==='swapped' && preparation?.reason==='transition')cancelPreparation();
    status = { state: detail.state,
      proofId:detail.state==='live'&&Number.isSafeInteger(detail.proofId)?detail.proofId:0,
      cleanPolls:detail.cleanPolls,cleanAdvances:detail.cleanAdvances,cleanResponses:detail.cleanResponses,
      recentNative:detail.recentNative===true,sealed:detail.sealed===true,anticipateHevc:detail.state==='search' && detail.anticipateHevc===true && detail.height<=480,
      primeManifest:detail.primeManifest===true&&detail.state==='live'&&detail.warmRecording===true,
      warmRecording:['search','live'].includes(detail.state) && detail.warmRecording===true && detail.height===detail.inputHeight && heightOf(detail.height)>0, height: heightOf(detail.height), input:heightOf(detail.inputHeight) };
    clearTimeout(expiry);
    // Do not leave the screen covered if the worker stops without a final poll.
    if (status.state !== 'live') expiry = setTimeout(() => {
      const native = mainVideo(mainPlayer());
      const playing = native && !native.paused && !native.ended && !native.error && native.readyState >= 3;
      status = { state: playing ? 'playing' : 'waiting', expired: true };
      render();
    }, 12000);
    render('worker_'+detail.state);
  });

  // The selected playlist and the video being presented can differ for
  // several seconds. Never expose the covered decoder as the visible one.
  function presentation(player = mainPlayer(), label = adVisibleIfPresent(player)) {
    const native = mainVideo(player);
    const covered = !!player?.hasAttribute('data-fttv-covered');
    const state = view?.mode || recording?.state || (covered ? 'covered' : status.state);
    const video = state==='preview' ? view.preview : state==='vod' ? recording.video : covered ? null : native;
    const input = status.input || primaryFeed?.input || 0;
    const height = state==='vod' ? recording.height : state==='swapped' ? status.height :
      state==='live' ? input : state==='preview' ? heightOf(video?.videoHeight) : 0;
    const decoded = heightOf(video?.videoHeight);
    const mode = state==='preview' || state==='still' || state==='vod' ? state :
      covered ? 'masked' : state==='swapped' ? 'backup' :
      state==='live' && (!label||nativeGuard?.released) ? 'native' : 'unknown';
    return {video,state,input,height,decoded,mode};
  }

  function adVisibleIfPresent(player) {
    return !!player && adVisible(player);
  }

  // Sample only on popup requests. A stale reading across a closed popup,
  // a replaced element or a hidden interval cannot establish a stall.
  function liveTarget(video) {
    const ranges=video.seekable;
    if(!ranges.length||video.seeking||video.ended||video.error)return null;
    const i=ranges.length-1,end=ranges.end(i),start=ranges.start(i),ahead=end-video.currentTime;
    // Reject giant live MSE placeholders and implausible forward seeks.
    if(!Number.isFinite(ahead)||ahead<=2||ahead>3600||end-start<1)return null;
    return end-1;
  }
  function playbackStatus() {
    const player = mainPlayer();
    const {video,...info} = presentation(player);
    const now = performance.now();
    const name = channel();
    const quality = video?.getVideoPlaybackQuality();
    const frames = quality && quality.totalVideoFrames - quality.droppedVideoFrames;
    const prior = lastReading;
    const visible = !!video && !document.hidden && playerRendered(player) && playerInView(player);
    const same = visible && prior?.ref.deref()===video && prior.mode===info.mode && now-prior.at<3500;
    const stopped = same && !video.paused && !prior.paused && !video.seeking &&
      (frames===prior.frames || video.currentTime===prior.time);
    const since = stopped ? prior.since : now;
    lastReading = visible ? {ref:new WeakRef(video),mode:info.mode,at:now,since,frames,
      time:video.currentTime,paused:video.paused} : null;
    const stalled = now-since>=4000;
    const media = !video ? '' : video.error ? 'Error' : video.ended ? 'Ended' : video.paused ? 'Paused' :
      video.readyState<3 ? 'Buffering' : stalled ? 'Stalled' : '';
    let recovery = '';
    if (visible && name && settings.block && info.mode==='native' && !offline() && !recording &&
        !video.error && !video.ended && !video.seeking && video.readyState>=2 && !video.hasAttribute('data-fttv-ad')) {
      if (video.paused) recovery = 'resume';
      else if (stalled && liveTarget(video)!=null)
        recovery = 'live';
    }
    return {...info,media,recovery,channel:name,allowed:allowances.has(name),pausedHere,
      sound:view?.sound,breakSeconds:episodeStart==null ? null : Math.floor((now-episodeStart)/1000)};
  }

  // Classify status events after selection so a newly accepted feed's first
  // decision isn't discarded as secondary by the diagnostic recorder.
  if (window.top===window) midrollTest(channel, adVisible, diagnosticPlayer,
    d => !!(primaryFeed && d.feed && d.feed !== primaryFeed.id && d.replaces !== primaryFeed.id),
    () => view?.sound, testUnavailable, presentation, () => settings.block, () => ({
      vod:!!settings.vod,coverEnabled:!!settings.cover,preferred:favorite,maskReason,
      previewLoss:view?.previewLoss,previewFrameCount:view?.preview?.getVideoPlaybackQuality().totalVideoFrames,
      previewReason:view?.previewReason || '',previewHeight:view?.preview?.videoHeight || 0,
      previewAgeMs:view?.lastFrame ? Math.round(performance.now()-view.lastFrame) : null,
      previewReady:view?.preview?.readyState,previewPaused:view?.preview?.paused,
      cleanDelivered:!!handoff?.delivered,bufferEdge:handoff?.edge,swapPolls:handoff?.polls,
      swapInvalidated:!!handoff?.invalid,workerState:status.state
    }));

  // Ignore most chat churn. Only watch for media, ad controls and navigation.
  const relevant = playerSelector + ', video, .fttv-recording, .fttv-picture, ' + adSelector + ', ' + displayAdSelector;
  new MutationObserver(records => {
    if (!document.documentElement) return;
    if (!hydrated) return;
    if (path !== location.pathname + location.search) return schedule();
    for (const record of records) {
      if (record.target.closest?.('.chat-scrollable-area__message-container')) continue;
      if (record.type === 'attributes') {
        if (record.target.matches('video, ' + adSelector + ', ' + displayAdSelector) ||
            (record.attributeName.startsWith('data-') && record.target.querySelector('video[data-fttv-ad]'))) return schedule();
        continue;
      }
      if (record.target.nodeType === 1 && record.target.closest?.(displayAdSelector)) return schedule();
      for (const node of [...record.addedNodes, ...record.removedNodes]) {
        if (node.nodeType === 1 && (node.matches(relevant) || node.querySelector(relevant))) return schedule();
      }
    }
  }).observe(document, { childList: true, subtree: true, attributes: true,
    attributeFilter: ['src','hidden','data-a-target','data-test-selector'] });
  for (const type of ['transitionend','animationend']) {
    document.addEventListener(type, event => {
      if (event.target.closest?.(playerSelector) &&
          (event.target.matches(adSelector) || event.target.querySelector(adSelector))) schedule();
    }, true);
  }
  for (const event of ['volumechange', 'loadedmetadata', 'play']) {
    document.addEventListener(event, schedule, true);
  }
  for (const event of ['pause', 'ended', 'emptied', 'seeking']) {
    document.addEventListener(event, e => {
      if (view?.preview && (e.target === view.preview || e.target === view.native)) schedule();
    }, true);
  }
  document.addEventListener('timeupdate', event => {
    if (settings.block && !breakAudio && ['live','swapped'].includes(status.state) &&
        lastChannel === channel() && event.target === mainVideo(mainPlayer())) rememberSound(event.target);
    if (view && event.target === view.native && status.state === 'live' &&
        !view.player.hasAttribute('data-fttv-covered') && lastChannel === channel()) view.remember();
  }, true);
  window.addEventListener('popstate', schedule);
  window.navigation?.addEventListener('currententrychange', schedule);
  document.addEventListener('DOMContentLoaded', apply, { once: true });
  chrome.storage.local.get(null).then(values => {
    for (const key of Object.keys(defaults)) preferences[key] = values[key] ?? defaults[key];
    for (const name of savedChannels(values)) allowances.add(name);
    setFavorite(values.backupProfile);
    hydrated = true;
    apply();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.backupProfile) setFavorite(changes.backupProfile.newValue);
    let changed = false;
    for (const key of Object.keys(defaults)) {
      if (changes[key]) {
        preferences[key] = changes[key].newValue ?? defaults[key];
        changed = true;
      }
    }
    for (const [key,change] of Object.entries(changes)) {
      if (!key.startsWith(allowancePrefix)) continue;
      const name = key.slice(allowancePrefix.length);
      if (change.newValue === true) allowances.add(name);
      else allowances.delete(name);
      if (name === channel()) changed = true;
    }
    if (changed) apply();
  });
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message === 'status') {
      if(lastChannel!==channel()||path!==location.pathname+location.search)render();
      const info=playbackStatus();
      reply(info);
    } else if (message?.type==='pauseHere' && typeof message.value==='boolean') {
      pausedHere = message.value;
      apply();
      reply(true);
    } else if (message?.type==='recover') {
      render();
      const info = playbackStatus();
      if (!info.recovery || info.channel!==message.channel || info.recovery!==message.action) {
        reply(false);
        return;
      }
      const video = mainVideo(mainPlayer());
      if (info.recovery==='live') {
        const target=video && liveTarget(video);
        if(target==null){reply(false);return}
        try {video.currentTime=target} catch {reply(false);return}
        reply(true);
      } else {
        // A manual request can be denied by autoplay policy. Do not change
        // volume, unmute, refresh the page or retry behind the viewer's back.
        video.play().then(()=>reply(true),()=>reply(false));
        return true;
      }
    }
  });
  window.addEventListener('pagehide', () => {
    if (suspended) return;
    suspended = true;
    clearTimeout(releaseTimer);
    cancelPreparation();
    recording?.stop();
    recording = null;
    const wasWorkerBreak = breakCounted && (awaitingResume || ['covered','swapped','search'].includes(status.state));
    resetPlayback();
    // Without a DOM countdown the restored page can be in 'waiting' before
    // the first worker poll. That gap doesn't establish a new break.
    awaitingResume = wasWorkerBreak;
    visibilityObserver.disconnect();
    cleanSince = null;
    for (const video of muted) video.muted = false;
    muted.clear();
    if (breakAudio?.used && breakAudio.native?.isConnected) {
      breakAudio.native.volume = breakAudio.volume;
      breakAudio.native.muted = !breakAudio.audible;
    }
    breakAudio = null;
    for (const el of document.querySelectorAll('[data-fttv-covered], [data-fttv-ad]')) {
      el.removeAttribute('data-fttv-covered');
      el.removeAttribute('data-fttv-ad');
    }
    // Do not clear breakCounted: a restored document can still show this same break.
    // Do not render a new view or re-record the departing page's intervention.
  });
  window.addEventListener('pageshow', () => {
    if (!suspended) return;
    suspended = false;
    apply();
  });
})();
