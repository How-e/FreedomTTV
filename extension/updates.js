'use strict';

const releases = 'https://github.com/How-e/FreedomTTV/releases';
const releaseAlarm = 'release-check';
const installedVersion = chrome.runtime.getManifest().version;
let pendingRelease;

function newerRelease(tag) {
  if (!/^v(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(tag)) return false;
  const next = tag.slice(1).split('.').map(Number);
  const installed = installedVersion.split('.').map(Number);
  if (next.some(n => n > 65535)) return false;
  for (let i = 0; i < next.length; i++) {
    if (next[i] !== installed[i]) return next[i] > installed[i];
  }
  return false;
}

async function showBadge(tag) {
  const available = newerRelease(tag);
  if (available) await chrome.action.setBadgeBackgroundColor({color:'#11796f'});
  await chrome.action.setBadgeText({text: available ? '↑' : ''});
  await chrome.action.setTitle({title: available ? 'FreedomTTV · ' + tag + ' available' : 'FreedomTTV'});
}

async function readRelease() {
  // Follow GitHub's stable release redirect without reading HTML or downloading a ZIP.
  // GitHub can use the browser's signed-in session for a private repository.
  const response = await fetch(releases + '/latest', {
    method:'HEAD', credentials:'include', cache:'no-store',
    referrerPolicy:'no-referrer', signal:AbortSignal.timeout(12000)
  });
  if (!response.ok) throw Error('Release unavailable');
  if (response.url === releases || response.url === releases + '/') return '';
  const prefix = releases + '/tag/';
  if (!response.url.startsWith(prefix)) throw Error('Unexpected redirect');
  const tag = response.url.slice(prefix.length);
  if (!/^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(tag)) throw Error('Unexpected tag');
  return newerRelease(tag) ? tag : '';
}

async function checkRelease() {
  try {
    const releaseTag = await readRelease();
    await chrome.storage.local.set({releaseTag, releaseCheck:'ok'});
    await showBadge(releaseTag);
  } catch {
    // Keep a previously confirmed update visible when offline.
    await chrome.storage.local.set({releaseCheck:'unavailable'});
  }
}

function checkOnce() {
  pendingRelease ??= checkRelease().finally(() => { pendingRelease = undefined; });
  return pendingRelease;
}

async function scheduleChecks() {
  const {checkDaily = true, releaseTag} = await chrome.storage.local.get(['checkDaily','releaseTag']);
  if (releaseTag && !newerRelease(releaseTag)) await chrome.storage.local.remove(['releaseTag','releaseCheck']);
  await showBadge(releaseTag);
  if (!checkDaily) return chrome.alarms.clear(releaseAlarm);
  if (!await chrome.alarms.get(releaseAlarm)) {
    chrome.alarms.create(releaseAlarm, {delayInMinutes:1, periodInMinutes:1440});
  }
}

chrome.runtime.onInstalled.addListener(scheduleChecks);
chrome.runtime.onStartup.addListener(scheduleChecks);
chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== releaseAlarm) return;
  if ((await chrome.storage.local.get('checkDaily')).checkDaily !== false) await checkOnce();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.checkDaily) scheduleChecks();
});
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== 'checkRelease' || sender.id !== chrome.runtime.id ||
      sender.url !== chrome.runtime.getURL('popup.html')) return;
  checkOnce().then(() => reply(true), () => reply(false));
  return true;
});
