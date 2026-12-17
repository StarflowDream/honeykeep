# 蜜藏 Honeykeep

自有的长期记忆库：SQLite 存储 + 关键词 / 语义向量 / 混合检索 + 写入查重合并 + 项目全景。
可作为 DSH（DeepSeek Harness）插件使用，也可单独当 CLI 用。

**代码与数据完全分离**：仓库只含源码/测试；数据库、向量缓存、嵌入模型运行时都在数据目录（默认 `~/.dsh/honeykeep`，可用 `HONEYKEEP_HOME` 改）。仓库不含任何个人记忆。

## 依赖

- Node.js ≥ 24（用内置 `node:sqlite`，无需 npm 依赖）
- 可选：语义检索需要本机有一份 transformers.js(bge-small-zh-v1.5 ONNX) 运行时（见下）

## 安装（DSH 插件）

1. 把本目录放到 `~/.dsh/plugins-src/dsh-honeykeep`（或任意路径）。
2. profile 的 `package.json`：`dependencies` 加 `"dsh-honeykeep": "file:<path>"`，`dsh.profile.bundles` 加 `"dsh-honeykeep"`。
3. 重启/重载后：工具 `memory_search` / `memory_read` / `memory_remember` / `memory_update` / `memory_archive` / `memory_project` / `memory_feedback` 可用（重名时自动退为 `ownmem_*`）。

## CLI 用法

```bash
node lib/memory.mjs stats
node lib/memory.mjs search "蓝色茶壶" [--level fact,lesson] [--project X] [--k 10] [--status active|archived|all]
node lib/memory.mjs search "换一种说法" --semantic --k 5
node lib/memory.mjs search "混合" --hybrid --k 5
node lib/memory.mjs remember --level fact --project 示范项目 --content "..." --keywords "a,b" [--importance 1] [--title ...] [--subcategory overview]
node lib/memory.mjs read <id>
node lib/memory.mjs update <id> [--content ...] [--status active|stale|archived] [--importance N] [--keywords "a,b"]
node lib/memory.mjs archive <id>
node lib/memory.mjs project <项目名> [--k 20] [--json]
node lib/memory.mjs list [--status active]
node lib/memory.mjs import <meow-memory.db>        # 可选：从旧 meow 记忆库一次性导入
```

`bin` 里也注册了 `honeykeep` 命令；Windows 下直接 `node lib/memory.mjs ...` 最省事。

## 数据与配置（都在代码之外）

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `HONEYKEEP_HOME` | `~/.dsh/honeykeep` | 数据根：`memory.db`、`memory-vec/vectors.json`、`memory-dream-report.md` |
| `HONEYKEEP_DB` / `MEMORY_DB` | `$HONEYKEEP_HOME/memory.db` | 直接指定 SQLite 文件（测试用） |
| `HONEYKEEP_VEC_DIR` / `MEMORY_VEC_DIR` | `$HONEYKEEP_HOME/memory-vec` | 向量缓存目录 |
| `HONEYKEEP_EMBED_DIR` / `MEOW_EMBED_DIR` | `$HONEYKEEP_HOME/embed-runtime` | transformers.js + bge-small-zh-v1.5 运行时目录（可选） |
| `DSH_HOME` | `~/.dsh` | DSH 根目录（插件日志在 `$DSH_HOME/state/honeykeep/register.log`） |

**语义检索（可选）**：把 `@huggingface/transformers`（v3，含 onnxruntime-node）安装到 `$HONEYKEEP_EMBED_DIR/node_modules`，并把 `Xenova/bge-small-zh-v1.5` 的 onnx 模型放到 `$HONEYKEEP_EMBED_DIR/models/Xenova/bge-small-zh-v1.5`；没有它时语义/混合检索自动退回只用关键词，不报错。模型与运行时体积较大，**不入库**。

## 记忆模型

