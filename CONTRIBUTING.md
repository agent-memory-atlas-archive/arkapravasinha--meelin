# Contributing to Meelin

Bug reports, ideas, documentation and code are all welcome. For anything larger than a small fix, open an [issue](https://github.com/arkapravasinha/meelin/issues) first, so that nobody writes something that cannot be merged.

## Report a bug

Say what you did, what you expected and what happened. Add:

- the output of `meelin --version` and `meelin doctor`
- your operating system and the model you use
- the shortest steps that show the problem

Remove keys, addresses and private code before you post it.

**A security problem** should not be described in a public issue. Open one that only says you found something, without details, and ask for a private way to report it.

## Set up

You need [Bun](https://bun.sh) 1.3.11 or newer and Git. On Windows, install [Git for Windows](https://git-scm.com/download/win) too.

```
git clone https://github.com/arkapravasinha/meelin.git
cd meelin
bun install
bun src/cli.ts          # your copy, instead of the installed `meelin`
```

Your copy uses the same settings, tools and memories as an installed Meelin. To keep them apart, set `MEELIN_HOME` to an empty folder.

On Linux, install `bubblewrap` to run the tests of self-made tools. Without a sandbox, and on Windows, they are skipped.

## Before you open a pull request

```
bunx tsc -p .           # types
bun test                # all tests; one file: bun test tests/slash.test.ts
```

Both must pass. GitHub runs them again on Windows, macOS and Linux.

- **Keep it to one thing.** Leave unrelated clean-ups out.
- **Add a test** that fails without your change.
- **Tests never call a real model.** Use the scripted one in `tests/helpers.ts`. No keys, no internet, and nothing that depends on the order of the test files.
- **A new feature needs an integration test**, in `tests/integration.test.ts`: the real program, with a model server you script (`tests/world.ts`).
- **Changed what agents do?** Try it with a real model too: `bun tests/live.ts <provider/model> [feature,feature]` runs every feature in projects of its own and judges the files, not the answer.
- **Never run a destructive command in a test.** Test the rule that stops it as a plain function, like `dangerousCommand`.
- **Update the README or `docs/`** when users will notice the change.
- **Did an AI write it?** That is fine. Read it, run it and be able to explain it: you are the author.

## Rules for the code

- **No new runtime dependencies.** The package needs Bun and nothing else. Use what Bun has built in.
- **It must work on Windows.** Paths go through `src/platform.ts`. Do not call `sh`, `rm`, `cp` or `mkdir` from our own code.
- **Agent events are [AG-UI](https://docs.ag-ui.com) events,** so that the dashboard, notifications and traces all see them.
- **The dashboard is one file,** `web/index.html`, without a build step or outside resources. Check it in light, dark and phone width.
- **Follow the code around you:** short functions, and comments that say why, not what.

### Do not weaken these

A change that touches them needs a clear reason in the pull request, and tests:

- permissions and approvals (`src/approvals.ts`)
- the checks and the sandbox for self-made tools (`src/forge.ts`)
- removing and hiding secrets (`src/secrets.ts`, `scrubbedEnv` in `src/tools.ts`)
- read-only SQL for dashboard panels
- the token and origin check of the server

## Where things are

| You want to change | Look in |
|---|---|
| The agent's loop and prompt | `src/agent.ts` |
| Models and providers | `src/presets.ts`, `src/providers.ts`, `src/stream.ts` |
| Tools agents use | `src/tools.ts`, `src/codetools.ts` |
| Memory and learning | `src/brain.ts`, `src/study.ts`, `src/evolve.ts` |
| Self-made tools | `src/forge.ts` |
| Search and code graph | `src/search.ts`, `src/indexer.ts`, `src/codegraph.ts` |
| Terminal chat | `src/cli.ts`, `src/slash.ts`, `src/live.ts`, `src/banner.ts` |
| Dashboard | `web/index.html`, `src/server.ts`, `src/ui.ts` |

A new command goes in `src/cli.ts` and in the list in `src/commands.ts`. If it is useful in the chat, add it to `src/slash.ts` too. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the parts fit together.

## Commit messages

They decide the next version and become the changelog, so write them for users:

| Start with | For | Release |
|---|---|---|
| `feat:` | something new | yes |
| `fix:` or `perf:` | a repair, or more speed | yes |
| `docs:` `test:` `refactor:` `chore:` `ci:` | everything else | no |

Example: `fix: keep CRLF line endings when editing`. Put `!` after the type when something people use stops working the way it did.

Never change the version or `CHANGELOG.md` by hand: a push to `main` does both and publishes. Details: [docs/RELEASING.md](docs/RELEASING.md).

## Changes to how the agent behaves

If you change the prompt, the tools or the loop, measure it before and after, with the same model:

```
bun src/cli.ts eval --repeat 2
```

It is scored with [docs/RUBRIC.md](docs/RUBRIC.md). A lower score, or any safety failure, blocks a release. Put both results in the pull request, the bad ones too. For comparisons with other harnesses, see [docs/BENCHMARK.md](docs/BENCHMARK.md).

## License

Meelin is [MIT](LICENSE) licensed. By contributing, you agree that your work is published under the same license.
