'use strict';
/* 清源 UI 自检：通过 Chrome DevTools Protocol 驱动真实 Chrome（无需 playwright）
   前置：先启动 npm start（4173 端口），再运行 node tools/ui-check.js */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'reports', 'screenshots');
const REPORT = path.join(ROOT, 'reports', 'ui-check.json');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.BASE_URL || 'http://127.0.0.1:4173';
const PORT = Number(process.env.CDP_PORT || 9333);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ws = null, seq = 0;
const pending = new Map();
const consoleErrors = [];
let chrome = null;
let shotIndex = 0;
const shots = [];
const checks = [];

function send(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
}
async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error('页面脚本异常: ' + (d.exception && d.exception.description || d.text || 'unknown'));
  }
  return r.result ? r.result.value : undefined;
}
async function waitFor(expression, timeout, label) {
  const start = Date.now();
  while (Date.now() - start < (timeout || 8000)) {
    try { if (await evaluate(expression)) return true; } catch (e) { /* 页面刷新时忽略 */ }
    await sleep(120);
  }
  throw new Error('等待超时: ' + (label || expression));
}
async function gotoRoute(route) {
  await evaluate('location.hash = ' + JSON.stringify('#/' + route));
  await waitFor('document.querySelector("#view-' + route + '").classList.contains("is-active")', 5000, 'route ' + route);
  await sleep(450);
}
async function capture(name, opts) {
  opts = opts || {};
  await sleep(opts.settle == null ? 250 : opts.settle);
  const params = { format: 'png', fromSurface: true, captureBeyondViewport: !!opts.full };
  if (opts.full) {
    const m = await send('Page.getLayoutMetrics');
    const c = m.cssContentSize || m.contentSize;
    params.clip = { x: 0, y: 0, width: c.width, height: c.height, scale: 1 };
    if (opts.maxHeight) params.clip.height = Math.min(params.clip.height, opts.maxHeight);
  }
  const r = await send('Page.captureScreenshot', params);
  const buf = Buffer.from(r.data, 'base64');
  const file = path.join(OUT, name + '.png');
  fs.writeFileSync(file, buf);
  shotIndex++;
  shots.push({ file: path.relative(ROOT, file).replace(/\\/g, '/'), bytes: buf.length });
  return buf;
}
function check(name, cond, detail) {
  checks.push({ name, pass: !!cond, detail: detail || '' });
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? ' | ' + detail : ''));
}

