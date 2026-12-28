# Releasing

Push to `main`. The `publish` workflow tests on Windows, macOS and Linux. If users would notice the change, it then sets the next version, updates `CHANGELOG.md`, tags the commit, publishes to npm, creates a GitHub release with the test results, and installs the new version from npm on Windows and Linux.

## Which version

| Commit message | Example | From 0.1.0 | From 1.2.3 |
|---|---|---|---|
| `fix:` or `perf:` | `fix: keep CRLF line endings` | 0.1.1 | 1.2.4 |
| `feat:` | `feat: add a dark theme` | 0.2.0 | 1.3.0 |
| `!` after the type, or `BREAKING CHANGE:` in the text | `feat!: new config format` | 0.2.0 | 2.0.0 |
| `docs:` `chore:` `ci:` `test:` `refactor:` `style:` `build:` | `docs: explain brains` | no release | no release |
| anything else | `Fix the board` | 0.1.1 if `bin`, `src`, `web` or `package.json` changed | 1.2.4, same condition |

The biggest one since the last release counts. A commit with `[skip release]` is left out.

- **Choose the version yourself:** Actions → publish → Run workflow, then pick patch, minor or major. Use this for 1.0.0, from which breaking changes count as major.
- **After a release, run `git pull`:** the workflow adds a commit with the new version.
- **A publish that failed half way** (tagged, but not on npm) is finished by the next run. Start one by hand if you don't want to wait.
- **Never change the version by hand.**

Test results are on the page of every run, as downloadable JUnit files there, and in each GitHub release.
