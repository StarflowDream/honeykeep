#!/usr/bin/env node
// Honeykeep — P1 行为级「使用反馈闭环」合成回放（2026-12-17）
//
// 这不是真人任务验收，也不是线上行为基线：只在 os.tmpdir() 的全新合成库上，用两段完全相同的
// 词面元数据（A/B 仅内容/时间不同）模拟「检索 → 选对 A → 给 cited/outcome_good → 后续同义查询
// 排序改善」。全部数据是合成的，不碰任何真实记忆库；不需要 embed 运行时（keyword 模式；
// hybrid 在无 embed 时自然退化为 keyword 通道，一并记录作参考）。
//
// 用法：node scripts/memory-behavior-eval.mjs [--out <report.json>] [--keep]
// 退出码：0=回放通过（after NDCG/MRR/top1 改善且乘子有界）；1=回放未通过；2=参数错误。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const args = { out: null, keep: false }
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--out') args.out = process.argv[++i] || null
  else if (process.argv[i] === '--keep') args.keep = true
  else { console.error('usage: node scripts/memory-behavior-eval.mjs [--out report.json] [--keep]'); process.exit(2) }
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'honeykeep-behavior-eval-'))
const home = path.join(work, 'home')
const dbFile = path.join(work, 'behavior.db')
const vecDir = path.join(work, 'memory-vec')
const embedDir = path.join(work, 'embed-runtime')
// 在任何 import 之前把全部别名钉到本次临时目录（防宿主 env 把测试带回生产）。
Object.assign(process.env, {
  HONEYKEEP_HOME: home, HONEYKEEP_DB: dbFile, MEMORY_DB: dbFile, DSH_MEMORY_HIT_DB: dbFile,
  HONEYKEEP_VEC_DIR: vecDir, MEMORY_VEC_DIR: vecDir, HONEYKEEP_EMBED_DIR: embedDir, MEOW_EMBED_DIR: embedDir,
  DSH_HOME: path.join(work, 'dsh-home'),
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const r4 = (n) => Math.round(n * 10000) / 10000
const mean = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0

// 二值相关性（只有目标 A 相关=1，其余=0）下的指标；NDCG@5 的 IDCG=1（只有一条相关）。
function metrics(rowsByQuery, targetId, k = 5) {
  let dcg = 0, mrr = 0, top1 = 0, top5hit = 0, precision1 = 0
  for (const rows of rowsByQuery) {
    const ids = rows.slice(0, k).map((r) => r.id)
    const rank = ids.indexOf(targetId) // 0-based
    if (rank >= 0) {
      dcg += 1 / Math.log2(rank + 2)
      mrr += 1 / (rank + 1)
      top5hit += 1
    }
    if (rank === 0) { top1++; precision1++ }
  }
  const n = rowsByQuery.length || 1
  return {
    queries: rowsByQuery.length,
    ndcg5: r4(dcg / n),
    mrr5: r4(mrr / n),
    precision1: r4(precision1 / n),
    top1HitRate: r4(top1 / n),
    top5HitRate: r4(top5hit / n),
  }
}

let exitCode = 0
let report = null
try {
  const m = await import(new URL('../lib/memory.mjs', import.meta.url).href)
  const P = '行为回放-合成项目'
  const KW = ['蓝色茶壶', '窗台', '摆放测试']
  const A = m.rememberMemory({ level: 'fact', project: P, content: '合成候选甲：关于茶具摆放的说明一。', title: '摆放测试', keywords: KW, dbFile })
  await sleep(15) // 保证 B 的 updated_at 严格晚于 A（无反馈时的并列 tie-break）
  const B = m.rememberMemory({ level: 'fact', project: P, content: '合成候选乙：关于茶具摆放的说明二。', title: '摆放测试', keywords: KW, dbFile })
  const TRAIN_QUERIES = ['蓝色茶壶 窗台 摆放测试']
  const HOLDOUT_QUERIES = [
    '窗台上的蓝色茶壶摆在哪',
    '蓝色茶壶放在窗台什么位置',
    '摆放测试：窗台 蓝色茶壶',
    '摆放测试 蓝色茶壶 窗台',
  ]
  const runAll = async (queries, mode) => {
    const out = []
    for (const q of queries) {
      const rows = mode === 'hybrid'
        ? await m.searchMemoriesHybrid(q, { project: P, k: 5 }, dbFile)
        : m.searchMemories(q, { project: P, k: 5 }, dbFile)
      out.push(rows)
    }
    return out
  }
  const baselineKeyword = await runAll(HOLDOUT_QUERIES, 'keyword')
  const baselineHybrid = await runAll(HOLDOUT_QUERIES, 'hybrid')
  const beforeKeyword = metrics(baselineKeyword, A.id)
  const beforeHybrid = metrics(baselineHybrid, A.id)
  // 合成使用闭环：先检索训练 query → 选中正确的 A → 记 1 条弱 cited + 3 条外部可核对 outcome_good
  // （训练 query 与 holdout 同义但不同表述；仅改排序反馈，不改库内容/不新增记忆）。
  const trainRows = await runAll(TRAIN_QUERIES, 'keyword')
  const trainTop = trainRows[0].map((r) => r.id)
  const trainTargetFound = trainTop.includes(A.id)
  const events = []
  if (trainTargetFound) {
    events.push(m.recordUsage({ memoryId: A.id, signal: 'cited', source: 'agent', taskId: 'train-cited-1', turnId: 'turn-1' }, dbFile))
    for (let i = 1; i <= 3; i++) {
      events.push(m.recordUsage({ memoryId: A.id, signal: 'outcome_good', source: 'verifier', taskId: 'train-verifier-' + i, outcome: 'verified', evidence: 'urn:synthetic:behavior:' + i }, dbFile))
    }
  }
  const usageScore = m.getUsageScore(A.id, dbFile)
  const afterKeyword = metrics(await runAll(HOLDOUT_QUERIES, 'keyword'), A.id)
  const afterHybrid = metrics(await runAll(HOLDOUT_QUERIES, 'hybrid'), A.id)
  const gap = (after, before, f) => r4(after[f] - before[f])
  const checks = {
    trainTargetInTop5: trainTargetFound,
    allFeedbackAdded: events.length === 4 && events.every((e) => e.ok && e.added === true),
    multiplierBounded: usageScore.multiplier >= 0.9 && usageScore.multiplier <= 1.1 && usageScore.multiplier > 1,
    keywordNdcgImproved: afterKeyword.ndcg5 > beforeKeyword.ndcg5,
    keywordTop1Improved: afterKeyword.top1HitRate > beforeKeyword.top1HitRate,
    keywordMrrImproved: afterKeyword.mrr5 > beforeKeyword.mrr5,
    hybridNdcgNonDecreasing: afterHybrid.ndcg5 >= beforeHybrid.ndcg5,
  }
  const pass = Object.values(checks).every(Boolean)
  report = {
    schema: 'honeykeep-behavior-replay-v1',
    kind: 'synthetic-behavior-replay',
    notRealTaskAcceptance: true,
    note: '合成回放：仅两段元数据相同的合成记忆 + 同义查询，模拟 检索→选对 A→cited/outcome_good→后续查询排序改善；不是真人任务验收、不是线上 NDCG；无 embed 运行时，hybrid 走 keyword 退化通道。',
    generatedAt: new Date().toISOString(),
    setup: {
      project: P,
      memories: 2,
      relevantIdPrefix: A.id.slice(0, 9),
      distractorIdPrefix: B.id.slice(0, 9),
      trainQueries: TRAIN_QUERIES.length,
      holdoutQueries: HOLDOUT_QUERIES.length,
      mode: 'keyword (+ hybrid fallback, no embed runtime)',
    },
    before: { keyword: beforeKeyword, hybrid: beforeHybrid },
    feedback: { events: events.map((e) => ({ ok: e.ok, added: e.added, signal: e.signal, weight: e.weight, id: e.id })), usageScore },
    after: { keyword: afterKeyword, hybrid: afterHybrid },
    delta: {
      keyword: { ndcg5: gap(afterKeyword, beforeKeyword, 'ndcg5'), mrr5: gap(afterKeyword, beforeKeyword, 'mrr5'), precision1: gap(afterKeyword, beforeKeyword, 'precision1'), top1HitRate: gap(afterKeyword, beforeKeyword, 'top1HitRate') },
      hybrid: { ndcg5: gap(afterHybrid, beforeHybrid, 'ndcg5'), mrr5: gap(afterHybrid, beforeHybrid, 'mrr5'), precision1: gap(afterHybrid, beforeHybrid, 'precision1'), top1HitRate: gap(afterHybrid, beforeHybrid, 'top1HitRate') },
    },
    checks,
    pass,
  }
  if (!pass) exitCode = 1
  console.log('[behavior-replay] synthetic, not real-task acceptance | keyword NDCG@5 ' + beforeKeyword.ndcg5 + ' -> ' + afterKeyword.ndcg5 + ' | top1 ' + beforeKeyword.top1HitRate + ' -> ' + afterKeyword.top1HitRate + ' | multiplier ' + usageScore.multiplier + ' | ' + (pass ? 'PASS' : 'FAIL'))
  if (args.keep) console.log('workdir kept: ' + work)
} catch (e) {
  console.error('behavior eval error: ' + (e && e.message ? e.message : String(e)))
  exitCode = 2
} finally {
  if (!args.keep) {
    try {
      const tmpBase = path.resolve(os.tmpdir()).toLowerCase()
      if (path.resolve(work).toLowerCase().startsWith(tmpBase + path.sep) && path.basename(work).startsWith('honeykeep-behavior-eval-')) fs.rmSync(work, { recursive: true, force: true })
    } catch { /* best-effort cleanup */ }
  }
}
if (report && args.out) {
  fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true })
  fs.writeFileSync(path.resolve(args.out), JSON.stringify(report, null, 1) + '\n')
  console.log('report written: ' + path.resolve(args.out))
}
process.exit(exitCode)
