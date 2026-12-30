const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const launch = require('./chromium.cjs');
const url = 'https://www.twitch.tv/demo';

async function fixture(t,options) {
  const ctx=await launch(options);
  t.after(()=>ctx.close());
  ctx.setDefaultTimeout(5000);
  const popup=await ctx.newPage();
  await popup.goto('chrome://extensions');
  const id=await popup.locator('extensions-item').filter({hasText:'FreedomTTV'}).getAttribute('id');
  await popup.goto('chrome-extension://'+id+'/popup.html');
  await popup.waitForSelector('#block:checked');
  await popup.evaluate(()=>chrome.storage.local.set({vod:false}));
  await ctx.route(/^https?:/,r=>r.fulfill({contentType:'text/html',body:r.request().url()===url?
    '<style>.video-player{position:relative;width:320px;height:180px}</style>'+
    '<div class="video-player" id="now"><video></video></div>'+
    '<script>window.instance=crypto.randomUUID();addEventListener("pageshow",e=>window.restored=e.persisted)</script>':
    '<title>Away</title>'}));
  const page=await ctx.newPage();
  await page.goto(url);
  await page.waitForSelector('html[data-fttv-block]:not([data-fttv-vod])');
  return {page,popup,ctx};
}

test('select the visible player and preserve mute and volume across retained layouts', {timeout:25000}, async t=>{
  const {page}=await fixture(t);
  const cases=await page.evaluate(()=>{
    const root=document.querySelector('#now'),video=root.querySelector('video');
    const old=root.cloneNode(true);
    old.id='old';
    const wrapper=document.createElement('div');
    wrapper.append(old);
    root.before(wrapper);
    const emit=state=>window.dispatchEvent(new CustomEvent('fttv-status',{
      detail:{state,channel:'demo',feed:'primary',inputHeight:720,height:720}}));
    const errors=[];
    for(const style of ['display:none','visibility:hidden','opacity:0','height:0;overflow:hidden',
      'transform:translateX(-200vw)','clip-path:inset(100%)','chat','scrolled']){
      wrapper.className=style==='chat'?'right-column':'';
      wrapper.style.cssText=style;
      if(style==='scrolled'){
        wrapper.remove();
        document.body.style.height='300vh';
        window.scrollTo(0,document.body.scrollHeight);
      }
      for(const muted of [false,true]){
        video.muted=muted;
        video.volume=.36;
        emit('live');
        emit('covered');
        if(!root.hasAttribute('data-fttv-covered') || !video.muted || old.hasAttribute('data-fttv-covered'))
          errors.push([style,muted,'cover']);
        emit('live');
        if(video.muted!==muted || video.volume!==.36 || root.hasAttribute('data-fttv-covered'))
          errors.push([style,muted,'restore']);
      }
    }
    return errors;
  });
  assert.deepEqual(cases,[]);
});

test('renew the main feed past a retired root while keeping preview and late old events separate',async t=>{
  const {page}=await fixture(t);
  const result=await page.evaluate(()=>{
    const root=document.querySelector('#now');
    const emit=(feed,state,extra={})=>window.dispatchEvent(new CustomEvent('fttv-status',{
      detail:{state,channel:'demo',feed,inputHeight:720,height:720,...extra}}));
    const covered=()=>root.hasAttribute('data-fttv-covered');
    const old=root.cloneNode(true);
    old.id='retired';
    root.before(old);
    root.hidden=true;
    emit('A','live');
    old.hidden=true;
    root.hidden=false;
    emit('B','search');
    emit('B','covered');
    const renewed=covered();
    emit('A','live');
    const late=covered();
    emit('B','live');
    const returned=!covered();
    const chat=document.createElement('aside');
    chat.className='right-column';
    chat.append(old);
    document.body.append(chat);
    emit('preview','covered');
    const ignored=!covered();
    emit('C','covered',{replaces:'B'});
    return {renewed,late,returned,ignored,explicit:covered()};
  });
  assert.deepEqual(result,{renewed:true,late:true,returned:true,ignored:true,explicit:true});
});

test('a preloaded feed takes over when its competing player leaves the viewport',async t=>{
  const {page}=await fixture(t);
  const result=await page.evaluate(()=>{
    const root=document.querySelector('#now');
    const old=root.cloneNode(true);
    old.id='old';
    root.before(old);
    const emit=(feed,state)=>window.dispatchEvent(new CustomEvent('fttv-status',{
      detail:{state,channel:'demo',feed,inputHeight:720,height:720}}));
    emit('A','live');
    emit('B','live');
    old.style.transform='translateX(-200vw)';
    emit('B','covered');
    const first=root.hasAttribute('data-fttv-covered');
    emit('A','live');
    return [first,root.hasAttribute('data-fttv-covered')];
  });
  assert.deepEqual(result,[true,true]);
});

