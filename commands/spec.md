---
description: "Estagio 1: cria, revisa ou evolui uma spec e seus cenarios de QA ate a aprovacao humana."
argument-hint: "[tema, codigo ou caminho da spec]"
disable-model-invocation: true
---

Use the BACO-SDD skill: read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/SKILL.md` first; its startup checks, core rules and gates apply.

Go to stage 1 (Especificar): read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/references/stages/01-spec.md` and follow it. Never skip `baco validate-spec`, cold `spec-reviewer` or the mandatory `spec_approval` gate.

The user's request: $ARGUMENTS

If the request is empty, ask in one plain question which spec to create, audit or evolve.
