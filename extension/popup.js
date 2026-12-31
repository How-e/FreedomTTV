const inputs = [...document.querySelectorAll('input')].filter(input=>Object.hasOwn(defaults,input.id));
const el = id=>document.getElementById(id);
const allow=el('allow'), pauseHere=el('pauseHere'), manage=el('manage'), recover=el('recover');
const showTimer=el('showTimer');
let current, names=[], feedbackTimer;
const block = document.getElementById('block');
const output = document.getElementById('status');
const blockedCount = document.getElementById('blockedCount');
const bar = document.getElementById('bar');
const breakdown = document.getElementById('breakdown');
const counters = ['adsBlocked', 'swaps', 'masks', 'displays'];
const diagnostics = document.getElementById('diagnostics');
const layout = document.querySelector('details');
const tools = document.getElementById('tools');
const testHint = document.getElementById('testHint');
const test = document.getElementById('test');
const toggle = document.getElementById('toggleTest');
const save = document.getElementById('saveTest');
const testState = document.getElementById('testState');
let target, pollGeneration=0;
const sendTest = msg => chrome.tabs.sendMessage(target,msg,{frameId:0}).catch(()=>null);

function feedback(message) {
  clearTimeout(feedbackTimer);
  el('feedback').textContent=message;
  el('feedback').hidden=false;
  feedbackTimer=setTimeout(()=>el('feedback').hidden=true,4000);
}

function renderChannels(info) {
  const name=info?.channel;
  el('channelControls').hidden=!name && !names.length && !info?.pausedHere;
  el('allowRow').hidden=!name;
  el('channelName').textContent=name || '';
  allow.checked=!!name && names.includes(name);
  pauseHere.hidden=!name && !info?.pausedHere;
  pauseHere.textContent=info?.pausedHere?'Resume protection here':'Pause in this tab';
  pauseHere.title='Pauses ad protection until you resume or reload this tab. Layout settings stay active.';
  manage.hidden=!names.length;
  manage.textContent='Allowed channels ('+names.length+')';
  if (!names.length) {
    manage.setAttribute('aria-expanded','false');
    el('exceptions').hidden=true;
  }
}

function renderList(values) {
  names=savedChannels(values);
  el('channelList').replaceChildren(...names.map(name=>{
    const row=document.createElement('div'),remove=document.createElement('button');
    row.textContent=name;
    remove.textContent='Remove';
    remove.setAttribute('aria-label','Remove '+name);
    remove.onclick=()=>chrome.storage.local.remove(allowancePrefix+name);
    row.append(remove);
    return row;
  }));
  renderChannels(current);
}

manage.onclick=()=>{
  const list=el('exceptions');
  list.hidden=!list.hidden;
  manage.setAttribute('aria-expanded',String(!list.hidden));
  if (!list.hidden) list.scrollIntoView({block:'nearest'});
};
el('clearAll').onclick=()=>chrome.storage.local.remove(names.map(name=>allowancePrefix+name));
allow.onchange=async()=>{
  const name=current?.channel;
  if (!name || !channelLogin.test(name)) return;
  const key=allowancePrefix+name;
  if (allow.checked) await chrome.storage.local.set({[key]:true});
  else await chrome.storage.local.remove(key);
  await updateStatus();
};
showTimer.onchange=()=>chrome.storage.local.set({showTimer:showTimer.checked});
pauseHere.onclick=async()=>{
  await sendTest({type:'pauseHere',value:!current?.pausedHere});
  await updateStatus();
};
recover.onclick=async()=>{
  if (!current?.recovery) return;
  recover.disabled=true;
  const ok=await sendTest({type:'recover',channel:current.channel,action:current.recovery});
  feedback(ok?'Playback requested.':'Player changed or playback was denied. Check Twitch controls.');
  recover.disabled=false;
  await updateStatus();
};

function renderPlayback(info) {
  current=info;
  renderChannels(info);
  const seconds=info?.breakSeconds;
  const timer=el('timer');
  timer.hidden=!showTimer.checked || !Number.isInteger(seconds);
  if (!timer.hidden) timer.textContent=Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
  el('quality').hidden=!info?.channel || !(info.input || info.decoded || info.height);
  for (const [id,value] of [['requested',info?.input],['selected',info?.height],['decoded',info?.decoded]]) {
    el(id).textContent=value ? value+'p' : '—';
  }
  el('health').hidden=!info?.media;
  el('media').textContent=info?.media || '';
  recover.hidden=!info?.recovery;
  recover.textContent=info?.recovery==='live'?'Jump to live':'Resume playback';
}

function renderBlocked(values) {
  const valid = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const count = valid(values.adsBlocked);
  blockedCount.textContent = count.toLocaleString();
  const [swaps,masks,displays] = [values.swaps,values.masks,values.displays].map(valid);
  // The lifetime total also includes blocks recorded without a type.
  for (const [key, amount] of Object.entries({swaps, masks, displays})) {
    const segment = bar.querySelector('.' + key);
    segment.hidden = !amount;
    segment.style.flexGrow = amount;
    breakdown.querySelector('.' + key + ' b').textContent = amount.toLocaleString();
  }
}

bar.addEventListener('mouseenter', () => bar.classList.remove('dismissed'));
bar.addEventListener('focus', () => bar.classList.remove('dismissed'));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') bar.classList.add('dismissed');
});

layout.addEventListener('toggle', () => {
  if (layout.open) {
    tools.hidden = true;
    diagnostics.setAttribute('aria-expanded', 'false');
    layout.scrollIntoView({block: 'nearest'});
  }
});

