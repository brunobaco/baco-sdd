---
description: "Estagio 4: gera aceite, confere CI e juncao (4A) e faz fechamento e reconciliacao pos-homologacao (4B)."
argument-hint: "[ENT-NNN | reconciliar ENT-NNN]"
disable-model-invocation: true
---

Use the BACO-SDD skill: read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/SKILL.md` first; its startup checks, core rules and gates apply.

Go to stage 4 (Entregar e Reconciliar): read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/references/stages/05-deliver.md` and follow it.
- Marco 4A: single battery (`run-tests`), `trace`, `acceptance-report`, CI check, `merge-check`, merge (mandatory `merge_main` gate before `main`).
- Smart 4A -> 4B transition: if there is no new human manual test (outside `inherited_manuals` and `qa.specialist`) and no user-visible UI/flow change needing homologation, auto-advance from integration merge straight to 4B closeout without pausing. Never ask the person to manually test internal changes, simulated race/network failures, or automated coverage.
- Marco 4B: `baco reconcile-close <ENT-NNN> --apply` and delta `reconciler` only when required by track or divergences.
- Proactivity: whenever pausing for the person, state current state, exact next step, and recommended action ready to execute.

The user's request: $ARGUMENTS

If the request is empty, ask in one plain question which delivery to deliver or reconcile.
