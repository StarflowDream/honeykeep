# Honeykeep 活库兼容 / 切换方案（LIVE-CUTOVER）

> 状态：**方案 + 已执行的副本演练；没有执行切换**。日期：2026-12-17。
> 本轮没有改 `default-workspace/self/`、`C:\Users\gjh\.dsh\`、活插件、profile 或活库，也没有重启桌面端；只在本仓新增测试/文档，并把活库经只读连接备份到 `os.tmpdir()` 的临时目录做演练，结束后清理。

## 0. 结论先行

1. **不是数据迁移题**：clean `lib/memory.mjs` 与 live `self/memory.mjs` 的 10 个导出、函数签名完全相同；函数体只有 `rememberMemory` 一处差异（新行 `source_session` 默认值从 `self/memory.mjs` 变成 `honeykeep`）。两边的建表 DDL 也相同。2026-12-17 的 live 快照（8510 条记忆 / 25553 条事件，`integrity_check=ok`）用 clean 代码读、查、写、归档全部通过；**不需要改表、不需要数据转换**。
2. **真正的风险在路径与调用方**：
   - clean 默认数据目录从 `self/` 变成 `~/.dsh/honeykeep`，向量缓存与嵌入运行时也换了默认位置；运行时缺失时语义检索会**静默退化为纯关键词**，不报错。
   - `dsh-self-brief` 有一处**绕过 memory.mjs 直接只读 `self/memory.db`**（`memoryReinjectText`），只改库路径会漏掉它。
   - 当前**实际加载的 `dsh-memory-own` 是 profile `node_modules` 里的旧副本**（只注册 5 个工具），不是 `plugins-src` 里那份（6 个工具，含 `memory_project`）；只改 `plugins-src` 不会立刻生效。
   - `DEFAULT_DB`、`VEC_DIR`、`EMBED_MODULE` 都是模块加载时求值的常量；ESM static import / re-export 会先求值被导入模块。**env 必须在 import clean 模块之前由进程级设置好**，运行中再改 env 无效；改动文件后必须重启宿主（ESM 缓存）。
3. 建议路线：**保留 `dsh-memory-own` 插件壳（profile 不动），把 `self/memory.mjs` 变成薄兼容壳并指向 clean 模块；数据整体搬到 `C:\Users\gjh\.dsh\honeykeep`；补掉 `dsh-self-brief` 的直读。** 这样不需要新增 bundle，不碰版本闸。换成 clean `dsh-honeykeep` 插件作为可选第二步（见 §6.4）。

## 1. 调用方核对（实际 grep 结果，不是猜测）

| 文件 | 与 memory 的关系 | 切换影响 |
|---|---|---|
| 活插件 `C:\Users\gjh\.dsh\plugins-src\dsh-memory-own\lib\index.js:7` | 静态 `import ... from 'file:///D:/Documents/deepseek-harness/default-workspace/self/memory.mjs'`；注册 `memory_search/read/remember/update/archive[/project]` | 走 `self/memory.mjs` 兼容壳即可无感改道 |
| **实际加载的副本** `C:\Users\gjh\.dsh\profiles\desktop\node_modules\dsh-memory-own\lib\index.js:7` | 与 `plugins-src` 不同：**没有 `memoryProject`，只注册 5 个工具**（`$DSH_HOME\state\memory-own\register.log` 最近一行 `2026-12-17T01:27:40.897Z` 也只列了 5 个） | 改 `plugins-src` 不够；要改/同步的是 profile 里的副本（或走可选路线换成 `dsh-honeykeep`） |
| `C:\Users\gjh\.dsh\plugins-src\dsh-self-brief\lib\index.js:407` | `memoryReinjectText()` 用 `new DatabaseSync('D:/.../self/memory.db', { readOnly: true })` **硬编码直读旧库**，用于压缩后重注读/写过的原文 | **必须改**（两份：plugins-src 与 profile node_modules 当前内容相同） |
| 同上 `:455` | 动态 `await import('file:///D:/.../self/memory-hit.mjs')`，然后 `buildHit(ut, ...)` | `self/memory-hit.mjs` 会 import `./memory.mjs`；兼容壳落地后自动改道。动态 import 无 cache-bust，模块在进程内缓存，**改完要重启** |
| `D:\...\self\memory-hit.mjs:7,33,87` | import `./memory.mjs`；`loadMemories(opts.dbFile || process.env.DSH_MEMORY_HIT_DB)`；CLI 判据 `.endsWith('/self/memory-hit.mjs')` | 经兼容壳可用；注意 `DSH_MEMORY_HIT_DB` 优先级高于默认库，必须确认宿主 env 没设旧路径 |
| `D:\...\self\memory-dream.mjs:20,23-25` | import `./memory.mjs`；默认向量目录 `self/memory-vec`、报告写 `self/memory-dream-report.md` | DB 会随兼容壳走新库，但**向量/报告仍指旧目录**；cutover 时改成 clean `lib/memory-dream.mjs` 或改默认路径（§6.3） |
| `D:\...\self\brief.mjs` | **不接触 memory 模块/库**（`grep -i memory` 无匹配）；只读写 `anchor.md`、`trace.jsonl`、`last-seen.json` | 无需改 |
| `D:\...\self\inject-4cols.mjs` | **不接触 memory 模块/库**（无匹配）；它读 `journal.db`（经 `project/index.mjs`）和 `gaps.jsonl` | 无需改。lead 提到的 `self/brief`、`self/inject-4cols` 这里核对后不是记忆库调用方；真正调用的是宿主 `dsh-self-brief` 插件 |
| `D:\...\self\mirror\*.mjs`、`self\memory\drift.mjs` | 读 `.dsh-meow/memory.db`（更早的 meow 库） | 本次不涉及 |

> `dsh-self-brief` 里 `:310` 的反思提示按工具名前缀 `memory_` / `ownmem_` 判断；只要新插件仍注册这些名字就兼容。

## 2. clean 与 live 的真实差异

### 2.1 API：10 个导出，签名全同

`importMeow`, `loadMemories`, `searchMemories`, `rememberMemory`, `memoryProject`, `updateMemory`, `stats`, `prepareMemoryVectors`, `searchMemoriesSemantic`, `searchMemoriesHybrid`。

用 `test/live-copy-drill.mjs --live-module self/memory.mjs` 实跑：导出名 10/10 相同，签名 10/10 相同，函数体仅 `rememberMemory` 不同。

### 2.2 源码差异（live `self/memory.mjs` 324 行 vs clean `lib/memory.mjs` 328 行）

| 项 | live `self/memory.mjs` | clean `lib/memory.mjs` | 影响 |
|---|---|---|---|
| 默认库路径 | `MEMORY_DB \|\| path.join(HERE,'memory.db')`（:22） | `HONEYKEEP_DB \|\| MEMORY_DB \|\| path.join(HONEYKEEP_HOME,'memory.db')`，`HONEYKEEP_HOME` 默认 `~/.dsh/honeykeep`（:25-26） | 默认目录搬家；`HONEYKEEP_DB` 优先级最高；旧 `MEMORY_DB` 仍会生效 |
| 写入的默认 `source_session` | `'self/memory.mjs'`（:144） | `'honeykeep'`（:148） | `rememberTool` 显式传 `'dsh-memory-own'`，插件写入不受影响；CLI 直接 remember 会产生不同的来源标签 |
| 向量目录 | `MEMORY_VEC_DIR \|\| HERE/memory-vec`（:230） | `HONEYKEEP_VEC_DIR \|\| MEMORY_VEC_DIR \|\| HONEYKEEP_HOME/memory-vec`（:234） | 要复制 `self/memory-vec` → `~/.dsh/honeykeep/memory-vec`，或设 env |
| embed 模块 / 运行时 | 加载 `../tools/meow/embed-3ch.mjs`，运行时默认 `tools/meow/embed-runtime`（经 `MEOW_EMBED_DIR` 可改） | 加载同仓 `lib/embed-3ch.mjs`，运行时默认 `~/.dsh/honeykeep/embed-runtime`（`HONEYKEEP_EMBED_DIR` 优先） | 运行时没搬过去时 `embedRuntimePresent()=false`，语义/混合静默退化为关键词 |

### 2.3 辅助模块（与 live 对照）

- `lib/memory-hit.mjs`：逻辑相同，只改提示文案里的 CLI 路径和 CLI 入口判定（`/memory-hit.mjs`）。
- `lib/memory-dream.mjs`：逻辑相同；默认向量/报告输出改到 `HONEYKEEP_HOME`。
- `lib/embed-3ch.mjs`：逻辑相同；`RUNTIME_DIR` 默认改到 `HONEYKEEP_HOME/embed-runtime`（`HONEYKEEP_EMBED_DIR ?? MEOW_EMBED_DIR ?? ...`）。
- `lib/index.js`（相对 live `plugins-src` 版）：改相对 import `./memory.mjs`、`name='dsh-honeykeep'`、日志 `$DSH_HOME/state/honeykeep/register.log`；其余工具定义相同（含 `memory_project`）。**与 profile 实际加载的旧副本相比多 `memory_project`**。

### 2.4 schema 与 live 数据快照

`node:sqlite` 只读连接 + 在线 `backup()` 到临时目录后核对：

- 快照：**memories=8510，memory_events=25553**；状态 `active:5883, archived:2451, stale:176`；`keywords` JSON 无法解析的行 0 条（2026-12-17 09:55 左右；活库会继续变，切换前须在最终快照上重跑）。
- `memories` 18 列、`memory_events` 5 列，逐列类型/非空/默认值/主键与 clean 模块新建的参考库完全一致；表 SQL（折叠空白后）一致；无额外表、索引、触发器、视图；`PRAGMA integrity_check=ok`；无 `-wal/-shm/-journal` 伴随文件，`journal_mode=delete`。
- 结论：**clean 模块可以直接打开 live 数据库**；`CREATE TABLE IF NOT EXISTS` 不会改已有表结构（只读阶段结束副本字节哈希不变，已测）。

### 2.5 运行环境现状

- `C:\Users\gjh\.dsh\honeykeep\` **尚不存在**；`C:\Users\gjh\.dsh\plugins-src\dsh-honeykeep` 与 profile 的 `node_modules\dsh-honeykeep` 也不存在；`dsh-honeykeep` 不在 `profiles\desktop\package.json` 的 `bundle` 列表里。
- profile 当前启用的记忆插件是 `dsh-memory-own`（bundles 里有 `dsh-memory-own`、`dsh-self-brief`，无 `meow-memory` bundle）。
- 已安装 exe 的 `FileVersion=0.3.0-rc.3`；clean 包 `package.json` 的 `dsh.compatibility.dshReleases` 只声明 `0.3.0-rc.1`（`dsh-memory-own` 同样只声明 rc.1，但当前被加载）。走新增 bundle 路线前必须先做 dump-config 预检，别假设版本闸一定放行。
- 向量缓存 `self\memory-vec\vectors.json` 16,476,050 字节；live 嵌入运行时 `tools\meow\embed-runtime` 约 581 MB / 3153 个文件。复制运行时是最大的一笔 I/O，也可以用 `HONEYKEEP_EMBED_DIR` 临时指回旧目录。

## 3. 风险清单

| 级别 | 风险 | 规避/验收 |
|---|---|---|
| 高 | 语义通道静默丢失（运行时默认位置变了，失败返回空数组） | 复制 `embed-runtime`（或设 `HONEYKEEP_EMBED_DIR`）；验收断言 `embedRuntimePresent()=true` 且语义查询 `hits>0`；不能只看“没报错” |
| 高 | `dsh-self-brief` 直读旧库 `:407` → 切换后压缩重注读的是旧数据或空 | 两份 `index.js` 都改成新库路径（§6.3）；验收 grep 无 `self/memory.db` 直读 |
| 高 | 双写/分裂：旧 `self/memory.db` 与新 `~/.dsh/honeykeep/memory.db` 同时被不同进程写 | 切换窗口只允许一个写入方；不要同时启用新旧插件写不同库；停宿主后再复制最终快照；旧库保留但不写 |
| 高 | ESM 缓存 + 模块加载时冻结的 `DEFAULT_DB/VEC_DIR/EMBED_MODULE` | env 在 import 前设好；兼容壳用 top-level `await import()`，不能用 static re-export；改文件/插件/profile 后重启宿主；测试在子进程里设 env |
| 中 | 已安装插件副本与 `plugins-src` 不同步（5 vs 6 个工具） | 以 `profiles\desktop\node_modules\dsh-memory-own\lib\index.js` 为准；要 `memory_project` 就显式同步安装副本（先备份）并核对哈希 |
| 中 | 旧 env 覆盖：`MEMORY_DB`、`MEMORY_VEC_DIR`、`MEOW_EMBED_DIR`、`HONEYKEEP_*`、`DSH_MEMORY_HIT_DB` 会把新代码导回旧库/旧测试库 | 切换前审计宿主/用户/机器环境变量；进程环境（当前 shell）只看到 `DSH_HOME`，没有内存相关覆盖；仍要审计桌面宿主启动环境。测试用临时库时继续显式传 env |
| 中 | 在活库运行中直接 `Copy-Item` 可能拿到不一致文件 | 用只读连接 + `node:sqlite` `backup()` 生成快照（演练脚本已用）；正式切换前停宿主再取最终快照 |
| 中 | 回滚后新库里的新写入丢失 | 旧库全程不动；回滚前先备份新库到 `$BK`；不做自动合并（未实现/未验证）。验收通过前把切换视为可回滚窗口 |
| 中 | 新增 `dsh-honeykeep` bundle 的版本闸 / dump-config 跳过 | 若走可选路线，按 `safe-plugin-install` 做影子 profile dump-config，确认出现 `# == dsh-honeykeep`；必要时评估兼容声明/豁免，别静默跳过 |
| 低 | clean 插件工具描述仍写 `self/memory.db` | 只是文案；可在后续把描述改成 `~/.dsh/honeykeep/memory.db`，不影响功能 |
| 低 | `HERE` 用 `new URL(import.meta.url).pathname`，路径含空格会变成 `%20`；嵌入模块 URL 用字符串拼接 | 当前仓路径无空格；保持仓库路径不含空格即可 |
| 低 | 单人本地工具无 `busy_timeout`/WAL、无写锁 | 和 live 一样；切换期间停宿主，避免并发写 |

