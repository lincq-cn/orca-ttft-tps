**English** | [简体中文](README.zh-CN.md)

# TTFT / TPS

![TTFT / TPS](assets/cover.png)

Shows the latest Claude Code request's **time to first token** and **output speed** in Orca's status bar.

```
TTFT 2.0s · 245 tps
```

Hovering the item shows the model, output token count and how TTFT was derived. The tone switches to accent for 15 seconds after a request finishes.

![Status bar](assets/screenshot-statusbar.png)

## Features

- **Two numbers, one glance** — first-token latency and generation speed for the request Claude Code is running now.
- **Follows the chat you are looking at** — the focused workspace decides which Claude session is tailed; switching projects switches the reading.
- **Fixed width** — values are padded with figure spaces so the status bar never jitters as numbers change (`9 tps` → `158 tps` → `1204 tps`).
- **Local only** — reads Claude Code's own transcript; no proxy, gateway, network call or extra process.
- **Honest blanks** — when a request has no thinking block, TTFT cannot be recovered, so the item shows `TTFT —` instead of a guess.

## Install

Requires **Orca 1.4.248 or newer** and Claude Code writing transcripts under `~/.claude/projects/`.

- **Plugin directory** — after the community listing is live: `orca plugin install lincq-cn.ttft-tps`
- **From GitHub** — `orca plugin install lincq-cn/orca-ttft-tps@v0.1.0`
- **From a folder** — `orca plugin install /path/to/ttft-tps`

This is a trusted worker: Orca asks you to approve the grant once, bound to the release's fingerprint. Re-run with `--approve <fingerprint>` to accept it.

## What the numbers mean

The worker reads Claude Code's transcript JSONL under `~/.claude/projects/<project>/<session>.jsonl`. It follows the focused workspace: `workspace.changed` reports the focused workspace, `agents.list` maps that workspace to its Claude session id, and the worker tails that session's file. A local workspace with no Claude session shows `TTFT —`.

Timing comes from two entry types:

- `api-request` — `timestamp` is when the request was sent.
- `assistant` — `timestamp` is when that content block finished; block 0 carries `thinkingDurationMs`.

```
firstTokenAt = block0.timestamp - thinkingDurationMs
TTFT         = firstTokenAt - api-request.timestamp
TPS          = output_tokens / (lastBlock.timestamp - firstTokenAt)
```

Reads are incremental: the first look seeds from the last 1 MB, then only appended bytes are read. The worker polls once a second and updates the status item only when the rendered text changes.

![Data flow](assets/screenshot-flow.png)

## When the item is blank or hidden

- **`TTFT —`** — the response had no thinking block, so the first-token time is not recoverable. Tokens/s is hidden too because its denominator depends on the same timestamp. In practice most Claude Code requests do include thinking.
- **Hidden** — the focused workspace lives on another Orca host (a paired server or SSH host). Its transcript is on that machine, and the item comes back when a local workspace is focused.
- **Blank after idle** — before Orca reports a workspace (the first moments after startup) the newest transcript is used; that global fallback goes blank after 5 minutes without writes. A followed session keeps showing its last request.

## Privacy

The plugin reads only files Claude Code already writes on this machine. Nothing is uploaded, logged to a remote service, or sent through a proxy. It asks for `workspace:read` and `agent:read` to know which workspace and chat is focused; file access comes from the worker's own Node permissions.

## Develop

```sh
orca plugin validate .
orca plugin test .          # parser unit tests
orca plugin check .         # manifest + contribution checks
npx tsc -p .                # type-check
orca plugin dev watch .     # load into Orca, print logs, reload on save; Ctrl-C unloads
```

Loading a trusted worker requires approval in Orca. `orca plugin dev watch .` reloads on save and keeps the approval for later code edits; new access needs a new approval.

## License

MIT © 林垂铨 (Lin Chuiquan)
