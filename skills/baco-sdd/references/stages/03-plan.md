# Stage 2: Planning, Approval Portrait and Publication

Stage 2 turns approved specs (or GitHub issues) into a structured delivery plan, freezes the approved scope portrait, initializes JSON delivery state and publishes tasks deterministically.

## 1. Track Selection and Objective Promotion

Choose the lowest track that satisfies all objective triggers:
- **`direta`**: <= 4 tasks, single spec (or bugfix within existing spec), zero spec change, zero ADRs, zero `arriscada` tasks, zero product/migration/security-config files touching `review.focus.always` or `tests.full_paths`, and not `ENT-001`.
- **`padrao`**: > 4 tasks, or > 1 spec, or spec change without critical triggers.
- **`critica`**: `ENT-001`, OR any `arriscada` task, OR any ADR, OR product code / migration / security configuration touching `review.focus.always` (`touches_focus_always: true`), OR touches `tests.full_paths`, OR touches AI calls (`product.uses_ai`).

**Important rule for `touches_focus_always`:** set `triggers.touches_focus_always: true` ONLY when product source code, database migrations or security configuration files touch an area listed in `review.focus.always`. Never set `touches_focus_always: true` when the delivery only adds, tightens or stabilizes test files (even if those tests cover auth, session or permissions).

The engine (`plan-yaml.mjs` `resolveTrackPolicy`) validates the declared `track` against these triggers and automatically promotes when needed:
- `direta` / `padrao` -> `review.passes: 1` (single unified cold pass).
- `critica` -> `review.passes: 2` (two complementary cold passes).

## 2. Authoring `plano.md` with `yaml baco-plan`

1. Determine next `ENT-NNN` and record current `base` SHA (`git rev-parse HEAD` on the target branch).
2. If the delivery changes screens and the project uses UX specs, create or update `docs/ux/ux-<domain>.md` using [templates/pt-BR/ux.md](../../templates/pt-BR/ux.md).
3. Dispatch `planner` ([planner.md](../roles/planner.md)) with the approved specs, QA files, ADRs, open issues (if any), and `.baco/config.yaml` (`planning`, `harnesses`, `roles`, `tests.full_paths`, `review.focus`).
4. `plano.md` MUST start with a valid ` ```yaml baco-plan ` block (see [templates/pt-BR/plano.md](../../templates/pt-BR/plano.md)):
   - `schema_version: 2`, `delivery`, `slug`, `track`, `base`, `specs` (`path`, `version`), `adrs`, `out_of_scope` (`cas`, `scenarios`), `inherited_manuals` (`ct`, `from_delivery`, `from_commit`, `sensitive_paths`), `guard_allow` (`ids`, `untagged`), `review` (`passes`, `task_reviewer`, `acceptance_validator`, `reviewers`), and `tasks` (`id`, `title`, `part`, `risk`, `lane`, `depends_on`, `cas`, `files`, `tests`, `human_stop`).
   - Every CA of every spec in scope must be assigned to a `T-NNN` task, marked `regression`, or listed in `out_of_scope`. No criterion may be left unmarked.
   - If the delivery exceeds `planning.max_tasks` or `planning.max_criteria`, propose splitting into two deliveries before asking approval.

## 3. Human Gate (`plan`), Portrait Freeze and Automatic Publication

1. Present the plan approval message in plain pt-BR containing:
   - Track chosen (and objective triggers), task count, out-of-scope items, any `inherited_manuals` (with their `sensitive_paths`), and any `guard_allow` exceptions.
   - **Mandatory task table (pt-BR):**
     `Tarefa | O que muda | Frente (frontend/backend/teste) | Risco | Implementador (ferramenta + modelo exato com versão + esforço) | Revisor (ferramenta + modelo exato com versão + esforço) | Dependências`
   - **Mandatory delivery roles table (pt-BR):** list `Condutor`, `Planejador`, `Revisores de conjunto` (1 pass in `direta`/`padrao`, Pass A and Pass B in `critica`), `Validador de aceite` (when active for the track), and `Reconciliador`, each with tool (`ferramenta`), **full exact model identifier with version** (for example `gpt-6.3-astra`, `claude-sonnet-5-6`, never a short alias like "Astra" or "Sonnet"), and effort (`esforço`).
2. Wait for human approval when `gates.plan` is `on`.
3. Immediately after approval, execute the three deterministic commands (no subagent needed):
   - `baco approve-plan <ENT-NNN> --by "<name>"` (freezes spec versions, CA hashes, universe, `out_of_scope`, `inherited_manuals` and `guard_allow` in `aprovacao-plano.md`).
   - `baco state init <ENT-NNN> --track <track> --stage execute --status running --base <sha>` followed by `baco state render <ENT-NNN>` (creates `.baco/state/<ENT-NNN>.json` and renders `progresso.md`).
   - `baco publish-tasks <ENT-NNN> --apply` (creates `tarefas/T-NNN.md` files, opens/links GitHub issues when `tracker` includes `github`, and syncs the board if `extensions.board` is enabled).
4. Create delivery branch `baco/<ENT-NNN>` from `base` (never edit on a protected branch; verified by `baco check-branch`).
