'use strict';

// Twitch can mount a second player above chat, even before the break starts.
const chatColumn = '.right-column, .channel-root__right-column, [data-a-target="right-column"]';
const pictureSlot = '.picture-by-picture-player, .picture-by-picture, ' +
  '[data-a-target*="picture-by-picture"], [data-test-selector*="picture-by-picture"]';
const previewArea = chatColumn + ', ' + pictureSlot;

function playerRendered(p) {
  if (!p.getClientRects().length || p.closest('[hidden], [inert]')) return false;
  // checkOpacity/checkVisibilityCSS are also supported in older Chromium.
  if (p.checkVisibility && !p.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})) return false;
  for (let el = p; el; el = el.parentElement) {
    // A fixed-size player can have a normal box inside a collapsed, clipped wrapper.
    const box = el.getBoundingClientRect();
    if (!box.width || !box.height) {
      const cs = getComputedStyle(el);
      if ((!box.width && cs.overflowX !== 'visible') || (!box.height && cs.overflowY !== 'visible')) return false;
    }
  }
  return true;
}

function playerInView(p) {
  const r = p.getBoundingClientRect();
  const l = Math.max(0,r.left), t = Math.max(0,r.top);
  const w = Math.min(innerWidth,r.right)-l, h = Math.min(innerHeight,r.bottom)-t;
  if (w <= 0 || h <= 0) return false;
  for (const [fx,fy] of [[.5,.5],[.25,.25],[.75,.75]]) {
    if (document.elementsFromPoint(l+w*fx,t+h*fy).some(el => el === p || p.contains(el))) return true;
  }
  return false;
}

function mainPlayer() {
  const players = document.querySelectorAll('.video-player, [data-a-target="video-player"]');
  const candidates = [...players].filter(p => !p.closest(previewArea) && p.querySelector('video'));
  // A route transition can retain the old player before the current one.
  // Keep the common single-player path free of geometry or style reads.
  if (candidates.length < 2) return candidates[0];
  // If the viewer has popped a player out, its page box need not be on screen.
  const pip = document.pictureInPictureElement;
  if (pip) {
    const owner = candidates.find(p => p.contains(pip));
    if (owner) return owner;
  }
  const rendered = candidates.filter(playerRendered);
  if (rendered.length < 2) return rendered[0] || candidates[0];
  // Nonzero DOM geometry alone can describe a completely clipped or translated
  // surface. Prefer a hit-tested player where available. If the viewer scrolled
  // past every player (or the surface suppresses hit testing), retain the default.
  return rendered.find(playerInView) || rendered[0];
}

function mainVideo(player) {
  return player?.querySelector('.video-ref video') || player?.querySelector('video');
}

// Keep Twitch's two players mounted. Picture and sound both come from
// the selected preview. Only the volume setting comes from the main player.
class BreakView {
  constructor(player, native) {
    this.player = player;
    this.native = native;
    this.host = document.createElement('div');
    this.host.className = 'fttv-picture';
    this.shadow = this.host.attachShadow({mode:'closed'});
    this.fitted = new Set();
    this.button = document.createElement('button');
    this.button.type = 'button';
    this.button.className = 'fttv-preview-sound';
  }

  draw(video, canvas) {
    if (!video.videoWidth || !video.videoHeight || video.readyState < 2 || video.error) return false;
    const scale = Math.min(1, 1280/video.videoWidth, 720/video.videoHeight);
    const w = Math.round(video.videoWidth*scale), h = Math.round(video.videoHeight*scale);
    if (!canvas.style.width || canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      canvas.style.cssText = 'display:block;width:100%;height:100%;object-fit:contain';
    }
    try {
      canvas.getContext('2d', {alpha:false}).drawImage(video, 0, 0, w, h);
      return true;
    } catch { return false; }
  }

  remember() {
    const now = performance.now();
    if (now - this.captured < 1000 || document.hidden || this.native.seeking ||
        this.native.paused || this.native.readyState < 3 || this.native.mediaKeys) return;
    const canvas = this.still || document.createElement('canvas');
    if (this.draw(this.native, canvas)) {
      this.still = canvas;
      this.captured = now;
    }
  }

