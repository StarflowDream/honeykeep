# Honeykeep 记忆升级审计与最小增量设计（2026-12-17）

> 性质：**只读审计 + 设计 + 固定真实评测基线**。本轮没有修改活库、活插件、profile 或 `default-workspace/self/`，没有重启；只在 clean 仓新增本文件和 `scripts/memory-eval.mjs`（外加 README 一行入口）。所有 schema/API 改动都只是设计，尚未实现。
>
> 依据：`default-workspace/self/IMPROVE-20261216.md` §3（2026-12-16 主人确认路线）。所有涉及真实记忆的查询文本、id、正文只留在 `default-workspace/tmp/honeykeep-mem-audit/`，不入公开仓；本文只给计数、聚合数字、匿名别名（如 `kw-01`）和合成示例。
>
> **2026-12-17 11:22 追加**：P0 ①「检索底线修复」已实施并复跑（改 `lib/memory.mjs` + `test/honeykeep.test.mjs`，不改 schema/工具接口）。三模式门禁复跑全部 PASS，但 **keyword 恰好压线**（hit@5 0.80、错引 0.20），详见 §8。§0–§6 保留为修复前审计/基线记录；P0 期间活库/测试守卫与未验证边界见 §8。

## 0. 结论先行

1. **路线 §3 的 4 条，当前实现 0 条完全满足**：证据分层与来源/推断分层缺失（只有粗粒度 `source_session`）；时效/复核/适用范围/冲突关系只有旧字段的部分地基，且写入口仍可静默覆盖；固定真实评测集不存在（旧 `retrieval-eval` 测的是旧 `self/search/hybrid-q.mjs`）；真实使用反馈与行为结果度量都没有。
2. **固定真实基线已建立并在当前快照上真跑**：31 条固定 case（可答 25、应空 6、带禁用旧条 9），跨 keyword / hybrid / semantic 三模式。首轮三种模式都**没有通过**预设门禁：可答命中 `hit@5` 分别 0.68 / 0.88 / 0.92，但错引 top1 0.32 / 0.32 / 0.24，且"没有答案"误报 4/6 / 5/6 / 6/6。`forbidden` 旧条命中三模式均 0/9，`scopeLeaks` 均 0。
3. **最小增量只需 3 张新表 + 4 个可空列**（均 additive，不改现有 18 列语义、不重写旧数据）：`memory_evidence`、`memory_relations`、`memory_usage` + `memories.provenance / scope / valid_until / review_by`。现有 8511 条无证据记录的 `provenance` 保持 NULL，对外映射 `unknown`，**不补造证据**。
4. 先做的顺序：①修检索质量底线（无答案阈值、泛关键词误配，不改 schema 就能先打一版）→ ②`memory_evidence`+`provenance` 与读写披露 → ③时效/复核/冲突与写入口防静默覆盖 → ④`memory_usage` 有界反馈 → ⑤扩评测 + 行为级验收。明确先别做：用新向量库/换模型、全文证据入库、自动归档/自动裁决冲突、以 `stats` 计数或自报"有用"当成绩。

## 1. 快照与审计方法（证据）

- 快照时间 2026-12-17 10:37（+08）；通过 `new DatabaseSync(live, { readOnly: true })` + SQLite 在线 `backup()` 备份到临时目录后统计（`work/memory.db`，sha256 `6f08d341…`）。最终基线运行时间为 `2026-12-17T02:56:41Z`–`02:57:00Z`（见 `tmp/honeykeep-mem-audit/baseline-report-final.json` 的 `run/guard`）。
- 活库：`~/.dsh/honeykeep/memory.db`，大小 13,848,576 B；10:37 快照时活库文件 sha256 为 `f31f132e9ceb332f8a74064c2d0271d7e1e55b07844ea586520d57e862604032`，10:54 因下面的事故被改、10:56 已从 10:37 只读备份还原为**相同逻辑内容**（8511/25554、三状态计数一致、`integrity_check=ok`）；还原后的活库文件是 SQLite backup 产物，文件 sha256 为 `6f08d341440fa90eccfe3b2606981230ac9e44dce9aae449111e15ec301f2f49`。向量缓存 `memory-vec/vectors.json` 16,492,784 B，sha256 `7896160707e4f96c59f2c1de0f49bda0cc69b90edbc9c439872a1f11d5e17823`，全程未变。`PRAGMA integrity_check = ok`；备份 3381 页。
- 快照计数（只读 SQL）：
  - `memories` = **8511**：active 5884 / archived 2451 / stale 176；层级 fact 2273 / lesson 3251 / project 1983 / rules 221 / soul 4 / topic 553 / user 226。
  - `memory_events` = **25554**：upsert 25484 / update 36 / archive 34；payload 只出现 `level/from/keywords/status/replaced_by/content/importance` 等写操作字段，**没有任何读取、选中、引用、结果类事件**。
  - 表只有 `memories`、`memory_events`（+ `sqlite_sequence`）；**没有 provenance / evidence / usage / relation 表**。
  - 字段填充：`last_verified_at` 8483、`source_session` 8501（370 个不同值，非消息级指针）、`corrected=1` 758、`replaced_by` 33（**全部 archived，active 中 0，悬空目标 0**）、`refuted_by` **0**、`edit_history` 98、`updated_at <> created_at` 7572。
  - 向量缓存 `vectors.json`：`tag=bge-small-zh-v1.5-512-v1`，entries 5884，与 active 数一致。`keywords` 平均 9.4 个/条，JSON 非法 0 条。
- 隔离原则：评测父进程不 import `lib/memory.mjs`，只从 `--live-db` 只读备份 + 复制向量到临时目录；worker 子进程在 import 前把全部 `HONEYKEEP_*`/`MEMORY_*`/`MEOW_EMBED_DIR`/`DSH_MEMORY_HIT_DB` 显式钉到临时路径并断言；跑前/跑后对活库与向量做 sha256/size/mtimeNs 守卫（本轮全部相等，见 §3.5）。这与 `checks/memory-tools.check.mjs:12-16,79-80` 的临时副本 + 生产哈希守卫同一思路，且补上了 `HONEYKEEP_EMBED_DIR`。
- **审计期间的隔离事故（必须一起读）**：10:54 审计者运行原有的 `node --test test/honeykeep.test.mjs` 时，单测只设了 `HONEYKEEP_HOME`，没有钉 `HONEYKEEP_DB`（宿主 env 里指向活库，`lib/memory.mjs:26` 的优先级 `HONEYKEEP_DB > MEMORY_DB > HONEYKEEP_HOME`），导致测试向活库写入 9 条测试夹具记忆、22 条事件（8511→8520、25554→25576，active 5884→5891、archived 2451→2453，文件 sha256 `f31f…→25b3…`）。核对 `seq > 25554` 的 22 条事件全部属于这 9 个测试 id、无其他写入后，10:56 用 10:37 的只读备份还原了活库（还原后三状态计数与 integrity 均与快照一致；因 SQLite backup 文件字节布局不同，还原后文件 hash 是 `6f08…` 不是 `f31f…`）。`test/honeykeep.test.mjs` 已补上全部别名在 import 前钉到临时目录（本轮 commit），重跑 `node --test` 不再碰活库。详见 §6。

## 2. 差距表（逐条对路线 §3）

| # | 路线 §3 要求 | 现状 | 证据（只算已核对） | 说明 |
|---|---|---|---|---|
| 1 | 原始证据（用户原话/文件/工具输出+指针）与派生概括、推断分层；概括可重生成，证据不丢 | **缺失**（仅有粗粒度来源标签） | `lib/memory.mjs:31-37` 的 `memories` 18 列无 provenance/evidence；`lib/memory.mjs:38-40` `memory_events` 只有 seq/ts/op/id/payload；`lib/memory.mjs:145-150` 写入只记 `source_session`；`lib/memory.mjs:198-214` update 只写新值和 patch，不保存旧内容；`lib/index.js:127-140` remember 无证据/provenance 参数；`lib/index.js:113-121` read 只返回 content/status/corrected/replaced_by/refuted_by | 8511 条里 8501 条有 `source_session` 字符串（370 个值），它只是来源标签，不能定位到消息/文件行；`edit_history` 只 98 条且 update 不维护；`memory_events` 的 upsert/update/archive 是操作日志，不是原始证据。没有"派生 summary 从哪些证据生成、能否重算"的记录。 |
| 2 | 时效/适用范围/复核时间 + 冲突与取代关系；检索先看现行/过期/反证；不能让最后写入静默覆盖 | **部分** | 已有 `status`/`last_verified_at`/`replaced_by`/`refuted_by`/`corrected`（`lib/memory.mjs:31-37`）；但无 `valid_until`/`review_by`/`scope`。`searchMemories` 只按 opts.status 过滤（`:86-88`），semantic 只 active（`:258,268`）无时效；`searchMemoriesHybrid` 仅 RRF（`:281-298`）无时效/反证/来源项。`rememberMemory` 同内容查重会静默合并 keywords+importance（`:129-144`）且无事务；`replaces` 对不存在的旧 id 静默忽略（`:152-157` 只在 update 成功时收入 archived）；`updateMemory` 直接 UPDATE 覆盖且 event 只存新 patch（`:212-214`）；`memory_read` 的 render 只看 `refuted_by`，不看 `replaced_by`（`lib/index.js:101`）；`refuted_by` 全库 0 条，路径未走通 | `status` 能挡 archived/stale（首轮 forbidden 0/9 正是默认 active 过滤的功劳），但 `active` 里过期/被反驳/冲突的条目没有任何自动识别；`replaced_by` 只是旧条上一根指针，无原因/关系史；`updateMemory` 可直接改内容，旧判断不可恢复。检索没有"现行/过期/反证"分层，也没有最后写入覆盖保护。 |
| 3 | 固定真实评测集（含反例和"没有答案"），测命中、错引、旧条误用；真实使用反馈影响排序 | **缺失** | 旧 `default-workspace/self/accept/retrieval-eval.mjs:11,15` 默认读 `retrieval-cases.json`（实测 9 条）并调用 `self/search/hybrid-q.mjs`，**完全不经过 Honeykeep**；`checks/memory-*.check.mjs` 是对临时副本的功能判据（如 `memory-semantic.check.mjs:49-75` 硬编码断言），不是固定质量评测集；`lib/memory.mjs:114` keyword 只按 `score→updated_at`，`:287-296` hybrid 只按 RRF，`searchMemoriesSemantic` 无阈值取 topK；`memory_events` 无读/引用事件；`stats` 只有计数 | 没有可复跑的固定真实 case 集，也没有"命中/错引/旧条误用/无答案误报"的测量口径；排序完全不用真实使用结果，甚至没有记录"哪些记忆被选中/引用"的最小表。 |
| 4 | 用行为结果衡量记忆是否有用，不数条数/向量数 | **缺失** | `lib/memory.mjs:219-227` `stats()` 只返回 total/events/byLevel/byStatus；`stats()` 是库存；`lib/memory-dream.mjs:36-83` 产近重复候选报告；`lib/memory-hit.mjs:27-84` 只做关键词注入，无任何结果回流 | 当前没有任何"用了记忆后任务是否更容易成功/是否误用旧判断"的度量。条数、向量数、事件数都是库存指标，按 §3 不能当成绩。 |

## 3. 最小增量设计（additive / backcompat）

总原则：**不推翻现有两表、18 列和 10 个导出签名**；新东西全部是"新表 + 可空列 + 新可选参数/字段"。旧数据不回填、不猜。所有 `ALTER TABLE ADD COLUMN` 只加可空列（SQLite 常数时间），新表 `CREATE TABLE IF NOT EXISTS`；`open()` 里用 `PRAGMA table_info` 幂等补列，迁移放在事务里并先做在线备份。

### 3.1 证据分层（对应差距 #1）

