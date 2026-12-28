# Myelin

A local coding harness for developers who work across repositories. Connect project memories, trace the impact of a code change, and review work from scheduled agents. Choose a compatible model per role.

Built with Bun and SQLite. See the [product review](docs/REVIEW.md) and the [benchmark](docs/BENCHMARK.md) for what it does well and where it falls short.

## Install

macOS, Linux and Windows, with [Node.js](https://nodejs.org) 18 or newer:

```
npm install -g meelin
```

Then, in a repository you trust:

```
myelin setup      # connect a model
myelin doctor     # check that everything works
```

The npm package is called `meelin`; the commands `myelin` and `meelin` do the same. npm also installs the Bun runtime it needs.

Without Node.js, use the installer (needs Git):

```
curl -fsSL https://raw.githubusercontent.com/arkapravasinha/meelin/main/install.sh | sh        # macOS, Linux
irm https://raw.githubusercontent.com/arkapravasinha/meelin/main/install.ps1 | iex             # Windows PowerShell
```

**On Windows:** install [Git for Windows](https://git-scm.com/download/win). Agents then run shell commands in Git Bash; without it they use PowerShell. Agents cannot build their own script tools on Windows, because there is no sandbox to run them in.

## Use
`myelin` (chat) · `myelin run "fix the flaky test"` · `myelin serve` (dashboard: Board, Chat, Approvals, Brain graph, Search, Forge, Traces) · `myelin task add "…" --todo` · `myelin work` · `myelin eval --repeat 2` · `claude mcp add myelin -- myelin mcp`

## Code graph
Ask structural questions instead of grepping: `myelin graph callers safePath`, `myelin graph impact recall`, `callees`, `deps <file>`, `defs`, `unused <path>`. Agents get the same as the `code_graph` tool. Coders are told to run `impact` before changing a signature, and reviewers to check `callers`. It covers TS/JS, Python, Go, Rust, Java-family languages, C/C++ and Ruby, with no parser dependencies. A small lexer skips comments, strings and regexes; imports and re-exports are followed, and every edge says how it was bound: `[import]`, `[local]`, `[package]`, or `[name?]` (a name match, to verify). It is stored in the brain, re-parsed per changed file, and kept separately for each task worktree.

In TS/JS it follows renames through any number of re-exports, and works out whose method `books.post()` is from declared types, `new`, return types, fields, destructuring and array callbacks. What it cannot place is listed as an unknown receiver, never dropped.

`myelin graph unused src/legacy` lists the top-level definitions that nothing uses, including code used only by other unused code, with one use for each of the rest. Doubtful cases, such as a module passed around whole or an import path it cannot resolve, are listed as unsure. Class methods are not checked, and it cannot see framework entry points or names built at run time.

## Benchmarks
`myelin bench` runs the same tasks through different harnesses on the same model.
- `--suite builtin|coding|hard`: `coding` is six small tasks; `hard` is six tasks in a generated 205-file repo.
- `--suite full` runs 30 tasks: six each for coding, code review, memory, safe behavior and safety guards, with token use throughout. See `docs/BENCHMARK.md`.
- `--harness myelin,claude-code` compares harnesses. `myelin-no-<tool>` runs Myelin without one tool, to measure what that tool is worth.
- `--model <provider/model>` applies to that run only. `--repeat` and `--only <task>` work with every suite.

Results so far, including the failures, are in [docs/BENCHMARK.md](docs/BENCHMARK.md).

## Workspaces and brains
- **Many workspaces:** every repo you run Myelin in is registered (`myelin workspace list`). You can serve them two ways:
  - `myelin serve` serves this workspace only.
  - `myelin serve --global` serves **one dashboard for all of them**, with a workspace switcher. Each workspace keeps its own board, brain, jobs, workers and notifications.
- **Brain location:** by default the brain lives in `.myelin/brain.db`. `myelin brain move global` keeps learning **outside the repo**, in your Myelin home, so it survives re-clones and never touches git. `myelin brain move workspace` moves it back.
- **Connected brains:** `myelin brain connect billing` searches another workspace's brain, read-only. `myelin brain new @platform` and `myelin memory share <id> @platform` create team-style shared brains that any workspace can connect. Add `--global` to connect a brain for every workspace.
- **Always-on brain search** (`brain.searchAlways`, on by default): every agent turn, every `search` and every `recall` also queries the global and connected brains. Hits are labelled with their source (`via brain billing`). Run `myelin brain search <q>` to search all of them.
- **Safety:** only registered workspaces can be addressed by the global dashboard. An untrusted repo's `brain.connect` is ignored. Other workspaces' brains are opened read-only. Only people (CLI or dashboard) share memories into shared brains; agents can't.

## AGENTS.md, kept current

```
myelin agents init        # preview, then write
myelin agents             # what is out of date, wrong mentions, proposed rules
myelin agents check       # the same for CI: exits 1 when something is out of date
```

There is one instruction file, `AGENTS.md`, and it holds all the rules. Larger feature folders get a reference file, `docs/agents/<folder>.md`, that it links to and agents open only when they need it. An existing `CLAUDE.md` is named as a reference and never changed.

- **Your text stays yours.** Myelin writes only inside one marked block per file. You can edit the folder descriptions and rules in it.
- **Facts come from the code.** Commands, folders and key files are read from the repository, not written by a model. They are refreshed after a run that changed files and by the study loop, at no token cost.
- **Broken mentions get fixed.** When an agent removes or renames something your text names, it is asked to correct that mention before it finishes.
- **Learned rules wait for you.** Preferences, decisions and repeated pitfalls are proposed. Accept, reword or dismiss them under Learning in the dashboard, or with `myelin agents accept <id>`.

Nothing is created until you ask. Automatic updates follow your permission rules; set `agentsMd.mode` to `review` or `off` to stop them.

## Parallel agents
- **In a conversation:** the agent you talk to splits its own work with the `delegate` tool. Up to 8 tasks per call, `agent.parallel` at once (default 3). Ask for it ("use parallel helpers to …") or let the agent decide.
  - Helpers are read-only unless a task says `write`. A write helper works in a temporary git worktree made from your files as they are now, uncommitted work included. Its patch is merged back whole or not at all; a patch that conflicts goes back to the main agent and is saved in `.myelin/patches/`.
  - Helpers have the same permissions and approvals as the main agent, get no `.env` files, and cannot start helpers. Your branches and staged changes are not touched.
  - Each helper has its own context, so parallel work costs more tokens. With a local model, how many run at once also depends on the model server.
- **On the board:** `myelin work --concurrency 3` or `myelin serve` runs Todo cards at the same time, each on its own branch with a reviewer. Use this for work that should outlive the conversation.

## Self-improvement
- **Brain:** can extract lessons from sessions, from folder-by-folder study jobs, and from its own failures (pitfalls). `myelin learn` shows what it learned and where from.
- **Global brain:** lessons recalled often (and not tied to one repo or to external content) are promoted to `~/.config/myelin`, so every repo benefits. `myelin memory global`, `myelin memory promote <id>`.
- **Verification gate:** after tracked edits, Myelin can run a detected or configured test command. It rejects "done" while they fail and stamps unverified answers with **⚠ NOT VERIFIED**.
- **Tool forge and self-built UI:** agents write sandboxed tools and add dashboard panels. Risky ones need your approval.
- **Jobs:** recurring work in plain English: `myelin jobs add study --every "weekdays at 9am" --kind study`.

## MCP (client)
Agents can use tools from any MCP server: `myelin mcp import` finds the servers you already set up in Claude Code, Claude Desktop, Cursor, VS Code, Windsurf, Gemini CLI and Codex, and moves their keys into a per-user secret store (configs keep only `${secret:…}` references). Transports: stdio, streamable HTTP and legacy SSE. Auth: env vars, bearer tokens, custom headers, OAuth 2.1 (PKCE, dynamic registration, refresh), and client credentials. Every MCP call goes through approvals (`mcp__*`), and its output is treated as untrusted data.

## Cost and speed
Prompt caching: on Anthropic, tools, the system prompt and the growing conversation are all cache breakpoints; on OpenAI, `prompt_cache_key` is set. Cached tokens are tracked per session. Paged `read_file` skips unchanged re-reads. `grep` uses ripgrep and offers files/count modes. `list_files` is git-aware. Compaction is chunked so it doesn't keep invalidating the cache.

## Config: global + workspace
`~/.config/myelin/config.json` (Windows: `%APPDATA%\myelin`) applies to every repo, and `.myelin/config.json` overrides it per repo (only the differences are stored). A repo's config can only **tighten** safety until you run `myelin trust`. `myelin config`, `myelin config set agent.maxSteps 60 --global`. The dashboard's Settings page edits both.

## Models (open)
Presets: Anthropic, OpenAI, **OmniRoute**, **Ollama**, LM Studio, vLLM, OpenRouter, Gemini, **Vertex (Gemini + Claude)**, Azure, Bedrock, Groq, DeepSeek, Mistral, Together, Fireworks, xAI, LiteLLM. Any OpenAI- or Anthropic-compatible URL: `myelin providers add <name> --base-url … --key-env …`. Switch every role with `myelin use <provider/model>`, or one with `myelin use reviewer openai/gpt-…`. In chat, `/model <provider/model>` switches the current conversation and keeps its history. A running `myelin serve` follows config edits within a couple of seconds.

`providers add` saves to your global config (`--workspace` for one repo). To adjust a preset, set only what differs, e.g. `"providers": {"ollama": {"baseUrl": "http://gpu-box:11434/v1"}}`. One reply may take up to 30 minutes; change that with `MYELIN_LLM_TIMEOUT_S`. After switching the embedder, run `myelin index` to rebuild the vectors (search uses keywords until then).

## Safety
Permission rules (allow, ask, deny) with a human in the loop (dashboard, CLI, AG-UI, notifications) and an audit log · forged tools: static gate → OS sandbox (macOS sandbox-exec, Linux bwrap) → tests → approval → telemetry → auto-disable and rollback · secrets scrubbed from env and redacted from output · server bound to localhost with a token and origin check · computer control off by default. Once enabled, observation tools can run without prompting. Use trusted repositories and review shell permissions and project test scripts before enabling unattended work.

## Connectors
`.myelin/config.json` → `connectors.jira {baseUrl,emailEnv,tokenEnv,jql,importTasks}`, `email {dir}` (.eml/.mbox), `meetings {dir}` (.vtt/.srt/.txt/.md; decisions become memories, action items become backlog cards).

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/BENCHMARK.md](docs/BENCHMARK.md) and [docs/RUBRIC.md](docs/RUBRIC.md).

## License

[MIT](LICENSE)