  show(canvas, mode) {
    if (this.shadow.firstChild !== canvas) this.shadow.replaceChildren(...(canvas ? [canvas] : []));
    if (this.mode !== mode) {
      this.mode = mode;
      if (mode) this.player.dataset.fttvPicture = mode;
      else this.player.removeAttribute('data-fttv-picture');
      if (mode === 'preview') this.promote();
      else this.restorePreview();
    }
  }

  hidePreview(v) {
    if (this.slot?.contains(v)) return this.fitChat();
    if (this.slot) this.restorePreview();
    // Find the dedicated preview slot without absorbing chat or an adjacent
    // banner. Keep its measured size so the player can continue to decode.
    const wrapper = v.closest('.picture-by-picture-player') || v.closest(pictureSlot);
    let slot = wrapper && !wrapper.contains(this.native) &&
      !wrapper.matches(chatColumn) && !wrapper.querySelector('.stream-chat, .stream-chat-header') ? wrapper : v;
    const rect = slot.getBoundingClientRect();
    for (let p = slot.parentElement; p && p !== this.player && p !== document.body; p = p.parentElement) {
      if (p.matches(chatColumn + ', .chat-shell, .stream-chat') ||
          (p.childElementCount > 1 && !p.matches('.video-player, [data-a-target="video-player"]'))) break;
      const box = p.getBoundingClientRect();
      if (Math.abs(rect.width-box.width) > 3 || Math.abs(rect.height-box.height) > 3) break;
      slot = p;
    }
    this.slot = slot;
    slot.setAttribute('data-fttv-preview-source','');
    this.fitChat();
    this.slotResize = new ResizeObserver(() => this.fitChat());
    this.slotResize.observe(slot);
  }

  promote() {
    const v = this.preview;
    this.hidePreview(v);
    // The preview is normally muted by Twitch. Play an independent audio
    // track without changing its volume or unmuting either Twitch player.
    try {
      let track;
      if (v.srcObject instanceof MediaStream) {
        track = v.srcObject.getAudioTracks().find(t=>t.enabled && t.readyState==='live')?.clone();
      } else {
        const stream = v.captureStream();
        track = stream.getAudioTracks().find(t=>t.enabled && t.readyState==='live');
        for (const t of stream.getTracks()) if (t !== track) t.stop();
      }
      if (!track) return;
      this.track = track;
      this.audio = new Audio();
      this.audio.srcObject = new MediaStream([track]);
      this.player.append(this.button);
      this.syncSound();
    } catch { this.releaseSound(); }
  }

  get sound() {
    if (!this.audio || this.track.readyState !== 'live' || this.track.muted) return 'unavailable';
    if (this.blocked) return 'blocked';
    if (this.audio.muted || !this.audio.volume) return 'muted';
    return this.audio.paused || this.starting ? 'starting' : 'playing';
  }

  syncSound() {
    const audio = this.audio;
    if (!audio) return;
    const enabled = this.soundOverride ?? this.audible;
    // The hidden ad player may be paused or set to zero by Twitch while
    // the independent preview keeps advancing with a live audio track.
    const paused = this.native.paused && !this.playback?.playing;
    audio.volume = this.playback?.volume ?? this.native.volume;
    audio.muted = !enabled || paused;
    if (!audio.muted && audio.volume && audio.paused && !this.starting && !this.blocked) {
      this.starting = true;
      audio.play().then(() => {
        if (this.audio === audio) this.starting = false;
      }, () => {
        if (this.audio !== audio) return;
        this.starting = false;
        this.blocked = true;
        this.syncSound();
      });
    }
    this.button.hidden = this.sound === 'unavailable' || !audio.volume || paused;
    this.button.toggleAttribute('data-blocked', !!this.blocked);
    const label = this.blocked || !enabled ? 'Enable preview sound' : 'Mute preview';
    if (this.button.textContent !== label) this.button.textContent = label;
  }

  toggleSound() {
    this.soundOverride = this.blocked || !(this.soundOverride ?? this.audible);
    this.blocked = false;
    this.syncSound();
  }

  releaseSound() {
    if (this.audio) {
      this.audio.pause();
      this.audio.srcObject = null;
    }
    this.track?.stop();
    this.audio = this.track = null;
    this.starting = this.blocked = false;
    this.button.remove();
  }