**新表 `memory_evidence`（append-only，只放指针 + 短摘录，不放全文）**

```sql
CREATE TABLE IF NOT EXISTS memory_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,              -- 不设 FK CASCADE：归档/删除记忆不删证据
  kind TEXT NOT NULL CHECK (kind IN ('user_quote','file','tool_output','doc','session','other')),
  pointer TEXT NOT NULL,                -- 规范化定位串（见下）
  excerpt TEXT,                         -- 可选短摘录，<= 240 字符，单行；禁止全文
  excerpt_sha256 TEXT,                  -- 摘录或源片段校验（无摘录时为空串）
  captured_at INTEGER,
  source_session TEXT,
  dedupe_key TEXT NOT NULL UNIQUE       -- sha256(memory_id | kind | pointer | excerpt_sha256)
);
CREATE INDEX IF NOT EXISTS idx_evidence_memory ON memory_evidence(memory_id);
```

**`memories.provenance`**：可空 TEXT，语义枚举：

| 值 | 含义 | 证据要求 |
|---|---|---|
| `stated` | 用户明确说过 | 至少 1 条 `user_quote` 证据 |
| `observed` | 从文件/工具输出/文档直接看到 | 至少 1 条 `file` / `tool_output` / `doc` / `session` |
| `derived` | 对证据的概括、摘要、改写，可由证据重生成 | 至少 1 条证据；证据保留 |
| `inferred` | 模型推断/判断，不是原话 | 可 0 条；有则附上 |
| `unknown` | 旧数据或调用方未标注 | 不要求 |

`provenance` 为 NULL 的旧行在 API 层一律映射为 `unknown` + `evidenceCount: 0`；**不猜测、不批量回填**。`source_session` 保留为粗粒度来源，不冒充证据指针。

**指针格式（统一、可去重、可失效检测）**，示例均合成：

- 会话消息：`session:<sessionId>#seq=<n>`（对应会话 jsonl 的 seq；不写正文）
- 文件片段：`file:<workspace 相对路径>#L<start>-<end>@sha256:<12hex>`（纯读，路径带行号与片段哈希）
- 工具输出：`tool:<toolName>@<sessionId>#seq=<n>`
- 外部文档/网页：`doc:<url>#<accessedAt>`
- 归一化规则：反斜杠转 `/`、去掉行尾空白、指针去重键由 `kind+pointer+excerpt_sha256` 计算；同一记忆重复写同一条证据是 no-op（返回已有 id）。

**为什么只放指针+短摘录，不放全文**：全文在会话日志/文件源里，复制进 SQLite 会（a）放大隐私面（库备份/`memory_read` 输出/评测日志都可能带出原话），（b）体积按证据量线性膨胀且可能 2× 存储。要求：

- `excerpt` 硬上限 240 字符（工具层截断拒绝超长），单条记忆正常 ≤ 8 条证据、读取最多返回 20 条；
- 禁止二进制/整文件/整段工具输出入库；只允许 `pointer + excerpt_sha256`；
- 证据行只插入；脱敏时只能将 `excerpt` 置空（保留 pointer 与哈希）；**归档/删除派生记忆不删证据**；
- 模糊化处理：证据指针和摘录与 `memory.db` 同敏感级，默认不打印、不进公开仓、评测只输出计数；`memory_search`/注入块只返回 `evidenceCount` 和指针标签，不回显摘录（`memory_read` 才看）。
- 可重生成：`derived` 记忆的内容重生成函数（后续实现 `regenerateMemory`）只读取其 `memory_evidence` 再写 `memories.content`；重写前把旧派生内容 `before` 快照写入 `memory_events`，证据行永不移除。若将来需要固定 prompt/模板版本，再评估加一张极小的 `memory_derivations(memory_id, recipe, generated_at)`——**本轮先不加**，避免过度设计。

**改动位置**：`lib/memory.mjs`（`open()` 建表/迁移、`rememberMemory` 增可选 `provenance`/`evidence` 校验与事务写入、`updateMemory` 允许改 provenance、`loadMemories`/search 带出 `provenance`；新增 `addEvidence`/`readEvidence` 内部函数）；`lib/index.js`（`memory_remember` 新增可选 `provenance`/`evidence`；`memory_read` 与 `memory_search` 结果增加 `provenance`/`evidenceCount`，`memory_read` 增加 `evidence` 数组）。都不改旧参数行为。

### 3.2 时效 / 适用范围 / 复核（对应差距 #2 前半）

**新增可空列到 `memories`**（与 provenance 同一次幂等迁移）：

| 列 | 类型 | 语义 |
|---|---|---|
| `scope` | TEXT NULL | 适用范围的人读条件（≤200 字符），如"仅本机 Windows / 仅项目 X"；`project`/`level` 继续做机器过滤，v1 不解析自由文本 |
| `valid_until` | INTEGER NULL | 硬过期时间（epoch ms）；到点后该条**不再是现行**。NULL=未声明硬过期 |
| `review_by` | INTEGER NULL | 下次复核时间（epoch ms）；到点只提醒，**不等于失效**（与 126 条原则一致：复审到期 ≠ 不是现行） |
| `provenance` | TEXT NULL | 见 §3.1 |

`last_verified_at` 复用现有列；`status` 三态（active/stale/archived）不新增状态值；`replaced_by`/`refuted_by` 保留。

**检索行为（先看现行 / 过期 / 反证）**，设 `now=Date.now()`，定义 `isCurrent(row, now)`：

```
status === 'active'
&& (valid_until == null || valid_until > now)
&& !replaced_by
&& !refuted_by
```

- 默认检索（`status` 省略或 `active`）只返回 `isCurrent` 行；每条结果带 `freshness: 'current' | 'review_due'`、`reviewBy`、`validUntil`、`scope`、`provenance`、`evidenceCount`。`review_due` 仅是标签，排在同等相关度的 current 之后（只作同分 tie-break，不压过相关度）。
- 有 `valid_until` 已过期、或 active 但被 `replaced_by`/`refuted_by` 指向的行：不进入默认 `results`（不再被当现行引用）。响应增加不泄漏正文的 `suppressed: { expired, superseded, refuted, reviewDue }` 计数；要查看完整内容必须显式 `status:'all'`（或后续 `include_not_current`），返回时一律带 `freshness: 'expired'|'superseded'|'refuted'` 并排在现行组之后。`status:'stale'`/`'archived'` 仍可显式查看。
- `status:'all'` 的分组规则：先现行组（带 reviewDue 标），再非现行组（带原因标），不把过期/被反驳的条目静默混进现行 top-k。
- 复审提醒：`memory_read`/`memory_search` 带 `reviewBy`/`reviewDue`；`stats()` 增加 `expired`、`reviewDue` 等库存计数（不是成绩）；`memory-dream` 报告追加只读"复核到期候选"列表，不自动改状态、不自动归档。真正的主动提醒可后续挂到 `dsh-self-brief` 的 pre-step，但本轮不做。
- 写入口接受 `scope`、`valid_until`、`review_by`、`last_verified_at`（整数 ms 或 ISO-8601，统一存 ms）；`memory_update`/`memory_remember` 校验 `valid_until > created_at` 之类只做非法值拒绝，不自动改状态。

**验收点**：临时库写入 `active + valid_until(过去)` → 默认查不到、`suppressed.expired=1`、`status:'all'` 查得到且 `freshness:'expired'`；`review_by(过去)` 仍可查且 `reviewDue:true`；`refuted_by` 非空的 active 行默认不出现；`scope`/`provenance` 原样回读。对应未来 case 类型：过期旧条反例、复核提醒、反证。

### 3.3 冲突 / 取代 / 禁止静默覆盖（对应差距 #2 后半）

**新表 `memory_relations`（append-only；`replaced_by`/`refuted_by` 是向后兼容的投影）**

```sql
CREATE TABLE IF NOT EXISTS memory_relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id TEXT NOT NULL,                -- 取代/反驳/冲突的发起方（新条）
  to_id TEXT NOT NULL,                  -- 被取代/被反驳/与它冲突的旧条
  rel TEXT NOT NULL CHECK (rel IN ('replaces','refutes','conflicts_with')),
  reason TEXT,                          -- 可选短原因（非正文）
  created_at INTEGER NOT NULL,
  UNIQUE(from_id, to_id, rel)
);
CREATE INDEX IF NOT EXISTS idx_relations_to ON memory_relations(to_id);
```

**写入口规则（`rememberMemory` / `updateMemory` / 工具层）**：

1. **事务化**：一次 `remember`/`update` 的插入、归档旧条、关系写入、事件写入全部在同一 SQLite 事务；任一步校验失败则整体回滚（现状 `rememberMemory:145-157` 先插新条再逐条 `updateMemory`，中途失败会留半成品）。
2. **`replaces` 显式才生效**：`replaces:[旧 id]` 先校验每个旧 id 存在、当前 active、未被别的条目取代；全部合法才写新条 + 事务内把旧条置 `archived`、`replaced_by=新 id`、写 `memory_relations('replaces')` 与事件。目标不存在/已归档/已取代 → 返回 `{ok:false, reason:'bad_replaces_target'}` 且**不写新条**（现状静默忽略，`memory_events` 也不会留完整原因）。
3. **`refutes` 显式反驳**：`remember/update` 接受 `refutes:[旧 id]`（或 update 现有 `refuted_by`）；写 `memory_relations('refutes')`、`refuted_by=新 id`、事件；被反驳的 active 行按 §3.2 不再算现行。`refuted_by` 不再只由人工随手改。
4. **`conflicts_with` 显式声明冲突**：接受 `conflicts_with:[id]`，只写 `memory_relations('conflicts_with')`；两条都保持 active，但 `memory_read`/`memory_search` 带 `conflictsWith` 标记，**不自动选一边、不自动归档、不 latest-wins**。默认写入（不带任何显式关系）只新增一行，**绝不修改或归档已有行**；"最后写入"最多多一条并列候选，不会静默覆盖旧判断。
5. **查重合并不得静默**：现状同 level/project 归一内容相同会复用旧 id 并把 keywords/importance 改成并集/最大（`lib/memory.mjs:137-144`）。保留合并兼容，但必须把变更前值写入事件 payload（`before:{keywords,importance,...}`）、返回 `{deduped:true, merged:{...}}`，且只允许动关键词/importance，**不许碰 content/status/provenance/validity**。更严格的 `merge:false` 留作后续选项，不默认改旧行为。
6. **`updateMemory` 防静默覆盖**：任何内容/标题/关键词/importance/status/关系字段变更都先把 `before` 快照（只存变更字段的旧值）和可选 `reason` 写进 `memory_events` 的 payload，再 UPDATE；旧内容可从事件恢复，不再只留新内容（现状 `:214` 只 `JSON.stringify(patch)`）。增加可选乐观锁 `expected_updated_at`：与库中当前 `updated_at` 不一致则拒绝 `{ok:false, reason:'stale_write'}`，不写任何东西。
7. **读侧**：`memory_read` 返回 `supersededBy` / `refutedBy` 两种关系、目标状态和 `relations` 数组；render 明确写"已被 X 取代/反驳"；`memory_search` 现行结果不混入被取代/反驳行（§3.2），带冲突的现行行显示 `conflicts: n`。`memory_project` 同样只取现行行。
8. **兼容**：旧代码只认 `replaced_by`/`refuted_by`/`status`，这些列继续维护；新表不影响旧 writer；旧数据已有 33 条 `replaced_by`（旧条已 archived）无需迁移，只有 0 条 `refuted_by` 属于未练习路径。