## 4. 可复跑演练：`test/live-copy-drill.mjs`

```powershell
# 在 honeykeep 仓根目录运行；不写死任何私人路径，--source 必填
node test/live-copy-drill.mjs `
  --source 'D:\Documents\deepseek-harness\default-workspace\self\memory.db' `
  --live-module 'D:\Documents\deepseek-harness\default-workspace\self\memory.mjs'
```

脚本做的事（全部在 `os.tmpdir()\honeykeep-live-drill-*` 里，`finally` 清理）：

1. 以 `DatabaseSync(SOURCE,{readOnly:true})` 打开源库，`backup()` 到临时快照；记录源库 sha256 / 大小 / mtime 及 `-wal/-shm/-journal` 状态。
2. 设置 `HONEYKEEP_HOME/HONEYKEEP_DB/HONEYKEEP_VEC_DIR/HONEYKEEP_EMBED_DIR` 以及所有旧变量（`MEMORY_DB`、`MEMORY_VEC_DIR`、`MEOW_EMBED_DIR`、`DSH_MEMORY_HIT_DB`）指向临时目录/副本，**之后**才 `import('../lib/memory.mjs')`。
3. 可选 `--live-module`：比较导出名、签名、函数体差异（不调用 live 函数）。
4. 用 clean 模块在临时目录生成参考库，逐表逐列比对 schema；`integrity_check`；原始计数。
5. 只读检索：`loadMemories`、`searchMemories`（探针取自已存在关键词、只在内存中使用、不打印）、`memoryProject`（项目名不打印）、`memory-hit.buildHit(opts.dbFile=copy)`；语义入口在无运行时临时环境中不崩溃（返回空数组，不当作语义验收）。只读调用后副本字节哈希须不变。
6. 写临时副本：新建一条带随机标记的 drill 记忆 → 计数 `memories+1, events+1`；写同内容（前后加空白）→ 去重复用同一 id、`memories` 不变、`events+1`、importance 取大、keywords 并集；`updateMemory` 归档 → `memories` 不变、`events+1`、默认 active 搜不到、`status:'all'` 搜得到。
7. 最后重新计算**源库** sha256/大小/mtime 与 sidecar 状态，必须与开始一致；副本写入前后哈希变化证明只写到了副本。

