#!/usr/bin/env node
// Honeykeep — live 数据副本兼容性 / 回滚演练
//
// 用法：
//   node test/live-copy-drill.mjs --source <path-to-live-memory.db> [--live-module <path-to-live-memory.mjs>]
//
// 安全约定：
//   - --source 只用只读连接 + SQLite 在线备份（node:sqlite backup）读取，不写入源库；
//   - 所有读写演练发生在 os.tmpdir() 下的临时副本，结束即清理；
//   - 输出只含 schema 元数据、行数/聚合计数与 PASS/FAIL，不打印正文、标题、关键词、项目名或 id；
//   - 不带 --source 时只打印用法并正常退出（这样 `node --test test/` 扫到本文件也不会报错）；
//   - 库路径不写死，必须由参数给出。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync, backup } from 'node:sqlite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function usage() {
  console.log('usage: node test/live-copy-drill.mjs --source <path-to-memory.db> [--live-module <path-to-live-memory.mjs>]')
}

function parseArgs(argv) {
  const out = { source: null, liveModule: null, help: false, bad: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--source' || a === '-s') out.source = argv[++i] ?? null
    else if (a.startsWith('--source=')) out.source = a.slice('--source='.length)
    else if (a === '--live-module') out.liveModule = argv[++i] ?? null
    else if (a.startsWith('--live-module=')) out.liveModule = a.slice('--live-module='.length)
    else if (a === '--help' || a === '-h') out.help = true
    else if (!a.startsWith('-') && !out.source) out.source = a
    else if (out.bad === null) out.bad = a
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.help) { usage(); process.exit(0) }
if (args.bad) { console.error('unknown argument: ' + args.bad); usage(); process.exit(2) }
if (!args.source) {
  // `node --test test/` 会把 test/ 下的文件都当测试文件跑；无参数时安全空跑。
  usage()
  process.exit(0)
}

const SOURCE = path.resolve(args.source)
if (!fs.existsSync(SOURCE) || !fs.statSync(SOURCE).isFile()) {
  console.error('source DB not found: ' + SOURCE)
  process.exit(2)
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function fingerprint(file) {
  const s = fs.statSync(file, { bigint: true })
  return { hash: sha256File(file), size: s.size.toString(), mtimeNs: s.mtimeNs.toString() }
}

function sidecars(file) {
  return ['-wal', '-shm', '-journal'].map((suffix) => {
    try {
      const s = fs.statSync(file + suffix, { bigint: true })
      return { suffix, exists: true, size: s.size.toString(), mtimeNs: s.mtimeNs.toString() }
    } catch {
      return { suffix, exists: false }
    }
  })
}

function sameFingerprint(a, b) {
  return a.hash === b.hash && a.size === b.size && a.mtimeNs === b.mtimeNs
}

function normalizeSql(sql) {
  return String(sql ?? '').replace(/\s+/g, ' ').trim()
}

function readSchema(file) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    const cols = {}
    for (const t of tables) {
      const name = String(t.name).replace(/"/g, '""')
      cols[t.name] = db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => [c.name, c.type, c.notnull, c.dflt_value, c.pk])
    }
    const extras = db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND type <> 'table' ORDER BY type, name").all()
    return { tables, cols, extras }
  } finally {
    db.close()
  }
}

let tmpRoot = null
let passed = 0
const failures = []
let exitCode = 0

function check(condition, label) {
  if (condition) {
    passed++
    console.log('[PASS] ' + label)
    return true
  }
  failures.push(label)
  console.log('[FAIL] ' + label)
  return false
}

function must(condition, label) {
  if (!check(condition, label)) throw new Error('check failed: ' + label)
}

