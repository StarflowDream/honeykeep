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
const PROVENANCE_VALUES = ['stated', 'observed', 'derived', 'inferred', 'unknown'];
const EVIDENCE_KINDS = ['user_quote', 'file', 'tool_output', 'doc', 'session', 'other'];
const OBSERVED_KINDS = ['file', 'tool_output', 'doc', 'session'];
const EVIDENCE_EXCERPT_MAX = 240;
const EVIDENCE_POINTER_MAX = 2048;
const SCOPE_MAX = 200;
// 2026-12-17 P1：使用反馈（memory_usage）常量。权重由信号决定（不由调用方传入）；正信号封顶，
// 负信号（replaced/refuted/outcome_bad）不封顶以便留审计记录；排序乘子最多 ±10%。
const USAGE_SIGNALS = ['cited', 'outcome_good', 'outcome_bad', 'replaced', 'refuted'];
const USAGE_WEIGHTS = { cited: 0.25, outcome_good: 1, outcome_bad: -1, replaced: -1, refuted: -1 };
const USAGE_OUTCOME_SOURCES = ['user', 'verifier', 'task_result'];
const USAGE_ALPHA = 0.10;
const USAGE_M0 = 5;
const USAGE_HALF_LIFE_DAYS = 60;
const USAGE_POSITIVE_CAP_30D = 20;
const USAGE_EVIDENCE_MAX = 1000;

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function hasRef(v) { return v !== null && v !== undefined && String(v).trim() !== ''; }

// 2026-12-17 P0 ②：additive schema。旧库 memories 只有 18 列；open() 幂等补 4 个可空列 +
// 两张新表，不重写旧行、不改既有 id/时间戳/事件。新库直接按完整 22 列 DDL 建表。
function ensureSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY, level TEXT NOT NULL, title TEXT, content TEXT NOT NULL,
    importance INTEGER NOT NULL DEFAULT 1, keywords TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'active', project TEXT, subcategory TEXT, goal TEXT,
    source_session TEXT, corrected INTEGER DEFAULT 0, replaced_by TEXT, refuted_by TEXT,
    edit_history TEXT, created_at INTEGER, updated_at INTEGER, last_verified_at INTEGER,
    provenance TEXT, scope TEXT, valid_until INTEGER, review_by INTEGER
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS memory_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, op TEXT NOT NULL, id TEXT NOT NULL, payload TEXT
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS memory_evidence (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('user_quote','file','tool_output','doc','session','other')),
    pointer TEXT NOT NULL,
    excerpt TEXT,
    excerpt_sha256 TEXT,
    captured_at INTEGER,
    source_session TEXT,
    dedupe_key TEXT NOT NULL UNIQUE
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS memory_relations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    rel TEXT NOT NULL CHECK (rel IN ('replaces','refutes','conflicts_with')),
    reason TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(from_id, to_id, rel)
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_evidence_memory ON memory_evidence(memory_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_relations_from ON memory_relations(from_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_relations_to ON memory_relations(to_id)');
  db.exec(`CREATE TABLE IF NOT EXISTS memory_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id TEXT NOT NULL,
    signal TEXT NOT NULL CHECK (signal IN ('cited','outcome_good','outcome_bad','replaced','refuted')),
    source TEXT NOT NULL,
    weight REAL NOT NULL,
    created_at INTEGER NOT NULL,
    task_id TEXT,
    turn_id TEXT,
    outcome TEXT,
    evidence TEXT,
    source_session TEXT,
    query_hash TEXT,
    meta TEXT,
    dedupe_key TEXT NOT NULL UNIQUE
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_usage_memory ON memory_usage(memory_id, created_at)');
  const cols = new Set(db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name));
  for (const [name, type] of [['provenance', 'TEXT'], ['scope', 'TEXT'], ['valid_until', 'INTEGER'], ['review_by', 'INTEGER']]) {
    if (!cols.has(name)) db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${type}`);
  }
}

function open(dbFile) {
  const db = new DatabaseSync(dbFile);
  ensureSchema(db);
  return db;
}

function normalizeProvenance(p) {
  if (p === undefined || p === null || p === '') return 'unknown';
  const v = String(p).trim().toLowerCase();
  if (!PROVENANCE_VALUES.includes(v)) throw new Error('bad provenance: ' + p);
  return v;
}

function normalizeMs(v, field) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('bad ' + field);
    return Math.trunc(v);
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (/^-?\d+$/.test(s)) return Math.trunc(Number(s));
    const t = Date.parse(s);
    if (Number.isFinite(t)) return t;
  }
  throw new Error('bad ' + field);
}

function normalizeScope(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if ([...s].length > SCOPE_MAX) throw new Error('scope 超过 ' + SCOPE_MAX + ' 字符');
  return s;
}

function relationList(v) {
  if (v === undefined || v === null || v === '') return [];
  const raw = Array.isArray(v) ? v : String(v).split(',');
  return [...new Set(raw.map((s) => String(s ?? '').trim()).filter(Boolean))];
}

function normalizeEvidenceItems(memoryId, list, now, sourceSession) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error('evidence 必须是数组');
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') throw new Error('bad evidence item');
    const kind = String(item.kind || '').trim();
    if (!EVIDENCE_KINDS.includes(kind)) throw new Error('bad evidence kind: ' + item.kind);
    const pointer = String(item.pointer ?? '').trim();
    if (!pointer) throw new Error('evidence pointer 不能为空');
    if (pointer.length > EVIDENCE_POINTER_MAX) throw new Error('evidence pointer 过长');
    let excerpt = item.excerpt === undefined || item.excerpt === null ? null : String(item.excerpt).replace(/\s+/g, ' ').trim();
    if (excerpt === '') excerpt = null;
    if (excerpt !== null && [...excerpt].length > EVIDENCE_EXCERPT_MAX) throw new Error('evidence excerpt 超过 ' + EVIDENCE_EXCERPT_MAX + ' 字符');
    const excerptSha = excerpt === null ? '' : sha256(excerpt);
    const capturedAt = item.captured_at === undefined || item.captured_at === null ? now : normalizeMs(item.captured_at, 'evidence.captured_at');
    const source = item.source_session !== undefined ? item.source_session : sourceSession;
    const dedupeKey = sha256([memoryId, kind, pointer, excerptSha].join('\x1f'));
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ memoryId, kind, pointer, excerpt, excerptSha, capturedAt, source: source == null ? null : String(source), dedupeKey });
  }
  return out;
}

function validateProvenanceEvidence(provenance, evidenceItems) {
  if (!['stated', 'observed', 'derived'].includes(provenance)) return;
  if (!evidenceItems.length) throw new Error('provenance ' + provenance + ' 需要至少 1 条 evidence');
  if (provenance === 'stated' && !evidenceItems.some((e) => e.kind === 'user_quote')) throw new Error('stated 需要 user_quote 证据');
  if (provenance === 'observed' && !evidenceItems.some((e) => OBSERVED_KINDS.includes(e.kind))) throw new Error('observed 需要 file/tool_output/doc/session 证据');
}

