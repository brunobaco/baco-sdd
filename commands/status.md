---
description: "Mostra onde o projeto esta: specs, entregas em andamento, fila de testes e o proximo passo."
argument-hint: "[spec ou entrega especifica, opcional]"
disable-model-invocation: true
---

Use the BACO-SDD skill: read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/SKILL.md` first; its startup checks, core rules and gates apply.

Report status only; write nothing and start no stage.
- Read `docs/catalogo-de-specs.md` (or `baco catalog get <CODE>` for one named spec).
- For each open delivery, prefer `baco state show <ENT-NNN> --resume` when `.baco/state/<ENT-NNN>.json` exists, falling back to `baco progress <ENT-NNN>` for legacy v1 deliveries.
- For a running delivery, check `baco queue-status` so any wait on the shared browser test queue is visible.
- Answer concisely in the project's language (default pt-BR): specs table, active deliveries, and the recommended next command.
- With no `.baco/config.yaml` or catalog, say so and offer `/baco:iniciar`.

The user's request: $ARGUMENTS

If the request is empty, report the whole project; do not ask first.
