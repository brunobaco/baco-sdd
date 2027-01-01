# Stage 1: Spec and QA Scenarios

Skip this stage in Track `direta` when an approved spec already covers the requested behavior. Otherwise, every contract change starts here.

## 1. Spec Model and ID Grammar

Use [templates/pt-BR/spec.md](../../templates/pt-BR/spec.md) (or [spec-minima.md](../../templates/pt-BR/spec-minima.md) for small domains) and [cenarios-qa.md](../../templates/pt-BR/cenarios-qa.md):

- **Header table:** `Código` (short uppercase domain code, e.g. `PED`), `Versão` (`X.Y`), `Situação` (`Rascunho` | `Em descoberta` | `Em revisão` | `Aprovada` | `Substituída`).
- **Definition IDs:** `RF-` (functional requirement), `RN-` (business rule), `RNF-` (non-functional), `INV-` (invariant), `CA-` (acceptance criterion), `CT-` (QA scenario). Preserve the project's prefix convention (`CA-001` or `CA-CODE-001`). Never reuse a retired ID; keep the "Próximos números livres" line updated.
- **Required sections:** omit empty sections rather than filling placeholders; never invent version dates, approvers or external sources.
- **AI safety:** when `product.uses_ai: true`, specs touching AI calls must state input boundaries, untrusted-data isolation, fallback behavior and output validation as explicit `RN-`/`INV-`/`CA-` items.

## 2. QA Scenarios (`docs/qa/qa-<domain>.md`)

Every testable behavior gets scenarios in `docs/qa/qa-<domain>.md` linked to its `CA-`/`RN-`/`RF-` IDs:
- `Automação`: `automatizado` (must map to an automated test tagged `[CT-...]`), `manual` (verified by a person and recorded with `baco qa-evidence`), `fora desta entrega` (only for features not built in this delivery), or `especialista` (only when the kind is listed in `qa.specialist`; never blocks merge).
- `Camada`: matches a test layer key in `.baco/config.yaml` (`unit`, `integracao`, `e2e_web`, etc.).
- `## Evidências`: append-only table updated strictly via `baco qa-evidence`.

## 3. Evolving an Existing Spec

1. Bump `Versão` (`1.0` -> `1.1` for additive changes, `2.0` for breaking changes) and append a row in `## Histórico`.
2. Run `baco spec-diff <base-ref> <spec-path>` to list added, changed and removed IDs.
3. Update linked `docs/qa/qa-<domain>.md` scenarios and `Versão da spec`.
4. If an active delivery is in flight and `planning.freeze_specs: true`, ask the human whether to pull the spec bump into the delivery (requiring `baco approve-plan --replace`) or defer it to the next delivery.

## 4. Cold Review and Immutable Gate (`spec_approval`)

Before presenting the spec for human approval:
1. Run `baco validate-spec <spec-path>` and fix all errors (exit 0 required).
2. Dispatch `spec-reviewer` ([spec-reviewer.md](../roles/spec-reviewer.md)) in a fresh cold session with ONLY the spec, its QA file, the `validate-spec` output and referenced domain specs (no conversation history).
3. Resolve every critical gap or contradiction found by `spec-reviewer`; re-run `validate-spec`.
4. Present a concise business summary to the person (what changes, what is out of scope, open questions) and wait for explicit approval (**immutable gate `spec_approval`**).
5. Only after the person approves: mark the spec `Aprovada` with approver name and date, and update `docs/catalogo-de-specs.md`.

6. For visual changes, immediately suggest UX alongside conditional Architecture. With `ux.mode: required` start both independently after approval. Use [the UX sheet](../../templates/pt-BR/ux.md) under `ux.dir` and record spec version, prototype revision and approval. For existing flows inspect the live screen first, including list and detail. If unavailable ask for access or current captures.
7. Before construction, give a direct navigable prototype link for **each** new or changed screen, desktop and mobile previews with realistic synthetic data and a brief explanation of each action. Verify links and flows, obtain visual approval and return contract changes to spec approval.
