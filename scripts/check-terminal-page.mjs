// Opens one terminal of a PREVIEW page in a headless Chrome and checks it through resizes, a reload and Shift+Enter:
// `node scripts/check-terminal-page.mjs http://localhost:5199/terminals/<id>`. Use an idle session nobody is looking at:
// the check attaches at other sizes and types a new line (then deletes it) in that session's prompt.
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../server/package.json', import.meta.url));
const WebSocket = require('ws');
const url = process.argv[2];
if (!url) { console.error('usage: check-terminal-page.mjs <preview url of one terminal> [title of another row]'); process.exit(2); }
const port = 9300 + Math.floor(Math.random() * 500);
const out = mkdtempSync(join(tmpdir(), 'taskmaster-check-'));
const dir = join(out, 'chrome');
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--window-size=1800,1042', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
try {
  let target;
  for (let i = 0; i < 40 && !target; i++) { await sleep(250); try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page'); } catch {} }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.on('open', r));
  let id = 0; const pending = new Map();
  ws.on('message', (d) => { const m = JSON.parse(d); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result ?? m.error); pending.delete(m.id); } });
  const cdp = (method, params = {}) => new Promise((r) => { const n = ++id; pending.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  const ev = async (expression) => (await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.value;
  const size = (width, height) => cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
  const measure = `(()=>{const x=document.querySelector('[data-testid=xterm-box]'); if(!x) return JSON.stringify({err:'no terminal'}); const r=e=>{const b=e.getBoundingClientRect();return {top:Math.round(b.top),bottom:Math.round(b.bottom),right:Math.round(b.right)}}; const rows=[...x.querySelectorAll('.xterm-rows > div')]; const txt=rows.map(d=>d.textContent.trim()); let last=-1; txt.forEach((t,i)=>{if(t) last=i}); return JSON.stringify({vh:innerHeight, vw:innerWidth, docH:document.documentElement.scrollHeight, box:r(x), screen:r(x.querySelector('.xterm-screen')), rows:rows.length, nonBlank:txt.filter(Boolean).length, lastTextRowBottom: last<0?null:Math.round(rows[last].getBoundingClientRect().bottom), lastText: last<0?null:txt[last].slice(0,50), status:[...document.querySelectorAll('[role=status]')].map(e=>e.textContent), prompt: txt.some(t=>t.includes('❯')), statusline: txt.some(t=>/auto mode|bypass|plan mode|accept edits|shift\+tab/.test(t)), own:(()=>{const v=x.querySelector('.xterm-viewport'); const sl=x.querySelector('.scrollbar.vertical .slider'); const tr=x.querySelector('.scrollbar.vertical'); return {scrollH:v?.scrollHeight, clientH:v?.clientHeight, scrollTop:Math.round(v?.scrollTop??0), slider:sl?Math.round(sl.getBoundingClientRect().height):null, track:tr?Math.round(tr.getBoundingClientRect().height):null, classes:x.querySelector('.xterm')?.className}})()})})()`;
  const check = async (label) => {
    const m = JSON.parse(await ev(measure));
    const problems = [];
    if (m.err) problems.push(m.err); else {
      if (m.screen.bottom > m.box.bottom) problems.push(`terminal ${m.screen.bottom - m.box.bottom}px taller than its box`);
      if (m.screen.right > m.box.right) problems.push(`terminal ${m.screen.right - m.box.right}px wider than its box`);
      if (m.box.bottom > m.vh) problems.push(`box ${m.box.bottom - m.vh}px below the window`);
      if (m.docH > m.vh) problems.push(`page scrolls by ${m.docH - m.vh}px`);
      if (m.nonBlank < 5) problems.push(`only ${m.nonBlank} rows have text`);
      if (m.lastTextRowBottom !== null && m.lastTextRowBottom > m.box.bottom) problems.push('last text row is cut off');
      if (m.own.slider !== null && m.own.track && m.own.slider > 0 && m.own.slider < m.own.track - 1) problems.push(`terminal has its own scrollbar (slider ${m.own.slider}px of ${m.own.track}px)`);
      if (!m.prompt) problems.push('no prompt line on screen');
      if (!m.statusline) problems.push('no status line on screen');
      if (m.status.length) problems.push('status bar: ' + m.status.join('|'));
    }
    if (problems.length) failed++;
    console.log(problems.length ? 'FAIL' : 'ok  ', label, problems.length ? problems.join('; ') : `rows ${m.rows}, ${m.nonBlank} with text, own scroll ${JSON.stringify(m.own.slider)}/${JSON.stringify(m.own.track)}, box bottom ${m.box.bottom}, terminal bottom ${m.screen.bottom}, window ${m.vw}x${m.vh}`);
  };
  const shot = async (name) => { const s = await cdp('Page.captureScreenshot', { format: 'jpeg', quality: 60 }); writeFileSync(join(out, `${name}.jpg`), Buffer.from(s.data, 'base64')); };
  await size(1800, 1042); await cdp('Page.enable'); await cdp('Page.navigate', { url }); await sleep(4000);
  await check('first load 1800x1042'); await shot('fit-1-load');
  await size(1800, 860); await sleep(1500); await check('window made shorter (860)');
  await size(1800, 1100); await sleep(1500); await check('window made taller (1100)');
  await size(1300, 800); await sleep(1500); await check('window made narrower and shorter (1300x800)'); await shot('fit-2-small');
  await size(1800, 1042); await sleep(1500); await check('back to 1800x1042');
  await cdp('Page.reload'); await sleep(4000); await check('page reloaded (warm terminal)'); await shot('fit-3-reload');
  {
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: "window.__sentIn=[]; (function(){var s=WebSocket.prototype.send; WebSocket.prototype.send=function(d){ try{var m=JSON.parse(d); if(m.t==='in') window.__sentIn.push(m.d);}catch(e){} return s.call(this,d)};})();" });
    await cdp('Page.reload'); await sleep(4000);
    const pos = JSON.parse(await ev(`(()=>{const b=document.querySelector('[data-testid=xterm-box]').getBoundingClientRect(); return JSON.stringify({x:Math.round(b.left+200), y:Math.round(b.top+200)})})()`));
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    await sleep(300); await ev('window.__sentIn.length=0; 1');
    const keyEv = (type, extra) => cdp('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 8, ...extra });
    await keyEv('rawKeyDown'); await keyEv('char', { text: '\r' }); await keyEv('keyUp'); await sleep(500);
    const sentKeys = JSON.parse(await ev('JSON.stringify(window.__sentIn)'));
    const okKey = sentKeys.length === 1 && sentKeys[0] === '\x1b\r';
    if (!okKey) failed++;
    console.log(okKey ? 'ok  ' : 'FAIL', 'Shift+Enter sends Esc+Enter once and no plain Enter', JSON.stringify(sentKeys));
    await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }); await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }); await sleep(300);
    await check('after Shift+Enter then Backspace');
  }
  const other = process.argv[3];
  if (other) {
    await ev(`(()=>{const b=[...document.querySelectorAll('ul button')].find(e=>e.textContent.includes(${JSON.stringify(other)})); b?.click(); return !!b})()`); await sleep(3000); await check(`switched to "${other}"`);
    await ev(`(()=>{history.back(); return 1})()`); await sleep(3000); await check('switched back (warm terminal)'); await shot('fit-4-back');
  }
  ws.close();
} finally { chrome.kill(); }
console.log(`screenshots in ${out}`);
process.exit(failed ? 1 : 0);
