# DSH/拆会话分析

拆 DSH 会话历史做统计或回溯。

- **脚本**：[`scripts/session-dump.mjs`](scripts/session-dump.mjs)
- **输入**：`~/.dsh/sessions/<工作区编码>/session-<uuid>/session.v4.jsonl.zstd`
- **输出**：解压后的 jsonl 文本，或统计摘要

## 怎么用

```bash
node scripts/session-dump.mjs <session目录> --stats
node scripts/session-dump.mjs <session目录> --users > users.txt
node scripts/session-dump.mjs <session目录> --compaction
```

## 定位会话

工作区编码是 cwd 路径的转义：`D:\work\demo` → `--D-work-demo--`，非 ASCII 转成 `~xxxx~`。

**判断是不是目标会话，先比文件大小，别只看目录名或时间戳：**

| 文件大小 | 含义 |
|---|---|
| 几百 KB | 短会话，几十条消息 |
| 十几 MB | 长会话，几百条消息、几千次工具调用 |

实测踩过：按目录名排序取「最新」，拿到了隔壁的 3 条消息会话，而真正的长会话有 244 条。

## 为什么必须有脚本

`session.v4.jsonl.zstd` 是**多帧追加**。能不能一次解完，**取决于是哪个 Node**：

| Node 版本 | 一次 `zstdDecompressSync(raw)` | 该怎么办 |
|---|---|---|
| **v26+**（系统 node） | ✅ 19.8MB → 6708 万字节，一次到位 | 一行搞定 |
| **v24**（Electron 内置） | ❌ 只出 186 字节（header） | 必须逐帧扫 |

**这条最容易踩**：DSH 插件跑在 Electron 里（内置 Node v24），
而你手敲 `node x.mjs` 用的是系统 node。同一个脚本两边结果完全不同。
排查前先 `console.log(process.version)`。

**系统 Node 低于 22.15（没有 `zlib.zstdDecompressSync`）时**，不要用系统 `node`，
改用 DSH 自带的 Electron 当 Node 运行脚本（Windows 示例，路径按实际安装位置替换）：

```bash
ELECTRON_RUN_AS_NODE=1 "<DSH安装目录>/DeepSeek Harness.exe" scripts/session-dump.mjs <session目录> --stats
```

`createZstdDecompress` 流式解压在 v24 上同样只解第一帧。

**v24 的解法**：扫帧头魔数 `0x28 0xB5 0x2F 0xFD` 逐帧切片解压。实测 11937 帧全成功。
**脚本 `session-dump.mjs` 里的实现就是逐帧版**，两个版本都能跑，只是 v26 上慢一些。

## 统计口径

| 指标 | 算法 |
|---|---|
| 压缩次数 | `compaction/start` 条数 |
| 轮数 | `turn/start` 条数 |
| 真人消息 | `user/message` 且 `data.source.kind === 'user'` |
| 工具调用 | `tool/call` 条数（不是 `tool/ptc-dispatch`） |

实测一个 305 轮会话：5 次压缩 / 308 轮 / 244 条真人消息 / 2697 次工具调用。


## 脚本模式（`session-dump.mjs`）

| 模式 | 用途 |
|---|---|
| `--stats` | 事件计数总览（默认） |
| `--users` | 真人消息全文，过滤掉插件注入 |
| `--compaction` | 压缩摘要全文，按 seq 排序 |
| `--events` | 原始事件流，交给下游脚本再加工 |
| `--tokens` | 每次请求的 input/cacheRead/命中率，total 暴涨的请求会标出 |
| `--tools` | 工具调用次数排行，会把 run_code 里的 tools.ops_xxx 拆出来单独计 |
| `--payload` | 工具返回字节排行，找上下文膨胀的元凶 |

排查上下文问题的固定四步就用这套串起来：`--stats` 看总量 → `--tokens` 找暴涨轮 → `--payload` 找元凶工具 → `--tools` 确认调用来源。

**实测坑：**

- 统计 `ops_*` 调用次数不能只数 `tool/call`，它们大多包在 `run_code` 里以 `tools.ops_xxx(...)` 出现，不解析 `arguments.code` 会严重漏计。`--tools` 已经做了这个正则拆分。
- 判断缓存是否失效看 `cacheReadTokens / (inputTokens + cacheReadTokens)`，不看 `inputTokens` 绝对值。`--tokens` 的「命中」列就是这个口径。
- `tool/result` 的内容在 `data.message.content[].text`；`tool/call` 的参数在 `data.arguments`，是字符串，要再包一层 JSON.parse。

## 坑

- `user/message` 里 90% 是插件注入，不过滤 `source.kind` 会混进上千条提醒
- 内容在 `o.data.content`，**不是 `o.message`**
- `compaction/summary` 没有 `turn` 字段，turn 在相邻的 `compaction/start` 上
- `compaction/prune` 不是压缩，它只裁单个 surface 节点
