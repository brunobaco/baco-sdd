# Configuration Schema v2 and Initialization

## 1. Starting a new project (`baco init`)

Run `baco init` (or `/baco:iniciar`) to configure `.baco/config.yaml` with automatic detection:

1. **Automatic detection (zero questions):**
   - Git branches (`main`/`master`, `develop`).
   - `package.json` test scripts (`vitest`, `playwright`, `jest`, `npm test`).
   - Existing `docs/` layout (`docs/specs`, `docs/qa`, `docs/arquitetura`, `docs/catalogo-de-specs.md`).
   - Installed AI CLIs (`claude`, `codex`, `agy`).
2. **Short human choices (at most 6 questions for non-detectable settings):**
   - Language (`pt-BR` default or `en`).
   - Delivery target (`integration` if `develop` exists, else `main`) and `delivery.integration_merge` (`ask` or `auto`).
   - Risk rules (`planning.risk.arriscada`) and `review.focus.always` items.
   - Whether the product calls external AI models (`product.uses_ai: true|false`).
   - Tool split across builder and reviewer harnesses (`harnesses` and `roles`).
   - Optional extensions: GitHub Project board (`extensions.board`) and cost tracking (`extensions.cost`).
3. **Generated files:**
   - `.baco/config.yaml` (`schema_version: 2`, ~50 lines).
   - `.gitignore` entries: `.baco/junit/`, `.baco/logs/`, `.baco/state/`, `.baco/local.env`.
   - `docs/catalogo-de-specs.md` (only if absent).

During init identify disposable test resources and propose idempotent `cleanup.commands` restricted to inactive test artifacts or orphan test databases. Show exact commands and confirm their hash with `baco cleanup-branches --confirm-commands <hash>` only after human approval. Reconfirm on changes.
Never create legacy governance handbooks or empty placeholder folders.

## 2. Migrating from v1.x (`baco migrate-config`)

For projects with a v1 `.baco/config.yaml`:

1. Run `baco migrate-config --dry-run` and show the diff and summary to the user.
2. After confirmation, run `baco migrate-config --backup` (saves `.baco/config.v1.bak.yaml`).
3. The migration adds `schema_version: 2`, preserves all operational keys (`tests`, `tests_quick`, `tests.affected`, `tests.full_paths`, `review.focus`, `qa.specialist`, `ci.paths_ignore`, `cleanup.commands`, `harnesses`, `roles`, `provenance.ignore`, `delivery`, `product`), removes retired keys (`gates.project_start`, `gates.task_batch`, `review.mode`, `review.final_rounds_max`, `review.round5_importante`, `context.auto_handoff`), and moves `github.project` to `extensions.board`.
4. Existing `docs/specs/`, `docs/qa/`, `docs/catalogo-de-specs.md`, `docs/arquitetura/adr/` and `docs/entregas/` require zero changes.

## 3. Schema v2 Summary

```yaml
schema_version: 2
language: pt-BR              # pt-BR | en
docs_root: docs
tracker: [files]             # add github to create/link issues
branches:
  main: main
  integration: develop
  protected: [main, master, develop]
delivery:
  target: integration        # integration | main
  integration_merge: ask     # ask | auto
fast: false
ux:
  mode: suggest              # suggest (warn), required (block), off
  dir: docs/ux
context:
  by_tool: { claude-code: 245000, antigravity: 375000, codex: 300000 }
parallel: 3
gates:
  architecture: on
  plan: on
  each_task: off
  before_pr: on
  spec_approval: on          # immutable
  irreversible_action: on    # immutable
  merge_main: on             # immutable
manual_pending:
  main: block
  integration: warn
  "*": warn
provenance:
  ignore: []                 # never covers .baco/** or tests.patterns
tests:
  junit_dir: .baco/junit
  # <layer>: "<command>"
  # queue: [e2e_web]
  # affected: { unit: "<cmd>" }
  # full_paths: ["src/auth/**"]
review:
  external_rounds_max: 2
  last_round_importante: seguir
  task_rounds: { mechanical: 2, standard: 3, risky: 4 }
  pr: { reviewer: agente, auto_fix: true }
  focus: { always: [], suggestion: [] }
product:
  uses_ai: false
extensions:
  board: { enabled: false }  # set enabled: true, owner, number
  cost: { enabled: true }
```

## 4. Optional Extensions Isolation

- Setting `extensions.board.enabled: false` disables `baco board` and makes `hooks/board-sync.mjs` exit immediately as a no-op.
- Setting `extensions.cost.enabled: false` disables `baco cost` and skips cost ledger steps inside `reconcile-close`.
- Core commands never fail or require `board` or `cost` to be enabled.
