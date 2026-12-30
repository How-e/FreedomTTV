'use strict';

// This report stays in the isolated world of the selected tab. Treat page
// events as untrusted. Never copy a raw event, URL, header or DOM text.
function midrollTest(channel, adVisible,
    getPlayer = () => document.querySelector('.video-player,[data-a-target="video-player"]'),
    secondary = () => false, previewSound = () => '', unavailable = () => '',
    presentation = player=>({mode:'native',video:player?.querySelector('.video-ref video')}),
    enabled = () => true, context = () => ({})) {
  let data, start, interval, activeChannel, lastPoll, baseline, lastSequence;
  let cleanSince, firstLive, currentAd, lastState, lastClock, lastFrames;
  let cueActive, captureVideo, lastSampleAt, lastVideo, lastPresented, lastFeed;
  let previous, epoch;
  const now = () => Math.round((performance.now()-start)/100)/10;
  const bounded = (n,max=10000) => Number.isSafeInteger(n) && n>=0 && n<=max ? n : 0;
  const signedIn = () => {
    const visible = selector => [...document.querySelectorAll(selector)].some(el=>el.getClientRects().length);
    if (visible('[data-a-target="login-button"],[data-a-target="signup-button"]')) return 'signed out';
    return visible('[data-a-target="user-menu-toggle"]') &&
      visible('[data-a-target="whispers-button"],[data-a-target="user-menu-toggle"] img,[data-a-target="get-bits-button"],[data-a-target="notifications-button"]') ?
      'signed-in controls visible' : 'unknown';
  };
  const feeds=new Map();
  const profiles=['secondary','embed','site','frontpage','autoplay','channel_home_live','picture-by-picture'];
  const reasons=['title','path','corroborated','marker','prefetch','weak'];
  const outcomes=['started','clean','noGrant','emptyMaster','protected','height','codec','invalidMedia',
    'adEvidence','weak','unclassified','container','unsupported','untrusted','timeout','cancelled',
    'network','http','invalidResponse','rateLimit','limited','historical','cooldown','exhausted',
    'codecCooldown','segment','deadline','shared','aborted','invalidPrimary','segmentError','internal','primaryHttp','noEligiblePeer','selected'];
  const methods=['fresh','retained','secondary','lower','active'];
  const progress=['first','cleared','unchanged','advanced','rollback','newTail','changed','renditionChanged'];
  function windowFields(d) {
    const sequence=value=>Number.isSafeInteger(value) && value>=0 ? value : null;
    const fields={seq:sequence(d.seq ?? d.sequence),liveSeq:sequence(d.liveSeq),
      roll:['preroll','midroll','mixed','unmarkedAdOnly'].includes(d.roll) ? d.roll : 'unknown',
      dateRange:d.dateRange===true,cueOut:d.cueOut===true,stitched:d.stitched===true,
      adHint:d.adHint===true,historical:d.historical===true,discontinuities:bounded(d.discontinuities),
      windowMs:bounded(d.windowMs,1e9),adMs:bounded(d.adMs,1e9),segmentCount:bounded(d.segmentCount),
      durationsMs:[]};
    if (Array.isArray(d.durationsMs)) {
      for (let i=0;i<Math.min(128,d.durationsMs.length);i++) fields.durationsMs.push(bounded(d.durationsMs[i],1e7));
    }
    return fields;
  }
  function evidence(d, side) {
    const probe=d.state==='probe';
    if (probe ? !outcomes.includes(d.outcome) :
        !['measurement','search','live','covered','swapped','incompatible'].includes(d.state)) return;
    const list=probe ? data.probes : data.secondary;
    if (list.length>=4096) {
      list.splice(0,512);
      data[probe ? 'discardedProbes' : 'discardedSecondary']+=512;
    }
    if (typeof d.feed==='string' && d.feed.length<=64 && !feeds.has(d.feed) && feeds.size<128)
      feeds.set(d.feed,feeds.size+1);
    const item={at:now(),epoch,feed:feeds.get(d.feed)||0,secondary:side,
      source:profiles.includes(d.source) ? d.source : '',height:bounded(d.height),
      input:bounded(d.input ?? d.inputHeight),live:bounded(d.live),ads:bounded(d.ads),
      reason:reasons.includes(d.reason) ? d.reason : ''};
    if (probe) {
      data.outcomes[d.outcome]=(data.outcomes[d.outcome]||0)+1;
      const method=methods.includes(d.method) ? d.method : '';
      if (method) {
        const summary=side ? data.methods.secondary : data.methods.main;
        const counts=summary[method] ||= {};
        counts[d.outcome]=(counts[d.outcome]||0)+1;
      }
      if (d.segmentCount) Object.assign(item,windowFields(d));
      for (const flag of ['sameAsLastFresh','sameAsPrimary']) {
        if (typeof d[flag]==='boolean') item[flag]=d[flag];
      }
      for (const field of ['elapsedSinceCheckMs','newSegments','peerAgeMs']) {
        if (d[field]!=null) item[field]=bounded(d[field],1e9);
      }
      if (['notInWorker','notVerified','expired','height','codec','container'].includes(d.peerReason))
        item.peerReason=d.peerReason;
      Object.assign(item,{method,sessionId:bounded(d.sessionId,1e9),ageMs:bounded(d.ageMs,1e9),
        round:bounded(d.round),progress:progress.includes(d.progress) ? d.progress : '',
        id:bounded(d.id,1e9),outcome:d.outcome,cached:d.cached===true,
        stage:['grant','master','variant','media','validation'].includes(d.stage) ? d.stage : '',
        grantMs:bounded(d.grantMs,1e7),masterMs:bounded(d.masterMs,1e7),mediaMs:bounded(d.mediaMs,1e7),
        variants:bounded(d.variants),matching:bounded(d.matching),graphqlErrors:bounded(d.graphqlErrors),
        ms:bounded(d.ms,1e7),http:bounded(d.http,599),timeout:bounded(d.timeout),
        waitMs:bounded(d.waitMs,Number.MAX_SAFE_INTEGER)});
    } else Object.assign(item,{...(d.state==='measurement' ? windowFields(d) : {}),state:d.state,
      codec:['avc1','avc3','hvc1','hev1','av01','vp09'].includes(d.codec) ? d.codec : 'other',
      historical:d.historical===true,stitched:d.stitched===true,delivered:d.delivered===true});
    list.push(item);
  }
  function note(type, detail={}) {
    if (data.timeline.length>=4096) {
      data.timeline.splice(0,512);
      data.truncated=true;
    }
    data.timeline.push({at:now(),type,epoch,...detail});
  }
  function videoSnapshot(v, player) {
    const quality=v.getVideoPlaybackQuality();
    const alt=player.querySelector('.fttv-recording[data-playing]')?.shadowRoot?.querySelector('video');
    const box=player.getBoundingClientRect?.(), rect=v.getBoundingClientRect?.();
    const mode=player.dataset?.fttvPicture;
    const sound=mode==='preview' ? previewSound() : '';
    const source=mode==='preview' && document.querySelector('[data-fttv-preview-source]')?.getBoundingClientRect();
    const header=source && document.querySelector('.stream-chat-header')?.getBoundingClientRect();
    const gap=header?.height && source.height ? Math.round(header.top-source.top) : null;
    const surface=presentation(player);
    return {
      ...context(),mode:surface.mode,requested:bounded(surface.input),selected:bounded(surface.height),
      decoded:bounded(surface.decoded ?? surface.video?.videoHeight),
      recordingFrames:alt ? bounded(alt.getVideoPlaybackQuality().totalVideoFrames,1e9) : null,
      recordingPaused:alt ? alt.paused : null,
      recordingMuted:alt ? alt.muted : null,
      recordingVolume:alt ? bounded(Math.round(alt.volume*100),100) : null,
      volume:bounded(Math.round(v.volume*100),100),
      previewChatGap:Number.isSafeInteger(gap) && Math.abs(gap)<10000 ? gap : null,
      playerWidth:bounded(Math.round(box?.width)),playerHeight:bounded(Math.round(box?.height)),
      videoWidth:bounded(Math.round(rect?.width)),videoHeight:bounded(Math.round(rect?.height)),
      picture:['preview','still'].includes(mode) ? mode : '',
      previewSound:['playing','muted','blocked','starting','unavailable'].includes(sound) ? sound : '',
      fit:!!player.querySelector('[data-fttv-fit]'),
      frames:bounded(quality.totalVideoFrames,1e9),
      dropped:Number.isInteger(quality.droppedVideoFrames) ? bounded(quality.droppedVideoFrames,1e9) : null,
      clock:Number.isFinite(v.currentTime) ? Math.round(v.currentTime*100)/100 : 0,
      height:bounded(v.videoHeight),ready:v.readyState,paused:v.paused,
      hidden:document.hidden,muted:v.muted,error:v.error?.code||0
    };
  }
  // Charge an interval only when both endpoints describe the same visible
  // surface. Unknown includes transitions and unobserved parts of a report.
  function account(elapsed,player) {
    const {video:v,mode,input,decoded}=presentation(player);
    const q=v?.getVideoPlaybackQuality();
    const current={elapsed,mode,epoch,v,hidden:document.hidden || !player,paused:v?.paused,
      ready:v?.readyState,time:v?.currentTime,frames:q && q.totalVideoFrames-q.droppedVideoFrames,
      lower:!!(input && decoded && decoded<input),invalid:v?.seeking || v?.ended || !!v?.error};
    const prev=previous;
    previous=current;
    if (!prev) return;
    const delta=elapsed-prev.elapsed;
    let bucket='unknown';
    if (delta<=3 && prev.epoch===epoch && !prev.hidden && !current.hidden &&
        prev.mode===mode && prev.v===v && !prev.invalid && !current.invalid) {
      if (mode==='still' || mode==='masked') bucket=mode;
      else if (v && current.paused && prev.paused) bucket='paused';
      else if (v && !current.paused && !prev.paused) {
        if (current.ready<3 && prev.ready<3) bucket='buffering';
        else if (current.ready>=3 && prev.ready>=3 && current.frames>=prev.frames && current.time>=prev.time) {
          if (current.time===prev.time || current.frames===prev.frames) bucket='frozen';
          else if (mode==='backup' && prev.lower===current.lower) bucket=current.lower?'lowerBackup':'backup';
          else if (['native','preview','vod'].includes(mode)) bucket=mode;
        }
      }
    }
    const totals=data.playbackSeconds;
    totals[bucket]=Math.round((totals[bucket]+delta)*10)/10;
  }
  function totalsAt(elapsed) {
    const totals={...data.playbackSeconds};
    const counted=Object.values(totals).reduce((sum,n)=>sum+n,0);
    totals.unknown+=Math.max(0,elapsed-counted);
    totals.unknown=Math.round(totals.unknown*10)/10;
    return totals;
  }
  // A stop or export can fall between the 30-second video samples. Take
  // a final reading without counting the partial second as a stall.
  function snapshot() {
    const player=getPlayer();
    const v=player?.querySelector('.video-ref video') || player?.querySelector('video');
    return v ? {at:now(),...videoSnapshot(v,player),cover:player.hasAttribute('data-fttv-covered'),
      label:adVisible(player)} : null;
  }
  function stop(reason) {
    if (!interval) return;
    clearInterval(interval);
    interval=null;
    previous=lastVideo=lastFeed=null;
    data.elapsed=now();
    data.playbackSeconds=totalsAt(data.elapsed);
    data.end=reason;
    if (reason!=='channel changed') data.finalVideo=snapshot();
    window.dispatchEvent(new CustomEvent('fttv-observe',{detail:false}));
  }
  function interrupt() {
    firstLive=cleanSince=baseline=lastClock=lastFrames=lastPresented=null;
    lastVideo=null;
  }
  document.addEventListener?.('visibilitychange',()=>{
    if (interval && document.hidden) {
      interrupt();
      if (previous) previous.hidden=true;
    }
  });
  function sample() {
    if (activeChannel!==channel()) return stop('channel changed');
    if (!enabled()) return stop('protection paused');
    const elapsed=data.elapsed=now();
    // A resumed interval can jump over a long unobserved period. Never count
    // that gap as a continuous visible baseline or recovered playback window.
    const player=getPlayer();
    account(elapsed,player);
    const v=player?.querySelector('.video-ref video') || player?.querySelector('video');
    if (!v || document.hidden || (lastSampleAt != null && elapsed-lastSampleAt>3) ||
        (lastVideo && v!==lastVideo)) interrupt();
    lastSampleAt=elapsed;
    if (v) {
      const video=videoSnapshot(v,player);
      const {frames,clock,paused,ready}=video;
      // totalVideoFrames includes dropped frames. A progressing media clock
      // alone cannot establish that a viewer received moving pictures.
      const presented=video.dropped==null ? null : frames-video.dropped;
      const progress=lastClock!=null && clock>lastClock && lastPresented!=null && presented>lastPresented;
      const cover=player.hasAttribute('data-fttv-covered');
      const recording=!!player.querySelector('.fttv-recording[data-playing]');
      const label=adVisible(player);
      if (cover) data.coverSamples++;
      if (video.picture==='preview') data.previewSamples++;
      if (video.previewSound==='playing') data.previewAudioSamples++;
      if (video.picture==='still') data.stillSamples++;
      if (recording) {
        data.recordingSamples++;
        if (video.recordingPaused) data.recordingPausedSamples++;
        else if (!document.hidden && video.recordingFrames!=null && video.recordingFrames===data.lastRecordingFrames)
          data.recordingNoProgressSamples++;
      }
      data.lastRecordingFrames=video.recordingFrames;
      if (label) data.countdownSamples++;
      if (!document.hidden && paused && !cover) data.visiblePausedSamples++;
      if (!paused && !progress && lastClock!=null && !document.hidden) data.noProgressSamples++;
      if (lastClock>clock+1 || frames<lastFrames ||
          (lastPresented!=null && presented!=null && presented<lastPresented)) {
        data.resets++;
        baseline=firstLive=cleanSince=null;
      }
      const eligible=!document.hidden && !paused && !v.seeking && !v.ended && !video.error &&
        !cover && !recording && !label && ready>=3 && elapsed-lastPoll<8 && data.primaryClean;
      if (eligible && presented!=null && (progress || lastClock==null)) {
        firstLive??={elapsed,clock};
        if (clock-firstLive.clock>=30 && elapsed-firstLive.elapsed>=30) baseline=true;
        if (currentAd) {
          cleanSince??={elapsed,clock,presented};
          if (elapsed-cleanSince.elapsed>=15 && clock-cleanSince.clock>=12 && presented>cleanSince.presented) {
            note('recovered',{advanced:Math.round((clock-cleanSince.clock)*10)/10,frames:presented-cleanSince.presented});
            currentAd.recoveredAt=elapsed;
            currentAd=cleanSince=null;
          }
        }
      } else {
        firstLive=cleanSince=null;
      }
      const state=[cover,recording,video.recordingPaused,label,paused,ready,v.videoHeight,document.hidden,video.picture,video.previewSound,
        video.previewChatGap,video.fit,video.videoWidth,video.videoHeight,
        video.muted,video.volume,video.recordingMuted,video.recordingVolume,video.mode,
        video.requested,video.selected,video.decoded,video.previewReason,video.previewLoss?.reason,
        video.maskReason,video.cleanDelivered,video.vod,video.coverEnabled].join(',');
      if (captureVideo || state!==lastState || elapsed-(data.lastSample??0)>= (currentAd ? 3 : 30)) {
        note('video',{...video,cover,recording,label});
        captureVideo=false;
        data.lastSample=elapsed;
        lastState=state;
      }
      lastClock=clock;
      lastFrames=frames;
      lastPresented=presented;
      lastVideo=v;
    }
    if (elapsed>=3600) stop('one hour');
  }
  window.addEventListener('fttv-status',({detail:d})=>{
    if (!interval || !enabled() || activeChannel!==channel() || d?.channel!==activeChannel) return;
    const side=!!secondary(d);
    if (side || d.state==='probe') evidence(d,side);
    if (d.state==='probe') return;
    if (side) {
      if (d.state==='measurement') data.secondaryPolls++;
      return;
    }
    if (typeof d.feed==='string' && d.feed && d.feed.length<=64 &&
        ['measurement','live','search','swapped','covered'].includes(d.state)) {
      if (lastFeed && d.feed!==lastFeed) {
        epoch++;
        interrupt();
        lastSequence=lastPoll=data.lastMode=null;
        data.primaryClean=cueActive=false;
        note('feed changed');
      }
      lastFeed=d.feed;
    }
    if (d.state==='matched') { data.matched++; return; }
    if (d.state==='segmentResponse') { data.responses++; return; }
    if (d.state==='cueFiltered') { data.filteredCuePolls++; return; }
    if (d.state==='measurement') {
      const live=bounded(d.live), ads=bounded(d.ads);
      const seq=bounded(d.sequence,Number.MAX_SAFE_INTEGER);
      if (seq && lastSequence && seq<lastSequence) data.sequenceRollbacks++;
      lastSequence=seq;
      data.polls++;
      data.labelled+=bounded(d.unique);
      data.matched+=bounded(d.matched);
      data.responses+=bounded(d.responses);
      const client=d.maf===true;
      const reason=reasons.includes(d.reason) ? d.reason : '';
      if (reason) data.reasons[reason]++;
      if (d.historical===true) data.historicalPolls++;
      if (d.adHint===true) data.adHintPolls++;
      if (client) data.clientCuePolls++;
      if (d.stitched===true) data.stitchedPolls++;
      if (ads && live) data.mixedPolls++;
      if (ads && !live) data.adOnlyPolls++;
      if (lastPoll!=null && now()-lastPoll>10) {
        baseline=firstLive=cleanSince=null;
        cueActive=false;
        data.lastMode=null;
        note('poll gap');
      }
      if (client && !cueActive) data.clientCueWindows++;
      cueActive=client;
      lastPoll=now();
      data.primaryClean=!!live && !ads && d.stitched!==true;
      if (!data.primaryClean) firstLive=cleanSince=null;
      if (ads && d.historical!==true && !currentAd) {
        const kind=d.pre===true ? 'preroll' : !baseline ? 'unclassified' :
          d.mid===true ? 'marked midroll' : 'midstream candidate';
        currentAd={kind,at:now(),sessionUI:signedIn()};
        data.breaks.push(currentAd);
        note(kind);
        baseline=firstLive=cleanSince=null;
      }
      const codec=['avc1','avc3','hvc1','hev1','av01','vp09'].includes(d.codec) ? d.codec : 'other';
      const height=bounded(d.height);
      const mode=[!!ads,!!live,client,d.stitched===true,codec,height,reason,d.historical===true,d.adHint===true].join(',');
      if (mode!==data.lastMode) captureVideo=true;
      if (mode!==data.lastMode || (ads && d.unique>0)) {
        note('playlist',{...windowFields(d),live,ads,seq,client,codec,height,reason,historical:d.historical===true,adHint:d.adHint===true,
          weak:bounded(d.weak),stitched:d.stitched===true,
          mid:d.mid===true,pre:d.pre===true,discontinuities:bounded(d.discontinuities),prefetch:bounded(d.prefetch)});
        data.lastMode=mode;
      }
    } else if (['live','search','swapped','covered','incompatible'].includes(d.state)) {
      const source=profiles.includes(d.source) ? d.source : '';
      if (d.state==='incompatible') {
        data.incompatible++;
        note('incompatible',{source,reason:d.sameCodec===true ? 'height' : 'codec'});
        return;
      }
      const height=bounded(d.height);
      const state=[d.state,source,height].join(' ');
      if (state!==data.state) {
        note(d.state,{source,height});
        if (d.state==='swapped') data.swapTransitions++;
        if (d.state==='covered') data.coverTransitions++;
      }
      data.state=state;
    }
  });
  window.addEventListener('pagehide',()=>stop('navigation'));
  chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
    if (!['test-start','test-save','test-status','test-stop'].includes(msg)) return;
    if (interval && activeChannel!==channel()) stop('channel changed');
    if (interval && !enabled()) stop('protection paused');
    const reason=unavailable();
    if (msg==='test-start' && !interval && !reason) {
      activeChannel=channel();
      feeds.clear();
      epoch=1;
      previous=null;
      start=performance.now();
      baseline=lastPoll=lastSequence=firstLive=cleanSince=currentAd=lastState=lastClock=lastFrames=null;
      lastSampleAt=lastVideo=lastPresented=lastFeed=null;
      cueActive=captureVideo=false;
      data={probes:[],secondary:[],methods:{main:{},secondary:{}},outcomes:{},discardedProbes:0,discardedSecondary:0,
        version:chrome.runtime.getManifest().version,sessionUI:signedIn(),elapsed:0,polls:0,
        playbackSeconds:{native:0,backup:0,lowerBackup:0,vod:0,preview:0,still:0,masked:0,
          paused:0,buffering:0,frozen:0,unknown:0},
        reasons:{title:0,path:0,corroborated:0,marker:0,prefetch:0,weak:0},
        responses:0,historicalPolls:0,adHintPolls:0,incompatible:0,swapTransitions:0,coverTransitions:0,
        recordingPausedSamples:0,recordingNoProgressSamples:0,
        clientCuePolls:0,filteredCuePolls:0,clientCueWindows:0,stitchedPolls:0,mixedPolls:0,adOnlyPolls:0,labelled:0,matched:0,
        secondaryPolls:0,previewSamples:0,previewAudioSamples:0,stillSamples:0,
        countdownSamples:0,coverSamples:0,recordingSamples:0,noProgressSamples:0,visiblePausedSamples:0,resets:0,
        sequenceRollbacks:0,breaks:[],timeline:[]};
      interval=setInterval(sample,1000);
      window.dispatchEvent(new CustomEvent('fttv-observe',{detail:true}));
      sample();
    }
    if (msg==='test-stop') stop('manual');
    if (msg==='test-save') {
      if (!interval) return reply(data||null);
      const elapsed=now();
      return reply({...data,elapsed,playbackSeconds:totalsAt(elapsed),finalVideo:snapshot()});
    }
    reply({running:!!interval,available:!!data,reason,seconds:data?.elapsed,polls:data?.polls,
      attempts:data?.outcomes.started||0,swaps:data?.swapTransitions||0,playbackSeconds:data?.playbackSeconds,
      session:data?.sessionUI,latest:data?.breaks.at(-1),cues:data?.clientCuePolls,matched:data?.matched,
      responses:data?.responses,end:data?.end});
  });
}
