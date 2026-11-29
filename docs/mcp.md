# MCP server: your coding agent checks its own edits

[Back to the README](../README.md)

Your coding agent renamed `checkout_completed`. Your tests passed. Headcount didn't.

`headcount mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server on stdio, so any agent that speaks MCP can ask Headcount about the experiment while it edits: what it must not rename, whether its change still lets Flagsmith count every arm, and what the one-line fix is. No dependencies; it is the same CLI as everything else here.

## Configure your MCP client

Most clients take a JSON block like this in their MCP server settings:

```json
{
  "mcpServers": {
    "headcount": {
      "command": "npx",
      "args": ["-y", "github:ayushagarwalhere/headcount", "mcp"]
    }
  }
}
```

From a checkout of this repository, or with the package installed as a dev dependency:

```json
{
  "mcpServers": {
    "headcount": {
      "command": "node",
      "args": ["/path/to/headcount/action/bin/headcount.mjs", "mcp"]
    }
  }
}
```

If your MCP client takes a command line instead of JSON, the command is `npx -y github:ayushagarwalhere/headcount mcp`. **Do not use `npx headcount`:** the npm package named `headcount` is someone else's.

Every tool takes `cwd`, the absolute path of the app's repository (the folder with `.headcount/experiment.json`), so one server works for every repository on the machine. `check` and `mutate` need Docker the same way `headcount run` does; the other tools need only Node 20+.

## Tools

| Tool | When the agent calls it | Cost | Returns |
|---|---|---|---|
| `explain_experiment` | Before editing code that reads the flag, tracks events or identifies users | well under 1 s, files only | The flag and its variations with their split, each metric's exact event name and where the code sends it today, the audience traits identify() must send (for example: trait `country` must be one of GB, US, DE), and the rules in plain words |
| `lint` | After every such edit, and again after fixing | under 1 s, no Docker | `ok`, error and warning counts, and each finding with `file`, `line`, `rule`, `cause`, `message` and the `fix` to apply (from the [agent skill](agent-skill.md)); `base` or `diff_file` adds the changed line |
| `check` | Before saying the change is ready, when Docker runs | 1 to 3 min with the pre-migrated image (`headcount prepare`), up to about 10 min cold | `verdict` pass or fail, failing checks, each cause with `file:line` and its fix, one-click line edits, and the paths of `summary.md`, `result.json`, `report.html`. Sends `notifications/progress` (one per log step) when the request carries a `progressToken`. Without Docker it returns a tool error saying so |
| `suggest_fix` | After a failed check, for ready-made edits | under 1 s | Exact one-line edits for causes on added lines (event name, trait key or value case, seconds timestamp), from [src/suggest.mjs](../action/src/suggest.mjs) |
| `mutate` | To judge whether the tests would catch a broken experiment | `list: true` under 1 s, no Docker; a full run is one check per mutant | The mutants (with patches in list mode), or the score: how many of them the check catches. See [mutate.md](mutate.md) |

`check` takes `test_command` (the same command as the workflow's `test-command:` input) or `driver: "http"`, and optionally `workers`, `base`, `diff_file`, `min_per_arm`, `port` and `out_dir`. Like the agent skill's helper, it will not start when a stack under Headcount's compose project is already up (it may be someone else's run) unless the call passes `replace_stack: true`, and it runs one check at a time. Cancelling the request (`notifications/cancelled`) stops the run; if its teardown does not finish, the next run removes the stack.

Problems the agent can correct (a missing argument, a folder that does not exist, no Docker, a run that could not reach a verdict) come back as tool results with `isError: true` and a sentence on what to do. Every result has the text for the model and the same data as `structuredContent`.

## Example transcript

The agent edits `public/lib/store.mjs`, then lints (`→` client to server, `←` server to client; shortened):

```text
→ {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"your-client","version":"1"}}}
← {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{"listChanged":false}},"serverInfo":{"name":"headcount","title":"Headcount","version":"1.0.0"},"instructions":"Headcount checks that a code change still lets Flagsmith count its A/B experiment. ..."}}
→ {"jsonrpc":"2.0","method":"notifications/initialized"}
→ {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"lint","arguments":{"cwd":"/work/shop"}}}
← {"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"headcount lint: 1 error, 0 warnings (5 files, 40 ms).\n\nERROR metric-event-not-sent at public/lib/store.mjs:5 ..."}],"structuredContent":{"ok":false,"errors":1,"findings":[{"file":"public/lib/store.mjs","line":5,"rule":"metric-event-not-sent","cause":"event-name","message":"Metric \"Checkout Completion\" counts the event checkout_completed; no code sends it, and public/app.mjs:67 sends checkoutCompleted instead ...","fix":"Send the metric's exact event name at the conversion point ..."}]},"isError":false}}
→ {"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"check","arguments":{"cwd":"/work/shop","test_command":"npx playwright test"},"_meta":{"progressToken":"c1"}}}
```

## Protocol

Newline-delimited JSON-RPC 2.0 on stdin and stdout; logs go to stderr, and stdout carries nothing but protocol messages. The server exits when stdin closes.

It serves both eras of the specification:

- **2026-07-28** (current): no handshake. Each request carries `_meta["io.modelcontextprotocol/protocolVersion"]` and `_meta["io.modelcontextprotocol/clientCapabilities"]`; `server/discover` returns the supported versions, capabilities and instructions; results carry `resultType: "complete"` and `_meta["io.modelcontextprotocol/serverInfo"]`. An unsupported version gets `-32022` with `data.supported` and `data.requested`; a request missing the capabilities gets `-32602`.
- **2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05**: `initialize` (answered with the client's version when it is one of these, otherwise 2025-11-25), `notifications/initialized` and `ping`.

Methods: `initialize`, `server/discover`, `ping`, `tools/list`, `tools/call`; notifications `notifications/initialized` and `notifications/cancelled`. Errors: `-32700` parse error, `-32600` invalid request (including batches), `-32601` unknown method, `-32602` unknown tool or malformed params, `-32603` internal error.

Tests: [action/test/mcp.test.mjs](../action/test/mcp.test.mjs) spawns the server the way a client does, speaks both eras, lints the sample app (clean) and a copy with [`event-name-case.patch`](../sample-app/faults/event-name-case.patch) applied (one `event-name` finding at `public/lib/store.mjs:5`), and checks the error codes. It never starts Docker.