diagnostics.addEventListener('click', () => {
  tools.hidden = !tools.hidden;
  diagnostics.setAttribute('aria-expanded', String(!tools.hidden));
  if (!tools.hidden) {
    layout.open = false;
    tools.scrollIntoView({block: 'nearest'});
  }
});

async function testStatus(epoch=pollGeneration) {
  const s=target && await sendTest('test-status');
  if (epoch !== pollGeneration) return;
  const reason=!block.checked ? 'Turn on live ad blocking to run a midroll test.' :
    !s ? 'Open a Twitch channel to run a midroll test.' : s.reason;
  test.hidden=!s || (!!reason && !s.available);
  testHint.hidden=!reason || !!s?.running;
  testHint.textContent=reason || '';
  if (!s) return;
  toggle.hidden=!!reason && !s.running;
  toggle.textContent=s.running ? 'Stop test' : 'Start midroll test';
  toggle.onclick=async()=>{
    await sendTest(s.running ? 'test-stop' : 'test-start');
    await updateStatus();
  };
  save.hidden=!s.available;
  testState.hidden=!s.available;
  const report=el('timeReport');
  report.hidden=!s.available || !s.playbackSeconds;
  if (!report.hidden) {
    const labels={native:'Native',backup:'Backup',lowerBackup:'Lower quality backup',vod:'Delayed recording',
      preview:'Preview',still:'Still frame',masked:'Masked',paused:'Paused',buffering:'Buffering',frozen:'Frozen',unknown:'Unknown'};
    report.textContent=Object.entries(s.playbackSeconds).filter(([,n])=>n>0)
      .map(([key,n])=>labels[key]+' '+n+'s').join(' · ');
  }
  if (s.available) {
    const result=s.latest ? s.latest.kind + (s.latest.recoveredAt ? ' · recovered' : '') : s.cues ? 'Client cue only' : 'Waiting for a break';
    testState.textContent=[Math.floor(s.seconds)+'s', s.polls+' polls',s.session,s.end||result,
      (s.attempts||0)+' backup checks', (s.swaps||0)+' main swaps',
      (s.matched||0)+' ad requests', (s.responses||0)+' successful responses'].join(' · ');
  }
}
save.onclick=async()=>{
  const data=await sendTest('test-save');
  if (!data) return;
  const a=document.createElement('a');
  a.download='FreedomTTV-midroll-'+Date.now()+'.json';
  a.href=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),10000);
};
document.getElementById('version').textContent = 'v' + chrome.runtime.getManifest().version;

async function updateStatus() {
  const epoch=++pollGeneration;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (epoch !== pollGeneration) return;
  target=tab?.id;
  await testStatus(epoch);
  if (epoch !== pollGeneration) return;
  document.getElementById('cover').disabled = !block.checked;
  document.getElementById('vod').disabled = !block.checked;
  const info = target && await sendTest('status');
  if (epoch !== pollGeneration) return;
  renderPlayback(info);
  if (info?.pausedHere || info?.allowed || !block.checked) {
    output.textContent = info?.pausedHere ? 'Ad protection paused in this tab' :
      info?.allowed ? 'Ads allowed on this channel' : 'Live ad blocking is off';
    return;
  }
  output.textContent = ({
    live: 'Live · Original Twitch stream',
    playing: 'Playing · Waiting for playlist confirmation',
    preview: 'Ad break · Live preview at ' + info?.height + 'p · ' + ({
      playing:'Sound on', muted:'Muted', starting:'Starting audio', blocked:'Enable sound in player'
    }[info?.sound] || 'No audio available'),
    still: 'Ad break · Holding last live frame · Muted',
    vod: info?.decoded ? 'Recording · ' + info.decoded + 'p · Delayed playback' : 'Recording · Waiting for video',
    loading: 'Ad break · Checking current recording…',
    unavailable: document.getElementById('cover').checked ? 'No recording available · Ad hidden' : 'No recording available · Original feed',
    swapped: info?.decoded && info.decoded!==info.height ?
      'Switching to '+info.height+'p backup · Showing '+info.decoded+'p' :
      'Ad break · Direct backup at ' + info?.height + 'p',
    covered: document.getElementById('cover').checked ? 'Ad break · Video hidden and muted' : 'Ad break · No clean backup yet',
    search: 'Ad break · Checking direct backups…',
    ready: 'Player detected · Waiting for live video',
    waiting: 'Ready · Waiting for a live channel'
  })[info?.state] || 'Open a Twitch stream to get started';
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (Object.keys(changes).some(key=>key.startsWith(allowancePrefix))) {
    chrome.storage.local.get(null).then(renderList);
    updateStatus();
  }
  if (changes.showTimer) {
    showTimer.checked=changes.showTimer.newValue ?? true;
    updateStatus();
  }
  if (counters.some(key => changes[key])) {
    chrome.storage.local.get(counters).then(renderBlocked);
  }
  let changed = false;
  for (const input of inputs) {
    const change = changes[input.id];
    if (!change) continue;
    input.checked = change.newValue ?? defaults[input.id];
    changed = true;
  }
  if (changed) updateStatus();
});

chrome.storage.local.get(counters).then(renderBlocked);
chrome.storage.local.get(null).then(values => {
  showTimer.checked=values.showTimer ?? true;
  renderList(values);
  for (const input of inputs) {
    input.checked = values[input.id] ?? defaults[input.id];
    input.addEventListener('change', () => {
      chrome.storage.local.set({ [input.id]: input.checked });
    });
  }
  updateStatus();
  // This only runs while the toolbar popup is open.
  setInterval(updateStatus, 1500);
});
