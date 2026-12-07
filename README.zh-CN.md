[English](README.md) | **简体中文**

# TTFT / TPS

![TTFT / TPS](assets/cover.png)

在 Orca 状态栏显示 Claude Code 最近一次请求的**首字延迟（TTFT）**与**输出速度（tokens/s）**。

```
TTFT 2.0s · 245 tps
```

悬停可查看模型、输出 token 数以及 TTFT 的推导方式；请求结束后 15 秒内，状态项会以强调色高亮。

![状态栏](assets/screenshot-statusbar.png)

## 功能

- **两个数字，一眼可见** — 当前 Claude Code 请求的首字延迟与生成速度。
- **跟随你正在看的对话** — 以聚焦工作区为准选择要跟踪的 Claude 会话；切换项目即切换读数。
- **宽度固定** — 用数字空格补齐，数值变化时状态栏不会抖动（`9 tps` → `158 tps` → `1204 tps`）。
- **纯本地** — 只读 Claude Code 自己的会话记录，不经过代理、网关、网络请求或额外进程。
- **不编造数据** — 响应没有 thinking 块时无法还原首字时间，显示 `TTFT —`，而不是给一个猜测值。

## 安装

需要 **Orca 1.4.248 或更高版本**，且 Claude Code 的会话记录位于 `~/.claude/projects/`。

- **插件目录** — 社区目录收录后：`orca plugin install lincq-cn.ttft-tps`
- **从 GitHub 安装** — `orca plugin install lincq-cn/orca-ttft-tps@v0.1.0`
- **从本地目录安装** — `orca plugin install /path/to/ttft-tps`

这是 trusted worker：Orca 会要求你批准一次授权，并绑定到该版本的指纹。按提示用 `--approve <fingerprint>` 重新执行即可。

## 数字是怎么来的

Worker 读取 `~/.claude/projects/<project>/<session>.jsonl` 下的 Claude Code 会话记录。它跟随聚焦工作区：`workspace.changed` 报告当前工作区，`agents.list` 把该工作区映射到 Claude 会话 id，随后持续增量读取该会话文件。本地工作区没有 Claude 会话时显示 `TTFT —`。

时间来自两类记录：

- `api-request` — `timestamp` 是请求发出的时间。
- `assistant` — `timestamp` 是该内容块完成的时间；第 0 个块携带 `thinkingDurationMs`。

```
firstTokenAt = block0.timestamp - thinkingDurationMs
TTFT         = firstTokenAt - api-request.timestamp
TPS          = output_tokens / (lastBlock.timestamp - firstTokenAt)
```

读取是增量的：首次只读文件末尾 1 MB，之后只读新增字节。Worker 每秒轮询一次，仅在渲染文本变化时更新状态项。

![数据流](assets/screenshot-flow.png)

## 什么时候为空或隐藏

- **`TTFT —`** — 响应没有 thinking 块，首字时间无法还原；tokens/s 也一并隐藏，因为它的分母依赖同一个时间戳。实际使用中绝大多数 Claude Code 请求都包含 thinking。
- **隐藏** — 当前工作区位于另一台 Orca 主机（配对的服务器或 SSH 主机）。它的会话记录在那一台机器上；切回本地工作区后状态项会回来。
- **空闲后置空** — Orca 尚未报告工作区时（启动后的最初时刻）会使用最新的会话记录；这个全局回退在 5 分钟无写入后置空。已被跟随的会话则保留最后一次请求的读数。

## 隐私

插件只读取 Claude Code 已经写在本机的文件，不上传、不写入远程日志、不经过代理。它申请 `workspace:read` 与 `agent:read` 是为了知道当前聚焦的工作区与对话；文件访问来自 worker 自身的 Node 权限。

## 开发

```sh
orca plugin validate .
orca plugin test .          # 解析器单元测试
orca plugin check .         # manifest 与贡献点检查
npx tsc -p .                # 类型检查
orca plugin dev watch .     # 载入 Orca、输出日志、保存即重载；Ctrl-C 卸载
```

载入 trusted worker 需要在 Orca 中批准。`orca plugin dev watch .` 保存后会重载，并保留后续代码修改的授权；新增权限需要重新批准。

## 许可证

MIT © 林垂铨（Lin Chuiquan）
