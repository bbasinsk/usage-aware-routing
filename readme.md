# Usage-aware routing

Gives a coding assistant live subscription quota when it chooses subagent models, in any harness.
Quota comes from [CodexBar](https://github.com/steipete/CodexBar)'s bundled CLI.
Two adapters read it:

- A Claude Code and Codex hook. Orca, Paseo, T3 Code, and a plain terminal all run these CLIs, so the hook works in each of them.
- An [OMP](https://omp.sh/) plugin, which also guards the targeted strategy.

Balanced routing weighs task suitability and quota pressure together. It does not force a weaker model because its quota is healthier.

## Requirements

- macOS with CodexBar installed in `/Applications`, and the providers you route between enabled in CodexBar.
  Set `USAGE_ROUTING_CODEXBAR` to use a CodexBar CLI at another path.
- [Bun](https://bun.sh/) for the hook and the command-line tool.

## How it works

```text
CodexBarCLI usage --json ──▶ ~/.cache/usage-aware-routing/usage.json ──▶ cli.ts hook claude|codex
                                       (one shared snapshot)          └─▶ OMP plugin
```

- The snapshot refreshes when it is 10 minutes old, or when one of its windows resets.
- While the snapshot is younger than 30 minutes, a due refresh runs in the background, so a prompt never waits on CodexBar.
- A snapshot 30 minutes old or older is stale. Without a successful refresh, the context says that quota is unknown. It never ranks routes on stale numbers.
- If CodexBar fails, the hook reports the error on stderr and the session continues.

The context lists each window, its pace, saved reset credits, and a route order.
For each provider with saved reset credits, it says when the next one expires and whether it is "use it or lose it": it expires before the window after the provider's next scheduled reset ends, so it is lost unless used now. CodexBar gives Codex expiry as a timestamp and Claude expiry as display text ("Expires Mar 8 at 11:59 PM", local time, no year). A credit with no readable expiry is reported as not expiring.
Pace compares remaining quota with the fraction of the window still remaining.

## Routes

A route is a provider and a model family. A route is billed by its provider's shared windows and by any window named for its model family.

| Route | Windows that bill it |
| --- | --- |
| `claude: opus, sonnet, haiku` | Claude shared windows |
| `claude: fable` | Claude shared windows and the Fable window |
| `codex: gpt` | Codex windows other than Spark |
| `codex: spark` | Codex Spark windows |
| `antigravity: gemini` | Antigravity shared and Gemini windows |

Any other provider gets one route that all of its windows bill. A route with no window is left out.

In OMP, each agent is a route. The plugin resolves the agent's model and maps its OMP provider to a CodexBar provider: `anthropic` to `claude`, `openai-codex` to `codex`, `google-antigravity` to `antigravity`, and `xai` to `grok`.
Agents listed in `task.disabledAgents` and read-only agents are left out.

## Claude Code and Codex hook

Register the hook for the `SessionStart` and `UserPromptSubmit` events.
In `~/.claude/settings.json`:

```json
{ "type": "command", "command": "bun \"/path/to/usage-aware-routing/cli.ts\" hook claude", "timeout": 30 }
```

In `~/.codex/hooks.json`, use `hook codex`.
Codex runs a new or changed hook only after you trust it. Open an interactive Codex session and approve the hook.

The hook adds context at session start, after compaction, and on the next prompt after the advice changes: the strategy, the route order, a route's headroom by 5 points, or the snapshot going stale.

The hook only gives advice. It does not block subagent calls, so the targeted strategy is advisory in Claude Code and Codex.

## Strategies

Change the strategy from any terminal, or with `/quota-strategy` in OMP. All harnesses share it.

```sh
bun cli.ts strategy                    # show the current strategy
bun cli.ts strategy balanced
bun cli.ts strategy quality
bun cli.ts strategy targeted claude    # a provider CodexBar measures
```

- **Balanced** (default): prefer healthier quota routes for routine work when expected results are comparable. Prefer the stronger-fitting model when it improves correctness, judgment, or completeness, or reduces rework.
- **Quality**: pick the best-fitting model on capability alone. The context omits quota, and nothing runs CodexBar.
- **Targeted**: prefer the selected provider, also when it is behind its expected pace. It falls back when the provider has 10% or less left and no saved reset credits. In OMP, a task call that picks an off-target agent is rejected unless its instructions carry `[quota-route-exception: required specialization]`.

## Command-line tool

```sh
bun cli.ts status [claude|codex]   # print the context a session would get now
bun cli.ts refresh                 # measure usage through CodexBar now
```

## OMP plugin

```sh
omp plugin install 'github:bbasinsk/usage-aware-routing'
```

Start a new OMP session to load it. For development, load the working copy instead of the installed one:

```sh
omp --no-extensions -e ./extensions/usage-aware-routing.ts
```

## Local state

All state is in `~/.cache/usage-aware-routing/`. Set `USAGE_ROUTING_STATE_DIR` to move it.

| File | Purpose |
| --- | --- |
| `usage.json` | Shared quota snapshot, without account identity |
| `usage.json.lock` | Held while one process refreshes |
| `strategy.json` | Strategy shared by every harness |
| `sessions.json` | Context version each hook session last received |

## Trust

The hook and the plugin run CodexBar's CLI with your user permissions. CodexBar handles provider authentication.
The snapshot keeps quota figures only. It does not store account identifiers or credentials.

## Development

```sh
bun test
```

`tests/fixtures/codexbar-usage.json` is real CodexBar output with account identity removed.
