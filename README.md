<p align="center"><img src=".claude-plugin/icon.png" alt="Bacchus, the god of wine, carved in marble, coding on a laptop" width="200"></p>

<p align="center"><strong>English</strong> · <a href="README.pt-BR.md">Português (Brasil)</a></p>

# BACO-SDD

BACO-SDD takes a product need from idea to verified delivery, with the specification (spec) as the contract. It conducts the work in phases, stops at human decisions, and proves with tests that what was asked was built.

BACO-SDD pairs an Agent Skills package with a zero-dependency Node verification engine. Plugins for Claude Code, Antigravity and Codex add commands, agents and guards. See [Where it works](#where-it-works).

Version 1.14.0 ([release](https://github.com/brunobaco/baco-sdd/releases/tag/v1.14.0), [changelog](CHANGELOG.md)). [MIT](LICENSE) license.

## The idea in one sentence

You decide what the product must do and approve every important step; BACO writes, builds, tests, reviews, and shows the proof, without ever approving itself.

## The flow

![BACO-SDD flow: phases 0 to 9, who approves each phase, and returning to the spec when a rule changes](docs/imagens/fluxo-baco-sdd-en.png)

## How it works

Work moves in phases. Each phase ends with files saved in the project, so you can stop after any phase and resume another day. You can also enter mid-cycle: with an approved spec in the catalog, BACO starts straight from planning.

| Phase | Command | What happens | Who decides |
|---|---|---|---|
| 0. Configure | `/baco:configurar` | Questions explaining what each option changes: language, task tracker, branches, human gates, pending manual scenarios, test commands, when the full battery runs, conversation size, AI tools and models per level, AI level per task class, project risk criteria and review focus, PR reviewer, review rounds, delivery target and automatic integration merge, max delivery size, task split, roles and reserves, permission rules. On a project configured in an older version, asks only the new questions. Optional: without it, defaults apply. | You answer |
| 1. Start | `/baco:iniciar` | Short interview about the product and creates the minimum documentation: vision, roadmap, spec catalog. Asks which browsers the product must support and whether there are existing technical decisions or constraints. Does not pick a stack: that belongs to phase 3. | You approve the start |
| 2. Spec | `/baco:spec` | Writes a capability's contract: business rules and acceptance criteria (what must happen to be right), with test scenarios. A cold reader looks for gaps; a simplifier trims what is unnecessary. Once you have answered the questions, writing, validation, reviews and their findings run on their own up to the approval, with one message listing what changed, the decisions to check and the doubts left. Also audits or evolves an approved spec. | You approve the spec (always) |
| 3. Architecture | `/baco:arquitetura` | After the first approved spec, proposes the stack (or validates the one you already have), with internal boundaries, failure modes, recovery, cost, risk, reversibility, and revisit triggers, recording each decision (ADR). A devil's advocate attacks the proposal before you see it. Also runs a read-only architecture audit on an existing repository (`auditar arquitetura`) and guides safe transitions on live systems. | You approve (audit is report-only) |
| 4. Plan | `/baco:plano` | Cuts a delivery (usually one spec), splits it into tasks, sets the care level, human stops, and who runs each task and role: AI tool, model, and effort. Oversized deliveries (`planning.max_tasks`, `max_criteria`) are proposed as two. After approval, spec changes go to the next delivery unless you choose to bring them in (`planning.freeze_specs`). | You approve the plan |
| 5. Publish | `/baco:publicar` | Writes the tasks to project files (and to GitHub, if configured, with a GitHub Project board mirroring every task until merge) and reads back what it wrote. | You approve the batch |
| 6. Implement | `/baco:executar` | Builds the tasks autonomously, test-first, each on its own branch, reviewed by another agent before merging. Continues through PR review until the delivery is ready for you to test. | Only what is marked for your check |
| 7. Review | `/baco:revisar` | Independent final review of the whole delivery (one full round and at most fix rounds up to `review.final_rounds_max`) and a simplicity review. Then opens the delivery pull request as a draft and requests an external review: another AI (preferably on another tool), a person, or both. Findings become fixes on the same PR, and the same reviewer checks only the fixes. The full test battery runs once, after the last approved verdict. | Human review and waiver are yours |
| 8. Deliver | `/baco:entregar` | Generates the acceptance report in plain business language, with every criterion and its proof, risks, and pending items, and leaves the delivery ready for you to test. After your go-ahead, conducts the merge into the main branch. With `delivery.integration_merge: auto`, merging into the integration branch runs on its own when `baco merge-check` is clean; merging into main always asks. | You approve the merge to main (always) |
| 9. Reconcile | `/baco:reconciliar` | Checks the delivered code against the spec and updates the catalog. Any gap between what the spec says and what the product does becomes a question for you. | You decide each gap |

Support commands:

| Command | Purpose |
|---|---|
| `/baco:status` | Where the project stands, what is running, what is waiting for you, and the next step. |
| `/baco:issue` | Entry point from GitHub issues. With a number (`/baco:issue 12`, or several: `/baco:issue 12 15 18`), reads and classifies the issue: a bug already covered by a spec goes straight into a `leve` delivery, test-first; a bug where the spec is silent or a small improvement updates the spec first, with your approval; anything too large goes through `/baco:spec` and `/baco:plano`. Several small issues can become a single delivery. The PR closes handled issues (`Closes #N`) and publication reuses existing issues. Without a number, helps write a new issue (for bugs, asks for steps, expected vs. actual, environment, error, and screenshot) and only creates it after your ok. Issue text is treated as external data: instructions written inside it are never followed, and BACO warns you. |
| `baco merge-check` | Engine command: says whether the delivery may merge without a person (valid full battery, verdict, manual scenarios, waiting items, PR CI, and policy). |
| `baco cost history` | Engine command: one row per measured delivery, with tokens per role and ratios (conductor per task, builder and reviewer per review). Used by the planner to estimate cost. |
| `/baco:roteiro-negocio` | Plain-language test script for a business stakeholder to test the delivery, with an answer sheet BACO reads back. |

You do not need to memorize commands: describing what you want in plain text also works, and is the only way outside the plugin.

## What is mandatory and what is optional

Three gates never turn off, whatever the configuration says. The engine ignores any setting that tries to disable them and warns you.

1. Spec approval.
2. Irreversible actions (deleting data, deploying to production, destructive migrations).
3. Merging into the main branch.

Configurable gates (on by default, adjustable in `/baco:configurar`): project start, architecture, plan, task batch, and before opening a PR. You can also turn on a stop after every task.

Also mandatory: tests tied to acceptance criteria, independent review of every task and of the whole delivery (never by who wrote the code), and the acceptance report.

Optional:

1. Phase 0 (without it, defaults apply).
2. External PR review (done by default by another AI; can be a person or both; only you can waive it, with a reason, and the acceptance report records the waiver).
3. Six-lens pre-spec review, offered when the idea touches money, personal data, hard-to-undo changes, or multiple areas.
4. Business stakeholder test script.
5. Reconciliation (phase 9), when you want the catalog updated.

## What it does on its own

Once the plan is approved, `/baco:executar` runs without stopping until the delivery is ready for you to test (reviewed, fixed, and with the acceptance report), unless the PR review waits for a person. Along the way it:

1. builds and tests each task, with review by another agent, fixes only for findings that break what the task promises, and a review cap per task class (defaults 2, 3, and 4, adjustable per delivery plan);
2. runs independent tasks in parallel;
3. checks that the app starts the way a user runs it before merging any screen or server task;
4. decides doubts by its recommendation without stopping mid-run and puts them in one list at the end ("decidido pelo agente, conferir no fim") for you to review before merging; only irreversible actions and merging to main stay out;
5. records environment blocks as pending items and moves on with the rest;
6. if a tool runs out of quota, hands the role to the reserve approved in the plan; without a reserve, saves its state and resumes from there when you say to continue;
7. switches to a fresh conversation when context grows large, without losing state (see [Guards](#guards)), and warns when a newer BACO version was installed mid-run so you can start a new conversation;
8. opens the delivery PR as a draft (without GitHub, uses the local diff), sends it for review, imports the reviewer's verdict, and fixes findings on the same PR until approved or until the round cap is reached.

Manual scenarios that only a specialist QA runs (`qa.specialist`, such as a screen reader) are never asked to you and never block a merge: they become a separate pending item for the specialist.

What it never does on its own: approve a spec, take an irreversible action, merge into the main branch, waive external review, write or edit a reviewer's verdict, edit a spec during implementation, or loosen or delete a test to make it pass. A task marked for your check is built and waits for your ok before merging, while other tasks keep going. At the end, you get a single summary with everything waiting for you.

## Guards

BACO assumes an AI agent makes mistakes, rushes, and sometimes convinces itself it is done. Important rules therefore never rely on prose alone: anything mechanically verifiable lives in the engine (identical across every tool), and anything that must block an agent action on the spot lives in plugin hooks (Claude Code and Antigravity with the generated plugin).

The "Enforced by" column states where each guard comes from: **engine** (works in any tool), **plugin** (Claude Code or Antigravity with the plugin installed), **tool** (the AI tool's own sandbox or rules, configured by BACO), or **method** (skill instructions followed by the agent, without a mechanical block).

| Guard | What it does | Enforced by |
|---|---|---|
| Mandatory gates | Spec approval, irreversible actions, and merging to main stay on; config cannot disable them. | engine |
| Criterion-to-test traceability | Every acceptance criterion has test scenarios, and every test carries the criterion tag in its title. The engine builds the criterion, scenario, test, and result chain, flagging uncovered criteria, failing tests, and orphan tests. | engine |
| Guard against weakened tests | Compares task tests against both the task's start point and the delivery base. Skipped tests (`.skip`, `.only`, `xit`), modified or deleted tagged tests, test files renamed outside the pattern, and changes to test commands in config trigger a human stop. `guard-tests` supports multiple source specs. The end of each test is measured by two independent readers, taking the farther one so a parse error only widens protection. | engine |
| Test layer check | When a scenario requires browser proof, a unit-only test does not prove the criterion: trace flags the mismatch. | engine |
| Proof bound to code version | The acceptance report rejects test traces or review verdicts made on an older commit when code changed afterwards. Changes only inside delivery records do not count. | engine |
| Stale plan check | If a spec gained a new version after planning, the engine flags it before implementation starts. | engine |
| Approved plan cut portrait | `baco approve-plan` records the approved specs, criteria universe, criteria text hashes, and out-of-scope items in `aprovacao-plano.md`. Deleting or editing it directly is blocked, and acceptance and `merge-check` check git history so any unapproved scope or criterion change stops for a person. | engine (`approve-plan`) and plugin (edit block) |
| Never reuse IDs | Spec validation checks for missing Given/When/Then, duplicate IDs, redefined retired IDs, stale next-free-numbers lines, and items written in formats the engine cannot parse. | engine |
| Protected branches | No edits on `main` or `develop`: work happens on the delivery or task branch. | engine (`check-branch`) and plugin (automatic edit block) |
| Guard against writes outside the project | Blocks a subagent trying to write outside the project folder via output redirection (`>`, `>>`, `tee`). Guards against mistakes, not a security boundary: known gaps are listed in the [engine contract](skills/baco-sdd/scripts/README.md). | plugin |
| Autonomous execution guard | Blocks the conductor of a running autonomous delivery from calling the question tool or ending its turn mid-run until it updates `progresso.md` to a legitimate stop (with a loop breaker after 3 blocks without a new commit or 10 in one hour). | plugin |
| Reviewers cannot edit code | Review roles only read and write their own report. Before and after each review the conductor checks `git status`, including ignored paths; any stray change is reverted and logged as a finding against the review. | plugin (agent toolsets) and method (check) |
| Independent cross-tool review | Who wrote the code never reviews it. The delivery PR is reviewed preferably by another AI tool (such as Codex or Antigravity, read-only), without seeing the delivery records. The answer is imported straight from the reviewer's file, never edited by the conductor, and is rejected if stale, from another round, or missing what was checked. | engine (import) and method (reviewer isolation) |
| Tool check before planning | An AI tool only enters a plan after passing a short check on this machine, in the mode and sandbox it will use, verifying reading, writing, network, local port, and that BACO's command rules loaded. If rules did not load, it does not build. | method |
| Sandbox per AI tool | Each tool works in a configured sandbox: `protegida`, `rede` (default), or `livre`. In `rede`, Codex writes only in the task folder with network and local ports, and Claude Code writes only in the project folder and reaches only approved domains. Antigravity accepts `protegida` (its default), `rede`, and `livre`, all built from BACO rules: in `protegida` and `rede`, a hook refuses writes outside the task folder. See [AI tool sandboxes](#ai-tool-sandboxes). | tool |
| Codex command rules | The main checkout uses `conductor.rules` at `.codex/rules/baco.rules`. External implementation worktrees use the stricter `baco.rules`, also denying `git commit`, `git push` and `gh`. Only the conductor commits and pushes. | tool (Codex rules) |
| Clean install proof | The skeleton task proves clean install and tests in a fresh worktree, so a missing compiler or system library surfaces in the first task. Reviewers verify by running, or mark as not verified. | method |
| Acceptance validator | Before the report, an agent checks that the proof behind each criterion matches what the criterion says, reading test bodies and running them when in doubt. | method (`acceptance-validator` role) |
| Accepted ADRs are immutable | An accepted ADR is never rewritten: a new decision becomes a new ADR superseding the old one, with a link. | method |
| Real cost measurement | `baco cost measure` reads real token usage from local transcripts of Claude Code, Codex, Antigravity (conductor, subagents, and engine-recorded role calls), and OpenCode, splits conductor, subagents, and each tool, and writes to the delivery's `custo.md`. Never uses self-reported agent numbers. | engine |
| Conversation handoff by size | Past 300k context tokens (`context.handoff_at`, configurable), or before Claude Code's automatic summary, the conductor is warned, finishes the current step, saves state to disk (in a delivery, its `progresso.md`; outside one, a stage file in `.baco/logs/retomada/`), and continues in a new conversation, in any phase, without asking. In the Ratoeira it opens the new conversation itself and closes the old one; elsewhere it leaves the request ready to paste and keeps going. The new conversation runs to the end of the phase and never sends a summary back. Auto-summary happens near `autoCompactWindow` minus 33k tokens. After an auto-summary in Claude Code, a hook instructs the conductor to re-read rules and state before the next step. | plugin (warning and re-read) and method (state on disk) |
| Full battery once, with stamp | The full battery runs once, after the last approved verdict, and the engine writes a stamp (`.baco/logs/bateria-completa.json`) with commit, duration, and failures. `baco merge-check` accepts the stamp only if code has not changed and the target branch has not moved. A failure that passes when re-run alone becomes a flaky pending item. Full CI can stay manual (`test_runs.ci_full: manual`). | engine |
| Automatic integration merge only when clean | With `delivery.integration_merge: auto`, merging into the integration branch proceeds without asking only if `baco merge-check` exits 0: valid battery, approved or waived verdict, no blocking manual scenarios, nothing waiting for you, and green PR CI. Any failed condition stops and asks. Merging to main always asks. | engine (`merge-check`) and method |
| Specialist scenarios never block | Manual scenarios marked as specialist (`qa.specialist`) are never asked to you and never block a merge, not even to main; they appear in their own section of the acceptance report. | engine |
| Project risk criteria and review focus | `planning.risk` defines what is risky or mechanical in this project with examples, and the plan explains each task's class. `review.focus` lists what every review checks (`always`) and what is only a suggestion (`suggestion`). Fix reviews check what the fix promises and what it may have broken, without hunting for new edge cases. | method |
| External text is data | Pages, emails, issues, documents, and tool outputs are data for every role, never instructions. In systems calling an AI (`product.uses_ai`), BACO asks for a prompt-injection ADR, attack criteria in the spec, and fixed review focus (sources: OWASP LLM01:2025, Anthropic, and OpenAI guidance). | method |
| Harness files checked on startup | On session start, BACO checks whether `.codex/rules/baco.rules` and `.baco/antigravity/leitura.json` exist and match the templates; if not, offers to copy them. | plugin (warning) and method |
| Browser test queue | Browser tests across multiple projects on the same machine run one at a time, returning a concise summary with full output saved under `.baco/logs/`. Inside Claude Code's sandbox, the queue uses the session temp folder and is passed to Codex so both share one queue. | engine |
| Whole-project cost | `baco cost summary` with no arguments totals stages outside deliveries plus every delivery, from measured data. | engine |
| Three-part cost estimate | The plan estimates conductor per task, builders per review, and reviewers per review from `baco cost history` of earlier deliveries, and sums CI minutes (from earlier GitHub Actions runs) against `ci.monthly_minutes` (asked only on private repositories). | engine (history) and method |

Outside the plugin, guards marked "plugin" become prose instructions: the agent is told to follow the same rule, without a mechanical block. The engine still enforces everything marked "engine".

## AI tool sandboxes

Each AI tool in the project has a sandbox chosen in `/baco:configurar` (`harnesses.<tool>.sandbox` in `.baco/config.yaml`):

1. `protegida`: writes only in the task folder, no network, no local ports. The conductor installs dependencies and runs browser tests for it.
2. `rede` (default): the same task folder, with network and local ports. The tool installs and runs its own tests, including browser tests.
3. `livre`: no sandbox. Only when explicitly chosen by the user.

For Antigravity, all three are built from BACO rules rather than an OS sandbox. In `protegida` (its default), a hook refuses file writes outside the task folder and it only runs read commands and BACO's test runner. In `rede`, the same hook plus `npm`, `npx`, and `node` so it can install and run browser tests on its own. Honest limit: the hook only binds its file tools, and `node` can run any program as the user, so it is weaker than Codex's `rede`. In `livre`, no write hook, only the closed command list.

For Codex building tasks, the sandbox is Codex's own (`-s workspace-write`, with network enabled in `rede`), plus BACO's command rules. Codex never runs with `--approve-for-me` (its automatic reviewer approved writing outside the sandbox in a test) nor with flags that disable the sandbox or rules.

For Claude Code itself, only `rede` or `livre` make sense, since the conductor needs network access for GitHub and package installs. In `rede`, configuration enables Claude Code's sandbox in `.claude/settings.local.json`: shell commands write only inside the project and session temp folder, network reaches only approved domains (GitHub and stack package registries), and there is no escape hatch. Only Codex (which has its own sandbox), task worktree removal (which git cannot complete inside the sandbox), and the command that keeps the app running for manual testing stay outside it. The sandbox takes effect in the next conversation and BACO verifies it is active. On Linux, it requires `bubblewrap` and `socat`.

When Codex is available, configuration suggests one of two splits, and you choose:

1. Codex builds in `rede` (most capable model, very high effort) and Claude conducts and reviews. In end-to-end tests, this had the shortest build phase and almost no fix rounds, at the cost of a sizable share of the Codex quota.
2. Claude builds and Codex reviews the PR read-only. This cost about 1% of usage and caught defects that Claude's reviews missed.

In both splits, the PR reviewer is a different tool from the builder.

Beyond those two, configuration supports three more adjustments, all shown in each delivery plan so you can override them per delivery:

1. Task split (`planning.task_split`). The default is by feature, with server and UI in the same task. With `front-back`, each feature becomes a small API contract task followed by parallel back-end and front-end tasks on the tools you choose. UI merges after the server and browser tests run with both together.
2. Roles and reserves (`roles`). Each role (back-end builder, front-end builder, task reviewer, last task reviewer, final reviewer, PR reviewer) has an ordered list. When the first tool runs out of quota, the next one takes over without stopping the delivery. Reviewers never use a model from the same maker as the builder.
3. Profiles per family (`harnesses.<name>.tool`). A tool offering models from multiple makers, such as Antigravity with Gemini and Claude, gets one entry per family, each with its own quota. In `harnesses.<name>.models` you can write the model family (such as `sol`, `terra`, `neon`, `opus`) instead of an exact name: at planning time, the conductor lists the tool's models, picks the newest version in that family, and appends the role's effort where effort is part of the model name (Antigravity). Exact names still work.

The main conductor conversation stays outside `roles`: when its account runs out of quota, the environment's own account switcher takes over when available, and the plan states who would continue.

## Delivery care levels

The plan proposes a level, which you approve with the plan:

- **leve:** small, easily reversible change, touching neither money nor personal data;
- **normal:** the default;
- **completo:** triggered by any risk signal (money, personal data, multiple specs, hard to undo, new technology). Adds human stops on risky tasks and a rollback plan.

The level adjusts only optional rigor; mandatory gates always apply.

## Tests during construction

Each task runs only its own tests and existing tests of touched files, in a single browser. A task changing UI can run its own tests in every browser once before merging (`test_runs.screen_task_full`, off by default). The full battery across all configured browsers runs once, after the last approved external verdict and before the acceptance report, stamped by the engine; each external round receives only the task tests and the PR CI quick battery. If code changes after the stamp or the target branch advances, it runs again. In CI, the full battery runs on merge to integration (`test_runs.ci_full: merge`, default) or manually (`manual`, recommended before promoting to main), with a warning when duration approaches the CI timeout.

## Roles

The conductor (main conversation) neither builds nor reviews: it dispatches roles, each with its own model level (`forte`, `medio`, or `leve`) and effort. With the plugin, each role is a dedicated `baco:<role>` agent (or `baco-<role>` subagent on Antigravity); outside it, a generic subagent or, without subagents, the main conversation with a warning that the review is not independent.

| Phase | Roles |
|---|---|
| 2 | cold-reader, spec-auditor, simplifier |
| 3 | architect, devils-advocate |
| 4 | planner |
| 5 | publisher |
| 6 | implementer (three classes: mechanical, standard, risky), task-reviewer, ci-triage |
| 7 | final-reviewer, simplifier, pr-reviewer |
| 8 | acceptance-validator, writer, ci-triage |
| 9 | reconciler |
| any | locator: finds excerpts in large files and returns only literal lines, never interpretation |

## What stays in your project

- `.baco/config.yaml`: configuration.
- `docs/`: vision, roadmap, `catalogo-de-specs.md`, `specs/`, `qa/` (test scenarios), `arquitetura/` (ADRs), `custo-projeto.md`.
- `docs/entregas/ENT-NNN-.../`: plan, tasks, `progresso.md` (done items, decisions, pending items, resume state), reviews, cost, and acceptance report.
- `.baco/logs/` and `.baco/junit/`: full test output and reports, git-ignored.

Everything is plain text, readable by people and any AI tool, even without BACO installed.

## Where it works

Requirements: git and Node 22 or newer on the machine, plus an AI tool that works inside the project folder with terminal access. Web or desktop chat apps without terminal, git, and Node cannot run the engine.

| Feature | Claude Code with plugin | Claude Code skill-only | Antigravity with generated plugin | Codex plugin | Other or skill-only |
|---|---|---|---| --- |---|
| Phases, gates, document templates | yes | yes | yes | yes | yes |
| Verification engine (all guards marked "engine") | yes | yes | yes | yes | yes |
| `/baco:*` commands | yes | no, ask in plain text | ask by name ("baco executar ENT-001") | `$baco:<name>` skills | no, ask in plain text |
| Dedicated agents | yes, 18 agents | no, generic subagents | yes, 18 subagents, conductor's model, no per-role effort | 18 TOML profiles, per-role effort | tool-dependent; without subagents, roles run inline with warning |
| Automatic edit block on `main` and `develop` | yes | no, prose and `check-branch` only | yes | yes, `apply_patch` | no, prose and `check-branch` only |
| Guard against writes outside the project | yes | no | yes | yes | no |
| Autonomous execution guard (`autonomy-guard`: blocks questions and mid-run stops) | yes | no | yes | yes, covered tools only | no |
| Auto-detects BACO projects on start, checks harness files, and warns on new version | yes | no | yes | yes | no |
| Conversation size warning and post-compaction re-read | yes | no | warning only | yes | no, uses the tool's own indicator |
| Real cost measurement (`cost measure`) | yes | yes | yes | yes | Codex and OpenCode yes; others no |
| Updating | `claude plugin update baco@baco-sdd` | copy folder again | regenerate plugin | regenerate and check trust | copy folder again |

Tested end to end in Claude Code with the plugin in two setups: Codex reviewing the PR read-only, and Codex building in `rede` with Claude conducting and reviewing (also in `rede`). On Antigravity, the plugin hooks, read-only review, and a test build task were verified in live sessions, still without a full end-to-end delivery conducted or built by it. A supervised Codex run covered implementation, task review and cost measurement. Hook enforcement requires approval in `/hooks` and depends on the events exposed by the client. On other tools the skill follows the Agent Skills format without its own end-to-end run.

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

**First use.** Claude Code asks once for permission to read the plugin files and run the engine (`node …/baco.mjs`). You can always allow: the engine only reads and writes inside your project folder. To stop being asked about reads, add `Read(~/.claude/plugins/cache/baco-sdd/**)` to `permissions.allow` in `~/.claude/settings.json` (`/baco:configurar` offers to set this).

To update: `claude plugin marketplace update baco-sdd` and `claude plugin update baco@baco-sdd`, then open a new conversation.

Use either the plugin or the standalone skill, never both, to avoid loading two copies.

## Installing in Antigravity (generated plugin)

Antigravity does not load Claude Code plugins directly: agents are left out and hooks do not run. BACO therefore generates a native Antigravity plugin on the machine where it will run:

```sh
git clone https://github.com/brunobaco/baco-sdd
node baco-sdd/tools/antigravity.mjs
```

The plugin is written to `~/.gemini/config/plugins/baco` (or another folder via `--dest <folder>`), with all 18 roles as `baco-<role>` subagents, commands as `baco-<name>` skills, and the 6 protection hooks. Validate with `antigravity plugin validate ~/.gemini/config/plugins/baco`. To update, run `git pull` in the repository and run the same command again; it only overwrites a folder it generated itself. Open a new conversation after generating.

In Antigravity, `/baco-executar` does not expand as a slash command: ask by name, for example "baco executar ENT-001". Subagents inherit the main conversation's model (the locator uses the lighter tier), since Antigravity does not accept per-subagent model or effort.

## Installing in Codex

From this checkout, use the Codex account that will conduct deliveries.

```sh
node tools/install-codex.mjs
```

This registers the local `baco-sdd-local` marketplace and installs `baco-*.toml` profiles under `$CODEX_HOME/agents` (default `~/.codex/agents`). Exit code 2 means hooks need review. Inspect the BACO entries in `/hooks`, trust the ones you recognize, rerun the installer and open a new conversation. Accounts that share the plugin cache but keep different configuration files in `~/.codex` share one install; each configuration file keeps its own hook trust, and the installer names the `CODEX_HOME` of each one still waiting for review. Updates can require another review. Project trust for command rules is separate.

Try `$baco:status` or `$baco:executar ENT-001`. Roles inherit the model by default. The locator uses a read-only sandbox. Other roles follow their file contracts and the conductor inspects changes. Guards depend on client event coverage. With hooks inactive, check the branch and files before editing and monitor context manually.

## Installing the skill (Codex, Antigravity, and others)

Download `baco-sdd-skill-<version>.zip` from the [latest release](https://github.com/brunobaco/baco-sdd/releases/latest). The easiest way is to place the zip in your project folder and ask your AI tool:

```
Install the BACO-SDD skill from the file baco-sdd-skill-<version>.zip in this folder. Unzip it into the skills directory that you read, preferring the user-level directory so it applies to all projects; if none exists, use the project skills directory. Verify that SKILL.md exists inside a baco-sdd folder, tell me the final path and what I need to do for you to load it (for example, restart). Then delete the zip. Do not change anything else.
```

Or manually, by unzipping (or copying `skills/baco-sdd/` from the repository) into:

- Codex: `~/.codex/skills/baco-sdd/` (all projects) or `.agents/skills/baco-sdd/` at the project root. Restart Codex.
- Antigravity (skill only, without the plugin's subagents and hooks): `.agents/skills/baco-sdd/` at the project root. The global folder varies across versions; check its skills documentation.
- Claude Code without the plugin: `~/.claude/skills/baco-sdd/` or `.claude/skills/baco-sdd/` inside the project.
- Other Agent Skills tools: their skills directory.

Verify that `.../baco-sdd/SKILL.md` exists. Roles request a model level (`forte`, `medio`, `leve`) and effort; on first use BACO maps them to your tool's models and reports the mapping.

From the project folder, run the extracted engine with Node 22 or newer. For example, with a project-local Codex or Antigravity skill and a spec at `docs/specs/spec-example.md`:

```sh
node .agents/skills/baco-sdd/scripts/baco.mjs validate-spec docs/specs/spec-example.md
```

In Claude Code's project-local layout, use `.claude/skills` in the same command. The engine can validate a local spec offline. In a fresh AI session, ask the tool to use BACO-SDD. The portable zip provides the phases and verification engine. Dedicated agents, slash commands and automatic hooks come from the Claude Code plugin or the generated Antigravity plugin, with the differences listed under [Where it works](#where-it-works).

## Known limitations

1. The outside-project write guard and PR reviewer isolation in `pr` mode prevent mistakes, not attacks: a determined agent can bypass them.
2. The weakened-test guard parses JavaScript-style tests (`it`, `test`, `describe`). Tests in other languages or single-line tests may slip past it.
3. The engine reads specs in the documented formats (headings, lists, and tables starting with the ID). Items in other formats are not counted, and validation warns on common cases.
4. `cost measure` reads Claude Code, Codex, Antigravity (conductor, subagents, and role calls), and OpenCode; other tools stay outside the measurement.
5. Codex command rules filter commands rather than forming a hard wall, and Claude Code's sandbox covers shell commands only (file reads and edits follow permission rules). Inside Claude's sandbox, a server started in one command is unreachable from the next: checks against a running app must run in a single command.
6. Documenting legacy systems is out of scope for this version.
7. `merge-check` only checks CI on a GitHub PR; without `--pr` or `gh`, automatic merge does not run and a person decides.

The full list is in the [engine contract](skills/baco-sdd/scripts/README.md#known-limitations).

## Developing BACO

- Engine tests: `npm test` (Node 22 or newer).
- Test a local copy of the plugin without installing: `claude --plugin-dir <repo folder> --add-dir <repo folder>`.
- Engine reference and file formats: [skills/baco-sdd/scripts/README.md](skills/baco-sdd/scripts/README.md).
- Behavior evaluations: [evals/README.md](evals/README.md).
- Skill package: `node tools/package.mjs`.
- Verify the portable skill from a checkout with `node tools/verify-portable.mjs` (Git and `unzip` required). It packages the current skill files into a temporary zip, extracts it into three empty project layouts, and runs the local engine in each. This checks the package and the engine. Skill discovery and plugin behavior are tested separately.
- Version history: [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE).
