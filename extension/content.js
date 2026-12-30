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
  let lastAudible, audioControl;
  let nextLookup = 0, lastLookupChannel;
  let preparation, releaseTimer, cleanSince, nextPreparation = 0;
  let path = location.pathname + location.search;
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

  function resetPlayback() {
    handoff=null;
    maskReason='';
    lastAudible = audioControl = null;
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
  function competingVideo(player, main) {
    for (const v of document.querySelectorAll('video')) {
      if (v === main || v.closest(displayAdSelector)) continue;
      if (v === document.pictureInPictureElement || v.closest(previewArea)) return true;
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
      for (let el=label; el; el=el.parentElement) {
        visibilityObserver.observe(el,{attributes:true,attributeFilter:['style','class','hidden','data-a-target']});
        if (el===player) break;
      }
    }
  }

  // A playlist can be clean while IVS is still decoding an ad. Preserve the
  // working player until the countdown clears AND native video has advanced.
  function keepRecording(native, player) {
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
    const countdown = adVisible(player);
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
    releaseTimer = setTimeout(render, 200);
    return true;
  }

  function cancelPreparation() {
    if (!preparation) return;
    clearTimeout(preparation.timer);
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
    audioControl = {native:mainVideo(player), at:performance.now()};
  }
  for (const type of ['click','input','keydown']) document.addEventListener(type,audioGesture,true);

  function captureSound(native, activeChannel, breaking) {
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
      breakAudio = {
        channel:activeChannel, native, volume:recent ? lastAudible.volume : native.volume,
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
      resetPlayback();
      lastChannel = activeChannel;
      breakCounted = false;
      configure(activeChannel);
    }
    const eligible = settings.block && settings.vod;
    const primary = mainPlayer();
    const native = mainVideo(primary);
    const label = !!primary && adVisible(primary);
    if (!label && handoff) handoff.edge=null;
    const primaryShown = label && !confirmedSwap(native,label);
    if (!label) maskReason=status.state==='covered' ? 'covered' : '';
    const breaking = settings.block && (status.state === 'search' || status.state === 'covered' ||
      (settings.cover && primaryShown));
    captureSound(native, activeChannel, breaking);
    if (!eligible || !native || preparation?.channel !== channel() || !['search','covered'].includes(status.state)) {
      cancelPreparation();
    }
    if (!keepRecording(native, primary) || (recording?.host && !recording.host.isConnected)) {
      if (recording?.state === 'vod') nextLookup = 0;
      recording?.stop();
      recording = null;
    }
    const canStart = eligible && native && !recording &&
      (Date.now() >= nextLookup || channel() !== lastLookupChannel);
    // Overlap lookup with slow direct probes. No recording segments are
    // downloaded unless the live replacement actually fails.
    if (canStart && status.state === 'search' && status.height && !preparation && Date.now() >= nextPreparation) {
      const pending = preparation = {channel:channel(), controller:new AbortController()};
      pending.timer = setTimeout(() => {
        nextPreparation = Date.now() + 15000;
        pending.promise = recordings.resolve(pending.channel, status.height, pending.controller.signal)
          .catch(() => null);
      }, 700);
    }
    if (canStart && status.state === 'covered' && (native.readyState || native.srcObject || native.currentSrc)) {
      const pending = preparation;
      preparation = null;
      clearTimeout(pending?.timer);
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
      const preview = view.update(covered, previewHeights(), displayAdSelector, breakAudio, primaryPlaying);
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
    let action = '';
    if (isBreakBlocked) {
      if (!breakCounted) {
        breakCounted = true;
        action = status.state === 'swapped' && !primaryPlaying && !primaryShown ? 'swap' : 'mask';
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
    if (action || displays) {
      try {
        chrome.runtime.sendMessage({type:'intervention',action,displays}).catch(()=>{});
      } catch { /* Unloaded extension. Continue protecting the page. */ }
    }
    if (breakAudio && native) {
      if (primary.hasAttribute('data-fttv-covered')) breakAudio.used = true;
      if (!wanted.has(native) && (breakAudio.used || status.state === 'swapped')) {
        // Restore after recording, preview, still frame or direct backup.
        // IVS may have muted itself before we took ownership of the mute.
        muted.delete(native);
        native.volume = breakAudio.volume;
        native.muted = !breakAudio.audible;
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
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.isTrusted && type === 'click' && event.target === view?.button) view.toggleSound();
    }, {capture:true,passive:false});
  }
  document.addEventListener('seeking',event=>{
    if (handoff && event.target===handoff.video) { handoff.invalid=true; schedule(); }
  },true);
  window.addEventListener('fttv-status', ({ detail }) => {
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
      const video=mainVideo(mainPlayer()), source=detail.source==='secondary' ? 'secondary' : profile(detail.source);
      if (!handoff || handoff.video!==video || handoff.feed!==detail.feed ||
          handoff.source!==source || status.height!==detail.height || !detail.delivered) {
        handoff={video,feed:detail.feed,source,polls:0};
      }
      handoff.delivered=detail.delivered===true;
      handoff.polls++;
      if (source && source!=='secondary' && source!==favorite && handoff.delivered && detail.height===detail.inputHeight &&
          video && !video.paused && !video.error && video.readyState>=3 && video.videoHeight===detail.height) {
        setFavorite(source);
        chrome.storage.local.set({backupProfile:source}).catch(()=>{});
      }
    } else handoff=null;
    if (detail.state !== 'search') awaitingResume = false;
    status = { state: detail.state, height: heightOf(detail.height), input:heightOf(detail.inputHeight) };
    clearTimeout(expiry);
    // Do not leave the screen covered if the worker stops without a final poll.
    if (status.state !== 'live') expiry = setTimeout(() => {
      const native = mainVideo(mainPlayer());
      const playing = native && !native.paused && !native.ended && !native.error && native.readyState >= 3;
      status = { state: playing ? 'playing' : 'waiting', expired: true };
      render();
    }, 12000);
    render();
  });

  // The selected playlist and the video being presented can differ for
  // several seconds. Never expose the covered decoder as the visible one.
  function presentation(player = mainPlayer()) {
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
      state==='live' && !adVisibleIfPresent(player) ? 'native' : 'unknown';
    return {video,state,input,height,decoded,mode};
  }

  function adVisibleIfPresent(player) {
    return !!player && adVisible(player);
  }

  // Sample only on popup requests. A stale reading across a closed popup,
  // a replaced element or a hidden interval cannot establish a stall.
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
      else if (stalled && video.seekable.length && video.seekable.end(video.seekable.length-1)>video.currentTime+2)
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
      render();
      reply(playbackStatus());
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
        const ranges = video.seekable, i = ranges.length-1;
        video.currentTime = Math.max(ranges.start(i),ranges.end(i)-1);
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
