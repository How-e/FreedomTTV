'use strict';

(() => {
  const toggle = document.getElementById('checkDaily');
  const check = document.getElementById('checkNow');
  const hint = document.getElementById('releaseStatus');
  const link = document.getElementById('release');
  const version = document.getElementById('version');

  async function render() {
    const {checkDaily = true, releaseTag, releaseCheck} =
      await chrome.storage.local.get(['checkDaily','releaseTag','releaseCheck']);
    toggle.checked = checkDaily;
    toggle.disabled = false;
    const available = /^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(releaseTag) && releaseTag !== version.textContent;
    version.hidden = available;
    link.hidden = !available;
    if (available) {
      link.href = 'https://github.com/How-e/FreedomTTV/releases/tag/' + releaseTag;
      link.textContent = 'Update to ' + releaseTag + ' ↗';
      link.title = 'View release on GitHub. Installed ' + version.textContent;
    }
    hint.textContent = releaseCheck === 'unavailable' ? 'Can’t check GitHub. Verify sign-in or retry.' :
      available ? 'Open the update link above to review it.' :
      releaseCheck === 'ok' ? 'No newer release found.' : 'Checks GitHub for new versions.';
  }

  toggle.onchange = () => chrome.storage.local.set({checkDaily:toggle.checked});
  check.onclick = async () => {
    check.disabled = true;
    hint.textContent = 'Checking GitHub…';
    try {
      if (!await chrome.runtime.sendMessage({type:'checkRelease'})) throw Error();
      await render();
    } catch {
      hint.textContent = 'Couldn’t check for updates. Try again.';
    } finally {
      check.disabled = false;
    }
  };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.checkDaily || changes.releaseTag || changes.releaseCheck)) render();
  });
  render();
})();
