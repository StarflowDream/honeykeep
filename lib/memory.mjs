#!/usr/bin/env node
// self/memory.mjs —— 我们自己的长期记忆库（2026-12-14 起）。
// 数据：self/memory.db（SQLite）。两张表：
//   memories      每条记忆的当前投影（id 沿用 meow-memory 的原 id，旧引用仍可解析）
//   memory_events 只追加的操作日志（upsert / update / archive）
// 用法：
//   node self/memory.mjs import <meow-memory.db>   # 从 meow-memory 全量导入
//   node self/memory.mjs stats
//   node self/memory.mjs search "<词>" [--level fact,lesson] [--project X] [--k 10]
//   node self/memory.mjs read <id>
//   node self/memory.mjs remember --level fact --project X --importance 1 --keywords "a,b" --content "..."
//   node self/memory.mjs update <id> [--content ...] [--status active|stale|archived] [--importance N] [--keywords "a,b"]
//   node self/memory.mjs archive <id>
//   node self/memory.mjs list [--status active]
// 环境变量 MEMORY_DB 可覆盖库路径（判据用临时库）。
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
// 2026-12-16 清洁版：数据目录与代码分离——HONEYKEEP_HOME（默认 ~/.dsh/honeykeep）。
// 兼容旧环境变量 HONEYKEEP_DB / MEMORY_DB（判据/测试用）。
const HONEYKEEP_HOME = process.env.HONEYKEEP_HOME || path.join(os.homedir(), '.dsh', 'honeykeep');
const DEFAULT_DB = process.env.HONEYKEEP_DB || process.env.MEMORY_DB || path.join(HONEYKEEP_HOME, 'memory.db');
const LEVELS = ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rules'];

function open(dbFile) {
  const db = new DatabaseSync(dbFile);
  db.exec(`CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY, level TEXT NOT NULL, title TEXT, content TEXT NOT NULL,
    importance INTEGER NOT NULL DEFAULT 1, keywords TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'active', project TEXT, subcategory TEXT, goal TEXT,
    source_session TEXT, corrected INTEGER DEFAULT 0, replaced_by TEXT, refuted_by TEXT,
    edit_history TEXT, created_at INTEGER, updated_at INTEGER, last_verified_at INTEGER
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS memory_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, op TEXT NOT NULL, id TEXT NOT NULL, payload TEXT
  )`);
  return db;
}

function argvTail(a) { const o = { _: [] }; for (let i = 0; i < a.length; i++) { if (a[i].startsWith('--')) { o[a[i].slice(2)] = a[i + 1]; i++ } else o._.push(a[i]) } return o }

function event(db, op, id, payload) {
  db.prepare('INSERT INTO memory_events (ts, op, id, payload) VALUES (?,?,?,?)').run(new Date().toISOString(), op, id, JSON.stringify(payload || {}));
}

