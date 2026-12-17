#!/usr/bin/env node
/**
 * self/memory-dream.mjs —— 记忆库「整理候选」报告（dream-lite，2026-12-15）
 *
 * meow 时代有 memory_dream（自动整理），换自己的库后没搬。先补一个最保守的地基：
 * 只读扫描，不改库、不归档、不删除；只产出「近重复」候选报告给人看，由我逐条裁决。
 *
 * 扫描三样：
 *  1. 完全相同（空白归一后内容一致）的 active 条 → 值得合并/归档其一；
 *  2. 语义近重复：同一 level 内两两算 bge 向量余弦（按 level 分桶避免全量 5909²），
 *     ≥ --min（默认 0.86）的 top 对；
 *  3. 现有标签与状态分布（数字）。
 *
 * 用法：node self/memory-dream.mjs [--min 0.86] [--top 40] [--out self/memory-dream-report.md] [--json]
 * 环境：MEMORY_DB / MEMORY_VEC_DIR 可覆盖（判据用临时库）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import { loadMemories } from './memory.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HONEYKEEP_HOME = process.env.HONEYKEEP_HOME || path.join(os.homedir(), '.dsh', 'honeykeep')
const DEF_VEC = (process.env.HONEYKEEP_VEC_DIR || process.env.MEMORY_VEC_DIR) ? path.join(process.env.HONEYKEEP_VEC_DIR || process.env.MEMORY_VEC_DIR, 'vectors.json') : path.join(HONEYKEEP_HOME, 'memory-vec', 'vectors.json')
const DEF_OUT = path.join(HONEYKEEP_HOME, 'memory-dream-report.md')

function fromBase64(s) {
  const buf = Buffer.from(s, 'base64')
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4))
}

function snippet(s, n = 70) { return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n) }

/** 只读扫描。返回 {stats, exactDup, nearDup}（nearDup 已按分数降序截 top）。 */
export function scanDream(opts = {}) {
  const min = Number(opts.min ?? 0.86)
  const top = Math.max(1, Number(opts.top ?? 40))
  const rows = loadMemories(opts.dbFile).filter((r) => r.status === 'active')
  const now = Date.now()
  const hasRef = (v) => v !== null && v !== undefined && String(v).trim() !== ''
  const expiredRows = rows.filter((r) => !hasRef(r.replaced_by) && !hasRef(r.refuted_by) && r.valid_until !== null && r.valid_until !== undefined && Number(r.valid_until) < now)
  const reviewRows = rows.filter((r) => r.review_by !== null && r.review_by !== undefined && Number(r.review_by) < now)
  const stats = { active: rows.length, levels: {}, missingVectors: 0, exactGroups: 0, nearPairs: 0, expired: expiredRows.length, reviewDue: reviewRows.length }

  // 1) 完全相同（空白归一）
  const byContent = new Map()
  for (const r of rows) {
    const k = String(r.content ?? '').replace(/\s+/g, ' ').trim()
    if (!k) continue
    if (!byContent.has(k)) byContent.set(k, [])
    byContent.get(k).push(r)
  }
  const exactDup = []
  for (const arr of byContent.values()) if (arr.length > 1) exactDup.push(arr)
  stats.exactGroups = exactDup.length

  for (const r of rows) stats.levels[r.level] = (stats.levels[r.level] || 0) + 1

  // 2) 语义近重复（按 level 分桶）
  let cache = null
  try { cache = JSON.parse(fs.readFileSync(opts.vecFile || DEF_VEC, 'utf8')) } catch { cache = null }
  const entries = (cache && cache.entries) || {}
  const buckets = new Map() // level -> [{id, r, v}]
  for (const r of rows) {
    const e = entries[r.id]
    if (!e || !e.v) { stats.missingVectors++; continue }
    if (!buckets.has(r.level)) buckets.set(r.level, [])
    buckets.get(r.level).push({ id: r.id, r, v: fromBase64(e.v) })
  }
  const pairs = []
  for (const [level, arr] of buckets) {
    for (let i = 0; i < arr.length; i++) {
      const a = arr[i].v
      for (let j = i + 1; j < arr.length; j++) {
        const b = arr[j].v
        let dot = 0
        const n = Math.min(a.length, b.length)
        for (let k = 0; k < n; k++) dot += a[k] * b[k]
        if (dot >= min) pairs.push({ sim: dot, level, a: arr[i].r, b: arr[j].r })
      }
    }
  }
  pairs.sort((x, y) => y.sim - x.sim)
  stats.nearPairs = pairs.length
  // 2026-12-17 P0 ③：只读到期/复核候选（不改状态、不删条）。
  const reviewQueue = {
    expired: expiredRows.slice(0, top).map((r) => ({ id: r.id, level: r.level, project: r.project || null, valid_until: r.valid_until })),
    reviewDue: reviewRows.slice(0, top).map((r) => ({ id: r.id, level: r.level, project: r.project || null, review_by: r.review_by })),
  }
  return { ts: new Date().toISOString(), min, stats, exactDup, nearDup: pairs.slice(0, top), reviewQueue }
}

