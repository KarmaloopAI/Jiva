# Jiva Changelog

Consolidated release history. For full per-release details, see the individual files in this directory.

## v0.3.56 — Latest
- `--resume <id>` for `jiva chat` and `jiva run`; leaving a session prints the command that resumes it
- `jiva run` takes every option `jiva chat` does, including `--harness` and `--plan`
- `--config` is read the same way by both commands, models and settings included
- Fixes: `/reset` in code mode no longer overwrites the previous conversation; `jiva chat` no longer exits silently when input ends mid-answer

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
