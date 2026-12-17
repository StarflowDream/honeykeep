// dsh-memory-own — 自己长期记忆的 DSH 工具层（2026-12-15 记忆库迁移第 3 步）。
// 直接调 self/memory.mjs（self/memory.db）。工具名优先用规范名 memory_*；
// 若 meow-memory 还占着这些名字，就自动降级注册成 ownmem_*，等 meow 停用后重启即恢复规范名。
// 任何注册失败只写日志、不弄坏主循环。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { searchMemories, searchMemoriesSemantic, searchMemoriesHybrid, loadMemories, rememberMemory, updateMemory, memoryProject, getEvidence, getRelations, freshnessOf, recordUsage, getUsageScore } from './memory.mjs'

export const name = 'dsh-honeykeep'
export const inject = ['tools']

const LEVELS = ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rules']
const LOG = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'state', 'honeykeep', 'register.log')
function log(line) { try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${line}\n`) } catch { } }
const textBlock = (text) => [{ type: 'text', text }]

const searchTool = {
  description: '在长期记忆里检索。默认只搜现行（active 且未过期、未被取代/反驳、非 review 到期失效的仍现行）。query 必填；可用 level（soul,user,project,fact,lesson,topic,rules 逗号分隔）、project、status（active/archived/stale/all）、days、k、content_max 过滤。status=all 才包含过期/归档/stale/被取代/被反驳旧条，带 freshness/reviewDue 标签并排在现行条之后。结果标 provenance/evidenceCount/冲突标记；被压下的现行过滤计数见 suppressed（不破坏旧 results 结构）。',
  parameters: {
    type: 'object', additionalProperties: false, required: ['query'],
    properties: {
      query: { type: 'string', description: '检索词或问题（必填）' },
      level: { type: 'string', description: '限定层级，逗号分隔' },
      project: { type: 'string', description: '限定项目（逗号分隔，OR）' },
      status: { type: 'string', description: 'active（默认，只现行）/ archived / stale / all（含非现行，带 freshness/reviewDue 标签排在后面）' },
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
        suppressed: { type: 'object', additionalProperties: true },
        results: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: true, required: ['id', 'level', 'content'],
            properties: {
              id: { type: 'string' }, level: { type: 'string' }, title: { type: 'string' },
              content: { type: 'string' }, keywords: { type: 'array', items: { type: 'string' } },
              importance: { type: 'integer' }, status: { type: 'string' }, project: { type: 'string' },
              updated_at: { type: 'number' }, truncated: { type: 'boolean' },
              provenance: { type: 'string' }, scope: { type: 'string' }, freshness: { type: 'string' },
              reviewDue: { type: 'boolean' }, validUntil: { type: 'number' }, reviewBy: { type: 'number' },
              evidenceCount: { type: 'integer' }, conflictsWith: { type: 'array', items: { type: 'string' } },
              usageScore: { type: 'number' }, usageAdjustedScore: { type: 'number' },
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
      if (r.provenance) o.provenance = r.provenance
      if (r.scope) o.scope = r.scope
      if (r.freshness) o.freshness = r.freshness
      if (typeof r.reviewDue === 'boolean') o.reviewDue = r.reviewDue
      if (typeof r.valid_until === 'number') o.validUntil = r.valid_until
      if (typeof r.review_by === 'number') o.reviewBy = r.review_by
      if (typeof r.evidenceCount === 'number') o.evidenceCount = r.evidenceCount
      if (Array.isArray(r.conflictsWith) && r.conflictsWith.length) o.conflictsWith = r.conflictsWith
      if (typeof r.usageScore === 'number') o.usageScore = r.usageScore
      if (typeof r.usageAdjustedScore === 'number') o.usageAdjustedScore = r.usageAdjustedScore
      if (truncated) o.truncated = true
      return o
    })
    const out = { query, count: results.length, results }
    if (rows && rows.suppressed) out.suppressed = rows.suppressed
    return out
  },
}

const readTool = {
  description: '按 id（或唯一前缀）读一条自己的长期记忆全文及分层元数据（provenance/scope/validUntil/reviewBy/freshness/reviewDue/evidence 指针/relations/冲突标记）。id 必填。找不到返回 found:false；前缀命中多条返回 ambiguous:true 和候选。',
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
        provenance: { type: 'string' }, scope: { type: 'string' }, freshness: { type: 'string' },
        reviewDue: { type: 'boolean' }, validUntil: { type: 'number' }, reviewBy: { type: 'number' },
        evidenceCount: { type: 'integer' }, usageScore: { type: 'number' }, evidence: { type: 'array', items: { type: 'object', additionalProperties: true } },
        relations: { type: 'array', items: { type: 'object', additionalProperties: true } },
        conflictsWith: { type: 'array', items: { type: 'string' } },
      },
    },
    render: (_args, v) => {
      if (!v.found) return textBlock('未找到该记忆。')
      if (v.ambiguous) return textBlock('前缀命中多条，请用完整 id：\n' + v.candidates.map((c) => `- ${c.id} [${c.level}] ${c.title || ''}`).join('\n'))
      const lines = [`[${v.level}] ${v.title || ''}（${v.status}${v.freshness ? '·' + v.freshness : ''}）`, `项目：${v.project || ''}`]
      if (v.goal) lines.push('目标：' + v.goal)
      if (v.provenance) lines.push('来源类型：' + v.provenance)
      if (v.scope) lines.push('适用范围：' + v.scope)
      if (v.reviewDue) lines.push('复审已到期（仍现行）')
      if (v.evidenceCount) lines.push('证据：' + v.evidenceCount + ' 条（指针见字段 evidence）')
      if (v.replaced_by) lines.push('已被取代：' + v.replaced_by + '（replaced_by）')
      if (v.refuted_by) lines.push('已被反驳：' + v.refuted_by + '（refuted_by）')
      if (Array.isArray(v.conflictsWith) && v.conflictsWith.length) lines.push('冲突标记：' + v.conflictsWith.join(', '))
      lines.push('', v.content)
      return textBlock(lines.join('\n'))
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
    const now = Date.now()
    const evidenceRows = getEvidence(r.id)
    const relationRows = getRelations(r.id)
    o.provenance = r.provenance || 'unknown'
    o.freshness = freshnessOf(r, now)
    o.reviewDue = r.status === 'active' && r.review_by !== null && r.review_by !== undefined && Number(r.review_by) < now
    o.scope = r.scope || ''
    if (typeof r.valid_until === 'number') o.validUntil = r.valid_until
    if (typeof r.review_by === 'number') o.reviewBy = r.review_by
    o.evidenceCount = evidenceRows.length
    o.usageScore = getUsageScore(r.id).score
    o.evidence = evidenceRows.map((e) => ({ id: e.id, kind: e.kind, pointer: e.pointer, excerpt: e.excerpt, excerptSha256: e.excerpt_sha256, capturedAt: e.captured_at, sourceSession: e.source_session }))
    o.relations = relationRows.map((x) => ({ id: x.id, from: x.from_id, to: x.to_id, rel: x.rel, reason: x.reason, createdAt: x.created_at }))
    const conflicts = [...new Set(relationRows.filter((x) => x.rel === 'conflicts_with').map((x) => (x.from_id === r.id ? x.to_id : x.from_id)))]
    if (conflicts.length) o.conflictsWith = conflicts
    return o
  },
}

const rememberTool = {
  description: '写一条新的长期记忆（active）。level 必填（soul,user,project,fact,lesson,topic,rules 之一），content 必填。keywords 是字符串数组（建议 8–13 个）。provenance=stated/observed/derived/inferred/unknown（默认 unknown；stated/observed/derived 必须带对应 evidence：指针+≤240 字短摘录，不存全文）。replaces 显式归档旧条、refutes 反驳旧条、conflicts_with 记录冲突（均校验目标，失败整体回滚；不自动覆盖）。scope/valid_until/review_by 可选（ms 或日期字符串）；review_by 到期只标 reviewDue 不失效。',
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
      refutes: { type: 'array', items: { type: 'string' }, description: '被这条反驳的旧 id 列表（旧条保留但不再算现行）' },
      conflicts_with: { type: 'array', items: { type: 'string' }, description: '与哪些现行 id 冲突（都保留 active，检索带冲突标记）' },
      reason: { type: 'string', description: '取代/反驳/冲突的短原因（可选）' },
      provenance: { type: 'string', enum: ['stated', 'observed', 'derived', 'inferred', 'unknown'], description: '来源分层；默认 unknown。stated/observed/derived 需 evidence' },
      evidence: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false, required: ['kind', 'pointer'],
          properties: {
            kind: { type: 'string', enum: ['user_quote', 'file', 'tool_output', 'doc', 'session', 'other'] },
            pointer: { type: 'string', description: '定位串（如 session:<id>#seq=<n>、file:<path>#L<a>-<b>@sha256:<12hex>）' },
            excerpt: { type: 'string', description: '可选短摘录（≤240 字符；不存全文）' },
            captured_at: { anyOf: [{ type: 'integer' }, { type: 'string' }] },
            source_session: { type: 'string' },
          },
        },
        description: '原始证据指针（只存指针+短摘录+sha256）',
      },
      scope: { type: 'string', description: '适用范围（≤200 字符的人读条件，元数据）' },
      valid_until: { anyOf: [{ type: 'integer' }, { type: 'string' }], description: '硬过期时间（epoch ms 或日期字符串）；过期后不算现行' },
      review_by: { anyOf: [{ type: 'integer' }, { type: 'string' }], description: '下次复核时间；到期只标 reviewDue、不失效' },
    },
  },
  output: {
    schema: { type: 'object', additionalProperties: true, required: ['ok', 'id'], properties: { ok: { type: 'boolean' }, id: { type: 'string' }, archived: { type: 'array', items: { type: 'string' } }, provenance: { type: 'string' }, evidenceAdded: { type: 'integer' } } },
    render: (_a, v) => textBlock(`已写入 ${v.id}（来源：${v.provenance || 'unknown'}${v.evidenceAdded ? '，证据 +' + v.evidenceAdded : ''}）${v.archived && v.archived.length ? '；已归档旧条：' + v.archived.join(', ') : ''}`),
  },
  async execute(args) {
    const level = args?.level || 'fact'
    if (!LEVELS.includes(level)) throw new Error('memory_remember: level 必须是 ' + LEVELS.join('/'))
    if (typeof args?.content !== 'string' || !args.content.trim()) throw new Error('memory_remember: content 不能为空')
    const r = rememberMemory({
      level, project: args.project || '全局', content: args.content, keywords: args.keywords || [],
      importance: Number.isInteger(args.importance) ? args.importance : 1, subcategory: args.subcategory ?? null,
      goal: args.goal ?? null, title: args.title ?? null, corrected: args.corrected === true, replaces: args.replaces || null,
      refutes: args.refutes || null, conflicts_with: args.conflicts_with || null, reason: args.reason ?? null,
      provenance: args.provenance, evidence: args.evidence || [], scope: args.scope ?? null,
      valid_until: args.valid_until ?? null, review_by: args.review_by ?? null,
      sourceSession: 'dsh-memory-own',
    })
    return { ok: true, id: r.id, archived: r.archived, provenance: r.provenance, evidenceAdded: r.evidenceAdded || 0, ...(r.deduped ? { deduped: true, merged: r.merged } : {}) }
  },
}

const updateTool = {
  description: '更新一条长期记忆（按 id）。可改 content/title/importance/keywords/status/project/subcategory/goal/corrected/replaced_by/refuted_by/scope/valid_until/review_by/last_verified_at/provenance。status=archived 即归档。before 快照写入 memory_events；expected_updated_at 不匹配时返回 stale_write 且不写。至少给一个修改字段。',
  parameters: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: {
      id: { type: 'string', description: '记忆 id' },
      content: { type: 'string' }, title: { type: 'string' }, importance: { type: 'integer' },
      keywords: { type: 'array', items: { type: 'string' } },
      status: { type: 'string', enum: ['active', 'archived', 'stale'] },
      project: { type: 'string' }, subcategory: { type: 'string' }, goal: { type: 'string' },
      corrected: { type: 'boolean' }, replaced_by: { type: 'string' }, refuted_by: { type: 'string' },
      provenance: { type: 'string', enum: ['stated', 'observed', 'derived', 'inferred', 'unknown'] },
      scope: { type: 'string', description: '适用范围（≤200 字符）' },
      valid_until: { anyOf: [{ type: 'integer' }, { type: 'string' }], description: '硬过期时间（ms 或日期字符串）' },
      review_by: { anyOf: [{ type: 'integer' }, { type: 'string' }], description: '下次复核时间；到期只标 reviewDue' },
      last_verified_at: { anyOf: [{ type: 'integer' }, { type: 'string' }], description: '本次复核时间' },
      reason: { type: 'string', description: '更新/归档/取代的短原因（可选）' },
      expected_updated_at: { anyOf: [{ type: 'integer' }, { type: 'string' }], description: '乐观锁：与当前 updated_at 不匹配则拒绝 stale_write' },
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
    for (const k of ['content', 'title', 'importance', 'keywords', 'status', 'project', 'subcategory', 'goal', 'corrected', 'replaced_by', 'refuted_by', 'provenance', 'scope', 'valid_until', 'review_by', 'last_verified_at', 'reason', 'expected_updated_at']) {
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

const feedbackTool = {
  name: 'memory_feedback',
  description: '记录一条真实使用反馈到 memory_usage（append-only）。signal=cited：弱正信号（仅表示当轮回答/决策确实引用了该记忆），默认 source=agent，按 task_id/turn_id/query_hash 去重；signal=outcome_good/outcome_bad：必须带外部可核对 source（user/verifier/task_result）且 evidence 指针/结果引用非空，否则拒收，agent 自评不算。replaced/refuted 由 memory_remember 的 replaces/refutes 或 memory_update 自动记，不在本工具暴露。usage 只影响排序：乘子 1+0.10×usageScore ∈ [0.9,1.1]；单记忆 30 天内正信号最多计 20 条；不会复活过期/被取代/被反驳条；不接收/不存 query 原文（query_hash 为调用方哈希）。',
  parameters: {
    type: 'object', additionalProperties: false, required: ['id', 'signal'],
    properties: {
      id: { type: 'string', description: '记忆 id' },
      signal: { type: 'string', enum: ['cited', 'outcome_good', 'outcome_bad'], description: 'cited 弱正 / outcome_good 外部核对成功 / outcome_bad 外部核对失败' },
      source: { type: 'string', enum: ['agent', 'user', 'verifier', 'task_result', 'runtime'], description: '信号来源；cited 缺省 agent；outcome_* 只接受 user/verifier/task_result' },
      task_id: { type: 'string', description: '任务/评测标识（cited 去重与 outcome 归属）' },
      turn_id: { type: 'string', description: '同一任务内的轮次（cited 去重）' },
      outcome: { type: 'string', description: '外部结果标签（可选，如 verified/failed/accepted）' },
      evidence: { type: 'string', description: 'outcome_good/outcome_bad 必填：可核对的结果指针/引用（≤1000 字符）；不接受“我觉得有用”' },
      source_session: { type: 'string', description: '来源会话 id（可选）' },
      query_hash: { type: 'string', description: '可选：调用方盐后的 query 哈希（不要传原文）' },
      meta: { type: 'object', additionalProperties: true, description: '可选小 JSON（不含正文/摘录）' },
    },
  },
  output: {
    schema: { type: 'object', additionalProperties: true, required: ['ok'], properties: { ok: { type: 'boolean' }, added: { type: 'boolean' }, id: { type: 'number' }, signal: { type: 'string' }, weight: { type: 'number' }, duplicate: { type: 'boolean' }, capped: { type: 'boolean' }, reason: { type: 'string' }, usageScore: { type: 'number' }, usageMultiplier: { type: 'number' } } },
    render: (_a, v) => textBlock(v.ok ? `反馈已记录${v.added ? '' : v.duplicate ? '（重复，未新增）' : v.capped ? '（已达正信号上限，未新增）' : ''}：${v.signal || ''} weight=${v.weight ?? '-'} usageScore=${v.usageScore ?? '-'}` : `反馈未记录：${v.reason || 'unknown'}`),
  },
  async execute(args) {
    const id = typeof args?.id === 'string' ? args.id.trim() : ''
    if (!id) throw new Error('memory_feedback: id 不能为空')
    const out = recordUsage({
      memoryId: id, signal: args?.signal, source: args?.source, taskId: args?.task_id, turnId: args?.turn_id,
      outcome: args?.outcome, evidence: args?.evidence, sourceSession: args?.source_session, queryHash: args?.query_hash, meta: args?.meta,
    })
    if (out.ok) {
      const s = getUsageScore(id)
      out.usageScore = s.score
      out.usageMultiplier = s.multiplier
    }
    return out
  },
}

export function apply(ctx) {
  const defs = [['memory_search', searchTool], ['memory_read', readTool], ['memory_remember', rememberTool], ['memory_update', updateTool], ['memory_archive', archiveTool], ['memory_project', projectTool], ['memory_feedback', feedbackTool]]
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
