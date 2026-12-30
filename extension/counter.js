'use strict';

importScripts('updates.js');

// One writer for all tabs and frames. Preserve the legacy total without
// attributing historical interventions to an unknown category.
let writes = Promise.resolve();
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || message?.type !== 'intervention') return;
  const swaps = Number(message.action === 'swap');
  const masks = Number(message.action === 'mask');
  const displays = count(message.displays);
  if (!(swaps + masks + displays)) return;
  writes = writes.then(async () => {
    const data = await chrome.storage.local.get(['adsBlocked','swaps','masks','displays']);
    await chrome.storage.local.set({
      adsBlocked:count(data.adsBlocked) + swaps + masks + displays,
      swaps:count(data.swaps) + swaps, masks:count(data.masks) + masks, displays:count(data.displays) + displays
    });
  }).then(()=>reply(true),()=>reply(false)).catch(()=>{});
  return true;
});