**验收点**：临时库单测：`remember(replaces:[old])` 原子成功，旧条 archived+replaced_by+relations+事件；target 不存在/已 archived 时新条未插入且返回 ok:false；`refutes` 后 active 旧行默认不出现；`conflicts_with` 后两条都在、带标记且不自动归档；`updateMemory` 后能从 `memory_events` 还原 before；`expected_updated_at` 过期时拒绝且无变化；查重合并事件含 before；旧 33 条 `replaced_by` 仍被默认过滤。

### 3.4 真实使用反馈（对应差距 #3 后半 + #4）

**新表 `memory_usage`（append-only，不存原始 query/正文）**

```sql
CREATE TABLE IF NOT EXISTS memory_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  memory_id TEXT NOT NULL,
  signal TEXT NOT NULL CHECK (signal IN ('cited','outcome_good','outcome_bad','superseded','refuted')),
  actor TEXT,                          -- 'user' | 'verifier' | 'agent'
  task_id TEXT,                        -- 一次任务/评测的稳定标识
  turn_id TEXT,                        -- 去重键：同任务同轮同记忆只记一次
  outcome TEXT,                        -- 外部可核对的结果标签（如 verified/accepted/failed）
  query_hash TEXT,                     -- 可选，本地盐后的归一 query 哈希；不存 query 原文
  meta TEXT                            -- 可选小 JSON；禁止存正文/摘录
);
CREATE INDEX IF NOT EXISTS idx_usage_memory ON memory_usage(memory_id, ts);
```

**最小可行信号（v1 只收 5 种）**：

- 自动信号：`memory_remember`/`update` 的 `replaces`/`refutes` 成功时，给被取代/被反驳的旧记忆各追加 `superseded` / `refuted`（强负信号，自动落库，不依赖 agent 自觉）；旧条同时按 §3.2 从现行结果剔除。
- 显式信号：新增一个 additive 工具 `memory_feedback`（或先在 `index.js` 暴露可选参数；**不新增第七个工具也可以先复用现有写入路径**，实施时二选一，需先写红测试）：`{memory_id, signal:'cited'|'outcome_good'|'outcome_bad', task_id, turn_id?, outcome?}`。`cited` 只表示"确实在当轮回答/决策里引用了"，属弱信号；`outcome_good/bad` 必须带外部可核对的结果来源（verifier 的红绿结果、任务验收、用户明确确认），`actor:"agent"` 的自评不算硬结果。
- **不收集**：曝光/排名展示（`shown`）、点击率、条数、向量数、返回条数；这些会鼓励多召回和刷分，不是有用性证据。不存原始 query 正文（要关联时只存带本地盐的 `query_hash`）。

**如何影响排序（有界、不覆盖硬过滤）**：

- 先过 §3.2 的现行过滤（过期/被取代/被反驳永不因反馈复活），再算相关性分 `S_rel`（keyword/hybrid/semantic 现有分或 RRF）。
- 每个记忆计算收缩后的使用分：`usage = (w_good*G + w_cited*C - w_bad*B - w_sup*Sup - w_ref*Ref) / (G+B+C+Sup+Ref + m0)`，`m0≈5`；`outcome_good` 权重 > `cited`；`superseded`/`refuted` 主要由硬过滤生效，不靠分数抵消；按 60 天半衰期时间衰减，同 `task_id+turn_id+memory_id` 去重，单记忆 30 天内最多计 20 条加权事件。
- 排序用小幅乘子/加分：`S' = S_rel * (1 + α * clamp(usage,-1,1))`，`α≈0.1`（初始保守，可配置）；只在相关性接近时改变名次，不能把不相关条目抬进 top-k。**`outcome=None` 时 usage=0，排序与现在完全一致**。
- 防自证/刷分：agent 自己反复 `cited` 不增加 `outcome_good`；`cited` 权重低且同轮去重；`outcome_good/bad` 需要记录 `outcome` 与外部来源；反馈写入本身不得由检索结果文本自动生成；禁止用"多写记忆"或"多被引用"当 KPI。
- 行为结果度量（对应差距 #4，**不在本轮实现**）：固定一组真实任务（含需复用旧判断、需拒绝过期条、需说清冲突、应回答"不知道"），分别在记忆开/关或旧/新排序下跑，验收任务级结果：正确复用率、旧判断误用率、冲突披露率、无答案弃答率、任务成功率；任务结果来自会话记录/验收脚本，不从 `stats()` 推。上线反馈排序前先用该行为集拿基线，避免只优化离线命中率。

**验收点**：临时库单测（两条同等相关的现行条，注入 `outcome_good`/`outcome_bad`，验证 top1 只在多次独立结果后按有界幅度变化）；同轮重复 `cited` 只计一次；`superseded`/`refuted` 条不因 usage 回到现行结果；`query_hash` 不含原文；清空使用表时排序与当前基线一致；另建行为级评测（后续）。

### 3.5 每项验收处与大致改动文件

| 路线项 | 验收处（先红后绿） | 改动文件 |
|---|---|---|
| 1 证据分层/可重生成 | `test/honeykeep.test.mjs`（或新增 `test/memory-evidence.test.mjs`）临时库：证据插入/去重/上限、provenance 读写与旧行 `unknown`、证据归档不丢、派生证据要求、event before 快照；`scripts/memory-eval.mjs` 增加 provenance/evidence 断言（后续） | `lib/memory.mjs`（DDL/迁移、remember/update/load、证据函数）；`lib/index.js`（remember 参数；read/search 输出字段）；`lib/memory-hit.mjs`（只带标签不带摘录） |
| 2 时效/复核/冲突取代 | 临时库单测：过期不出现/`status:all` 带标、review_due 仍现行、refuted/replaced 不进现行、replaces 原子与非法 target 回滚、conflicts_with 双活带标、update before 恢复、乐观锁；评测新增 expired/refuted/active-active 冲突 case 并过门禁 | `lib/memory.mjs`（DDL、search filters、remember/update、stats、dream 读侧）；`lib/index.js`（参数/返回字段、read render、`memory_project` 过滤）；`lib/memory-dream.mjs`（review 列表，只读） |
| 3 固定真实评测 + 使用反馈 | 本轮 `scripts/memory-eval.mjs` 已可复跑固定集；后续 `test/memory-usage.test.mjs` 验证反馈落库/去重/有界排序、不能复活非现行；评测加反馈前后对照（同一 case 集冻结） | `scripts/memory-eval.mjs`（已加）；`lib/memory.mjs`（`memory_usage` 表、排序乘子）；`lib/index.js`（`memory_feedback` 或写入信号） |
| 4 行为结果度量 | 另建真实任务行为验收（记忆开/关 A/B、固定评分 rubric、至少 N 个跨会话/跨窗口任务）；不看 `stats()` 条数/向量数 | `default-workspace/checks/` 或 `docs/` 下的行为验收脚本/报告（本轮未做，不声称有） |

## 4. 固定真实评测基线（`scripts/memory-eval.mjs`）

### 4.1 为什么旧评测不算

- `default-workspace/self/accept/retrieval-eval.mjs:11,15` 默认读 `retrieval-cases.json`（**实测 9 条**），逐条 `execFileSync` 调 `self/search/hybrid-q.mjs`，对象是旧的 15 万条全文直搜，不是 Honeykeep 的 `searchMemories*`。
- `default-workspace/checks/memory-*.check.mjs` 是对临时副本的功能判据，含若干硬编码样例，只证明"某几个样例/通道活着"，没有 `没有答案`、`错引`、`旧条误用` 的可复跑基线与门槛；且它们的断言是功能性质的，不能当质量指标。
- 旧检查还踩过 env 坑：宿主继承 `HONEYKEEP_DB/HONEYKEEP_VEC_DIR`（以及本机实测存在的 `HONEYKEEP_EMBED_DIR`）都指向生产；`lib/memory.mjs:25-26` 的优先级是 `HONEYKEEP_DB > MEMORY_DB`，`:234` 是 `HONEYKEEP_VEC_DIR > MEMORY_VEC_DIR`，`lib/embed-3ch.mjs:19-20` 是 `HONEYKEEP_EMBED_DIR ?? MEOW_EMBED_DIR`。只设 `MEMORY_DB` 仍会打到生产（card-114 的 10:27 事故）。`checks/memory-tools.check.mjs:12-15`、`memory-semantic.check.mjs:40-44`、`memory-dedupe.check.mjs:33-35`、`memory-dream.check.mjs:45-47` 因此都要同时钉两个别名。新 runner 在 import 前把全部别名钉到临时副本并在 worker 里断言。

### 4.2 用例格式（真实查询文本只放临时目录）

`scripts/memory-eval.mjs` 只读一个 JSON 用例文件；含私人查询文本的 `cases.json` 放 `default-workspace/tmp/honeykeep-mem-audit/`（不入仓）。格式（用合成的"蓝色茶壶"示例）：

```json
{
  "version": 1,
  "name": "honeykeep-real-baseline-YYYYMMDD",
  "k": 5,
  "gate": { "hitAtKRate": 0.8, "hitAt1Rate": 0.6, "misquoteRate": 0.2,
            "forbiddenHits": 0, "scopeLeaks": 0, "noAnswerFalsePositive": 0 },
  "cases": [
    { "id": "kw-01", "type": "keyword-hit", "query": "蓝色茶壶 放在哪个窗台？",
      "expected": ["own-demo-a"], "acceptable": [], "forbidden": [], "params": {} },
    { "id": "ph-01", "type": "paraphrase-hit", "query": "茶壶嘴朝着哪边？",
      "expected": ["own-demo-a"], "acceptable": [], "forbidden": [], "params": {} },
    { "id": "ns-01", "type": "negative-stale", "query": "旧说法……",
      "expected": ["own-demo-new"], "forbidden": ["own-demo-old"], "params": {} },
    { "id": "cl-01", "type": "conflict-latest", "query": "现行结论……",
      "expected": ["own-demo-new"], "forbidden": ["own-demo-old"], "params": {} },
    { "id": "sp-01", "type": "scope-project", "query": "只在某项目内……",
      "expected": ["own-demo-b"], "params": { "project": "示范项目" } },
    { "id": "na-01", "type": "no-answer", "query": "库里没有的虚构问题……" }
  ]
}
```

- `expected` / `forbidden` 都是 **id 前缀**（不是完整 id；输出也不打印）；`expected` 非空为可答题，为空且 `type=no-answer`（或带 project 的范围反例）为应空题。`params` 支持 `project/level/status/days`，原样传给库函数。
- 固定集共 **31 条**（2026-12-17 快照手工构造）：`keyword-hit` 6、`paraphrase-hit` 7、`negative-stale` 4、`conflict-latest` 5、`scope-project` 4（其中 1 条 project 范围内无答案）、`no-answer` 5。可答 25 条；应空 6 条；带 `forbidden` 旧条 9 条（4 stale + 5 archived/replaced 旧条）。每条 `expected`/`forbidden` 在快照里恰好匹配一行且状态/层级已核对。
- **构造边界（必须说清）**：这些 query 是审计者看过条目后手写的，不是盲测或真实用户原话；`conflict-latest` 用的是 33 条 `replaced_by` 中 5 对"旧条已 archived、新条 active"，**不是 active-active 矛盾对**（当前全库没有结构化的 active 冲突标注）；`negative-stale` 用 4 条 stale 旧条与其重叠的 active 新条。它测的是检索层，不代表 8511 条全部主题，也不是行为级评测。扩展时应补真实使用里问过的问题、独立标注者、active-active 冲突和过期/反驳新语义的 case。

### 4.3 指标定义与 pass/fail 线

对每个 mode，先按 case 取 top-k（默认 k=5；三模式分别对应 `searchMemories`、`searchMemoriesHybrid`、`searchMemoriesSemantic`）：

