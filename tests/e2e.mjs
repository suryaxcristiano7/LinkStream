// Headless-Chrome E2E via raw CDP (no puppeteer dependency).
// Usage: node tests/e2e.mjs <url> <evalJsFile> [screenshotPath] [waitMs]
// Prints JSON result of evaluating the JS file (async IIFE allowed) in page.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const [url, evalFile, shotPath, waitMs = '1500'] = process.argv.slice(2);
const chrome = spawn(process.env.CHROME_BIN || '/opt/meta-chromium/chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu-sandbox', '--use-gl=swiftshader',
  '--autoplay-policy=no-user-gesture-required', '--mute-audio',
  '--remote-debugging-port=0', '--user-data-dir=/tmp/linkstream-chrome-profile',
  '--window-size=412,915', 'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

const wsUrl = await new Promise((resolve, reject) => {
  let buf = '';
  chrome.stderr.on('data', d => {
    buf += d;
    const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
    if (m) resolve(m[1]);
  });
  setTimeout(() => reject(new Error('chrome start timeout: ' + buf.slice(-500))), 20000);
});

// Browser-level WS -> create target
function connect(ws) {
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(ws);
    let id = 0; const pending = new Map(); const listeners = [];
    sock.onopen = () => resolve({
      send(method, params = {}, sessionId) {
        return new Promise((res, rej) => {
          const mid = ++id; pending.set(mid, { res, rej });
          sock.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
        });
      },
      on(fn) { listeners.push(fn); },
      close() { sock.close(); },
    });
    sock.onerror = reject;
    sock.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id); pending.delete(msg.id);
        msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
      } else listeners.forEach(fn => fn(msg));
    };
  });
}

const browser = await connect(wsUrl);
const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
const S = (m, p) => browser.send(m, p, sessionId);
await S('Page.enable'); await S('Runtime.enable'); await S('Log.enable');
const consoleLogs = [];
browser.on(msg => {
  if (msg.sessionId !== sessionId) return;
  if (msg.method === 'Runtime.consoleAPICalled') consoleLogs.push(msg.params.type + ': ' + msg.params.args.map(a => a.value ?? a.description ?? '').join(' '));
  if (msg.method === 'Runtime.exceptionThrown') consoleLogs.push('EXCEPTION: ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
});
await S('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2, mobile: true });
await S('Page.navigate', { url });
await new Promise(r => setTimeout(r, Number(waitMs)));

let result = null, evalError = null;
if (evalFile) {
  const expr = fs.readFileSync(evalFile, 'utf8');
  const r = await S('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, timeout: 120000 });
  if (r.exceptionDetails) evalError = r.exceptionDetails.exception?.description || r.exceptionDetails.text;
  else result = r.result.value;
}
if (shotPath) {
  const { data } = await S('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(shotPath, Buffer.from(data, 'base64'));
}
console.log(JSON.stringify({ result, evalError, consoleLogs: consoleLogs.slice(-40) }, null, 2));
browser.close(); chrome.kill('SIGKILL');
process.exit(evalError ? 1 : 0);