export function importMeow(meowDbPath, dbFile = DEFAULT_DB) {
  const src = new DatabaseSync(meowDbPath, { readOnly: true });
  const db = open(dbFile);
  const ins = db.prepare(`INSERT OR REPLACE INTO memories
    (id,level,title,content,importance,keywords,status,project,subcategory,goal,source_session,corrected,replaced_by,refuted_by,edit_history,created_at,updated_at,last_verified_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  let n = 0; const per = {};
  db.exec('BEGIN');
  for (const level of LEVELS) {
    let rows;
    try { rows = src.prepare('SELECT * FROM ' + level).all() } catch { continue }
    per[level] = rows.length;
    for (const r of rows) {
      const keywords = typeof r.keywords === 'string' ? r.keywords : JSON.stringify(r.keywords || []);
      ins.run(r.id, level, r.title ?? null, r.content, r.importance ?? 1, keywords, r.status || 'active',
        r.project ?? null, r.subcategory ?? null, r.goal ?? null, r.source_session ?? null, r.corrected ? 1 : 0,
        r.replaced_by ?? null, r.refuted_by ?? null, r.editHistory_infoFrom ?? null,
        r.created_at ?? null, r.updated_at ?? null, r.last_verified_at ?? null);
      event(db, 'upsert', r.id, { level, from: 'import-meow' });
      n++;
    }
  }
  db.exec('COMMIT');
  src.close();
  return { imported: n, per };
}

export function loadMemories(dbFile = DEFAULT_DB) {
  const db = open(dbFile);
  const rows = db.prepare('SELECT * FROM memories').all();
  db.close();
  return rows.map((r) => ({ ...r, keywords: safeJson(r.keywords, []) }));
}
function safeJson(s, dflt) { try { return JSON.parse(s) } catch { return dflt } }

export function searchMemories(query, opts = {}, dbFile = DEFAULT_DB) {
  const statusList = String(opts.status || 'active').split(',').map((s) => s.trim()).filter(Boolean);
  const allowAll = statusList.includes('all');
  const rows = loadMemories(dbFile).filter((r) => allowAll || statusList.includes(r.status));
  const rawQ = String(query || '').toLowerCase().trim();
  const terms = rawQ.split(/[\s,，。;；:：、!?！？()（）"'“”]+/).filter(Boolean);
  if (!terms.length) return [];
  const qLower = rawQ.replace(/\s+/g, ' ');
  const wantLevels = opts.level ? String(opts.level).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const wantProjects = opts.project ? String(opts.project).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const minCreated = opts.days ? Date.now() - Number(opts.days) * 86400000 : 0;
  const scored = [];
  for (const r of rows) {
    if (wantLevels && !wantLevels.includes(r.level)) continue;
    if (wantProjects) {
      const projs = String(r.project || '').split(',').map((s) => s.trim());
      if (!wantProjects.some((p) => projs.includes(p))) continue;
    }
    if (minCreated && r.created_at && r.created_at < minCreated) continue;
    const hay = (r.content + ' ' + (r.title || '') + ' ' + (r.keywords || []).join(' ')).toLowerCase();
    let score = 0;
    for (const t of terms) { if (hay.includes(t)) score += 1 + Math.min(5, hay.split(t).length - 1) * 0.3 }
    // 中文查询常没有空格：整句里出现某条记忆的关键词，也算命中（关键词越长越可信）
    for (const kw of (r.keywords || [])) {
      const k = String(kw).toLowerCase().trim();
      if (k.length >= 2 && qLower.includes(k)) score += 1.5 + Math.min(1, k.length / 30);
    }
    if (score > 0) scored.push({ r, score });
  }
  scored.sort((a, b) => b.score - a.score || (b.r.updated_at || 0) - (a.r.updated_at || 0));
  return scored.slice(0, Number(opts.k || 10)).map((x) => x.r);
}

export function rememberMemory({ level, project, content, keywords = [], importance = 1, subcategory = null, goal = null, title = null, corrected = false, replaces = null, sourceSession = null, dbFile = DEFAULT_DB }) {
  if (!LEVELS.includes(level)) throw new Error('bad level: ' + level);
  if (!String(content || '').trim()) throw new Error('content 不能为空');
  const db = open(dbFile);
  const now = Date.now();
  const kw = Array.isArray(keywords) ? keywords : String(keywords || '').split(',').map((s) => s.trim()).filter(Boolean);
  const proj = project || '全局';
  const oldList = Array.isArray(replaces) ? replaces : (replaces ? String(replaces).split(',').map((s) => s.trim()).filter(Boolean) : []);
  // 2026-12-16 写入查重合并（保守版）：同 level、同 project 的 active 条目里，内容「归一后完全相同」
  // 就直接复用那一条——不新增重复行；关键词取并集、importance 取较大、updated_at 刷新，
  // 并记一条 update（from:'remember-dedupe'）。近重复（语义高相似）不做自动合并，留给 dream 候选。
  const normContent = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const target = normContent(content);
  let dup = null;
  for (const r of db.prepare("SELECT id, content, keywords, importance FROM memories WHERE status='active' AND level=? AND project=?").all(level, proj)) {
    if (normContent(r.content) === target) { dup = r; break; }
  }
  let id;
  let deduped = false;
  if (dup) {
    deduped = true;
    id = dup.id;
    const oldKw = safeJson(dup.keywords, []);
    const mergedKw = [...new Set([...oldKw, ...kw])];
    const mergedImp = Math.max(Number(dup.importance || 1), Number(importance || 1));
    db.prepare('UPDATE memories SET keywords=?, importance=?, updated_at=? WHERE id=?').run(JSON.stringify(mergedKw), mergedImp, now, id);
    event(db, 'update', id, { from: 'remember-dedupe', addedKeywords: kw.filter((k) => !oldKw.includes(k)), mergedKeywords: mergedKw, importance: mergedImp });
  } else {
    id = 'own-' + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
    db.prepare(`INSERT INTO memories (id,level,title,content,importance,keywords,status,project,subcategory,goal,source_session,corrected,created_at,updated_at) VALUES (?,?,?,?,?,?,'active',?,?,?,?,?,?,?)`)
      .run(id, level, title, content, importance, JSON.stringify(kw), proj, subcategory, goal, sourceSession || 'honeykeep', corrected ? 1 : 0, now, now);
    event(db, 'upsert', id, { level, from: 'remember' });
  }
  db.close();
  const archived = [];
  for (const old of oldList) {
    if (old === id) continue;
    const r = updateMemory(old, { status: 'archived', replaced_by: id }, dbFile);
    if (r.ok) archived.push(old);
  }
  return deduped ? { id, archived, deduped: true } : { id, archived };
}

/**
 * 项目全景（2026-12-16 加，对应 meow 的 memory_project）：给一个 project，把
 * active 记忆按「project 级总览 → 其它 level」排出可读清单；不联网、只读。
 * 优先 project 级的 subcategory=overview/structure/decisions/ops/todo，再按 importance/updated_at。
 */
export function memoryProject(project, opts = {}, dbFile = opts.dbFile || DEFAULT_DB) {
  const want = String(project || '').trim();
  if (!want) return { project: '', total: 0, items: [], text: '（project 必填）' };
  const db = open(dbFile);
  const rows = db.prepare("SELECT * FROM memories WHERE status='active'").all().map((r) => ({ ...r, keywords: safeJson(r.keywords, []) }));
  db.close();
  const mine = rows.filter((r) => String(r.project || '').split(',').map((s) => s.trim()).includes(want));
  const subRank = { overview: 0, structure: 1, decisions: 2, ops: 3, todo: 4 };
  const lvRank = { project: 0, rules: 1, user: 2, fact: 3, lesson: 4, topic: 5, soul: 6 };
  mine.sort((a, b) => (lvRank[a.level] ?? 9) - (lvRank[b.level] ?? 9)
    || ((a.level === 'project' ? subRank[a.subcategory] ?? 9 : 9) - (b.level === 'project' ? subRank[b.subcategory] ?? 9 : 9))
    || (Number(b.importance || 1) - Number(a.importance || 1))
    || (Number(b.updated_at || 0) - Number(a.updated_at || 0)));
  const max = Math.max(1, Math.min(60, Number(opts.k || 20)));
  const items = mine.slice(0, max).map((r) => ({
    id: r.id, level: r.level, subcategory: r.subcategory, importance: r.importance,
    title: r.title || null, snippet: String(r.content || '').replace(/\s+/g, ' ').slice(0, 180),
    updated_at: r.updated_at, last_verified_at: r.last_verified_at, keywords: r.keywords,
  }));
  const lines = [`【项目全景 · ${want}】（active ${mine.length} 条，取前 ${items.length}）`];
  for (const it of items) lines.push(`- [${it.level}${it.subcategory ? '·' + it.subcategory : ''}·${it.id}] ${it.title ? it.title + '：' : ''}${it.snippet}`);
  const bySub = {};
  for (const r of mine) if (r.level === 'project') bySub[r.subcategory || '未分类'] = (bySub[r.subcategory || '未分类'] || 0) + 1;
  return { project: want, total: mine.length, bySub, items, text: lines.join('\n') };
}

export function updateMemory(id, patch = {}, dbFile = DEFAULT_DB) {
  const db = open(dbFile);
  const cur = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
  if (!cur) { db.close(); return { ok: false, reason: 'not found' } }
  let kw = cur.keywords;
  if (patch.keywords !== undefined) kw = JSON.stringify(Array.isArray(patch.keywords) ? patch.keywords : String(patch.keywords || '').split(',').map((s) => s.trim()).filter(Boolean));
  const fields = {
    title: patch.title !== undefined ? patch.title : cur.title,
    content: patch.content !== undefined ? patch.content : cur.content,
    importance: patch.importance !== undefined ? patch.importance : cur.importance,
    keywords: kw,
    status: patch.status !== undefined ? patch.status : cur.status,
    project: patch.project !== undefined ? patch.project : cur.project,
    subcategory: patch.subcategory !== undefined ? patch.subcategory : cur.subcategory,
    goal: patch.goal !== undefined ? patch.goal : cur.goal,
    corrected: patch.corrected !== undefined ? (patch.corrected ? 1 : 0) : cur.corrected,
    replaced_by: patch.replaced_by !== undefined ? patch.replaced_by : cur.replaced_by,
    refuted_by: patch.refuted_by !== undefined ? patch.refuted_by : cur.refuted_by,
    last_verified_at: patch.last_verified_at !== undefined ? patch.last_verified_at : cur.last_verified_at,
  };
  db.prepare('UPDATE memories SET title=?, content=?, importance=?, keywords=?, status=?, project=?, subcategory=?, goal=?, corrected=?, replaced_by=?, refuted_by=?, last_verified_at=?, updated_at=? WHERE id=?')
    .run(fields.title, fields.content, fields.importance, fields.keywords, fields.status, fields.project, fields.subcategory, fields.goal, fields.corrected, fields.replaced_by, fields.refuted_by, fields.last_verified_at, Date.now(), id);
  event(db, fields.status === 'archived' && cur.status !== 'archived' ? 'archive' : 'update', id, patch);
  db.close();
  return { ok: true, id, status: fields.status };
}

export function stats(dbFile = DEFAULT_DB) {
  const db = open(dbFile);
  const byLevel = db.prepare('SELECT level, COUNT(*) c FROM memories GROUP BY level').all();
  const byStatus = db.prepare('SELECT status, COUNT(*) c FROM memories GROUP BY status').all();
  const total = db.prepare('SELECT COUNT(*) c FROM memories').get().c;
  const ev = db.prepare('SELECT COUNT(*) c FROM memory_events').get().c;
  db.close();
  return { total, events: ev, byLevel, byStatus };
}


// ---------- 语义向量通道（2026-12-15 补） ----------
// 原本语义召回是 2026-10-11 自建的 meow-3ch 补丁（打在 meow-memory 上，本地 bge-small-zh ONNX + RRF）；
// meow-memory 停用后这条通道没搬过来。现在按新库重做：向量缓存放 self/memory-vec/vectors.json，
// 旧的 .dsh-meow/vectors.json 原样拷过来复用已有 5,451 条（id 与 textOf 口径相同 ⇒ hash 能对上）。
const VEC_DIR = process.env.HONEYKEEP_VEC_DIR || process.env.MEMORY_VEC_DIR || path.join(HONEYKEEP_HOME, 'memory-vec');
const EMBED_MODULE = path.join(HERE, 'embed-3ch.mjs');
let embedModPromise = null;
async function loadEmbedModule() {
  if (!embedModPromise) embedModPromise = import('file:///' + EMBED_MODULE.replace(/\\/g, '/')).catch(() => null);
  return embedModPromise;
}

/** 增量补/更新向量（只处理 active 行；返回 index size，失败返回 0）。 */
export async function prepareMemoryVectors(dbFile = DEFAULT_DB) {
  const mod = await loadEmbedModule();
  if (!mod) return 0;
  const rows = loadMemories(dbFile).filter((r) => r.status === 'active');
  const index = await mod.prepareVectorIndex(rows, VEC_DIR);
  return index ? index.size : 0;
}

/** 语义召回（bge-small-zh 余弦 top-K）；运行时/模型缺失或查询为空 ⇒ []（失败即无害）。 */
export async function searchMemoriesSemantic(query, opts = {}, dbFile = DEFAULT_DB) {
  const mod = await loadEmbedModule();
  if (!mod) return [];
  const qv = await mod.getQueryVector(String(query || ''));
  if (!qv) return [];
  const allRows = loadMemories(dbFile);
  const activeRows = allRows.filter((r) => r.status === 'active');
  // 向量缓存只维护 active 行（归档条不进索引，也就不会被语义召回）
  const index = await mod.prepareVectorIndex(activeRows, VEC_DIR);
  if (!index) return [];
  const wantLevels = opts.level ? String(opts.level).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const wantProjects = opts.project ? String(opts.project).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const statusOpt = String(opts.status || 'active').trim();
  const statuses = statusOpt === 'all' ? null : statusOpt.split(',').map((s) => s.trim()).filter(Boolean);
  const minTs = opts.days ? Date.now() - Number(opts.days) * 86400000 : null;
  const allowed = allRows.filter((r) => {
    if (r.status !== 'active' && !statuses) return false; // 只有 active 有向量
    if (statuses && !statuses.includes(r.status || 'active')) return false;
    if (minTs !== null && Number(r.created_at || 0) < minTs) return false;
    if (wantLevels && !wantLevels.includes(r.level)) return false;
    if (wantProjects) { const projs = String(r.project || '').split(',').map((s) => s.trim()); if (!wantProjects.some((p) => projs.includes(p))) return false; }
    return true;
  });
  const top = mod.cosineTopK(qv, index, allowed, Math.max(Number(opts.k || 10), 1));
  const byId = new Map(allRows.map((r) => [r.id, r]));
  return top.map((x) => ({ ...byId.get(x.id), semanticScore: Math.round(x.score * 1000) / 1000 }));
}

/** 词面 + 语义 RRF 融合（k=60）。opts.语义通道不可用时自然退化成词面结果。 */
export async function searchMemoriesHybrid(query, opts = {}, dbFile = DEFAULT_DB) {
  const k = Math.max(1, Number(opts.k || 10));
  const kw = searchMemories(query, { ...opts, k: Math.max(k, 30) }, dbFile);
  const minSem = Number(opts.minSemantic ?? 0.5);
  const sem = (await searchMemoriesSemantic(query, { ...opts, k: Math.max(k, 30) }, dbFile)).filter((r) => (r.semanticScore ?? 0) >= minSem);
  const scored = new Map();
  const add = (r, kind, rank) => {
    const e = scored.get(r.id) || { r, score: 0, keywordRank: null, semanticRank: null };
    e.score += 1 / (60 + rank);
    if (kind === 'kw') e.keywordRank = rank + 1; else e.semanticRank = rank + 1;
    if (kind === 'sem') e.semanticScore = r.semanticScore;
    scored.set(r.id, e);
  };
  kw.forEach((r, idx) => add(r, 'kw', idx));
  sem.forEach((r, idx) => add(r, 'sem', idx));
  return [...scored.values()].sort((a, b) => b.score - a.score).slice(0, k)
    .map((e) => ({ ...e.r, score: Math.round(e.score * 10000) / 10000, keywordRank: e.keywordRank, semanticRank: e.semanticRank, semanticScore: e.semanticScore ?? null }));
}

// ---------- CLI ----------
if (process.argv[1] && import.meta.url === ('file:///' + process.argv[1].replace(/\\/g, '/')).replace('////', '///')) {
  const [cmd, ...rest] = process.argv.slice(2);
  const a = argvTail(rest);
  if (cmd === 'import') { const r = importMeow(a._[0]); console.log(JSON.stringify(r)) }
  else if (cmd === 'stats') { console.log(JSON.stringify(stats(), null, 1)) }
  else if (cmd === 'search') {
    const q0 = a._[0] || a.q || '';
    if (a.semantic) {
      const res = await searchMemoriesSemantic(q0, a);
      for (const r of res) console.log(`[${r.level}] ${r.id} | sem=${r.semanticScore ?? '-'} | ${String(r.content).replace(/\s+/g, ' ').slice(0, 90)}`);
      console.log('hits=' + res.length);
    } else if (a.hybrid) {
      const res = await searchMemoriesHybrid(q0, a);
      for (const r of res) console.log(`[${r.level}] ${r.id} | rrf=${r.score} kw#${r.keywordRank ?? '-'} sem#${r.semanticRank ?? '-'} | ${String(r.content).replace(/\s+/g, ' ').slice(0, 90)}`);
      console.log('hits=' + res.length);
    } else {
      const res = searchMemories(q0, a);
      for (const r of res) console.log(`[${r.level}] ${r.id} | ${String(r.content).replace(/\s+/g, ' ').slice(0, 90)}`);
      console.log('hits=' + res.length);
    }
  }
  else if (cmd === 'read') { const rows = loadMemories(); const r = rows.find((x) => x.id === a._[0] || x.id.startsWith(a._[0])); console.log(JSON.stringify(r || null, null, 1)) }
  else if (cmd === 'project') { const r = memoryProject(a._[0], { k: Number(a.k || 20) }); console.log(a.json ? JSON.stringify(r, null, 1) : r.text) }
  else if (cmd === 'remember') { const r = rememberMemory({ level: a.level || 'fact', project: a.project || '全局', content: a.content || '', keywords: (a.keywords || '').split(',').map((s) => s.trim()).filter(Boolean), importance: Number(a.importance || 1) }); console.log(r.id) }
  else if (cmd === 'update' || cmd === 'archive') { const patch = cmd === 'archive' ? { status: 'archived' } : {}; if (a.content !== undefined) patch.content = a.content; if (a.status !== undefined) patch.status = a.status; if (a.importance !== undefined) patch.importance = Number(a.importance); if (a.keywords !== undefined) patch.keywords = a.keywords.split(','); console.log(JSON.stringify(updateMemory(a._[0], patch))) }
  else if (cmd === 'list') { const rows = loadMemories().filter((r) => !a.status || r.status === a.status); console.log('count=' + rows.length) }
  else console.log('usage: stats|search [--semantic|--hybrid]|read|remember|update|archive|list|import|vecbuild');
}
