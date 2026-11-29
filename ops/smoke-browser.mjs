import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';

const executablePath = process.env.WA_CHROMIUM;
if (!executablePath || !isAbsolute(executablePath)) throw new Error('Set WA_CHROMIUM to an absolute system Chromium path');
const worker = createRequire(new URL('../integrations/whatsapp/package.json',import.meta.url));
assert.equal(typeof worker('whatsapp-web.js').LocalAuth,'function');
const loadBrowser = createRequire(worker.resolve('whatsapp-web.js'));
const browser = await loadBrowser('puppeteer').launch({
  executablePath,headless:true,pipe:true,timeout:20000,args:['--disable-background-networking'],
});
try {
  const page = await browser.newPage();
  await page.goto('data:text/html,<title>Auto-What browser smoke</title>',{timeout:8000});
  assert.equal(await page.title(),'Auto-What browser smoke');
  console.log('Local Chromium smoke passed with sandbox enabled');
} finally { await browser.close(); }
