const defaults = Object.freeze({
  block: true,
  vod: true,
  cover: true,
  displayAds: true,
  overlays: true,
  sidebar: false,
  chat: false,
  carousel: false
});

// Store only deliberate exceptions. Separate keys let two popups change
// different channels without a read/modify/write race.
const allowancePrefix = 'allow:';
const channelLogin = /^[a-z0-9_]{1,25}$/;
const reservedRoutes = new Set([
  'directory','videos','settings','subscriptions','inventory','drops','wallet',
  'search','downloads','login','signup','turbo','friends','jobs','moderator',
  'messages','store','teams','team','collections','clip','clips','home','following',
  'popout','embed','dashboard','broadcast','creatorcamp','products','p','user',
  'prime','activate','security','legal','about','partners','bits','checkout'
]);

function liveRoute(location) {
  const query = new URLSearchParams(location.search);
  const embed = location.hostname === 'player.twitch.tv';
  if (embed && (query.has('video') || query.has('collection'))) return '';
  const name = (embed ? query.get('channel') : location.pathname.match(/^\/([a-z0-9_]+)\/?$/i)?.[1])?.toLowerCase();
  return name && channelLogin.test(name) && (embed || !reservedRoutes.has(name)) ? name : '';
}

function savedChannels(values) {
  return Object.keys(values).filter(k=>values[k]===true && k.startsWith(allowancePrefix))
    .map(k=>k.slice(allowancePrefix.length)).filter(name=>channelLogin.test(name)).sort();
}
