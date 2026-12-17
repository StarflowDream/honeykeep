// 蜜藏 Honeykeep — 干净环境自测（不碰任何个人数据：HONEYKEEP_HOME 指向临时目录）
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'honeykeep-test-'))
process.env.HONEYKEEP_HOME = home
process.env.DSH_HOME = path.join(home, 'dsh-home')
// 2026-12-17 隔离修复（card-114 同类坑）：宿主可能已导出 HONEYKEEP_DB / HONEYKEEP_VEC_DIR /
// HONEYKEEP_EMBED_DIR 指向活库；只设 HONEYKEEP_HOME 不够（clean 模块优先级是
// HONEYKEEP_DB > MEMORY_DB > HONEYKEEP_HOME）。必须在 import 之前把所有别名钉到临时目录。
const DB_FILE = path.join(home, 'memory.db')
const VEC_DIR = path.join(home, 'memory-vec')
const EMBED_DIR = path.join(home, 'embed-runtime')
Object.assign(process.env, {
  HONEYKEEP_DB: DB_FILE, MEMORY_DB: DB_FILE, DSH_MEMORY_HIT_DB: DB_FILE,
  HONEYKEEP_VEC_DIR: VEC_DIR, MEMORY_VEC_DIR: VEC_DIR,
  HONEYKEEP_EMBED_DIR: EMBED_DIR, MEOW_EMBED_DIR: EMBED_DIR,
})

const m = await import('../lib/memory.mjs')
const mh = await import('../lib/memory-hit.mjs')
const { scanDream } = await import('../lib/memory-dream.mjs')

test('全新数据目录：首次打开自动建表，0 条记忆', () => {
  const s = m.stats()
  assert.equal(s.total, 0)
  assert.ok(fs.existsSync(path.join(home, 'memory.db')))
})

test('remember → search → read；内容/关键词/出处都查得到', () => {
  const a = m.rememberMemory({ level: 'fact', project: '示范项目', content: '蓝色茶壶放在窗台上，壶嘴朝东。', keywords: ['蓝色茶壶', '窗台'], importance: 2, title: '茶壶的位置' })
  assert.match(a.id, /^own-/)
  const hits = m.searchMemories('蓝色茶壶', { k: 5 })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].id, a.id)
  const row = m.loadMemories().find((r) => r.id === a.id)
  assert.equal(row.status, 'active')
  assert.deepEqual(row.keywords, ['蓝色茶壶', '窗台'])
})

test('写入查重合并：同层同项目、归一后内容相同 → 复用旧条，关键词并集、importance 取大', () => {
  const before = m.stats().total
  const b = m.rememberMemory({ level: 'fact', project: '示范项目', content: '  蓝色茶壶放在窗台上，壶嘴朝东。\n', keywords: ['窗台', '朝东'], importance: 4 })
  assert.equal(b.deduped, true)
  const hits = m.searchMemories('蓝色茶壶', { k: 5 })
  assert.equal(hits[0].id, b.id)
  assert.equal(m.stats().total, before)
  const row = m.loadMemories().find((r) => r.id === b.id)
  assert.deepEqual([...row.keywords].sort(), ['窗台', '朝东', '蓝色茶壶'].sort())
  assert.equal(Number(row.importance), 4)
})

test('不同项目 / 不同层级同内容不合并', () => {
  const c1 = m.rememberMemory({ level: 'fact', project: '另一个项目', content: '蓝色茶壶放在窗台上，壶嘴朝东。', keywords: ['茶壶'] })
  const c2 = m.rememberMemory({ level: 'lesson', project: '示范项目', content: '蓝色茶壶放在窗台上，壶嘴朝东。', keywords: ['茶壶'] })
  assert.notEqual(c1.id, c2.id)
})

test('update / archive / replaces', () => {
  const d = m.rememberMemory({ level: 'fact', project: '示范项目', content: '将被取代的旧条', keywords: ['旧'] })
  const e = m.rememberMemory({ level: 'fact', project: '示范项目', content: '取代它的新条', keywords: ['新'], replaces: [d.id] })
  assert.ok(e.archived.includes(d.id))
  const dd = m.loadMemories().find((r) => r.id === d.id)
  assert.equal(dd.status, 'archived')
  assert.equal(dd.replaced_by, e.id)
  const up = m.updateMemory(e.id, { keywords: ['新', '改了'], importance: 3 })
  assert.equal(up.ok, true)
  assert.equal(Number(m.loadMemories().find((r) => r.id === e.id).importance), 3)
})

test('memoryProject：项目全景按 project 级总览优先排序，只读', () => {
  m.rememberMemory({ level: 'project', project: '全景项目', subcategory: 'overview', content: '总览：做 X', importance: 1, keywords: ['overview'] })
  m.rememberMemory({ level: 'project', project: '全景项目', subcategory: 'todo', content: '待办：做 Y', importance: 4, keywords: ['todo'] })
  m.rememberMemory({ level: 'fact', project: '全景项目', content: '事实：Z', importance: 4, keywords: ['fact'] })
  const p = m.memoryProject('全景项目', { k: 5 })
  assert.equal(p.total, 3)
  assert.equal(p.items[0].subcategory, 'overview')
  assert.equal(p.items[2].level, 'fact')
  assert.match(p.text, /项目全景 · 全景项目/)
  assert.equal(m.memoryProject('不存在的项目').total, 0)
})

test('记忆命中（memory-hit）只取当前临时库，不带任何个人数据', () => {
  const h = mh.buildHit('蓝色茶壶在哪', { top: 3 })
  assert.ok(h && h.ids.includes(m.searchMemories('蓝色茶壶', { status: 'active', k: 1 })[0].id))
  assert.match(h.text, /长期记忆 · 关键词命中/)
})

test('dream 扫描器对空向量目录不崩、只读', () => {
  const res = scanDream({ dbFile: path.join(home, 'memory.db'), vecFile: path.join(home, 'no-vectors.json') })
  assert.equal(typeof res.stats.active, 'number')
  assert.equal(res.stats.nearPairs, 0)
})