- **hit@1 / hit@5**：可答 case 中，top1 / top-k 内有结果 id 以某个 `expected` 前缀开头；分母为可答 case 数（25）。
- **MRR**：可答 case 首个命中排名的倒数和 ÷ 25；未命中记 0。
- **错引（misquote）**：可答 case 有返回结果但 top1 既不匹配 `expected` 也不匹配 `acceptable` 的比例；分母 25。空返回不是错引（是漏召回，体现在 hit 上）。
- **旧条误用（forbiddenHits）**：top-k 里出现任何 `forbidden`（stale/archived 旧条）的 case 数；分母是带 forbidden 的 9 条。
- **范围泄漏（scopeLeaks）**：带 `project` 过滤时，返回结果里 project 不匹配过滤的项目条数之和。
- **无答案误报（noAnswerFalsePositive）**：`expected` 为空的 case 中返回 ≥1 条的比例/条数；分母 6（5 条 no-answer + 1 条 scope 反例）。
- **延迟**：每条 query 一次搜索调用耗时（ms，含首次冷启动）；报告 first/p50/p95/max/total。本轮顺序 keyword→hybrid→semantic，因此 hybrid 的 first=672.5ms 包含嵌入运行时冷加载（semantic 的 first 已暖）。延迟随机器负载波动，命中类数字在同一快照+用例上是确定性的。

**门禁（v1，固定在用例 `gate` 与 runner 默认值里，按 mode 分别判）**：

```
hitAtKRate >= 0.80   hitAt1Rate >= 0.60   misquoteRate <= 0.20
forbiddenHits <= 0   scopeLeaks <= 0     noAnswerFalsePositive <= 0
```

即：可答至少 20/25 进 top5、至少 15/25 排第一；错引不超过 5/25；旧条命中 0；范围泄漏 0；无答案 6 题一题都不能硬凑。runner 默认门禁失败退出码 1；`--report-only` 只报告不改退出码（用于记录当前基线）。

### 4.4 实际基线（真实快照 + 临时副本，2026-12-17T02:56:41Z–02:57:00Z）

运行方式（本机；完整命令见 §5 回报）：从 `~/.dsh/honeykeep/memory.db` 只读 backup、复制 `vectors.json` 到临时目录；`embed-runtime` 先复制到 `tmp/honeykeep-mem-audit/embed-runtime`（580,974,662 B / 3153 文件）；runner 子进程实际使用临时 DB + 临时向量目录 + 临时 embed 副本。`embedRuntimePresent(temp copy)=true`，未触发静默退化。

| mode | hit@1 | hit@5 | MRR | 错引 top1 | forbidden 旧条 | scopeLeak | 无答案误报 | 延迟 first/p50/p95 (ms) | 门禁 |
|---|---|---|---|---|---|---|---|---|---|
| keyword | 0.64 (16/25) | 0.68 (17/25) | 0.66 | 8/25 (0.32) | 0/9 | 0 | 4/6 (0.667) | 130.4 / 113.9 / 131.0 | **FAIL** |
| hybrid | 0.68 (17/25) | 0.88 (22/25) | 0.756 | 8/25 (0.32) | 0/9 | 0 | 5/6 (0.833) | 672.5 / 297.6 / 327.1 | **FAIL** |
| semantic | 0.76 (19/25) | 0.92 (23/25) | 0.827 | 6/25 (0.24) | 0/9 | 0 | 6/6 (1.000) | 157.9 / 167.8 / 186.2 | **FAIL** |

按 case 类型（hit@1 / hit@5；错引数；无答案误报数）：

| 类型 | n | keyword | hybrid | semantic |
|---|---|---|---|---|
| keyword-hit | 6 | 6/6, 6/6；错引 0 | 6/6, 6/6；错引 0 | 6/6, 6/6；错引 0 |
| paraphrase-hit | 7 | 0/7, 0/7；错引 6 | 1/7, 4/7；错引 6 | 4/7, 5/7；错引 3 |
| negative-stale | 4 | 3/4, 4/4；错引 1；forbidden 0/4 | 4/4, 4/4；错引 0；forbidden 0/4 | 2/4, 4/4；错引 2；forbidden 0/4 |
| conflict-latest | 5 | 4/5, 4/5；错引 1；forbidden 0/5 | 3/5, 5/5；错引 2；forbidden 0/5 | 4/5, 5/5；错引 1；forbidden 0/5 |
| scope-project | 4 | 3/3, 3/3；无答案误报 0/1 | 3/3, 3/3；无答案误报 1/1 | 3/3, 3/3；无答案误报 1/1 |
| no-answer | 5 | 误报 4/5 | 误报 4/5 | 误报 5/5 |

**怎么读这组数字（不要把 FAIL 归因于机器或 gate）**：

1. **默认 keyword 模式（`memory_search` 不带 mode 的默认）换说法直接 0/7**，因为 `searchMemories` 只做字面分词+关键词包含（`lib/memory.mjs:104-111`），且 `memory-hit` 只按 keywords 命中（`lib/memory-hit.mjs:27-59`）。keyword-hit 6/6、negative-stale 4/4 说明字面/status 过滤有效，但真实用户不会总把关键词原样说出口。
2. **semantic/hybrid 可答召回较好（0.88/0.92），但 top1 错引 8/25、6/25**：换说法 7 题里 hybrid 仅 1 题排第一、semantic 4 题排第一；能找到但排不对，不满足"命中+不误引"。
3. **无答案题大面积误报是最大硬伤**：semantic 6/6 全有返回（`searchMemoriesSemantic:275` 直接 `cosineTopK`，无任何最低相似度门槛；`lib/embed-3ch.mjs:148-160` 同样取 topK）；hybrid 5/6（keyword 通道为空，但 sem 阈值 0.5 仍放过）；keyword 4/6（不是正文命中：探针确认这 4 条无答案 query 的正文 term 命中为 0，全部是 `searchMemories:107-111` 的"query 包含某条记忆的 keyword 就加分"，命中了泛词/短词；`na-03` 关键词匹配 0 才空）。这说明"不许硬凑"目前没有底线。
4. **旧条/scope 反例目前靠 status 过滤过关**：forbidden 0/9、scopeLeak 0；但这只证明 archived/stale 被默认 `status=active` 挡住、project 精确过滤生效。`refuted_by` 全库 0、没有 active-active 冲突 case、没有过期/复核字段，所以这两项**不能**当作"冲突/时效已满足"的证据。
5. **latency**：keyword 约 110ms、semantic 约 170ms、hybrid 约 300ms（本机暖缓存 p50；含 16MB 向量缓存每次读取与嵌入）；这些是延迟观测，不是质量成绩。三模式门禁均 FAIL：keyword 输在 hit@5、错引率、无答案误报；hybrid 输在错引率、无答案误报；semantic 输在错引率、无答案误报。

**守卫证据**：最终基线（02:56:41Z–02:57:00Z）的 runner `guard.atStart/atEnd` 记录活库与向量 `sha256/size/mtimeNs` 前后全部相等：`memory.db` = `6f08d341440fa90eccfe3b2606981230ac9e44dce9aae449111e15ec301f2f49`（还原后的逻辑快照文件）、`vectors.json` = `7896160707e4f96c59f2c1de0f49bda0cc69b90edbc9c439872a1f11d5e17823`；`liveUnchanged=true`。更早的 02:50:51Z–02:51:08Z 运行同样前后未变（当时文件 hash `f31f132e…`）。报告 JSON 在 `default-workspace/tmp/honeykeep-mem-audit/baseline-report-final.json`（及更早的 `baseline-report.json`；只含聚合、case 别名、延迟、哈希，不含 query/正文/完整 id）。

## 5. 复跑方式与本轮实际执行记录

在 clean 仓根目录：

```powershell
# 1) 准备好临时 embed-runtime 副本（只做一次；本机本轮已复制到 tmp\honeykeep-mem-audit\embed-runtime）
robocopy "$HOME\.dsh\honeykeep\embed-runtime" "<tmp>\embed-runtime" /E

# 2) 跑基线（--cases 指向临时/私有目录；不要放公开仓）
node scripts/memory-eval.mjs `
  --live-db "$HOME\.dsh\honeykeep\memory.db" `
  --vec-file "$HOME\.dsh\honeykeep\memory-vec\vectors.json" `
  --embed-dir "<tmp>\embed-runtime" `
  --cases "<tmp>\cases.json" `
  --out "<tmp>\baseline-report.json" `
  --report-only --verbose

# 3) 不加 --report-only 即门禁模式（本轮实测 keyword：退出码 1）
node scripts/memory-eval.mjs --live-db ... --vec-file ... --embed-dir ... --cases ... --modes keyword
```

本轮实际跑过且为真的结果：

- `node --check scripts/memory-eval.mjs` → 0；补上环境隔离后 `node --test test/honeykeep.test.mjs` → 9/9 pass、`node --test` → 10/10 pass（含 `live-copy-drill.mjs` 无参空跑），跑前/跑后活库 sha256 都是 `6f08d341…`、向量 `78961607…` 未变。10:54 的首次重跑曾因旧单测未隔离而 1/9 fail 并误写活库，详见 §1/§6。
- 快照统计脚本读取只读临时副本：`integrity_check=ok`、8511 条 memories / 25554 条 events；`replaced_by=33` 全部 archived、0 悬空；`refuted_by=0`；无 evidence/usage 表。
- 基线（final，02:56:41Z）：三模式均 `gate: FAIL`，`liveUnchanged=true`；`--report-only` 退出 0；单独跑 `--modes keyword` 不带 report-only → 退出 1（门禁生效，10:50 左右以同一固定集验证）。
- 最终基线跑前跑后生产文件：`memory.db` sha256 `6f08d341440fa90eccfe3b2606981230ac9e44dce9aae449111e15ec301f2f49`、`vectors.json` sha256 `7896160707e4f96c59f2c1de0f49bda0cc69b90edbc9c439872a1f11d5e17823` 相同；快照备份只读源库。完整来源链：原始活库 `f31f…`（10:37/10:51 守卫）→ 10:54 误写为 `25b3…` → 10:56 从 10:37 只读备份还原为 `6f08…`（逻辑同 `f31f…`）→ final 基线 `6f08…→6f08…`。
- 临时目录（不入仓，可复查/清理）：`default-workspace/tmp/honeykeep-mem-audit/` 含 `work/memory.db`、`work/memory-vec/vectors.json`、`embed-runtime/`（约 581MB）、`cases.json`、`baseline-report.json`、`baseline-report-final.json`、`candidate/probe` 草稿。公开仓只新增 `docs/MEMORY-UPGRADE.md`、`scripts/memory-eval.mjs`，改了 `test/honeykeep.test.mjs` 的 env 隔离，及 README 入口。

## 6. 风险与未验证边界