try {
  const before = { fp: fingerprint(SOURCE), sidecars: sidecars(SOURCE) }

  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'honeykeep-live-drill-'))
  const snapshotDir = path.join(tmpRoot, 'snapshot')
  fs.mkdirSync(snapshotDir)
  const COPY = path.join(snapshotDir, 'memory.db')

  // 1) 一致性快照：只读连接打开源库，用 SQLite 在线备份写到临时目录。
  const srcDb = new DatabaseSync(SOURCE, { readOnly: true })
  let pages = 0
  try {
    pages = await backup(srcDb, COPY)
  } finally {
    srcDb.close()
  }
  must(fs.existsSync(COPY) && fs.statSync(COPY).size > 0, 'SQLite online backup from read-only source -> temp snapshot (' + pages + ' pages, ' + fs.statSync(COPY).size + ' bytes)')
  const copySnapshotHash = sha256File(COPY)

  // 2) 所有 HONEYKEEP_*/MEMORY_* 变量都指向临时目录；必须在 import('../lib/memory.mjs') 之前设好。
  const HOME = path.join(tmpRoot, 'home')
  const VEC = path.join(HOME, 'memory-vec')
  const EMBED = path.join(HOME, 'embed-runtime')
  fs.mkdirSync(HOME, { recursive: true })
  process.env.HONEYKEEP_HOME = HOME
  process.env.HONEYKEEP_DB = COPY
  process.env.HONEYKEEP_VEC_DIR = VEC
  process.env.HONEYKEEP_EMBED_DIR = EMBED
  // 旧变量也显式指向副本，防止外部环境把任何一条路径带回真库/真缓存。
  process.env.MEMORY_DB = COPY
  process.env.MEMORY_VEC_DIR = VEC
  process.env.MEOW_EMBED_DIR = EMBED
  process.env.DSH_MEMORY_HIT_DB = COPY
  process.env.DSH_HOME = path.join(tmpRoot, 'dsh-home')

  const m = await import(pathToFileURL(path.join(ROOT, 'lib', 'memory.mjs')).href)
  const mh = await import(pathToFileURL(path.join(ROOT, 'lib', 'memory-hit.mjs')).href)

  // 3) 可选的 API 面比较：只比较导出名、签名、函数体文本；不调用 live 模块的函数。
  if (args.liveModule) {
    const livePath = path.resolve(args.liveModule)
    if (!fs.existsSync(livePath)) throw new Error('live module not found: ' + livePath)
    const live = await import(pathToFileURL(livePath).href)
    const names = (mod) => Object.keys(mod).filter((k) => typeof mod[k] === 'function').sort()
    const cleanNames = names(m)
    const liveNames = names(live)
    must(JSON.stringify(cleanNames) === JSON.stringify(liveNames), 'API exports identical: ' + cleanNames.length + ' functions')
    const signature = (fn) => {
      const src = String(fn)
      const brace = src.indexOf('{')
      return src.slice(0, brace < 0 ? src.length : brace).replace(/\s+/g, ' ').trim()
    }
    const sigDiffs = cleanNames.filter((k) => signature(m[k]) !== signature(live[k]))
    must(sigDiffs.length === 0, 'API signatures identical for all exported functions')
    const bodyDiffs = cleanNames.filter((k) => String(m[k]) !== String(live[k]))
    console.log('       body differences: ' + (bodyDiffs.length ? bodyDiffs.join(', ') : 'none'))
    must(bodyDiffs.length === 0 || (bodyDiffs.length === 1 && bodyDiffs[0] === 'rememberMemory'), 'only expected body difference: rememberMemory (sourceSession default)')
  }

  // 4) schema：用 clean 模块在临时目录建一个空参考库，再与 live 副本逐表逐列比对。
  const REF = path.join(tmpRoot, 'reference.db')
  m.stats(REF)
  const refSchema = readSchema(REF)
  const copySchema = readSchema(COPY)
  must(refSchema.tables.length > 0, 'reference schema created from clean module: ' + refSchema.tables.map((t) => t.name).join(', '))
  for (const t of refSchema.tables) {
    const name = t.name
    const cols = copySchema.cols[name]
    must(Array.isArray(cols), 'schema.' + name + ': table exists in live snapshot')
    must(JSON.stringify(cols) === JSON.stringify(refSchema.cols[name]), 'schema.' + name + ': ' + cols.length + ' columns match clean DDL')
    const liveSql = copySchema.tables.find((x) => x.name === name)?.sql
    must(normalizeSql(liveSql) === normalizeSql(t.sql), 'schema.' + name + ': table SQL matches (whitespace-normalized)')
  }
  const extraTables = copySchema.tables.filter((t) => !refSchema.tables.some((r) => r.name === t.name)).map((t) => t.name)
  check(extraTables.length === 0, 'no unexpected tables in live snapshot' + (extraTables.length ? ' (found: ' + extraTables.join(', ') + ')' : ''))
  const extraObjects = copySchema.extras.filter((x) => !refSchema.extras.some((r) => r.type === x.type && r.name === x.name))
  check(extraObjects.length === 0, 'no extra indexes/triggers/views in live snapshot' + (extraObjects.length ? ' (found ' + extraObjects.length + ')' : ''))

  // integrity + 原始计数
  const probeDb = new DatabaseSync(COPY, { readOnly: true })
  let integrity = ''
  let rawMemories = 0
  let rawEvents = 0
  let badKeywords = 0
  try {
    integrity = probeDb.prepare('PRAGMA integrity_check').get()?.integrity_check ?? ''
    rawMemories = probeDb.prepare('SELECT COUNT(*) AS c FROM memories').get().c
    rawEvents = probeDb.prepare('SELECT COUNT(*) AS c FROM memory_events').get().c
    try {
      badKeywords = probeDb.prepare('SELECT COUNT(*) AS c FROM memories WHERE json_valid(keywords) = 0').get().c
    } catch { /* 老 SQLite 没 JSON1 就跳过这项统计 */ }
  } finally {
    probeDb.close()
  }
  must(integrity === 'ok', 'PRAGMA integrity_check = ok')

  const base = m.stats(COPY)
  must(Number(base.total) > 0, 'snapshot has memories: ' + base.total + ' (refuse empty DB)')
  must(base.total === rawMemories && base.events === rawEvents, 'stats() counts match raw SQL: memories=' + base.total + ', events=' + base.events)
  const compact = (rows, key) => rows.map((r) => (r[key] ?? 'null') + ':' + r.c).sort().join(', ')
  console.log('       byLevel={' + compact(base.byLevel, 'level') + '} byStatus={' + compact(base.byStatus, 'status') + '}')
  console.log('       invalid keywords JSON rows: ' + badKeywords)

  // 5) 只读检索（全部走 clean 模块；不打印检索词/命中内容/id）
  const rows = m.loadMemories(COPY)
  must(rows.length === base.total, 'loadMemories(copy) returns all ' + base.total + ' rows, keywords parsed as arrays: ' + rows.every((r) => Array.isArray(r.keywords)))

  const candidates = []
  const seenCandidates = new Set()
  for (const r of rows) {
    if (r.status !== 'active') continue
    for (const kw of r.keywords || []) {
      const s = String(kw).trim()
      if (s.length >= 2 && !seenCandidates.has(s)) { seenCandidates.add(s); candidates.push(s) }
    }
  }
  candidates.sort((a, b) => b.length - a.length)
  const probePool = candidates.slice(0, 150)
  let probe = null
  let hits = null
  for (const c of probePool) {
    const got = m.searchMemories(c, { k: 5 }, COPY)
    if (got.length) { probe = c; hits = got; break }
  }
  must(hits !== null, 'searchMemories(copy) returns hits (probe derived in-memory, not printed)')
  must(hits.every((r) => rows.some((x) => x.id === r.id)), 'keyword hits all reference rows present in snapshot')
  console.log('       keyword retrieval: hits=' + hits.length + ' (probe hidden)')

  const projectRow = rows.find((r) => r.status === 'active' && String(r.project || '').trim())
  if (projectRow) {
    const project = String(projectRow.project).split(',')[0].trim()
    const pj = m.memoryProject(project, { k: 1 }, COPY)
    must(pj && pj.total >= 1 && pj.items.length === 1, 'memoryProject(copy) works: total=' + (pj ? pj.total : 'n/a') + ', items=' + (pj ? pj.items.length : 'n/a') + ' (project name hidden)')
  } else {
    console.log('[SKIP] memoryProject: no active row has a non-empty project')
  }

  let hit = null
  for (const c of probePool) {
    hit = mh.buildHit(c, { topK: 3, dbFile: COPY })
    if (hit && Array.isArray(hit.ids) && hit.ids.length) break
  }
  must(hit && Array.isArray(hit.ids) && hit.ids.length > 0, 'memory-hit buildHit(opts.dbFile=copy) works: ids=' + (hit && hit.ids ? hit.ids.length : 0) + ' (text hidden)')

  const semantic = await m.searchMemoriesSemantic(probe, { k: 3 }, COPY)
  check(Array.isArray(semantic), 'semantic entry is safe without runtime in temp env (returns array, length=' + semantic.length + ' => keyword fallback; not a semantic acceptance)')

  check(sha256File(COPY) === copySnapshotHash, 'read-only retrieval left the temp snapshot bytes unchanged')

  // 6) 写入演练：只写临时副本，读回计数。
  const marker = 'honeykeep-cutover-drill-' + crypto.randomUUID()
  const project = '__honeykeep_drill__'
  const kwA = 'honeykeep-drill-kw-a'
  const kwB = 'honeykeep-drill-kw-b'
  const created = m.rememberMemory({ level: 'fact', project, content: marker, keywords: [kwA], importance: 2, title: 'honeykeep drill', dbFile: COPY })
  must(created && typeof created.id === 'string' && created.id.startsWith('own-'), 'rememberMemory(copy) created a new drill row')
  must(created.deduped !== true, 'drill row is a fresh insert (not deduped)')
  const s1 = m.stats(COPY)
  must(s1.total === base.total + 1 && s1.events === base.events + 1, 'after insert: memories +1 (' + s1.total + '), events +1 (' + s1.events + ')')
  const createdRow = m.loadMemories(COPY).find((r) => r.id === created.id)
  must(createdRow && createdRow.status === 'active' && createdRow.source_session === 'honeykeep', 'new row is active and source_session defaults to honeykeep (clean implementation)')

  const dedup = m.rememberMemory({ level: 'fact', project, content: '  ' + marker + '\n', keywords: [kwB], importance: 4, title: 'honeykeep drill', dbFile: COPY })
  must(dedup && dedup.deduped === true && dedup.id === created.id, 'whitespace-normalized duplicate reuses same id (deduped=true)')
  const s2 = m.stats(COPY)
  must(s2.total === s1.total && s2.events === s1.events + 1, 'after dedupe: memories unchanged (' + s2.total + '), events +1 (' + s2.events + ')')
  const dedupRow = m.loadMemories(COPY).find((r) => r.id === created.id)
  must(Number(dedupRow.importance) === 4, 'dedupe keeps max importance (4)')
  must(Array.isArray(dedupRow.keywords) && dedupRow.keywords.length === 2, 'dedupe merges keywords (2)')

  const updated = m.updateMemory(created.id, { status: 'archived', content: marker + '-archived' }, COPY)
  must(updated && updated.ok === true && updated.status === 'archived', 'updateMemory(copy) archives the drill row')
  const s3 = m.stats(COPY)
  must(s3.total === s2.total && s3.events === s2.events + 1, 'after archive: memories unchanged (' + s3.total + '), events +1 (' + s3.events + ')')
  const activeHits = m.searchMemories(kwA, { status: 'active', k: 10 }, COPY)
  must(!activeHits.some((r) => r.id === created.id), 'archived drill row excluded from active search')
  const allHits = m.searchMemories(kwA, { status: 'all', k: 10 }, COPY)
  must(allHits.some((r) => r.id === created.id), 'archived drill row retrievable with status=all')

  const copyAfterWrites = sha256File(COPY)
  check(copyAfterWrites !== copySnapshotHash, 'temp copy bytes changed by write drill (writes landed only on copy)')

  // 7) 源库未触碰（sha256/size/mtime + sidecars）。
  const after = { fp: fingerprint(SOURCE), sidecars: sidecars(SOURCE) }
  must(sameFingerprint(before.fp, after.fp), 'ORIGINAL DB untouched: sha256 + size + mtime unchanged')
  must(JSON.stringify(before.sidecars) === JSON.stringify(after.sidecars), 'ORIGINAL DB sidecars (-wal/-shm/-journal) unchanged')
  console.log('original fingerprint: sha256=' + before.fp.hash.slice(0, 12) + '… (full value not printed); matches source before/after')

  if (failures.length) {
    console.log('RESULT: FAIL (' + passed + ' passed, ' + failures.length + ' failed)')
    exitCode = 1
  } else {
    console.log('RESULT: PASS (' + passed + ' checks)')
  }
} catch (e) {
  console.error('[FAIL] ' + (e && e.message ? e.message : String(e)))
  exitCode = 1
} finally {
  if (tmpRoot) {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch (e) {
      console.error('[WARN] temp cleanup failed: ' + tmpRoot)
      exitCode = 1
    }
  }
}
process.exit(exitCode)
