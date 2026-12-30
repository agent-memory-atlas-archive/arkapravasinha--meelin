# Hooks

Your own commands, run at fixed points while an agent works. Use them for rules that must always hold: a linter before "done", no commits on Fridays, a line in a log.

![Demo. A hook keeps the folder legacy/ frozen. The agent is stopped, reads why, and puts the new code in src/ with a test](images/demo-hooks.gif)

[Play as a video](images/demo-hooks.mp4)

```
meelin hooks add beforeFinish "bun run lint"
meelin hooks add beforeTool "bun scripts/check-commit.ts" --match "bash:*git commit*"
meelin hooks                           # list them
meelin hooks rm beforeTool 1           # remove the first one at that point
```

Hooks of a project run only after you trusted it once with `meelin trust`, because a cloned repository could bring its own. Add `--global` for a hook in every project; those always run. In the dashboard: Settings → Hooks & web.

| Point | When | What your command can do |
|---|---|---|
| `runStart` | before the first model call | What it prints is added to what the agent knows |
| `beforeTool` | before a tool runs | Exit code other than 0 stops the call. The agent gets what it printed as the reason |
| `afterTool` | after a tool ran | What it prints is added to the result the agent sees |
| `beforeFinish` | when the agent wants to end | Exit code other than 0 sends the agent back to work with what it printed, at most three times |
| `runEnd` | after the answer | For notices and logs |

Each command gets the event as JSON on standard input, in the project folder. It has 60 seconds; set `timeoutS` for more. `match` is written like a permission rule, one tool or pattern per hook: `edit_file`, `edit_file:src/**`, `bash:*git push*`, `mcp__*`.

A `beforeTool` hook that keeps one folder frozen:

```ts
// scripts/frozen.ts
const e = await Bun.stdin.json(); // { point, cwd, tool, args, … }
if (String(e.args.path).startsWith("legacy/")) {
  console.error("legacy/ is frozen. Change src/ instead.");
  process.exit(1);
}
```

```
meelin hooks add beforeTool "bun scripts/frozen.ts" --match "write_file"
meelin hooks add beforeTool "bun scripts/frozen.ts" --match "edit_file"
```

Only you can add hooks. Agents cannot. Hooks run as you, outside the sandbox. Several hooks at one point run in order, and the first failure stops there.
