# Stage 3: Autonomous Execution, Cold Review and Fix Wave

Stage 3 runs continuously from the first task through cold set review and conference, stopping only for immutable gates, explicit `human_stop` tasks, unrecoverable environment failures or exhausted retry limits.

## 1. Resuming a Delivery

1. Run `baco state show <ENT-NNN> --resume` (or `baco progress <ENT-NNN>` for v1 deliveries).
2. Update the conductor session in `.baco/state/<ENT-NNN>.json` (`baco state set <ENT-NNN> --conductor <harness>:<session> --status running`) and render `progresso.md` (`baco state render <ENT-NNN>`).
3. Never start building on a protected branch; ensure main checkout is on `baco/<ENT-NNN>`.

## 2. Building Tasks by Lane

For each ready task (all `depends_on` merged into `baco/<ENT-NNN>`), run up to `config.parallel` non-overlapping lanes:

1. Create an isolated worktree on `baco/<ENT-NNN>-T-NNN` from `baco/<ENT-NNN>`.
2. Dispatch `implementer` ([implementer.md](../roles/implementer.md)) with mode `build`, risk class (`mecanica` | `padrao` | `arriscada`), task file, scoped specs/QA and ADRs. Use the harness/model planned for the task (via native subagent or `baco harness-run start` per [ambientes.md](../ops/ambientes.md)).
3. The implementer works **test-first**: writes/updates tests tagged `[CA-...]`/`[CT-...]`, proves failure first, implements the minimum code to pass, runs quick tests (`baco run-tests --quick`), commits on the task branch and returns a short report.
4. Run `baco guard-tests --base <plan-base>` in the task worktree:
   - Exit 0 (`TAGGED_TEST_EXTENDED` additive strengthening is allowed): continue.
   - Exit 2 (`TAGGED_TEST_WEAKENED`, `SKIP_ADDED`, `UNTAGGED_ASSERTION_REMOVED`, `CONFIG_TESTS_CHANGED`): pass `--allow` / `--allow-untagged` ONLY for items frozen in `aprovacao-plano.md`; otherwise return to the implementer to fix.
5. **Task review (conditional by track):**
   - Track `direta` with <= 3 tasks: skip per-task review (covered by cold set review).
   - Otherwise: run `baco review-task <ENT-NNN> <T-NNN>` (or dispatch `reviewer` mode `task` in a fresh session, ideally another model family). Enforce `review.task_rounds.<class>` and `review.last_round_importante`.
6. Close and merge the task atomically with `baco task-close <ENT-NNN> <T-NNN>` (merges into `baco/<ENT-NNN>`, removes the worktree, runs quick tests). Update state: `baco state set <ENT-NNN> --task <T-NNN>:merged` + `baco state render <ENT-NNN>`.

## 3. Acceptance Validation (Before Set Review)

- Track `direta`: skip.
- Track `padrao`: dispatch `reviewer` mode `acceptance` (scope `delta` — new/changed CAs only) in a fresh cold session.
- Track `critica`: dispatch `reviewer` mode `acceptance` (scope `full` — all in-scope CAs, checking simulated vs real proof).
- Fix any real proof gap before running set review.

## 4. Cold Set Review (1 or 2 Passes by Track)

1. Run the delivery tests (`baco run-tests --affected` when allowed, or full battery if `full_paths` touched or Track `critica` foundation) and `baco trace` for every plan spec.
2. Prepare the review package with `baco review-round <ENT-NNN>` (builds `--mode pr` request under `.baco/logs/revisao-pr/` excluding `docs/entregas/**` and author reports).
3. Run cold review in fresh session(s) on another model family whenever configured:
   - **Track `direta` / `padrao`**: 1 unified pass (`reviewer` mode `conjunto`).
   - **Track `critica`**: 2 independent passes:
     - 2 distinct reviewer families when available, OR
     - Pass A (`seguranca-adr-ia`: security, `review.focus.always`, ADRs, AI safety) + Pass B (`contratos-fluxos-provas`: spec contracts, flows, proof quality).
4. Import verdict(s) with `baco import-pr-verdict <ENT-NNN>`.
5. **If `ajustes`:**
   - Group required fixes into one wave: `baco fix-wave <ENT-NNN> --apply`.
   - Implement each `FIX-NN` task on its branch, verify with `guard-tests`, merge with `task-close`.
   - Re-run tests/trace, prepare focused `conferencia` (`baco build-handoff <ENT-NNN> --mode pr`), run `reviewer` mode `conferencia` in a fresh session, and import verdict.
   - Residual `importante` findings after conference are ruled by the conductor and logged; residual `crítico` or `bloqueio` stops and asks the human (`baco state set <ENT-NNN> --status waiting_human`).
6. When set review is `aprovado`, advance to Stage 4: `baco state set <ENT-NNN> --stage deliver` + `baco state render <ENT-NNN>`.

## 5. CI Failure Triage

When CI fails in Stage 3 or 4, dispatch `implementer` in mode `diagnostico` on the failed log to classify `codigo` | `teste` | `ambiente` before changing code.
