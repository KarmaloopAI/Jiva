# Jiva Changelog

Consolidated release history. For full per-release details, see the individual files in this directory.

## Unreleased
- New: saved permission rules. `permissions.deny` in the config turns tools off; `permissions.allow` stops `--ask` asking about them
- New: OpenCode Go as a provider in `jiva setup`, with the model list, per-model context window and clear plan-limit errors ([guide](../user-guides/OPENCODE_GO.md))
- Model requests now identify as `jiva/<version>`; a `Retry-After` longer than five minutes is reported instead of waited out
- Fix: `jiva persona install-skill` could crash or install a skill with files missing
- `archiver` 8 and `glob` 15: installing Jiva no longer warns about a deprecated `glob`

## v0.5.0 — Latest
- `--read-only` and `jiva chat --ask`; `jiva run` takes piped input; `--resume` lists conversations to pick from
- Dropped connections are retried; `jiva run --code` exits 1 when the model fails

## v0.4.1
- Security: the HTTP server now verifies every token; earlier versions did not. Upgrade if you run it
- CLI shell commands start in the workspace; `jiva run` keeps stdout for the answer; `mcp-shell.log` moved to `~/.jiva/logs`

## v0.4.0
- Needs Node.js 22 or newer; `jiva run` prints only the answer unless `--verbose`
- New: `--resume`, `--continue`, `--model`, `--add-dir`, `--quiet`, `jiva doctor`, `jiva run --output-format json`
- `jiva run` takes every option `jiva chat` does, including `--harness` and `--plan`
- Fixes: HTTP server filesystem start on a fresh machine; `/reset` in code mode no longer overwrites the previous conversation; dependency security updates

## v0.3.55
- `stop()` takes effect at once: in-flight model calls, retry waits, shell process groups, MCP calls and sub-agents are cancelled
- `ask_user` tool for hosts that can show the user a question
- Sarvam: v2 API, per-model limits for the Token Factory models, cost tracked in rupees

## v0.3.54
- Truthful per-turn usage/cost (provider → price list → your price → unknown), context size, saved-totals fix
- Compaction: manual `compact()` / `/compact`, code-mode cross-turn compaction, chat condense fixes
- Process safety: the agent can no longer kill its own Node.js process
- Deprecated `JivaAgent` (use `DualAgent` / `CodeAgent`); docs and example updated
- Parallel tool execution across all agent loops (shared scheduler, read-only bash/MCP detection, timing metrics)
- Latency fixes: async file tools, LSP outside file lock, non-blocking titles, faster startup
- OpenRouter first-class support: ranked upstream-provider routing, cost/served-by tracking
- Fix: session restore no longer resets conversation title/tokens; reset starts a new conversation
- Docker images ship example personas for sub-agent spawning
- Documentation restructured by audience

## v0.3.53
- Token tracking and evaluator harness improvements
- Workspace directive integration refinements

## v0.3.52 — v0.3.43
- Harness system (task validation with evaluator agent)
- Token usage tracking infrastructure
- Workspace directive integration
- Cloud deployment stability fixes

## v0.3.42 — v0.3.41
- Security updates and CI automation
- Bug fixes and dependency updates

## v0.3.4 — v0.3.3
- Code mode + two-agent system (major architecture change)
- General mode (Manager + Worker) stabilized

## v0.3.23 — v0.3.21
- Linux support fixes
- Dependency updates
- Bug fixes

## v0.3.2 — v0.3.1
- Cloud deployment + three-agent system (legacy)
- Bug fixes and quality improvements

## v0.2.1
- Dual-agent system (original architecture)

---

For detailed notes per version, browse the individual `.md` files in `docs/release-notes/`.