test('DSH 插件层：注册 memory_* 七个工具（含 memory_feedback），memory_project 可调', async () => {
  const plugin = await import('../lib/index.js')
  const tools = new Map()
  plugin.apply({ tools: { register(t) { if (tools.has(t.name)) throw new Error('dup ' + t.name); tools.set(t.name, t) } } })
  assert.deepEqual([...tools.keys()].sort(), ['memory_archive', 'memory_feedback', 'memory_project', 'memory_read', 'memory_remember', 'memory_search', 'memory_update'])
  const pj = await tools.get('memory_project').execute({ project: '全景项目', k: 5 })
  assert.equal(pj.ok, true)
  assert.equal(pj.total, 3)
  const s = await tools.get('memory_search').execute({ query: '蓝色茶壶', k: 3 })
  assert.ok(s.count >= 1)
})

test('新词面评分：单个短泛关键词包含不再硬凑无答案题', () => {
  m.rememberMemory({ level: 'fact', project: '无答案验证', content: '这条只用于验证泛词门槛，正文没有主题实体。', keywords: ['火星', '泛词'], importance: 1 })
  const r = m.searchMemories('2027年火星基地的氧气循环配额是多少？', { k: 5 })
  assert.equal(r.length, 0)
})

test('新词面评分：换说法可由中文 bigram 覆盖召回（不带任何完整关键词）', () => {
  const rec = m.rememberMemory({
    level: 'lesson', project: '检索测试',
    content: '截图太长粘不进输入框时，文件放工作区让助手从磁盘读取。',
    keywords: ['长截图拒收', '文件放工作区', '磁盘直读', '粘贴失败'], importance: 2,
  })
  const r = m.searchMemories('截图太长粘不进去，文件放哪儿才能从磁盘读取？', { project: '检索测试', k: 5 })
  assert.ok(r.length >= 1)
  assert.equal(r[0].id, rec.id)
})

test('memory_search 空结果优雅返回 count:0 / results:[]（keyword 与 hybrid）', async () => {
  const plugin = await import('../lib/index.js')
  const tools = new Map()
  plugin.apply({ tools: { register(t) { if (tools.has(t.name)) throw new Error('dup ' + t.name); tools.set(t.name, t) } } })
  for (const mode of ['keyword', 'hybrid']) {
    const r = await tools.get('memory_search').execute({ query: '紫釉陶马737的报关单号是多少？', k: 5, mode })
    assert.equal(r.count, 0)
    assert.deepEqual(r.results, [])
  }
})

// ---------------------------------------------------------------------------
// 2026-12-17 P0 ②-④：迁移、证据/来源、时效/复核、关系/事务/乐观锁
// ---------------------------------------------------------------------------
function shaFile(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }

