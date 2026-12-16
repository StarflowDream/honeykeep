/**
 * meow-memory「语义第三通道」运行时模块（线上产物版，纯 JS，无类型标注）。
 * 与源码版 `_scratch/meow-src/src/embed.ts` 逐行同逻辑——改一处必须同步另一处。
 *
 * 由 `tools/meow/apply-3ch-dist.mjs` 拷到 <plugin>/lib/embed-3ch.mjs，
 * 由 lib/index.js 顶部那句 `import ... from "./embed-3ch.mjs"` 引用。
 *
 * 铁律：任何一步失败（目录缺失/模型加载失败/超时/缓存坏了）⇒ 返回 null，
 * 命中链路自动退回双通道，绝不让记忆注入这条热路径挂掉。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'

/** 嵌入运行时根目录（含 node_modules 与 models）；可用 MEOW_EMBED_DIR 覆盖 */
// 2026-12-16 清洁版：默认放在 HONEYKEEP_HOME/embed-runtime（可选语义通道的模型与依赖，不入库）。
const RUNTIME_DIR =
  process.env.HONEYKEEP_EMBED_DIR ?? process.env.MEOW_EMBED_DIR ?? join(os.homedir(), '.dsh', 'honeykeep', 'embed-runtime')
const MODEL_ID = 'Xenova/bge-small-zh-v1.5'
const CACHE_TAG = 'bge-small-zh-v1.5-512-v1'
const EMBED_TIMEOUT_MS = Number(process.env.MEOW_EMBED_TIMEOUT_MS ?? 8000)

let extractor = null
let loadFailed = false

function withTimeout(p, ms, fallback) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms)
    p.then((v) => { clearTimeout(timer); resolve(v) }).catch(() => { clearTimeout(timer); resolve(fallback) })
  })
}

async function getExtractor() {
  if (extractor) return extractor
  if (loadFailed) return null
  const entry = join(RUNTIME_DIR, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs')
  if (!existsSync(entry)) { loadFailed = true; return null }
  try {
    const mod = await import(pathToFileURL(entry).href)
    mod.env.cacheDir = join(RUNTIME_DIR, 'models')
    mod.env.allowLocalModels = true
    mod.env.allowRemoteModels = false
    const pipe = await mod.pipeline('feature-extraction', MODEL_ID)
    extractor = (texts, opts) => pipe(texts, opts)
    return extractor
  } catch {
    loadFailed = true
    return null
  }
}

export function embedRuntimePresent() {
  return (
    existsSync(join(RUNTIME_DIR, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs')) &&
    existsSync(join(RUNTIME_DIR, 'models', 'Xenova', 'bge-small-zh-v1.5', 'onnx', 'model.onnx'))
  )
}

export async function getQueryVector(text) {
  if (!text || text.trim().length === 0) return null
  const ext = await withTimeout(getExtractor(), EMBED_TIMEOUT_MS, null)
  if (!ext) return null
  try {
    const out = await withTimeout(ext([text.slice(0, 512)], { pooling: 'cls', normalize: true }), EMBED_TIMEOUT_MS, null)
    if (!out || !out.data) return null
    const dim = out.dims?.[1] ?? out.data.length
    return out.data.length === dim ? out.data : out.data.slice(0, dim)
  } catch {
    return null
  }
}

function textOf(row) {
  const kw = Array.isArray(row.keywords) ? row.keywords.join(' ') : String(row.keywords ?? '')
  const body = String(row.content ?? '')
  const head = String(row.title ?? '')
  return [head, kw, body].filter(Boolean).join('\n').slice(0, 1000)
}

function hashOf(text) {
  return createHash('sha1').update(text).digest('hex').slice(0, 16)
}

function toBase64(v) {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64')
}

function fromBase64(s) {
  const buf = Buffer.from(s, 'base64')
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4))
}

/** 构建/增量更新向量索引；运行时不具备条件时返回 null */
export async function prepareVectorIndex(rows, dirAbs) {
  if (!embedRuntimePresent()) return null
  if (!rows || rows.length === 0) return null

  const cachePath = join(dirAbs, 'vectors.json')
  let cache = { tag: CACHE_TAG, entries: {} }
  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8'))
      if (parsed && parsed.tag === CACHE_TAG && parsed.entries) cache = parsed
    } catch { /* 坏缓存重建 */ }
  }

  const need = []
  const index = new Map()
  for (const r of rows) {
    const text = textOf(r)
    if (!text) continue
    const h = hashOf(text)
    const hit = cache.entries[r.id]
    if (hit && hit.h === h) index.set(r.id, fromBase64(hit.v))
    else need.push({ id: r.id, h, text })
  }

  if (need.length > 0) {
    const ext = await withTimeout(getExtractor(), EMBED_TIMEOUT_MS, null)
    if (!ext) return index.size > 0 ? index : null
    const BATCH = 16
    for (let i = 0; i < need.length; i += BATCH) {
      const slice = need.slice(i, i + BATCH)
      try {
        const out = await withTimeout(ext(slice.map((s) => s.text), { pooling: 'cls', normalize: true }), EMBED_TIMEOUT_MS * 4, null)
        if (!out || !out.data) continue
        const dim = out.dims?.[1] ?? 512
        for (let j = 0; j < slice.length; j++) {
          const vec = out.data.slice(j * dim, (j + 1) * dim)
          index.set(slice[j].id, vec)
          cache.entries[slice[j].id] = { h: slice[j].h, v: toBase64(vec) }
        }
      } catch { /* 单批失败跳过，下一轮补 */ }
    }
    const live = new Set(rows.map((r) => r.id))
    for (const id of Object.keys(cache.entries)) if (!live.has(id)) delete cache.entries[id]
    try {
      mkdirSync(dirAbs, { recursive: true })
      writeFileSync(cachePath, JSON.stringify(cache))
    } catch { /* 缓存写失败不影响本轮 */ }
  }
  return index.size > 0 ? index : null
}

/** 余弦 top-K（向量已归一化 ⇒ 点积即余弦） */
export function cosineTopK(query, index, rows, k) {
  const out = []
  const n = query.length
  for (const r of rows) {
    const v = index.get(r.id)
    if (!v) continue
    const len = Math.min(n, v.length)
    let dot = 0
    for (let i = 0; i < len; i++) dot += v[i] * query[i]
    out.push({ id: r.id, score: dot })
  }
  out.sort((a, b) => b.score - a.score)
  return out.slice(0, k)
}
