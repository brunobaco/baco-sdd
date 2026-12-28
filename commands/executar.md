---
description: "Estagio 3: executa tarefas, revisao fria de conjunto (1 ou 2 passadas conforme trilho) e correcoes; retoma pelo estado JSON."
argument-hint: "[numero da entrega, ex.: ENT-001]"
disable-model-invocation: true
---

Use the BACO-SDD skill: read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/SKILL.md` first; its startup checks, core rules and gates apply.

Go to stage 3 (Executar): read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/references/stages/04-execute.md` and follow it.
- If `.baco/state/<ENT-NNN>.json` exists, resume from `baco state show <ENT-NNN> --resume` (or `baco progress <ENT-NNN>` for legacy v1 deliveries).
- If the request is "continuar" without a delivery ID, pick the single unfinished delivery; if more than one is open, ask which.

The user's request: $ARGUMENTS

If the request is empty, ask in one plain question which delivery to execute or resume.
