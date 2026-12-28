---
description: "Estagio condicional: escolhe, valida, audita ou revisita a arquitetura do sistema e registra ADRs."
argument-hint: "[proposta | auditoria | tema ou ADR]"
disable-model-invocation: true
---

Use the BACO-SDD skill: read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/SKILL.md` first; its startup checks, core rules and gates apply.

Go to the conditional stage (Arquitetar): read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/references/stages/02-architecture.md` and follow it. In proposal mode, always run `architect` (mode `propose`) followed by `architect` (mode `devils-advocate`) in a separate cold session before presenting to the user.

The user's request: $ARGUMENTS

If the request is empty, ask in one plain question whether to propose/evolve architecture or run a code architecture audit.
