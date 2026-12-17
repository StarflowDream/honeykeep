#!/usr/bin/env node
// Honeykeep — 固定真实评测基线 runner（2026-12-17，配合 docs/MEMORY-UPGRADE.md）
//
// 用法（父进程只做只读快照 + 守卫；子进程才 import lib/memory.mjs）：
//   node scripts/memory-eval.mjs \
//     --live-db <memory.db> --vec-file <vectors.json> \
//     --embed-dir <embed-runtime 的临时副本> \
//     --cases <cases.json> [--modes keyword,hybrid,semantic] [--k 5] \
//     [--out report.json] [--report-only] [--verbose] [--keep]
//
// 隐私：
//   - cases 文件（含真实查询文本）由 --cases 给出，不入公开仓。
//   - 输出（stdout + --out）只含：case 别名、类型、排名/是否命中/延迟、聚合数字、
//     生产库/向量的哈希。永不打印 query、content、标题、关键词或完整记忆 id。
//
// 隔离（card-114 教训）：
//   - 父进程绝不 import lib/memory.mjs，也绝不使用宿主 env 里的 HONEYKEEP_*。
//   - 备份用只读连接 + SQLite backup() 到临时目录；向量复制到临时目录。
//   - 子进程在 import 之前把 HONEYKEEP_DB / HONEYKEEP_VEC_DIR / HONEYKEEP_EMBED_DIR
//     及旧别名 MEMORY_DB / MEMORY_VEC_DIR / MEOW_EMBED_DIR / DSH_MEMORY_HIT_DB
//     全部显式指向临时副本，并断言实际值。
//   - 跑前跑后对 --live-db 与 --vec-file 做 sha256/size/mtimeNs 守卫；变了则非零退出。
//   - semantic 模式若临时 embed-runtime 缺失，拒绝运行（避免库内静默退化后还被当语义基线）。
//
// case 格式见 docs/MEMORY-UPGRADE.md §3.2。退出码：0=跑完且未要求门禁或通过门禁；
// 1=门禁未过（--report-only 时忽略）；2=运行错误；3=生产库/向量在评测期间发生变化。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync, backup } from 'node:sqlite'

const SELF = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(SELF), '..')
const MODES = ['keyword', 'semantic', 'hybrid']
// 默认门禁（可由 cases.json 的 gate 覆盖）：语义是"命中/不误引/不拿旧条/不硬凑"的底线，
// 不是统计口径；数值在首轮基线后固定，改门禁须同时改 docs/MEMORY-UPGRADE.md。
const DEFAULT_GATE = {
  hitAtKRate: 0.8,
  hitAt1Rate: 0.6,
  misquoteRate: 0.2,
  forbiddenHits: 0,
  scopeLeaks: 0,
  noAnswerFalsePositive: 0,
}

function parseArgs(argv) {
  const o = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 0) { o[a.slice(2, eq)] = a.slice(eq + 1); continue }
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) { o[key] = next; i++ } else o[key] = true
    } else o._.push(a)
  }
  return o
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function fingerprint(file) {
  const st = fs.statSync(file, { bigint: true })
  return { sha256: sha256File(file), size: st.size.toString(), mtimeNs: st.mtimeNs.toString() }
}

function sidecars(file) {
  return ['-wal', '-shm', '-journal'].map((suffix) => {
    try {
      const st = fs.statSync(file + suffix, { bigint: true })
      return { suffix, exists: true, size: st.size.toString(), mtimeNs: st.mtimeNs.toString() }
    } catch {
      return { suffix, exists: false }
    }
  })
}

