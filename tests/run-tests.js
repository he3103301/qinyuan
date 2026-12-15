'use strict';

/* ============================================================
   清源 · 自动化测试与效果评估
   运行：npm test   （等价于 node tests/run-tests.js）
   输出：reports/test-result.json + 控制台汇总
   ============================================================ */

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { loadEngine, tokenize } = require('../lib/engine');

const ROOT = path.join(__dirname, '..');
const KB_FILE = process.env.QINGYUAN_KB_FILE || path.join(ROOT, 'data', 'factbase.json');
const CASE_FILE = process.env.QINGYUAN_CASE_FILE || path.join(ROOT, 'data', 'testcases.json');
const OUT_FILE = path.join(ROOT, 'reports', 'test-result.json');
const LATENCY_ROUNDS = Number(process.env.QINGYUAN_LATENCY_ROUNDS || 30);

function pct(n) { return Math.round(n * 1000) / 10; }

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx];
}

function tryCheck(engine, input) {
  try {
    return { ok: true, result: engine.check(input) };
  } catch (e) {
    return { ok: false, error: e, code: e.code || 'ERROR', message: e.message };
  }
}

function main() {
  if (!fs.existsSync(CASE_FILE)) {
    console.error('缺少测试集：' + CASE_FILE);
    process.exit(2);
  }
  const engine = loadEngine(KB_FILE);
  const suite = JSON.parse(fs.readFileSync(CASE_FILE, 'utf8'));
  const cases = Array.isArray(suite) ? suite : (suite.cases || []);
  if (!cases.length) {
    console.error('测试集为空');
    process.exit(2);
  }

  // 预热：让 V8 完成 JIT 编译，避免把首次运行的编译开销算进延迟
  for (let i = 0; i < 25; i++) {
    for (const c of cases) {
      if (!c.expectError) try { engine.check(c.input); } catch (e) { /* 忽略 */ }
    }
  }

  const startedAt = new Date();
  const results = [];
  const confusion = {};
  const latencies = [];

  for (const c of cases) {
    const run = tryCheck(engine, c.input);
    const group = c.group || '未分组';
    if (c.expectError) {
      const pass = !run.ok && run.code === c.expectError;
      results.push({
        id: c.id, group, input: c.input, expected: 'error:' + c.expectError,
        actual: run.ok ? 'NO_ERROR' : run.code,
        pass, message: run.ok ? '应当报错但返回了结果' : run.message, note: c.note || ''
      });
      continue;
    }
    if (!run.ok) {
      results.push({
        id: c.id, group, input: c.input, expected: c.expectVerdict,
        actual: 'ERROR:' + run.code, pass: false, message: run.message, note: c.note || ''
      });
      continue;
    }
    const r = run.result;
    const expected = c.expectVerdict;
    const pass = r.verdict === expected;
    latencies.push(r.latencyMs);
    confusion[expected + '→' + r.verdict] = (confusion[expected + '→' + r.verdict] || 0) + 1;
    results.push({
      id: c.id, group, input: c.input, expected, actual: r.verdict,
      expectedLabel: expected === 'insufficient' ? '证据不足' : ({ refuted: '不实', supported: '属实', misleading: '误导' }[expected] || expected),
      actualLabel: r.verdictLabel,
      pass, confidence: r.confidence, confidencePercent: r.confidencePercent,
      topId: r.evidence && r.evidence[0] ? r.evidence[0].id : null,
      topScore: r.evidence && r.evidence[0] ? r.evidence[0].score : null,
      topCoverage: r.evidence && r.evidence[0] ? r.evidence[0].coverage : null,
      accepted: r.accepted, conflict: r.conflict, risk: r.risk ? r.risk.score : null,
      latencyMs: r.latencyMs, note: c.note || ''
    });
  }

  // 延迟基准：对每条有效用例重复运行 LATENCY_ROUNDS 次
  for (let round = 0; round < LATENCY_ROUNDS; round++) {
    for (const c of cases) {
      if (c.expectError) continue;
      const t0 = performance.now();
      try { engine.check(c.input); } catch (e) { /* 忽略 */ }
      latencies.push(performance.now() - t0);
    }
  }
  const sorted = latencies.slice().sort((a, b) => a - b);
  const avg = sorted.reduce((a, b) => a + b, 0) / (sorted.length || 1);

  const verdictResults = results.filter((r) => !String(r.expected).startsWith('error:'));
  const verdictCorrect = verdictResults.filter((r) => r.pass).length;
  const errorResults = results.filter((r) => String(r.expected).startsWith('error:'));
  const groups = {};
  for (const r of results) {
    if (!groups[r.group]) groups[r.group] = { total: 0, passed: 0 };
    groups[r.group].total++;
    if (r.pass) groups[r.group].passed++;
  }
  for (const k of Object.keys(groups)) groups[k].accuracy = pct(groups[k].passed / groups[k].total) / 100;

  const stats = engine.stats();
  const lat = { min: Math.round(sorted[0] * 100) / 100, avg: Math.round(avg * 100) / 100, p50: Math.round(quantile(sorted, 0.5) * 100) / 100, p95: Math.round(quantile(sorted, 0.95) * 100) / 100, p99: Math.round(quantile(sorted, 0.99) * 100) / 100, max: Math.round(sorted[sorted.length - 1] * 100) / 100, samples: sorted.length, rounds: LATENCY_ROUNDS };
  const passed = results.filter((r) => r.pass).length;
  const summary = {
    total: results.length,
    passed,
    failed: results.length - passed,
    verdictTotal: verdictResults.length,
    verdictCorrect,
    verdictAccuracy: verdictCorrect / verdictResults.length,
    errorTotal: errorResults.length,
    errorPassed: errorResults.filter((r) => r.pass).length,
    topicCvAccuracy: stats.topicCvAccuracy,
    avgLatencyMs: lat.avg,
    p95LatencyMs: lat.p95,
    latency: lat,
    kbTotal: stats.total,
    categories: stats.categoryCount,
    sourceOrgs: stats.sourceOrgs,
    groups
  };

  const output = {
    generatedAt: startedAt.toISOString(),
    node: process.version,
    engine: { name: stats.name, version: stats.version, curatedAt: stats.curatedAt, kbTotal: stats.total, config: stats.config },
    summary,
    confusion,
    cases: results
  };
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(output, null, 2), 'utf8');

  // 控制台报告
  console.log('清源 · 自动化测试报告');
  console.log('知识库：' + stats.total + ' 条 / ' + stats.categoryCount + ' 个主题 / ' + stats.sourceOrgs + ' 家来源机构');
  console.log('用例：' + summary.total + ' 条，通过 ' + summary.passed + ' 条，失败 ' + summary.failed + ' 条');
  console.log('判定准确率：' + verdictCorrect + '/' + verdictResults.length + ' = ' + pct(summary.verdictAccuracy) + '%');
  console.log('输入校验：' + summary.errorPassed + '/' + summary.errorTotal + ' 通过');
  console.log('主题分类 5 折交叉验证准确率：' + (stats.topicCvAccuracy == null ? 'N/A' : pct(stats.topicCvAccuracy) + '%'));
  console.log('响应延迟：avg ' + lat.avg + ' ms, p50 ' + lat.p50 + ' ms, p95 ' + lat.p95 + ' ms, max ' + lat.max + ' ms（' + lat.samples + ' 次）');
  console.log('分组：');
  for (const [g, v] of Object.entries(groups)) console.log('  - ' + g + ': ' + v.passed + '/' + v.total + ' (' + pct(v.passed / v.total) + '%)');
  const failed = results.filter((r) => !r.pass);
  if (failed.length) {
    console.log('\n失败用例：');
    for (const f of failed) {
      console.log('  [' + f.id + '] 期望 ' + f.expected + '，实际 ' + f.actual + ' | ' + f.input + (f.topId ? ' | top=' + f.topId + ' score=' + f.topScore : ''));
    }
  }
  console.log('\n结果已写入 ' + OUT_FILE);
  process.exit(failed.length ? 1 : 0);
}

main();
