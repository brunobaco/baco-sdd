# Stage 4: Delivery, Acceptance and Delta Reconciliation

Stage 4 has two milestones: **4A (before homologation/merge)** and **4B (after homologation)**.

## Milestone 4A: Acceptance Report, CI and Merge

1. **Single verification battery:**
   - Run `baco run-tests` (or `--affected` only when permitted by track and `tests.full_paths`; Track `critica` foundation or `full_paths` hits always require the full battery).
   - If `app.smoke` is configured, run `baco run-tests --smoke`.
   - Run `baco trace --spec <spec> --qa <qa.md> --delivery <ENT-NNN> --out <trace.json>` for every spec in `plano.md`. Note: `trace` automatically checks any frozen `inherited_manuals` in `aprovacao-plano.md`.
2. **Acceptance report (`aceite.md`):**
   - Run `baco acceptance-report <ENT-NNN> --target <target-branch> --trace <t1.json>... [--qa <q1.md>...]`.
   - If exit code is 1 (verification failure) or 2 (gate/provenance blocker), resolve the blocker first. Post-verdict `baco qa-evidence` additions inside `## Evidências` preserve the code verdict, but always re-run `trace` and `acceptance-report` afterwards.
   - Fill the `## O que muda para o usuário` slot directly in plain pt-BR (1 short paragraph, user-visible outcomes only, no jargon). No separate subagent is needed.
3. **Push and CI check:**
   - Push `baco/<ENT-NNN>` as a standalone `git push` command (never chained with `&&`).
   - Wait for CI in one call: `baco ci-wait <branch> --max 540` (repeat only on exit 2; never poll in a short loop).
4. **Merge gate (`baco merge-check`):**
   - Run `baco merge-check <ENT-NNN> --target <target-branch> [--pr <number>]`.
   - Target `integration`: if `delivery.integration_merge: auto` and `merge-check` exits 0, merge into `branches.integration` and tag `entrega/<ENT-NNN>`. Otherwise ask the human (`gates.before_pr`).
   - Target `main`: **immutable gate `merge_main`** — always present `aceite.md` summary (criteria proven, manual tests pending, review verdict, risks) and wait for explicit human approval before merging.
5. **Smart homologation check (4A -> 4B transition):**
   - Never ask the person to manually test in homologation something that only happens under simulated race conditions or network failures, purely internal changes (cleanup, refactoring, test stabilization), or behavior already 100% covered by automated tests.
   - **Auto-advance to 4B (no homologation pause):** after merging into integration (and publishing, if applicable), if the delivery has **no new pending human manual scenario** (excluding `inherited_manuals` and `qa.specialist`) **and no user-visible UI/flow change** requiring human verification in homologation, proceed **automatically from 4A straight into Milestone 4B** (reconcile, close the board, clean branches, and report the delivery already closed). The immutable `merge_main` gate still applies whenever promoting to `branches.main`.
   - **Pause for homologation only when warranted:** if there is a real new human manual test or a user-visible UI/flow change to verify in homologation, update state (`baco state set <ENT-NNN> --stage reconcile --status waiting_human` + `baco state render <ENT-NNN>`), describe objectively in 1-2 plain sentences what changed in practice (no task jargon), list only the actual human checks, and state the current state, exact next step, and recommended action ready to execute upon confirmation.

## Milestone 4B: Post-Homologation Closeout and Delta Reconciliation

Entered automatically after integration merge when no human homologation check is needed, or after the person confirms homologation (and records any remaining manual tests with `baco qa-evidence`):

1. **Deterministic closeout (`baco reconcile-close`):**
   - Preview with `baco reconcile-close <ENT-NNN>`, then apply with `baco reconcile-close <ENT-NNN> --apply` (updates `docs/catalogo-de-specs.md`, records cost/timeline if `extensions.cost` is enabled, and syncs the board if `extensions.board` is enabled).
2. **Delta `reconciler` (conditional by track):**
   - Track `direta`: skip if no spec/ADR changed and no homologation divergence occurred.
   - Track `padrao`: run `reconciler` ([reconciler.md](../roles/reconciler.md)) only if specs/ADRs evolved or homologation revealed divergences.
   - Track `critica`: always run delta `reconciler` post-homologation to verify catalog, QA, ADRs and lessons.
3. **Cleanup:**
   - Run `baco cleanup-branches <ENT-NNN>` (preview), then `--apply` to remove merged task branches/worktrees and run declared `cleanup.commands`.
   - Mark state finished: `baco state set <ENT-NNN> --status done` + `baco state render <ENT-NNN>`.