**实际结果（2026-12-17，活库快照 8510 / 25553）：`RESULT: PASS (38 checks)`**；无参数时只打印用法并退出 0（`node --test` 自动发现它时不会误跑）；`node --test` 下原有 9 项 + 该脚本 = 10 pass，`node test/honeykeep.test.mjs` 为 9 pass。脚本不打印任何正文/标题/关键词/项目名/id；测试输出仅聚合计数。

**“回滚=不触碰原库”**：演练本身从不恢复/覆盖任何东西——源库从头到尾只读，写入只发生在临时副本，临时目录恢复前已被删掉；因此这次演练的“回滚”就是**原库未被修改**（指纹校验）。正式切换的回滚见 §7。

## 5. 切换目标态（推荐路线）

```text
代码（唯一实现）: D:\Documents\deepseek-harness\dsh-own\honeykeep\lib\*.mjs
数据（唯一库）  : C:\Users\gjh\.dsh\honeykeep\
                    memory.db
                    memory-vec\vectors.json
                    embed-runtime\...（语义可选，但要有，否则静默降级）
旧路径          : default-workspace\self\memory.mjs  → 薄兼容壳（导出同一组函数）
                  default-workspace\self\memory.db   → 只读备份/不再被任何活代码写
插件壳          : 仍用 profile 的 dsh-memory-own（profile 不改）；可选再换成 dsh-honeykeep
```