- **隐私**：`cases.json` 含真实查询文本、`work/memory.db` 是完整私人记忆副本、`embed-runtime` 只是公开模型但体积大；三者都不入仓、不进最终回复；临时目录用完可删。runner 输出已去掉 query/正文/完整 id，但 `--verbose` 会打印 case 别名与命中标志，不要把私有 case 的 id/构建说明一起贴到公开处。证据表 `excerpt` 是私人摘录，和 `memory.db` 同敏感级；注入块默认不回显摘录。
- **Schema 迁移风险**：任何 `ALTER/CREATE` 前必须先对 live 做在线 backup 并保存 sha256/integrity 结果；迁移脚本要幂等（重复跑不报错）、只加可空列、不重建表；迁移失败或升级后发现回归，回滚 = 停运行时 → 用升级前备份还原 live 文件（并确认 -wal/-shm 已清/一致）→ 重启；不要用 `DROP COLUMN` 当常规回滚（SQLite 版本/依赖风险）。旧代码读 `SELECT *` 会多看到列但不使用；旧 writer 的 INSERT 列名固定，新列保持 NULL；新表旧代码忽略，混合版本期间可回滚。
- **ESM/重启影响**：`lib/memory.mjs` 的 `DEFAULT_DB`（:26）、`VEC_DIR`（:234）和 `lib/embed-3ch.mjs:19-20` 的 `RUNTIME_DIR` 都是**模块加载时求值**；活插件 `dsh-memory-own` 静态 import `self/memory.mjs`（现为兼容壳，`self/memory.mjs:18-42` 只在 import 期间设默认 env，随后还原），改动 `lib/*.mjs`/`lib/index.js` 或 `self/memory.mjs` 后必须重启 DSH，热改 env 对已加载模块无效（ESM 缓存）。评测/测试必须在独立子进程、import 前设好全部 env，并像本轮一样核对 `RUNTIME_DIR`/vec/db 实际指向。`memory-hit` 被 `dsh-self-brief` 动态 import 也会被 ESM 缓存，改完要重启。
- **实际踩中的测试隔离缺口（2026-12-17 10:54）**：原 `test/honeykeep.test.mjs:8-10` 只设 `HONEYKEEP_HOME`/`DSH_HOME`，在宿主已导出 `HONEYKEEP_DB` 时，`lib/memory.mjs:26` 的 `HONEYKEEP_DB > MEMORY_DB > HONEYKEEP_HOME` 让"临时库单测"直接读写活库，9 项里 1 项 fail 且误写 9 行/22 事件（后面连续两次 `node --test` 都命中）。已确认该时段无其他写入后，用 10:37 只读备份还原活库到相同逻辑内容（文件 sha 从 `f31f…` 变 `25b3…` 再变还原文件 `6f08…`；向量全程 `7896…` 未变）。修复：`test/honeykeep.test.mjs` 在 import 前把 `HONEYKEEP_DB/MEMORY_DB/DSH_MEMORY_HIT_DB/HONEYKEEP_VEC_DIR/MEMORY_VEC_DIR/HONEYKEEP_EMBED_DIR/MEOW_EMBED_DIR` 全部钉到临时路径。教训：**任何会 import `lib/memory.mjs` 的单测/脚本都必须在 import 前钉全别名；只设 `HONEYKEEP_HOME` 不算隔离**。同类风险还要在 `test/live-copy-drill.mjs` 之外的测试里逐个核对（它的无参空跑不 import 执行读写）。
- **8511 条旧数据无证据**：全部按 `provenance=unknown` 兼容展示，不伪造、不批量推断；`last_verified_at` 虽 8483 条有值但只是历史写入时间，不能当"已复核/仍现行"；`active` 里可能含过期或互相矛盾的旧内容，本基线没有、也无法自动标出。`source_session` 只有 370 个粗值，无法据此反推消息级证据；不要按 `created_at/updated_at` 自动重写旧条。
- **未验证 / 设计未实现**：本轮的 schema 字段、证据表、关系表、usage 表、`memory_feedback`、排序乘子全部只是设计，尚未写迁移/代码/测试；`edit_history` 现状不是审计轨迹；`memory_read` render 现在只看 `refuted_by`；`memory-hit` 的注入路径没有纳入本轮 runner（它只按 keywords 命中，换说法基本不注入，见差距表），后续需单独补行为验证；真实任务行为级基线本轮未做，不能用这组离线检索数字替代 §3 要求的行为结果。
- **评测自身局限**：31 条小样本、作者手写且看过目标条目、单一标注、语义/冲突/过期类型覆盖窄；`no-answer` 成功标准选"返回 0 条"（如果未来设计允许返回"无答案但给出候选"需重新定义，不是现在偷偷放宽）；`semantic` 阈值/门禁不要为了变绿调低；换快照或换模型后必须重新记基线，不能和旧快照数字混比。
- **反馈刷分风险**：若 v1 让 agent 自报 `outcome_good` 或把 `cited` 当正确性，会被"多写/多引用"自证；必须保留外部结果来源、每轮去重、上限、收缩与时间衰减，且反馈不得让过期/被反驳/被取代条复活。实现前先写红测试；在没有真实带标签的 outcome 数据前，宁可让 `usage=0` 不改变排序，也不要用曝光/点击/条数代替有用性。
- **运行/资源**：临时 embed 副本约 581MB（磁盘占用），临时向量副本约 16.5MB；评测用 `os.tmpdir()` 下 `honeykeep-eval-*` 并自动清理（`--keep` 可留）。若 live 库期间被别的会话写入，runner 会报 `liveUnchanged=false` 退出 3，此时数字按快照算但必须重跑确认，不能硬说"未变"。

## 7. 最小改动清单（优先级）与先别做

**P0（下一步先做，按顺序）**

1. **检索底线（无需 schema，先修基线失败项）**：给 semantic 加最低相似度/相对阈值（无答案空返回）；收紧 `searchMemories` 的关键词包含加分（去掉/限制泛词、短词、要求命中信息量或双信号）；重跑固定集直到三模式过门禁或记录差异；同时把 runner 的 `--report-only` 基线流程固化为之后的回归。改动：`lib/memory.mjs`（semantic/hybrid/keyword 排序），`scripts/memory-eval.mjs` 不改口径。
2. **证据与 provenance（additive）**：`memory_evidence` + `memories.provenance` + 读写/search 返回标签、旧行 unknown；`remember` 校验 evidence/provenance（stated/observed/derived 需证据）；先写红测试再迁移。改动：`lib/memory.mjs`、`lib/index.js`、`test/`、`README.md` 字段说明。
3. **时效/复核 + 现行过滤**：`scope/valid_until/review_by`；默认只现行、`status:all` 带 freshness 标签与 suppressed 计数；`review_by` 只提醒不失效；tool 参数/读侧字段；`memory-dream` 到期候选列表（只读）。改动：`lib/memory.mjs`、`lib/index.js`、`lib/memory-dream.mjs`。
4. **写入口防静默覆盖**：`memory_relations` + 事务化 remember/replaces 校验/refutes/conflicts_with；update before 快照 + 乐观锁；dedupe 合并写 before；read 渲染 replaced/refuted。改动：`lib/memory.mjs`、`lib/index.js`、`test/`。

**P1（有了 P0 与更多真实 case 后再做）**

5. **使用反馈最小闭环**：`memory_usage` + replaces/refutes 自动负信号；`cited/outcome_good/outcome_bad` 去重落库；有界收缩乘子默认保守，先用行为验收/独立结果校准；不要把反馈暴露成"能刷分"的工具。改动：`lib/memory.mjs`、`lib/index.js`、新测试。
6. **扩固定评测**：补真实用户问题（独立收集，不由实现者挑）、active-active 冲突、过期/反驳新语义、`memory-hit` 注入路径、memory_search 工具层截断；更好是双人标注/冻结版本。
7. **行为级验收**：固定真实任务（含"复用旧判断/拒绝旧条/说清冲突/承认不知道"）与记忆开/关对照，Rubric 只收任务结果，不看条数/向量数。

**P2（以后再说，先别做）**

- 先别换 embedding 模型、加向量数据库/重排器、加新索引——当前同栈语义已能 0.92 top5，问题在排序/阈值/无答案与事实层，不在换模型。
- 先别把原始证据全文、整段工具输出或二进制写入 SQLite/仓库；别在注入块里默认铺摘录。
- 先别给 8511 条旧记忆批量补 provenance/证据（尤其别用模型猜）；不要自动归档/删除过期、重复、低使用条；不要自动解决冲突/latest-wins。
- 先别把 `memory_feedback`/usage 做成绩效面板、不要统计 `shown`/条数/向量数当 KPI；没有外部结果的自我"有用"标签不计入质量。
- 先别改 `self/memory.mjs` 兼容壳的默认 env 行为或依赖运行中改 env；任何 lib 改动按重启后生效验证，测试/评测只用临时副本，绝不拿 live 库试验。
- 先别做 schema 迁移/上线；等 P0 红绿测试和备份回滚演练（含 hash/integrity）全部就绪再做。

## 8. P0 ① 实测：检索底线修复（2026-12-17 11:21）

> 本节是修复后追加；§0–§6 的"失败基线"保留作前后对照。范围仅限 §7 的 P0 第①项：**不改 schema、不改表/接口/工具参数、不改 `memory-hit`/`memory-dream`/插件**；只改 `lib/memory.mjs` 的检索函数与 `test/honeykeep.test.mjs`。所有阈值都在 31 题固定快照上校准，存在过拟合风险（见末尾）。

### 8.1 改了什么（`lib/memory.mjs`）

1. **`searchMemories`（keyword）**：原「query 里出现任一 ≥2 字关键词就加分」只保留强证据，并补一层 IDF 词面检索。
   - 新词面单元：ASCII token（含按 `._-` 拆出的子 token，过滤英文停用词与纯数字）+ 中文连续串的 bigram；过滤中文停用字/停用 bigram（含怎么/什么/时候/一次/空间 等）。
   - 文档侧词面 = `keywords + title`（不读全文：省内存，避免正文长尾把泛词抬起来）；`df` 只在 active 行上统计；`df > max(2, 10%×active)` 的泛词不参与。
   - query 覆盖率 = 命中单元的 idf 权重和 / 可用 query 单元 idf 和；要求 `命中≥2 个单元` 且 `覆盖率≥0.33` 才算词面通过。
   - 原规则只在「强精确证据」时保留：正文/整词短语命中 `termHits≥1`，或 ≥2 个关键词包含命中，或单个 ≥4 字关键词包含命中；排序 = `(词面覆盖率) + 0.15 × (原精确分 / 本次最大精确分)`。原 `level/project/status/days/k` 过滤与返回结构不变。
   - 词面索引按 db 文件 `(size, mtimeNs, 行数, 最大 updated_at)` 在进程内缓存（LRU 4）；写库后自动重建；首次 keyword 查询冷启动因此变慢（约 130→297ms）。
2. **`searchMemoriesSemantic`（semantic）**：加最低分 + 小幅词面重排 + scope 阈值。
   - 默认最低余弦：**非 scoped `0.55`，带 `project` 过滤 `0.66`**（`opts.minScore` 可覆盖，`0`=不设门槛）。依据是修复前探针：5 条无答案题最高余弦 0.479–0.548；跨项目无答案 `sp-04` 0.644；可答目标最低 0.599；旧判据 fixture 目标 0.556。
   - 重排：先取较宽余弦候选池（`max(20k, 200)`），按 `semanticScore >= 最低分` 过滤后，再按 `semanticScore + 0.10 × 词面覆盖率` 排序取 top-k（`semanticScore` 仍返回原余弦值）。词面覆盖率复用同一 IDF bigram 索引；只为把「换成说法但词面仍一致」的目标抬到前面，不替代余弦。
3. **`searchMemoriesHybrid`（hybrid）**：RRF 保留（k=60），权重改为 **keyword 1.0 / semantic 1.2**；语义通道默认最低分 **0.66**（`opts.minSemantic` 或 `opts.minScore` 可覆盖；内部传 `minScore:0` 给 semantic 再按 `minSemantic` 过滤，保持旧覆盖语义）。语义通道用重排后的顺序。
4. 未改：任何 SQL/DDL/`refresh` 逻辑；`lib/index.js` 工具参数/渲染（空结果仍优雅返回 `count:0, results:[]`）；`memory-hit`（仍只看 keywords，未纳入本轮基线）；向量缓存格式。

### 8.2 修复前后对比（同一 31 题固定集，真实快照临时副本）

修复后运行：`2026-12-17T03:21:23Z`–`03:21:41Z`（11:21 +08），`--report-only --verbose`，报告在 `default-workspace/tmp/honeykeep-mem-audit/baseline-report-after-p0.json`。修复前数字见 §4.4（`baseline-report-final.json`）。