function samePath(a, b) {
  const na = path.resolve(a)
  const nb = path.resolve(b)
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

function r1(n) { return Math.round(n * 10) / 10 }
function r3(n) { return Math.round(n * 1000) / 1000 }
function ratio(a, b) { return b ? r3(a / b) : null }
function pct(n) { return (n * 100).toFixed(1) + '%' }
function pctl(sorted, p) {
  if (!sorted.length) return null
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}
function latencyStats(rows) {
  const vals = rows.map((x) => x.latencyMs).sort((a, b) => a - b)
  const sum = vals.reduce((a, b) => a + b, 0)
  return {
    mean: vals.length ? r1(sum / vals.length) : null,
    p50: pctl(vals, 50),
    p95: pctl(vals, 95),
    max: vals.length ? vals[vals.length - 1] : null,
    total: r1(sum),
    first: rows.length ? rows[0].latencyMs : null,
  }
}

function matchAny(id, prefixes) {
  return (prefixes || []).some((p) => typeof p === 'string' && p.length > 0 && id.startsWith(p))
}

function evaluateCase(c, ids, latencyMs) {
  const expected = Array.isArray(c.expected) ? c.expected : []
  const acceptable = Array.isArray(c.acceptable) ? c.acceptable : []
  const forbidden = Array.isArray(c.forbidden) ? c.forbidden : []
  const answerable = expected.length > 0
  const rank = ids.findIndex((id) => matchAny(id, expected)) // 0-based；-1=top-k 内没命中
  const hitAt1 = rank === 0
  const hitAtK = rank >= 0
  const misquote = answerable && ids.length > 0 && !matchAny(ids[0], [...expected, ...acceptable])
  const forbiddenHit = ids.some((id) => matchAny(id, forbidden))
  const falseAnswer = !answerable && ids.length > 0
  let scopeLeak = 0
  return {
    answerable,
    hasForbidden: forbidden.length > 0,
    hitAt1,
    hitAtK,
    mrr: hitAtK ? r3(1 / (rank + 1)) : 0,
    misquote,
    forbiddenHit,
    falseAnswer,
    scopeLeak,
    resultCount: ids.length,
    latencyMs: r1(latencyMs),
  }
}

function aggregateMode(rows, gate) {
  const answerable = rows.filter((r) => r.answerable)
  const noAnswer = rows.filter((r) => !r.answerable)
  const forbidden = rows.filter((r) => r.hasForbidden)
  const hitAt1Count = answerable.filter((r) => r.hitAt1).length
  const hitAtKCount = answerable.filter((r) => r.hitAtK).length
  const misquoteCount = answerable.filter((r) => r.misquote).length
  const forbiddenHits = rows.filter((r) => r.forbiddenHit).length
  const scopeLeaks = rows.reduce((a, r) => a + (r.scopeLeak || 0), 0)
  const noAnswerFalsePositive = noAnswer.filter((r) => r.falseAnswer).length
  const m = {
    cases: rows.length,
    answerableCases: answerable.length,
    noAnswerCases: noAnswer.length,
    hitAt1Count,
    hitAt1Rate: ratio(hitAt1Count, answerable.length) ?? 0,
    hitAtKCount,
    hitAtKRate: ratio(hitAtKCount, answerable.length) ?? 0,
    mrr: answerable.length ? r3(answerable.reduce((a, r) => a + r.mrr, 0) / answerable.length) : 0,
    misquoteCount,
    misquoteRate: ratio(misquoteCount, answerable.length) ?? 0,
    forbiddenCases: forbidden.length,
    forbiddenHits,
    scopeLeaks,
    noAnswerFalsePositive,
    noAnswerFalsePositiveRate: ratio(noAnswerFalsePositive, noAnswer.length) ?? 0,
    latencies: latencyStats(rows),
    errors: rows.filter((r) => r.error).length,
  }
  const checks = [
    ['hitAtKRate', m.hitAtKRate, '>=', gate.hitAtKRate],
    ['hitAt1Rate', m.hitAt1Rate, '>=', gate.hitAt1Rate],
    ['misquoteRate', m.misquoteRate, '<=', gate.misquoteRate],
    ['forbiddenHits', m.forbiddenHits, '<=', gate.forbiddenHits],
    ['scopeLeaks', m.scopeLeaks, '<=', gate.scopeLeaks],
    ['noAnswerFalsePositive', m.noAnswerFalsePositive, '<=', gate.noAnswerFalsePositive],
  ].map(([name, actual, op, limit]) => ({ name, actual, op, limit, pass: op === '>=' ? actual >= limit : actual <= limit }))
  m.gate = { thresholds: gate, checks, passed: checks.every((x) => x.pass) }
  return m
}

function aggregateByType(rows) {
  const groups = new Map()
  for (const r of rows) {
    if (!groups.has(r.type)) groups.set(r.type, [])
    groups.get(r.type).push(r)
  }
  const out = {}
  for (const [type, list] of groups) {
    const ans = list.filter((r) => r.answerable)
    const noAns = list.filter((r) => !r.answerable)
    out[type] = {
      cases: list.length,
      answerableCases: ans.length,
      hitAt1Count: ans.filter((r) => r.hitAt1).length,
      hitAtKCount: ans.filter((r) => r.hitAtK).length,
      misquoteCount: ans.filter((r) => r.misquote).length,
      forbiddenCases: list.filter((r) => r.hasForbidden).length,
      forbiddenHits: list.filter((r) => r.forbiddenHit).length,
      noAnswerCases: noAns.length,
      noAnswerFalsePositive: noAns.filter((r) => r.falseAnswer).length,
      latencies: latencyStats(list),
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// worker：只在 env 已钉到临时副本的独立子进程里运行
// ---------------------------------------------------------------------------
async function workerMain(argv) {
  const a = parseArgs(argv)
  const workDb = path.resolve(a['work-db'])
  const workVec = path.resolve(a['work-vec'])
  const embedDir = path.resolve(a['embed-dir'])
  const casesPath = path.resolve(a.cases)
  const outPath = path.resolve(a.out)
  const modes = String(a.modes || 'keyword').split(',').map((s) => s.trim()).filter(Boolean)
  const k = Math.max(1, Math.min(50, Number(a.k || 5)))

  // 断言：所有别名必须指向本进程被分配的临时路径。错一个就停，绝不"就近用生产"。
  const required = [
    ['HONEYKEEP_DB', workDb], ['MEMORY_DB', workDb], ['DSH_MEMORY_HIT_DB', workDb],
    ['HONEYKEEP_VEC_DIR', workVec], ['MEMORY_VEC_DIR', workVec],
    ['HONEYKEEP_EMBED_DIR', embedDir], ['MEOW_EMBED_DIR', embedDir],
  ]
  for (const [key, want] of required) {
    const got = process.env[key]
    if (!got) throw new Error('isolation: env ' + key + ' is not set')
    if (!samePath(got, want)) throw new Error('isolation: env ' + key + ' does not point at the temp path')
  }
  if (!fs.existsSync(workDb)) throw new Error('isolation: temp DB missing')

  const spec = JSON.parse(fs.readFileSync(casesPath, 'utf8'))
  const cases = Array.isArray(spec.cases) ? spec.cases : []
  if (!cases.length) throw new Error('cases file has no cases')
  for (const m of modes) if (!MODES.includes(m)) throw new Error('unsupported mode: ' + m)

  // 关键：env 已在 parent 里设好并在上面断言过，这里才 import（DEFAULT_DB/VEC_DIR/EMBED_DIR 是模块加载期常量）。
  const memory = await import(pathToFileURL(path.join(ROOT, 'lib', 'memory.mjs')).href)
  const embed = await import(pathToFileURL(path.join(ROOT, 'lib', 'embed-3ch.mjs')).href)
  const embedRuntimePresent = embed.embedRuntimePresent()
  const needEmbed = modes.some((m) => m === 'semantic' || m === 'hybrid')
  if (needEmbed && !embedRuntimePresent) {
    throw new Error('embed runtime missing in temp embed dir — refusing silent keyword-only degradation for semantic/hybrid')
  }

  const report = {
    schema: 'honeykeep-memory-eval-v1',
    k,
    caseCount: cases.length,
    modesRequested: modes,
    capabilities: {
      embedRuntimePresent,
      // 这是"临时副本里模型可用"，不代表模型质量；仅防止静默降级被当作语义结果。
      semanticPipelineAvailable: embedRuntimePresent,
    },
    modes: {},
  }

  for (const mode of modes) {
    const rows = []
    const gate = { ...DEFAULT_GATE, ...(spec.gate || {}) }
    for (const c of cases) {
      if (!c || typeof c.id !== 'string' || typeof c.query !== 'string') throw new Error('bad case entry')
      const params = c.params || {}
      const opts = { k, status: params.status || 'active' }
      if (params.project !== undefined) opts.project = params.project
      if (params.level !== undefined) opts.level = params.level
      if (params.days !== undefined) opts.days = params.days
      let results = []
      let error = null
      const t0 = performance.now()
      try {
        if (mode === 'keyword') results = memory.searchMemories(c.query, opts)
        else if (mode === 'semantic') results = await memory.searchMemoriesSemantic(c.query, opts)
        else results = await memory.searchMemoriesHybrid(c.query, opts)
      } catch (e) {
        error = (e && e.name) ? e.name : 'Error'
        results = []
      }
      const lat = performance.now() - t0
      results = Array.isArray(results) ? results.slice(0, k) : []
      const ids = results.map((r) => String(r?.id ?? ''))
      const row = evaluateCase(c, ids, lat, params.project)
      if (params.project !== undefined) {
        const wants = String(params.project).split(',').map((s) => s.trim()).filter(Boolean)
        row.scopeLeak = results.filter((r) => {
          const projs = String(r?.project || '').split(',').map((s) => s.trim())
          return !wants.some((p) => projs.includes(p))
        }).length
      }
      row.id = c.id
      row.type = c.type || 'untagged'
      row.error = error
      rows.push(row)
    }
    const m = aggregateMode(rows, gate)
    m.byType = aggregateByType(rows)
    m.perCase = rows
    report.modes[mode] = m
  }
  fs.writeFileSync(outPath, JSON.stringify(report, null, 1))
}

// ---------------------------------------------------------------------------
// parent：只读快照、守卫、调度 worker、打聚合摘要
// ---------------------------------------------------------------------------
function selfCheckEmbedDir(embedDir) {
  const entry = path.join(embedDir, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs')
  const model = path.join(embedDir, 'models', 'Xenova', 'bge-small-zh-v1.5', 'onnx', 'model.onnx')
  return fs.existsSync(entry) && fs.existsSync(model)
}

function fmtMode(name, m, verbose) {
  const L = []
  const g = m.gate
  L.push(`== mode=${name} ==`)
  L.push(`cases=${m.cases} answerable=${m.answerableCases} noAnswer=${m.noAnswerCases}`)
  L.push(`hit@1=${m.hitAt1Rate} (${m.hitAt1Count}/${m.answerableCases})  hit@k=${m.hitAtKRate} (${m.hitAtKCount}/${m.answerableCases})  MRR=${m.mrr}`)
  L.push(`misquote(top1非期望)=${m.misquoteCount}/${m.answerableCases} (${m.misquoteRate})  forbiddenHits=${m.forbiddenHits}/${m.forbiddenCases}  scopeLeaks=${m.scopeLeaks}  noAnswerFP=${m.noAnswerFalsePositive}/${m.noAnswerCases} (${m.noAnswerFalsePositiveRate})`)
  L.push(`latency(ms): first=${m.latencies.first} p50=${m.latencies.p50} p95=${m.latencies.p95} max=${m.latencies.max} total=${m.latencies.total}`)
  if (m.errors) L.push(`errors=${m.errors}`)
  L.push(`gate: ${g.passed ? 'PASS' : 'FAIL'} [${g.checks.map((c) => `${c.name} ${c.actual} ${c.op} ${c.limit} ${c.pass ? 'ok' : 'MISS'}`).join('; ')}]`)
  for (const [type, t] of Object.entries(m.byType)) {
    L.push(`  - ${type}: n=${t.cases} ans=${t.answerableCases} hit@1=${t.hitAt1Count} hit@k=${t.hitAtKCount} misquote=${t.misquoteCount} forbidden=${t.forbiddenHits}/${t.forbiddenCases} noAnsFP=${t.noAnswerFalsePositive}/${t.noAnswerCases} p50=${t.latencies.p50}ms`)
  }
  if (verbose) {
    for (const r of m.perCase) {
      if (!r.answerable ? r.falseAnswer : !r.hitAtK || r.misquote || r.forbiddenHit) {
        L.push(`  [verbose] ${r.id} type=${r.type} ans=${r.answerable} hit@1=${r.hitAt1} hit@k=${r.hitAtK} mrr=${r.mrr} misquote=${r.misquote} forbiddenHit=${r.forbiddenHit} falseAnswer=${r.falseAnswer} count=${r.resultCount} ${r.latencyMs}ms`)
      }
    }
  }
  return L.join('\n')
}

async function parentMain() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('usage: node scripts/memory-eval.mjs --live-db <db> --vec-file <vectors.json> [--embed-dir <temp embed-runtime>] --cases <cases.json> [--modes keyword,hybrid,semantic] [--k 5] [--out report.json] [--report-only] [--verbose] [--keep]')
    process.exit(0)
  }
  const liveDb = args['live-db'] ? path.resolve(String(args['live-db'])) : null
  const vecFile = args['vec-file'] ? path.resolve(String(args['vec-file'])) : null
  const casesPath = args.cases ? path.resolve(String(args.cases)) : null
  if (!liveDb || !vecFile || !casesPath) {
    console.error('missing required args: --live-db, --vec-file, --cases (see --help)')
    process.exit(2)
  }
  if (!fs.existsSync(liveDb) || !fs.existsSync(vecFile) || !fs.existsSync(casesPath)) {
    console.error('one of --live-db / --vec-file / --cases does not exist')
    process.exit(2)
  }
  const modes = String(args.modes || 'keyword,hybrid,semantic').split(',').map((s) => s.trim()).filter(Boolean)
  for (const m of modes) if (!MODES.includes(m)) { console.error('unsupported mode: ' + m); process.exit(2) }
  const spec = JSON.parse(fs.readFileSync(casesPath, 'utf8'))
  const k = Math.max(1, Math.min(50, Number(args.k || spec.k || 5)))
  const needEmbed = modes.some((m) => m === 'semantic' || m === 'hybrid')
  const embedArg = args['embed-dir'] ? path.resolve(String(args['embed-dir'])) : null
  if (needEmbed) {
    const knownLiveEmbed = path.join(os.homedir(), '.dsh', 'honeykeep', 'embed-runtime')
    if (!embedArg) {
      console.error('--embed-dir required for semantic/hybrid modes: copy embed-runtime to a temp dir first')
      process.exit(2)
    }
    if (samePath(embedArg, knownLiveEmbed) && !args['allow-live-embed']) {
      console.error('refusing --embed-dir pointing at the production embed-runtime; copy it to a temp dir first (or pass --allow-live-embed for a strictly read-only use)')
      process.exit(2)
    }
    if (!selfCheckEmbedDir(embedArg)) {
      console.error('embed runtime not found in --embed-dir (need transformers.node.mjs + bge-small-zh-v1.5 model.onnx); copy it to a temp dir first')
      process.exit(2)
    }
  }
  const startedAt = new Date().toISOString()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'honeykeep-eval-'))
  const workHome = path.join(work, 'home')
  const workVec = path.join(work, 'memory-vec')
  const workDb = path.join(work, 'memory.db')
  fs.mkdirSync(workVec, { recursive: true })
  fs.mkdirSync(workHome, { recursive: true })
  fs.mkdirSync(path.join(work, 'dsh-home'), { recursive: true })
  const embedDir = embedArg || path.join(work, 'embed-runtime')
  let exitCode = 0
  try {
    const guardBefore = { at: new Date().toISOString(), db: fingerprint(liveDb), vec: fingerprint(vecFile), dbSidecars: sidecars(liveDb) }
    const src = new DatabaseSync(liveDb, { readOnly: true })
    let pages = 0
    try { pages = await backup(src, workDb) } finally { src.close() }
    fs.copyFileSync(vecFile, path.join(workVec, 'vectors.json'))

    const workerArgs = [
      '--worker', '--work-db', workDb, '--work-vec', workVec, '--embed-dir', embedDir,
      '--cases', casesPath, '--modes', modes.join(','), '--k', String(k),
      '--out', path.join(work, 'worker-report.json'),
    ]
    // host 可能继承 HONEYKEEP_*/MEMORY_*/MEOW_EMBED_DIR（card-114）→ 全部显式覆盖到临时路径。
    const env = {
      ...process.env,
      HONEYKEEP_HOME: workHome,
      HONEYKEEP_DB: workDb,
      MEMORY_DB: workDb,
      DSH_MEMORY_HIT_DB: workDb,
      HONEYKEEP_VEC_DIR: workVec,
      MEMORY_VEC_DIR: workVec,
      HONEYKEEP_EMBED_DIR: embedDir,
      MEOW_EMBED_DIR: embedDir,
      DSH_HOME: path.join(work, 'dsh-home'),
    }
    const child = spawnSync(process.execPath, [SELF, ...workerArgs], { env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 900000 })
    if (child.error || child.status !== 0) {
      console.error('worker failed (exit=' + (child.status ?? 'spawn-error') + ')' + (child.error ? ': ' + child.error.message : ''))
      if (child.stderr) console.error(String(child.stderr).slice(0, 2000))
      process.exit(2)
    }
    const workerReport = JSON.parse(fs.readFileSync(path.join(work, 'worker-report.json'), 'utf8'))
    const guardAfter = { at: new Date().toISOString(), db: fingerprint(liveDb), vec: fingerprint(vecFile), dbSidecars: sidecars(liveDb) }
    const unchanged = (x, y) => x.sha256 === y.sha256 && x.size === y.size && x.mtimeNs === y.mtimeNs
    const liveUnchanged = unchanged(guardBefore.db, guardAfter.db)
      && unchanged(guardBefore.vec, guardAfter.vec)
      && JSON.stringify(guardBefore.dbSidecars) === JSON.stringify(guardAfter.dbSidecars)

    const finalReport = {
      ...workerReport,
      snapshot: {
        backupPages: pages,
        dbBytes: Number(guardBefore.db.size),
        vecBytes: Number(guardBefore.vec.size),
      },
      guard: {
        atStart: guardBefore,
        atEnd: guardAfter,
        liveUnchanged,
        note: 'live db and vectors read only for snapshot/guard; evaluation ran on temp copy. If liveUnchanged=false, another process wrote to live during the run — this runner cannot tell who; rerun or investigate.',
      },
      run: { startedAt, finishedAt: new Date().toISOString(), modes, k, node: process.version, platform: process.platform },
    }

    console.log('snapshot: db pages=' + pages + ' bytes=' + guardBefore.db.size + ' sha256=' + guardBefore.db.sha256.slice(0, 16) + '…; vec bytes=' + guardBefore.vec.size + ' sha256=' + guardBefore.vec.sha256.slice(0, 16) + '…')
    console.log('live guard: db+vec+sidecars unchanged=' + liveUnchanged + ' (sha256/size/mtimeNs before==after)')
    console.log('capabilities: embedRuntimePresent(temp copy)=' + workerReport.capabilities.embedRuntimePresent + '; modes=' + modes.join(','))
    let allPass = true
    for (const mode of modes) {
      const m = workerReport.modes[mode]
      if (!gatedMode(m)) allPass = false
      console.log('')
      console.log(fmtMode(mode, m, args.verbose === true))
    }
    console.log('')
    if (args.out) {
      fs.mkdirSync(path.dirname(path.resolve(String(args.out))), { recursive: true })
      fs.writeFileSync(path.resolve(String(args.out)), JSON.stringify(finalReport, null, 1) + '\n')
      console.log('report written: ' + path.resolve(String(args.out)))
    }
    if (!liveUnchanged) {
      console.error('[GUARD FAIL] live memory.db or vectors changed during evaluation; treat numbers as suspect and rerun')
      exitCode = 3
    } else if (!args['report-only']) {
      console.log(allPass ? '[PASS] all modes passed gate on unchanged live snapshot' : '[FAIL] at least one mode missed gate')
      exitCode = allPass ? 0 : 1
    } else {
      console.log('[report-only] gate exit suppressed; live guard ok')
      exitCode = 0
    }
  } finally {
    if (args.keep === true) console.log('workdir kept: ' + work)
    else {
      try {
        const tmpBase = path.resolve(os.tmpdir()).toLowerCase()
        if (path.resolve(work).toLowerCase().startsWith(tmpBase + path.sep) && path.basename(work).startsWith('honeykeep-eval-')) {
          fs.rmSync(work, { recursive: true, force: true })
        }
      } catch { /* cleanup best-effort */ }
    }
  }
  process.exit(exitCode)
}

function gatedMode(m) {
  return !!(m && m.gate && m.gate.passed)
}

if (process.argv[2] === '--worker') {
  try {
    await workerMain(process.argv.slice(3))
  } catch (e) {
    // 只打印错误名/消息；不发 query、不发正文。
    console.error('worker error: ' + (e && e.message ? e.message : String(e)))
    process.exit(2)
  }
  process.exit(0)
}

await parentMain()