function insertEvidence(db, items) {
  if (!items.length) return 0;
  const ins = db.prepare('INSERT OR IGNORE INTO memory_evidence (memory_id,kind,pointer,excerpt,excerpt_sha256,captured_at,source_session,dedupe_key) VALUES (?,?,?,?,?,?,?,?)');
  let added = 0;
  for (const e of items) {
    const info = ins.run(e.memoryId, e.kind, e.pointer, e.excerpt, e.excerptSha, e.capturedAt, e.source, e.dedupeKey);
    added += Number(info.changes || 0);
  }
  return added;
}

function insertRelation(db, fromId, toId, rel, reason, now) {
  db.prepare('INSERT OR IGNORE INTO memory_relations (from_id,to_id,rel,reason,created_at) VALUES (?,?,?,?,?)')
    .run(fromId, toId, rel, reason == null ? null : String(reason).slice(0, 500), now);
}

function inTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* rollback best-effort */ }
    throw e;
  }
}

export function isCurrentRow(r, now = Date.now()) {
  return r.status === 'active'
    && !hasRef(r.replaced_by)
    && !hasRef(r.refuted_by)
    && !(r.valid_until !== null && r.valid_until !== undefined && Number(r.valid_until) < now);
}

export function freshnessOf(r, now = Date.now()) {
  if (r.status === 'active') {
    if (hasRef(r.replaced_by)) return 'superseded';
    if (hasRef(r.refuted_by)) return 'refuted';
    if (r.valid_until !== null && r.valid_until !== undefined && Number(r.valid_until) < now) return 'expired';
    if (r.review_by !== null && r.review_by !== undefined && Number(r.review_by) < now) return 'review_due';
    return 'current';
  }
  if (r.status === 'archived') {
    if (hasRef(r.replaced_by)) return 'superseded';
    if (hasRef(r.refuted_by)) return 'refuted';
    return 'archived';
  }
  if (r.status === 'stale') return hasRef(r.refuted_by) ? 'refuted' : 'stale';
  return r.status || 'unknown';
}

function requestScope(opts) {
  const statusList = String(opts.status || 'active').split(',').map((s) => s.trim()).filter(Boolean);
  const allowAll = statusList.includes('all');
  const explicitNonCurrent = statusList.some((s) => s === 'archived' || s === 'stale');
  const includeNotCurrent = allowAll || opts.includeNotCurrent === true || explicitNonCurrent;
  return { statusList, allowAll, includeNotCurrent };
}

function passesScopeFilters(r, opts, wantLevels, wantProjects, minCreated) {
  if (wantLevels && !wantLevels.includes(r.level)) return false;
  if (wantProjects) {
    const projs = String(r.project || '').split(',').map((s) => s.trim());
    if (!wantProjects.some((p) => projs.includes(p))) return false;
  }
  if (minCreated && r.created_at && r.created_at < minCreated) return false;
  return true;
}

function computeSuppressed(scopeRows, sel, now) {
  const counts = { expired: 0, superseded: 0, refuted: 0 };
  if (sel.includeNotCurrent) return counts;
  for (const r of scopeRows) {
    if (isCurrentRow(r, now)) continue;
    if (hasRef(r.replaced_by)) counts.superseded++;
    else if (hasRef(r.refuted_by)) counts.refuted++;
    else if (r.status === 'active' && r.valid_until !== null && r.valid_until !== undefined && Number(r.valid_until) < now) counts.expired++;
  }
  return counts;
}

function attachSuppressed(list, suppressed) {
  Object.defineProperty(list, 'suppressed', { value: suppressed, enumerable: false, configurable: true });
  return list;
}

function annotateSearchRows(dbFile, rows, now) {
  if (!rows.length) return rows;
  const db = open(dbFile);
  const evCount = new Map();
  const conflicts = new Map();
  try {
    const ids = rows.map((r) => r.id);
    const ph = ids.map(() => '?').join(',');
    for (const row of db.prepare(`SELECT memory_id, COUNT(*) c FROM memory_evidence WHERE memory_id IN (${ph}) GROUP BY memory_id`).all(...ids)) {
      evCount.set(row.memory_id, Number(row.c));
    }
    for (const rel of db.prepare(`SELECT from_id, to_id FROM memory_relations WHERE rel='conflicts_with' AND (from_id IN (${ph}) OR to_id IN (${ph}))`).all(...ids, ...ids)) {
      if (rel.from_id === rel.to_id) continue;
      if (!conflicts.has(rel.from_id)) conflicts.set(rel.from_id, new Set());
      if (!conflicts.has(rel.to_id)) conflicts.set(rel.to_id, new Set());
      conflicts.get(rel.from_id).add(rel.to_id);
      conflicts.get(rel.to_id).add(rel.from_id);
    }
  } finally {
    db.close();
  }
  return rows.map((r) => {
    const out = {
      ...r,
      provenance: r.provenance || 'unknown',
      freshness: freshnessOf(r, now),
      reviewDue: r.status === 'active' && r.review_by !== null && r.review_by !== undefined && Number(r.review_by) < now,
      evidenceCount: evCount.get(r.id) || 0,
    };
    if (conflicts.has(r.id)) out.conflictsWith = [...conflicts.get(r.id)];
    return out;
  });
}

// ---------- 2026-12-17 P1：使用反馈 memory_usage（append-only；权重由信号决定） ----------
function normalizeUsageInput(input) {
  if (!input || typeof input !== 'object') throw new Error('recordUsage: 需要对象参数');
  const memoryId = String(input.memoryId ?? input.memory_id ?? input.id ?? '').trim();
  if (!memoryId) throw new Error('recordUsage: memoryId 不能为空');
  const signal = String(input.signal ?? '').trim();
  if (!USAGE_SIGNALS.includes(signal)) throw new Error('recordUsage: 未知 signal: ' + input.signal);
  let source = String(input.source ?? '').trim();
  const norm = (v, max) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim().slice(0, max));
  const taskId = norm(input.taskId ?? input.task_id, 200);
  const turnId = norm(input.turnId ?? input.turn_id, 200);
  const outcome = norm(input.outcome, 200);
  const evidenceRaw = input.evidence === undefined || input.evidence === null ? '' : String(input.evidence).trim();
  const evidence = evidenceRaw || null;
  const sourceSession = norm(input.sourceSession ?? input.source_session, 200);
  const queryHash = norm(input.queryHash ?? input.query_hash, 128);
  let meta = null;
  if (input.meta !== undefined && input.meta !== null && input.meta !== '') {
    meta = typeof input.meta === 'string' ? input.meta : JSON.stringify(input.meta);
    if (meta.length > 1000) throw new Error('recordUsage: meta 过长');
  }
  if (signal === 'outcome_good' || signal === 'outcome_bad') {
    // 外部可核对硬规则：不接受 agent 自评 / unknown / 空 evidence。
    if (!USAGE_OUTCOME_SOURCES.includes(source)) throw new Error(signal + ' 需要外部可核对来源 source ∈ ' + USAGE_OUTCOME_SOURCES.join('/'));
    if (!evidence) throw new Error(signal + ' 需要可核对 evidence 指针/结果引用');
    if (evidence.length > USAGE_EVIDENCE_MAX) throw new Error('recordUsage: evidence 过长');
  } else if (signal === 'cited') {
    if (!source) source = 'agent'; // 弱正信号：只表示当轮确实引用了；靠 task/turn 去重，不单独当正确性。
  } else {
    if (!source) source = 'system'; // replaced / refuted：通常由 remember/update 自动记
  }
  if (source.length > 64) throw new Error('recordUsage: source 过长');
  let dedupeKey;
  if (signal === 'cited') dedupeKey = sha256(['cited', memoryId, taskId || '', turnId || '', queryHash || ''].join('\x1f'));
  else if (signal === 'outcome_good' || signal === 'outcome_bad') dedupeKey = sha256([signal, memoryId, taskId || '', evidence].join('\x1f'));
  else dedupeKey = sha256([signal, memoryId, taskId || ''].join('\x1f'));
  return { memoryId, signal, source, weight: USAGE_WEIGHTS[signal], taskId, turnId, outcome, evidence, sourceSession, queryHash, meta, dedupeKey };
}

