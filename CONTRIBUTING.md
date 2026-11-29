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
serves the built UI, so build first:

```bash
bun run build:ui
cd app && bun x playwright test tests-e2e/<spec>.spec.ts --project=chromium
```

Pull request checklist:

- Keep each pull request focused on one change.
- Add or update tests for behaviour you change. Do not skip or disable tests.
- Attach before and after screenshots for visible UI changes.
- Do not add dependencies without explaining why in the pull request.
- Changes to `.github/workflows/` and release configuration need a maintainer to agree first.
- Never commit API keys, `.env` files or captured private data.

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
