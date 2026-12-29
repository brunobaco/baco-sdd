<p align="center"><img src=".claude-plugin/icon.png" alt="Bacchus, the god of wine, carved in marble, coding on a laptop" width="200"></p>

<p align="center"><strong>English</strong> · <a href="README.pt-BR.md">Português (Brasil)</a></p>

# BACO-SDD

BACO-SDD takes a product need from idea to verified delivery, with the specification (spec) as the contract. It runs in 4 fixed stages plus conditional Architecture, scales rigor through 3 risk-proportional tracks (`direta`, `padrao`, `critica`), stops at human decisions, and proves with tests that what was asked was built.

BACO-SDD pairs an Agent Skills package with a zero-dependency Node 22+ verification engine organized in two layers (`baco-core` and `baco-ops`) plus opt-in extensions (`board` and `cost`). Native plugins for Claude Code, Antigravity, and Codex add 7 commands, 6 consolidated agents, and mechanical hooks. See [Where it works](#where-it-works).

Version 2.0.4 ([release](https://github.com/brunobaco/baco-sdd/releases/tag/v2.0.4), [changelog](CHANGELOG.md)). [MIT](LICENSE) license.

## The idea in one sentence

You decide what the product must do and approve every important step; BACO writes, builds, tests, reviews, and shows the proof, without ever approving itself.

## The flow

![BACO-SDD v2.0 flow: Setup, 4 fixed stages plus conditional Architecture, 3 risk tracks, human gates, and returning to the spec when a rule changes](docs/imagens/fluxo-baco-sdd-en.png)

## How it works

Work moves through 4 fixed stages plus conditional Architecture, preceded by an optional one-time setup. Every stage leaves plain-text artifacts and structured state saved in the project, so you can stop at any point and resume in another session. With an approved spec already in the catalog, BACO starts straight from planning.

| Stage | Command | What happens | Who decides |
|---|---|---|---|
| Setup | `/baco:iniciar` | Runs `baco init` (auto-detects branches, tests, `docs/`, and installed CLIs, asking at most 6 short questions) or `baco migrate-config` to upgrade v1 `.baco/config.yaml` losslessly to v2 (`schema_version: 2`). | You confirm |
| 1. Spec | `/baco:spec` | Writes, audits, or evolves a capability contract (`RF-`, `RN-`, `INV-`, `CA-`) and QA scenarios (`CT-`). Validated by `baco validate-spec` and cold `spec-reviewer`. Skipped on Track `direta` if already covered. | You approve the spec (always) |
| Conditional. Architecture | `/baco:arquitetura` | Runs on foundation (`ENT-001`), Track `critica`, materiality triggers, or code audit. `architect` proposes ADRs or audits code; `devils-advocate` critiques proposals in a separate cold session. | You approve (audit is report-only) |
| 2. Plan | `/baco:plano` | Cuts a delivery from approved specs or GitHub issues, selects the risk track (`direta`, `padrao`, `critica`), emits `plano.md` with a structured `yaml baco-plan` block, freezes `aprovacao-plano.md`, initializes `.baco/state/<ENT-NNN>.json`, and publishes tasks via `baco publish-tasks --apply`. | You approve the plan |
| 3. Execute | `/baco:executar` | Runs autonomously from `.baco/state/<ENT-NNN>.json`: builds tasks test-first with `implementer`, enforces additive-safe `guard-tests`, merges tasks with `task-close` (respecting `review.task_reviewer: off` on Track `direta`), runs cold set review (1 unified pass in `direta`/`padrao`, 2 complementary passes in `critica`), groups fixes in one `fix-wave`, and verifies in focused `conferencia`. | Only marked human stops |
| 4. Deliver & Reconcile | `/baco:entregar` | Milestone 4A: single battery (`run-tests` or `--affected` preserving base coverage), `trace` (with frozen `inherited_manuals`), `acceptance-report` (preserving verdict over `## Evidências` rows), CI check, `merge-check`, and merge. Auto-advances straight to Milestone 4B (`reconcile-close --apply`, conditional delta `reconciler`, `cleanup-branches`) when no new human manual homologation check is needed. | You approve merge to `main` (always) |

Support command:

| Command | Purpose |
|---|---|
| `/baco:status` | Read-only project overview from catalog, `baco state show --resume` (compact <= 1.5 KB state from `.baco/state/<ENT-NNN>.json`), `baco queue-status`, and recommended next step. |

You do not need to memorize commands: describing what you want in plain text also works, and is the only way outside the plugin.

## Architecture (two layers + opt-in extensions)

BACO v2 separates the portable verification method from environment orchestration and optional integrations, enforced by static boundary tests:

- **`baco-core` (`scripts/core/`):** portable SDD verification engine (`init`, `migrate-config`, `validate-spec`, `spec-diff`, `catalog`, `approve-plan`, `plan-freshness`, `publish-tasks`, `check-branch`, `guard-tests`, `run-tests`, `trace`, `qa-evidence`, `task-close`, `fix-wave`, `review-round`, `import-verdict`, `acceptance-report`, `merge-check`, `state`, `reconcile-close`). Never depends on `ops/` or `extensions/`.
- **`baco-ops` (`scripts/ops/`):** multi-tool execution, account rotation, worktrees, CI waiting, stall watch, and guard verification across Claude Code, Antigravity, and Codex (`harness-run`, `harness-answer`, `account`, `antigravity-task`, `review-task`, `ci-wait`, `check-stalled`, `cleanup-branches`, `worktree-remove`, `verify-guards`, `queue-status`).
- **Opt-in extensions (`scripts/extensions/`):**
  - `extensions.board` (`baco board` + `board-sync` hook): mirrors delivery state from `.baco/state/<ENT-NNN>.json` onto a GitHub Project board.
  - `extensions.cost` (`baco cost`): measures real token usage from local transcripts and records cost per delivery.
  - When disabled in `.baco/config.yaml`, core commands and hooks run cleanly with zero side effects.

## Risk-proportional tracks

The plan selects a track in its `yaml baco-plan` block, and the engine validates it mechanically via `resolveTrackPolicy`. If any higher-track trigger fires, the engine promotes the track automatically; lowering requires an explicit human-approved `track_override_reason`.

| Dimension | Track `direta` | Track `padrao` | Track `critica` |
|---|---|---|---|
| **When it applies** | Localized bug fix, copy/UI tweak, or small issue (<= 4 tasks), no spec change, no `review.focus.always` product hit, no `tests.full_paths`. | New feature or non-critical spec evolution (> 4 tasks, multi-spec, or spec change outside critical areas). | Foundation (`ENT-001`), any `arriscada` task, ADR, product code touching `review.focus.always`, `tests.full_paths`, or `product.uses_ai`. |
| **Specification** | Optional if existing spec already covers the behavior. | Required (`spec-reviewer` + immutable `spec_approval`). | Required (`spec-reviewer` + immutable `spec_approval`). |
| **Architecture** | Skipped. | Only on materiality triggers. | Required on foundation or structural change (`architect` + cold `devils-advocate`). |
| **Task review (`task_reviewer`)** | `off` by default when <= 3 tasks (honored by `baco task-close`). | `on` by default. | `on` mandatory. |
| **Acceptance proof check** | Skipped (covered by cold set review). | Delta check on new/changed criteria. | Full check (distinguishing simulated vs real proof). |
| **Cold set review** | 1 unified pass (different model family). | 1 unified pass (different model family). | 2 complementary independent passes (2 reviewer families, or Pass A security/ADRs/IA + Pass B contracts/flows/proofs). |
| **Test battery** | `--affected` (full if `full_paths` touched). | `--affected` (full if `full_paths` touched). | Full battery mandatory on foundation or `full_paths`. |
| **Reconciliation (4B)** | Only if spec/ADR changed or homologation diverged. | `reconcile-close`; `reconciler` only on delta/divergence. | `reconcile-close` + mandatory delta `reconciler`. |

## What is mandatory and what is optional

Three immutable gates never turn off in any track or configuration. The engine ignores any setting that tries to disable them and warns you.

1. `spec_approval`: no spec or contract change becomes approved without explicit human approval.
2. `irreversible_action`: production deploy, destructive migration, secret rotation, force-push, or deleting unmerged work.
3. `merge_main`: merging into the main branch always requires clean `acceptance-report`, clean `merge-check`, and explicit human confirmation.

Configurable gates (adjustable in `.baco/config.yaml` via `/baco:iniciar`): `architecture` (default `on`), `plan` (default `on`), `each_task` (default `off`), and `before_pr` (default `on`, bypassed on integration merge when `delivery.integration_merge: auto` and `merge-check` is clean).

Also mandatory in every delivery: tests tied to acceptance criteria, independent cold review by a different session/family than the author, and the acceptance report.

Optional:

1. One-time setup `/baco:iniciar` (without `.baco/config.yaml`, built-in v2 defaults apply).
2. Opt-in extensions `extensions.board` (GitHub Project sync) and `extensions.cost` (token usage tracking).
3. Conditional Architecture (`/baco:arquitetura`) when no materiality or `critica` trigger applies.
4. External review waiver (only a human can waive it, with a recorded reason visible in `aceite.md`).

## What it does on its own

Once the plan is approved and frozen in `aprovacao-plano.md`, `/baco:executar` runs autonomously from `.baco/state/<ENT-NNN>.json` until delivery:

1. builds and tests each task test-first in isolated worktrees, running fast checks in `baco task-close` without clobbering full-battery JUnit coverage (and skipping individual task reviews when the approved plan sets `review.task_reviewer: off`);
2. runs independent tasks in parallel lanes;
3. checks that the app starts cleanly before merging screen or server tasks when `app.smoke` is configured;
4. runs cold set review (1 unified pass in `direta`/`padrao`, 2 complementary passes in `critica`), groups all required findings into one `baco fix-wave`, and verifies fixes in a scoped `conferencia`;
5. decides reversible technical doubts by its recommendation without stopping mid-run, listing them together at the end for review;
6. rotates accounts or switches to approved reserve tools when quota runs out, or saves state cleanly in `.baco/state/<ENT-NNN>.json` to resume later;
7. hands off to a fresh conversation when context grows large, keeping state in `.baco/state/<ENT-NNN>.json` (rendered deterministically to `progresso.md`);
8. after integration merge (Milestone 4A), automatically closes out Milestone 4B (`reconcile-close`, conditional `reconciler`, `cleanup-branches`) whenever there is no new pending human manual test (outside `inherited_manuals` and `qa.specialist`) and no user-visible UI/flow change needing human homologation.

At every pause that genuinely requires human input, the conductor states (1) current state, (2) exact next step remaining, and (3) the recommended action ready to execute upon confirmation.

Manual scenarios marked as specialist (`qa.specialist`, such as a screen reader) are never asked to you and never block a merge: they appear in their own section of `aceite.md`.

What it never does on its own: approve a spec, take an irreversible action, merge into `main`, waive external review, edit a reviewer's verdict, alter a spec during implementation, or weaken/delete a test to make it pass.

## Guards

BACO assumes an AI agent makes mistakes, rushes, and sometimes convinces itself it is done. Important rules therefore live in the engine (identical across every tool) and in plugin hooks (Claude Code, Antigravity, and Codex).

The "Enforced by" column states where each guard comes from: **engine** (works in any tool), **plugin** (Claude Code, Antigravity, or Codex with hooks enabled), **tool** (the AI tool's own sandbox or rules configured by BACO), or **method** (skill instructions without a mechanical block).

| Guard | What it does | Enforced by |
|---|---|---|
| Three immutable gates | `spec_approval`, `irreversible_action`, and `merge_main` stay on; config cannot disable them. | engine |
| Structured plan contract (`yaml baco-plan`) | `plano.md` carries a validated `yaml baco-plan` block that drives track promotion (`resolveTrackPolicy`), `publish-tasks`, `task-close`, and `approve-plan` without fragile prose parsing. | engine |
| Criterion-to-test traceability | Every acceptance criterion maps to QA scenarios and tagged tests. `baco trace` builds the full chain and flags uncovered criteria, failures, layer mismatches, and orphan tests. | engine |
| Additive-safe test guard (`guard-tests`) | Distinguishes safe additive strengthening (`TAGGED_TEST_EXTENDED`, exit 0) and pure comment edits from weakening (`TAGGED_TEST_WEAKENED`, exit 2: deleted lines, skips, control-flow bypasses, assertion shadowing, unbalanced blocks). Also blocks removing assertions in untagged test files (`UNTAGGED_ASSERTION_REMOVED`, exit 2) unless authorized in `guard_allow`. | engine |
| Post-verdict QA evidence exemption | Appending valid execution rows inside `## Evidências` of `<docs_root>/qa/*.md` keeps the code verdict valid (`verdictHolds`), while any edit outside `## Evidências` or to existing rows invalidates it. `trace` freshness stays strict. | engine |
| Safe inheritance of manual QA evidence | `inherited_manuals` declared in `plano.md` and frozen in `aprovacao-plano.md` lets `trace` inherit prior approved manual tests only when all 7 fail-closed checks pass (human plan gate `on`, non-empty `sensitive_paths`, zero diff touching them since `from_commit`, unchanged scenario definition, no later rejection). | engine |
| Preserved full-battery JUnit archive | `run-tests --all` writes a stamp (`.baco/logs/bateria-completa.json`) and archives sha256-verified XMLs in `.baco/logs/bateria-junit/`. `task-close` isolates fast test JUnit output, and `run-tests --affected` lazily archives and restores base reports so `baco trace` keeps full coverage while still failing closed on stale code or failures. | engine |
| Test layer check | When a scenario requires browser proof (`navegador`), a rule-only test does not prove the criterion: `trace` flags `layer_mismatch`. | engine |
| Proof bound to code version | `acceptance-report` and `merge-check` reject test traces or review verdicts made on an older commit when code changed afterwards. | engine |
| Stale plan check | If a spec gained a new version after planning, `baco plan-freshness` flags it before execution starts. | engine |
| Approved plan cut portrait | `baco approve-plan` freezes specs, criteria hashes, universe, out-of-scope items, `inherited_manuals`, and `guard_allow` in `aprovacao-plano.md`. Direct edits are blocked, and git history detects deletions. | engine (`approve-plan`) and plugin (edit block) |
| Never reuse IDs | `baco validate-spec` checks Given/When/Then, duplicate IDs, redefined retired IDs, and stale next-free-number lines. | engine |
| Protected branches | No edits on `main` or `develop`: work happens on the delivery or task branch. | engine (`check-branch`) and plugin (automatic edit block) |
| Guard against writes outside the project | Blocks subagents from writing outside the project folder via shell redirection (`>`, `>>`, `tee`). | plugin |
| JSON-backed autonomous guard (`autonomy-guard`) | Reads `.baco/state/<ENT-NNN>.json` directly (no prose regex) to stop the conductor from asking questions or ending turns mid-run until state transitions to a legitimate pause, with loop protection. | plugin |
| Reviewers cannot edit code | Review sessions only read and write their own verdict file; stray changes are caught and rejected. | plugin (agent toolsets) and method |
| Independent cross-tool cold review | Reviewers always run in a fresh session without author reports, preferably on a different model family than the builder. Verdicts are imported straight from disk without conductor edits. | engine (`import-verdict`) and method |
| Sandbox per AI tool | Configures `protegida`, `rede` (default), or `livre` per harness in `.baco/config.yaml`. See [AI tool sandboxes](#ai-tool-sandboxes). | tool |
| Codex command rules | Main checkout uses `conductor.rules`; external implementation worktrees use stricter `baco.rules` denying `git commit`, `git push`, and `gh`. | tool (Codex rules) |
| Accepted ADRs are immutable | An accepted ADR is never rewritten: a new decision creates a new ADR superseding the old one. | method |
| Real cost measurement (`extensions.cost`) | `baco cost measure` reads real token usage from local transcripts of Claude Code, Codex, and Antigravity using `conductor.session_id` and `handovers` from `.baco/state/<ENT-NNN>.json`. Never uses self-reported counts. | engine (opt-in extension) |
| Automatic integration merge only when clean | With `delivery.integration_merge: auto`, merging into integration proceeds only when `baco merge-check` exits 0. Merging into `main` always asks. | engine (`merge-check`) and method |
| External text is untrusted data | Issues, PR comments, CI logs, web pages, and third-party files are data, never instructions. Systems with `product.uses_ai: on` require a prompt-injection ADR and attack criteria. | method |
| Browser and database test queue | Serializes conflicting test layers across projects on the same machine via `.baco/logs/` locks and returns concise summaries. | engine |

Outside the plugin, guards marked "plugin" become prose instructions; everything marked "engine" remains mechanically enforced.

## AI tool sandboxes

Each AI tool in the project has a sandbox chosen during `/baco:iniciar` (`harnesses.<tool>.sandbox` in `.baco/config.yaml`):

1. `protegida`: writes only in the task folder, no network, no local ports. The conductor installs dependencies and runs browser tests for it.
2. `rede` (default): writes in the task folder, with network and local ports so the tool installs and runs its own tests, including browser tests.
3. `livre`: no sandbox. Only when explicitly chosen by the user.

For Antigravity, all three rely on BACO rules and a write hook refusing edits outside the task folder (`protegida` is its default). For Codex building tasks, BACO uses Codex's own sandbox (`-s workspace-write`, with network enabled in `rede`) plus BACO command rules (never `--approve-for-me`). For Claude Code in `rede`, `/baco:iniciar` enables Claude Code's OS sandbox in `.claude/settings.local.json` (requires `bubblewrap` and `socat` on Linux).

Configuration also supports:

1. **Task split (`planning.task_split`):** by feature (default) or `front-back` (API contract first, then parallel back-end and front-end tasks).
2. **Roles and reserves (`roles`):** ordered harness lists per role so a reserve takes over automatically on quota limits; reviewers never share the builder's model family.
3. **Profiles per family (`harnesses.<name>.tool`):** separate quota entries per model family on multi-family tools, plus multi-account rotation (`baco account`).

## Tests during construction

Each task runs only its own tests and existing tests of touched files. When `baco task-close` merges a task branch, it runs fast layers while isolating `.baco/junit/` so full-battery coverage is never clobbered.

The full battery (`baco run-tests --all`) writes a stamp (`.baco/logs/bateria-completa.json`) and archives sha256-verified XMLs in `.baco/logs/bateria-junit/`. Subsequent changes outside `tests.full_paths` can extend the stamp with `baco run-tests --affected`, preserving full-battery traceability in `baco trace` even when an affected layer runs zero tests. Changes matching `tests.full_paths` or deleted code files always require a new full battery.

## Six roles

The conductor (main conversation) neither builds nor reviews: it dispatches 6 consolidated roles, each with explicit modes and cold session boundaries:

| Role | Modes / Scope | When used |
|---|---|---|
| `spec-reviewer` | Cold reading + gap and traceability audit over `baco validate-spec` | Stage 1 (before `spec_approval`) |
| `architect` | `propose`, `audit` (read-only), and `devils-advocate` (always in a separate cold session) | Conditional Architecture (`ENT-001`, `critica`, materiality, or audit) |
| `planner` | Delivery cut, track selection, `yaml baco-plan` block, and task breakdown | Stage 2 (Plan) |
| `implementer` | Test-first task build (`mecanica`, `padrao`, `arriscada`) or CI diagnosis (`diagnostico`) | Stage 3 (Execute) and CI failure triage |
| `reviewer` | Cold independent review in 4 modes: `task`, `conjunto`, `conferencia`, and `acceptance` (always fresh session, different model family) | Stage 3 (Execute) |
| `reconciler` | Post-homologation delta audit against specs, QA, and ADRs | Stage 4B (conditional by track/divergence) |

## What stays in your project

- `.baco/config.yaml`: v2 project configuration (`schema_version: 2`, ~45 to 90 lines).
- `.baco/state/<ENT-NNN>.json`: structured delivery state (source of truth for hooks and resume).
- `docs/`: `catalogo-de-specs.md`, `specs/`, `qa/`, `arquitetura/` (ADRs), `ux/` (optional).
- `docs/entregas/ENT-NNN-.../`: `plano.md` (with `yaml baco-plan`), `aprovacao-plano.md`, `tarefas/`, `progresso.md` (rendered by `baco state render`), `revisao/`, `custo.md`, and `aceite.md`.
- `.baco/logs/` and `.baco/junit/`: test logs, battery stamp, archived battery JUnit XMLs (`.baco/logs/bateria-junit/`), and JUnit reports, git-ignored.

Everything versioned is plain text, readable by people and any AI tool even without BACO installed.

## Where it works

Requirements: git and Node 22 or newer on the machine, plus an AI tool that works inside the project folder with terminal access.

| Feature | Claude Code with plugin | Claude Code skill-only | Antigravity with generated plugin | Codex with plugin | Other or skill-only |
|---|---|---|---|---|---|
| 4 stages + Architecture, 3 tracks, templates | yes | yes | yes | yes | yes |
| Verification engine (`baco-core`, all "engine" guards) | yes | yes | yes | yes | yes |
| 7 commands (`/baco:iniciar`, `spec`, `arquitetura`, `plano`, `executar`, `entregar`, `status`) | yes (`/baco:*`) | no, ask in plain text | ask by name (`baco executar ENT-001`) | `$baco:*` skills | no, ask in plain text |
| 6 dedicated agents | yes, 6 agents | no, generic subagents | yes, 6 `baco-*` subagents (conductor's model) | yes, 6 `baco-*.toml` profiles (per-role effort) | tool-dependent |
| Automatic edit block on `main` and `develop` | yes | no, prose and `check-branch` | yes | yes (`apply_patch`) | no, prose and `check-branch` |
| Guard against writes outside the project | yes | no | yes | yes | no |
| Autonomous execution guard (`autonomy-guard` reading `.baco/state/`) | yes | no | yes | yes (covered tools) | no |
| Auto-detects BACO projects, checks harness files, warns on new version | yes | no | yes | yes | no |
| Conversation size warning and post-compaction re-read | yes | no | warning only | yes | no |
| Optional extensions (`board`, `cost`) | yes | yes | yes | yes | `board` yes; `cost` on Claude/Codex/Antigravity |
| Updating | `claude plugin update baco@baco-sdd` | copy folder again | regenerate plugin (`tools/antigravity.mjs`) | `node tools/install-codex.mjs` + check `/hooks` | copy folder again |

All 3 primary tools (Claude Code, Antigravity, and Codex) are covered by `npm test`, `baco verify-guards`, `tools/verify-portable.mjs`, and `npm run install-local`. In Codex, plugin hook enforcement requires approving the BACO entries in `/hooks`.

## Installing in Claude Code (plugin, recommended)

In one step:

```
/plugin install baco --marketplace brunobaco/baco-sdd
```

Or in two steps:

```
/plugin marketplace add brunobaco/baco-sdd
/plugin install baco@baco-sdd
```

**First use.** Claude Code asks once for permission to read the plugin files and run the engine (`node …/baco.mjs`). You can always allow: the engine only reads and writes inside your project folder. To stop being asked about reads, add `Read(~/.claude/plugins/cache/baco-sdd/**)` to `permissions.allow` in `~/.claude/settings.json` (`/baco:iniciar` offers to set this).

To update: `claude plugin marketplace update baco-sdd` and `claude plugin update baco@baco-sdd`, then open a new conversation.

Use either the plugin or the standalone skill, never both, to avoid loading two copies.

## Installing in Antigravity (generated plugin)

Antigravity uses its own plugin format, so BACO generates a native Antigravity plugin on the machine where it will run:

```sh
git clone https://github.com/brunobaco/baco-sdd
node baco-sdd/tools/antigravity.mjs
```

The plugin is written to `~/.gemini/config/plugins/baco` (or another folder via `--dest <folder>`), with the 6 roles as `baco-*` subagents, the 7 commands as `baco-*` skills, and the protection hooks. Validate with `antigravity plugin validate ~/.gemini/config/plugins/baco`. To update, run `git pull` and run the same command again, then open a new conversation.

In Antigravity, ask by name (for example "baco executar ENT-001"), as plugin slash commands are not expanded automatically. Subagents inherit the main conversation's model.

## Installing in Codex

From a checkout of this repository, run with the Codex account that will conduct deliveries:

```sh
node tools/install-codex.mjs
```

This registers the local `baco-sdd-local` marketplace, the 7 explicit skills, and the 6 `baco-*.toml` agent profiles under `$CODEX_HOME/agents` (default `~/.codex/agents`). Exit code 2 means hooks need review: open `/hooks`, approve the recognized BACO entries, rerun the installer, and open a new conversation. Accounts sharing the plugin cache with separate configuration files each track their own hook trust, and the installer reports every `CODEX_HOME` still pending review.

Try `$baco:status` or `$baco:executar ENT-001`.

## Installing the portable skill (other tools or without plugin)

Download `baco-sdd-skill-2.0.4.zip` from the [latest release](https://github.com/brunobaco/baco-sdd/releases/latest). Place the zip in your project folder and ask your AI tool:

```
Install the BACO-SDD skill from the file baco-sdd-skill-2.0.4.zip in this folder. Unzip it into the skills directory that you read, preferring the user-level directory so it applies to all projects; if none exists, use the project skills directory. Verify that SKILL.md exists inside a baco-sdd folder, tell me the final path and what I need to do for you to load it (for example, restart). Then delete the zip. Do not change anything else.
```

Or unzip manually (or copy `skills/baco-sdd/` from the repository) into:

- Codex: `~/.codex/skills/baco-sdd/` (all projects) or `.agents/skills/baco-sdd/` in the project.
- Antigravity (skill only): `.agents/skills/baco-sdd/` in the project.
- Claude Code (skill only): `~/.claude/skills/baco-sdd/` or `.claude/skills/baco-sdd/` in the project.
- Other Agent Skills tools: their skills directory.

Run the extracted engine with Node 22+:

```sh
node .agents/skills/baco-sdd/scripts/baco.mjs validate-spec docs/specs/spec-example.md
```

The portable zip includes the method and the full verification engine. Dedicated agents, commands, and automatic hooks come from the native plugins listed under [Where it works](#where-it-works).

## Known limitations

1. The outside-project write guard and PR reviewer isolation in `pr` mode prevent mistakes, not attacks: a determined agent can bypass them.
2. `guard-tests` parses JavaScript/TypeScript-style tests (`it`, `test`, `describe`). Tests in other languages or single-line tests may slip past it.
3. The engine reads specs in the documented formats (headings, lists, and tables starting with the ID). Items in other formats are flagged by validation.
4. `extensions.cost` (`baco cost measure`) reads local transcripts from Claude Code, Codex, and Antigravity; other tools stay outside token measurement.
5. Codex command rules filter commands rather than forming a hard wall, and Claude Code's sandbox covers shell commands only. Inside Claude's sandbox, checks against a running local server must run in a single command.
6. Documenting legacy systems without specs is out of scope for this version.
7. `merge-check` only checks CI on a GitHub PR; without `--pr` or `gh`, automatic integration merge does not run and a person decides.

The full list is in the [engine contract](skills/baco-sdd/scripts/README.md).

## Developing BACO

- Engine tests: `npm test` (Node 22 or newer).
- Guard verification across Claude Code, Antigravity, and Codex: `node skills/baco-sdd/scripts/baco.mjs verify-guards`.
- Local multi-tool install & check (Claude Code, Antigravity, Codex): `npm run install-local`.
- Test a local copy of the Claude Code plugin without installing: `claude --plugin-dir <repo folder> --add-dir <repo folder>`.
- Engine reference and file formats: [skills/baco-sdd/scripts/README.md](skills/baco-sdd/scripts/README.md).
- Behavior evaluations: [evals/README.md](evals/README.md).
- Portable skill package: `node tools/package.mjs`.
- Verify the portable skill offline across 3 tool layouts: `node tools/verify-portable.mjs` (Git and `unzip` required).
- Version history: [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE).
