# Stopping a Turn, and Asking the User

## Stopping

`agent.stop()` (both `CodeAgent` and `DualAgent`) ends the running turn **now**. `chat()` then resolves — it does not reject — with `stopReason: 'stopped'` and a `[Task stopped by user]` reply. The exchange is added to the history and saved, so a following "continue" has something to go on. Calling `stop()` when nothing is running does nothing, and a `stop()` made straight after `chat()` is never lost.

What is cancelled:

| The turn is… | What stop does |
|---|---|
| waiting on a model call | aborts the HTTP request, including a stream in progress |
| waiting to retry (429, 5xx, `Retry-After`) or for the rate limiter | ends the wait; nothing more is sent |
| in the Worker's "retry with error feedback" loop | leaves the subtask |
| running a shell command (`bash`) | ends the command's **process group**: `SIGTERM`, then `SIGKILL` after 1 s (`taskkill /T /F` on Windows) |
| waiting on an MCP tool | rejects the call and sends the server `notifications/cancelled` |
| running a sub-agent (`spawn_code_agent`, `spawn_agent`) | stops the child, and its children |
| waiting for the user to answer `ask_user` | aborts the question's signal and stops waiting |
| part-way through a tool batch | skips the calls not yet started; a running one gets 2 s to wind down, then is no longer waited for |
| compacting the history | leaves the history as it was |

No further model call is made after a stop: no review, synthesis or conversation title.

What it cannot do: an MCP server that ignores the cancellation notification keeps working on that call inside its own process. A process that a *finished* command deliberately left in the background (`server > log &`) is not touched.

### How it works

Each turn runs inside an async scope carrying an `AbortSignal` (`src/core/abort.ts`). `ModelClient`, `MCPClient` and the tool scheduler read it from there, so agent code does not pass it around, and nested agents link to their parent's signal. To cancel your own calls, pass `signal` to `orchestrator.chat()` or `mcpClient.executeTool()`, or wrap work in `runWithAbortSignal()`.

Code that catches errors around a model or tool call must let a stop through:

```ts
} catch (error) {
  if (isAbortError(error) || currentAbortSignal()?.aborted) throw error;
  // …handle a real failure
}
```

## Asking the user (`ask_user`)

A host that can show a question gives the agent an `askUser` handler. Only then is the `ask_user` tool offered to the model (with guidance to use it sparingly); the CLI and the HTTP server supply none.

```ts
const agent = new CodeAgent({
  orchestrator, workspace,
  askUser: async (questions, { signal }) => {
    // Show the questions. Close them if `signal` aborts.
    return [{ id: 'q1', selected: ['SQLite'], custom: 'in one file' }]; // or null: the user skipped
  },
});
```

`DualAgent` takes the same option; its Worker and any sub-agents inherit it, as do `CodeAgent`'s child agents.

- A request holds 1–4 questions. Each has up to 6 suggested options (it may have none), and `multiSelect` says whether several may be chosen. Hosts should always offer a free-text answer.
- Arguments are read leniently: one bare question, options as plain strings, or JSON sent as a string all work.
- The call runs alone in its tool batch, and the turn waits as long as the user takes.
- The model reads the answers as the tool result; `null` tells it to use its own judgement and say which assumption it made.

Tests: `src/core/stop.test.ts`.
