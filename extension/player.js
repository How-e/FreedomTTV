(() => {
  'use strict';

  // This function also runs inside Twitch's IVS worker. Keep it self-contained.
  function installPlayer(bus) {
    const original = self.fetch.bind(self);
    const variants = new Map();
    // Diagnostics are opt-in. Paths are compared only inside this worker
    // for counts. Clear measurement history when observation ends.
    let observing = false, observation = 0;
    const markedPaths = new Map(), recentRequests = new Set(), successful = new Set();
    function diagnostic(event) {
      try { bus.postMessage(event); } catch { /* Diagnostics must not interrupt delivery. */ }
    }
    function recordPath(url, paths, state) {
      const id = key(url);
      if (markedPaths.has(id) && !paths.has(id)) diagnostic({state, ...markedPaths.get(id)});
      paths.add(id);
      if (paths.size > 512) paths.delete(paths.values().next().value);
    }
    function measure(entry, body, info) {
      const {channel, feed} = entry.stream;
      let ads=0, live=0, unique=0, matched=0, responses=0;
      for (const segment of info.segments) {
        if (segment.live) live++;
        if (!segment.ad) continue;
        ads++;
        const id=key(new URL(segment.uri,entry.variant.url));
        if (!markedPaths.has(id)) {
          unique++;
          if (recentRequests.has(id)) matched++;
          if (successful.has(id)) responses++;
          markedPaths.set(id,{channel,feed});
          if (markedPaths.size > 512) markedPaths.delete(markedPaths.keys().next().value);
        }
      }
      const {codec,height} = entry.variant;
      bus.postMessage({state:'measurement', channel, feed, replaces:entry.stream.replaces,
        live, ads, unique, matched, responses, height, reason:info.reason, weak:info.weak,
        ...windowStats(body,info),
        historical:info.historical, adHint:info.adHint,
        codec:['avc1','avc3','hvc1','hev1','av01','vp09'].includes(codec) ? codec : 'other',
        maf:body.includes('twitch-maf-ad'), stitched:info.marked,
        mid:/\bMID[-_ ]?ROLL\b/i.test(body), pre:/\bPRE[-_ ]?ROLL\b/i.test(body),
        discontinuities:(body.match(/^#EXT-X-DISCONTINUITY\r?$/gm)||[]).length,
        prefetch:(body.match(/^#EXT-X-TWITCH-PREFETCH:/gm)||[]).length,
        sequence:Number(body.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m)?.[1] || 0)});
    }
    let enabled = false, favorite, limitedUntil = 0, attemptId = 0;
    function report(stream, fields) {
      if (observing) diagnostic({state:'probe',channel:stream.channel,feed:stream.feed,
        replaces:stream.replaces, ...fields});
    }
    function skipped(stream, outcome, until=0) {
      report(stream,{outcome,waitMs:Math.max(0,until-Date.now())});
    }
    // Keep only paths in this worker. A successful playlist alone cannot
    // establish that the decoder has received any replacement media.
    const mediaPaths = new Map();
    function track(stream, urls, clean) {
      for (const url of urls) {
        mediaPaths.set(key(url),{stream,clean,generation:stream.generation,session:stream.session});
        if (mediaPaths.size>512) mediaPaths.delete(mediaPaths.keys().next().value);
      }
    }
    function clearSearch(stream) {
      stream.generation++;
      stream.retained=stream.peer=stream.freshTails=stream.primaryTail=null;
      stream.round=0;
      stream.delivered = false;
      stream.session=null;
      stream.pending?.controller.abort();
      stream.pending = stream.backup = null;
      stream.active = false;
      stream.retryAt = stream.next = 0;
    }
    bus.addEventListener('message', ({ data }) => {
      if (typeof data?.observe === 'boolean' && data.observe !== observing) {
        observing=data.observe;
        observation++;
        recentRequests.clear();
        successful.clear();
        markedPaths.clear();
        for (const {stream} of variants.values()) {
          stream.freshTails?.clear();
          stream.primaryTail=null;
          for (const backup of [...(stream.retained || []),stream.backup,stream.peer]) {
            if (backup?.last) backup.last={choice:backup.last.choice};
          }
        }
      }
      if (typeof data?.favorite === 'string') favorite = candidates.find(c=>c[1]===data.favorite);
      if (typeof data?.enabled !== 'boolean' || enabled === data.enabled) return;
      enabled = data.enabled;
      if (!enabled) {
        mediaPaths.clear();
        for (const {stream} of variants.values()) {
          clearSearch(stream);
          stream.lastClean=null;
          stream.preferred = null;
          stream.incompatible = null;
          stream.state = '';
        }
      }
    });
    bus.postMessage({ state: 'ready' });

    const candidates = [
      ['web', 'embed'], ['web', 'frontpage'], ['web', 'channel_home_live'],
      ['android', 'autoplay'], ['ios', 'site'], ['web', 'picture-by-picture']
    ];

    function trusted(url) {
      return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
        (url.hostname.endsWith('.ttvnw.net') || url.hostname.endsWith('.playlist.live-video.net'));
    }

    function variantsOf(text, base) {
      const lines = text.split(/\r?\n/);
      const result = [];
      for (let i = 0; i < lines.length; i++) {
        const info = lines[i];
        if (!info.startsWith('#EXT-X-STREAM-INF:')) continue;
        const uri = lines[i + 1]?.trim();
        if (!uri || uri.startsWith('#')) continue;
        const url = new URL(uri, base);
        if (!trusted(url)) continue;
        const codec = info.match(/\bCODECS="([^".,]+)/i)?.[1]?.toLowerCase();
        const height = Number(info.match(/\bRESOLUTION=\d+x(\d+)/i)?.[1]);
        const fps = Number(info.match(/\bFRAME-RATE=([\d.]+)/i)?.[1] || 0);
        if (codec && height) result.push({ url, height, codec, fps });
      }
      return result;
    }

    // Query parameters used for low-latency reloads change between polls.
    const key = url => url.origin + url.pathname;
    function remember(url, channel, text) {
      if (/^#EXT-X-SESSION-KEY:/m.test(text)) return;
      // A picture-by-picture player can poll its own master for the same
      // channel. Keep one ephemeral identity across this master's qualities.
      const choices = variantsOf(text, url);
      const previous = new Set(choices.map(v=>variants.get(key(v.url))?.stream).filter(s=>s?.channel===channel));
      const stream = { channel, feed: crypto.randomUUID(), next: 0, retryAt: 0, active: false, state: '', generation: 0 };
      // The same media paths cannot be routed to two masters. Keep the
      // predecessor ID for the page, without exposing a signed URI.
      if (previous.size === 1) {
        const [old] = previous;
        stream.replaces = old.feed;
        stream.preferred = old.preferred;
        stream.incompatible = old.incompatible;
        stream.switched = old.switched;
        stream.offset = old.offset;
        clearSearch(old);
      }
      for (const variant of choices) {
        variants.set(key(variant.url), { stream, variant });
        if (variants.size > 80) variants.delete(variants.keys().next().value);
      }
    }

    const adPath = uri => /(?:^|\/)(?:stitched|adsquared|adsegment|ads?)\//i.test(uri.trim().split(/[?#]/)[0]);
    function inspect(text) {
      if (!text.startsWith('#EXTM3U') || /^#EXT-X-(?:ENDLIST|PLAYLIST-TYPE:VOD|KEY:|SESSION-KEY:|SKIP:)/m.test(text)) return null;
      const markers = [...text.matchAll(/^#EXT-X-DATERANGE:.*(?:CLASS="twitch-stitched-ad"|ID="stitched-ad-)|^#EXT-X-CUE-OUT\b/gm)];
      const marked = markers.length > 0;
      const segments = [];
      let weak=0, lastAd=-1, reason='';
      for (const match of text.matchAll(/^#EXTINF:[\d.]+,([^\r\n]*)\r?\n(?:#[^\r\n]*\r?\n)*([^\r\n#][^\r\n]*)/gm)) {
        const title = match[1].trim(), uri = match[2].trim();
        const known = /^(?:Amazon|DoubleClick|Adform|DCM)(?:\||$)/i.test(title);
        const uncertain = !known && /^[\w .-]+\|\d+/.test(title);
        if (uncertain) weak++;
        const ad = known ? 'title' : adPath(uri) ? 'path' : uncertain && marked ? 'corroborated' : '';
        if (ad) {
          lastAd = match.index;
          reason = ad;
        }
        const ms=Math.round(Number(match[0].slice(8,match[0].indexOf(',')))*1000);
        segments.push({uri,ad,ms:Number.isSafeInteger(ms) ? ms : 0,live:!ad && /^live$/i.test(title)});
      }
      if (!segments.length) return null;
      const adHint = [...text.matchAll(/^#EXT-X-TWITCH-PREFETCH:(.*)$/gm)].some(m=>adPath(m[1]));
      const tailLive = segments.length >= 2 && segments.slice(-2).every(s=>s.live);
      const historical = lastAd >= 0 && tailLive && !adHint && (!marked || markers.at(-1).index < lastAd);
      return {
        segments, marked, weak, adHint, historical, tailLive,
        reason:reason || (marked ? 'marker' : adHint ? 'prefetch' : weak ? 'weak' : ''),
        dirty:lastAd >= 0 || marked || adHint,
        allLive:segments.every(s=>s.live), live:segments.at(-1).live,
        mapped: /^#EXT-X-MAP:/m.test(text)
      };
    }

    // Use only playlist tags for explicit roll types. Three ad segments
    // without a roll marker are suggestive, never proof of a preroll.
    function windowStats(body,info) {
      const seq=body.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m);
      const liveSeq=body.match(/^#EXT-X-TWITCH-LIVE-SEQUENCE:(\d+)/m);
      const tags=body.match(/^#EXT-X-(?:DATERANGE:.*(?:twitch-stitched-ad|stitched-ad-)|CUE-OUT\b).*$/gm)||[];
      const pre=tags.some(s=>/\bPRE[-_ ]?ROLL\b/i.test(s));
      const mid=tags.some(s=>/\bMID[-_ ]?ROLL\b/i.test(s));
      const segments=info.segments;
      return {seq:seq ? Number(seq[1]) : null,liveSeq:liveSeq ? Number(liveSeq[1]) : null,
        roll:pre && mid ? 'mixed' : pre ? 'preroll' : mid ? 'midroll' :
          segments.every(s=>s.ad) ? 'unmarkedAdOnly' : 'unknown',
        stitched:info.marked,cueOut:tags.some(t=>t.startsWith('#EXT-X-CUE-OUT')),
        dateRange:tags.some(t=>t.startsWith('#EXT-X-DATERANGE')),adHint:info.adHint,
        historical:info.historical,discontinuities:(body.match(/^#EXT-X-DISCONTINUITY\r?$/gm)||[]).length,
        windowMs:segments.reduce((n,s)=>n+s.ms,0),adMs:segments.reduce((n,s)=>n+(s.ad?s.ms:0),0),
        durationsMs:segments.slice(-128).map(s=>s.ms),segmentCount:segments.length};
    }

    function compareWindow(stream,backup,choice,body,result,trace) {
      if (!observing) {
        backup.last={choice};
        return;
      }
      const stats=windowStats(body,result);
      Object.assign(trace,stats);
      // Compare paths inside the worker only. Ads can append while the
      // media sequence stays fixed, or rotate with identical counts.
      const paths=result.segments.slice(-128).map(s=>key(new URL(s.uri,choice.url)));
      const tail=paths.at(-1);
      if (stream.freshTails && trace.ads) {
        const previous=stream.freshTails.get(backup.source);
        if (previous) trace.sameAsLastFresh=previous===tail;
        if (trace.method==='fresh') stream.freshTails.set(backup.source,tail);
        if (stream.primaryTail) trace.sameAsPrimary=stream.primaryTail===tail;
      }
      const last=backup.last;
      if (last?.paths && last.choice===choice) {
        trace.newSegments=paths.filter(path=>!last.paths.has(path)).length;
        trace.elapsedSinceCheckMs=Date.now()-last.at;
      }
      trace.progress=!last?.paths ? 'first' : last.choice!==choice ? 'renditionChanged' :
        last.ads && result.allLive && !result.dirty ? 'cleared' :
        stats.seq!=null && last.seq!=null && stats.seq<last.seq ? 'rollback' :
        stats.seq!=null && last.seq!=null && stats.seq>last.seq ? 'advanced' :
        tail!==last.tail ? 'newTail' : trace.newSegments || trace.ads!==last.ads || trace.live!==last.live ||
          stats.windowMs!==last.windowMs ? 'changed' : 'unchanged';
      backup.last={choice,seq:stats.seq,tail,ads:trace.ads,live:trace.live,
        paths:new Set(paths),at:Date.now(),windowMs:stats.windowMs};
    }

    function cleanHints(body, info) {
      // A client-side ad cue can sit on a perfectly playable live feed.
      // Remove only its own metadata. Keep all published segments, clocks,
      // discontinuities and unrelated date ranges, including twitch-trigger.
      if (info.allLive) {
        body = body.replace(/^#EXT-X-DATERANGE:(?=(?:.*?,)?CLASS="twitch-maf-ad"(?:,|\r?$)).*(?:\r?\n|$)/gm, '');
      }
      // A prefetch after a new discontinuity has no EXTINF title yet.
      // Wait for the next poll to classify it instead of fetching blindly.
      if (!body.includes('#EXT-X-TWITCH-PREFETCH:')) return body;
      if (info.adHint) body = body.replace(/^#EXT-X-TWITCH-PREFETCH:(.*)(?:\r?\n|$)/gm,
        (line, uri) => adPath(uri) ? '' : line);
      const edge = body.lastIndexOf('\n#EXT-X-DISCONTINUITY\n');
      const crlf = body.lastIndexOf('\n#EXT-X-DISCONTINUITY\r\n');
      const boundary = Math.max(edge, crlf);
      if (boundary <= body.lastIndexOf('\n#EXTINF:')) return body;
      return body.slice(0, boundary) + body.slice(boundary).replace(/^#EXT-X-TWITCH-PREFETCH:.*(?:\r?\n|$)/gm, '');
    }

    async function read(url, signal, trace, extra) {
      const start=Date.now(), stage=trace.stage;
      trace.http=0;
      try {
        return await request(url,signal,trace,extra);
      } finally {
        trace[stage+'Ms']=Date.now()-start;
      }
    }

    function rateLimit(response) {
      const value = response.headers.get('Retry-After');
      const ms = Number.isFinite(Number(value)) ? Number(value)*1000 : Date.parse(value)-Date.now();
      limitedUntil = Math.max(limitedUntil, Date.now()+Math.max(20000,ms || 0));
    }

    async function request(url, signal, trace, extra) {
      const response = await original(url.href, {
        ...extra, signal, credentials: 'omit', redirect: 'error',
        referrerPolicy: 'no-referrer', cache: 'no-store'
      });
      trace.http=response.status;
      if (!response.ok) {
        const error = Error('Unavailable');
        error.status = response.status;
        if (response.status === 429) rateLimit(response);
        throw error;
      }
      return response.text();
    }

    async function master(channel, [platform, playerType], signal, trace) {
      // Public web client identifier and the PlaybackAccessToken operation ID.
      // Only signed-out requests. Never collect headers from the page.
      const data = JSON.parse(await read(new URL('https://gql.twitch.tv/gql'), signal, trace, {
        method: 'POST',
        headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko' },
        body: JSON.stringify({
          operationName: 'PlaybackAccessToken',
          variables: { isLive: true, login: channel, isVod: false, vodID: '', platform, playerType },
          extensions: { persistedQuery: { version: 1, sha256Hash:
            'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9' } }
        })
      }));
      trace.graphqlErrors=Array.isArray(data?.errors) ? data.errors.length : 0;
      const token = (data?.data || data)?.streamPlaybackAccessToken;
      if (!token?.signature || !token.value) { trace.outcome='noGrant'; return []; }
      trace.stage='master';
      const url = new URL('https://usher.ttvnw.net/api/v2/channel/hls/' + channel + '.m3u8');
      url.search = new URLSearchParams({
        allow_source: 'true', fast_bread: 'true', playlist_include_framerate: 'true',
        player: 'twitchweb', supported_codecs: 'avc1', p: String(Math.floor(Math.random() * 1e7)),
        sig: token.signature, token: token.value
      });
      const playlist = await read(url, signal, trace);
      if (/^#EXT-X-SESSION-KEY:/m.test(playlist)) { trace.outcome='protected'; return []; }
      return variantsOf(playlist, url);
    }

    function announce({stream, variant}, state, source = '', height = 0) {
      const now = Date.now();
      if (state === 'live' && stream.state === state && stream.inputHeight === variant.height &&
          now - stream.lastAnnouncement < 4000) return;
      stream.lastAnnouncement = now;
      stream.inputHeight = variant.height;
      stream.state = state;
      bus.postMessage({ state, channel: stream.channel, feed: stream.feed, replaces:stream.replaces,
        inputHeight: variant.height, source, height, delivered:state==='swapped' && !!stream.delivered });
    }

    function compatible(choices, variant) {
      const score = v => Math.abs(v.height - variant.height) + Math.abs(v.fps - variant.fps);
      return choices.filter(v => v.codec === variant.codec && v.height <= variant.height)
        .sort((a, b) => score(a) - score(b))[0];
    }

    // The same live segment can be numbered 5625 on the embed feed but 18
    // after a preroll on the page feed. IVS stops fetching if the window
    // suddenly goes backwards. Keep the numbering of the first live feed.
    function align(stream, body, swapping) {
      const media = Number(body.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/m)?.[1]);
      const live = Number(body.match(/^#EXT-X-TWITCH-LIVE-SEQUENCE:(\d+)\s*$/m)?.[1]);
      if (!Number.isSafeInteger(media) || !Number.isSafeInteger(live) ||
          /^#EXT-X-(?:KEY|SKIP):/m.test(body)) return body;
      if (swapping) stream.switched = true;
      if (!stream.switched || stream.offset == null) stream.offset = media - live;
      const mapped = live + stream.offset;
      if (!Number.isSafeInteger(mapped) || mapped === media || mapped < 0) return body;
      return body.replace(/^#EXT-X-MEDIA-SEQUENCE:\d+/m, '#EXT-X-MEDIA-SEQUENCE:' + mapped);
    }

    async function cleanMedia(backup, variant, stream, signal, trace) {
      if (trace.outcome) return;
      trace.stage='variant';
      trace.variants=backup.choices.length;
      trace.matching=backup.choices.filter(v=>v.codec===variant.codec).length;
      if (!backup.choices.length) { trace.outcome ||= 'emptyMaster'; return; }
      const choice = compatible(backup.choices, variant);
      if (!choice) {
        trace.outcome=backup.choices.some(v=>v.codec===variant.codec) ? 'height' : 'codec';
        if (observing) {
          const sameCodec = backup.choices.some(v=>v.codec===variant.codec);
          diagnostic({state:'incompatible',channel:stream.channel,feed:stream.feed,source:backup.source,sameCodec});
        }
        return;
      }
      trace.stage='media';
      trace.height=choice.height;
      let body = await read(choice.url, signal, trace);
      trace.stage='validation';
      const result = inspect(body);
      if (!result) {
        trace.outcome=/^#EXT-X-(?:KEY|SESSION-KEY):/m.test(body) ? 'protected' : 'invalidMedia';
        return;
      }
      trace.live=result.segments.filter(s=>s.live).length;
      trace.ads=result.segments.filter(s=>s.ad).length;
      trace.reason=result.reason;
      compareWindow(stream,backup,choice,body,result,trace);
      // A speculative ad after a discontinuity is stripped by cleanHints.
      // Never use a mixed playlist, even when its newest segment is live.
      const deferred=result.allLive && !result.marked && result.adHint &&
        body.lastIndexOf('\n#EXT-X-DISCONTINUITY')>body.lastIndexOf('\n#EXTINF:');
      if (result.dirty && !deferred) trace.outcome='adEvidence';
      else if (result.weak) trace.outcome='weak';
      else if (!result.allLive) trace.outcome='unclassified';
      else if (stream.mapped != null && stream.mapped !== result.mapped) trace.outcome='container';
      if (trace.outcome) return;
      body = cleanHints(body, result);
      if (/^#EXT-X-(?:KEY|SKIP|PART|PRELOAD-HINT|RENDITION-REPORT|SESSION-KEY):/m.test(body) ||
          /^#(?!EXT-X-MAP:).*?\bURI=/m.test(body)) { trace.outcome='unsupported'; return; }
      // The IVS client resolves relative references against the *original* URL.
      const absolute = uri => {
        const url = new URL(uri, choice.url);
        if (!trusted(url)) { trace.outcome='untrusted'; throw Error('Unexpected CDN'); }
        return url.href;
      };
      const text = body.replace(/^(#EXT-X-TWITCH-PREFETCH:)?([^#\s][^\r\n]*)/gm,
        (_, tag, uri) => (tag || '') + absolute(uri))
        .replace(/^(#EXT-X-MAP:.*?\bURI=")([^"]+)"/gm, (_, prefix, uri) => prefix + absolute(uri) + '"');
      return { text, height: choice.height, source: backup.source,
        urls:result.segments.map(s=>new URL(s.uri,choice.url)) };
    }

    async function attempt(stream, variant, candidate, cached, signal, timeout, method=cached ? 'active' : 'fresh') {
      const controller=new AbortController();
      const started=Date.now(), id=++attemptId, session=observation;
      const trace={id,sessionId:cached?.id ?? id,ageMs:cached ? started-cached.created : 0,
        round:stream.round || 0,peerAgeMs:cached?.peerAgeMs,method,source:candidate[1],cached:!!cached,input:variant.height,
        stage:cached ? 'media' : 'grant',timeout};
      report(stream,{...trace,outcome:'started'});
      const abort=()=>controller.abort();
      signal.addEventListener('abort',abort,{once:true});
      const timer=setTimeout(()=>{ trace.outcome='timeout'; abort(); },timeout);
      try {
        if (Date.now()<limitedUntil) { trace.outcome='limited'; return; }
        const backup=cached || {candidate,source:candidate[1],id,created:started,
          choices:await master(stream.channel,candidate,controller.signal,trace)};
        if (controller.signal.aborted) return;
        backup.id ??= id;
        const result=await cleanMedia(backup,variant,stream,controller.signal,trace);
        if (controller.signal.aborted) return;
        if (result) {
          trace.outcome='clean';
          result.sessionId=backup.id;
          result.method=method;
        }
        return {backup,result,outcome:trace.outcome};
      } catch (error) {
        if (error.status) trace.http=error.status;
        trace.outcome ||= error.status===429 ? 'rateLimit' : error.status ? 'http' :
          error.name==='SyntaxError' ? 'invalidResponse' : 'network';
      } finally {
        signal.removeEventListener('abort',abort);
        clearTimeout(timer);
        if (signal.aborted && !['timeout','rateLimit'].includes(trace.outcome)) trace.outcome='cancelled';
        if (session===observation) report(stream,{...trace,ms:Date.now()-started,
          waitMs:Math.max(0,limitedUntil-Date.now())});
      }
    }

    // Compare one retained session with a fresh grant per retry round.
    // Keep the first two ad-bearing sessions so each is sampled often
    // enough to observe progression. Never reuse a playlist body.
    function retryPlan(stream,variant) {
      stream.round++;
      const now=Date.now();
      stream.retained=stream.retained.filter(b=>now-b.created<150000 && b.checks<9 &&
        compatible(b.choices,variant)===b.last.choice);
      const old=stream.retained[0];
      const fresh=stream.order[stream.freshIndex%stream.order.length];
      // A second player in the same worker may stop polling during a
      // break. Only recheck its previously live, same-channel rendition.
      if (stream.round%3===1) {
        let peerReason='notInWorker';
        for (const {stream:other,variant:choice} of variants.values()) {
          if (other===stream || other.channel!==stream.channel) continue;
          if (peerReason==='notInWorker') peerReason='notVerified';
          if (other.lastClean?.choice!==choice) continue;
          if (now-other.lastClean.at>90000) { peerReason='expired'; continue; }
          if (choice.height>=variant.height) { peerReason='height'; continue; }
          if (choice.codec!==variant.codec) { peerReason='codec'; continue; }
          if (other.mapped!==stream.mapped) { peerReason='container'; continue; }
          const candidate=['web','secondary'];
          if (stream.peer?.choices[0]!==choice) {
            stream.peer={candidate,source:'secondary',choices:[choice],created:other.lastClean.at};
          }
          const peer=stream.peer;
          peer.peerAgeMs=now-other.lastClean.at;
          return [{candidate,cached:peer,method:'secondary'},{candidate:fresh}];
        }
        report(stream,{outcome:'noEligiblePeer',peerReason,round:stream.round});
      }
      if (!old) return [{candidate:fresh},{candidate:stream.order[(stream.freshIndex+1)%stream.order.length]}];
      stream.retained.push(stream.retained.shift());
      old.checks++;
      // Occasionally test the next smaller compatible rendition of the
      // same master instead of requesting another grant.
      const lower=compatible(old.choices.filter(c=>c.height<old.last.choice.height),variant);
      const alternative=stream.round%4===0 && lower ?
        {candidate:old.candidate,cached:{...old,choices:[lower]},method:'lower'} : {candidate:fresh};
      return [{candidate:old.candidate,cached:old,method:'retained'},alternative];
    }

    // Give the first profile a short head start. A rejection or a slow
    // response opens a second slot. Only a verified media playlist wins.
    function search(stream, variant, signal, limit, deadline) {
      return new Promise(resolve => {
        const plan=stream.next>=candidates.length ? retryPlan(stream,variant) : null;
        const running = new Set();
        let finished = false, started = 0, slots = 1, best, grace;
        const cancel = () => finish();
        const expand = setTimeout(() => { slots = 2; pump(); }, 400);
        function finish(winner) {
          if (finished) return;
          finished = true;
          clearTimeout(expand);
          clearTimeout(grace);
          signal.removeEventListener('abort', cancel);
          for (const controller of running) controller.abort();
          resolve(winner);
        }
        async function probe({candidate,cached,method='fresh'}) {
          const controller = new AbortController();
          running.add(controller);
          try {
            const probeResult=await attempt(stream,variant,candidate,cached,controller.signal,cached ? 1100 : 1600,method);
            if (finished || controller.signal.aborted) return;
            if (Date.now()<limitedUntil) { finish(best); return; }
            if (method==='retained' && probeResult?.outcome!=='adEvidence')
              stream.retained=stream.retained.filter(b=>b!==cached);
            if (!probeResult) return;
            const {backup,result}=probeResult, {choices}=backup;
            if (method==='fresh' && probeResult.outcome==='adEvidence' && stream.retained.length<2 &&
                !stream.retained.some(b=>b.source===backup.source)) {
              backup.checks=0;
              stream.retained.push(backup);
            }
            // Every profile requests AVC. Once the server confirms AVC-only
            // output, stop repeating that negotiation for HEVC on this master.
            if (!finished && !controller.signal.aborted && !result &&
                ['hvc1','hev1'].includes(variant.codec) && choices.length &&
                choices.every(v=>v.codec==='avc1')) {
              stream.incompatible = {codec:variant.codec, until:Date.now()+45000};
              stream.retryAt = 0;
              finish(best);
              return;
            }
            if (result && !controller.signal.aborted) {
              if (!best || result.height > best.result.height) best = {backup, result};
              // A low-resolution session may answer a little sooner. Give
              // the other in-flight probe a chance without issuing more.
              if (result.height === variant.height || deadline - Date.now() < 170) finish(best);
              else grace ??= setTimeout(() => finish(best), 140);
            }
          } finally {
            running.delete(controller);
            slots = 2;
            pump();
          }
        }
        function pump() {
          if (finished) return;
          while (!best && started < limit && running.size < slots) {
            const job=plan ? plan[started] : {candidate:stream.order[stream.next]};
            if (plan && !job.cached) stream.freshIndex++;
            started++;
            stream.next++;
            probe(job);
          }
          if (!running.size) finish(best);
        }
        signal.addEventListener('abort', cancel, {once:true});
        pump();
      });
    }

    async function findClean(stream, variant, signal, deadline, cachedOnly) {
      if (Date.now()<limitedUntil) return skipped(stream,'limited',limitedUntil);
      if (stream.backup) {
        const cached=stream.backup;
        const hit=await attempt(stream,variant,cached.candidate,cached,signal,1100);
        if (signal.aborted) return;
        if (hit?.result) return hit.result;
        stream.preferred = stream.backup = null;
        stream.delivered=false;
        stream.retryAt=0;
      }
      if (cachedOnly) return skipped(stream,'historical');
      if (Date.now()<limitedUntil) return skipped(stream,'limited',limitedUntil);
      if (Date.now()<stream.retryAt) return skipped(stream,'cooldown',stream.retryAt);
      if (signal.aborted) return;
      // Rotate pairs after the initial pass. Polls drive retries, so a
      // closed player never generates background traffic.
      const remaining = candidates.length - stream.next;
      stream.retryAt = Date.now()+3000;
      const winner = await search(stream, variant, signal, remaining > 0 ? remaining : 2, deadline);
      if (signal.aborted || !enabled || !stream.active) return;
      if (winner) {
        stream.session=null;
        stream.delivered=false;
        stream.backup = winner.backup;
        stream.peer=null;
        stream.retained=[];
        stream.preferred = winner.backup.source!=='secondary' && winner.result.height === variant.height ? winner.backup.candidate : null;
        // A working session may turn dirty on the very next poll. Spend
        // the unused portion of this rotation immediately if that happens.
        stream.retryAt = 0;
        return winner.result;
      }
      if (stream.next >= candidates.length) {
        stream.retryAt=Date.now()+(stream.next<12 ? 6000 : 10000);
      }
      skipped(stream,'exhausted',Math.max(stream.retryAt,limitedUntil));
    }

    // IVS can cancel one rendition as it changes quality. Keep a shared
    // search alive while another poll still needs it, with its own deadline.
    async function replacementFor(stream, variant, signal, cachedOnly) {
      if (!stream.pending) {
        const task = stream.pending = {variant, controller:new AbortController(), users:0};
        const timer = setTimeout(() => task.controller.abort(), 2300);
        task.result = findClean(stream, variant, task.controller.signal, Date.now() + 2300, cachedOnly)
          .finally(() => {
            clearTimeout(timer);
            if (stream.pending === task) stream.pending = null;
          });
      }
      const task = stream.pending;
      if (task.users) skipped(stream,'shared');
      task.users++;
      let cancel;
      const cancelled = new Promise(resolve => { cancel = () => resolve(); });
      signal.addEventListener('abort', cancel, {once:true});
      try {
        const result = await Promise.race([task.result, cancelled]);
        if (signal.aborted || task.controller.signal.aborted || !result) return;
        if (variant === task.variant) return result;
        if (stream.backup) return (await attempt(stream,variant,stream.backup.candidate,stream.backup,signal,1100))?.result;
      } finally {
        signal.removeEventListener('abort', cancel);
        if (!--task.users && stream.pending === task) {
          task.controller.abort();
          stream.pending = null;
          if (stream.next < candidates.length) stream.retryAt = 0;
        }
      }
    }

    async function processMedia(entry, text, info, requestSignal) {
      const { stream, variant } = entry;
      if (!info || requestSignal?.aborted) {
        if (enabled) skipped(stream,info ? 'aborted' : 'invalidPrimary');
        return;
      }
      // Once a replacement establishes a numbering offset, IVS must see that
      // timeline even on a failed backup, a mixed tail or a mid-break disable.
      // Without both sequence tags align() leaves the playlist untouched.
      if (!enabled) return align(stream, text, false);
      // A speculative ad URI over clean media can be removed without
      // disturbing playback. Keep an established replacement until the
      // whole window clears, but never start a search for old media.
      if (info.historical && !stream.backup) {
        if (stream.active) clearSearch(stream);
        announce(entry, 'live');
        return align(stream, cleanHints(text, info), false);
      }
      if (!info.dirty || (info.allLive && info.adHint && !info.marked)) {
        stream.mapped = info.mapped;
        if (info.allLive && !info.dirty && !info.weak) stream.lastClean={choice:variant,at:Date.now()};
        if (stream.active) clearSearch(stream);
        announce(entry, 'live');
        return align(stream, cleanHints(text, info), false);
      }
      if (!stream.active) {
        stream.active = true;
        stream.retained=[];
        stream.freshTails=new Map();
        stream.freshIndex=0;
        stream.round=0;
        // Retain only the profile name across breaks in this master.
        // Always request a fresh grant and verify the new media.
        stream.preferred ||= favorite;
        stream.order = stream.preferred ?
          [stream.preferred, ...candidates.filter(c => c !== stream.preferred)] : candidates;
        // Permit a speculative recording lookup only for an actual ad edge.
        announce(entry, 'search', '', info.tailLive ? 0 : variant.height);
      }
      const controller = new AbortController();
      if (observing) {
        try { stream.primaryTail=key(new URL(info.segments.at(-1).uri,variant.url)); }
        catch { stream.primaryTail=null; }
      }
      const generation = stream.generation;
      const abort = () => { skipped(stream,'aborted'); controller.abort(); };
      requestSignal?.addEventListener('abort', abort, { once: true });
      const timeout = setTimeout(()=>{ skipped(stream,'deadline'); controller.abort(); }, 2300);
      try {
        const incompatible = stream.incompatible?.codec === variant.codec && Date.now() < stream.incompatible.until;
        if (incompatible) skipped(stream,'codecCooldown',stream.incompatible.until);
        const replacement = !incompatible && await replacementFor(stream, variant, controller.signal, info.historical);
        if (!enabled || !stream.active || generation !== stream.generation || requestSignal?.aborted) return;
        if (replacement) {
          stream.session ||= {};
          track(stream,replacement.urls,true);
          if (stream.state!=='swapped' || stream.chosenId!==replacement.sessionId) {
            stream.chosenId=replacement.sessionId;
            report(stream,{outcome:'selected',sessionId:replacement.sessionId,method:replacement.method,
              source:replacement.source,height:replacement.height,round:stream.round});
          }
          announce(entry, 'swapped', replacement.source, replacement.height);
          return align(stream, replacement.text, true);
        }
      } catch { skipped(stream,'internal'); }
      finally {
        clearTimeout(timeout);
        requestSignal?.removeEventListener('abort', abort);
      }
      if (enabled && stream.active && generation === stream.generation && !requestSignal?.aborted) {
        stream.delivered=false;
        stream.session=null;
        track(stream,info.segments.filter(s=>s.ad).map(s=>new URL(s.uri,variant.url)),false);
        announce(entry, info.tailLive ? 'live' : 'covered', '', variant.height);
        return align(stream, cleanHints(text, info), false);
      }
    }

    self.fetch = async function (input, init) {
      const epoch = observation;
      let measured;
      if (observing) {
        try {
          const url=new URL(input instanceof Request ? input.url : input,self.location.href);
          if (trusted(url) && !url.pathname.endsWith('.m3u8')) {
            measured = url;
            recordPath(url,recentRequests,'matched');
          }
        } catch { /* Never change the player's request on a measurement error. */ }
      }
      let segment;
      if (mediaPaths.size) {
        try { segment=mediaPaths.get(key(new URL(input instanceof Request ? input.url : input,self.location.href))); }
        catch { /* pass through */ }
      }
      let response;
      try { response=await original(input,init); }
      catch (error) {
        if (segment?.clean && segment.session && segment.stream.session===segment.session) {
          segment.stream.delivered=false;
          if (observing && epoch===observation) report(segment.stream,{outcome:'segmentError'});
        }
        throw error;
      }
      if (segment && enabled && segment.generation===segment.stream.generation) {
        const {stream,clean}=segment;
        if (clean && stream.session && stream.session===segment.session && stream.state==='swapped') {
          stream.delivered=response.ok && response.status!==204;
          if (response.status===429) rateLimit(response);
          if (epoch===observation) report(stream,{outcome:'segment',http:response.status,
            sessionId:stream.backup?.id,source:stream.backup?.source,waitMs:Math.max(0,limitedUntil-Date.now())});
          // A playable playlist can still point to forbidden or expired media.
          if ([401,403,404,410,429].includes(response.status)) {
            stream.session=stream.backup=stream.preferred=null;
          }
        }
        if (!clean) stream.delivered=false;
      }
      if (!response.ok) {
        if (observing) {
          try {
            const entry=variants.get(key(new URL(input instanceof Request ? input.url : input,self.location.href)));
            if (entry) report(entry.stream,{outcome:'primaryHttp',http:response.status});
          } catch { /* preserve the original response */ }
        }
        return response;
      }
      try {
        if (measured && observing && observation === epoch && response.status !== 204)
          recordPath(measured,successful,'segmentResponse');
        const url = new URL(input instanceof Request ? input.url : input, self.location.href);
        if (!trusted(url)) return response;
        const channel = url.hostname === 'usher.ttvnw.net' &&
          url.pathname.match(/^\/api\/(?:v2\/)?channel\/hls\/([a-z0-9_]+)\.m3u8$/i)?.[1];
        if (channel) {
          remember(url, channel.toLowerCase(), await response.clone().text());
          return response;
        }
        const entry = variants.get(key(url));
        if (!entry || (!enabled && !entry.stream.switched)) return response;
        const body = await response.clone().text();
        const info = inspect(body);
        if (observing && info) {
          try { measure(entry,body,info); } catch { /* Malformed diagnostic sample. */ }
        }
        const result = await processMedia(entry, body, info, init?.signal || input?.signal);
        if (!result || result === body) return response;
        const headers = new Headers(response.headers);
        for (const name of ['content-length', 'content-encoding', 'etag']) headers.delete(name);
        const changed = new Response(result, { status: response.status, headers });
        Object.defineProperty(changed, 'url', { value: response.url });
        // A clean replacement may also lack the cue. Count only edits to
        // the original live response, after its replacement body is built.
        if (observing && body.includes('twitch-maf-ad') && !result.includes('twitch-maf-ad') &&
            info.allLive && !info.marked) {
          diagnostic({state:'cueFiltered',channel:entry.stream.channel,feed:entry.stream.feed});
        }
        return changed;
      } catch { return response; }
    };
  }

  // Only wrap the small, single-import IVS worker bootstrap observed on Twitch.
  // Blob bytes, unrelated workers, and Twitch's own script URL are untouched.
  const name = 'freedomttv-' + crypto.randomUUID();
  const bus = new BroadcastChannel(name);
  let enabled = false;
  let observe = false, favorite = '';
  bus.onmessage = ({ data }) => {
    if (data?.state === 'ready') bus.postMessage({ enabled, observe, favorite });
    window.dispatchEvent(new CustomEvent('fttv-status', { detail: data }));
  };
  window.addEventListener('fttv-observe', event => {
    observe = event.detail === true;
    bus.postMessage({observe});
  });
  window.addEventListener('fttv-favorite', event => {
    if (typeof event.detail !== 'string' || event.detail.length>32) return;
    favorite=event.detail;
    bus.postMessage({favorite});
  });
  window.addEventListener('fttv-enable', event => {
    enabled = event.detail === true;
    bus.postMessage({ enabled });
  });
  const prefix = '(' + installPlayer.toString() + ')(new BroadcastChannel(' + JSON.stringify(name) + '));\n';
  const ivs = /^\s*importScripts\(\s*['"]https:\/\/assets\.twitch\.tv\/assets\/amazon-ivs-wasmworker[\w.-]*\.js['"]\s*\);?\s*$/;
  window.Blob = new Proxy(Blob, {
    construct(target, args, ctor) {
      const parts = args[0];
      if (Array.isArray(parts) && parts.length === 1 && typeof parts[0] === 'string' && ivs.test(parts[0])) {
        args[0] = [prefix, parts[0]];
      }
      return Reflect.construct(target, args, ctor);
    }
  });
  window.dispatchEvent(new Event('fttv-ready'));
})();