### 5.1 阶段 1（可选但推荐）：只换实现，不换数据

先让 `self/memory.mjs` 指向 clean 模块但显式把三个默认路径设回旧位置：`self/memory.db`、`self/memory-vec`、`tools/meow/embed-runtime`。这样所有调用方已经跑 clean 代码，数据仍在原处；重启 DSH 后做一次只读 smoke（用模块脚本调 stats、检索、memory_project——当前装着的旧插件副本还没有 `memory_project` 工具），确认 wrapper/ESM 行为正常。回滚 = 恢复单个 `self/memory.mjs` 备份并重启。

### 5.2 阶段 2：数据搬家 + 调用方改道

前置：先跑演练脚本（§4）；确认 `C:\Users\gjh\.dsh\honeykeep` 尚不存在或为空；确认没有正在进行的会话（最好完全退出 DSH）；审计宿主 env 没有旧 `MEMORY_DB`/`DSH_MEMORY_HIT_DB`/`MEMORY_VEC_DIR` 等覆盖（当前 shell 没有）。

1. **完全退出 DSH**（profile / plugin / `node_modules` 属于宿主；也避免复制中又有写入）。
2. **备份**所有要碰的文件到仓外目录（命令见 §7.1；备份目录不要放进 honeykeep git 仓）。
3. 建立新家并复制数据：
   - `memory.db` → `C:\Users\gjh\.dsh\honeykeep\memory.db`（停宿主后可直接 `Copy-Item`；或继续用只读 `backup()` 写目标路径）。
   - `self\memory-vec\vectors.json` → `C:\Users\gjh\.dsh\honeykeep\memory-vec\vectors.json`。
   - `tools\meow\embed-runtime\` → `C:\Users\gjh\.dsh\honeykeep\embed-runtime\`（约 581 MB / 3153 文件；不想复制可先设 `HONEYKEEP_EMBED_DIR` 指旧目录，但长期仍应搬）。复制完核对 `embedRuntimePresent()=true`。
4. **`self/memory.mjs` 换成兼容壳（新家路径）**，代码见 §5.3；先备份原文件。
5. **改 `dsh-self-brief` 的直读**（`plugins-src` 与 `profiles\desktop\node_modules` 两份都改，代码见 §5.4）。这是本轮核对出的唯一必须改的活插件硬编码旧库。
6. **迁移手动调用方**：`self/memory-dream.mjs` 的向量/报告默认路径改成新家，或直接把 dream 调用改为 clean `honeykeep/lib/memory-dream.mjs`；`self/memory-hit.mjs` 可保持原样（它 `import './memory.mjs'` → 兼容壳）。若宿主 env 有 `DSH_MEMORY_HIT_DB`，清掉。
7. 可选：同步 profile 里的 `dsh-memory-own` 副本到 `plugins-src` 版本（多出 `memory_project`，需备份并核对文件哈希）；或者走 §6 换成 `dsh-honeykeep`。不做这一步，现有 5 个工具也照常工作。
8. 启动 DSH，按 §7.3 验收。

### 5.3 `self/memory.mjs` 薄兼容壳（最终态；本轮只写进文档，未落盘到 self）

```js
#!/usr/bin/env node
// self/memory.mjs — 过渡兼容壳。真正实现：honeykeep/lib/memory.mjs
// 关键：DEFAULT_DB / VEC_DIR / EMBED_MODULE 是 clean 模块加载时冻结的常量，
// 所以必须“先设 env，再动态 import”；不能用 `export ... from '.../memory.mjs'`（静态 re-export 会先求值被导入模块）。
import path from 'node:path'
import os from 'node:os'

const NEW_HOME = process.env.HONEYKEEP_HOME || path.join(os.homedir(), '.dsh', 'honeykeep')

// 显式 HONEYKEEP_DB/MEMORY_DB 仍优先（测试用临时库的既有约定）；
// 没有显式覆盖时钉到新家，避免继承来的旧 MEMORY_DB 把库带回 self/。
if (!process.env.HONEYKEEP_DB && !process.env.MEMORY_DB) {
  process.env.HONEYKEEP_DB = path.join(NEW_HOME, 'memory.db')
}
if (!process.env.HONEYKEEP_VEC_DIR && !process.env.MEMORY_VEC_DIR) {
  process.env.HONEYKEEP_VEC_DIR = path.join(NEW_HOME, 'memory-vec')
}
if (!process.env.HONEYKEEP_EMBED_DIR && !process.env.MEOW_EMBED_DIR) {
  process.env.HONEYKEEP_EMBED_DIR = path.join(NEW_HOME, 'embed-runtime')
}

const m = await import('file:///D:/Documents/deepseek-harness/dsh-own/honeykeep/lib/memory.mjs')

export const {
  importMeow, loadMemories, searchMemories, rememberMemory, memoryProject,
  updateMemory, stats, prepareMemoryVectors, searchMemoriesSemantic, searchMemoriesHybrid,
} = m
```

- **阶段 1 的旧路径版本**：把上面三个 “没有覆盖就设默认” 的值改成 `D:/Documents/deepseek-harness/default-workspace/self/memory.db`、`.../self/memory-vec`、`.../tools/meow/embed-runtime`；其余不变。
- **ESM 语义**：`export const { ... } = m` 是 top-level await 的动态导入结果，Node ≥ 24 可用；静态 import 本壳的 `dsh-memory-own` 会等待壳求值完。**若同一 Node 进程里别的模块先直接 import 过 clean 模块**（比如已装 `dsh-honeykeep` 插件），clean 模块早已按第一次 import 时的 env 冻结；本壳再改 env 不会改变那一次已求值的常量（若两次路径相同则无碍，若不规则需保证宿主 env 一开始就正确）。**任何文件/env 改动后重启 DSH**；测试要新起子进程。
- **CLI 说明**：本壳只保留模块导出，不复制 clean 模块的 CLI 分支（clean 模块用 `import.meta.url === process.argv[1]` 判定 CLI 入口，经壳调用时不会触发）。命令行请直接在 honeykeep 仓根用 `node lib/memory.mjs stats|search|...`（在 default-workspace 下是 `node ..\dsh-own\honeykeep\lib\memory.mjs stats`），或 `node --input-type=module -e "const m=await import('./self/memory.mjs'); ..."`。
- **测试保护**：`HONEYKEEP_DB` 或 `MEMORY_DB` 已设时不要覆盖，否则旧判据脚本把 `MEMORY_DB` 指向临时库时会意外写到生产新家。反过来，生产切换前必须确认宿主 env 没有这些变量。

### 5.4 `dsh-self-brief` 最小补丁（两份副本都要）

在 `lib/index.js` 顶部 `const requireCJS = createRequire(import.meta.url)` 后加：

```js
const nodePath = requireCJS('node:path')
const nodeOs = requireCJS('node:os')
function memoryDbPath() {
  return process.env.HONEYKEEP_DB || process.env.MEMORY_DB ||
    nodePath.join(process.env.HONEYKEEP_HOME || nodePath.join(nodeOs.homedir(), '.dsh', 'honeykeep'), 'memory.db')
}
```

把 `memoryReinjectText()` 里这一行（当前 :407）：

```js
const db = new DatabaseSync('D:/Documents/deepseek-harness/default-workspace/self/memory.db', { readOnly: true })
```

改成：

```js
const db = new DatabaseSync(memoryDbPath(), { readOnly: true })
```

`:455` 的 `self/memory-hit.mjs` 动态 import **可以不改**（它 import `./memory.mjs` → 兼容壳 → clean 模块）；若以后要去掉兼容壳，再把它改为 `honeykeep/lib/memory-hit.mjs`。修改文件后必须重启宿主。

### 5.5 关于 `self/brief` / `inject-4cols`

它们不是记忆库调用方，本切换不需要动：`brief.mjs` 只碰 anchor/trace/last-seen；`inject-4cols.mjs` 只碰 `journal.db`/`gaps.jsonl`。不要为了“统一”去改它们，避免扩大回滚面。

## 6. 可选：把插件壳也换成 `dsh-honeykeep`

不是首选（首选保留 `dsh-memory-own` 壳，少动 profile）。若要做：

1. 备份 `profiles\desktop\package.json` 和现有 `node_modules\dsh-memory-own`。
2. 把 clean 包落位到 `C:\Users\gjh\.dsh\profiles\desktop\node_modules\dsh-honeykeep\`（按 `safe-plugin-install`：手工落位，不要 `pnpm add` 重解整棵树）；**注意** `lib/index.js` 用相对 `./memory.mjs`，实际加载的是落位目录里的那份，不是仓里的；之后仓更新要重新同步（或评估用 junction，但要另验）。
3. `package.json`：`dependencies` 加 `"dsh-honeykeep": "file:D:/Documents/deepseek-harness/dsh-own/honeykeep"`；`bundles` 追加 `"dsh-honeykeep"`，并**移除 `"dsh-memory-own"`**（否则两个插件都注册 `memory_*`，第二个会退成 `ownmem_*`，且工具面混乱）。不要同时留两个写入壳。
4. profile package.json 的改动是启动时读的，改前必须完全退出 DSH；用影子 profile 做 `dump-config`，确认输出里有 `# == dsh-honeykeep`（否则查 `dsh.compatibility`：本包目前只声明 `0.3.0-rc.1`，宿主实测 `0.3.0-rc.3`；必要时按 `safe-plugin-install` 评估/补兼容声明或豁免）。
5. 启动后看 `C:\Users\gjh\.dsh\state\honeykeep\register.log` 应出现 `registered: memory_search, memory_read, memory_remember, memory_update, memory_archive, memory_project`，工具列表有 `memory_project` 且没有冲突的 `ownmem_*`。
6. 回滚：恢复 `package.json` 备份 + 删除 `node_modules\dsh-honeykeep`（或恢复旧副本）+ 重启；旧 `dsh-memory-own` 仍在依赖里即可回来。

## 7. 备份、回滚、验收命令（供真正执行切换时用；本轮未执行）

### 7.1 备份（示例变量，按实际时间取名；目录在仓外）

```powershell
$ts = Get-Date -Format 'yyyyMMdd-HHmmss'
$BK = "D:\Documents\deepseek-harness\default-workspace\_backup\honeykeep-cutover-$ts"
New-Item -ItemType Directory -Force -Path $BK | Out-Null

Copy-Item 'D:\Documents\deepseek-harness\default-workspace\self\memory.mjs' "$BK\self-memory.mjs"
Copy-Item 'D:\Documents\deepseek-harness\default-workspace\self\memory.db' "$BK\self-memory.db"
Copy-Item 'D:\Documents\deepseek-harness\default-workspace\self\memory-hit.mjs' "$BK\self-memory-hit.mjs"
Copy-Item 'D:\Documents\deepseek-harness\default-workspace\self\memory-dream.mjs' "$BK\self-memory-dream.mjs"
Copy-Item 'D:\Documents\deepseek-harness\default-workspace\self\memory-vec\vectors.json' "$BK\vectors.json"

Copy-Item 'C:\Users\gjh\.dsh\plugins-src\dsh-self-brief\lib\index.js' "$BK\dsh-self-brief.plugins-src.index.js"
Copy-Item 'C:\Users\gjh\.dsh\profiles\desktop\node_modules\dsh-self-brief\lib\index.js' "$BK\dsh-self-brief.installed.index.js"
Copy-Item 'C:\Users\gjh\.dsh\profiles\desktop\package.json' "$BK\profile-package.json"
Copy-Item 'C:\Users\gjh\.dsh\profiles\desktop\compatibility.json' "$BK\compatibility.json"
Copy-Item 'C:\Users\gjh\.dsh\plugins-src\dsh-memory-own\lib\index.js' "$BK\dsh-memory-own.plugins-src.index.js"
Copy-Item 'C:\Users\gjh\.dsh\profiles\desktop\node_modules\dsh-memory-own\lib\index.js' "$BK\dsh-memory-own.installed.index.js"

Get-FileHash -Algorithm SHA256 "$BK\self-memory.db" | Format-List
```

切换前请停 DSH 再复制 `memory.db` 最终快照；如果存在 `memory.db-wal/-shm`，不要只拷主文件，先确认宿主已退出/用 `backup()`。

### 7.2 新家准备命令示例

```powershell
New-Item -ItemType Directory -Force -Path 'C:\Users\gjh\.dsh\honeykeep\memory-vec' | Out-Null
Copy-Item 'D:\Documents\deepseek-harness\default-workspace\self\memory.db' 'C:\Users\gjh\.dsh\honeykeep\memory.db'
Copy-Item 'D:\Documents\deepseek-harness\default-workspace\self\memory-vec\vectors.json' 'C:\Users\gjh\.dsh\honeykeep\memory-vec\vectors.json'
robocopy 'D:\Documents\deepseek-harness\default-workspace\tools\meow\embed-runtime' 'C:\Users\gjh\.dsh\honeykeep\embed-runtime' /E /NFL /NDL /NJH /NJS /NP
# robocopy 退出码 0-7 表示成功；8 以上才是失败
```

### 7.3 验收命令（只读/计数，不打印记忆内容）

```powershell
cd D:\Documents\deepseek-harness\dsh-own\honeykeep

# 1) 原有单测 + 新副本演练（换新家后的库也应 PASS）
node --test test/honeykeep.test.mjs
node test/live-copy-drill.mjs --source 'C:\Users\gjh\.dsh\honeykeep\memory.db'

# 2) 新旧库计数应相等（复制后、任何新写入前）
node --input-type=module -e "import {DatabaseSync} from 'node:sqlite'; for (const f of process.argv.slice(1)) { const d=new DatabaseSync(f,{readOnly:true}); console.log(f, d.prepare('select count(*) c from memories').get().c, d.prepare('select count(*) c from memory_events').get().c); d.close() }" 'D:\Documents\deepseek-harness\default-workspace\self\memory.db' 'C:\Users\gjh\.dsh\honeykeep\memory.db'

# 3) 兼容壳在新进程里能加载、计数只打印数字（在 default-workspace 下跑）
cd D:\Documents\deepseek-harness\default-workspace
node --input-type=module -e "const m=await import('./self/memory.mjs'); const s=m.stats(); console.log('memories='+s.total+' events='+s.events)"

# 4) 语义运行时就位检查 + 语义检索条数（只打印数量；若 embedRuntimePresent=false，先修 runtime/env，语义不算通过）
$env:HONEYKEEP_HOME = 'C:\Users\gjh\.dsh\honeykeep'
node --input-type=module -e "import {pathToFileURL} from 'node:url'; const root='D:/Documents/deepseek-harness/dsh-own/honeykeep/lib/'; const e=await import(pathToFileURL(root+'embed-3ch.mjs').href); console.log('embedRuntimePresent='+e.embedRuntimePresent()); const m=await import(pathToFileURL(root+'memory.mjs').href); const r=await m.searchMemoriesSemantic('honeykeep semantic smoke',{k:3}); console.log('semanticHits='+r.length)"
Remove-Item Env:HONEYKEEP_HOME

# 5) 直读旧路径检查（应只在旧 self 文件/备份中出现；两份 dsh-self-brief 里不应再有）
Select-String -Path 'C:\Users\gjh\.dsh\plugins-src\dsh-self-brief\lib\index.js','C:\Users\gjh\.dsh\profiles\desktop\node_modules\dsh-self-brief\lib\index.js' -Pattern 'self/memory\.db'

# 6) 重启后：看注册日志（保留 dsh-memory-own 时）
Get-Content 'C:\Users\gjh\.dsh\state\memory-own\register.log' -Tail 3
# 若走可选路线用 dsh-honeykeep：看 C:\Users\gjh\.dsh\state\honeykeep\register.log
```

手工验收（重启后）：在会话里只读调用 `memory_search`（看返回 schema/count 正常）与 `memory_read`（若工具列表有 `memory_project` 也调用一次）；确认没有 `ownmem_*` 冲突名；确认 `node ..\dsh-own\honeykeep\lib\memory.mjs stats`（或 `node --input-type=module -e "const m=await import('./self/memory.mjs'); console.log(JSON.stringify(m.stats()))"`）的数字随新库写入变化而旧库不变。新库写入测试只能写临时/专用测试记忆，不要拿真实记忆做实验。

### 7.4 回滚命令

```powershell
# 先完全退出 DSH（避免文件被占用/半加载）。$BK 用备份时那个目录。
Copy-Item -LiteralPath "$BK\self-memory.mjs" -Destination 'D:\Documents\deepseek-harness\default-workspace\self\memory.mjs' -Force
Copy-Item -LiteralPath "$BK\dsh-self-brief.plugins-src.index.js" -Destination 'C:\Users\gjh\.dsh\plugins-src\dsh-self-brief\lib\index.js' -Force
Copy-Item -LiteralPath "$BK\dsh-self-brief.installed.index.js" -Destination 'C:\Users\gjh\.dsh\profiles\desktop\node_modules\dsh-self-brief\lib\index.js' -Force
# 若改过 profile / 同步过 dsh-memory-own：恢复对应备份
Copy-Item -LiteralPath "$BK\profile-package.json" -Destination 'C:\Users\gjh\.dsh\profiles\desktop\package.json' -Force
# Copy-Item -LiteralPath "$BK\dsh-memory-own.installed.index.js" -Destination 'C:\Users\gjh\.dsh\profiles\desktop\node_modules\dsh-memory-own\lib\index.js' -Force
# 若走可选路线装了 node_modules\dsh-honeykeep：删除该落位目录（先确认绝对路径），再重启
# 旧 self\memory.db 全程未动，不需要恢复；不要删除 ~/.dsh/honeykeep，留作取证/人工合并。
# 若切换后新库已有新写入，回滚前先另存：
Copy-Item 'C:\Users\gjh\.dsh\honeykeep\memory.db' "$BK\new-memory-at-rollback.db"
# 重启 DSH；用 node --input-type=module -e "const m=await import('./self/memory.mjs'); console.log(JSON.stringify(m.stats()))"（或只读计数）确认回到旧库快照。
```

**限制**：回滚只恢复代码/配置；回滚后看不到切换窗口里写进新家的新记忆（无自动合并/导出工具）。所以把切换窗口控制在只读验收通过前，验收后再宣布完成。

## 8. 本轮没做 / 未验证 / 限制

- 没有修改 `self/`、`C:\Users\gjh\.dsh\`、profile、活插件、活库，也没有启动/停止/重启 DSH；所有切换步骤仅文档化，未执行。
- 语义/混合检索**未在 live 副本上做端到端验收**：演练把嵌入运行时隔离成了空目录，只验证了“无运行时安全降级为 []”；没有复制 581 MB 运行时、没有跑向量命中比对。切换前必须按 §7.3 #4 单独验证 `embedRuntimePresent()=true` 与实际语义 `hits>0`。
- 没装 `dsh-honeykeep` bundle、没跑影子 profile dump-config，因此版本闸是否放行未验证（包只声明 rc.1，宿主实测 rc.3）。
- 没验证 `dsh-self-brief` 补丁后的运行态（只写方案代码，未改文件）；补丁行号以 2026-12-17 读取为准，执行时按函数名/原文定位。
- 快照计数是 2026-12-17 的读数；活库持续变化，正式切换前在最终快照上重跑演练。
- 演练只覆盖 clean `memory.mjs` 的 CRUD/检索/去重/项目全景/`memory-hit`/无运行时语义降级；未覆盖并发写、长时间运行、`importMeow`、`prepareMemoryVectors` 的真实嵌入耗时。
- 回滚不自动合并切换后的新写入（§7.4）。

## 9. 证据索引

- 实测：`node test/live-copy-drill.mjs --source 'D:\Documents\deepseek-harness\default-workspace\self\memory.db' --live-module 'D:\Documents\deepseek-harness\default-workspace\self\memory.mjs'` → `RESULT: PASS (38 checks)`（2026-12-17）。
- 基准：`node --test test/honeykeep.test.mjs` → 9 pass；`node --test` → 10 pass（含 drill 无参空跑）。
- API/源码差异：`git diff --no-index self/memory.mjs honeykeep/lib/memory.mjs` 只有 3 个 diff hunk（`+import os` 与 `DEFAULT_DB → HONEYKEEP_HOME/HONEYKEEP_DB/MEMORY_DB`、`source_session` 默认值、`VEC_DIR` 与 `EMBED_MODULE`）；10 个导出签名全同，函数体仅 `rememberMemory` 不同。
- 调用方 grep：`self/brief.mjs`、`self/inject-4cols.mjs` 无 memory 引用；`dsh-self-brief/lib/index.js:407,455` 是真实入口；load-bearing 的 profile 副本在 `profiles/desktop/node_modules/`。
- live 快照：8510 memories / 25553 events；18 + 5 列与 clean DDL 一致；`integrity_check=ok`；无 sidecar。
