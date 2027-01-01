# Contributing to Run Phantom

Thanks for helping make Run Phantom better. Bug reports, fixes, docs, examples and
new features are all welcome.

## Ways to contribute

- **Report a bug.** Open an [issue](https://github.com/RunPhantom/Run-Phantom/issues/new/choose)
  with steps to reproduce. Remove API keys, prompts and other private data first.
- **Ask a question or share an idea.** Use [Discussions](https://github.com/RunPhantom/Run-Phantom/discussions).
- **Fix something.** Issues labelled
  [`good first issue`](https://github.com/RunPhantom/Run-Phantom/labels/good%20first%20issue) and
  [`help wanted`](https://github.com/RunPhantom/Run-Phantom/labels/help%20wanted) are a good place to start.
- **Propose a larger change.** Open an issue or discussion before writing a lot of
  code, so we can agree on the approach first.
- **Report a security problem** privately, as described in [SECURITY.md](./SECURITY.md).

## Set up a development environment

You need Git and [Bun](https://bun.sh) 1.4.0 or newer.

```bash
git clone https://github.com/<your-username>/Run-Phantom.git
cd Run-Phantom
bun install --frozen-lockfile
bun run dev
```

The UI runs on <http://localhost:5948> and the daemon on `127.0.0.1:5947`. To fill
the app with real-looking runs, use the bundled example in
[`examples/tool-agent`](./examples/tool-agent/README.md), or choose **Load sample
runs** in the app.

## Project layout

| Path | What lives there |
| --- | --- |
| `src/` | Daemon: Express API, OpenTelemetry ingest, SQLite storage, pricing, Playground, MCP tools, CLI |
| `app/` | React UI (Vite, Tailwind) and Playwright end-to-end tests in `app/tests-e2e/` |
| `tests/` | Bun unit and integration tests |
| `drizzle/` | Database migrations |
| `examples/` | Instrumented example agents for TypeScript, Python, Go and Rust |
| `docs/` | Guides for hooks, evaluations, verification and more |

## Before you open a pull request

Run the checks that CI runs:

```bash
bun x tsc --noEmit
(cd app && bun x tsc --noEmit && bun run typecheck:e2e)
bun run lint
bun run test
bun run build
```

For UI changes, also run the affected Playwright specs. The end-to-end daemon
serves the built UI, so build first. The browser has to be installed only once:

```bash
bun run build:ui
cd app
bun x playwright install chromium
bun x playwright test tests-e2e/<spec>.spec.ts --project=chromium
```

Pull request checklist:

- Keep each pull request focused on one change.
- Add or update tests for behaviour you change. Do not skip or disable tests.
- Attach before and after screenshots for visible UI changes.
- Do not add dependencies without explaining why in the pull request.
- Changes to `.github/workflows/` and release configuration need a maintainer to agree first.
- Never commit API keys, `.env` files or captured private data.

<details>
<summary><strong>Make a release</strong></summary>

A maintainer does this on a Mac, because the builds for macOS need its `codesign`.

1. Give `package.json` a version that no release had before. An installed program
   keeps its pages in a folder named after the version.
2. Run `bun run package:release`. It builds each system and writes the archives and
   `SHA256SUMS` to `build/release`. It needs the network, for the licence of Bun.
3. Try it: serve that folder as `latest/download` from a local web server and run
   `RUNPHANTOM_RELEASES_URL=http://127.0.0.1:PORT sh install.sh --install-dir DIR`.
4. Publish a release with the tag `vX.Y.Z` and every file of that folder.
   `install.sh` does not see a draft, and without `--version` also no pre-release.

</details>

<details>
<summary><strong>Qualify an installed binary</strong></summary>

Browser journeys use a fresh source daemon by default. To qualify an installed
executable, first run `bun scripts/build-bun.ts` on the target host, then run:

```bash
bun scripts/qualify-native.ts --binary=/absolute/path/to/runphantom --sha256=<artifact-sha256> --output=/absolute/path/to/new-receipts-directory
```

The command stops if a tracked file has changes that are not committed.
The output directory must have an existing parent and must not already exist.
Compute the SHA256 from the artifact you intend to test. The command runs the
fresh-store and live reconnection journeys in Chromium with one worker and
zero retries. Append managed journey filenames such as `connection-readiness.spec.ts`
to select other tests. Each test runs a copied executable outside the checkout
with its own empty working directory, profile and database; start and cleanup
receipts record the artifact hashes, process identity, listener and actual exit.
Missing artifacts, wrong digests, skipped journeys and incomplete cleanup fail
qualification. Optional provider credentials are blank during these tests.

For a direct Playwright invocation, set `RUNPHANTOM_E2E_RUNTIME=installed`,
`RUNPHANTOM_E2E_BINARY` to an absolute executable path and
`RUNPHANTOM_E2E_SHA256` to its SHA256. Source remains the default and is labelled
as source in receipts. The qualifier owns each copied daemon through a
private authenticated fixture channel and closes those handles even if the
Playwright runner is interrupted. It accepts only pinned fixture start/stop
jobs; it cannot execute arbitrary commands or terminate supplied PIDs.
Catchable SIGINT/SIGTERM also closes the runner and fixtures. Abrupt SIGKILL
of the qualifier or host shutdown cannot run cleanup and is not covered by
this JavaScript lifecycle guarantee. Selected native journeys qualify only the
host and features actually executed; other architectures, Windows, Linux and provider
acceptance require their own runs. Windows records the requested working
directory separately because CIM does not expose an observed process cwd.

</details>

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/) with an
imperative subject of 72 characters or fewer, for example:

```
fix: keep the span drawer open when a run updates
```

Common types are `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build` and
`chore`. In the body, explain the problem, the cause and how you verified the fix.

## Review and merging

A maintainer reviews every pull request. CI must pass the "Typecheck, lint, test,
build" check before a pull request can merge. We may ask for changes; that is a
normal part of review, not a rejection.

## Code of conduct

Everyone taking part in this project is expected to follow the
[Code of Conduct](./CODE_OF_CONDUCT.md).

## License

Run Phantom is released under the [MIT License](./LICENSE). By contributing, you
agree that your contributions are licensed under the same terms.