- 七层 `level`：`soul, user, project, fact, lesson, topic, rules`
- 字段：`title / content / importance(1–4) / keywords[] / status(active|stale|archived) / project / subcategory / goal / corrected / replaced_by / refuted_by / last_verified_at / created_at / updated_at`
- 2026-12-17 P0 ②-④ 增量可空列：`provenance / scope / valid_until / review_by`（旧库开库幂等 ALTER，不重写旧行）；新表 `memory_evidence`（指针 + ≤240 字短摘录 + sha256）与 `memory_relations`（replaces/refutes/conflicts_with）。
- 2026-12-17 P1 使用反馈：新表 `memory_usage`（信号 `cited/outcome_good/outcome_bad/replaced/refuted`，权重由信号定；replaced/refuted 由 remember/update 自动记，cited/outcome 经 `memory_feedback` 或 `recordUsage` 记）；排序乘子 `1+0.10×usageScore`（∈[0.9,1.1]，60 天半衰，正信号单记忆 30 天最多 20 条），不复活非现行条；详见 `docs/MEMORY-UPGRADE.md` §10。
- `memory_events`：只追加的 `upsert / update / archive` 事件；update/archive 带 `before/after` 快照。
- 读取默认只取现行（active 且未过期、未被取代/反驳）；`status:'all'` 才带 `freshness/reviewDue` 标签并排后面；`review_by` 到期只提醒不失效；`stats()`/dream 给只读到期/复核候选计数。`memory_remember` 接受 `provenance/evidence/scope/valid_until/review_by/refutes/conflicts_with`；`memory_read` 返回分层元数据、证据指针与关系；详见 `docs/MEMORY-UPGRADE.md` §9。
- **写入查重合并（保守版）**：同 `level` 同 `project`、内容归一（空白折叠）后完全相同 → 复用旧 id，关键词并集，importance 取大，记 `update {from:'remember-dedupe'}`；不自动合并近重复（交给 dream 扫描报告）。
- `replaces`：写新条时把旧 id 归档并 `replaced_by` 指回新条。
- **memory_project**：给一个 project，active 条按 `project` 级 `overview → structure → decisions → ops → todo` 优先、再按 importance/updated_at 排出的只读全景。
- **dream-lite（`lib/memory-dream.mjs`）**：只读扫描「完全相同 / 语义近重复（需向量）/ 标签分布」，产报告；不改库不删条。

## 测试

```bash
node --test                      # 自动发现：22 项单元测试 + live-copy-drill 无参空跑
node --test test/honeykeep.test.mjs
```

测试只用临时 `HONEYKEEP_HOME`（空库），不碰 `~/.dsh/honeykeep`；覆盖：空目录初始化、CRUD、写入查重合并、不同项目/层级不合并、replaces、update/archive、memory_project、memory-hit、dream 扫描不崩、插件注册 7 工具（含 `memory_feedback`）、迁移/证据/时效/关系事务/乐观锁、usage 反馈闭环与有界排序。
注意：宿主若已导出 `HONEYKEEP_DB` / `HONEYKEEP_VEC_DIR` / `HONEYKEEP_EMBED_DIR`，只设 `HONEYKEEP_HOME` 不够（`HONEYKEEP_DB > MEMORY_DB > HONEYKEEP_HOME`）；本测试已在 import 前把全部别名钉到临时目录（2026-12-17）。

### 记忆升级审计与固定评测基线

见 [docs/MEMORY-UPGRADE.md](docs/MEMORY-UPGRADE.md)：逐条差距表、最小增量设计（证据分层/时效复核/冲突取代/使用反馈）与真实快照基线。评测 runner 为 `scripts/memory-eval.mjs`（只读备份临时副本 + 临时向量/embed 副本 + 生产哈希守卫）；含真实查询文本的 `cases.json` 放临时/私有目录，不入本仓。

### live 数据副本兼容性 / 回滚演练

需要一个真实数据库路径（**不写死、不入仓**）；脚本用只读连接 + SQLite 在线备份把快照放到 `os.tmpdir()`，只对临时副本做写入/归档演练，最后校验源库 sha256/大小/mtime 未变，结束后清理临时目录。输出只含 schema 元数据、计数和 PASS/FAIL，不打印记忆正文。

```bash
node test/live-copy-drill.mjs --source <path-to-memory.db> [--live-module <path-to-old-memory.mjs>]
```

切换步骤、差异清单、风险、备份/回滚/验收命令见 [docs/LIVE-CUTOVER.md](docs/LIVE-CUTOVER.md)。该方案只是文档与副本演练，脚本不会修改源库或执行切换。

## 已知限制 / 未验证

- 语义/混合检索只在作者机器上验证过（bge-small-zh-v1.5，冷 2.5s / 暖 0.7s）；**干净环境的语义路径没有端到端跑过**（需要先装可选运行时）。关键词/结构/插件层在临时 HOME 下过了 node:test。
- `dsh.compatibility` 里只标了 `0.3.0-rc.1`；别的 DSH 版本未验证。
- 从 meow 导入（`import`）是过渡功能，依赖旧 meow SQLite 七表结构。
- 语义检索只覆盖 active 条；向量文件 16MB 量级，不入库。
- 没有认证/多人隔离/并发写锁：单人本地工具。

## 许可

MIT（见 `LICENSE`）。设计来源：自己的需求与实验；早期数据模型参考了 meow-memory 的七层记忆（未包含其代码）。