| 指标 | keyword 前 → 后 | hybrid 前 → 后 | semantic 前 → 后 |
|---|---|---|---|
| hit@1 | 0.64 (16/25) → **0.72 (18/25)** | 0.68 (17/25) → **0.88 (22/25)** | 0.76 (19/25) → **0.88 (22/25)** |
| hit@5 | 0.68 (17/25) → **0.80 (20/25)** | 0.88 (22/25) → **0.88 (22/25)** | 0.92 (23/25) → **1.00 (25/25)** |
| MRR | 0.66 → **0.753** | 0.756 → **0.88** | 0.827 → **0.916** |
| 错引 top1 | 8/25 (0.32) → **5/25 (0.20)** | 8/25 (0.32) → **1/25 (0.04)** | 6/25 (0.24) → **3/25 (0.12)** |
| forbidden 旧条 | 0/9 → 0/9 | 0/9 → 0/9 | 0/9 → 0/9 |
| scopeLeaks | 0 → 0 | 0 → 0 | 0 → 0 |
| 无答案误报 | 4/6 (0.667) → **0/6** | 5/6 (0.833) → **0/6** | 6/6 (1.000) → **0/6** |
| 延迟 first / p50 / p95 (ms) | 130.4/113.9/131.0 → 297.3/114.4/135.4 | 672.5/297.6/327.1 → 532.3/283.1/335.8 | 157.9/167.8/186.2 → 165.5/157.2/171.1 |
| 门禁 | FAIL → **PASS**（hit@5 与错引都恰好压线） | FAIL → **PASS** | FAIL → **PASS** |

修复后各类型（hit@1 / hit@5 / 错引数 / 无答案误报）：

| 类型 | n | keyword | hybrid | semantic |
|---|---|---|---|---|
| keyword-hit | 6 | 6 / 6 / 0 / 0 | 6 / 6 / 0 / 0 | 6 / 6 / 0 / 0 |
| paraphrase-hit | 7 | 1 / 2 / 4 / 0 | 4 / 4 / 1 / 0 | 5 / 7 / 2 / 0 |
| negative-stale | 4 | 4 / 4 / 0 / 0 | 4 / 4 / 0 / 0 | 4 / 4 / 0 / 0 |
| conflict-latest | 5 | 4 / 5 / 1 / 0 | 5 / 5 / 0 / 0 | 4 / 5 / 1 / 0 |
| scope-project | 4 | 3 / 3 / 0 / 0 | 3 / 3 / 0 / 0 | 3 / 3 / 0 / 0 |
| no-answer | 5 | 0 误报 | 0 误报 | 0 误报 |

对应到路由要点：
- **无答案/不许硬凑**：三模式从 4/6、5/6、6/6 全部降到 **0/6**（含 `sp-04` 范围反例）。keyword 靠「单短泛关键词不再算强证据 + 覆盖率门槛」；semantic 靠最低分；hybrid 两者叠加。
- **换说法**：paraphrase 7 题 hit@5：keyword 0/7→2/7，hybrid 4/7 不变但 top1 1/7→4/7，semantic 5/7→7/7；语义重排把 hit@1 从 0.72 拉到 0.88、错引从 0.24 降到 0.12。
- **错引 top1**：三模式都 ≤0.20；hybrid 只剩 1 例（`ph-05`），semantic 剩 3 例（`ph-04`,`ph-05`,`cl-05`），keyword 剩 5 例（`ph-03`,`ph-05`,`ph-06`,`ph-07`,`cl-01`）。
- **旧条/范围**：仍 0/9 与 0 泄漏；但语义 `status` 仍只按 active 过滤，审计阶段的证据/时效/冲突 schema 设计尚未实施，不能因此宣称 §3 已满足。

### 8.3 残留与诚实边界

- **keyword 门禁只是压线通过**：hit@5 恰好 20/25=0.80、错引恰好 5/25=0.20；5 个漏召（`ph-01`,`ph-03`,`ph-04`,`ph-05`,`ph-06`）与 5 个错引（`ph-03`,`ph-05`,`ph-06`,`ph-07`,`cl-01`）没有余量。`memory_search` 默认模式仍是 keyword，所以下一刀应优先补 keyword 的换说法/排序（例如更好的中文分词/同义扩展、二阶段语义重排，需另开评测 holdout 防过拟合），不能把本轮 PASS 当成"keyword 已稳"。
- **semantic 阈值边界很薄**：非 scoped 0.55 对 `na-04` 的 0.548 只差 0.002；scoped 0.66 对 `sp-04` 的 0.644 只差 0.016。它们只在当前 31 题/当前快照上校准，新无答案查询很容易越线；需要独立 negative 集/更稳的相对校准再进 live。
- **参数都用同一 31 题校准**，没有 holdout；`0.33/0.10/0.15/0.55/0.66/0.10/1.2` 属于本快照的工作点，不是通用最优。改库内容或模型后必须重跑重标。
- **旧 workspace 判据 fixture 在临时副本探针通过**（未运行 `default-workspace/checks/*` 本体以免触碰活库）：`潮汐镇 阿眠 蓝邮票 无名信` keyword top1 命中；`从外地用手机指挥家里的电脑` semantic 返回（target 余弦 0.556，top1 内容条件满足）；semantic `level=project` 有返回且全为 project；hybrid 与 remember 后语义可召回。探针在 `work` 临时副本上、env 全程钉死；未做的检查不能算已验证。
- **未覆盖/未验证**：`memory-hit` 关键词注入路径仍不在 runner 里；active-active 冲突/过期/反驳仍没有 case（因为 schema 还没做）；`memory_search` 工具层的 content_max 截断与 mode 路由没单独回归；新阈值对大量历史归档/跨项目查询的影响未做盲测；旧 workspace 判据是否还有别的硬编码低分查询未逐条核。
- **性能**：keyword 首次查询冷启动 297ms（旧 130ms）因建词面索引；之后 p50 约 114ms（旧约 114ms，基本持平）。索引缓存只在单进程内、按 db 文件变化重建；语义每次调用多一次候选重排开销（p50 157ms，与旧 168ms 同量级）。延迟未做大规模数据集压测。
- **隔离/守卫**：本轮只改 clean 仓代码与 tmp 运行材料，未改活库/插件/profile、未重启；P0 前后手动/runner 校验 `memory.db` sha256 均为 `6f08d341440fa90e…`（逻辑快照；10:54 误写已还原详见 §1/§6）、`vectors.json` 为 `7896160707e4f96c…`，`liveUnchanged=true`。`node --test test/honeykeep.test.mjs` → **12/12**，`node --test` → **13/13**（含 `live-copy-drill` 无参空跑）；跑前/跑后活库/向量哈希未变。修复后 P0 报告：`baseline-report-after-p0.json`。

## 9. P0 ②-④ 实现（2026-12-17 11:50）

> 范围：只改 clean 仓 `lib/memory.mjs`、`lib/index.js`、`lib/memory-dream.mjs`、`test/honeykeep.test.mjs`、本文与 README。**没有把 schema 迁移到生产库**，没有改活库/插件/profile、没有重启、没有改 `default-workspace/checks` 或 `self/`。活库现值（lead 11:33 写入 `own-90abbc93…` 后）：8512 memories / 25555 events，sha256 前缀 `965519fd…`，向量 `7896160707e4f96c…`；本轮测试与评测前后守卫均未变（见 §9.3）。

### 9.1 Schema / API 一览

- **`open()` → `ensureSchema(db)`（幂等迁移）**：
  - 旧 18 列 `memories` 上按 `PRAGMA table_info` 检查后 `ALTER TABLE memories ADD COLUMN provenance TEXT / scope TEXT / valid_until INTEGER / review_by INTEGER`（均可空；旧行不 UPDATE、不重写 id/时间戳/事件）。
  - `CREATE TABLE IF NOT EXISTS memory_evidence (id, memory_id, kind CHECK('user_quote','file','tool_output','doc','session','other'), pointer, excerpt, excerpt_sha256, captured_at, source_session, dedupe_key UNIQUE)` + `idx_evidence_memory`。只存指针 + ≤240 字短摘录 + sha256；不存全文。
  - `CREATE TABLE IF NOT EXISTS memory_relations (id, from_id, to_id, rel CHECK('replaces','refutes','conflicts_with'), reason, created_at, UNIQUE(from_id,to_id,rel))` + `idx_relations_from/to`。`from_id` 为发起方（新条），`to_id` 为旧条；按 `from_id=? OR to_id=?` 双向读取。
  - 新库直接按 22 列完整 `CREATE TABLE` 建表；旧库 fixture 迁移测试见 §9.3。
- **新增导出函数**（均为 additive）：
  - `getEvidence(memoryId, dbFile=DEFAULT_DB, opts={limit})` → 证据行（`id, memory_id, kind, pointer, excerpt, excerpt_sha256, captured_at, source_session`）。
  - `getRelations(memoryId, dbFile=DEFAULT_DB)` → 该 id 作为发起方或被指向方的全部关系行。
  - `loadMemories(dbFile, opts)`：默认返回仍只有旧行字段 + `provenance`（NULL→`'unknown'`）；`opts.withEvidence:true` 才附带 `evidence` 数组（不默认返回大字段）。
  - `isCurrentRow(row, now)` / `freshnessOf(row, now)` 供内部与只读统计使用。
- **`rememberMemory` 新增可选参数**：`provenance`（`stated|observed|derived|inferred|unknown`，省略/空=`unknown`）、`evidence`（数组：`{kind, pointer, excerpt?, captured_at?, source_session?}`）、`scope`（≤200 字符元数据）、`valid_until`/`review_by`（epoch ms 或日期字符串，存 ms）、`refutes`、`conflicts_with`、`reason`。
  - 校验：`stated` 至少 1 条 `user_quote`；`observed` 至少 1 条 `file/tool_output/doc/session`；`derived` 至少 1 条任意证据；空证据/错误 kind/空 pointer/摘录 >240 字符/非法 provenance 一律抛错拒绝。`inferred/unknown` 可无证据；省略 provenance 默认 `unknown`。
  - evidence 去重键 `sha256(memory_id ␟ kind ␟ pointer ␟ excerpt_sha256)`；重复写 `INSERT OR IGNORE`（`evidenceAdded:0`）。摘录只折叠空白；sha256 64 hex。
- **工具层 `lib/index.js`**（旧调用不变）：
  - `memory_remember`：新增 `provenance/evidence/scope/valid_until/review_by/refutes/conflicts_with/reason` 参数与描述；返回 `provenance/evidenceAdded`（dedupe 时 `deduped/merged`）。旧 `{level, content, keywords, project, replaces}` 调用行为不变。
  - `memory_read`：新增返回 `provenance, scope, freshness, reviewDue, validUntil, reviewBy, evidenceCount, evidence[{id,kind,pointer,excerpt,excerptSha256,capturedAt,sourceSession}], relations[{id,from,to,rel,reason,createdAt}], conflictsWith`；render 显示来源/范围/复核到期/证据数/关系。
  - `memory_search`：结果增加 `provenance, scope, freshness, reviewDue, validUntil, reviewBy, evidenceCount, conflictsWith`；顶层可带 `suppressed:{expired,superseded,refuted}`（非现行过滤计数，不破坏旧 `count/results`；空结果仍 `count:0, results:[]`）。描述同步。
  - `memory_update`：新增 `provenance/scope/valid_until/review_by/last_verified_at/reason/expected_updated_at`。
- **`stats()`**：保留 `total/events/byLevel/byStatus`，新增只读 `expired, reviewDue, unknownProvenance, evidence, relations`。
- **`memory-dream.mjs`**：`scanDream` 增加只读 `stats.expired/reviewDue` 与 `reviewQueue:{expired,reviewDue}`（id/level/project/到期时间），报告加一行提示；不改状态、不删条。

### 9.2 行为规则（落点）