test('迁移：旧 18 列 schema fixture → 幂等补列/建表，旧 id/内容/事件不变；新库 DDL 完整', () => {
  const legacy = path.join(home, 'legacy-schema.db')
  {
    const db = new DatabaseSync(legacy)
    db.exec(`CREATE TABLE memories (
      id TEXT PRIMARY KEY, level TEXT NOT NULL, title TEXT, content TEXT NOT NULL,
      importance INTEGER NOT NULL DEFAULT 1, keywords TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active', project TEXT, subcategory TEXT, goal TEXT,
      source_session TEXT, corrected INTEGER DEFAULT 0, replaced_by TEXT, refuted_by TEXT,
      edit_history TEXT, created_at INTEGER, updated_at INTEGER, last_verified_at INTEGER
    )`)
    db.exec(`CREATE TABLE memory_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, op TEXT NOT NULL, id TEXT NOT NULL, payload TEXT)`)
    db.prepare(`INSERT INTO memories (id,level,title,content,importance,keywords,status,project,source_session,corrected,created_at,updated_at,last_verified_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('old-1', 'fact', '旧条标题', '旧条正文：蓝色茶壶在窗台。', 2, JSON.stringify(['旧词', '蓝色茶壶']), 'active', '旧项目', 'legacy', 0, 1000, 2000, 1500)
    db.prepare('INSERT INTO memory_events (ts,op,id,payload) VALUES (?,?,?,?)').run('2026-01-01T00:00:00.000Z', 'upsert', 'old-1', '{"level":"fact","from":"legacy"}')
    db.close()
  }
  const s1 = m.stats(legacy)
  assert.equal(s1.total, 1)
  assert.equal(s1.events, 1)
  assert.equal(s1.unknownProvenance, 1)
  assert.equal(s1.evidence, 0)
  assert.equal(s1.relations, 0)
  // 幂等：再开一次不重复/不报错
  const s2 = m.stats(legacy)
  assert.equal(s2.total, 1)
  assert.equal(s2.events, 1)
  {
    const db = new DatabaseSync(legacy, { readOnly: true })
    const cols = db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name)
    for (const c of ['provenance', 'scope', 'valid_until', 'review_by']) assert.ok(cols.includes(c), 'missing col ' + c)
    assert.equal(cols.length, 22)
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name)
    for (const t of ['memories', 'memory_events', 'memory_evidence', 'memory_relations', 'memory_usage']) assert.ok(tables.includes(t), 'missing table ' + t)
    const row = db.prepare("SELECT * FROM memories WHERE id='old-1'").get()
    assert.equal(row.content, '旧条正文：蓝色茶壶在窗台。')
    assert.equal(row.importance, 2)
    assert.equal(row.keywords, JSON.stringify(['旧词', '蓝色茶壶']))
    assert.equal(row.status, 'active')
    assert.equal(row.project, '旧项目')
    assert.equal(row.created_at, 1000)
    assert.equal(row.updated_at, 2000)
    assert.equal(row.last_verified_at, 1500)
    assert.equal(row.provenance, null)
    assert.equal(row.scope, null)
    assert.equal(row.valid_until, null)
    assert.equal(row.review_by, null)
    const ev = db.prepare('SELECT * FROM memory_events ORDER BY seq').all()
    assert.equal(ev.length, 1)
    assert.equal(ev[0].op, 'upsert')
    assert.equal(ev[0].id, 'old-1')
    db.close()
  }
  const rows = m.loadMemories(legacy)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].provenance, 'unknown')
  assert.equal(rows[0].evidence, undefined)
  assert.deepEqual(m.loadMemories(legacy, { withEvidence: true })[0].evidence, [])
  const hit = m.searchMemories('蓝色茶壶', {}, legacy)
  assert.equal(hit.length, 1)
  assert.equal(hit[0].id, 'old-1')
  assert.equal(hit[0].provenance, 'unknown')
  assert.equal(hit[0].freshness, 'current')
  // 新库：完整 22 列 + 两张新表
  const fresh = path.join(home, 'fresh-schema.db')
  m.stats(fresh)
  const db2 = new DatabaseSync(fresh, { readOnly: true })
  const cols2 = db2.prepare('PRAGMA table_info(memories)').all().map((c) => c.name)
  assert.equal(cols2.length, 22)
  for (const c of ['provenance', 'scope', 'valid_until', 'review_by']) assert.ok(cols2.includes(c))
  const tables2 = db2.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name)
  for (const t of ['memory_evidence', 'memory_relations', 'memory_usage']) assert.ok(tables2.includes(t))
  const evCols = db2.prepare('PRAGMA table_info(memory_evidence)').all().map((c) => c.name)
  for (const c of ['memory_id', 'kind', 'pointer', 'excerpt', 'excerpt_sha256', 'captured_at', 'source_session', 'dedupe_key']) assert.ok(evCols.includes(c))
  const relCols = db2.prepare('PRAGMA table_info(memory_relations)').all().map((c) => c.name)
  for (const c of ['from_id', 'to_id', 'rel', 'reason', 'created_at']) assert.ok(relCols.includes(c))
  db2.close()
})

test('证据/来源：evidence 写入/读取、provenance 校验、≤240 摘录、去重、默认 unknown', () => {
  const dbFile = path.join(home, 'evidence.db')
  const base = Date.now()
  const rec = m.rememberMemory({
    level: 'fact', project: '证据项目', content: '证据写入测试：茶壶放在窗台。', keywords: ['证据测试', '茶壶'],
    provenance: 'stated', evidence: [{ kind: 'user_quote', pointer: 'session:s1#seq=1', excerpt: '用户说：茶壶放在窗台' }],
    scope: '仅测试范围', valid_until: base + 3600000, review_by: base + 1800000, dbFile,
  })
  assert.equal(rec.provenance, 'stated')
  assert.equal(rec.evidenceAdded, 1)
  const ev = m.getEvidence(rec.id, dbFile)
  assert.equal(ev.length, 1)
  assert.equal(ev[0].kind, 'user_quote')
  assert.equal(ev[0].pointer, 'session:s1#seq=1')
  assert.equal(ev[0].excerpt, '用户说：茶壶放在窗台')
  assert.equal(ev[0].excerpt_sha256.length, 64)
  assert.ok([...ev[0].excerpt].length <= 240)
  const row = m.loadMemories(dbFile).find((r) => r.id === rec.id)
  assert.equal(row.provenance, 'stated')
  assert.equal(row.scope, '仅测试范围')
  assert.equal(row.valid_until, base + 3600000)
  assert.equal(row.review_by, base + 1800000)
  assert.equal(row.evidence, undefined)
  const withEv = m.loadMemories(dbFile, { withEvidence: true }).find((r) => r.id === rec.id)
  assert.equal(withEv.evidence.length, 1)
  assert.equal(withEv.evidence[0].pointer, 'session:s1#seq=1')
  // 校验失败：无证据 / 错证据类型 / 超长摘录 / 非法 provenance
  assert.throws(() => m.rememberMemory({ level: 'fact', project: '证据项目', content: '无证据却称用户说过', provenance: 'stated', dbFile }), /evidence|证据/)
  assert.throws(() => m.rememberMemory({ level: 'fact', project: '证据项目', content: 'observed 却只给用户原话', provenance: 'observed', evidence: [{ kind: 'user_quote', pointer: 'session:s1#seq=2' }], dbFile }), /observed|file|tool_output/)
  assert.throws(() => m.rememberMemory({ level: 'fact', project: '证据项目', content: 'derived 超长摘录', provenance: 'derived', evidence: [{ kind: 'file', pointer: 'file:a.txt#L1', excerpt: 'x'.repeat(241) }], dbFile }), /240/)
  assert.throws(() => m.rememberMemory({ level: 'fact', project: '证据项目', content: '非法来源', provenance: 'guessed', dbFile }), /provenance/)
  assert.throws(() => m.rememberMemory({ level: 'fact', project: '证据项目', content: '空指针', provenance: 'inferred', evidence: [{ kind: 'file', pointer: '  ' }], dbFile }), /pointer/)
  // inferred 无需证据；未传 provenance 默认 unknown
  const inf = m.rememberMemory({ level: 'fact', project: '证据项目', content: '推断条目无需证据', keywords: ['推断测试'], provenance: 'inferred', dbFile })
  assert.equal(m.getEvidence(inf.id, dbFile).length, 0)
  const unk = m.rememberMemory({ level: 'fact', project: '证据项目', content: '未标注来源默认 unknown', keywords: ['默认来源'], dbFile })
  assert.equal(unk.provenance, 'unknown')
  // 重复证据：同 memory + 同 kind/pointer/excerpt → no-op；dedupe 合并写 before 快照
  const dup = m.rememberMemory({
    level: 'fact', project: '证据项目', content: '证据写入测试：茶壶放在窗台。', keywords: ['证据测试', '额外'], provenance: 'stated',
    evidence: [{ kind: 'user_quote', pointer: 'session:s1#seq=1', excerpt: '用户说：茶壶放在窗台' }], dbFile,
  })
  assert.equal(dup.deduped, true)
  assert.equal(dup.evidenceAdded, 0)
  assert.equal(m.getEvidence(rec.id, dbFile).length, 1)
  const db = new DatabaseSync(dbFile, { readOnly: true })
  const lastEv = db.prepare('SELECT payload FROM memory_events WHERE id=? ORDER BY seq DESC LIMIT 1').get(rec.id)
  db.close()
  const payload = JSON.parse(lastEv.payload)
  assert.equal(payload.from, 'remember-dedupe')
  assert.ok(JSON.stringify(payload.before.keywords).includes('证据测试'))
  assert.equal(payload.before.importance, 1)
  assert.deepEqual(payload.after.keywords, ['证据测试', '茶壶', '额外'])
})

test('时效/复核/scope：默认只现行；status:all 带 freshness/reviewDue 标签并排后；stats/dream 只读候选', async () => {
  const dbFile = path.join(home, 'fresh.db')
  const base = Date.now()
  const P = '分层项目'
  const mk = (content, extra = {}) => m.rememberMemory({ level: 'fact', project: P, content, keywords: ['晴空测试词', ...(extra.kw || [])], ...extra, dbFile })
  const cur = mk('分层测试：晴空测试词 现行条', { provenance: 'inferred', scope: '测试范围A', valid_until: base + 3600000, review_by: base + 7200000 })
  const rev = mk('分层测试：晴空测试词 复核到期条', { provenance: 'inferred', review_by: base - 1000 })
  const exp = mk('分层测试：晴空测试词 过期条', { provenance: 'inferred', valid_until: base - 1000 })
  const staleRow = mk('分层测试：晴空测试词 stale 条', { provenance: 'inferred' })
  m.updateMemory(staleRow.id, { status: 'stale' }, dbFile)
  const archRow = mk('分层测试：晴空测试词 归档条', { provenance: 'inferred' })
  m.updateMemory(archRow.id, { status: 'archived' }, dbFile)
  const oldSup = mk('分层测试：晴空测试词 旧结论条', { provenance: 'inferred' })
  const newSup = mk('分层测试：晴空测试词 取代新条', { provenance: 'inferred', replaces: [oldSup.id] })
  const oldRef = mk('分层测试：晴空测试词 被反驳旧条', { provenance: 'inferred' })
  const newRef = mk('分层测试：晴空测试词 反驳新条', { provenance: 'inferred', refutes: [oldRef.id] })
  const confA = mk('分层测试：晴空测试词 冲突A条', { provenance: 'inferred' })
  const confC = mk('分层测试：晴空测试词 冲突C条', { provenance: 'inferred', conflicts_with: [confA.id] })
  // 默认检索：只现行；review 到期仍在并标 reviewDue；过期/被取代/被反驳/stale/archived 不出现
  const def = m.searchMemories('晴空测试词', { k: 30 }, dbFile)
  const defIds = new Set(def.map((r) => r.id))
  for (const id of [cur.id, rev.id, newSup.id, newRef.id, confA.id, confC.id]) assert.ok(defIds.has(id), 'current row missing: ' + id)
  for (const id of [exp.id, staleRow.id, archRow.id, oldSup.id, oldRef.id]) assert.ok(!defIds.has(id), 'non-current leaked: ' + id)
  const revRow = def.find((r) => r.id === rev.id)
  assert.equal(revRow.reviewDue, true)
  assert.equal(revRow.freshness, 'review_due')
  const curRow = def.find((r) => r.id === cur.id)
  assert.equal(curRow.reviewDue, false)
  assert.equal(curRow.freshness, 'current')
  assert.equal(curRow.scope, '测试范围A')
  assert.equal(curRow.provenance, 'inferred')
  assert.ok(def.suppressed && def.suppressed.expired >= 1 && def.suppressed.superseded >= 1 && def.suppressed.refuted >= 1, JSON.stringify(def.suppressed))
  const confRow = def.find((r) => r.id === confA.id)
  assert.ok(Array.isArray(confRow.conflictsWith) && confRow.conflictsWith.includes(confC.id))
  assert.ok(def.find((r) => r.id === confC.id).conflictsWith.includes(confA.id))
  // scope 是元数据，不破坏 project 过滤语义
  assert.ok(m.searchMemories('晴空测试词', { project: P, k: 30 }, dbFile).every((r) => String(r.project).split(',').map((s) => s.trim()).includes(P)))
  // status:'all'：非现行也在，带 freshness，且统一排在现行之后
  const all = m.searchMemories('晴空测试词', { status: 'all', k: 30 }, dbFile)
  const byId = new Map(all.map((r) => [r.id, r]))
  assert.equal(byId.get(exp.id).freshness, 'expired')
  assert.equal(byId.get(oldSup.id).freshness, 'superseded')
  assert.equal(byId.get(oldRef.id).freshness, 'refuted')
  assert.equal(byId.get(staleRow.id).freshness, 'stale')
  assert.equal(byId.get(archRow.id).freshness, 'archived')
  const currentFlags = all.map((r) => ['current', 'review_due'].includes(r.freshness))
  const firstNonCurrent = currentFlags.indexOf(false)
  assert.ok(firstNonCurrent > 0)
  assert.ok(currentFlags.slice(firstNonCurrent).every((x) => x === false), 'non-current must be after current group')
  // hybrid（无 embed 时退化为新词面）默认同样不返过期
  const hyb = await m.searchMemoriesHybrid('晴空测试词', { k: 30 }, dbFile)
  assert.ok(!hyb.some((r) => r.id === exp.id || r.id === oldSup.id || r.id === oldRef.id))
  // stats 只读计数
  const st = m.stats(dbFile)
  assert.ok(st.expired >= 1)
  assert.ok(st.reviewDue >= 1)
  assert.ok(st.evidence >= 0 && st.relations >= 3)
  // memory-dream 只读候选：不改文件
  const h0 = shaFile(dbFile)
  const dream = (await import('../lib/memory-dream.mjs')).scanDream({ dbFile })
  assert.ok(dream.stats.expired >= 1)
  assert.ok(dream.stats.reviewDue >= 1)
  assert.ok(dream.reviewQueue.expired.some((x) => x.id === exp.id))
  assert.ok(dream.reviewQueue.reviewDue.some((x) => x.id === rev.id))
  assert.equal(shaFile(dbFile), h0)
  // memoryProject 也只取现行
  const proj = m.memoryProject(P, { k: 50 }, dbFile)
  assert.ok(!proj.items.some((x) => [exp.id, staleRow.id, archRow.id, oldSup.id, oldRef.id].includes(x.id)))
})

test('关系/事务：replaces/refutes/conflicts_with 校验失败整体回滚；成功写关系；不静默覆盖', () => {
  const dbFile = path.join(home, 'rel.db')
  const P = '关系项目'
  const old = m.rememberMemory({ level: 'fact', project: P, content: '关系测试旧结论', keywords: ['关系测试', '旧条'], dbFile })
  const n0 = m.stats(dbFile).total
  const e0 = m.stats(dbFile).events
  // 不存在目标 / 自指 / 混合冲突 → 抛错且无任何写入
  assert.throws(() => m.rememberMemory({ level: 'fact', project: P, content: '关系测试 坏目标', keywords: ['关系测试'], replaces: ['no-such-id'], dbFile }), /not found/)
  assert.throws(() => m.rememberMemory({ level: 'fact', project: P, content: '关系测试旧结论', keywords: ['关系测试'], replaces: [old.id], dbFile }), /自己/)
  assert.throws(() => m.rememberMemory({ level: 'fact', project: P, content: '关系测试 混合互斥', keywords: ['关系测试'], replaces: [old.id], conflicts_with: [old.id], dbFile }), /conflict/)
  assert.equal(m.stats(dbFile).total, n0)
  assert.equal(m.stats(dbFile).events, e0)
  assert.equal(m.loadMemories(dbFile).find((r) => r.id === old.id).status, 'active')
  // 合法 replaces：事务内归档旧条 + 关系 + before 事件；旧条不再现行
  const next = m.rememberMemory({ level: 'fact', project: P, content: '关系测试新结论', keywords: ['关系测试', '新条'], replaces: [old.id], reason: '更新结论', dbFile })
  assert.deepEqual(next.archived, [old.id])
  const oldRow = m.loadMemories(dbFile).find((r) => r.id === old.id)
  assert.equal(oldRow.status, 'archived')
  assert.equal(oldRow.replaced_by, next.id)
  assert.ok(m.getRelations(next.id, dbFile).some((x) => x.rel === 'replaces' && x.from_id === next.id && x.to_id === old.id))
  assert.ok(m.getRelations(old.id, dbFile).some((x) => x.rel === 'replaces'))
  const def = m.searchMemories('关系测试新结论', { k: 5 }, dbFile)
  assert.ok(def.some((r) => r.id === next.id))
  assert.ok(!def.some((r) => r.id === old.id))
  const all = m.searchMemories('关系测试新结论', { status: 'all', k: 10 }, dbFile)
  assert.equal(all.find((r) => r.id === old.id).freshness, 'superseded')
  // refutes：旧条保持 active 但 refuted_by 指向新条，不算现行；重复反驳抛错回滚
  const old3 = m.rememberMemory({ level: 'fact', project: P, content: '关系测试旧反驳目标', keywords: ['关系测试'], dbFile })
  const new3 = m.rememberMemory({ level: 'fact', project: P, content: '关系测试反驳新说法', keywords: ['关系测试'], refutes: [old3.id], dbFile })
  const old3Row = m.loadMemories(dbFile).find((r) => r.id === old3.id)
  assert.equal(old3Row.status, 'active')
  assert.equal(old3Row.refuted_by, new3.id)
  assert.ok(m.getRelations(old3.id, dbFile).some((x) => x.rel === 'refutes' && x.from_id === new3.id))
  const totalBefore = m.stats(dbFile).total
  assert.throws(() => m.rememberMemory({ level: 'fact', project: P, content: '关系测试 再反驳', keywords: ['关系测试'], refutes: [old3.id], dbFile }), /already superseded|refuted/)
  assert.equal(m.stats(dbFile).total, totalBefore)
  const all2 = m.searchMemories('关系测试旧反驳目标', { status: 'all', k: 10 }, dbFile)
  assert.equal(all2.find((r) => r.id === old3.id).freshness, 'refuted')
  // conflicts_with：双活并存、检索带冲突标记，不自动存档/不 latest-wins
  const ca = m.rememberMemory({ level: 'fact', project: P, content: '关系测试冲突甲条', keywords: ['冲突标记词甲'], dbFile })
  const cc = m.rememberMemory({ level: 'fact', project: P, content: '关系测试冲突乙条', keywords: ['冲突标记词甲'], conflicts_with: [ca.id], dbFile })
  assert.throws(() => m.rememberMemory({ level: 'fact', project: P, content: '关系测试冲突乙条', keywords: ['冲突标记词甲'], conflicts_with: [cc.id], dbFile }), /自己/)
  const cres = m.searchMemories('冲突标记词甲', { k: 10 }, dbFile)
  const caRes = cres.find((r) => r.id === ca.id)
  const ccRes = cres.find((r) => r.id === cc.id)
  assert.ok(caRes && ccRes)
  assert.ok(caRes.conflictsWith.includes(cc.id))
  assert.ok(ccRes.conflictsWith.includes(ca.id))
  assert.equal(m.loadMemories(dbFile).find((r) => r.id === ca.id).status, 'active')
})

test('updateMemory/dedupe：before 快照、optimistic lock stale_write 不写、失败不改 updated_at', () => {
  const dbFile = path.join(home, 'optimistic.db')
  const u = m.rememberMemory({ level: 'fact', project: '锁项目', content: '乐观锁待改内容', keywords: ['锁旧词', '旧标签'], importance: 1, dbFile })
  const r1 = m.updateMemory(u.id, { content: '乐观锁改写后内容', keywords: ['锁新词', '旧标签'], importance: 2 }, dbFile)
  assert.equal(r1.ok, true)
  const db = new DatabaseSync(dbFile, { readOnly: true })
  const ev1 = JSON.parse(db.prepare("SELECT payload FROM memory_events WHERE id=? ORDER BY seq DESC LIMIT 1").get(u.id).payload)
  db.close()
  assert.equal(ev1.before.content, '乐观锁待改内容')
  assert.equal(ev1.before.importance, 1)
  assert.deepEqual(ev1.before.keywords, ['锁旧词', '旧标签'])
  assert.equal(ev1.after.content, '乐观锁改写后内容')
  const cur = m.loadMemories(dbFile).find((r) => r.id === u.id)
  assert.equal(cur.content, '乐观锁改写后内容')
  assert.equal(cur.importance, 2)
  const beforeFailed = m.stats(dbFile).events
  const hBefore = shaFile(dbFile)
  const stale = m.updateMemory(u.id, { content: '不应写入的内容', expected_updated_at: Number(cur.updated_at) - 1 }, dbFile)
  assert.equal(stale.ok, false)
  assert.equal(stale.reason, 'stale_write')
  const afterFail = m.loadMemories(dbFile).find((r) => r.id === u.id)
  assert.equal(afterFail.content, '乐观锁改写后内容')
  assert.equal(afterFail.updated_at, cur.updated_at)
  assert.equal(m.stats(dbFile).events, beforeFailed)
  assert.equal(shaFile(dbFile), hBefore)
  // 正确 expected_updated_at 可写
  const ok2 = m.updateMemory(u.id, { content: '乐观锁第二次改写', expected_updated_at: cur.updated_at }, dbFile)
  assert.equal(ok2.ok, true)
  assert.equal(m.loadMemories(dbFile).find((r) => r.id === u.id).content, '乐观锁第二次改写')
  // dedupe before + 保留旧内容不被静默改：同内容再写只合并 keywords/importance
  const d = m.rememberMemory({ level: 'fact', project: '锁项目', content: '查重合并待测内容', keywords: ['甲', '乙'], importance: 1, dbFile })
  const d2 = m.rememberMemory({ level: 'fact', project: '锁项目', content: '查重合并待测内容', keywords: ['乙', '丙'], importance: 3, dbFile })
  assert.equal(d2.deduped, true)
  const drow = m.loadMemories(dbFile).find((r) => r.id === d.id)
  assert.deepEqual(drow.keywords, ['甲', '乙', '丙'])
  assert.equal(drow.importance, 3)
  const db2 = new DatabaseSync(dbFile, { readOnly: true })
  const ev2 = JSON.parse(db2.prepare("SELECT payload FROM memory_events WHERE id=? ORDER BY seq DESC LIMIT 1").get(d.id).payload)
  db2.close()
  assert.equal(ev2.from, 'remember-dedupe')
  assert.deepEqual(ev2.before.keywords, ['甲', '乙'])
  assert.equal(ev2.before.importance, 1)
  assert.deepEqual(ev2.mergedKeywords, ['甲', '乙', '丙'])
})

test('工具层：remember 接受 provenance/evidence/scope；read 披露分层与证据；search 带标签；旧调用默认 unknown', async () => {
  const plugin = await import('../lib/index.js')
  const tools = new Map()
  plugin.apply({ tools: { register(t) { if (tools.has(t.name)) throw new Error('dup ' + t.name); tools.set(t.name, t) } } })
  const exp = Date.now() + 3600000
  const rec = await tools.get('memory_remember').execute({
    level: 'fact', project: '工具证据测试', content: '工具证据测试：记忆带来源和范围。', keywords: ['工具证据测试词', '证据范围'],
    provenance: 'stated', evidence: [{ kind: 'user_quote', pointer: 'session:tool#seq=1', excerpt: '用户说：工具证据测试' }],
    scope: '仅工具测试', valid_until: exp,
  })
  assert.equal(rec.ok, true)
  assert.equal(rec.provenance, 'stated')
  assert.equal(rec.evidenceAdded, 1)
  const rd = await tools.get('memory_read').execute({ id: rec.id })
  assert.equal(rd.found, true)
  assert.equal(rd.provenance, 'stated')
  assert.equal(rd.scope, '仅工具测试')
  assert.equal(rd.validUntil, exp)
  assert.equal(rd.freshness, 'current')
  assert.equal(rd.reviewDue, false)
  assert.equal(rd.evidenceCount, 1)
  assert.equal(rd.evidence[0].pointer, 'session:tool#seq=1')
  assert.equal(rd.evidence[0].excerpt, '用户说：工具证据测试')
  const srch = await tools.get('memory_search').execute({ query: '工具证据测试词', project: '工具证据测试', k: 5 })
  assert.ok(srch.count >= 1)
  const hit = srch.results.find((x) => x.id === rec.id)
  assert.ok(hit)
  assert.equal(hit.provenance, 'stated')
  assert.equal(hit.scope, '仅工具测试')
  assert.equal(hit.freshness, 'current')
  assert.equal(hit.evidenceCount, 1)
  await assert.rejects(() => tools.get('memory_remember').execute({ level: 'fact', project: '工具证据测试', content: '无证据却称用户说过', provenance: 'stated' }), /evidence|证据/)
  const oldRec = await tools.get('memory_remember').execute({ level: 'fact', project: '工具旧调用', content: '工具旧式调用无 provenance 参数。', keywords: ['工具旧调用词'] })
  const rd2 = await tools.get('memory_read').execute({ id: oldRec.id })
  assert.equal(rd2.provenance, 'unknown')
  assert.equal(rd2.evidenceCount, 0)
  assert.deepEqual(rd2.evidence, [])
  const upd = await tools.get('memory_update').execute({ id: rec.id, content: '工具证据测试：改写后。', expected_updated_at: Date.now() - 100000 })
  assert.equal(upd.ok, false)
  assert.equal(upd.reason, 'stale_write')
})

// ---------------------------------------------------------------------------
// 2026-12-17 P1：memory_usage 使用反馈最小闭环 + 有界排序 + 自动负信号
// ---------------------------------------------------------------------------
test('memory_usage：旧库迁移也有表；replaces/refutes 自动记强负；dedupe 合并不误记', () => {
  const dbFile = path.join(home, 'usage-auto.db')
  const old = m.rememberMemory({ level: 'fact', project: '自动信号项目', content: '自动信号旧结论', keywords: ['自动信号词'], dbFile })
  const next = m.rememberMemory({ level: 'fact', project: '自动信号项目', content: '自动信号新结论', keywords: ['自动信号词'], replaces: [old.id], dbFile })
  const uReplace = m.getUsage(old.id, dbFile, { limit: 10 })
  assert.equal(uReplace.length, 1)
  assert.equal(uReplace[0].signal, 'replaced')
  assert.equal(uReplace[0].source, 'remember-replaces')
  assert.equal(uReplace[0].weight, -1)
  assert.equal(uReplace[0].task_id, next.id)
  assert.ok(m.getUsageScore(old.id, dbFile).multiplier < 1)
  const refOld = m.rememberMemory({ level: 'fact', project: '自动信号项目', content: '自动反驳旧结论', keywords: ['自动信号词'], dbFile })
  const refNew = m.rememberMemory({ level: 'fact', project: '自动信号项目', content: '自动反驳新结论', keywords: ['自动信号词'], refutes: [refOld.id], dbFile })
  const uRefute = m.getUsage(refOld.id, dbFile, { limit: 10 })
  assert.equal(uRefute.length, 1)
  assert.equal(uRefute[0].signal, 'refuted')
  assert.equal(uRefute[0].source, 'remember-refutes')
  assert.equal(uRefute[0].weight, -1)
  assert.equal(uRefute[0].task_id, refNew.id)
  // dedupe 合并不算 replaced/refuted，也不新增任何 usage
  const d = m.rememberMemory({ level: 'fact', project: '自动信号项目', content: '去重合并测试内容', keywords: ['甲'], importance: 1, dbFile })
  const d2 = m.rememberMemory({ level: 'fact', project: '自动信号项目', content: '去重合并测试内容', keywords: ['乙'], importance: 2, dbFile })
  assert.equal(d2.deduped, true)
  assert.equal(m.getUsage(d.id, dbFile, { limit: 10 }).length, 0)
  assert.equal(m.stats(dbFile).usage, 2)
  // 旧 18 列 fixture（前面用例已迁移）也应有 memory_usage；新库已在迁移测试断言
  const legacy = path.join(home, 'legacy-schema.db')
  const db = new DatabaseSync(legacy, { readOnly: true })
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
  db.close()
  assert.ok(tables.includes('memory_usage'))
})

test('recordUsage：cited 按 task/turn 去重；outcome 必须外部 source+evidence，否则拒收；正信号 20/30d 封顶', () => {
  const dbFile = path.join(home, 'usage-api.db')
  const rec = m.rememberMemory({ level: 'fact', project: '反馈API项目', content: '反馈 API 测试条', keywords: ['反馈API词'], dbFile })
  const c1 = m.recordUsage({ memoryId: rec.id, signal: 'cited', taskId: 't1', turnId: 'r1' }, dbFile)
  assert.equal(c1.ok, true)
  assert.equal(c1.added, true)
  assert.equal(c1.weight, 0.25)
  assert.ok(c1.usageScore > 0)
  const c2 = m.recordUsage({ memoryId: rec.id, signal: 'cited', taskId: 't1', turnId: 'r1' }, dbFile)
  assert.equal(c2.added, false)
  assert.equal(c2.duplicate, true)
  const c3 = m.recordUsage({ memoryId: rec.id, signal: 'cited', taskId: 't2', turnId: 'r1' }, dbFile)
  assert.equal(c3.added, true)
  assert.equal(m.getUsage(rec.id, dbFile).length, 2)
  // outcome 无来源 / agent 自评 / 空 evidence / 非法 signal → 拒收
  assert.throws(() => m.recordUsage({ memoryId: rec.id, signal: 'outcome_good' }, dbFile), /来源|source|evidence/)
  assert.throws(() => m.recordUsage({ memoryId: rec.id, signal: 'outcome_good', source: 'verifier' }, dbFile), /evidence/)
  assert.throws(() => m.recordUsage({ memoryId: rec.id, signal: 'outcome_good', source: 'agent', evidence: 'urn:agent:self' }, dbFile), /来源|source/)
  assert.throws(() => m.recordUsage({ memoryId: rec.id, signal: 'outcome_bad', source: 'verifier', evidence: '   ' }, dbFile), /evidence/)
  assert.throws(() => m.recordUsage({ memoryId: rec.id, signal: 'made_up' }, dbFile), /signal/)
  assert.equal(m.getUsage(rec.id, dbFile).length, 2)
  const o1 = m.recordUsage({ memoryId: rec.id, signal: 'outcome_good', source: 'verifier', taskId: 'task-1', outcome: 'verified', evidence: 'urn:test:verif:1' }, dbFile)
  assert.equal(o1.ok, true)
  assert.equal(o1.added, true)
  assert.equal(o1.weight, 1)
  assert.ok(o1.usageScore > c1.usageScore)
  const o1dup = m.recordUsage({ memoryId: rec.id, signal: 'outcome_good', source: 'verifier', taskId: 'task-1', outcome: 'verified', evidence: 'urn:test:verif:1' }, dbFile)
  assert.equal(o1dup.added, false)
  assert.equal(o1dup.duplicate, true)
  const ob = m.recordUsage({ memoryId: rec.id, signal: 'outcome_bad', source: 'user', taskId: 'task-2', evidence: 'urn:test:user:bad:1' }, dbFile)
  assert.equal(ob.added, true)
  assert.equal(ob.weight, -1)
  assert.equal(m.getUsage(rec.id, dbFile).length, 4)
  const sc = m.getUsageScore(rec.id, dbFile)
  assert.ok(sc.multiplier > 0.9 && sc.multiplier < 1.1)
  const missing = m.recordUsage({ memoryId: 'no-such-id', signal: 'cited' }, dbFile)
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'memory_not_found')
  // 正信号封顶：不同 task 的 outcome_good 只计 20 条；负信号/无关记忆不挤占
  const cap = m.rememberMemory({ level: 'fact', project: '反馈API项目', content: '封顶测试条', keywords: ['封顶词'], dbFile })
  let added = 0, capped = 0
  for (let i = 0; i < 22; i++) {
    const r = m.recordUsage({ memoryId: cap.id, signal: 'outcome_good', source: 'verifier', taskId: 'cap-' + i, evidence: 'urn:cap:' + i }, dbFile)
    if (r.added) added++
    if (r.capped) capped++
  }
  assert.equal(added, 20)
  assert.equal(capped, 2)
  assert.equal(m.getUsage(cap.id, dbFile, { limit: 100 }).length, 20)
  const capScore = m.getUsageScore(cap.id, dbFile)
  assert.ok(capScore.multiplier <= 1.1 && capScore.multiplier >= 0.9)
})

test('usage 排序：近并列 feedback 翻转；乘子有界；不复活非现行；不压过明显更高相关性', async () => {
  const dbFile = path.join(home, 'usage-rank.db')
  const P = '反馈排序项目'
  const kw = ['蓝色茶壶', '窗台', '反馈排序主题']
  const A = m.rememberMemory({ level: 'fact', project: P, content: '反馈排序候选甲：茶具说明。', keywords: kw, dbFile })
  await new Promise((r) => setTimeout(r, 12))
  const B = m.rememberMemory({ level: 'fact', project: P, content: '反馈排序候选乙：另一段说明。', keywords: kw, dbFile })
  const q = '蓝色茶壶 窗台 反馈排序主题'
  const before = m.searchMemories(q, { project: P, k: 5 }, dbFile)
  assert.equal(before[0].id, B.id, '无反馈时更新的并列条排前')
  assert.equal(before.findIndex((r) => r.id === A.id), 1)
  assert.equal(before[0].usageScore, undefined)
  const fb = m.recordUsage({ memoryId: A.id, signal: 'outcome_good', source: 'verifier', taskId: 'rank-1', outcome: 'verified', evidence: 'urn:test:rank:1' }, dbFile)
  assert.equal(fb.added, true)
  const after = m.searchMemories(q, { project: P, k: 5 }, dbFile)
  assert.equal(after[0].id, A.id, '外部 outcome_good 让近并列候选翻转')
  assert.ok(after[0].usageScore > 0)
  assert.ok(after[0].usageAdjustedScore > 0)
  const hyb = await m.searchMemoriesHybrid(q, { project: P, k: 5 }, dbFile)
  assert.equal(hyb[0].id, A.id)
  assert.ok(hyb[0].usageScore > 0)
  // 上界：正信号给满（cap 20），乘子仍 ≤1.1；负信号给 5 条，乘子仍 ≥0.9；B 不会被消除
  for (let i = 1; i < 20; i++) m.recordUsage({ memoryId: A.id, signal: 'outcome_good', source: 'verifier', taskId: 'rank-a-' + i, evidence: 'urn:a:' + i }, dbFile)
  for (let i = 0; i < 5; i++) m.recordUsage({ memoryId: B.id, signal: 'outcome_bad', source: 'verifier', taskId: 'rank-b-' + i, evidence: 'urn:b:' + i }, dbFile)
  const sa = m.getUsageScore(A.id, dbFile)
  const sb = m.getUsageScore(B.id, dbFile)
  assert.ok(sa.multiplier <= 1.1 && sa.multiplier > 1)
  assert.ok(sb.multiplier >= 0.9 && sb.multiplier < 1)
  // 明显更高相关性不被 ±10% 压过：C 命中 5 个查询关键词，A/B 只命中 3 个
  const C = m.rememberMemory({ level: 'fact', project: P, content: '反馈排序候选丙：补充说明。', keywords: [...kw, '额外高相关词1', '额外高相关词2'], dbFile })
  const q2 = '蓝色茶壶 窗台 反馈排序主题 额外高相关词1 额外高相关词2'
  const strong = m.searchMemories(q2, { project: P, k: 5 }, dbFile)
  assert.equal(strong[0].id, C.id, '大相关性差距不应被 usage 乘子反转')
  // 非现行不得复活：过期条给正反馈，默认检索仍排除；status:all 才有，且排 current 之后
  const D = m.rememberMemory({ level: 'fact', project: P, content: '反馈排序候选丁：已过期说明。', keywords: kw, valid_until: Date.now() - 1000, dbFile })
  for (let i = 0; i < 3; i++) m.recordUsage({ memoryId: D.id, signal: 'outcome_good', source: 'verifier', taskId: 'expired-d-' + i, evidence: 'urn:d:' + i }, dbFile)
  const def = m.searchMemories(q, { project: P, k: 10 }, dbFile)
  assert.ok(!def.some((r) => r.id === D.id))
  const all = m.searchMemories(q, { project: P, status: 'all', k: 20 }, dbFile)
  const dRow = all.find((r) => r.id === D.id)
  assert.ok(dRow)
  assert.equal(dRow.freshness, 'expired')
  assert.ok(dRow.usageScore > 0)
  const firstNonCurrent = all.findIndex((r) => !['current', 'review_due'].includes(r.freshness))
  assert.ok(firstNonCurrent > 0 && all.slice(firstNonCurrent).every((r) => !['current', 'review_due'].includes(r.freshness)))
})

test('工具层 memory_feedback：cited 去重、outcome 外部来源校验、search 展示 usage 摘要；登记为第 7 个工具', async () => {
  const plugin = await import('../lib/index.js')
  const tools = new Map()
  plugin.apply({ tools: { register(t) { if (tools.has(t.name)) throw new Error('dup ' + t.name); tools.set(t.name, t) } } })
  assert.ok(tools.has('memory_feedback'))
  assert.equal(tools.size, 7)
  const rec = await tools.get('memory_remember').execute({ level: 'fact', project: '反馈工具项目', content: '反馈工具测试条：带唯一词。', keywords: ['反馈工具唯一词', '反馈工具项目'] })
  const cited = await tools.get('memory_feedback').execute({ id: rec.id, signal: 'cited', task_id: 'tool-task-1', turn_id: 'turn-1' })
  assert.equal(cited.ok, true)
  assert.equal(cited.added, true)
  assert.equal(cited.weight, 0.25)
  const cited2 = await tools.get('memory_feedback').execute({ id: rec.id, signal: 'cited', task_id: 'tool-task-1', turn_id: 'turn-1' })
  assert.equal(cited2.added, false)
  assert.equal(cited2.duplicate, true)
  await assert.rejects(() => tools.get('memory_feedback').execute({ id: rec.id, signal: 'outcome_good' }), /来源|source|evidence/)
  await assert.rejects(() => tools.get('memory_feedback').execute({ id: rec.id, signal: 'outcome_bad', source: 'agent', evidence: 'urn:self' }), /来源|source/)
  const good = await tools.get('memory_feedback').execute({ id: rec.id, signal: 'outcome_good', source: 'verifier', task_id: 'tool-task-2', outcome: 'verified', evidence: 'urn:test:tool:1' })
  assert.equal(good.ok, true)
  assert.equal(good.added, true)
  assert.ok(good.usageMultiplier > 1 && good.usageMultiplier <= 1.1)
  const srch = await tools.get('memory_search').execute({ query: '反馈工具唯一词', project: '反馈工具项目', k: 5 })
  const hit = srch.results.find((r) => r.id === rec.id)
  assert.ok(hit)
  assert.ok(hit.usageScore > 0)
  assert.ok(hit.usageAdjustedScore > 0)
  const rd = await tools.get('memory_read').execute({ id: rec.id })
  assert.ok(rd.usageScore > 0)
})

test.after(() => { try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ } })
