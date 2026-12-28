---
description: "Estagio 4: gera aceite, confere CI e juncao (4A) e faz fechamento e reconciliacao pos-homologacao (4B)."
argument-hint: "[ENT-NNN | reconciliar ENT-NNN]"
disable-model-invocation: true
---

Use the BACO-SDD skill: read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/SKILL.md` first; its startup checks, core rules and gates apply.

Go to stage 4 (Entregar e Reconciliar): read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/references/stages/05-deliver.md` and follow it.
- Marco 4A: single battery (`run-tests`), `trace`, `acceptance-report`, CI check, `merge-check`, merge (mandatory `merge_main` gate before `main`).
- Marco 4B (after homologation): `baco reconcile-close <ENT-NNN> --apply` and delta `reconciler` only when required by track or divergences.

The user's request: $ARGUMENTS

If the request is empty, ask in one plain question which delivery to deliver or reconcile.