test('restoring an ongoing worker-only break preserves the episode until a clean poll',async t=>{
  const {page,popup}=await fixture(t);
  const mask=()=>popup.evaluate(async()=>(await chrome.storage.local.get('masks')).masks);
  await page.evaluate(()=>{
    window.emit=state=>window.dispatchEvent(new CustomEvent('fttv-status',{
      detail:{state,channel:'demo',feed:'main',inputHeight:720,height:720}}));
    emit('covered');
  });
  await popup.waitForFunction(()=>document.querySelector('#blockedCount').textContent==='1');
  await page.evaluate(()=>{
    for(const name of ['pagehide','pageshow'])window.dispatchEvent(new PageTransitionEvent(name,{persisted:true}));
    emit('covered');
  });
  await page.waitForTimeout(200);
  assert.equal(await mask(),1);
  await page.evaluate(()=>{emit('live');emit('covered');});
  await popup.waitForFunction(()=>document.querySelector('#blockedCount').textContent==='2');
  assert.equal(await mask(),2);
});

test('a cached page counts a visible break only once across exit and restore', {timeout:20000},async t=>{
  const {page,popup}=await fixture(t,{backForwardCache:true});
  const waitCount=n=>popup.waitForFunction(expected=>Number(document.querySelector('#blockedCount').textContent)>=expected,n);
  const count=()=>popup.evaluate(async()=>(await chrome.storage.local.get('masks')).masks);
  const show=()=>page.evaluate(()=>{
    const el=document.createElement('span');
    el.dataset.aTarget='video-ad-label';
    el.textContent='Break';
    document.querySelector('#now').append(el);
  });
  const identity=await page.evaluate(()=>{
    document.querySelector('video').muted=true;
    return window.instance;
  });
  await show();
  await waitCount(1);
  await page.goto('https://example.invalid/away');
  await page.waitForTimeout(150);
  const departed=await count();
  await page.goBack({waitUntil:'commit'});
  await page.waitForSelector('#now[data-fttv-covered]');
  assert.deepEqual(await page.evaluate(()=>[window.instance,window.restored]),[identity,true]);
  await page.locator('span').evaluate(el=>el.remove());
  await page.waitForSelector('[data-fttv-covered]',{state:'detached'});
  assert.equal(await page.locator('video').evaluate(v=>v.muted),true);
  const back=await count();
  await show();
  await waitCount(back+1);
  assert.deepEqual([departed,back,await count()],[1,1,2]);
});

test('open settings documents track global changes without reopening',async t=>{
  const {popup,ctx}=await fixture(t);
  const second=await ctx.newPage();
  await second.goto(popup.url());
  await second.waitForSelector('#block:checked');
  await popup.locator('#block').click();
  await second.waitForFunction(()=>!document.querySelector('#block').checked && document.querySelector('#vod').disabled);
  await second.locator('#block').click();
  await popup.waitForFunction(()=>document.querySelector('#block').checked && !document.querySelector('#vod').disabled);
});

test('late playback status cannot overwrite a newer popup response',async()=>{
  const source=fs.readFileSync(path.join(process.env.FTTV_TEST_DIR||'extension','popup.js'),'utf8');
  const nodes=new Map();
  function get(id){
    if(!nodes.has(id))nodes.set(id,{checked:true,style:{},addEventListener(){},setAttribute(){},querySelector:get});
    return nodes.get(id);
  }
  const replies=[];
  const chrome={tabs:{query:async()=>[{id:1}],sendMessage:async(id,msg)=>
    msg==='test-status'?{available:false}:new Promise(resolve=>replies.push(resolve))},
    runtime:{getManifest:()=>({})},storage:{local:{get:()=>new Promise(()=>{})},onChanged:{addListener(){}}}};
  const update=vm.runInNewContext(source+'\nupdateStatus',{chrome,defaults:{},
    document:{getElementById:get,querySelector:get,querySelectorAll:()=>[],addEventListener(){}}});
  const first=update();
  await new Promise(setImmediate);
  const second=update();
  await new Promise(setImmediate);
  replies[1]({state:'live'});
  await second;
  replies[0]({state:'covered'});
  await first;
  assert.equal(get('status').textContent,'Live · Original Twitch stream');
});
