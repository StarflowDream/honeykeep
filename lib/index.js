// dsh-memory-own — 自己长期记忆的 DSH 工具层（2026-12-15 记忆库迁移第 3 步）。
// 直接调 self/memory.mjs（self/memory.db）。工具名优先用规范名 memory_*；
// 若 meow-memory 还占着这些名字，就自动降级注册成 ownmem_*，等 meow 停用后重启即恢复规范名。
// 任何注册失败只写日志、不弄坏主循环。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { searchMemories, searchMemoriesSemantic, searchMemoriesHybrid, loadMemories, rememberMemory, updateMemory, memoryProject } from './memory.mjs'

export const name = 'dsh-honeykeep'
export const inject = ['tools']

const LEVELS = ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rules']
const LOG = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'state', 'honeykeep', 'register.log')
function log(line) { try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${line}\n`) } catch { } }
const textBlock = (text) => [{ type: 'text', text }]

const searchTool = {
  description: '在你自己（self/memory.db）的长期记忆里检索。默认只搜 active。query 必填；可用 level（soul,user,project,fact,lesson,topic,rules 逗号分隔）、project、status（active/archived/stale/all）、days、k、content_max 过滤。结果按相关度取 top-k 后按时间排。',
  parameters: {
    type: 'object', additionalProperties: false, required: ['query'],
    properties: {
      query: { type: 'string', description: '检索词或问题（必填）' },
      level: { type: 'string', description: '限定层级，逗号分隔' },
      project: { type: 'string', description: '限定项目（逗号分隔，OR）' },
      status: { type: 'string', description: 'active（默认）/ archived / stale / all' },
      days: { type: 'integer', description: '只看最近 N 天创建的' },
      k: { type: 'integer', description: '返回条数 1–50，默认 10' },
      content_max: { type: 'integer', description: '每条 content 截断字符数，默认 300；0=全文' },
      mode: { type: 'string', enum: ['keyword', 'semantic', 'hybrid'], description: '检索模式：keyword 默认词面；semantic 语义向量 top-K（仅 active 有向量）；hybrid 词面+语义融合' },
    },
  },
  output: {
    schema: {
      type: 'object', additionalProperties: false, required: ['query', 'count', 'results'],
      properties: {
        query: { type: 'string' }, count: { type: 'integer' },
        results: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: true, required: ['id', 'level', 'content'],
            properties: {
              id: { type: 'string' }, level: { type: 'string' }, title: { type: 'string' },
              content: { type: 'string' }, keywords: { type: 'array', items: { type: 'string' } },
              importance: { type: 'integer' }, status: { type: 'string' }, project: { type: 'string' },
              updated_at: { type: 'number' }, truncated: { type: 'boolean' },
            },
          },
        },
      },
    },
    render: (_args, v) => {
      if (!v.count) return textBlock(`没有命中（query: ${v.query}）`)
      return textBlock(v.results.map((r) => `[${r.level}${r.project ? '·' + r.project : ''}] ${r.id}｜${r.content}${r.truncated ? '…（截断；看全文用 memory_read）' : ''}`).join('\n'))
    },
  },
  async execute(args) {
    const query = typeof args?.query === 'string' ? args.query.trim() : ''
    if (!query) throw new Error('memory_search: query 必填且不能为空')
    const k = Math.max(1, Math.min(50, Number.isInteger(args.k) ? args.k : 10))
    const cmRaw = Number.isInteger(args.content_max) ? args.content_max : 300
    const cm = cmRaw <= 0 ? 0 : Math.min(5000, cmRaw)
    const qopts = { level: args.level, project: args.project, status: args.status || 'active', days: args.days, k }
    const mode = args.mode === 'semantic' || args.mode === 'hybrid' ? args.mode : 'keyword'
    const rows = mode === 'semantic' ? await searchMemoriesSemantic(query, qopts)
      : mode === 'hybrid' ? await searchMemoriesHybrid(query, qopts)
      : searchMemories(query, qopts)
    const results = rows.map((r) => {
      const full = String(r.content ?? '')
      const truncated = cm > 0 && full.length > cm
      const o = { id: r.id, level: r.level, content: truncated ? full.slice(0, cm) : full, keywords: r.keywords || [], importance: r.importance || 1, status: r.status || 'active' }
      if (r.title) o.title = r.title
      if (r.project) o.project = r.project
      if (typeof r.updated_at === 'number') o.updated_at = r.updated_at
      if (truncated) o.truncated = true
      return o
    })
    return { query, count: results.length, results }
  },
}

const readTool = {
  description: '按 id（或唯一前缀）读一条自己的长期记忆全文。id 必填。找不到返回 found:false；前缀命中多条返回 ambiguous:true 和候选。',
  parameters: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', description: '记忆 id（完整或唯一前缀）' } } },
  output: {
    schema: {
      type: 'object', additionalProperties: true, required: ['found'],
      properties: {
        found: { type: 'boolean' }, ambiguous: { type: 'boolean' },
        candidates: { type: 'array', items: { type: 'object', additionalProperties: true } },
        id: { type: 'string' }, level: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' },
        importance: { type: 'integer' }, status: { type: 'string' }, keywords: { type: 'array', items: { type: 'string' } },
        project: { type: 'string' }, subcategory: { type: 'string' }, goal: { type: 'string' },
        corrected: { type: 'boolean' }, created_at: { type: 'number' }, updated_at: { type: 'number' },
        last_verified_at: { type: 'number' }, replaced_by: { type: 'string' }, refuted_by: { type: 'string' },
      },
    },
    render: (_args, v) => {
      if (!v.found) return textBlock('未找到该记忆。')
      if (v.ambiguous) return textBlock('前缀命中多条，请用完整 id：\n' + v.candidates.map((c) => `- ${c.id} [${c.level}] ${c.title || ''}`).join('\n'))
      return textBlock(`[${v.level}] ${v.title || ''}（${v.status}）\n项目：${v.project || ''}${v.goal ? '\n目标：' + v.goal : ''}${v.refuted_by ? '\n已被取代：' + v.refuted_by : ''}\n${v.content}`)
    },
  },
  async execute(args) {
    const id = typeof args?.id === 'string' ? args.id.trim() : ''
    if (!id) throw new Error('memory_read: id 不能为空')
    const all = loadMemories()
    let matches = all.filter((r) => r.id === id)
    if (!matches.length) matches = all.filter((r) => r.id.startsWith(id))
    if (!matches.length) return { found: false }
    if (matches.length > 1) return { found: true, ambiguous: true, candidates: matches.map((m) => ({ id: m.id, level: m.level, title: m.title || '', status: m.status })) }
    const r = matches[0]
    const o = { found: true, id: r.id, level: r.level, title: r.title || '', content: r.content, importance: r.importance, status: r.status, keywords: r.keywords || [], project: r.project || '', corrected: r.corrected === 1 }
    if (r.subcategory) o.subcategory = r.subcategory
    if (r.goal) o.goal = r.goal
    if (typeof r.created_at === 'number') o.created_at = r.created_at
    if (typeof r.updated_at === 'number') o.updated_at = r.updated_at
    if (typeof r.last_verified_at === 'number') o.last_verified_at = r.last_verified_at
    if (r.replaced_by) o.replaced_by = r.replaced_by
    if (r.refuted_by) o.refuted_by = r.refuted_by
    return o
  },
}

const rememberTool = {
  description: '写一条新的自己的长期记忆到 self/memory.db（active）。level 必填（soul,user,project,fact,lesson,topic,rules 之一），content 必填。keywords 是字符串数组（建议 8–13 个）。replaces 传被它推翻/取代的旧 id 会顺手把旧条归档。',
  parameters: {
    type: 'object', additionalProperties: false, required: ['level', 'content'],
    properties: {
      level: { type: 'string', enum: LEVELS, description: '记忆层级' },
      content: { type: 'string', description: '记忆内容' },
      project: { type: 'string', description: '项目名，默认 全局' },
      importance: { type: 'integer', description: '重要性 1–4，默认 1（一般避免 3+）' },
      keywords: { type: 'array', items: { type: 'string' }, description: '检索关键词（8–13 个）' },
      subcategory: { type: 'string', description: 'project 子类：overview/structure/decisions/quotes/ops/todo' },
      goal: { type: 'string', description: 'topic 的目标句' },
      title: { type: 'string', description: '标题（短）' },
      corrected: { type: 'boolean', description: '是不是被用户纠正的内容' },
      replaces: { type: 'array', items: { type: 'string' }, description: '被这条取代的旧 id 列表' },
    },
  },
  output: {
    schema: { type: 'object', additionalProperties: true, required: ['ok', 'id'], properties: { ok: { type: 'boolean' }, id: { type: 'string' }, archived: { type: 'array', items: { type: 'string' } } } },
    render: (_a, v) => textBlock(`已写入 ${v.id}${v.archived && v.archived.length ? '；已归档旧条：' + v.archived.join(', ') : ''}`),
  },
  async execute(args) {
    const level = args?.level || 'fact'
    if (!LEVELS.includes(level)) throw new Error('memory_remember: level 必须是 ' + LEVELS.join('/'))
    if (typeof args?.content !== 'string' || !args.content.trim()) throw new Error('memory_remember: content 不能为空')
    const r = rememberMemory({
      level, project: args.project || '全局', content: args.content, keywords: args.keywords || [],
      importance: Number.isInteger(args.importance) ? args.importance : 1, subcategory: args.subcategory ?? null,
      goal: args.goal ?? null, title: args.title ?? null, corrected: args.corrected === true, replaces: args.replaces || null,
      sourceSession: 'dsh-memory-own',
    })
    return { ok: true, id: r.id, archived: r.archived }
  },
}

const updateTool = {
  description: '更新一条自己的长期记忆（self/memory.db 按 id）。可改 content/title/importance/keywords/status/project/subcategory/goal/corrected/replaced_by/refuted_by。status=archived 即归档。至少给一个修改字段。',
  parameters: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: {
      id: { type: 'string', description: '记忆 id' },
      content: { type: 'string' }, title: { type: 'string' }, importance: { type: 'integer' },
      keywords: { type: 'array', items: { type: 'string' } },
      status: { type: 'string', enum: ['active', 'archived', 'stale'] },
      project: { type: 'string' }, subcategory: { type: 'string' }, goal: { type: 'string' },
      corrected: { type: 'boolean' }, replaced_by: { type: 'string' }, refuted_by: { type: 'string' },
    },
  },
  output: {
    schema: { type: 'object', additionalProperties: true, required: ['ok'], properties: { ok: { type: 'boolean' }, id: { type: 'string' }, status: { type: 'string' }, reason: { type: 'string' } } },
    render: (_a, v) => textBlock(v.ok ? `已更新 ${v.id}（status=${v.status}）` : `未更新：${v.reason || 'not found'}`),
  },
  async execute(args) {
    const id = typeof args?.id === 'string' ? args.id.trim() : ''
    if (!id) throw new Error('memory_update: id 不能为空')
    const patch = {}
    for (const k of ['content', 'title', 'importance', 'keywords', 'status', 'project', 'subcategory', 'goal', 'corrected', 'replaced_by', 'refuted_by']) {
      if (args[k] !== undefined) patch[k] = args[k]
    }
    if (!Object.keys(patch).length) throw new Error('memory_update: 至少给一个要改的字段')
    return updateMemory(id, patch)
  },
}

const archiveTool = {
  description: '归档一条自己的长期记忆（等价于 memory_update 把 status 设为 archived）；内容保留、可恢复。id 必填。',
  parameters: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', description: '记忆 id' }, reason: { type: 'string', description: '为什么归档（可选，仅返回）' } } },
  output: {
    schema: { type: 'object', additionalProperties: true, required: ['ok'], properties: { ok: { type: 'boolean' }, id: { type: 'string' }, status: { type: 'string' }, reason: { type: 'string' } } },
    render: (_a, v) => textBlock(v.ok ? `已归档 ${v.id}` : `未归档：${v.reason || 'not found'}`),
  },
  async execute(args) {
    const id = typeof args?.id === 'string' ? args.id.trim() : ''
    if (!id) throw new Error('memory_archive: id 不能为空')
    return updateMemory(id, { status: 'archived' })
  },
}

const projectTool = {
  description: '取回某个项目的记忆全景（活跃条目，project 级总览优先，再按 importance/updated_at；只读）。project 必填；可给 k（1–60，默认 20）。',
  parameters: { type: 'object', additionalProperties: false, required: ['project'], properties: { project: { type: 'string', description: '项目名，如 bili-fish' }, k: { type: 'integer', description: '返回条数 1–60，默认 20' } } },
  output: { schema: { type: 'object', additionalProperties: true, required: ['ok', 'project', 'total', 'text'], properties: { ok: { type: 'boolean' }, project: { type: 'string' }, total: { type: 'integer' }, text: { type: 'string' } } }, render: (_a, v) => textBlock(v.text) },
  async execute(args) {
    const project = String(args?.project ?? '').trim()
    if (!project) throw new Error('memory_project: project 不能为空')
    const r = memoryProject(project, { k: Number(args?.k || 20) })
    return { ok: true, project: r.project, total: r.total, text: r.text }
  },
}

export function apply(ctx) {
  const defs = [['memory_search', searchTool], ['memory_read', readTool], ['memory_remember', rememberTool], ['memory_update', updateTool], ['memory_archive', archiveTool], ['memory_project', projectTool]]
  const registered = []
  try {
    for (const [base, def] of defs) {
      try {
        ctx.tools.register({ ...def, name: base })
        registered.push(base)
      } catch (e1) {
        const alt = 'ownmem_' + base.replace(/^memory_/, '')
        try {
          ctx.tools.register({ ...def, name: alt })
          registered.push(alt)
          log(`COLLISION ${base} -> ${alt} (${e1 instanceof Error ? e1.message : String(e1)})`)
        } catch (e2) {
          log(`FAIL ${base}/${alt}: ${e1 instanceof Error ? e1.message : e1} | ${e2 instanceof Error ? e2.message : e2}`)
        }
      }
    }
    log('registered: ' + registered.join(', '))
  } catch (e) {
    log('apply error: ' + (e instanceof Error ? e.stack || e.message : String(e)))
  }
}