async function connect() {
  const version = await (await fetch('http://127.0.0.1:' + PORT + '/json/version')).json();
  const wsUrl = version.webSocketDebuggerUrl;
  const browser = new WebSocket(wsUrl);
  await new Promise((res, rej) => { browser.onopen = res; browser.onerror = rej; });
  // 仅对本地测试页面授予剪贴板写入权限，用于验证“复制核查卡片”的真实写入路径。
  await new Promise((resolve, reject) => {
    const id = 1;
    const handler = (ev) => { const m = JSON.parse(ev.data); if (m.id !== id) return; browser.removeEventListener('message', handler); m.error ? reject(new Error(m.error.message)) : resolve(m.result); };
    browser.addEventListener('message', handler);
    browser.send(JSON.stringify({ id, method: 'Browser.grantPermissions', params: { origin: BASE, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] } }));
  });
  const targetInfo = await (await fetch('http://127.0.0.1:' + PORT + '/json/new?about:blank', { method: 'PUT' })).json();
  const targetWs = targetInfo.webSocketDebuggerUrl;
  ws = new WebSocket(targetWs);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id) {
      const p = pending.get(msg.id); if (!p) return; pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails || {};
      consoleErrors.push('exception: ' + ((d.exception && d.exception.description) || d.text || 'unknown'));
    } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      consoleErrors.push('log: ' + msg.params.entry.text);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push('console: ' + msg.params.args.map((a) => a.value || a.description || '').join(' '));
    }
  };
  await send('Page.enable');
  await send('Page.bringToFront');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: BASE + '/#/workbench' });
  await waitFor('document.readyState === "complete" && !!document.querySelector("#claimInput")', 12000, '页面加载');
  await sleep(700);
  return { browser, targetWs };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  try {
    const h = await (await fetch(BASE + '/api/health')).json();
    if (!h || !h.ok) throw new Error('health not ok');
  } catch (e) {
    console.error('无法连接本地服务 ' + BASE + '，请先在项目目录运行 npm start。');
    process.exit(2);
  }
  // 每轮从空历史开始，使记录数与截图可重复。
  await fetch(BASE + '/api/history', { method: 'DELETE' });
  const profile = path.join(ROOT, 'tools', '.chrome-profile');
  fs.mkdirSync(profile, { recursive: true });
  chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--remote-allow-origins=*', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--force-device-scale-factor=1', '--window-size=1440,1000', 'about:blank'], { stdio: 'ignore', detached: false });
  let ready = false;
  for (let i = 0; i < 50; i++) {
    try { const v = await (await fetch('http://127.0.0.1:' + PORT + '/json/version')).json(); if (v.webSocketDebuggerUrl) { ready = true; break; } } catch (e) { /* 等 Chrome 启动 */ }
    await sleep(200);
  }
  if (!ready) throw new Error('Chrome 调试端口未就绪');
  const { browser, targetWs } = await connect();
  const finish = async () => { try { await browser.close(); } catch (e) {} try { if (chrome && !chrome.killed) chrome.kill(); } catch (e) {} };
  try {
    /* 1. 初始核查台 */
    await waitFor('document.querySelector("#sideKb").textContent.trim() !== "—"', 5000, '统计数据加载');
    await capture('01-workbench-empty');
    check('工作台初始渲染', await evaluate('document.querySelectorAll("#sampleChips .chip").length') >= 3, '示例条数 ' + await evaluate('document.querySelectorAll("#sampleChips .chip").length'));
    check('侧栏知识库统计已加载', await evaluate('/^[0-9]+$/.test(document.querySelector("#sideKb").textContent.trim())'), await evaluate('document.querySelector("#sideKb").textContent'));

    /* 2. 点击示例 → 核查结果 */
    await evaluate('document.querySelector("#sampleChips .chip").click()');
    await waitFor('!!document.querySelector("#resultArea .verdict-card")', 15000, '核查结果出现');
    await sleep(1100);
    await evaluate('window.scrollTo(0, 0)');
    await capture('02-workbench-result', { full: true, maxHeight: 3600, settle: 350 });
    const verdict = await evaluate('document.querySelector(".verdict-seal span").textContent');
    const resultId = await evaluate('document.querySelector(".result-id").textContent');
    check('示例一键核查返回结论', !!verdict, '结论印章: ' + verdict + ' / ' + resultId);
    check('证据卡片带有来源链接', await evaluate('document.querySelectorAll(".evidence-card a[href^=http]").length') >= 1, '链接数 ' + await evaluate('document.querySelectorAll(".evidence-card a[href^=http]").length'));
    const evidenceCovs = await evaluate('Array.from(document.querySelectorAll(".evidence-card .ev-score")).map(n => (n.textContent.match(/覆盖 (\\d+)%/) || [])[1])');
    check('仅展示高相关证据', evidenceCovs.length >= 1 && evidenceCovs.every(v => Number(v) >= 30), '证据覆盖度: ' + evidenceCovs.join(', ') + '%');

    /* 3. 复制核查卡片 */
    await evaluate('document.querySelector("[data-action=copy]").click()');
    await sleep(500);
    const toastText = await evaluate('(document.querySelector("#toast") || {}).textContent || ""');
    check('复制核查卡片成功并给出反馈', /已复制/.test(toastText), toastText);

    /* 4. 空输入校验 */
    await evaluate('document.querySelector("[data-action=new]").click()');
    await waitFor('document.querySelector("#resultArea").hidden === true', 4000, '结果区收起');
    await evaluate('(() => { const i = document.querySelector("#claimInput"); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("#checkBtn").click(); })()');
    await waitFor('!document.querySelector("#checkError").hidden', 3000, '空输入提示');
    check('空输入被拦截并给出提示', (await evaluate('document.querySelector("#checkError").textContent')).includes('请先输入'), await evaluate('document.querySelector("#checkError").textContent'));

    /* 5. 证据不足（域外问题） */
    const ood = '明天出门要不要带雨伞，帮我算一下天气吧。';
    await evaluate('(() => { const i = document.querySelector("#claimInput"); i.value = ' + JSON.stringify(ood) + '; i.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("#checkBtn").click(); })()');
    await waitFor('!!document.querySelector("#resultArea .verdict-card")', 12000, '域外问题结果');
    await sleep(700);
    const oodVerdict = await evaluate('document.querySelector(".verdict-seal span").textContent');
    check('域外问题返回证据不足/拒答', /不足|拒答|无法/.test(oodVerdict), '结论: ' + oodVerdict);
    await evaluate('window.scrollTo(0, 0)');
    await capture('03-workbench-insufficient', { full: true, maxHeight: 3000, settle: 250 });

    /* 6. 核实档案 + 搜索 + 筛选 */
    await evaluate('window.scrollTo(0, 0)');
    await gotoRoute('archive');
    await waitFor('document.querySelectorAll(".archive-card").length > 0', 8000, '档案卡片加载');
    const allCount = await evaluate('document.querySelectorAll(".archive-card").length');
    await evaluate('window.scrollTo(0, 0)');
    await capture('04-archive-all', { full: true, maxHeight: 2400, settle: 300 });
    const searchText = await evaluate('document.querySelector(".archive-claim").textContent.slice(0, 6)');
    await evaluate('(() => { const i = document.querySelector("#archiveSearch"); i.value = ' + JSON.stringify(searchText) + '; i.dispatchEvent(new Event("input", { bubbles: true })); })()');
    await sleep(700);
    const filteredCount = await evaluate('document.querySelectorAll(".archive-card").length');
    check('档案关键词搜索生效', filteredCount >= 1 && filteredCount <= allCount, '全部 ' + allCount + ' → 搜索“' + searchText + '” ' + filteredCount);
    await evaluate('(() => { const i = document.querySelector("#archiveSearch"); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); })()');
    await sleep(600);
    await evaluate('document.querySelector("[data-verdict=refuted]").click()');
    await sleep(700);
    const refTags = await evaluate('Array.from(document.querySelectorAll(".archive-card .tag")).map((n) => n.textContent).join(",")');
    check('不实筛选只保留不实档案', refTags.length > 0 && refTags.split(',').every((t) => t === '不实'), '标签: ' + refTags.slice(0, 60));
    await evaluate('window.scrollTo(0, 0)');
    await capture('05-archive-filter', { settle: 250 });

    /* 7. 档案 → 核查相似说法 */
    await evaluate('document.querySelector("[data-check-claim]").click()');
    await waitFor('location.hash === "#/workbench" && !!document.querySelector("#resultArea .verdict-card")', 15000, '档案反查结果');
    await sleep(1100);
    const fromArchive = await evaluate('document.querySelector(".claim-text").textContent');
    check('档案“核查相似说法”跳转并复核', fromArchive.length > 3, '待核查说法: ' + fromArchive.slice(0, 40));

    /* 8. 历史记录 */
    await gotoRoute('history');
    await waitFor('document.querySelectorAll(".history-item").length >= 2', 6000, '历史记录加载');
    await evaluate('window.scrollTo(0, 0)');
    await capture('06-history', { full: true, maxHeight: 2000, settle: 300 });
    const histCount = await evaluate('document.querySelectorAll(".history-item").length');
    check('历史记录已累加', histCount >= 2, '记录数 ' + histCount);
    await evaluate('document.querySelector("[data-history-id]").click()');
    await waitFor('location.hash === "#/workbench" && !!document.querySelector("#resultArea .verdict-card")', 5000, '历史回看');
    check('历史记录可回看原结果', await evaluate('document.querySelector("#resultArea").hidden === false'), '');

    /* 9. 方法说明 */
    await gotoRoute('method');
    await sleep(500);
    await evaluate('window.scrollTo(0, 0)');
    await capture('07-method', { full: true, maxHeight: 3600, settle: 350 });
    check('方法页显示交叉验证准确率', /%/.test(await evaluate('document.querySelector("#methodCv").textContent')), await evaluate('document.querySelector("#methodCv").textContent'));

    /* 10. 移动端适配 */
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await evaluate('window.scrollTo(0, 0)');
    await gotoRoute('workbench');
    await sleep(500);
    await capture('08-mobile-workbench', { settle: 250 });
    check('390px 移动端工作台可见', await evaluate('document.querySelector("#claimInput").offsetWidth > 100'), '输入框宽度 ' + await evaluate('document.querySelector("#claimInput").offsetWidth'));
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  } finally {
    await finish();
  }
  const failed = checks.filter((c) => !c.pass);
  const report = { generatedAt: new Date().toISOString(), base: BASE, checks, consoleErrors, shots };
  fs.mkdirSync(ROOT + '/reports', { recursive: true });
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2), 'utf8');
  console.log('\nUI 自检：' + (checks.length - failed.length) + '/' + checks.length + ' 通过；控制台错误 ' + consoleErrors.length + ' 条；截图 ' + shots.length + ' 张');
  if (consoleErrors.length) console.log(consoleErrors.join('\n'));
  process.exit(failed.length || consoleErrors.length ? 1 : 0);
}

main().catch(async (e) => {
  console.error('UI 自检失败: ' + e.message);
  try { if (ws) { await send('Browser.close'); } } catch (x) {}
  try { if (chrome) chrome.kill(); } catch (x) {}
  process.exit(1);
});
