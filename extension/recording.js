'use strict';

// Isolated world only. Nothing in the page/worker bridge supplies a URL,
// playback grant, archive ID or segment path.
const recordings = (() => {
  const metadata = 'query CurrentRecording($login: String!) { user(login:$login) { login stream { id createdAt type } videos(first:1,type:ARCHIVE) { edges { node { id status createdAt lengthSeconds broadcastType } } } } }';
  const requireValid = condition => { if (!condition) throw Error('Unavailable recording'); };

  function identify(user, channel, now) {
    const stream = user?.stream;
    const video = user?.videos?.edges?.[0]?.node;
    requireValid(user?.login === channel && stream?.type === 'live' && stream.id &&
      video?.broadcastType === 'ARCHIVE' && video.status === 'RECORDING' && /^\d+$/.test(video.id));
    const start = Date.parse(video.createdAt);
    requireValid(Math.abs(start - Date.parse(stream.createdAt)) <= 90000 &&
      video.lengthSeconds >= 30 && Math.abs(now - start - video.lengthSeconds * 1000) < 120000);
    return {id: video.id, start};
  }

  function select(text, height) {
    const candidates = [];
    for (const [, attrs, uri] of text.matchAll(/^#EXT-X-STREAM-INF:([^\r\n]+)\r?\n(https:\/\/[^\s]+)/gm)) {
      const size = Number(attrs.match(/\bRESOLUTION=\d+x(\d+)/)?.[1]);
      if (!size || size > Math.min(height || 720, 1080) || !/\bCODECS="avc1\.[\da-f]+,mp4a\.40\.2"/i.test(attrs)) continue;
      const url = new URL(uri);
      if (!url.username && !url.password && !url.port && !url.hash &&
          (/^d[a-z0-9]+\.cloudfront\.net$/.test(url.hostname) || url.hostname.endsWith('.ttvnw.net')) &&
          /\/index(?:-dvr)?\.m3u8$/.test(url.pathname)) candidates.push({url, height:size});
    }
    requireValid(candidates.length);
    return candidates.sort((a,b) => b.height - a.height)[0];
  }

  // Rebuild a small live window. Never give the decoder arbitrary URI-bearing
  // tags, an old full archive, or guessed/unmuted segment names.
  function windowOf(text, start, now) {
    requireValid(text.startsWith('#EXTM3U') && /^#EXT-X-PLAYLIST-TYPE:EVENT\r?$/m.test(text) &&
      /^#EXT-X-MEDIA-SEQUENCE:0\r?$/m.test(text) &&
      !/^#EXT-X-(?:ENDLIST|KEY|SESSION-KEY|SKIP|BYTERANGE|CUE-OUT|GAP)|twitch-stitched-ad|stitched-ad-|twitch-maf-ad/im.test(text));
    const total = Number(text.match(/^#EXT-X-TWITCH-TOTAL-SECS:([\d.]+)\r?$/m)?.[1]);
    requireValid(Number.isFinite(total) && Math.abs(now - start - total * 1000) < 90000);
    const lines = text.trimEnd().split(/\r?\n/);
    const tail = [];
    let map = '', duration = 0, count = 0, seconds = 0;
    for (const line of lines) {
      if (line.startsWith('#EXT-X-MAP:')) {
        map = line.match(/^#EXT-X-MAP:URI="(init(?:-\d+)?\.mp4)"$/)?.[1];
        requireValid(map);
        tail.length = 0;
      } else if (line === '#EXT-X-DISCONTINUITY') {
        tail.length = 0;
      } else if (line.startsWith('#EXTINF:')) {
        requireValid(!duration);
        duration = Number(line.match(/^#EXTINF:([\d.]+),(?:live)?$/)?.[1]);
        requireValid(duration > 0 && duration <= 30);
      } else if (line && !line.startsWith('#')) {
        requireValid(duration && (map ? /^\d+(?:-muted)?\.mp4$/ : /^\d+(?:-muted)?\.ts$/).test(line));
        tail.push({duration, uri:line});
        if (tail.length > 6) tail.shift();
        count++;
        seconds += duration;
        duration = 0;
      }
    }
    requireValid(!duration && tail.length >= 3 && Math.abs(total - seconds) < 20);
    const target = Math.ceil(Math.max(...tail.map(s => s.duration)));
    // Twitch dates the last published batch in UTC. Allow three seconds for
    // publication jitter and download. Don't guess the age on an odd clock.
    const stamp = text.match(/^#ID3-EQUIV-TDTG:(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?)Z?\r?$/m)?.[1];
    const age = (now - Date.parse(stamp + 'Z')) / 1000;
    const cadence = Math.round(tail.at(-1).duration);
    const stable = cadence >= 2 && tail.every(s => Math.abs(s.duration - cadence) < 0.25);
    const remaining = stable && age >= 0 && age <= cadence ? cadence - age : target;
    const refreshIn = Math.min(target, Math.max(1, remaining + 0.6));
    const behind = Math.max(4, Math.min((stable ? cadence : target) + 2.5, remaining + 3));
    const list = ['#EXTM3U', '#EXT-X-VERSION:' + (map ? 6 : 3), '#EXT-X-TARGETDURATION:' + target,
      '#EXT-X-START:TIME-OFFSET=-' + behind.toFixed(3) + ',PRECISE=YES',
      '#EXT-X-MEDIA-SEQUENCE:' + (count - tail.length)];
    if (map) list.push('#EXT-X-MAP:URI="' + map + '"');
    for (const segment of tail) list.push('#EXTINF:' + segment.duration + ',', segment.uri);
    return {body:list.join('\n') + '\n', count, refreshIn};
  }

  async function request(url, signal, options, binary = false, retry = true) {
    try {
      return await download(url, signal, options, binary);
    } catch (error) {
      // One retry for a transient CDN failure within the existing deadline.
      // Never retry GraphQL, denials, rate limits or invalid media.
      if (!retry || options?.method || signal?.aborted ||
          !(error instanceof TypeError || error.transient)) throw error;
      await new Promise(done => setTimeout(done, 350));
      signal?.throwIfAborted();
      return request(url, signal, options, binary, false);
    }
  }

  async function download(url, signal, options, binary) {
    const res = await fetch(url, { ...options, signal, credentials:'omit', redirect:'error',
      referrerPolicy:'no-referrer', cache:'no-store' });
    const limit = binary ? 24 * 1024 * 1024 : 2 * 1024 * 1024;
    if (!res.ok || Number(res.headers.get('content-length')) > limit) {
      await res.body?.cancel();
      const error = Error('Recording request rejected');
      error.transient = [408, 500, 502, 503, 504].includes(res.status);
      throw error;
    }
    requireValid(res.body);
    const reader = res.body.getReader();
    const chunks = [];
    let length = 0;
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw Error('Recording response too large');
      }
      chunks.push(value);
    }
    requireValid(length);
    const bytes = new Blob(chunks);
    return binary ? bytes.arrayBuffer() : bytes.text();
  }

  async function resolve(channel, height, signal) {
    requireValid(/^[a-z0-9_]{1,25}$/.test(channel));
    const gql = async payload => {
      const json = JSON.parse(await request('https://gql.twitch.tv/gql', signal, {
        method:'POST', headers:{'Client-ID':'kimne78kx3ncx6brgo4mv6wki5h1ko'}, body:JSON.stringify(payload)
      }));
      requireValid(!json.errors?.length);
      return json.data;
    };
    const data = await gql({query:metadata, variables:{login:channel}});
    const {id, start} = identify(data?.user, channel, Date.now());
    const grant = (await gql({operationName:'PlaybackAccessToken',
      variables:{isLive:false,login:'',isVod:true,vodID:id,playerType:'site',platform:'web'},
      extensions:{persistedQuery:{version:1,sha256Hash:'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9'}}
    }))?.videoPlaybackAccessToken;
    requireValid(grant?.signature && grant.value);
    const url = new URL('https://usher.ttvnw.net/vod/' + id + '.m3u8');
    url.search = new URLSearchParams({nauth:grant.value,nauthsig:grant.signature,allow_source:'true',
      playlist_include_framerate:'true',supported_codecs:'avc1'});
    return {...select(await request(url, signal),height), start};
  }

  // Only prime the playlist text. The first loader consumes it once and
  // validates it against the current clock, just like a normal response.
  function prime(info, signal) {
    if (signal.aborted || info.preload) return;
    const promise = request(info.url.href,signal,undefined,false,false)
      .then(text=>({text}),error=>({error}));
    info.preload = {started:performance.now(),promise};
  }

  async function firstText(info, signal) {
    const early = info.preload;
    if (!early) return request(info.url.href,signal);
    delete info.preload;
    const {text,error} = await early.promise;
    signal.throwIfAborted();
    if (error) {
      if (!(error instanceof TypeError || error.transient)) throw error;
      // Charge a transient failure against the regular one-retry budget.
      await new Promise(done=>setTimeout(done,350));
      signal.throwIfAborted();
      return request(info.url.href,signal,undefined,false,false);
    }
    if (performance.now()-early.started > 3000) return request(info.url.href,signal);
    return text;
  }

  function loaderFor(info, stop, readBuffer=()=>null) {
    const {url, start} = info;
    const dir = new URL('.', url);
    let lastCount = 0, advanced = 0, rescued = -1;
    return class extends Hls.DefaultConfig.loader {
      abort() {
        if (this.stats) this.stats.aborted = true;
        this.controller?.abort();
        super.abort();
      }
      destroy() {
        this.controller?.abort();
        super.destroy();
      }
      load(context, config, callbacks) {
        this.context = context;
        this.callbacks = callbacks;
        this.config = config;
        const ctl = this.controller = new AbortController();
        const timer = setTimeout(() => {
          if (!ctl.signal.aborted) {
            ctl.abort();
            stop();
          }
        }, 9000);
        const stats = this.stats;
        stats.loading.start = performance.now();
        const get = async () => {
          if (context.url === url.href && context.responseType !== 'arraybuffer') {
            let next = windowOf(await firstText(info,ctl.signal),start,Date.now());
            if (!lastCount) info.refreshIn = next.refreshIn;
            // A CDN can still serve the previous batch at the expected
            // boundary. Retry briefly before HLS backs off by half a segment.
            // A single older CDN response gets the same bounded recheck.
            // A second rollback still fails before reaching the decoder.
            if (next.count <= lastCount && Date.now() - advanced < 30000) {
              await new Promise(done => setTimeout(done, 650));
              if (ctl.signal.aborted) return;
              next = windowOf(await request(url.href,ctl.signal),start,Date.now());
              // One last check for a late publication when normal HLS
              // backoff could outlast the playable buffer.
              const ahead = readBuffer();
              if (next.count === lastCount && rescued !== lastCount && ahead != null &&
                  ahead < Math.min(6.5,next.refreshIn + 0.5) && Date.now()-advanced < 28000) {
                rescued = lastCount;
                await new Promise(done=>setTimeout(done,Math.max(350,Math.min(1100,ahead*320))));
                if (ctl.signal.aborted) return;
                if (readBuffer() != null) {
                  next = windowOf(await request(url.href,ctl.signal,undefined,false,false),start,Date.now());
                }
              }
            }
            requireValid(next.count >= lastCount);
            if (next.count > lastCount) advanced = Date.now();
            requireValid(Date.now() - advanced < 30000);
            lastCount = next.count;
            return next.body;
          }
          const file = new URL(context.url);
          requireValid(context.responseType === 'arraybuffer' && new URL('.',file).href === dir.href &&
            !file.search && !file.hash && /\/(?:init(?:-\d+)?\.mp4|\d+(?:-muted)?\.(?:ts|mp4))$/.test(file.pathname));
          return request(file.href, ctl.signal, {}, true);
        };
        get().then(data => {
          if (ctl.signal.aborted) return;
          stats.loading.first = stats.loading.end = performance.now();
          stats.loaded = stats.total = data.byteLength || data.length;
          callbacks.onSuccess({url:context.url, data, code:200},stats,context,null);
        }).catch(() => {
          if (!ctl.signal.aborted) stop();
        }).finally(() => clearTimeout(timer));
      }
    };
  }
  return {resolve, prime, loaderFor, identify, select, windowOf};
})();
