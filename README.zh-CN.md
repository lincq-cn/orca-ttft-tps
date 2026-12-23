[English](README.md) | **简体中文**

# TTFT / TPS

![TTFT / TPS](assets/cover.png)

在 Orca 状态栏显示最近一次 **Orca 对话**请求的**首字延迟（TTFT）**与**输出速度（tokens/s）**。数据来自 Orca 自己的结构化对话日志，因此在 Orca 对话里使用任意 agent 或模型都能统计——不需要按 agent 分别适配，也不依赖外部工具。

```
TTFT 2.0s · ≈ 185 tps
```

悬停可查看 agent/模型、输出 token 数（标注为估算值）以及 TTFT 与 TPS 的推导方式；请求结束后 15 秒内或流式生成期间，状态项会以强调色高亮。

![状态栏](assets/screenshot-statusbar.png)

## 功能

- **两个数字，一眼可见** — 最近一次 Orca 对话轮次的首字延迟与生成速度。
- **Orca 原生、与 agent 无关** — Worker 读取 Orca runtime 元数据，通过本地 IPC socket 调用 Orca 本地 runtime（`agent.list`，旧版本回退 `session.tabs.listAll`；随后 `agentSession.history`）；不解析 Claude Code、Codex、Pi 的本地会话文件。
- **跨平台** — macOS 与 Linux 使用 runtime 的 unix socket，Windows 使用 named pipe；runtime 元数据文件通过 `ORCA_USER_DATA_PATH` 或各平台的 Orca 数据目录定位。
- **流式生成时实时更新** — 轮次运行中按当前时间刷新速度；新轮次等待首个 token 时继续显示上一轮读数，不会突然清空。
- **宽度固定** — 用 figure space 补齐，数值变化时状态栏不会抖动（`9 tps` → `158 tps` → `1204 tps`）。小于 1 秒的 TTFT 显示毫秒（如 ` 412ms`），1 秒到 99.9 秒保留一位小数，更长显示整秒。估算的速度前会加 `≈`。
- **纯本地** — 只读取 Orca 的 runtime 元数据并与本机 Orca IPC socket 通信，不依赖代理、网关、magpie、网络请求或其他软件。
- **不编造数据** — 无法得到首字时间时显示 `TTFT —`，而不是给一个猜测值；生成窗口不足 100 ms 或折算速度超过 10000 tps 时，速度显示 `— tps`，TTFT 仍保留。

## 安装

需要 **Orca 1.4.248 或更高版本**，不需要安装其他软件。

- **插件目录** — 社区目录收录后：`orca plugin install lincq-cn.ttft-tps`
- **从 GitHub 安装** — `orca plugin install lincq-cn/orca-ttft-tps@v0.3.1`
- **从本地目录安装** — `orca plugin install /path/to/ttft-tps`

这是 trusted worker：Orca 会要求你批准一次授权，并绑定到该版本的指纹。按提示用 `--approve <fingerprint>` 重新执行即可。

## 数字是怎么来的

Worker 每秒一次、并在收到 `agent.status.changed` 时立即执行：

1. 读取 `<Orca 用户数据目录>/orca-runtime.json`（若设置了 `ORCA_USER_DATA_PATH` 则优先使用；否则 macOS 为 `~/Library/Application Support/orca`，Windows 为 `%APPDATA%/Orca`，Linux 为 `~/.config/orca`）。从 `transports` 中取 `authToken` 与本地的 `unix` / `named-pipe` 传输方式（没有时回退到旧版 `transport` 字段）。
2. 在该 socket 上列出 chat 会话，跟随最新的 working 状态的 `chat` 会话（没有 working 会话时取最新 chat 会话）。终端会话不参与，因为 Orca 的结构化日志只覆盖对话。Orca 1.4.262 及以上调用 `agent.list`；1.4.248–1.4.261 尚无 `agent.list`，回退到 `session.tabs.listAll`，只能看到当前打开的 chat 标签页。
3. 调用 `agentSession.history { sessionId, direction: 'tail', limit: 80 }`，根据返回的日志页计算指标。

### 版本兼容