  // The preview can be absolutely positioned over space reserved by a
  // different element. Its own margin then has no effect on chat.
  fitChat() {
    if (!this.slot?.isConnected) return;
    const local = this.slot.closest(chatColumn);
    const flow = local && ['static','relative'].includes(getComputedStyle(this.slot).position);
    const margin = flow ? -this.slot.getBoundingClientRect().height + 'px' : '0px';
    if (this.slot.style.getPropertyValue('--fttv-preview-gap') !== margin) {
      this.slot.style.setProperty('--fttv-preview-gap', margin);
    }
    const preview = this.slot.getBoundingClientRect();
    const header = (local || document).querySelector('.stream-chat-header');
    const chat = header?.closest('.stream-chat');
    const column = header?.closest(chatColumn);
    const top = column?.getBoundingClientRect().top;
    const aligned = () => Math.abs(header.getBoundingClientRect().top-top) < 3;
    if (this.chatFill) {
      if (this.chatFill.isConnected && header && aligned()) return;
      this.resetChat();
    }
    if (!column || !chat || !preview.width || !header.offsetHeight || aligned()) return;
    const before = header.getBoundingClientRect();
    const gap = before.top - top;
    // A slot can also leave padding, a flex gap or a separate reservation.
    // Only reclaim space in the same column directly above the chat header.
    const center = rect => rect.left + rect.width/2;
    if (Math.abs(center(before)-center(preview)) > 12 || Math.abs(before.width-preview.width) > 48 ||
        Math.abs(preview.top-top) > 24 || gap < 0 || gap > preview.height+48) return;
    const bottom = chat.getBoundingClientRect().bottom;
    const filled = () => {
      const after = header.getBoundingClientRect();
      return aligned() && Math.abs(after.left-before.left) < 3 && Math.abs(after.width-before.width) < 3 &&
        Math.abs(chat.getBoundingClientRect().bottom-bottom) < 3 &&
        document.elementsFromPoint(after.left+after.width/2, after.top+after.height/2).includes(header);
    };
    // Stretch the inset chat branch to the full height of its positioned
    // parent. Leave the column's own horizontal docking transform alone.
    const branch = [];
    for (let el=chat; el && el!==column; el=el.parentElement) {
      const box=el.getBoundingClientRect();
      if (el.contains(this.slot) || Math.abs(box.bottom-bottom)>3) break;
      if (Math.abs(box.top-before.top)<3 || Math.abs(box.top-top)<3) branch.unshift(el);
    }
    for (const el of branch) {
      el.setAttribute('data-fttv-chat-fill','');
      if (filled()) {
        this.chatFill=el;
        return;
      }
      el.removeAttribute('data-fttv-chat-fill');
    }
    // A flex chat can instead contain the spacer above its own header.
    header.style.setProperty('--fttv-header-gap', -gap+'px');
    header.setAttribute('data-fttv-chat-lift','');
    this.chatFill=header;
    if (!filled()) this.resetChat();
  }

  resetChat() {
    if (!this.chatFill) return;
    this.chatFill.removeAttribute('data-fttv-chat-fill');
    this.chatFill.removeAttribute('data-fttv-chat-lift');
    this.chatFill.style.removeProperty('--fttv-header-gap');
    this.chatFill=null;
  }

  restorePreview() {
    this.releaseSound();
    this.resetChat();
    if (!this.slot) return;
    this.slotResize.disconnect();
    this.slot.removeAttribute('data-fttv-preview-source');
    this.slot.style.removeProperty('--fttv-preview-gap');
    this.slot = null;
  }

