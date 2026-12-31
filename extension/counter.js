'use strict';

importScripts('updates.js');

// One writer for all tabs and frames. Preserve the legacy total without
// attributing historical interventions to an unknown category.
let writes = Promise.resolve();
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !['intervention','reclassify'].includes(message?.type)) return;
  const correcting=message.type==='reclassify';
  const action=['swap','mask'].includes(message.action)?message.action:'';
  const key=typeof message.episode==='string' && /^[0-9a-f-]{36}$/.test(message.episode)?message.episode:'';
  const displays=correcting?0:count(message.displays);
  if(correcting ? !key||!action : !action&&!displays)return;
  writes=writes.then(async()=>{
    const data=await chrome.storage.local.get(['adsBlocked','swaps','masks','displays','recentBreaks']);
    // Keep a small, restart-safe ledger. IDs are random and never exported.
    const ledger=Array.isArray(data.recentBreaks)?data.recentBreaks.slice(-128):[];
    const previous=key && ledger.find(r=>r.key===key);
    if(correcting && !previous)return false;
    if(previous && (!correcting || previous.action===action))return true;
    const update={};
    if(action&&key){
      if(previous)previous.action=action;
      else ledger.push({key,action});
      update.recentBreaks=ledger.slice(-128);
    }
    const change=correcting?-1:0;
    const swaps=count(data.swaps)+(action==='swap'?1:action==='mask'?change:0);
    const masks=count(data.masks)+(action==='mask'?1:action==='swap'?change:0);
    if(swaps<0||masks<0)return false;
    await chrome.storage.local.set({...update,swaps,masks,
      adsBlocked:count(data.adsBlocked)+Number(!!action&&!correcting)+displays,
      displays:count(data.displays)+displays});
    return true;
  }).then(ok=>reply(ok),()=>reply(false)).catch(()=>{});
  return true;
});
