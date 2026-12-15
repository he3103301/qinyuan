'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { loadEngine, tokenize, normalizeText } = require('./lib/engine');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const KB_FILE = process.env.QINGYUAN_KB_FILE || path.join(DATA_DIR, 'factbase.json');
const HISTORY_FILE = process.env.QINGYUAN_HISTORY_FILE || path.join(DATA_DIR, 'history.json');
const TEST_RESULT_FILE = path.join(ROOT, 'reports', 'test-result.json');
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '127.0.0.1';
const MAX_HISTORY = 80;
const MAX_BODY = 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

const engine = loadEngine(KB_FILE);

function readHistory() {
  try {
    const a = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    return Array.isArray(a) ? a : [];
  } catch (e) {
    return [];
  }
}

function writeHistory(items) {
  fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(items.slice(0, MAX_HISTORY), null, 2), 'utf8');
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        const err = new Error('请求体过大');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        const err = new Error('请求体不是合法的 JSON');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function readTestResult() {
  try { return JSON.parse(fs.readFileSync(TEST_RESULT_FILE, 'utf8')); } catch (e) { return null; }
}

function publicFact(item) {
  return {
    id: item.id,
    claim: item.claim,
    verdict: item.verdict,
    category: item.category,
    explanation: item.explanation,
    evidence: item.evidence || [],
    keywords: item.keywords || [],
    aliases: item.aliases || [],
    sourceTitle: item.source_title,
    sourceOrg: item.source_org,
    sourceUrl: item.source_url,
    publishDate: item.publish_date
  };
}

function listFactbase(urlObj) {
  const q = (urlObj.searchParams.get('q') || '').trim().toLowerCase();
  const category = urlObj.searchParams.get('category') || '';
  const verdict = urlObj.searchParams.get('verdict') || '';
  let items = engine.items.map(publicFact);
  if (category) items = items.filter((it) => it.category === category);
  if (verdict) items = items.filter((it) => it.verdict === verdict);
  if (q) {
    const qTokens = tokenize(q);
    items = items.filter((it) => {
      const hay = normalizeText([it.claim, it.explanation, it.category, (it.keywords || []).join(' '), (it.aliases || []).join(' '), it.sourceOrg].join(' '));
      if (hay.includes(q)) return true;
      return qTokens.some((t) => hay.includes(t));
    });
  }
  return { total: items.length, items };
}

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;
  const method = req.method || 'GET';

  if (pathname === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, service: 'qingyuan-fact-check', version: '1.0.0' });
  }
  if (pathname === '/api/stats' && method === 'GET') {
    const stats = engine.stats();
    const test = readTestResult();
    const history = readHistory();
    return sendJson(res, 200, {
      ok: true,
      stats,
      testSummary: test ? test.summary || null : null,
      historyCount: history.length,
      serverTime: new Date().toISOString()
    });
  }
  if (pathname === '/api/factbase' && method === 'GET') {
    return sendJson(res, 200, Object.assign({ ok: true }, listFactbase(urlObj)));
  }
  if (pathname === '/api/history' && method === 'GET') {
    const items = readHistory();
    return sendJson(res, 200, { ok: true, total: items.length, items });
  }
  if (pathname === '/api/history' && method === 'DELETE') {
    writeHistory([]);
    return sendJson(res, 200, { ok: true, total: 0 });
  }
  if (pathname === '/api/check' && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message, code: 'BAD_REQUEST' }); }
    const text = typeof body.text === 'string' ? body.text : '';
    try {
      const result = engine.check(text);
      const record = {
        id: 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        createdAt: new Date().toISOString(),
        input: text.slice(0, 300),
        claim: result.claim,
        verdict: result.verdict,
        verdictLabel: result.verdictLabel,
        confidencePercent: result.confidencePercent,
        latencyMs: result.latencyMs,
        result
      };
      const history = readHistory();
      history.unshift(record);
      writeHistory(history);
      return sendJson(res, 200, { ok: true, recordId: record.id, createdAt: record.createdAt, result });
    } catch (e) {
      return sendJson(res, e.status || 500, { ok: false, error: e.message || '核查失败', code: e.code || 'INTERNAL_ERROR' });
    }
  }
  return sendJson(res, 404, { ok: false, error: '接口不存在', code: 'NOT_FOUND' });
}

function serveStatic(req, res, urlObj) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method Not Allowed');
  let rel;
  try { rel = decodeURIComponent(urlObj.pathname); } catch (e) { return sendText(res, 400, 'Bad Request'); }
  if (rel === '/') rel = '/index.html';
  const abs = path.resolve(PUBLIC, '.' + rel);
  if (abs !== PUBLIC && !abs.startsWith(PUBLIC + path.sep)) return sendText(res, 403, 'Forbidden');
  fs.stat(abs, (err, st) => {
    if (err || !st.isFile()) return sendText(res, 404, 'Not Found');
    const ext = path.extname(abs).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff'
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(abs).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  let urlObj;
  try { urlObj = new URL(req.url, 'http://' + (req.headers.host || 'localhost')); }
  catch (e) { return sendJson(res, 400, { ok: false, error: 'Bad URL' }); }
  try {
    if (urlObj.pathname.startsWith('/api/')) return await handleApi(req, res, urlObj);
    return serveStatic(req, res, urlObj);
  } catch (e) {
    console.error('[server error]', e);
    if (!res.headersSent) return sendJson(res, 500, { ok: false, error: '服务器内部错误', code: 'INTERNAL_ERROR' });
    try { res.end(); } catch (e2) {}
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log('Qingyuan fact-check agent running at http://' + HOST + ':' + PORT);
    console.log('Knowledge base: ' + engine.stats().total + ' items; history: ' + HISTORY_FILE);
  });
}

module.exports = { server, engine };