  // Only promote a playing preview with a matching clean session. A recording
  // can hide the duplicate before its first frame or secondary playlist poll.
  candidate(heights, adSelector, recording) {
    this.previewReason='noCandidate';
    if (!recording && !heights.size) { this.previewReason='noCleanFeed'; return; }
    let box;
    let best = 0, chosen;
    const consider = (video, rank) => {
      // A tied match is ambiguous. Never clone audio from an arbitrary
      // same-height video just because it appears earlier in the DOM.
      if (rank > best) { chosen = video; best = rank; }
      else if (rank === best) chosen = undefined;
    };
    for (const v of document.querySelectorAll('video')) {
      if (v === this.native || v.closest(adSelector) ||
          v.closest('.chat-scrollable-area__message-container, .extension-view, .side-nav') ||
          /^https:\/\/(?:[\w.-]+\.)?media-amazon\.com\//i.test(v.currentSrc || v.src)) continue;
      if (!recording) {
        const reason=!heights.has(v.videoHeight) ? 'heightMismatch' : v.error ? 'error' :
          v.mediaKeys ? 'protected' : v.ended ? 'ended' : v.paused ? 'paused' :
          v.seeking ? 'seeking' : v.readyState<2 ? 'buffering' : '';
        if (reason) { if (!best || v===this.preview) this.previewReason=reason; continue; }
      }
      const dedicated = v.closest(pictureSlot);
      if (recording) {
        if (dedicated) { consider(v,3); continue; }
        if (!v.closest(chatColumn) && !heights.has(v.videoHeight)) continue;
      }
      const covered = v.closest('[data-fttv-covered]');
      if (covered && covered !== this.player) continue;
      box ??= this.player.getBoundingClientRect();
      const rect = v.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 45 || rect.width > Math.min(520,box.width*0.65) ||
          rect.height > box.height*0.65 || rect.bottom < 0 || rect.top > box.top + box.height*0.45) {
        // A chat reflow can temporarily collapse our own hidden slot.
        // Keep the same verified decoder only while frames are arriving.
        if (!recording && v===this.preview && this.slot?.contains(v) && this.lastFrame &&
            performance.now()-this.lastFrame<1000 && (dedicated || v.closest(chatColumn))) consider(v,dedicated ? 3 : 2);
        else if (!best) this.previewReason='layout';
        continue;
      }
      const beside = Math.abs(rect.left - box.right) < 48 && rect.top >= box.top - 48;
      if (dedicated) consider(v,3);
      else if (v.closest(chatColumn)) consider(v,2);
      else if (beside) consider(v,1);
    }
    if (best && !chosen) this.previewReason='ambiguous';
    if (chosen) this.previewReason='selected';
    return chosen;
  }

  update(covered, heights, adSelector, playback, recording = false) {
    this.playback = playback;
    this.audible = playback?.audible ?? !this.native.muted;
    if (covered && !recording && !this.host.isConnected) this.player.append(this.host);
    const source = covered ? this.candidate(heights, adSelector, recording) : undefined;
    if (!covered || recording) {
      this.previewReason='';
      this.previewLoss=undefined;
      this.heldPreview=undefined;
    } else if (this.preview && source!==this.preview) {
      const prior=this.preview;
      // Reuse the last painted frame for a short source pause or seek.
      // Detach live audio immediately and never copy an unverified frame.
      if (!source && this.mode === 'preview' && prior.isConnected && !prior.error &&
          !prior.ended && !prior.mediaKeys && heights.has(prior.videoHeight) &&
          ['paused','seeking','buffering'].includes(this.previewReason)) {
        this.heldPreview = {video:prior,canvas:this.shadow.firstChild,until:this.lastFrame+3500};
      }
      this.previewLoss={reason:!prior.isConnected ? 'removed' : source ? 'replaced' : this.previewReason,
        height:prior.videoHeight,ready:prior.readyState,paused:prior.paused,error:prior.error?.code||0,
        frameAgeMs:this.lastFrame ? Math.round(performance.now()-this.lastFrame) : null};
    }
    const video = recording ? undefined : source;
    if (video !== this.preview || (video && this.slot && !this.slot.contains(video))) {
      this.show(null, '');
      this.preview?.cancelVideoFrameCallback(this.callback);
      this.preview = video;
      this.lastFrame = 0;
      this.hiddenProgress = this.hiddenTime = 0;
      if (video) {
        const canvas = document.createElement('canvas');
        const paint = () => {
          if (video !== this.preview) return;
          if (!document.hidden && video.isConnected && !video.paused && !video.seeking && !video.mediaKeys &&
              this.draw(video, canvas)) {
            this.heldPreview = undefined;
            this.hiddenProgress = this.hiddenTime = 0;
            this.lastFrame = performance.now();
            this.show(canvas, 'preview');
          }
          this.callback = video.requestVideoFrameCallback(paint);
        };
        this.callback = video.requestVideoFrameCallback(paint);
      }
    }
    // Hidden tabs can stop frame callbacks. Keep an already verified
    // preview audible only while the same selected video's clock advances.
    // Never extend the age of the last painted frame or start a new capture.
    if (video && this.mode === 'preview' && document.hidden) {
      const time = video.currentTime;
      if (time > this.hiddenTime) this.hiddenProgress = performance.now();
      this.hiddenTime = time;
    }
    if (!covered || recording) {
      this.soundOverride = undefined;
      this.host.remove();
      this.show(null, '');
      if (source) this.hidePreview(source);
    } else if (!this.lastFrame || performance.now() - Math.max(this.lastFrame, this.hiddenProgress) > 2000) {
      if (video) this.previewReason=this.lastFrame ? 'stalled' : 'awaitingFrame';
      const held = this.heldPreview;
      if (held && (performance.now() >= held.until || !held.video.isConnected || held.video.error ||
          held.video.ended || held.video.mediaKeys || !heights.has(held.video.videoHeight) ||
          (video && video !== held.video) || this.previewReason === 'ambiguous')) this.heldPreview = undefined;
      const frame = this.heldPreview?.canvas || this.still;
      this.show(frame, frame ? 'still' : '');
    } else {
      this.syncSound();
      this.fitChat();
    }
    // A VOD can own the hidden slot without a preview canvas or audio track.
    if (this.slot && this.mode !== 'preview' && !(recording && source)) this.restorePreview();
    return source;
  }

