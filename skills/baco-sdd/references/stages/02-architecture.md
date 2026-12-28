# Conditional Stage: Architecture and ADRs

This stage runs only when needed: never invent architectural ceremonies for routine changes.

## 1. When to Enter

Enter this stage when ANY condition holds:
- **Foundation delivery (`ENT-001`)** or greenfield project without `docs/arquitetura/README.md`.
- **Track `critica`** with structural changes (new external integration, auth/tenant model change, schema redesign, AI pipeline).
- **Materiality triggers in Track `padrao`**: change spans 2+ runtime layers, 3+ domain modules, introduces a queue/background job/state machine, or alters a public API/database contract.
- **Explicit request** (`/baco:arquitetura`, including read-only code architecture audit).

Skip completely in Track `direta`.

## 2. Proposal and Evolution Flow

1. Gather inputs: approved specs in scope, existing `docs/arquitetura/README.md`, accepted ADRs in `docs/arquitetura/adr/`, and `product.uses_ai` setting.
2. Dispatch `architect` ([architect.md](../roles/architect.md)) in mode `propose` to draft the architecture overview and new ADR files (`status: Proposta`) using [templates/pt-BR/arquitetura.md](../../templates/pt-BR/arquitetura.md) and [adr.md](../../templates/pt-BR/adr.md). Accepted ADRs are immutable: supersede them with a new ADR rather than editing history.
3. Dispatch `architect` in mode `devils-advocate` in a **separate cold session** (fresh context, different model family when available). Its sole job is to attack weak assumptions, hidden coupling, migration/rollback risks, failure modes and over-engineering before the human sees the proposal.
4. Address valid attacks (or explicitly document why the tradeoff is kept), then present the proposal plus key tradeoffs in plain business language to the person.
5. Wait for approval (`gates.architecture`). Once approved, mark accepted ADRs `Aceita` with date and approver.

## 3. Read-Only Code Architecture Audit

When the user asks to audit an existing codebase (`/baco:arquitetura auditoria`):
1. Dispatch `architect` in mode `audit` (read-only: writes only the audit report, never edits code or ADRs).
2. Optionally run `architect` in mode `devils-advocate` in a separate cold session to challenge any false positives or risky refactoring proposals.
3. Present findings prioritized by real operational risk; convert accepted actions into specs or issues only if the person asks.
