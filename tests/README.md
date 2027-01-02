# JS-Interpreter Test262 ES5 Tests

Zero-dependency test harness for running the official ECMAScript 5 conformance
suite (`tc39/test262`, `es5-tests` branch) against JS-Interpreter.

All test tooling lives in `tests/`. The upstream Test262 suite is cloned into
`tests/test262-es5-tests/` and ignored via `tests/.gitignore`.

## Files

- `fetch_test262.sh` — Shallow-clones `tc39/test262` (`es5-tests` branch, pinned to commit `7da91bceb9ce7613f87db47ddd1292a2dda58b42`).
- `core.mjs` — Pure ES module (no `node:*` imports) shared between Node and a future web runner: metadata parsing, `$INCLUDE` resolution, harness loading, single-test execution, section summaries, and baseline diffing.
- `worker.mjs` — Node `worker_threads` executor wrapping `core.mjs`.
- `run_test262.mjs` — Zero-dependency Node CLI runner with parallel execution and per-worker wall-clock watchdog timeouts.
- `serve.mjs` — Tiny zero-dependency `node:http` local server for the web UI.
- `web/` — Browser-based Test262 ES5 UI (`index.html`, `style.css`, `app.mjs`, `worker.mjs`) reusing `core.mjs` and Web Workers.
- `baseline.json` — Recorded non-passing results for regression tracking.

## Setup

Requires Node.js (with ESM and `worker_threads` support). No `npm install` is needed.

```sh
./tests/fetch_test262.sh
```

## Usage

Run the full ES5 suite (non-`intl402`, both non-strict and strict modes) against `acorn.js` + `interpreter.js`:

```sh
node tests/run_test262.mjs
```

Common options:

```sh
# Run a specific chapter or substring (repeatable)
node tests/run_test262.mjs --filter ch07 --filter ch14

# Test the Closure-compiled bundle (acorn_interpreter.js)
node tests/run_test262.mjs --compiled

# Run only non-strict or only strict mode
node tests/run_test262.mjs --mode non-strict
node tests/run_test262.mjs --mode strict

# Include intl402 tests (excluded by default)
node tests/run_test262.mjs --include-intl

# Show error messages for all deltas or all non-passing tests
node tests/run_test262.mjs --verbose
node tests/run_test262.mjs --filter ch14/14.1 --show-all

# Run in-process (single thread) for debugging
node tests/run_test262.mjs --filter ch14/14.1 --jobs 1

# Adjust step limit / wall-clock timeout
node tests/run_test262.mjs --max-steps 2000000 --timeout-ms 15000

# Refresh the baseline after intentional changes
node tests/run_test262.mjs --update-baseline
```

## Baseline & exit codes

`baseline.json` stores the suite commit, mode, summary counts, and only
**non-passing** test keys (`<path>::<mode>` -> failure/timeout code) to keep
diffs small and readable.

Every run compares against `baseline.json` and reports all changes:
- **Regressions:** expected pass -> fail or timeout
- **Fixes (unexpected pass):** expected non-pass -> pass
- **Status changes:** expected non-pass -> different non-pass code
- **Removed from suite:** baseline entry no longer present (full runs only)

Exit code is **lenient**:
- `0` if there are no regressions (even if fixes or status changes occurred — they are still printed).
- `1` if any regression or fatal runner error occurs.

## Web UI

Start the zero-dependency local server (binds to `127.0.0.1` only):

```sh
node tests/serve.mjs
# or choose a different port:
node tests/serve.mjs --port 8080
```

Then open `http://127.0.0.1:8000/` in your browser. Features:
- Run the full suite or filter by comma-separated substrings in parallel Web Workers.
- Switch between `interpreter.js` and `acorn_interpreter.js`, and between `both` / `non-strict` / `strict` modes.
- Live progress bar, per-section breakdown (click any section to filter results), and wall-clock watchdog timeouts.
- Baseline comparison tabs for **Regressions**, **Fixes**, **Changes**, and **Removed** tests.
- Inline Test Inspector showing metadata, error details, full test source, and a **Re-run test** button.
- **Download baseline.json** button to export results locally (the server itself is read-only).

## Baseline summary

Recorded against `7da91bceb9ce7613f87db47ddd1292a2dda58b42` (`mode=both`,
`intl402` excluded, `interpreter.js`, ~4m 12s on 8 cores, no harness workarounds):

- **Total:** `18,189 / 22,084` passed (`82.4%`)
- **Failed:** `3,810` (`3,611` runtime, `116` parse, `80` negative-no-throw, `3` negative-mismatch)
- **Timed out:** `85` (`69` step limit, `16` wall-clock watchdog — sparse-array loops in `ch15/15.4.4.14`–`15.4.4.20`; a few sit right around the 10s wall-clock threshold under load)
- **Harness failures:** `0`

## Architecture note

`core.mjs` contains no `node:*` imports, so both `run_test262.mjs` (Node CLI)
and `web/` (browser Web Workers via `serve.mjs`) reuse the exact same
`parseTestRecord`, `getTestModes`, `runSingleTest`, and `compareWithBaseline`
functions.
