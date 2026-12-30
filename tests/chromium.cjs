const { chromium } = require('playwright-core');
const path = require('node:path');
module.exports = function launch({backForwardCache=false}={}) {
  const extension = process.env.FTTV_TEST_DIR || path.resolve(__dirname, '../extension');
  return chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true,
    executablePath: process.env.FTTV_BROWSER || undefined,
    ignoreDefaultArgs: backForwardCache ? ['--disable-back-forward-cache'] : [],
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension, '--mute-audio'],
    viewport: { width: 1280, height: 800 }
  });
};
