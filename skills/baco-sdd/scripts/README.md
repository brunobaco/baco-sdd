# BACO-SDD v2 Engine CLI Contract

Entrypoint: `node <skill>/scripts/baco.mjs <command> [args] [--json] [--cwd <dir>]`. Zero external dependencies (Node 22+).

## Exit Codes

| Code | Meaning |
|---:|---|
| `0` | Success / gate passed |
| `1` | Verification failure (invalid spec, test failure, contradiction, rejected review) |
| `2` | Human gate required, provenance block (`guard-tests`, stale trace/verdict, unapproved plan) or wait timeout |
| `3` | External review round limit exceeded (human decision required) |
| `4` | Missing prerequisite (e.g. `publish-tasks` before `approve-plan`) |
| `64` | Usage / invalid flag or argument |
| `65` | Environment / git / config / missing file / delivery not found |

## Layer Architecture

- `scripts/core/` — Portable SDD verification engine. Zero static imports from `ops/` or `extensions/` (enforced by `test/boundaries.test.mjs`).
- `scripts/ops/` — Multi-harness execution (`claude`, `codex`, `antigravity`), account rotation, worktrees, CI wait and guard verification.
- `scripts/extensions/board/` — Optional GitHub Project board sync (`extensions.board.enabled`).
- `scripts/extensions/cost/` — Optional transcript token/cost ledger (`extensions.cost.enabled`).

Runtime adapters are injected lazily by `baco.mjs` only when enabled; disabling an extension makes its command exit 0 cleanly with `ext.disabled`.

## Core Commands (`scripts/core/commands/`)

| Command | Summary |
|---|---|
| `init` | Auto-detect environment, generate v2 `.baco/config.yaml`, update `.gitignore` and catalog |
| `migrate-config` | Losslessly convert v1 `.baco/config.yaml` to v2 (`--dry-run`, `--backup`, `--force`) |
| `state` | Manage `.baco/state/<ENT-NNN>.json` (`init`, `show [--resume]`, `set`, `render` -> `progresso.md`) |
| `validate-spec` | Validate spec grammar, IDs, versions, history and QA cross-references |
| `spec-diff` | Compare two versions of a spec (added, changed, removed IDs) |
| `catalog` | Read or update `docs/catalogo-de-specs.md` (`get`, `set`) |
| `plan-summary` | Validate structured assignments and visual evidence, render the approval tables |
| `plan-freshness` | Check if specs referenced in `plano.md` changed since `base` |
| `approve-plan` | Freeze approved delivery portrait (`aprovacao-plano.md`) including `inherited_manuals` and `guard_allow` |
| `publish-tasks` | Deterministically create `tarefas/T-NNN.md` and optional GitHub issues (`--apply`, `--no-github`) |
| `check-branch` | Refuse work on protected branches (`main`, `master`, `develop`) |
| `guard-tests` | Differentiate `TAGGED_TEST_EXTENDED` (additive, exit 0) vs `TAGGED_TEST_WEAKENED` (exit 2), `SKIP_ADDED`, `UNTAGGED_ASSERTION_REMOVED` (`--allow`, `--allow-untagged`, `--allow-from-spec`) |
| `run-tests` | Run configured test layers with JUnit capture, queue serialization, `--quick`, `--affected` (enforcing `full_paths`), flaky retry and `--smoke` |
| `trace` | Map spec CAs + QA scenarios + JUnit XML + QA manual evidence + verified `inherited_manuals` into a trace JSON |
| `qa-evidence` | Append verified manual test results to `## Evidências` of `docs/qa/*.md` |
| `build-handoff` | Generate cold review request (`--mode pr` default in v2; `--check` for lean conference) |
| `import-verdict` | Parse and validate a review verdict file and generate `FIX-NN` tasks |
| `import-pr-verdict` | Import the latest `--mode pr` answer into `revisao/veredito-NN.md` |
| `waive-review` | Record explicit human review waiver tied to current `HEAD` |
| `review-round` | Prepare trace + review request for a delivery round |
| `fix-wave` | Group open review findings into fix tasks and worktrees (`--apply`) |
| `task-close` | Merge an approved task branch into `baco/<ENT-NNN>`, remove worktree and run quick tests |
| `acceptance-report` | Generate `aceite.md` with provenance freshness (including post-verdict QA evidence exemption) and plan portrait checks |
| `merge-check` | Final mechanical merge gate (traces, verdict/waiver, portrait, branches, cleanliness) |
| `progress` | Summarize delivery progress (`baco progress <ENT-NNN>`) and recent engine events (`eventos-ENT-NNN.jsonl`) |
| `reconcile-close` | Deterministic Stage 4B closeout (catalog SHA/version, optional cost/timeline and board sync) |

## Ops Commands (`scripts/ops/commands/`)

| Command | Summary |
|---|---|
| `harness-run` | Start, wait (`--max 540`) and audit external harness calls (`claude`, `codex`, `antigravity`) |
| `harness-answer` | Read and normalize a finished `harness-run` answer |
| `review-task` | Build task review request and optionally launch reviewer (`--start`) |
| `account` | List, pick, mark-spent and verify multi-account pools per harness and model family |
| `antigravity-task` | Prepare isolated Antigravity implementer settings and `antigravity-guard.mjs` hook |
| `ci-wait` | Wait for GitHub Actions CI run in one call (`--max 540`) |
| `check-stalled` | Detect stalled deliveries or expired session locks |
| `queue-status` | Inspect machine-wide browser test queue lock |
| `worktree-remove` | Safely remove a clean task worktree (never forces over dirty edits) |
| `cleanup-branches` | Remove merged delivery/task branches and run hash-confirmed `cleanup.commands` (`--apply --resources`) |
| `verify-guards` | Test all guard hooks across Claude Code, Codex and Antigravity |

## Optional Extension Commands (`scripts/extensions/`)

| Command | Config Toggle | Summary |
|---|---|---|
| `board` | `extensions.board.enabled` | Mirror delivery and task issues onto GitHub Project board (`--apply`) |
| `cost` | `extensions.cost.enabled` | Track and measure token/time usage from Claude Code, Codex and Antigravity transcripts |
