# Test commands: reports and machine settings

Load this reference when you set or check the project's test commands (`tests`, `tests_quick`, `app.smoke` in `.baco/config.yaml`): in phase 0 ([configure-questions.md](configure-questions.md), question 7), in phase 3 when the stack sets them ([architecture.md](architecture.md)) and in phase 6 when a command fails to report ([implementation.md](implementation.md)).

## Known gap: each command must write its own JUnit file

The engine reads every `*.xml` in `tests.junit_dir` (default `.baco/junit`). It does not turn the command's output into a report (`baco run-tests` only saves that output to `.baco/logs/` for reading). So each test command must itself write its JUnit XML into `.baco/junit/`, for example with an output-file flag or variable. A bare `--reporter=junit` often prints to the terminal and writes nothing.

Examples (verify against the project's tool and version before using):
- Vitest: `npx vitest run --reporter=junit --outputFile=.baco/junit/unit.xml`
- Node test runner: `node --test --test-reporter=junit --test-reporter-destination=.baco/junit/unit.xml`
- Playwright: `PLAYWRIGHT_JUNIT_OUTPUT_FILE=.baco/junit/e2e.xml npx playwright test --reporter=junit`
- Jest (with `jest-junit`): `JEST_JUNIT_OUTPUT_DIR=.baco/junit npx jest --reporters=jest-junit`

Verify, do not assume: with the user's consent, run each command once and check that a new `.xml` appeared under `.baco/junit/` and that it lists the tests. If it did not, fix the command (flag or variable) and run again. In a project with no code yet the command cannot run; it stays unverified until the plan's skeleton task proves it with a clean install ([planning.md](planning.md), section 4, "Skeleton task"). If the user declines to run it, write the command and tell them it is unverified:

> Ainda não conferi se esse comando gera o relatório de testes na pasta certa. Sem isso, a conferência dos critérios de aceite não enxerga os testes. Posso rodar uma vez para checar?

Test titles must carry the criterion ID (`[CA-…]` or `[CT-…]`); that matters in phase 6, not here.

## Machine settings: `.baco/local.env`

Things that differ per machine (for example `PLAYWRIGHT_BROWSERS_PATH`, a local database URL for tests) go in `.baco/local.env`, one `KEY=VALUE` per line. `baco run-tests` loads it before each command. It is never versioned: add `.baco/local.env` to `.gitignore` and create the file only when there is something to put in it. If a test command only works with a path or variable specific to this machine, put it here, not in the command.

## Parallel batteries and memory limits (OOM)

Each layer runs in order by default. If adjacent layers have independent ports, writable files, services and test data, they can run together. In `.baco/config.yaml`, declare each such group with `tests.parallel`. A layer belongs to at most one group. The command order still determines the batches. Layers separated by a different group or a serial layer run in separate batches.

```yaml
tests:
  unit: 'node --test --test-reporter=junit --test-reporter-destination="$BACO_JUNIT_DIR/unit.xml" test/unit/*.test.mjs'
  rules: 'node --test --test-reporter=junit --test-reporter-destination="$BACO_JUNIT_DIR/rules.xml" test/rules/*.test.mjs'
  parallel: [[unit, rules]]
```

Every command of a grouped layer, including its `tests_quick` command, writes its top-level XML to the isolated directory in `BACO_JUNIT_DIR`. This applies when the layer runs by itself too. The engine publishes the reports to `tests.junit_dir` with a layer prefix so picking the same basename in two layers preserves both reports. Use the same report basenames in quick and full commands. A grouped layer cannot have `tests.database` or belong to `tests.queue`, including the default browser queue. Keep shared databases, shared ports and resource-heavy suites out of parallel groups. Test the setup with `baco run-tests --all` and check the resulting XML before using it in a delivery.

When multiple tasks run in parallel on a memory-constrained machine, running heavy test suites concurrently (for example two Vitest/Jest integration layers or two Playwright browser runs at once) can exhaust memory and get OOM-killed. To prevent this:
- Add every heavy test layer (not only `e2e`, also `integration` or bundler/database suites) to `tests.queue` in `.baco/config.yaml` so `baco run-tests` serializes them through the machine-wide queue.
- Cap runner worker counts in the test command (for example Playwright `--workers=1` or Vitest `--maxWorkers=2`).
- When running inside a sandbox that makes `/tmp` read-only, pass `BACO_QUEUE_DIR` to external implementers ([ambientes.md](ambientes.md), section 2) so all harnesses share one queue lock.

## Filtered runs after the complete battery

With a complete battery recorded in this checkout, a quick run or a run with arguments after `--` on the same clean code preserves the original XML in `tests.junit_dir`. The filtered XML goes into a subdirectory, listed in the summary and in `runs[].junitReports` with `--json`. Pass those paths with `baco trace --junit <file>` to inspect only that run. A new filtered failure (of a test that the battery's own reports do not show failing) or a skip of a previously executed test is also made visible to the default trace. A failed process with no failing case still blocks `baco merge-check`, as do new test failures or the loss of previously executed evidence to a skip. Only two passing re-runs of the same failed test can support the existing flaky-test exception. A new full battery clears the additional filtered failure and skip reports from the top level.

When the code changed, the previous XML is kept in a backup subdirectory of `tests.junit_dir` and the current filtered XML is published for the new code. In a task checkout with no battery stamp, filtered reports continue to go to the top level so the task's ordinary trace can read them. Keep the entire report directory ignored by Git.

## Battery extended by diff: `tests.affected` and `tests.full_paths`

After the full battery, a fix commit can be proven without running every layer again: `baco run-tests --affected` runs, per layer, only the tests related to the code files changed since the last proven commit (the battery's, or its last extension's), plus the tests that failed in the full battery, and on a pass records an extension of the stamp ([delivery.md](delivery.md), section 1A). It is optional: without `tests.affected` for every layer, nothing changes and the conductor runs `--all`.

With no code change and a battery failure still open, `--affected` only repeats the files that failed, until two passes ([implementation.md](implementation.md), section 6, "Unstable (flaky) failure"). The command then gets just those test files as arguments, with `BACO_AFFECTED_FILES` empty; a layer without `tests.affected` uses its full command with the files appended.

```yaml
tests:
  unit: 'npx vitest run --reporter=junit --outputFile=.baco/junit/unit.xml'
  e2e: 'PLAYWRIGHT_JUNIT_OUTPUT_FILE=.baco/junit/e2e.xml npx playwright test --reporter=junit'
  affected:
    unit: 'npx vitest related --run --passWithNoTests --reporter=junit --outputFile="$BACO_JUNIT_DIR/unit.xml"'
    e2e: 'sh scripts/e2e-afetados.sh'
  full_paths: [src/auth/**, src/permissoes/**, src/tenant.ts]
```

Contract of a `tests.affected.<layer>` command (run with `sh -c` at the repo root, like the other layers, with `.baco/local.env` loaded and the layer's queue and database locks). Affected layers run serially even with `tests.parallel` because commands may share top-level XML files.

1. Arguments: the engine appends, shell-quoted, the changed code files (repo-relative, the same rule as the stamp: everything except `<docs_root>/entregas/**` and Markdown under `docs_root`) and then the files of the tests of this layer that failed in the full battery, when JUnit identifies the file through `file` or a path in `classname`.
2. Environment: `BACO_AFFECTED_BASE` (the commit already proven), `BACO_AFFECTED_HEAD` (the commit being proven), `BACO_AFFECTED_FILES` (the changed files, one per line), `BACO_AFFECTED_FAILED` (the failed test files of this layer, one per line) and `BACO_JUNIT_DIR`.
3. It runs the layer's whole browser and profile set, the same as `tests.<layer>`, never the quick form: the extension stands in for the full battery.
4. It writes its JUnit XML into `$BACO_JUNIT_DIR`, even when no test is related (an empty suite is fine: use `--passWithNoTests`, `--pass-with-no-tests` or the runner's equivalent so that case exits 0). A report written straight into `tests.junit_dir` is moved by the engine, and the complete reports are put back byte for byte.
5. It must show every battery failure passing by name and file (`classname` can supply the file), or by name alone when the battery recorded no file. In particular, the engine refuses the extension when one of those tests is not in the report as passed, when anything fails, when a test that passed before is now skipped, or when no report was written.

Examples (verify against the project's tool and version, and run once by hand to confirm a test file given as argument runs):
- Vitest: `vitest related --run <files>` runs the tests that import the files, through static imports only; a test file given runs itself.
- Jest: `npx jest --findRelatedTests --passWithNoTests --ci --reporters=jest-junit` with `JEST_JUNIT_OUTPUT_DIR="$BACO_JUNIT_DIR"`.
- Playwright: browser tests seldom import the product code, so no tool can map a product file to them. A wrapper that runs only the given test files when every changed file is an e2e file, and the whole layer otherwise, is the safe shape:

```sh
#!/bin/sh
# scripts/e2e-afetados.sh: e2e tests related to the files BACO passes.
set -eu
export PLAYWRIGHT_JUNIT_OUTPUT_FILE="$BACO_JUNIT_DIR/e2e.xml"
for f in "$@"; do
  case "$f" in
    e2e/*) ;;
    *) exec npx playwright test --reporter=junit ;;
  esac
done
exec npx playwright test --reporter=junit --pass-with-no-tests "$@"
```

`tests.full_paths` lists globs (repo-relative; `**`, `*`, `?` and `{a,b}`; an entry without wildcards also covers its folder) whose change always needs the whole battery: `--affected` refuses and the conductor runs `--all`. The engine always applies its defaults, and the project's entries are added to them; a project cannot remove a default. The defaults cover migrations (`**/migrations/**`, `**/migration/**`, `**/db/migrate/**`, `**/schema.prisma`), dependency manifests and lockfiles of the common ecosystems (`package.json`, the npm, pnpm, yarn and bun lockfiles, Python, Go, Rust, Ruby, PHP and JVM build files), test runner and build configuration (`vitest.config.*`, `vite.config.*`, `playwright.config.*`, `jest.config.*`, `cypress.config.*`, `conftest.py`, `tsconfig*.json` and similar), committed `.env*` files, Dockerfiles and compose files, and `.baco/config.yaml`. The project adds its sensitive paths: login, permissions, data isolation between customers, payment, anything where a regression far from the changed file would be expensive. A deleted or renamed code file also refuses the extension.

The trade-off: the proof after a small fix takes minutes instead of the whole battery, but a regression in a test not linked to the changed files escapes until the CI on the final commit (which still runs the whole quick suite as the safety net, and the full one on the integration merge with `test_runs.ci_full: merge`) or homologation. `tests.full_paths` is what keeps that risk away from the paths where it matters most.

Evidence: the complete battery XML stays in `tests.junit_dir` untouched. Each layer of a recorded extension N adds its reports at the top as `.baco-extension-NNN@<layer>@<file>.xml`; `baco trace` and `baco build-handoff` read them with the complete ones, and a test an extension ran counts by its latest result (the reports of a filtered run, `.baco-filtered-*`, still count in full). A failed extension keeps its reports in a `.baco-affected-*` subfolder, listed in the summary, and offers nothing to trace. A new full battery removes both.
