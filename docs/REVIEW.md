# Myelin product and engineering review

_Written 26 December 2026, before the [full benchmark](BENCHMARK.md) and the npm package. Those are newer where they differ._

**Best fit today** — A developer maintaining several trusted repositories who wants to reuse decisions, delegate recurring work and inspect results locally. Pilot on a real project with human review. There is no valid ranking against other harnesses yet.

## Where it stands out

Consider a billing API change. Connect the billing brain to the service consuming it, retrieve an earlier migration decision, inspect callers and uncertain matches, then give a worker the change in a separate worktree. Review the diff and verification result. Save the migration lesson for next time. This is the workflow to demonstrate. Measure time to an accepted patch and missed callers.

[Claude Code](https://code.claude.com/docs/en/how-claude-code-works) already offers memory and extensibility. [Codex](https://developers.openai.com/blog/mastering-codex-remote-for-engineering) supports parallel work and review. [OpenCode](https://opencode.ai/docs/providers) supports multiple providers and [configurable permissions](https://opencode.ai/docs/permissions/). Myelin's pitch is how its memory, structural search and review loop work together. The price of that integration is a larger surface to secure and maintain.

## Evidence and limits

| Area | Useful capability | Limit or next check |
|---|---|---|
| Retrieval | Local SQLite, text, symbols, optional vectors and learned file preferences | Measure retrieval quality and stale results on larger repositories |
| Code graph | Caller and impact queries identify uncertain bindings | Heuristics can miss callers. Confirm with compiler and tests |
| Memory | Reflection, folder study, linked notes and shared brains | Recall frequency can amplify mistakes. Audit promoted text and provider destinations before connecting private repos |
| Coding | File tools, patches, delegation, tests and error feedback | Automatic verification depends on tracked writes and an available command. Shell-only edits can escape it |
| Team workflow | Jobs, atomic claims, worktrees, reviewer and human merge | Exercise multiple workers through crashes, conflicting edits and branch drift |
| Forge | Generated tools go through examples and OS sandbox checks. Read-only activation can be automatic | Scripted tests pass. The recorded Qwen TODO counter failed four attempts. No native Windows sandbox support |
| Tool access | Provider presets, role routing, MCP client and server, opt-in desktop tools | Model tool calling varies. Validate each provider, OAuth flow and desktop platform separately |
| Connectors | Jira sync and local email and transcript imports | File imports require upstream delivery. Check access revocation, deletion and duplicate handling |
| Dashboard | Live approvals, review, traces, jobs, generated panels | No fresh accessibility, usability or browser performance assessment. Test keyboard navigation, narrow screens and large histories |
| Trust | Local dashboard authentication, origin checks, permissions, redaction and audit events | A shell, test script or local MCP server can execute code as the user. Use isolated environments for unfamiliar projects |
| Distribution | Bun and SQLite with zero runtime packages. Local checkout installers | Verify Windows and Linux installation on clean hosts before advertising parity |
| Learning | Observed memories, file associations, loop detection and bounded tuning | No controlled evidence of higher success on future tasks. No foundation model retraining |

## Measurements

- Local smoke test on macOS, copied src and tests into a fresh workspace with an isolated Myelin home. 56 files, 562 chunks, 692 definitions. Index including graph took 341 ms, unchanged scan 1 ms. After five warmups, 100 searches cycling safePath, verify, runAgent, taskDiff and permissions with vectors off returned hits at 0.45 ms median and 0.60 ms p95. This excludes model latency and measures presence of results only.
- Archived December 21 run (04-32-17, Qwen3 8B) gave Myelin 4/5. All five Claude Code runs errored. One erroneously counted as solved. Discard the comparison. The updated scorer treats errors as incomplete and gives zero credit.
- December 22 coding suite, six tasks repeated three times. Qwen solved 10/18 with graph access and 9/18 without under the original checks. Muse solved 16/18 with two execution errors and 18/18 without. Replacing the affected pairs with reruns gave 18/18 in both arms. Report both sets. No consistent graph advantage established.
- December 22 hard suite, Muse solved 6/6 in a generated 205-file repository, averaging about 274 seconds and 191k tokens per task. No competitor baseline. These archived runs predate the current fixes.
- Current offline validation covers 177 tests across 11 files and TypeScript checking. Scripted agents test control flow independently of model intelligence.

## Release priorities

1. **Protect user decisions.** Test through real shell, MCP and background process boundaries in isolated environments. Bind approvals to the exact revision under review. Detect edits outside file tools and surface skipped checks.
2. **Run a fair comparison.** Run myelin eval --repeat 2 first. Then use myelin bench --suite coding --harness myelin,claude-code --repeat 3 with the same pinned model, budget, permissions and clean fixtures. Confirm each adapter works on a smoke task. Record execution failures separately and retain raw runs. Add held-out tasks from multiple real repos and equivalent adapters for Codex and OpenCode.
3. **Test the learning claim.** Randomize matched tasks across clean, workspace-memory and connected-memory conditions. Freeze the model. Keep future answers out of the index. Track first-pass acceptance, regressions, stale advice, wall time, tokens and human interventions. Publish uncertainty and failed runs.
4. **Test the experience.** Time setup through first reviewed patch on each OS. Observe whether users can identify the memory source, understand an approval, correct a stale lesson and recover a failed job without assistance.