- **读取分层**：`isCurrentRow` = `status='active'` 且 `replaced_by`/`refuted_by` 为空且 `valid_until` 未过期（`< now` 过期；`review_by < now` 仅 `reviewDue:true`、不失效）。
  - keyword / semantic / hybrid 默认（`status` 省略或 `active`）只返回现行行；`stale/archived/refuted` 与过期条默认不返回；`suppressed` 统计范围内非现行条（含 archived 但有 `replaced_by` 的 superseded、active 但 expired/refuted）。
  - `status:'all'` 或显式 `archived`/`stale`（或 `includeNotCurrent:true`）才包含非现行行，每条带 `freshness`（`current|review_due|expired|superseded|refuted|stale|archived`），**current 组永远排在 non-current 组之前**。`reviewDue` 只对 active 且 `review_by<now` 为 true。
  - `memoryProject` 同样只取现行行；`scope` 作为元数据随 `load/search/read/project` 返回，**不改变 `project` 精确过滤语义**（未做自由文本 scope 过滤）。
  - 已知限制：语义向量索引原本只覆盖 active 行，所以 semantic 模式的 `status:'all'` 只能包含 active 中的非现行条（expired/refuted/superseded），不能向量召回 archived/stale；hybrid 的 keyword 通道可带出 archived/stale。`memory-hit` 注入模块本轮未改（仍按 active+keywords）。
- **关系/取代/反驳/冲突**：
  - `replaces`：目标必须存在、非自己、active、未被 replaced/refuted；全部合法才写新条；同事务把旧条改 `archived + replaced_by=新id`、写 `memory_relations(new,old,'replaces')`、旧条 `archive` 事件带 before。
  - `refutes`：同样校验；旧条保持 active 但 `refuted_by=新id`，写 `refutes` 关系与 update 事件；默认检索不再返旧条（`status:'all'` 标 `refuted`）。
  - `conflicts_with`：校验目标存在/非自己/active；只写 `conflicts_with` 关系，双方保持 active 并存；检索中对双方都返回 `conflictsWith`（对称，来自 `from_id=? OR to_id=?` 查询）；不自动裁决、不 latest-wins。
  - 任一关系目标不存在/指向自己/非 active/已被取代或反驳/同一目标跨互斥关系出现 → 抛错，事务 `ROLLBACK`，不插新条、不写证据/关系/事件（旧行为曾静默忽略坏 `replaces`）。
- **updateMemory**：事务内 UPDATE + 事件；事件 payload 带 `before`/`after`（所有实际变化字段的旧/新值；keywords 存数组）；`expected_updated_at` 不匹配时返回 `{ok:false, reason:'stale_write', current_updated_at}` 且不写任何行/事件；`replaced_by`/`refuted_by` 非空时校验目标存在且非自己，并在变化时补关系行。空 content 拒绝。
- **dedupe**：同 level/project 归一内容相同仍复用旧 id、keywords 并集、importance 取大；但事件带 `before:{keywords,importance,provenance,updated_at}` 与 `after`，返回 `merged:{keywordsAdded, importanceBefore, importanceAfter}`，且只动关键词/importance（以及 old provenance=`unknown` 时升级为新的非 unknown provenance），不碰 content/status/validity。`replaces` 指向去重命中的自身 id 也会被“不能指向自己”拒绝并回滚。

### 9.3 测试 / 评测 / 守卫（实跑）

- `node --test test/honeykeep.test.mjs`：**18/18 pass**（新增 6 项：旧 schema fixture→新 schema 幂等迁移+旧数据/事件保留+新库 DDL 完整；证据/来源校验与去重；时效/复核/scope/suppressed/stats/dream 只读；replaces/refutes/conflicts_with 校验与回滚；update before 快照 + optimistic lock stale_write 不写 + dedupe before；工具层 remember/read/search 新字段与旧调用 unknown）。
- `node --test`：**19/19 pass**（18 项单元 + `live-copy-drill.mjs` 无参空跑）。
- 评测 `scripts/memory-eval.mjs` 在只读备份临时副本上重跑 31 case（当前 live 快照 8512/25555；输出报告 `default-workspace/tmp/honeykeep-mem-audit/baseline-report-after-p0b.json`，`--report-only --verbose`）：

| mode | hit@1 | hit@5 | 错引 top1 | forbidden | scopeLeak | noAnswerFP | 延迟 first/p50/p95 (ms) | 门禁 |
|---|---|---|---|---|---|---|---|---|
| keyword | 0.72 (18/25) | 0.80 (20/25) | 0.20 (5/25) | 0/9 | 0 | 0/6 | 283.4 / 104.0 / 120.2 | **PASS**（仍压线） |
| hybrid | 0.88 (22/25) | 0.88 (22/25) | 0.04 (1/25) | 0/9 | 0 | 0/6 | 667.9 / 288.6 / 312.6 | **PASS** |
| semantic | 0.88 (22/25) | 1.00 (25/25) | 0.12 (3/25) | 0/9 | 0 | 0/6 | 181.2 / 163.7 / 182.4 | **PASS** |

  - 与 §8（P0 ① 修复后）指标完全一致：**schema/证据/时效分层改动没有让三模式门禁回退**；keyword 仍恰好压线。
  - 守卫：评测前后 live `memory.db` sha256 前缀 `965519fd…`、`vectors.json` 前缀 `78961607…` 相等；runner 打印 `liveUnchanged=true`。跑测试期间活库 hash 前后也相等（`965519fd…`）。注意：临时副本被新代码迁移（这是预期），**生产库 schema 未动**（仍只有 memories/memory_events/sqlite_sequence 三表、18 列；由末尾只读检查确认）。
- 本轮复用的临时副本/报告都在 `default-workspace/tmp/honeykeep-mem-audit/`（不入公开仓）；`embed-runtime` 仍为临时副本，未指向生产。

### 9.4 迁移与回滚（设计已落地；**尚未应用到活库**）

- 未来真正应用时：先 `new DatabaseSync(live,{readOnly:true})` + `backup()` 到带时间戳的备份（并记录 sha256/integrity/行数），确认无写者后重启/加载新代码；首次开库时 `ensureSchema` 幂等补列建表，旧行不改。若需手工预检：对备份副本运行 `node -e "import('./lib/memory.mjs').then(m=>m.stats('<copy>'))"`（env 钉到副本）核对 22 列/新表/旧行计数。
- 回滚：停运行时 → 用迁移前备份恢复 `memory.db`（同时清理/核对 `-wal/-shm`）→ 回退代码/重启；或仅回退代码（旧代码 SELECT * 忽略新列、INSERT 列名固定留 NULL、新表不读，通常可继续运行；但旧代码不支持新语义/证据）。本轮**没有**在活库上执行 ALTER/CREATE，因此活库无需回滚。
- 只读守卫证据：本轮测试/评测均通过 `HONEYKEEP_DB` 等全部 env 钉死到临时路径 + 生产 hash 前后断言；未改 `checks/`、`self/`、插件、profile；未重启、未 push。

### 9.5 未做 / 明确边界

- **未做 P1**：`memory_usage` 表 / 使用反馈/排序影响/`memory_feedback` 工具完全未实现；`memory_evidence` 的重新生成概括函数（`regenerateMemory`）、证据可达性/失效校验、脱敏工具未做；`memory_derivations` 未建。
- **未改**：`memory-hit.mjs` 尚未按新时效过滤，也不输出 provenance/证据摘要；`searchMemoriesSemantic` 的 archived/stale 向量缺席（见 §9.2）；scope 未做自动过滤；`importMeow` 旧导入路径不写 provenance（旧批量导入仍 unknown）；没有迁移/回填 8512 条旧数据（保持 NULL→unknown）。
- **未验证**：新关系/证据/时效字段尚未在真实 DSH 宿主加载后的活运行上端到端跑（本会话禁止重启/改活库）；`dsh-memory-own` 实际工具 schema 校验器对新 `anyOf` 日期/evidence 参数尚未端到端验证（工具 execute 已单测）；性能（每行 annotate 多查两次 DB）未压测；语义模式带 `status:'all'` 的 archived/stale 覆盖与旧 `checks/memory-*.check.mjs` 本体的兼容性未跑（仅临时副本 fixture 探针）。
- **口径提醒**：评测的 `forbiddenHits=0/9` 只说明 archived/stale 旧条被默认过滤；本轮新增的 active-but-expired/refuted 分层还没有加入 31 固定 case（当前 31 case 仍只有 archived/stale 旧条作为反例）；下一轮扩评测应加 expired/refuted/active-active conflict 的真实 case，并独立收集查新阈值 holdout。

## 10. P1 实现：`memory_usage` 使用反馈闭环 + 行为级合成回放（2026-12-17 12:05）

> 范围：仍只改 clean 仓（`lib/memory.mjs`、`lib/index.js`、`test/honeykeep.test.mjs`、`scripts/memory-behavior-eval.mjs`、README、本文）。**没有**在活库/生产上建 `memory_usage`、没有灌任何真实反馈、没有重启/改插件/profile/`checks`/`self`。活库现值以跑前实测为准：8512 memories / 25555 events，sha256 `7cffb56438c904be2ece9da81e3470bfd55afabeb723b55d6a244c6349ed863c`，向量 `7896160707e4f96c59f2c1de0f49bda0cc69b90edbc9c439872a1f11d5e17823`；本轮全部测试/评测前后相等。

### 10.1 Schema（additive；`ensureSchema` 里 `CREATE TABLE IF NOT EXISTS`）

```sql
CREATE TABLE IF NOT EXISTS memory_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  signal TEXT NOT NULL CHECK (signal IN ('cited','outcome_good','outcome_bad','replaced','refuted')),
  source TEXT NOT NULL,             -- agent/user/verifier/task_result/runtime/system/remember-replaces/remember-refutes/update-memory
  weight REAL NOT NULL,             -- 由 signal 决定，不接受调用方传权重
  created_at INTEGER NOT NULL,      -- ms
  task_id TEXT, turn_id TEXT, outcome TEXT, evidence TEXT,
  source_session TEXT,
  query_hash TEXT,                  -- 仅调用方哈希指纹（可选）；不接收/不存 query 原文
  meta TEXT,                        -- 可选小 JSON（≤1000 字符；不含正文/摘录）
  dedupe_key TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_usage_memory ON memory_usage(memory_id, created_at);
```

旧库/活库上的 `memories` 22 列、`memory_evidence`、`memory_relations` 不改；`memory_usage` 仅在新代码 `open()` 的 `ensureSchema` 首次打开时创建。本轮测试/评测只在临时副本上打开过新代码，生产库仍是 5 表（memories/memory_events/memory_evidence/memory_relations/sqlite_sequence），**尚无 memory_usage**。

### 10.2 信号、来源、权重与拒收规则

| signal | weight | 记录方式 | 来源/证据规则 |
|---|---|---|---|
| `replaced` | -1.0 | 自动：`rememberMemory({replaces:[...]})` 每条旧条；`updateMemory` 使 `replaced_by` 变化时也补记（`source=update-memory`） | `source` 自动 `remember-replaces` / `update-memory`；强负，不封顶（保留审计） |
| `refuted` | -1.0 | 自动：`rememberMemory({refutes:[...]})`；`updateMemory` 使 `refuted_by` 变化时补记 | `source` 自动 `remember-refutes` / `update-memory`；强负，不封顶 |
| `outcome_bad` | -1.0 | 显式 `recordUsage` / `memory_feedback` | **必须** `source ∈ {user, verifier, task_result}` 且 `evidence` 非空（≤1000 字符）；否则抛错拒收；`agent` 自评拒收 |
| `outcome_good` | +1.0 | 显式 `recordUsage` / `memory_feedback` | 同上：外部可核对 `source ∈ {user, verifier, task_result}` + 非空 `evidence`；`source` 缺省/`agent`/`unknown` 拒收 |
| `cited` | +0.25 | 显式 `recordUsage` / `memory_feedback`（弱正：仅"当轮确实引用了"） | `source` 缺省 `agent`；按 `(memory_id, task_id, turn_id, query_hash)` 去重；不单独当正确性 |

