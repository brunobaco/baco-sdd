---
description: "Estagio 2: monta o plano com bloco YAML e trilho (Direta, Padrao ou Critica), aprova o recorte e publica tarefas."
argument-hint: "[specs, issue ou tema da entrega]"
disable-model-invocation: true
---

Use the BACO-SDD skill: read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/SKILL.md` first; its startup checks, core rules and gates apply.

Go to stage 2 (Planejar): read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/references/stages/03-plan.md` and follow it. After the person approves the plan, record `baco approve-plan <ENT-NNN> --by <name>`, initialize `.baco/state/<ENT-NNN>.json` with `baco state init`, and publish tasks automatically with `baco publish-tasks <ENT-NNN> --apply`.

The user's request: $ARGUMENTS

If the request is empty, inspect the catalog and open issues, then ask in one plain question what enters the next delivery.