  // Twitch can apply the display-ad inset several frames after the countdown
  // disappears. Suppress sizing transitions on the video path before the first
  // exposed frame, then handle late changes without waiting for a worker poll.
  watchFit(until) {
    if (!this.fitObserver) {
      this.layers = [];
      for (let el=this.native; el && el!==this.player; el=el.parentElement) this.layers.unshift(el);
      this.fitObserver = new ResizeObserver(() => this.repair());
      this.fitMutation = new MutationObserver(() => this.repair());
      this.fitObserver.observe(this.player);
      for (const el of this.layers) {
        el.setAttribute('data-fttv-recover','');
        this.fitObserver.observe(el);
        this.fitMutation.observe(el,{attributes:true,attributeFilter:['style','class']});
      }
    }
    clearTimeout(this.fitTimer);
    this.fitTimer = setTimeout(() => {
      // Drop any overrides Twitch no longer needs while transitions are
      // still suppressed. Reapply only if the old inset is still present.
      this.clearFitted();
      this.repair();
      this.stopWatchingFit();
    }, Math.max(0,until-performance.now()));
    this.repair();
  }

  stopWatchingFit() {
    clearTimeout(this.fitTimer);
    this.fitObserver?.disconnect();
    this.fitMutation?.disconnect();
    this.fitObserver = this.fitMutation = null;
    for (const el of this.layers || []) el.removeAttribute('data-fttv-recover');
    this.layers = null;
  }

  // A dismissed ad can leave a reduced 16:9 box anchored at the top of
  // the player. Correct only the layer(s) that actually shrink the picture.
  // Preserve aspect ratio and leave controls, chat and the player itself alone.
  repair() {
    if (!this.layers || !this.player.contains(this.native)) return;
    const box = this.player.getBoundingClientRect();
    const video = this.native;
    if (box.width < 320 || !video.videoHeight || !video.videoWidth) return;
    const fit = Math.min(box.width/video.videoWidth, box.height/video.videoHeight);
    // Some layouts reserve only height and let object-fit add the side bars.
    const small = rect => rect.width < fit*video.videoWidth-2 || rect.height < fit*video.videoHeight-2;
    const rect = video.getBoundingClientRect();
    if (!small(rect) || rect.width < box.width*0.55 || rect.height < box.height*0.55) return;
    for (const el of this.layers) {
      if (!small(el.getBoundingClientRect())) continue;
      el.setAttribute('data-fttv-fit','');
      this.fitted.add(el);
    }
  }

  clearFitted() {
    for (const el of this.fitted) el.removeAttribute('data-fttv-fit');
    this.fitted.clear();
  }

  resetFit() {
    this.stopWatchingFit();
    this.clearFitted();
  }

  stop() {
    this.update(false);
    this.resetFit();
  }
}