与 Orca 版本相关的 runtime 细节都集中在 `src/compat.ts`：按新到旧排列的会话发现策略列表，以及宿主状态栏字段上限。Worker 会缓存 Orca 支持的第一个策略，并在 runtime 重连后重新探测，因此升级 Orca 后会自动切回 `agent.list`。将来不再支持旧版本时，删掉对应策略及其测试，并调高 `orca-plugin.json` 里的 `engines.orca` 即可。

| Orca 版本 | Chat 会话发现方式 |
| --- | --- |
| 1.4.262+ | `agent.list` |
| 1.4.248–1.4.261 | `session.tabs.listAll`（仅当前打开的 chat 标签页） |

### 计算公式

Orca 的日志把每个对话轮次存成 `turn` item，带 `requestedAt`、`startedAt`、`completedAt`，消息与工具调用 item 带 `observedAt`。旧版日志把轮次记录放在 `status` item 的 `turnLifecycle` 字段里，读取方式相同：

```
TTFT = turn.startedAt - turn.requestedAt
```

`startedAt` 是 Orca 收到 provider 首个 token 的时间（与底层 agent 记录的首 token 时间一致）。

TPS 只衡量该轮次的**最后一个模型步骤**。工具调用之后的 reasoning/assistant 消息会开启新的 provider 步骤；连续的工具调用仍属于同一步骤：

```
stepStart = startedAt                       （单步轮次）
          = 最后一步首个 item 的 observedAt  （多步轮次，最后一个工具结果之后）
end       = completedAt                     （已完成的轮次）
          = now                             （运行中的轮次）
TPS       = 最后一步的估算输出 token 数 / (end - stepStart)
```

只统计最后一步的 reasoning 文本、assistant 文本与工具调用输入；工具结果、用户消息和状态项不计入输出。

### 输出 token 为估算值

Orca 不会在日志中持久化逐请求的 output token 数，因此插件在本地根据最后一步的文本估算：拉丁词约每 4.6 个字符 1 个 token，中日韩文字约每字 0.9 个 token（假名 0.6），标点与符号约 1 个 token。状态栏会在估算速度前加 `≈`，悬停提示也会说明这是估算值。

如果 Orca 日志某天为单步轮次提供了精确的 `contextUsage.used.kind = 'estimate'` 记录且包含 `usage.outputTokens`，插件会直接使用该精确值并去掉 `≈`。

### 通用规则

只有生成窗口至少 100 ms、输出 token 大于 0 且原始速度不超过 10000 tps 时才给出 TPS，否则为 `— tps`；这能过滤掉时间戳只差几毫秒的异常轮次。Worker 仅在渲染文本变化时更新状态项。

![数据流](assets/screenshot-flow.png)

## 什么时候为空

- **`TTFT —`** — 还没有 chat 会话，或最新轮次尚缺 `requestedAt`/`startedAt`。新轮次等待首个 token 期间会继续显示上一轮指标。
- **`— tps`** — 有 TTFT，但生成窗口不足 100 ms、最后一步没有输出 token，或原始速度超过 10000 tps（时间戳异常）。
- **等待中** — 没有列出任何 Orca chat 会话时，悬停提示会说明正在等待 Orca 对话请求。

在终端面板中运行的 agent（Claude Code / Codex / Pi）在 Orca 里不是结构化 chat 会话，不在本插件统计范围内。

## 隐私

插件只读取 Orca 的 runtime 元数据文件，并向本机 Orca IPC socket 发送请求；不读取各 agent 的会话记录文件，不上传、不写入远程日志、不经过代理。它申请 `agent:read` 是为了接收 `agent.status.changed` 事件；runtime socket 访问来自 worker 自身的 Node 权限。

## 开发

```sh
orca plugin validate .
orca plugin test .          # 指标、runtime RPC 与 worker 测试
orca plugin check .         # manifest 与贡献点检查
npx tsc -p .                # 类型检查
orca plugin dev watch .     # 载入 Orca、输出日志、保存即重载；Ctrl-C 卸载
```

载入 trusted worker 需要在 Orca 中批准。`orca plugin dev watch .` 保存后会重载，并保留后续代码修改的授权；新增权限需要重新批准。

## 许可证

MIT © 林垂铨（Lin Chuiquan）