function usageFromEvents(events, now) {
  let num = 0;
  let den = USAGE_M0;
  for (const e of events) {
    const ageDays = Math.max(0, (now - Number(e.created_at || 0)) / 86400000);
    const decay = Math.pow(0.5, ageDays / USAGE_HALF_LIFE_DAYS);
    num += Number(e.weight || 0) * decay;
    den += decay;
  }
  const score = Math.max(-1, Math.min(1, num / den));
  return { score: Math.round(score * 10000) / 10000, multiplier: Math.round((1 + USAGE_ALPHA * score) * 10000) / 10000, count: events.length };
}

function getUsageScoreOn(db, memoryId, now = Date.now()) {
  const events = db.prepare('SELECT weight, created_at FROM memory_usage WHERE memory_id = ?').all(String(memoryId));
  return usageFromEvents(events, now);
}

/** 记录一条使用信号。返回 {ok,id,added,duplicate?,capped?,weight,usageScore?}；非法输入抛错，无记忆返回 ok:false。 */
export function recordUsage(input = {}, dbFile = null) {
  const file = dbFile || input?.dbFile || DEFAULT_DB;
  const db = open(file);
  try {
    return recordUsageOn(db, input, Date.now());
  } finally {
    db.close();
  }
}

function recordUsageOn(db, input, now = Date.now()) {
  const u = normalizeUsageInput(input);
  const mem = db.prepare('SELECT id FROM memories WHERE id = ?').get(u.memoryId);
  if (!mem) return { ok: false, reason: 'memory_not_found', memoryId: u.memoryId };
  const existing = db.prepare('SELECT id FROM memory_usage WHERE dedupe_key = ?').get(u.dedupeKey);
  if (existing) return { ok: true, id: Number(existing.id), added: false, duplicate: true, signal: u.signal, weight: u.weight };
  // 防刷分：单记忆 30 天内的正信号（cited/outcome_good）最多计 20 条；负信号不受此封顶（保留审计）。
  if (u.weight > 0) {
    const since = now - 30 * 86400000;
    const c = db.prepare('SELECT COUNT(*) c FROM memory_usage WHERE memory_id = ? AND weight > 0 AND created_at >= ?').get(u.memoryId, since).c;
    if (Number(c) >= USAGE_POSITIVE_CAP_30D) return { ok: true, id: null, added: false, capped: true, signal: u.signal, weight: u.weight };
  }
  const info = db.prepare(`INSERT INTO memory_usage (memory_id,signal,source,weight,created_at,task_id,turn_id,outcome,evidence,source_session,query_hash,meta,dedupe_key)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    u.memoryId, u.signal, u.source, u.weight, now, u.taskId, u.turnId, u.outcome, u.evidence, u.sourceSession, u.queryHash, u.meta, u.dedupeKey,
  );
  const usageScore = getUsageScoreOn(db, u.memoryId, now).score;
  return { ok: true, id: Number(info.lastInsertRowid), added: true, signal: u.signal, weight: u.weight, usageScore };
}

/** 读取某条记忆的 usage 原始信号（append-only；不含原始 query 正文）。 */
export function getUsage(memoryId, dbFile = DEFAULT_DB, opts = {}) {
  const db = open(dbFile);
  try {
    const limit = Math.max(1, Math.min(200, Number(opts.limit || 100)));
    return db.prepare(`SELECT id, memory_id, signal, source, weight, created_at, task_id, turn_id, outcome, evidence, source_session, query_hash, meta
      FROM memory_usage WHERE memory_id = ? ORDER BY id LIMIT ?`).all(String(memoryId), limit);
  } finally {
    db.close();
  }
}

/** 归一化 usage 分（[-1,1]）与排序乘子（[0.9,1.1]）。 */
export function getUsageScore(memoryId, dbFile = DEFAULT_DB, now = Date.now()) {
  const db = open(dbFile);
  try {
    return getUsageScoreOn(db, memoryId, now);
  } finally {
    db.close();
  }
}

/** 批量计算候选 id 的 usage 分（单次查询，用于搜索排序）。 */
function usageScoresFor(dbFile, ids, now = Date.now()) {
  const out = new Map();
  const uniq = [...new Set(ids)];
  if (!uniq.length) return out;
  const db = open(dbFile);
  try {
    const ph = uniq.map(() => '?').join(',');
    const rows = db.prepare(`SELECT memory_id, weight, created_at FROM memory_usage WHERE memory_id IN (${ph})`).all(...uniq);
    const by = new Map();
    for (const r of rows) {
      if (!by.has(r.memory_id)) by.set(r.memory_id, []);
      by.get(r.memory_id).push(r);
    }
    for (const id of uniq) out.set(id, usageFromEvents(by.get(id) || [], now));
  } finally {
    db.close();
  }
  return out;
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

export function loadMemories(dbFile = DEFAULT_DB, opts = {}) {
  const db = open(dbFile);
  let rows;
  let evMap = null;
  try {
    rows = db.prepare('SELECT * FROM memories').all();
    // 显式 opts.withEvidence=true 才附带 evidence 数组；默认不返回大字段。
    if (opts && opts.withEvidence) {
      evMap = new Map();
      for (const e of db.prepare('SELECT id, memory_id, kind, pointer, excerpt, excerpt_sha256, captured_at, source_session FROM memory_evidence ORDER BY id').all()) {
        if (!evMap.has(e.memory_id)) evMap.set(e.memory_id, []);
        evMap.get(e.memory_id).push(e);
      }
    }
  } finally {
    db.close();
  }
  return rows.map((r) => {
    const o = { ...r, keywords: safeJson(r.keywords, []), provenance: r.provenance || 'unknown' };
    if (evMap) o.evidence = evMap.get(r.id) || [];
    return o;
  });
}

export function getEvidence(memoryId, dbFile = DEFAULT_DB, opts = {}) {
  const db = open(dbFile);
  try {
    const limit = Math.max(1, Math.min(200, Number(opts.limit || 50)));
    return db.prepare('SELECT id, memory_id, kind, pointer, excerpt, excerpt_sha256, captured_at, source_session FROM memory_evidence WHERE memory_id = ? ORDER BY id LIMIT ?').all(String(memoryId), limit);
  } finally {
    db.close();
  }
}

export function getRelations(memoryId, dbFile = DEFAULT_DB) {
  const db = open(dbFile);
  try {
    return db.prepare('SELECT id, from_id, to_id, rel, reason, created_at FROM memory_relations WHERE from_id = ? OR to_id = ? ORDER BY id').all(String(memoryId), String(memoryId));
  } finally {
    db.close();
  }
}
function safeJson(s, dflt) { try { return JSON.parse(s) } catch { return dflt } }

// 2026-12-17 P0 ①：关键词检索补 IDF 词面覆盖 + 收紧原「query 含泛关键词就加分」规则。
// 背景：原规则只要 query 里出现某条记忆的任一 ≥2 字关键词就给 1.5+ 分，实测 4/6 无答案题
// 被泛词/短词硬凑命中；换说法（paraphrase）又 0/7。这里用中文 bigram + ASCII token 的
// 文档频率（df）加权覆盖率召回换说法，同时过滤停用字/泛词；原精确规则只在「强证据」时
// 保留（整词/短语命中，或 ≥2 个关键词，或单个 ≥4 字关键词），避免单短词误报。
// 评分参数在 2026-12-17 固定基线快照上校准（非通用最优）；opts 接口不变。
const LEX_MAX_DF_FRAC = 0.10;   // query 单元在活跃库中的 df 占比 >10% 视为泛词，不参与加权
const LEX_MIN_UNITS = 2;        // 至少命中 2 个不同的加权单元才算词面证据
const LEX_MIN_COVERAGE = 0.33;  // 命中的 idf 权重和 / 可用 query 单元 idf 和
const LEX_EXACT_BONUS = 0.15;   // 强精确证据（整词命中/多关键词）在排序中的小加成
const DEFAULT_MIN_SEMANTIC_SCORE = 0.55; // 非 scoped 语义余弦最低分（2026-12-17 校准；保住旧判据 0.556 查询）
const DEFAULT_SCOPED_MIN_SEMANTIC_SCORE = 0.66; // 带 project 过滤时语料池更小、余弦偏高：0.66 校准（挡掉跨项目无答案 0.644）
const DEFAULT_HYBRID_MIN_SEMANTIC_SCORE = 0.66; // hybrid 的 semantic 通道默认最低分
const SEMANTIC_LEX_RERANK_WEIGHT = 0.10; // 语义结果按「余弦分 + 0.10 * 词面覆盖率」小幅重排
const HYBRID_SEM_WEIGHT = 1.2;  // RRF 里语义通道权重略高于关键词（纯语义 top1 更稳）
const HYBRID_KW_WEIGHT = 1.0;
const LEX_STOP_CHARS = new Set([...'的了呢吧吗啊么是在有和就都也很不还又把被让给对从到向与及而但或等这那哪谁什怎多少几些个一我你他她它们没为以于之其此所则若即尚']);
const LEX_STOP_CJK = new Set(['时候', '现在', '已经', '可以', '需要', '应该', '可能', '如果', '因为', '所以', '但是', '然后', '或者', '以及', '而且', '不过', '只是', '还是', '就是', '不是', '没有', '我们', '你们', '他们', '自己', '大家', '别人', '问题', '回答', '东西', '事情', '地方', '部分', '情况', '意思', '请问', '告诉', '知道', '觉得', '感觉', '帮忙', '谢谢', '你好', '希望', '打算', '准备', '开始', '继续', '直接', '真的', '确实', '非常', '比较', '特别', '最好', '很多', '更多', '有些', '所有', '这种', '那种', '这里', '那里', '起来', '出来', '下来', '上去', '进去', '出去', '回来', '过去', '过来', '一次', '每次', '这次', '那次', '哪些', '哪个', '哪里', '哪儿', '为什么', '如何', '怎样', '这样', '那样', '时间', '空间']);
const LEX_STOP_ASCII = new Set(['the', 'and', 'for', 'not', 'are', 'is', 'was', 'were', 'with', 'from', 'this', 'that', 'you', 'your', 'can', 'will', 'has', 'have', 'had', 'but', 'all', 'any', 'how', 'what', 'why', 'when', 'where', 'who', 'which', 'does', 'did', 'done', 'use', 'using', 'one', 'two', 'to', 'of', 'in', 'on', 'at', 'as', 'by', 'or', 'an', 'it', 'be', 'if', 'we', 'he', 'she', 'they', 'them', 'his', 'her', 'its', 'our', 'their', 'me', 'my', 'do', 'so', 'no', 'yes', 'about', 'into', 'than', 'then', 'there', 'here']);

function lexUnits(text) {
  const s = String(text || '').toLowerCase();
  const set = new Set();
  for (const m of s.matchAll(/[a-z0-9][a-z0-9_.\-]*/g)) {
    const t = m[0];
    const add = (x) => { if (x.length >= 2 && !/^[0-9]+$/.test(x) && !LEX_STOP_ASCII.has(x)) set.add('L:' + x) };
    add(t);
    for (const part of t.split(/[._\-]+/)) add(part);
  }
  for (const m of s.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = m[0];
    if (run.length === 1) {
      if (!LEX_STOP_CHARS.has(run)) set.add('C:' + run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        const b = run.slice(i, i + 2);
        if (!LEX_STOP_CJK.has(b) && !LEX_STOP_CHARS.has(b[0]) && !LEX_STOP_CHARS.has(b[1])) set.add('C:' + b);
      }
    }
  }
  return set;
}

// 每个 dbFile 按 (size, mtimeNs, 行数, 最大 updated_at) 缓存一次词面索引；写库后签名变化自动重建。
const LEX_CACHE = new Map();
function lexIndexFor(dbFile, allRows) {
  let sig = 'nostat';
  try { const st = fs.statSync(dbFile, { bigint: true }); sig = st.size.toString() + ':' + st.mtimeNs.toString(); } catch { /* temp/memory fallback */ }
  let maxUpdated = 0;
  for (const r of allRows) { const u = Number(r.updated_at || 0); if (u > maxUpdated) maxUpdated = u; }
  const key = dbFile + '|' + sig + '|' + allRows.length + '|' + maxUpdated;
  const hit = LEX_CACHE.get(key);
  if (hit) return hit;
  const byId = new Map();
  const df = new Map();
  let activeCount = 0;
  for (const r of allRows) {
    const set = lexUnits((r.keywords || []).join(' ') + ' ' + (r.title || ''));
    byId.set(r.id, set);
    if (r.status === 'active') {
      activeCount++;
      for (const u of set) df.set(u, (df.get(u) || 0) + 1);
    }
  }
  const idx = { byId, df, activeCount };
  if (LEX_CACHE.size >= 4) LEX_CACHE.clear();
  LEX_CACHE.set(key, idx);
  return idx;
}

function lexQueryInfo(idx, query) {
  const qUnits = [];
  const N = idx.activeCount;
  if (N > 0) {
    const seen = new Set();
    const maxDf = Math.max(2, N * LEX_MAX_DF_FRAC);
    for (const u of lexUnits(query)) {
      if (seen.has(u)) continue;
      const d = idx.df.get(u) || 0;
      if (d < 1 || d > maxDf) continue;
      seen.add(u);
      qUnits.push({ u, idf: Math.log(1 + (N - d + 0.5) / (d + 0.5)) });
    }
  }
  return { qUnits, totalIdf: qUnits.reduce((a, x) => a + x.idf, 0) };
}

export function searchMemories(query, opts = {}, dbFile = DEFAULT_DB) {
  const sel = requestScope(opts);
  const now = Date.now();
  const allRows = loadMemories(dbFile);
  const rawQ = String(query || '').toLowerCase().trim();
  const terms = rawQ.split(/[\s,，。;；:：、!?！？()（）"'“”]+/).filter(Boolean);
  if (!terms.length) return attachSuppressed([], { expired: 0, superseded: 0, refuted: 0 });
  const qLower = rawQ.replace(/\s+/g, ' ');
  const wantLevels = opts.level ? String(opts.level).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const wantProjects = opts.project ? String(opts.project).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const minCreated = opts.days ? Date.now() - Number(opts.days) * 86400000 : 0;
  const idx = lexIndexFor(dbFile, allRows);
  const { qUnits, totalIdf } = lexQueryInfo(idx, query);
  // 现行/过期/反证分层（2026-12-17 P0 ③）：默认只评现行行；status:'all'（或显式 archived/stale/
  // includeNotCurrent）才带 non-current，且 current 组永远排在 non-current 组之前。
  const scopedAll = allRows.filter((r) => passesScopeFilters(r, opts, wantLevels, wantProjects, minCreated));
  const suppressed = computeSuppressed(scopedAll, sel, now);
  const scopeRows = scopedAll.filter((r) => sel.allowAll || sel.statusList.includes(r.status));
  const candidates = sel.includeNotCurrent ? scopeRows : scopeRows.filter((r) => isCurrentRow(r, now));
  const entries = [];
  let maxOld = 0;
  for (const r of candidates) {
    const hay = (r.content + ' ' + (r.title || '') + ' ' + (r.keywords || []).join(' ')).toLowerCase();
    let oldScore = 0;
    let termHits = 0;
    let kwHits = 0;
    let maxKwLen = 0;
    for (const t of terms) {
      if (hay.includes(t)) { oldScore += 1 + Math.min(5, hay.split(t).length - 1) * 0.3; termHits++; }
    }
    for (const kw of (r.keywords || [])) {
      const k = String(kw).toLowerCase().trim();
      if (k.length >= 2 && qLower.includes(k)) {
        oldScore += 1.5 + Math.min(1, k.length / 30);
        kwHits++;
        const cl = [...k].length;
        if (cl > maxKwLen) maxKwLen = cl;
      }
    }
    let matched = 0;
    let w = 0;
    if (totalIdf > 0) {
      const set = idx.byId.get(r.id);
      if (set) for (const x of qUnits) if (set.has(x.u)) { matched++; w += x.idf; }
    }
    const cov = totalIdf > 0 ? w / totalIdf : 0;
    const lexOK = matched >= LEX_MIN_UNITS && cov >= LEX_MIN_COVERAGE;
    // 原精确规则只保留强证据：命中整词/正文短语，或 ≥2 个关键词，或单个 ≥4 字关键词。
    const oldStrong = termHits >= 1 || kwHits >= 2 || (kwHits >= 1 && maxKwLen >= 4);
    if (!lexOK && !oldStrong) continue;
    if (oldScore > maxOld) maxOld = oldScore;
    entries.push({ r, cov, lexOK, oldStrong, oldScore });
  }
  const scored = entries.map((e) => ({
    r: e.r,
    score: (e.lexOK ? e.cov : 0) + LEX_EXACT_BONUS * (e.oldStrong ? e.oldScore / (maxOld || 1) : 0),
  }));
  // P1 使用反馈：相关性分 × 有界乘子（1 + 0.10 × usageScore ∈ [0.9, 1.1]）；usage=0 时完全等于原分。
  const usageMap = opts._noUsage ? new Map() : usageScoresFor(dbFile, scored.map((x) => x.r.id), now);
  for (const s of scored) {
    const u = usageMap.get(s.r.id) || { score: 0, multiplier: 1 };
    s.usageScore = u.score;
    s.eff = s.score * u.multiplier;
  }
  const byScore = (a, b) => b.eff - a.eff || (b.r.updated_at || 0) - (a.r.updated_at || 0) || b.score - a.score;
  let ordered;
  if (sel.includeNotCurrent) {
    const cur = [], non = [];
    for (const s of scored) (isCurrentRow(s.r, now) ? cur : non).push(s);
    cur.sort(byScore); non.sort(byScore);
    ordered = [...cur, ...non];
  } else {
    ordered = scored.sort(byScore);
  }
  const picked = ordered.slice(0, Number(opts.k || 10));
  const decorated = annotateSearchRows(dbFile, picked.map((x) => x.r), now);
  const finalRows = decorated.map((row, i) => {
    const x = picked[i];
    if (!x || !x.usageScore) return row;
    return { ...row, usageScore: Math.round(x.usageScore * 10000) / 10000, usageAdjustedScore: Math.round(x.eff * 10000) / 10000 };
  });
  return attachSuppressed(finalRows, suppressed);
}

export function rememberMemory({
  level, project, content, keywords = [], importance = 1, subcategory = null, goal = null, title = null,
  corrected = false, replaces = null, refutes = null, conflicts_with = null, evidence = [], provenance = undefined,
  scope = null, valid_until = null, review_by = null, sourceSession = null, reason = null, dbFile = DEFAULT_DB,
}) {
  if (!LEVELS.includes(level)) throw new Error('bad level: ' + level);
  if (!String(content || '').trim()) throw new Error('content 不能为空');
  const kw = Array.isArray(keywords) ? keywords : String(keywords || '').split(',').map((s) => s.trim()).filter(Boolean);
  const proj = project || '全局';
  const prov = normalizeProvenance(provenance);
  const scopeN = normalizeScope(scope);
  const validUntilN = normalizeMs(valid_until, 'valid_until');
  const reviewByN = normalizeMs(review_by, 'review_by');
  const replacesL = relationList(replaces);
  const refutesL = relationList(refutes);
  const conflictsL = relationList(conflicts_with);
  const reasonN = reason == null ? null : String(reason).slice(0, 500);
  const db = open(dbFile);
  try {
    // 2026-12-17 P0 ④：插入/合并/证据/关系/事件都在同一事务；任何校验失败整体回滚，不静默忽略。
    return inTransaction(db, () => {
      const now = Date.now();
      // 2026-12-16 写入查重合并（保守版）：同 level、同 project 的 active 条目里，内容「归一后完全相同」
      // 就直接复用那一条；现在会把合并前的 keywords/importance 写进事件 payload.before，并在返回 merged。
      const normContent = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
      const target = normContent(content);
      let dup = null;
      for (const r of db.prepare("SELECT * FROM memories WHERE status='active' AND level=? AND project=?").all(level, proj)) {
        if (normContent(r.content) === target) { dup = r; break; }
      }
      const id = dup ? dup.id : 'own-' + crypto.randomUUID().replace(/-/g, '').slice(0, 20);

      // 关系目标校验：不存在 / 自己 / 非 active（仅 refutes/conflicts_with 要求 active；replaces 允许被取代的旧条已经归档/过期，
      // 保留 2026-12-15 起的旧语义，不因旧条先被 archive 就拒收整条写入）/ 已被取代或反驳 / 同一条目同时出现在互斥关系里 → 抛错回滚。
      const validateTargets = (list, name) => {
        for (const oldId of list) {
          if (oldId === id) throw new Error(name + ' 不能指向自己');
          const oldRow = db.prepare('SELECT id,status,replaced_by,refuted_by FROM memories WHERE id=?').get(oldId);
          if (!oldRow) throw new Error(name + ' target not found: ' + oldId);
          if (name !== 'replaces' && oldRow.status !== 'active') throw new Error(name + ' target not active: ' + oldId);
          if ((name === 'replaces' || name === 'refutes') && (hasRef(oldRow.replaced_by) || hasRef(oldRow.refuted_by))) {
            throw new Error(name + ' target already superseded/refuted: ' + oldId);
          }
        }
      };
      validateTargets(replacesL, 'replaces');
      validateTargets(refutesL, 'refutes');
      validateTargets(conflictsL, 'conflicts_with');
      const relSeen = new Map();
      for (const [name, list] of [['replaces', replacesL], ['refutes', refutesL], ['conflicts_with', conflictsL]]) {
        for (const tgt of list) {
          if (relSeen.has(tgt) && relSeen.get(tgt) !== name) throw new Error('relation target conflict: ' + tgt + ' in ' + relSeen.get(tgt) + ' and ' + name);
          relSeen.set(tgt, name);
        }
      }

      const evItems = normalizeEvidenceItems(id, evidence, now, sourceSession);
      validateProvenanceEvidence(prov, evItems);

      const result = { id, archived: [], provenance: prov, evidenceAdded: 0 };
      if (dup) {
        const oldKw = safeJson(dup.keywords, []);
        const mergedKw = [...new Set([...oldKw, ...kw])];
        const mergedImp = Math.max(Number(dup.importance || 1), Number(importance || 1));
        const oldProv = dup.provenance || 'unknown';
        const newProv = oldProv === 'unknown' && prov !== 'unknown' ? prov : oldProv;
        const provToStore = newProv === 'unknown' ? dup.provenance : newProv;
        db.prepare('UPDATE memories SET keywords=?, importance=?, provenance=?, updated_at=? WHERE id=?')
          .run(JSON.stringify(mergedKw), mergedImp, provToStore, now, id);
        const addedKeywords = kw.filter((k) => !oldKw.includes(k));
        event(db, 'update', id, {
          from: 'remember-dedupe', addedKeywords, mergedKeywords: mergedKw, importance: mergedImp,
          before: { keywords: oldKw, importance: Number(dup.importance || 1), provenance: dup.provenance, updated_at: dup.updated_at },
          after: { keywords: mergedKw, importance: mergedImp, provenance: newProv, updated_at: now },
        });
        result.evidenceAdded = insertEvidence(db, evItems);
        result.deduped = true;
        result.merged = { keywordsAdded: addedKeywords, importanceBefore: Number(dup.importance || 1), importanceAfter: mergedImp };
        result.provenance = newProv;
      } else {
        db.prepare(`INSERT INTO memories (id,level,title,content,importance,keywords,status,project,subcategory,goal,source_session,corrected,created_at,updated_at,provenance,scope,valid_until,review_by)
          VALUES (?,?,?,?,?,?,'active',?,?,?,?,?,?,?,?,?,?,?)`)
          .run(id, level, title, content, importance, JSON.stringify(kw), proj, subcategory, goal, sourceSession || 'honeykeep', corrected ? 1 : 0, now, now, prov, scopeN, validUntilN, reviewByN);
        event(db, 'upsert', id, { level, from: 'remember', provenance: prov, evidenceCount: evItems.length });
        result.evidenceAdded = insertEvidence(db, evItems);
      }

      for (const old of replacesL) {
        const oldRow = db.prepare('SELECT status, replaced_by, updated_at FROM memories WHERE id=?').get(old);
        db.prepare("UPDATE memories SET status='archived', replaced_by=?, updated_at=? WHERE id=?").run(id, now, old);
        insertRelation(db, id, old, 'replaces', reasonN, now);
        event(db, 'archive', old, {
          from: 'remember-replaces', new_id: id, reason: reasonN,
          before: { status: oldRow.status, replaced_by: oldRow.replaced_by, updated_at: oldRow.updated_at },
          after: { status: 'archived', replaced_by: id, updated_at: now },
        });
        recordUsageOn(db, { memoryId: old, signal: 'replaced', source: 'remember-replaces', taskId: id, sourceSession, meta: { replaced_by: id } }, now);
        result.archived.push(old);
      }
      for (const old of refutesL) {
        const oldRow = db.prepare('SELECT refuted_by, updated_at FROM memories WHERE id=?').get(old);
        db.prepare('UPDATE memories SET refuted_by=?, updated_at=? WHERE id=?').run(id, now, old);
        insertRelation(db, id, old, 'refutes', reasonN, now);
        event(db, 'update', old, {
          from: 'remember-refutes', new_id: id, reason: reasonN,
          before: { refuted_by: oldRow.refuted_by, updated_at: oldRow.updated_at },
          after: { refuted_by: id, updated_at: now },
        });
        recordUsageOn(db, { memoryId: old, signal: 'refuted', source: 'remember-refutes', taskId: id, sourceSession, meta: { refuted_by: id } }, now);
      }
      for (const tgt of conflictsL) insertRelation(db, id, tgt, 'conflicts_with', reasonN, now);
      return result;
    });
  } finally {
    db.close();
  }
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
  const now = Date.now();
  const mine = rows.filter((r) => isCurrentRow(r, now) && String(r.project || '').split(',').map((s) => s.trim()).includes(want));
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
    provenance: r.provenance || 'unknown', scope: r.scope || null, valid_until: r.valid_until ?? null, review_by: r.review_by ?? null,
  }));
  const lines = [`【项目全景 · ${want}】（active ${mine.length} 条，取前 ${items.length}）`];
  for (const it of items) lines.push(`- [${it.level}${it.subcategory ? '·' + it.subcategory : ''}·${it.id}] ${it.title ? it.title + '：' : ''}${it.snippet}`);
  const bySub = {};
  for (const r of mine) if (r.level === 'project') bySub[r.subcategory || '未分类'] = (bySub[r.subcategory || '未分类'] || 0) + 1;
  return { project: want, total: mine.length, bySub, items, text: lines.join('\n') };
}

export function updateMemory(id, patch = {}, dbFile = DEFAULT_DB) {
  const db = open(dbFile);
  try {
    const cur = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    if (!cur) return { ok: false, reason: 'not found' };
    if (patch.expected_updated_at !== undefined) {
      const exp = normalizeMs(patch.expected_updated_at, 'expected_updated_at');
      if (exp !== null && Number(cur.updated_at) !== exp) return { ok: false, reason: 'stale_write', current_updated_at: cur.updated_at };
    }
    let kw = cur.keywords;
    if (patch.keywords !== undefined) kw = JSON.stringify(Array.isArray(patch.keywords) ? patch.keywords : String(patch.keywords || '').split(',').map((s) => s.trim()).filter(Boolean));
    const provenance = patch.provenance !== undefined ? normalizeProvenance(patch.provenance) : cur.provenance;
    const scope = patch.scope !== undefined ? normalizeScope(patch.scope) : cur.scope;
    const validUntil = patch.valid_until !== undefined ? normalizeMs(patch.valid_until, 'valid_until') : cur.valid_until;
    const reviewBy = patch.review_by !== undefined ? normalizeMs(patch.review_by, 'review_by') : cur.review_by;
    const lastVerifiedAt = patch.last_verified_at !== undefined ? normalizeMs(patch.last_verified_at, 'last_verified_at') : cur.last_verified_at;
    const validateRel = (v, field) => {
      if (!hasRef(v)) return;
      if (String(v) === id) throw new Error(field + ' 不能指向自己');
      if (!db.prepare('SELECT 1 FROM memories WHERE id=?').get(String(v))) throw new Error(field + ' target not found: ' + v);
    };
    validateRel(patch.replaced_by, 'replaced_by');
    validateRel(patch.refuted_by, 'refuted_by');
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
      last_verified_at: lastVerifiedAt,
      provenance,
      scope,
      valid_until: validUntil,
      review_by: reviewBy,
    };
    if (!String(fields.content || '').trim()) throw new Error('content 不能为空');
    const before = {};
    const after = {};
    for (const k of ['title', 'content', 'importance', 'keywords', 'status', 'project', 'subcategory', 'goal', 'corrected', 'replaced_by', 'refuted_by', 'last_verified_at', 'provenance', 'scope', 'valid_until', 'review_by']) {
      const oldVal = k === 'keywords' ? safeJson(cur.keywords, []) : cur[k];
      const newVal = k === 'keywords' ? safeJson(fields.keywords, []) : fields[k];
      if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) { before[k] = oldVal; after[k] = newVal; }
    }
    const now = Date.now();
    return inTransaction(db, () => {
      db.prepare('UPDATE memories SET title=?, content=?, importance=?, keywords=?, status=?, project=?, subcategory=?, goal=?, corrected=?, replaced_by=?, refuted_by=?, last_verified_at=?, provenance=?, scope=?, valid_until=?, review_by=?, updated_at=? WHERE id=?')
        .run(fields.title, fields.content, fields.importance, fields.keywords, fields.status, fields.project, fields.subcategory, fields.goal, fields.corrected, fields.replaced_by, fields.refuted_by, fields.last_verified_at, fields.provenance, fields.scope, fields.valid_until, fields.review_by, now, id);
      const op = fields.status === 'archived' && cur.status !== 'archived' ? 'archive' : 'update';
      // before 快照进 append-only memory_events，旧内容/旧关系可从事件恢复（不再只留 patch）。
      event(db, op, id, { ...patch, from: patch.from || 'update', before, after });
      if (hasRef(fields.replaced_by) && String(fields.replaced_by) !== String(cur.replaced_by)) insertRelation(db, String(fields.replaced_by), id, 'replaces', patch.reason ?? null, now);
      if (hasRef(fields.refuted_by) && String(fields.refuted_by) !== String(cur.refuted_by)) insertRelation(db, String(fields.refuted_by), id, 'refutes', patch.reason ?? null, now);
      if (hasRef(fields.replaced_by) && String(fields.replaced_by) !== String(cur.replaced_by)) recordUsageOn(db, { memoryId: id, signal: 'replaced', source: 'update-memory', taskId: String(fields.replaced_by) }, now);
      if (hasRef(fields.refuted_by) && String(fields.refuted_by) !== String(cur.refuted_by)) recordUsageOn(db, { memoryId: id, signal: 'refuted', source: 'update-memory', taskId: String(fields.refuted_by) }, now);
      return { ok: true, id, status: fields.status, updated_at: now, changed: Object.keys(before) };
    });
  } finally {
    db.close();
  }
}

export function stats(dbFile = DEFAULT_DB) {
  const db = open(dbFile);
  try {
    const byLevel = db.prepare('SELECT level, COUNT(*) c FROM memories GROUP BY level').all();
    const byStatus = db.prepare('SELECT status, COUNT(*) c FROM memories GROUP BY status').all();
    const total = db.prepare('SELECT COUNT(*) c FROM memories').get().c;
    const ev = db.prepare('SELECT COUNT(*) c FROM memory_events').get().c;
    const now = Date.now();
    const rows = db.prepare('SELECT status, replaced_by, refuted_by, valid_until, review_by, provenance FROM memories').all();
    const expired = rows.filter((r) => r.status === 'active' && isCurrentOrExpired(r) && r.valid_until !== null && r.valid_until !== undefined && Number(r.valid_until) < now).length;
    const reviewDue = rows.filter((r) => r.status === 'active' && r.review_by !== null && r.review_by !== undefined && Number(r.review_by) < now).length;
    const unknownProvenance = rows.filter((r) => !r.provenance || r.provenance === 'unknown').length;
    const evidence = db.prepare('SELECT COUNT(*) c FROM memory_evidence').get().c;
    const relations = db.prepare('SELECT COUNT(*) c FROM memory_relations').get().c;
    const usage = db.prepare('SELECT COUNT(*) c FROM memory_usage').get().c;
    return { total, events: ev, byLevel, byStatus, expired, reviewDue, unknownProvenance, evidence, relations, usage };
  } finally {
    db.close();
  }
}

function isCurrentOrExpired(r) {
  return r.status === 'active' && !hasRef(r.replaced_by) && !hasRef(r.refuted_by);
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

/** 语义召回（bge-small-zh 余弦 top-K，默认有一条最低分门槛）；运行时/模型缺失或查询为空 ⇒ []（失败即无害）。 */
export async function searchMemoriesSemantic(query, opts = {}, dbFile = DEFAULT_DB) {
  const mod = await loadEmbedModule();
  if (!mod) return [];
  const qv = await mod.getQueryVector(String(query || ''));
  if (!qv) return [];
  const now = Date.now();
  const sel = requestScope(opts);
  const allRows = loadMemories(dbFile);
  const activeRows = allRows.filter((r) => r.status === 'active');
  // 向量缓存只维护 active 行（归档条不进索引，也就不会被语义召回）
  const index = await mod.prepareVectorIndex(activeRows, VEC_DIR);
  if (!index) return [];
  const wantLevels = opts.level ? String(opts.level).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const wantProjects = opts.project ? String(opts.project).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const minTs = opts.days ? Date.now() - Number(opts.days) * 86400000 : null;
  const scopedAll = allRows.filter((r) => passesScopeFilters(r, opts, wantLevels, wantProjects, minTs || 0));
  const suppressed = computeSuppressed(scopedAll, sel, now);
  const scopeRows = scopedAll.filter((r) => sel.allowAll || sel.statusList.includes(r.status));
  // 默认只让现行行进入语义召回；status:'all' 时非现行 active 行也进候选（向量只覆盖 active）。
  const allowed = scopeRows.filter((r) => r.status === 'active' && (sel.includeNotCurrent || isCurrentRow(r, now)));
  const k = Math.max(Number(opts.k || 10), 1);
  // 先取较宽的余弦候选池，再按「余弦分 + 0.10 × 词面覆盖率」小幅重排后取 top-k；
  // 避免仅 top-k 内重排漏掉词面一致但余弦略低的候选。余弦本身仍是核心信号。
  const poolSize = Math.min(allowed.length, Math.max(k * 20, 200));
  const top = mod.cosineTopK(qv, index, allowed, poolSize);
  const byId = new Map(allRows.map((r) => [r.id, r]));
  const lex = lexIndexFor(dbFile, allRows);
  const { qUnits, totalIdf } = lexQueryInfo(lex, query);
  const scored = top.map((x) => {
    const row = byId.get(x.id);
    const semanticScore = Math.round(x.score * 1000) / 1000;
    let cov = 0;
    if (totalIdf > 0) {
      const set = lex.byId.get(x.id);
      if (set) { let w = 0; for (const q of qUnits) if (set.has(q.u)) w += q.idf; cov = w / totalIdf; }
    }
    return { row, semanticScore, rankScore: semanticScore + SEMANTIC_LEX_RERANK_WEIGHT * cov };
  });
  const usageMap = opts._noUsage ? new Map() : usageScoresFor(dbFile, scored.map((x) => x.row.id), now);
  for (const x of scored) {
    const u = usageMap.get(x.row.id) || { score: 0, multiplier: 1 };
    x.usageScore = u.score;
    x.eff = x.rankScore * u.multiplier;
  }
  // 2026-12-17 P0 ①：BGE 中文无关短句的余弦也能到 0.48–0.55、跨项目近域查询到 0.64+；
  // 无门槛会 6/6 无答案硬凑。非 scoped 默认 0.55（保住 0.556 的旧判据查询），
  // 带 project 过滤时语料池更小、余弦偏高，默认 0.66 挡掉 0.644 的跨项目无答案；opts.minScore 可覆盖（0=不设门槛）。
  const defaultMin = wantProjects ? DEFAULT_SCOPED_MIN_SEMANTIC_SCORE : DEFAULT_MIN_SEMANTIC_SCORE;
  const minRaw = opts.minScore === undefined || opts.minScore === null ? defaultMin : Number(opts.minScore);
  const minScore = Number.isFinite(minRaw) ? minRaw : defaultMin;
  const selected = scored
    .filter((x) => x.semanticScore >= minScore)
    .sort((a, b) => (isCurrentRow(a.row, now) ? 0 : 1) - (isCurrentRow(b.row, now) ? 0 : 1)
      || b.eff - a.eff || b.rankScore - a.rankScore || b.semanticScore - a.semanticScore || (Number(b.row.updated_at || 0) - Number(a.row.updated_at || 0)))
    .slice(0, k)
    .map((x) => ({
      ...x.row, semanticScore: x.semanticScore,
      ...(x.usageScore ? { usageScore: Math.round(x.usageScore * 10000) / 10000, usageAdjustedScore: Math.round(x.eff * 10000) / 10000 } : {}),
    }));
  return attachSuppressed(annotateSearchRows(dbFile, selected, now), suppressed);
}

/** 词面 + 语义 RRF 融合（k=60，融合分词面权重 1.0 / 语义权重 1.2）。sem 通道默认最低分 0.66（opts.minSemantic 可覆盖）；语义不可用时自然退化成新词面结果。 */
export async function searchMemoriesHybrid(query, opts = {}, dbFile = DEFAULT_DB) {
  const k = Math.max(1, Number(opts.k || 10));
  const now = Date.now();
  // 子通道用纯相关性（_noUsage）排名；usage 只在最终 RRF 分上乘一次，避免同一条反馈被算两遍。
  const kw = searchMemories(query, { ...opts, k: Math.max(k, 30), _noUsage: true }, dbFile);
  const minSemRaw = opts.minSemantic ?? opts.minScore ?? DEFAULT_HYBRID_MIN_SEMANTIC_SCORE;
  const minSem = Number.isFinite(Number(minSemRaw)) ? Number(minSemRaw) : DEFAULT_HYBRID_MIN_SEMANTIC_SCORE;
  // 传 minScore:0 让语义函数先返回原始 top30，再统一按 hybrid 的 minSemantic 过滤（保留调用方覆盖）。
  const sem = (await searchMemoriesSemantic(query, { ...opts, k: Math.max(k, 30), minScore: 0, _noUsage: true }, dbFile))
    .filter((r) => (r.semanticScore ?? 0) >= minSem);
  const scored = new Map();
  const add = (r, kind, rank, weight) => {
    const e = scored.get(r.id) || { r, score: 0, keywordRank: null, semanticRank: null };
    e.score += weight / (60 + rank);
    if (kind === 'kw') e.keywordRank = rank + 1; else e.semanticRank = rank + 1;
    if (kind === 'sem') e.semanticScore = r.semanticScore;
    scored.set(r.id, e);
  };
  kw.forEach((r, idx) => add(r, 'kw', idx, HYBRID_KW_WEIGHT));
  sem.forEach((r, idx) => add(r, 'sem', idx, HYBRID_SEM_WEIGHT));
  const entries = [...scored.values()];
  const usageMap = usageScoresFor(dbFile, entries.map((e) => e.r.id), now);
  for (const e of entries) {
    const u = usageMap.get(e.r.id) || { score: 0, multiplier: 1 };
    e.usageScore = u.score;
    e.eff = e.score * u.multiplier;
  }
  const selected = [...scored.values()]
    .sort((a, b) => (isCurrentRow(a.r, now) ? 0 : 1) - (isCurrentRow(b.r, now) ? 0 : 1) || b.eff - a.eff || b.score - a.score)
    .slice(0, k)
    .map((e) => ({
      ...e.r, score: Math.round(e.score * 10000) / 10000, keywordRank: e.keywordRank, semanticRank: e.semanticRank, semanticScore: e.semanticScore ?? null,
      ...(e.usageScore ? { usageScore: Math.round(e.usageScore * 10000) / 10000, usageAdjustedScore: Math.round(e.eff * 10000) / 10000 } : {}),
    }));
  return attachSuppressed(annotateSearchRows(dbFile, selected, now), kw.suppressed || { expired: 0, superseded: 0, refuted: 0 });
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
