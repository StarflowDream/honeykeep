// 蜜藏 Honeykeep — 干净环境自测（不碰任何个人数据：HONEYKEEP_HOME 指向临时目录）
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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

test('DSH 插件层：注册 memory_* 六个工具，memory_project 可调', async () => {
  const plugin = await import('../lib/index.js')
  const tools = new Map()
  plugin.apply({ tools: { register(t) { if (tools.has(t.name)) throw new Error('dup ' + t.name); tools.set(t.name, t) } } })
  assert.deepEqual([...tools.keys()].sort(), ['memory_archive', 'memory_project', 'memory_read', 'memory_remember', 'memory_search', 'memory_update'])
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

test.after(() => { try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ } })
