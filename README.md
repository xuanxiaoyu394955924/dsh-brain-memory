# dsh-brain-memory（脑子）

DeepSeek Harness（DSH）的分层本地记忆插件。把身份准则、用户档案、工作区项目事实、能力经验、方法论/错误模式、进度和跨会话交接单统一存到本机文件，通过 9 个 `memory_*` 工具按需读写，并在合适的时机把必要内容注入对话。

- 适用版本：DSH `^0.3.0-rc.4`（`engines.dsh`）
- 许可证：MIT（见 `LICENSE`）

## 安装

在 DSH 插件市场搜索 `dsh-brain-memory`，或在终端安装：

```bash
dsh plugin add dsh-brain-memory
```

源码与问题反馈：<https://github.com/xuanxiaoyu394955924/dsh-brain-memory>

> **本插件不以节省 token 为目标。** 它主要用于治理模型失忆/遗忘，让记忆、经验和进度跨会话、跨压缩延续，可能带来少量额外 token 消耗：默认开启「检索记忆注入」并调用重排模型过滤候选；dream、自省与抽象提炼默认关闭，开启后也会调用模型。若只在意省 token，可关闭检索注入（或对应分组）再使用。

## 功能总览

| 功能 | 默认 | 说明 |
|---|---|---|
| 系统提示记忆段 | 开 | 在系统提示里注入 `IDENTITY.md` 全文、`MANIFEST.md` 全文和「上下文与读图」规则（约 1300 tokens）。内容只在文件变化时重建，平时逐字节稳定，不破坏前缀缓存。 |
| 项目事实注入 | 开 | 每个会话首次调用工具时，把当前工作区 `.dsh-memory/PROJECT.md` 作为一条消息注入一次（走消息追加，不动系统提示）。 |
| 用户档案注入 | 开 | 每个会话首次调用工具时注入 `identity/PROFILE.md` 一次；每次上下文压缩后补发一次档案与进度记录。模型默认可写档案（`identityWritable: true`）。 |
| 查记忆提醒 | 开 | 会话首次调用非只读工具时提醒模型「动手前先查既有积累」。 |
| 上下文增长提醒 | 开 | 自上次提醒或压缩后，上下文每新增 `ctxRemindEveryKB`（默认 100 KB）提醒一次写进度/记忆。 |
| 压缩前预警 | 开 | 上下文占用接近压缩线时提醒模型先把要紧结论写进记忆或交接单；分两档，每档只提醒一次。 |
| 经验自检 | 开 | 上下文每增长 `selfCheckEveryTokens`（默认 40000）提醒一次「有没有值得记的经验」，并要求模型写一行当前目标。 |
| 检索记忆注入（实验） | 开 | 按当前目标检索记忆库，把命中的条目作为「记忆参考」放进对话。默认开启且非影子模式，会用模型重排过滤候选（额外 token）；打开影子模式则只写日志、不注入、不调模型。 |
| Dream 沉淀 | 关 | 用户空闲且近期素材达到门槛时，独立调用模型从沉淀层提炼方法论、错误模式和脑洞候选。 |
| 自省整理与抽象提炼 | 关 | 定期让模型直接整理存量条目（合并近似项、归档重复项、修正分类），并归纳更高层的共同原则。 |
| 上下文预算技能 | 开 | 在 `skills/上下文预算/` 放一条「先定位后读取、单次返回限额」的技能。 |
| 内置技能 | 开 | 安装「DSH_拆会话分析」「记忆迁移」两个带脚本的技能。 |

## 注入机制

注入分两条路，代价完全不同：

1. **系统提示段**（`inject` 开关）：`<DSH_HOME>/memory/identity/IDENTITY.md` 全文 + `MANIFEST.md` 全文 + 固定的「上下文与读图」规则。放在请求前缀，内容稳定时走缓存命中价。**改这几个文件会让所有会话的前缀缓存失效一次**，所以不要频繁改。
2. **消息追加**（`inject` + `injectProject` 等）：项目事实、用户档案、压缩后重发、各类提醒、检索记忆。作为 user/notice 消息追加在对话末尾，不动系统提示，但会留在历史里被后续请求携带（走缓存命中价）。

`inject` 关闭后，系统提示段和上述消息注入全部停止；提醒类（查记忆提醒、上下文增长、压缩预警、经验自检）仍保留，除非关闭总开关 `enabled`。

## 记忆分层与目录

```
<DSH_HOME>/memory/
  MANIFEST.md            固定入口（注入）
  identity/IDENTITY.md   L0 身份与准则（注入）
  identity/PROFILE.md    用户档案（首调工具注入一次 + 压缩后重发）
  skills/                L1 能力经验（一个技能一个目录：SKILL.md + scripts/）
  workspaces/            L2 工作区索引 + 各工作区详情
  principles/            L5 方法论
  errors/                L5 错误模式（mistake）
  ideas/                 L5 脑洞（默认不读）
  handoff/               会话交接单（一会话一张）
  progress/              任务进度（可多条追加）
  archive/               归档（reflected / rejected / expired）
  sessions-index/        会话元数据索引（由内置脚本生成）
  traces/                运行日志（dream-日期.log）
  dream-usage.jsonl      模型调用用量账本
  dream.state.json       dream / 自省水位
  reflect.log.jsonl      自省改动日志（可回滚）
  review-log.jsonl       自省调用记账

<工作区>/.dsh-memory/
  PROJECT.md             项目事实（自动注入一次）
  INDEX.md               工作区主题索引
  ledger.jsonl           该工作区的断言账本
```

## 工具

| 工具 | 作用 |
|---|---|
| `memory_query` | 跨层检索。`scope` 可选 `all` / `workspace` / `skills` / `principles` / `errors` / `ideas` / `handoff` / `progress` / `session` / `ledger` / `audit` / `manifest` / `imported`。`all` 不含 `progress`。直接读文件，**候选条目（状态：候选）也能搜到**。`scope:'session'` 在索引为空时会自动扫描生成（最多等 20 秒，超时提示稍后重试，扫描在后台继续）。 |
| `memory_write` | 写入一条可复用记忆。按 `layer` 分配到账本或文件：`ledger`（默认，当前工作区账本）、`skill`、`principle`、`identity`（写 `PROFILE.md`，需开启 `identityWritable`）、`project`（写 `PROJECT.md`）。硬约束：单条 ≤120 字（`project` 层 ≤200 字）、`topic` 必填、经验类必须带 `when`（适用条件）。 |
| `memory_handoff` | 写/读/列会话交接单。`action`: `write` / `list` / `read`。一个会话一张，再次写入覆盖同一份。 |
| `memory_progress` | 长任务中途记录进度（`write` / `list` / `read`），可多条追加。 |
| `memory_review` | 列出待确认的 dream 候选（`list`），或采纳（`accept`）/ 丢弃（`reject`）。采纳后状态改为「已确认」，丢弃归档到 `archive/rejected/`。 |
| `memory_confirm` | 把账本里待确认的断言标为 `confirmed` 或 `refuted`。 |
| `memory_dream` | 把一次会话的沉淀写成方法论或脑洞候选（1–3 条），由用户决定是否保留。 |
| `memory_recall` | 兼容旧接口：检索当前工作区账本。 |
| `memory_readonly` | 实验功能：开启后主会话失去写文件与执行 shell 的能力，只能读、记记忆或派子代理。 |

## 斜杠命令

`/memory` 查看状态（记忆根、注入字符数、各目录条目数、待确认候选数）。

| 子命令 | 作用 |
|---|---|
| `/memory refresh` | 立即重建注入段缓存。 |
| `/memory dream` | 显示 dream 各触发条件的实时状态（开关、空闲、重要性、原料、模型、累计用量）。 |
| `/memory dream run` | 手动跑一轮 dream（跳过空闲/重要性门槛，推进水位）。 |
| `/memory dream reset` | 重置 dream 水位（清除 `lastRunAt` 与 `lastImportance`）。 |
| `/memory reflect` | 手动跑一轮自省整理 + 抽象提炼。 |
| `/memory reflect undo` | 回滚最近一批自省改动（校验内容哈希，不覆盖已存在的同名文件，并还原来源路径引用）。 |
| `/memory sections` | 查看 `PROFILE.md` 的章节列表与认领失败记录。 |
| `/memory migrate` | 提示如何触发记忆迁移流程（在会话里说「按记忆迁移流程做」）。 |

## 界面入口

- **右上角「脑子」徽标**：显示待确认数量，点开有四个页签：
  - 待确认：dream 候选列表，可展开看全文、单条或批量采纳/归档。
  - 最近产出：最近 `recentDays` 天新增/修改的条目，可点「看全文」。
  - 自省记录：`reflect.log.jsonl` 的改动记录。
  - 成本与记账：自省调用记账（`review-log.jsonl`）+ 重排模型调用与记忆写入成本（`dream-usage.jsonl`）。
- **设置 → 插件 → 脑子**：全部 51 个配置字段按功能分组（基础与注入、检索记忆注入、Dream、自省与抽象、提醒与预警、用量与显示），常用项直接可见、高级参数折叠在「高级」里；保存后立即生效（所有配置字段都是 `.volatile()`，无需重启；`pollSeconds` 修改后 5 秒内自动重建定时器）。
- **HTTP API**：`/api/dsh-brain/*`（`status` / `recent` / `reflect-log` / `extract-log` / `review` / `dream-run` / `reflect-run` / `reflect-undo`），走宿主 `webServer` 鉴权（`auth: 'required'`），未登录返回 401。

## 配置

共 51 个顶层字段，全部可在设置面板或 profile 的 `cordis.patch.yml` 中配置。下表按功能分组列出全部字段及默认值。

### 总开关与注入

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关。关闭后停止所有自动注入、提醒和后台模型任务（dream、自省、重排、自检、压缩预警），保留记忆查询/写入工具。立即生效。 |
| `inject` | `true` | 记忆注入开关：系统提示段 + 项目事实/档案/压缩重发/检索记忆等消息注入。 |
| `injectProject` | `true` | 首次调用工具时注入当前工作区 `PROJECT.md`。需 `inject` 开启。 |
| `contextBudget` | `true` | 安装/移除内置「上下文预算」技能。关闭后下一次对话轮次结束时移除该文件。 |
| `handoffTtlDays` | `14` | 交接单超过多少天读取时提示可能已过期。 |
| `identityWritable` | `true` | 是否允许模型用 `memory_write(layer:"identity")` 向 `PROFILE.md` 追加内容。默认开启；介意模型改档案时设为 `false`。 |

### Dream（默认关闭）

| 字段 | 默认 | 说明 |
|---|---|---|
| `dream` | `false` | 开启空闲沉淀。 |
| `ideas` | `false` | dream 是否产出脑洞（`ideas/`）。 |
| `importanceThreshold` | `50` | 近期断言按主题加权累加（铁律9/坑8/算法7/约定5/记录3）再加主题改动分（主题×5、交接单×8、技能×6、身份×5），达到该值才触发。 |
| `dreamMinClaims` | `3` | 窗口内新增断言数 + 有实质内容的会话摘要数少于此数跳过。 |
| `idleMinutes` | `10` | 用户静默超过这么多分钟才触发。 |
| `activeWithinHours` | `24` | 首次运行（还没有上次运行水位）时回看多少小时内的沉淀内容；有水位后从上次运行时间算起（受 `windowMaxDays` 约束）。 |
| `pollSeconds` | `300` | 轮询间隔（秒）。修改后 5 秒内自动重建定时器，无需重载。 |
| `windowMaxDays` | `30` | 单次窗口最多回看多少天。 |
| `forceDream` | `false` | 窗口内无变更时也整理老材料。 |
| `inputBudgetKB` | `80` | 单次 dream 读取沉淀内容的硬上限（KB）。 |
| `dreamProvider` / `dreamModel` | `''` / `''` | dream、自省、抽象提炼共用的模型。留空 = 自动：优先最近活跃会话使用的模型；没有记录时从 `ctx.llm` 可用列表里挑 flash/mini/lite/fast 档，否则取第一个可用模型；完全没有可用模型才跳过。 |
| `dreamMaxTokens` | `8000` | dream 单次输出上限。 |
| `candidatesPerRun` | `3` | 单次最多产出几条候选。 |
| `dupDropThreshold` | `0.55` | 候选与已有条目相似度 ≥ 此值判重丢弃。 |
| `dupWarnThreshold` | `0.38` | 相似度 ≥ 此值在候选里标注「近似已有」。 |
| `candidateTtlDays` | `30` | 待确认候选保留天数，0 表示不自动过期。 |
| `autoAccept` | `false` | 打开后 dream 候选直接标为已确认，不进待确认队列。 |
| `recentDays` | `7` | 「最近产出」页签显示最近多少天的产出（面板可改）。 |
| `sessionIndexMaxAgeHours` | `24` | 会话索引超过多少小时自动重扫（在 dream 运行时触发）。 |