export function renderReport(res) {
  const L = []
  L.push('# 记忆库整理候选（memory-dream-lite）')
  L.push('')
  L.push(`生成：${res.ts}｜active ${res.stats.active} 条｜缺向量 ${res.stats.missingVectors} 条｜完全相同组 ${res.stats.exactGroups}｜近重复对（余弦 ≥ ${res.min}）${res.stats.nearPairs}`)
  L.push(`只读到期/复核候选：valid_until 过期 ${res.stats.expired} 条｜review_by 到期 ${res.stats.reviewDue} 条（只提醒，不改状态）`)
  L.push('')
  L.push('> 只读扫描产出，不改库。逐条看了再决定 merge/archive；不要照着分数自动删。')
  L.push('')
  L.push('## 一、内容完全相同的组')
  if (!res.exactDup.length) L.push('（无）')
  else {
    let n = 0
    for (const g of res.exactDup.slice(0, 30)) {
      n++
      L.push(`### ${n}. ${g.length} 条 · ${g[0].level}${g[0].project ? '·' + g[0].project : ''}`)
      for (const r of g) L.push(`- ${r.id} · ${snippet(r.content, 80)}`)
    }
  }
  L.push('')
  L.push(`## 二、语义近重复（top ${res.nearDup.length}）`)
  if (!res.nearDup.length) L.push('（无）')
  for (const p of res.nearDup) {
    L.push(`- ${p.sim.toFixed(3)} · [${p.level}] ${p.a.id.slice(0, 13)} ↔ ${p.b.id.slice(0, 13)}`)
    L.push(`  - A：${snippet(p.a.content, 70)}`)
    L.push(`  - B：${snippet(p.b.content, 70)}`)
  }
  L.push('')
  return L.join('\n') + '\n'
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/memory-dream.mjs')) {
  const a = process.argv.slice(2)
  const arg = (name, def) => { const i = a.indexOf(name); return i >= 0 && a[i + 1] ? a[i + 1] : def }
  const t0 = Date.now()
  const res = scanDream({ min: arg('--min', 0.86), top: arg('--top', 40) })
  const out = arg('--out', DEF_OUT)
  if (a.includes('--json')) console.log(JSON.stringify(res, null, 1))
  else {
    fs.writeFileSync(out, renderReport(res), 'utf8')
    console.log(`dream report: ${out} | active=${res.stats.active} exactGroups=${res.stats.exactGroups} nearPairs=${res.stats.nearPairs} missingVec=${res.stats.missingVectors} | ${Date.now() - t0}ms`)
    for (const p of res.nearDup.slice(0, 5)) console.log(`  near ${p.sim.toFixed(3)} ${p.a.id.slice(0, 12)} ↔ ${p.b.id.slice(0, 12)}`)
  }
}
