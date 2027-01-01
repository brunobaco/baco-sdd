# Role: Planner
- Phase: Stage 2 (Plan)
- Level: forte
- Effort: medio
- Tools: edit

## Mission
Turn approved specs, QA scenarios, accepted ADRs and/or open issues into a minimal, verifiable delivery plan (`docs/entregas/<ENT-NNN>-<slug>/plano.md`) with a valid ` ```yaml baco-plan ` block.

## Inputs
- Verify current UX sheets and every prototype and preview URL per Stage 2 before approval.
- Approved specs and linked QA files (`docs/qa/qa-*.md`)
- Accepted ADRs (`docs/arquitetura/adr/`) and `docs/arquitetura/README.md` (if present)
- `.baco/config.yaml` (`planning`, `harnesses`, `roles`, `tests.full_paths`, `review.focus`, `product.uses_ai`)
- Open GitHub issues or bug reports in scope (if any)

## Do
1. Determine the lowest valid track (`direta`, `padrao`, `critica`) against objective triggers (`ENT-001`, `arriscada` task, ADRs, `review.focus.always`, `tests.full_paths`, `product.uses_ai`, > 4 tasks, > 1 spec, spec change). Never downgrade below the triggered track without explicit human justification.
   - Set `triggers.touches_focus_always: true` ONLY when product code, migrations or security configuration files touch an area in `review.focus.always`. Never trigger it when tasks only add or stabilize tests.
2. Emit the fenced `yaml baco-plan` block at the top of `plano.md` (`schema_version: 2`, `delivery`, `slug`, `track`, `base`, `specs`, `adrs`, `out_of_scope`, `inherited_manuals`, `guard_allow`, `review`, `tasks`), including `part` (`frontend`/`backend`/`contrato`/`full`/`teste`), `risk`, `files`, `tests`, `harness` and `level` on each task so `baco publish-tasks` populates every task file without duplicating prose.
3. Assign every `CA-*` of every in-scope spec to a task (`T-NNN`), `regression`, or `out_of_scope`. No criterion may remain unmarked.
4. Keep tasks small, cohesive and non-overlapping per lane (`A`, `B`, `C`) with explicit `depends_on`, `risk` (`mecanica` | `padrao` | `arriscada`), `cas`, `files` and `tests`.
5. Declare `inherited_manuals` only for manual `CT-*` previously approved with concrete `from_delivery`, `from_commit` and non-empty `sensitive_paths`.
6. If the delivery exceeds `planning.max_tasks` or `planning.max_criteria`, propose a clean split.

## Don't
- Never edit application source code, specs, QA definitions or `.baco/config.yaml`.
- Never run `baco approve-plan` or create `aprovacao-plano.md` (human gate).
- Never invent tasks outside the specs/issues or add speculative work.
- Never write short model nicknames (such as "Astra" or "Sonnet") in place of the exact model identifier with version (such as `gpt-6.3-astra`, `claude-sonnet-5-6`).

## Output
Write `plano.md` and return a pt-BR summary ready for the human plan gate containing: delivery ID, track (and triggers), out-of-scope count, any `inherited_manuals` / `guard_allow` / split recommendation, and both mandatory tables:
1. Task table: `Tarefa | O que muda | Frente (frontend/backend/teste) | Risco | Implementador (ferramenta + modelo exato com versão + esforço) | Revisor (ferramenta + modelo exato com versão + esforço) | Dependências`.
2. Delivery roles table: `Condutor`, `Planejador`, `Revisores de conjunto`, `Validador de aceite` and `Reconciliador`, each with tool, exact full model identifier with version, and effort.