### 自省与抽象提炼（默认关闭）

| 字段 | 默认 | 说明 |
|---|---|---|
| `reflect` | `false` | 开启自动自省。关闭后仍可手动 `/memory reflect`。 |
| `reflectEveryHours` | `24` | 自省间隔（小时）。 |
| `reflectMinEntries` | `8` | 存量条目少于此数跳过。 |
| `reflectBatchSize` | `40` | 单次送审条目上限。 |
| `reflectMaxTokens` | `16000` | 自省/抽象单次输出上限。 |
| `reflectPairThreshold` | `0.28` | 相似度达到此值的条目对进入整理批次。 |
| `abstractPerRun` | `2` | 单次抽象提炼最多写入几条，0 关闭抽象提炼。 |

### 检索记忆注入（实验，默认开启）

| 字段 | 默认 | 说明 |
|---|---|---|
| `injectProcess` | `true` | 检索记忆注入开关。默认开启，保证不调设置也能用到主要功能；需 `inject` 开启。 |
| `injectShadow` | `false` | 影子模式：默认关闭（真正注入并调用重排）。打开后只写 trace 日志，不注入、不调用重排模型，用于观察命中效果。 |
| `injectMinScore` | `0.3` | 粗筛最低分数。 |
| `injectMinCoverage` | `0.3` | 粗筛最低覆盖率。 |
| `injectMinQuality` | `6` | 最低质量分（实际语义：写了 `when` 记 8，没写记 6）。 |
| `injectMaxItems` | `3` | 单次最多注入几条。 |
| `injectMaxChars` | `800` | 单次注入正文总字符上限。 |
| `injectRerank` | `true` | 是否用模型重排过滤候选（仅在非影子模式生效）。 |
| `injectRerankMode` | `sync` | `sync`：当场等结果（上限 `rerankTimeoutMs`，超时退回粗筛门槛），当前查询立即生效。`async`：只在查询文本与上一轮完全相同时命中缓存，新查询本轮用未过滤粗筛并在后台另跑一次重排调用。 |
| `rerankProvider` / `rerankModel` | `''` / `''` | 重排模型。留空 = 自动：优先当前会话最近使用的模型；没有记录时从可用列表挑 flash/mini/lite/fast 档，否则取第一个可用模型。 |
| `rerankMaxTokens` | `2000` | 重排输出上限。 |
| `rerankCandidates` | `15` | 送给重排的候选条数。 |
| `rerankTimeoutMs` | `15000` | 重排超时（毫秒）。同步重排最多等 15 秒；这个值同时作为内层模型调用的超时，避免外层超时后内层继续空烧 token。 |
| `modelCallTimeoutMs` | `120000` | dream / 自省 / 抽象单次模型调用超时（毫秒）。 |

### 提醒与预警

| 字段 | 默认 | 说明 |
|---|---|---|
| `selfCheckEveryTokens` | `40000` | 上下文增长多少 token 提醒一次经验自检。 |
| `ctxRemindEveryKB` | `100` | 上下文每新增多少 KB 提醒一次写进度/记忆，0 关闭这条提醒。 |
| `presaveAtRatio` | `0.8` | 还没观测到本机真实压缩线时的兜底基准比例（与宿主默认压缩阈值一致）。观测到真实压缩后自动改用观测值。预警线 = 基准 − min(60K token 占比, 基准×25%)，且不低于 10%。 |

## 模型与费用

