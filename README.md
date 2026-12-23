**English** | [简体中文](README.zh-CN.md)

# TTFT / TPS

![TTFT / TPS](assets/cover.png)

Shows the latest **Orca chat** request's **time to first token** and **output speed** in Orca's status bar. It reads Orca's own structured chat journal, so it works for whatever agent or model Orca runs in chat — no per-agent adapters and no external tools.

```
TTFT 2.0s · ≈ 185 tps
```

Hovering the item shows the agent/model, output token count (marked as an estimate), and how TTFT and TPS were derived. The tone switches to accent for 15 seconds after a request finishes or while it is streaming.

![Status bar](assets/screenshot-statusbar.png)

## Features

- **Two numbers, one glance** — first-token latency and generation speed for the latest Orca chat turn.
- **Orca-native and agent-agnostic** — the worker reads Orca's runtime metadata and calls Orca's local runtime (`agent.list` or, on older releases, `session.tabs.listAll`; then `agentSession.history`) over the local IPC socket. It does not parse Claude Code, Codex or Pi transcript files.
- **Cross-platform** — macOS and Linux use the runtime's unix socket; Windows uses its named pipe. The runtime metadata file is found via `ORCA_USER_DATA_PATH` or each platform's Orca data directory.
- **Live while streaming** — while a turn is running, the speed is refreshed from the turn's current end time; the previous turn stays visible while a new turn waits for its first token.
- **Fixed width** — values are padded with figure spaces so the status bar never jitters as numbers change (`9 tps` → `158 tps` → `1204 tps`). TTFT under one second is shown in milliseconds (e.g. ` 412ms`), 1–99.9 s keeps one decimal, longer values use whole seconds. An estimated speed is prefixed with `≈`.
- **Local only** — reads only Orca's runtime metadata and talks to Orca's local IPC socket. No proxy, gateway, magpie, network request or other software is involved.
- **Honest blanks** — when the first-token time is unavailable the item shows `TTFT —` instead of a guess. When the generation window is under 100 ms or the raw rate exceeds 10000 tps, speed shows `— tps` while TTFT stays.

## Install

Requires **Orca 1.4.248 or newer**. No other software is needed.

- **Plugin directory** — after the community listing is live: `orca plugin install lincq-cn.ttft-tps`
- **From GitHub** — `orca plugin install lincq-cn/orca-ttft-tps@v0.3.1`
- **From a folder** — `orca plugin install /path/to/ttft-tps`

This is a trusted worker: Orca asks you to approve the grant once, bound to the release's fingerprint. Re-run with `--approve <fingerprint>` to accept it.

## What the numbers mean

Every second, and immediately on `agent.status.changed`, the worker:

1. Reads `<Orca user data>/orca-runtime.json` (`ORCA_USER_DATA_PATH` if set; otherwise `~/Library/Application Support/orca` on macOS, `%APPDATA%/Orca` on Windows, `~/.config/orca` on Linux). It takes `authToken` and the local `unix` / `named-pipe` transport from `transports` (falling back to the legacy `transport` field).
2. Lists chat sessions on that socket and follows the newest working `chat` session (or the newest chat session when none is working). Terminal sessions are ignored because Orca's structured journal only covers chat. On Orca 1.4.262+ this uses `agent.list`; on Orca 1.4.248–1.4.261, which predates `agent.list`, it falls back to `session.tabs.listAll` and can only see currently open chat tabs.
3. Calls `agentSession.history { sessionId, direction: 'tail', limit: 80 }` and computes metrics from the returned journal page.

### Compatibility

Version-dependent runtime details live in `src/compat.ts`: an ordered list of session-discovery strategies (newest first) plus the host's status bar limits. The worker caches the first strategy Orca supports and re-probes after a runtime reconnect, so upgrading Orca switches back to `agent.list` automatically. To drop support for an old Orca release, delete its strategy and tests and raise `engines.orca` in `orca-plugin.json`.

| Orca version | Chat session discovery |
| --- | --- |
| 1.4.262+ | `agent.list` |
| 1.4.248–1.4.261 | `session.tabs.listAll` (open chat tabs only) |

### Formulas

Orca's journal stores each chat turn as a `turn` item with `requestedAt`, `startedAt` and `completedAt`, plus message/tool-call items with `observedAt`. Older journals that carry the turn record in a `status` item's `turnLifecycle` field are read the same way:

```
TTFT = turn.startedAt - turn.requestedAt
```

`startedAt` is when Orca receives the first token from the provider (it matches the first-token timestamp recorded by the underlying agent).

TPS is measured over the **final model step** of the turn. A reasoning or assistant message after a tool-call starts a new provider step; consecutive tool-calls stay in the same step:

```
stepStart = startedAt                       (single-step turn)
          = first item observedAt of the    (multi-step turn, after the last tool result)
            final step
end       = completedAt                     (completed turn)
          = now                             (running turn)
TPS       = estimated output tokens of the final step / (end - stepStart)
```

Only reasoning text, assistant text and tool-call input of the final step count as output; tool results, user messages and status items are ignored.

### Output tokens are estimated

Orca does not persist a per-request output token count in its journal. The plugin therefore estimates tokens locally from the final step's text: Latin words cost about one token per 4.6 characters, CJK about 0.9 token per character (kana 0.6), punctuation and symbols about one token each. The status bar marks estimated speeds with `≈` and the tooltip explains the estimate.

If Orca's journal ever exposes an exact `contextUsage.used.kind = 'estimate'` record with `usage.outputTokens` for a single-step turn, the plugin uses that exact count and drops the `≈` prefix.

### Shared rules

TPS is shown only when the generation window is at least 100 ms, output tokens are positive and the raw rate is at most 10000 tps; otherwise it is `— tps`. This filters out anomalous turns whose timestamps are only a few milliseconds apart. The worker updates the status item only when the rendered text changes.

![Data flow](assets/screenshot-flow.png)

## When the item is blank

- **`TTFT —`** — no chat session exists yet, or the latest turn has no `requestedAt`/`startedAt` yet. While a new turn waits for its first token, the previous turn's metrics remain visible.
- **`— tps`** — TTFT exists, but the generation window is under 100 ms, the final step has no output tokens, or the raw rate exceeds 10000 tps (a timestamp anomaly).
- **Waiting** — when no Orca chat session is listed, the tooltip says it is waiting for an Orca chat request.

Terminal-pane agents (Claude Code / Codex / Pi running in a terminal) are not structured chat sessions in Orca and are not covered by this plugin.

## Privacy

The plugin reads only Orca's runtime metadata file and sends requests to Orca's local IPC socket on this machine. It does not read agent transcript files, upload anything, log to a remote service, or use a proxy. It asks for `agent:read` so Orca delivers `agent.status.changed` events; the runtime socket access comes from the worker's own Node permissions.

## Develop

```sh
orca plugin validate .
orca plugin test .          # metrics, runtime RPC and worker tests
orca plugin check .         # manifest + contribution checks
npx tsc -p .                # type-check
orca plugin dev watch .     # load into Orca, print logs, reload on save; Ctrl-C unloads
```

Loading a trusted worker requires approval in Orca. `orca plugin dev watch .` reloads on save and keeps the approval for later code edits; new access needs a new approval.

## License

MIT © 林垂铨 (Lin Chuiquan)