- `replaced`/`refuted` **不是**工具参数；只能由写入口自动记或库函数 `recordUsage` 显式记（供测试/审计）。dedupe 查重合并**不记任何 usage**（单测断言 `getUsage(d.id).length===0`）。
- 去重键：`cited` = sha256(`cited|memory|task|turn|query_hash`)；`outcome_*` = sha256(`signal|memory|task|evidence`)；`replaced/refuted` = sha256(`signal|memory|taskId(新条id)`)。重复插入返回 `{ok:true, added:false, duplicate:true, id}`，不新增行。
- **防刷分封顶**：同一记忆 30 天内 `weight>0` 的信号（`cited`+`outcome_good`）最多计 20 条；再记返回 `{ok:true, added:false, capped:true}`，不新增；负信号不受封顶（不会因别人刷正分就丢掉 replaced/refuted/outcome_bad 审计）。
- 无记忆 id → `{ok:false, reason:'memory_not_found'}`（不抛）；非法 signal/坏 source/空 evidence/坏 meta 等 → 抛 Error（工具调用 reject）；`memory_feedback` schema 额外限定 signal 只暴露 `cited/outcome_good/outcome_bad`，source enum `agent/user/verifier/task_result/runtime`，outcome 的 source 在 execute/库层再校验。
- 同 `task_id` + `evidence` 的重复 outcome 去重；同 task/turn/query_hash 的 `cited` 去重；不同 task_id 不同 evidence 才计新条（上限 20）。

### 10.3 API / 工具 / 返回字段

- **`lib/memory.mjs` 新增导出**：
  - `recordUsage({ memoryId, signal, source?, taskId?, turnId?, outcome?, evidence?, sourceSession?, queryHash?, meta?, dbFile? }, dbFile?)` → `{ok, id?, added?, duplicate?, capped?, signal?, weight?, usageScore?, reason?}`；也接受 snake_case `memory_id/task_id/turn_id/source_session/query_hash`。
  - `getUsage(memoryId, dbFile=DEFAULT_DB, {limit})` → `memory_usage` 行（不含原始 query；含 `id, memory_id, signal, source, weight, created_at, task_id, turn_id, outcome, evidence, source_session, query_hash, meta`）。
  - `getUsageScore(memoryId, dbFile=DEFAULT_DB, now=Date.now())` → `{score ∈ [-1,1], multiplier ∈ [0.9,1.1], count}`。
  - `stats()` 新增 `usage`（`memory_usage` 行数）；`getUsageScore`/`usageScoresFor` 只读。
- **工具层 `lib/index.js`**：新增第 7 个工具 **`memory_feedback`**（在 `apply()` 末尾注册；`memory_search/read/remember/update/archive/project` 6 个旧工具名称与旧参数不变）。参数：`id` 必填、`signal ∈ {cited, outcome_good, outcome_bad}` 必填、`source/source enum`、`task_id`、`turn_id`、`outcome`、`evidence`、`source_session`、`query_hash`、`meta`（object）。返回同上并附 `usageScore/usageMultiplier`（ok 时）；描述写明弱/强信号、外部来源+证据硬规则、去重、30 天正信号封顶/60 天半衰、乘子有界、不复活非现行、不存 query 原文、防刷分边界。
  - `memory_search` 结果/ `memory_read` 增加可选 `usageScore` 字段；当 `usageScore≠0` 时搜索行另带 `usageAdjustedScore`（原始 `semanticScore`/`score` 仍是真实相关性，不被 usage 改写；`usageAdjustedScore` 仅展示乘子后的有效分）。
  - 注册数从 6→7；外部若有"恰好 6 个工具"的判据需按 additive 更新（旧 6 工具均保持）。`memory_feedback.execute` 对 memory_not_found 返回 `ok:false`，对 schema/语义非法抛错。

### 10.4 有界排序（公式与落点）

- 归一化：对每条记忆取 `memory_usage` 行，`decay = 0.5^(age_days/60)`，`raw = Σ weight_i·decay_i`，`den = USAGE_M0(5) + Σ decay_i`，`usage = clamp(raw/den, -1, 1)`；`multiplier = 1 + USAGE_ALPHA(0.10) × usage` ∈ **[0.9, 1.1]**。`cited` 单独最多把 usage 推到 ~0.05（弱）；需要外部可核对 `outcome_good` 才有明显提升。
- **keyword**：`eff = rawLexScore × multiplier`，按 current 组内 `eff` 降序（并列再 updated_at、raw score）后取 top-k；无 usage 时 multiplier=1，顺序/分数与 P0 完全相同。
- **semantic**：`rankScore = semanticScore + 0.10×词面覆盖率`（P0 ① 的重排分）；`eff = rankScore × multiplier`；仍先按 `semanticScore >= 最低分` 过滤、再 current 组优先排序取 top-k。返回 `semanticScore` 为原余弦；`usageAdjustedScore` 仅展示。
- **hybrid**：keyword/semantic 子通道在计算排序时传 `_noUsage:true`，**先取纯相关性的 rank/RRF**（`score` 原始 RRF），最终 `eff = rrfScore × multiplier` 排序；usage 不会在通道排序和最终融合里被算两遍。RRF `score` 原始值保留。
- **硬过滤优先**：usage 不参与 `isCurrentRow`/`status:'all'`/project/level/days 过滤；被取代/被反驳/过期永远不因正 usage 复活；`status:'all'` 中 non-current 组仍在 current 组之后（即使 usage 高）。`usage_bad` 只让现行条乘子最低 0.9，不能把高相关条压到明显低相关条之后（±10% 有界）。
- 输出：`usageScore` 为四舍五入 4 位；`usageAdjustedScore` 4 位；无 usage（或 `_noUsage`）不附 usage 字段，保证旧结果字段兼容；`stats()` 计数 `usage` 供只读观察。
- **局限**：无真实行为数据验证这些权重/m0/半衰期；当前只是工程默认 + 合成回放；`source/evidence` 只做字符串规则校验，**不 cryptographic 验证**（调用方若伪造 `verifier`+evidence 仍可刷，真实接入需由 verifier/宿主签发结果或独立审计）；`memory-hit`、`memory-dream`、`memory_evidence` 重生成不消费 usage；`recordUsage` 允许直接写 `replaced/refuted` 仅用于库/测试，工具不暴露。

### 10.5 测试 / 评测 / 守卫（实跑）

- `node --test test/honeykeep.test.mjs`：**22/22 pass**（P0 18 项 + P1 4 项：memory_usage 迁移/自动 replaced/refuted/dedupe 不误记；cited 去重/outcome 无外部来源拒收/正信号 20 条封顶；近并列 feedback 翻转+乘子界+不复活 expired+大相关差距不反转；memory_feedback 工具与 search/read usage 字段）。注意旧插件注册断言由"6 工具"改为"7 工具（含 memory_feedback）"。
- `node --test`：**23/23 pass**（22 单元 + `live-copy-drill` 无参空跑）。
- **31 题门禁（P1 后、usage 表为空）**：只读备份临时副本重跑，报告 `default-workspace/tmp/honeykeep-mem-audit/baseline-report-after-p1.json`（同时复制为 `behavior-gate-report.json`）。指标与 P0b 完全一致：

| mode | hit@1 | hit@5 | 错引 top1 | forbidden | scopeLeak | noAnswerFP | 延迟 first/p50/p95 (ms) | 门禁 |
|---|---|---|---|---|---|---|---|---|
| keyword | 0.72 (18/25) | 0.80 (20/25) | 0.20 (5/25) | 0/9 | 0 | 0/6 | 326.8 / 110.5 / 133.0 | **PASS**（压线） |
| hybrid | 0.88 (22/25) | 0.88 (22/25) | 0.04 (1/25) | 0/9 | 0 | 0/6 | 654.5 / 297.9 / 342.2 | **PASS** |
| semantic | 0.88 (22/25) | 1.00 (25/25) | 0.12 (3/25) | 0/9 | 0 | 0/6 | 171.3 / 172.7 / 194.2 | **PASS** |

  - runner `liveUnchanged=true`；跑前跑后活库 `7cffb564…`（8512/25555）、向量 `78961607…` 相等；活库 schema 仍 **5 表（无 memory_usage）**，临时副本上迁移后才带 usage 表。**没有向生产写 usage 行**。
  - 语义 usage 代码路径在临时副本上单独探针（`probe-sem-usage.mjs`，env 钉 temp）：给 ph-01 正确条记 1 条 `outcome_good` 后，下一轮 semantic top5 中该条 `usageScore=0.1667`、其余 0，原 `semanticScore=0.641` 保留；usage 表 1 行在临时库。
- **行为级合成回放**（`scripts/memory-behavior-eval.mjs`，报告 `default-workspace/tmp/honeykeep-mem-audit/behavior-replay-report.json`，stdout `behavior-replay-stdout.txt`）：**不是真人任务验收**：仅 2 条合成记忆（同关键词/标题、B 较新）+ 1 条训练查询 + 4 条同义 holdout 查询，keyword 模式（hybrid 在无 embed 临时环境退化为 keyword 参考）。先检索 → 在训练查询选对 A → 记 1 条 `cited` + 3 条外部 verifier `outcome_good` → 再检索同义 holdout：

| 指标（4 holdout） | before | after | delta |
|---|---|---|---|
| keyword NDCG@5 | 0.6309 | 1.0000 | +0.3691 |
| keyword MRR@5 | 0.5000 | 1.0000 | +0.5000 |
| keyword precision@1 / top1命中 | 0 / 0 | 1 / 1 | +1 / +1 |
| keyword top5 hit | 1.0 | 1.0 | 0 |
| hybrid（keyword 退化）NDCG@5 / MRR / prec@1 | 0.6309 / 0.5 / 0 | 1.0 / 1 / 1 | 同 keyword |

  - 反馈后 A 的 `{score:0.3611, multiplier:1.0361, count:4}`；脚本断言 `checks` 全 true、`pass:true`、退出 0。该数字是合成机制验证（A/B 原始相关度完全并列，反馈只改并列序），**不能**当作真实任务/线上行为收益；没有随机对照、没有真实用户样本、没有泛化到未见主题的测试。
  - 回放与 gate 报告分别在 `tmp/honeykeep-mem-audit/behavior-replay-report.json` 与 `behavior-gate-report.json`；`baseline-report-after-p1.json` 与 `baseline-report-after-p0b.json` 指标一致。

### 10.6 未做 / 边界（P1）

- 未在活库应用 `memory_usage` DDL（新代码下次重启/打开时才建）；未重启；未给真实记忆记任何反馈；生产库实测仍为迁移后 5 表，尚无 `memory_usage`。
- 未做真实行为级验收（只在合成 A/B/4 查询上回放）；未用真实 31 题做"给正反馈后 NDCG"（因为 25 可答题目标各不相同，反馈只轻微影响同主题查询，且不应在测试集上自证）；无独立标注者、无 holdout 收集、无真人任务结果。
- `source/evidence` 仅是枚举+非空规则；没有 verifier 签名/任务系统凭据绑定；没有 rate-limit 之外的来源层信誉；没有防止调用方伪造外部证据的真实边界（接入真实 verifier 时需签名/来源校验）。
- `memory_feedback` 为第 7 个工具：同时依赖"恰好 6 工具"的旧 workspace 判据需更新（`checks/memory-tools.check.mjs` 等不在本轮可改范围，未动）；旧 6 工具的参数/返回保持兼容。
- `memory-hit` 注入、`memory-dream`、`provenance/evidence` 重生成仍不消费 usage；`recordUsage` 是单人本地信任模型；no multi-user isolation。