- **自动选模型**：`dreamProvider`/`dreamModel`、`rerankProvider`/`rerankModel` 留空时，优先用最近活跃会话最近一次 assistant 消息实际使用的模型；没有记录时从 `ctx.llm.listProviders()` / `listModels()` 的可用列表里挑 flash/mini/lite/fast 档，否则取第一个可用模型；完全没有可用模型才跳过本次后台调用并写 trace 日志，不会去调用一个不存在的 provider。显式指定的 provider/model 不在可用列表里时也返回空并跳过，不会拼出无效组合。
- **用量账本**：每次模型调用追加一条到 `memory/dream-usage.jsonl`，`kind` 区分 `dream` / `reflect` / `abstract` / `inject`（重排）/ `write`（只记写入，不调模型）。字段含 `provider`、`model`、`inputTokens`、`outputTokens`、`cacheReadTokens`、`totalTokens`。
- **费用估算**：设置面板按 DeepSeek Flash 非高峰标价估算（缓存命中 $0.003 / 未命中 $0.15 / 输出 $0.6 每百万 tokens，汇率 7.2），口径为 `totalTokens = inputTokens + cacheReadTokens + outputTokens`。仅供参照，不含高峰加价与账户折扣。
- **默认会调用重排模型**：默认 `injectProcess: true`、`injectShadow: false`、`injectRerank: true`，每次提问若召回候选（>2 条或精确命中 >1 条）就会同步调用重排模型一次，产生额外 token；dream、自省默认关闭。重排超时默认 15 秒，超时退回粗筛门槛；超时与内层调用共用同一截止时间。

## 数据范围与隐私

- 只在本机读写 `<DSH_HOME>/memory/` 与各工作区 `.dsh-memory/`，并扫描本机 `<DSH_HOME>/sessions` 生成会话索引。
- 不向插件作者或任何第三方服务器发送遥测数据。
- 开启 dream、自省或重排后，会把相关记忆条目、部分会话摘要或当前问题文本发送给你所配置的模型 provider（外部服务商）。
- 内置 HTTP 接口走宿主鉴权，未登录请求返回 401，跨站 Origin 返回 403。
- 内置技能脚本只读扫描，不修改原始文件；「记忆迁移」流程要求先复制、原件不动。

## 风险与关闭

- **自省直接改文件**：开启 `reflect` 后，模型会直接合并、移动、归档 `principles/`、`errors/`、`ideas/` 下的条目，并写 `reflect.log.jsonl`。可用 `/memory reflect undo` 回滚最近一批；回滚会校验内容哈希，被后续改过的文件拒绝删除，目标位置已存在文件时跳过不覆盖。
- **自动确认**：`autoAccept` 打开后 dream 候选跳过人工审阅直接标为已确认。
- **默认开启的检索注入与重排**：会按提问节奏调用重排模型，可能带来少量额外 token 消耗。
- **关闭方式**：
  - 关闭「启用插件（总开关）」`enabled`：立即停止所有自动注入、提醒和后台模型任务，保留记忆工具。
  - 关闭「记忆注入」`inject`：停止系统提示段和所有消息注入，保留提醒与工具。
  - 关闭 `injectProcess`（注入检索记忆）：停止检索与重排模型调用。
  - 关闭 `dream` / `reflect`：分别停止对应后台模型任务；`injectShadow: true` 可只观察不注入。
  - 所有开关立即生效，无需重启 DSH。

## 内置技能

- `skills/上下文预算/SKILL.md`：由 `contextBudget` 开关管理。
- `skills/DSH_拆会话分析/`：带 `scripts/scan-sessions.mjs`、`scripts/session-dump.mjs`，用于生成会话索引和拆解会话历史。脚本需要 Node 22.15+（`zlib.zstdDecompressSync`）；系统 Node 版本过低时用 DSH 自带 Electron 当 Node 运行（`ELECTRON_RUN_AS_NODE=1`）。
- `skills/记忆迁移/`：带 `scripts/migrate_scan.py`（需要 Python 3），按「按记忆迁移流程做」触发。

## 开发与测试

```bash
# 全量测试（Windows 下用 DSH 自带 Electron 当 Node）
ELECTRON_RUN_AS_NODE=1 "<DSH安装目录>/DeepSeek Harness.exe" tests/run-all.mjs
```

测试覆盖：配置 schema、注入与去重、检索打分、重排、dream 输入与截断救援、自省与抽象、进度索引、HTTP API、前端面板渲染、以及各轮修复的回归用例。
