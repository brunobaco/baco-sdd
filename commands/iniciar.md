---
description: "Configura um projeto novo ou migra .baco/config.yaml da v1 para v2 com baco init e baco migrate-config."
argument-hint: "[opcoes, ex.: migrar | padrao | minimo]"
disable-model-invocation: true
---

Use the BACO-SDD skill: read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/SKILL.md` first; its startup checks, core rules and gates apply.

Read `${CLAUDE_PLUGIN_ROOT}/skills/baco-sdd/references/config-schema.md` and follow it:
- If `.baco/config.yaml` already exists in v1 format, run `baco migrate-config --dry-run` first, show the person what changes and apply with `baco migrate-config --backup` only after confirmation.
- If `.baco/config.yaml` does not exist, run `baco init` (auto-detecting branches, test scripts, docs and installed CLIs, asking at most 6 short questions for non-detectable choices).

The user's request: $ARGUMENTS
