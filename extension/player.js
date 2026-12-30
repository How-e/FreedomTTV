(() => {
  'use strict';

  // This function also runs inside Twitch's IVS worker. Keep it self-contained.
  function installPlayer(bus) {
    const original = self.fetch.bind(self);
    const variants = new Map();
    // Diagnostics are opt-in. Paths are compared only inside this worker
    // and discarded when observation ends. Only aggregate counts leave it.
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
        historical:info.historical, adHint:info.adHint,
        codec:['avc1','avc3','hvc1','hev1','av01','vp09'].includes(codec) ? codec : 'other',
        maf:body.includes('twitch-maf-ad'), stitched:info.marked,
        mid:/\bMID[-_ ]?ROLL\b/i.test(body), pre:/\bPRE[-_ ]?ROLL\b/i.test(body),
        discontinuities:(body.match(/^#EXT-X-DISCONTINUITY\r?$/gm)||[]).length,
        prefetch:(body.match(/^#EXT-X-TWITCH-PREFETCH:/gm)||[]).length,
        sequence:Number(body.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m)?.[1] || 0)});
    }
    let enabled = false;
    function clearSearch(stream) {
      stream.generation++;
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
      }
      if (typeof data?.enabled !== 'boolean' || enabled === data.enabled) return;
      enabled = data.enabled;
      if (!enabled) {
        for (const {stream} of variants.values()) {
          clearSearch(stream);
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
        stream.limitedUntil = old.limitedUntil;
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
        segments.push({uri,ad,live:!ad && /^live$/i.test(title)});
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

    async function read(url, signal, extra) {
      const response = await original(url.href, {
        ...extra, signal, credentials: 'omit', redirect: 'error',
        referrerPolicy: 'no-referrer', cache: 'no-store'
      });
      if (!response.ok) {
        const error = Error('Unavailable');
        error.status = response.status;
        throw error;
      }
      return response.text();
    }

    async function master(channel, [platform, playerType], signal) {
      // Public web client identifier and the PlaybackAccessToken operation ID.
      // Only signed-out requests. Never collect headers from the page.
      const data = JSON.parse(await read(new URL('https://gql.twitch.tv/gql'), signal, {
        method: 'POST',
        headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko' },
        body: JSON.stringify({
          operationName: 'PlaybackAccessToken',
          variables: { isLive: true, login: channel, isVod: false, vodID: '', platform, playerType },
          extensions: { persistedQuery: { version: 1, sha256Hash:
            'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9' } }
        })
      }));
      const token = (data.data || data).streamPlaybackAccessToken;
      if (!token?.signature || !token.value) throw Error('No playback grant');
      const url = new URL('https://usher.ttvnw.net/api/v2/channel/hls/' + channel + '.m3u8');
      url.search = new URLSearchParams({
        allow_source: 'true', fast_bread: 'true', playlist_include_framerate: 'true',
        player: 'twitchweb', supported_codecs: 'avc1', p: String(Math.floor(Math.random() * 1e7)),
        sig: token.signature, token: token.value
      });
      const playlist = await read(url, signal);
      if (/^#EXT-X-SESSION-KEY:/m.test(playlist)) return [];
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
        inputHeight: variant.height, source, height });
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

    async function cleanMedia(backup, variant, stream, signal) {
      const choice = compatible(backup.choices, variant);
      if (!choice) {
        if (observing && backup.choices.length) {
          const sameCodec = backup.choices.some(v=>v.codec===variant.codec);
          diagnostic({state:'incompatible',channel:stream.channel,feed:stream.feed,source:backup.source,sameCodec});
        }
        return;
      }
      let body = await read(choice.url, signal);
      const result = inspect(body);
      if (!result?.live || result.dirty || result.weak || (stream.mapped != null && stream.mapped !== result.mapped)) return;
      body = cleanHints(body, result);
      if (/^#EXT-X-(?:KEY|SKIP|PART|PRELOAD-HINT|RENDITION-REPORT|SESSION-KEY):/m.test(body) ||
          /^#(?!EXT-X-MAP:).*?\bURI=/m.test(body)) return;
      // The IVS client resolves relative references against the *original* URL.
      const absolute = uri => {
        const url = new URL(uri, choice.url);
        if (!trusted(url)) throw Error('Unexpected CDN');
        return url.href;
      };
      const text = body.replace(/^(#EXT-X-TWITCH-PREFETCH:)?([^#\s][^\r\n]*)/gm,
        (_, tag, uri) => (tag || '') + absolute(uri))
        .replace(/^(#EXT-X-MAP:.*?\bURI=")([^"]+)"/gm, (_, prefix, uri) => prefix + absolute(uri) + '"');
      return { text, height: choice.height, source: backup.source };
    }

    // Give the first profile a short head start. A rejection or a slow
    // response opens a second slot. Only a verified media playlist wins.
    function search(stream, variant, signal, limit, deadline) {
      return new Promise(resolve => {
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
        async function probe(candidate) {
          const controller = new AbortController();
          running.add(controller);
          const timer = setTimeout(() => controller.abort(), 1100);
          try {
            const choices = await master(stream.channel, candidate, controller.signal);
            if (controller.signal.aborted) return;
            const backup = { choices, source: candidate[1], candidate };
            const result = await cleanMedia(backup, variant, stream, controller.signal);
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
          } catch (error) {
            if (!finished && error.status === 429) {
              stream.limitedUntil = Date.now() + 20000;
              finish(best);
            }
          } finally {
            clearTimeout(timer);
            running.delete(controller);
            slots = 2;
            pump();
          }
        }
        function pump() {
          if (finished) return;
          while (!best && started < limit && running.size < slots) {
            started++;
            probe(stream.order[stream.next++ % stream.order.length]);
          }
          if (!running.size) finish(best);
        }
        signal.addEventListener('abort', cancel, {once:true});
        pump();
      });
    }

    async function findClean(stream, variant, signal, deadline, cachedOnly) {
      if (Date.now() < stream.limitedUntil) return;
      if (stream.backup) {
        // Don't let an unresponsive cached playlist consume the entire
        // poll. Leave room to change sessions before releasing an ad.
        const cached = new AbortController();
        const cancel = () => cached.abort();
        signal.addEventListener('abort', cancel, {once:true});
        const timeout = setTimeout(cancel, 850);
        try {
          const result = await cleanMedia(stream.backup, variant, stream, cached.signal);
          if (result && !cached.signal.aborted) return result;
        } catch (error) {
          if (!signal.aborted && error.status === 429) stream.limitedUntil = Date.now() + 20000;
        } finally {
          clearTimeout(timeout);
          signal.removeEventListener('abort', cancel);
        }
        if (signal.aborted) return;
        stream.preferred = null;
        stream.backup = null;
      }
      if (cachedOnly || Date.now() < stream.retryAt || Date.now() < stream.limitedUntil || signal.aborted) return;
      // Spend the first rotation before falling back to VOD. Later checks
      // remain small when the entire channel is carrying the same break.
      const remaining = candidates.length - stream.next;
      stream.retryAt = Date.now() + (remaining > 0 ? 4800 : 20000);
      const winner = await search(stream, variant, signal, remaining > 0 ? remaining : 2, deadline);
      if (signal.aborted || !enabled || !stream.active) return;
      if (winner) {
        stream.backup = winner.backup;
        stream.preferred = winner.result.height === variant.height ? winner.backup.candidate : null;
        // A working session may turn dirty on the very next poll. Spend
        // the unused portion of this rotation immediately if that happens.
        if (stream.next < candidates.length) stream.retryAt = 0;
        return winner.result;
      }
      if (stream.next >= candidates.length) stream.retryAt = Date.now() + 20000;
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
      task.users++;
      let cancel;
      const cancelled = new Promise(resolve => { cancel = () => resolve(); });
      signal.addEventListener('abort', cancel, {once:true});
      try {
        const result = await Promise.race([task.result, cancelled]);
        if (signal.aborted || task.controller.signal.aborted || !result) return;
        if (variant === task.variant) return result;
        if (stream.backup) return cleanMedia(stream.backup, variant, stream, signal);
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
      if (!info || requestSignal?.aborted) return;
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
        if (stream.active) clearSearch(stream);
        announce(entry, 'live');
        return align(stream, cleanHints(text, info), false);
      }
      if (!stream.active) {
        stream.active = true;
        // Retain only the profile name across breaks in this master.
        // Always request a fresh grant and verify the new media.
        stream.order = stream.preferred ?
          [stream.preferred, ...candidates.filter(c => c !== stream.preferred)] : candidates;
        // Permit a speculative recording lookup only for an actual ad edge.
        announce(entry, 'search', '', info.tailLive ? 0 : variant.height);
      }
      const controller = new AbortController();
      const generation = stream.generation;
      const abort = () => controller.abort();
      requestSignal?.addEventListener('abort', abort, { once: true });
      const timeout = setTimeout(abort, 2300);
      try {
        const incompatible = stream.incompatible?.codec === variant.codec && Date.now() < stream.incompatible.until;
        const replacement = !incompatible && await replacementFor(stream, variant, controller.signal, info.historical);
        if (!enabled || !stream.active || generation !== stream.generation || requestSignal?.aborted) return;
        if (replacement) {
          announce(entry, 'swapped', replacement.source, replacement.height);
          return align(stream, replacement.text, true);
        }
      } catch { /* Fall through to local masking. */ }
      finally {
        clearTimeout(timeout);
        requestSignal?.removeEventListener('abort', abort);
      }
      if (enabled && stream.active && generation === stream.generation && !requestSignal?.aborted) {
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
      const response = await original(input, init);
      if (!response.ok) return response;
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
  let observe = false;
  bus.onmessage = ({ data }) => {
    if (data?.state === 'ready') bus.postMessage({ enabled, observe });
    window.dispatchEvent(new CustomEvent('fttv-status', { detail: data }));
  };
  window.addEventListener('fttv-observe', event => {
    observe = event.detail === true;
    bus.postMessage({observe});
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
