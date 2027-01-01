# Multi-Harness Operations (Claude Code, Codex, Antigravity)

Use `<PREFIXO> - ENT-NNN 01` from planning to reconciliation. Only increment the suffix (02, 03, ...).

## 1. Running Roles Across Harnesses (`baco harness-run`)

Use native subagents when the role runs on the conductor's own tool, and `baco harness-run` when calling another tool (especially to enforce cross-family cold review):

- **Start:** `baco harness-run start --harness <entry> --agent <role> --model <m> --prompt "<brief>" --answer <file> [--folder <dir>] [--effort alto|medio|baixo] [--ent <ENT-NNN>]`
  - Must run as a standalone shell command (or `cd <dir> && ...`), never chained with `;`, `&&` after it, pipes or loops (enforced by `hooks/autonomy-guard.mjs`).
  - Delivery calls require `--ent ENT-NNN --phase <n> --note "T-NNN ..."` and effort. Use `--task <worktree>` for approved builders with `implementers: true`, including Codex under Claude Code. Keep the approved model and effort. Never bypass a third-party PreToolUse hook or edit managed plugins.
  - Codex Fast may cost more. Default off. Only on explicit request set `fast: true` in the project or plan YAML (plan wins). This adds `-c service_tier="fast"` to Codex exec. In Base 0.27.0+ use `rapido: true` for `conversa` actions `abrir` or `ajustar` only when authorized.
- **Wait:** `baco harness-run wait --id <id> --max 540`
  - Wait in a single long call (up to 9 minutes); repeat only on exit code 2. Never poll in short loops, and never pipe stdout.
- Read the answer file. For standalone Antigravity JSON, use `baco harness-answer` to extract the answer and usage. In Base the Claude Code worker is ephemeral and Antigravity uses isolated history. After cost collection, close only worker links returned by wait via `conversa` action `concluir`, then acknowledge the receipt with `baco harness-run wait --closed <batch>`. Never include a human-facing conversation.
- **Read-only enforcement:** `harness-run` rejects prompts instructing read-only reviewers to write files directly; reviewers return text and `harness-run` writes `--answer`.

## 2. Harness Sandboxes and Guard Files

Configured per harness in `.baco/config.yaml` (`harnesses.<name>.sandbox`: `protegida` | `rede` | `livre`; default `rede`):
- **Antigravity:** requires `.baco/antigravity/leitura.json` matching `templates/antigravity/leitura.json`. For implementer worktrees, prepare with `baco antigravity-task <worktree> --sandbox <mode>` (writes `.agents/hooks.json` with `ops/runner/antigravity-guard.mjs` and `.agents/baco-construcao.json`, both excluded via `.git/info/exclude`).
- **Codex:** requires `.codex/rules/baco.rules` and `.codex/rules/conductor.rules` matching `templates/codex/`. Task worktrees isolate `.codex/rules/` during implementation and `task-close` refuses merges that modify `.codex/`.
- **Claude Code:** uses plugin `hooks/hooks.json` (`branch-guard`, `write-guard`, `autonomy-guard`, `context-size`, `board-sync`, `baco-context`).
- **Verification:** run `baco verify-guards` to verify all guard hooks across Claude Code, Codex and Antigravity in one command.

## 3. Worktrees and Protected Branches

- Never edit application files on protected branches (`main`, `master`, `develop`). `hooks/branch-guard.mjs` blocks edits on protected branches in all three tools.
- Task worktrees live under `.worktrees/<ENT>-<T-NNN>`. Remove cleanly with `baco worktree-remove <folder>` (never `git worktree remove --force` over dirty work).
- Follow Stage 4 for `baco cleanup-branches` after integration and at closeout.

## 4. Context Size Handoff and Version Change

- When `hooks/context-size.mjs` warns that context crossed `context.handoff_at` (or model compaction margin):
  1. Finish only the immediate action. Defaults are 245k for Claude Code, 375k for Antigravity and 300k for Codex. At the hard limit only save state and transfer. Respect lower window and idle compaction limits.
  2. Use `baco state set <ENT-NNN> --status handoff` and `baco state render <ENT-NNN>` or a single brief under `.baco/logs/retomada/` outside delivery. Include the active task, unresolved risk and next command.
  3. In Base use `conversa` action `abrir` with `solta: true`, the old link and the next title. For silent transfers only, explicitly instruct the **new** conversation to call `concluir` on the old link once idle and verify it left active conversations. Never self-close. Keep delivery reports, corrections, decisions and important notices visible until read. If uncertain keep open.
  4. Resume from `baco state show <ENT-NNN> --resume` or the brief and the current screen or spec excerpt. Do not reload the whole project or design guides. Outside Base provide the same short prompt.
- When `context-size.mjs` warns that a newer BACO plugin version is installed, save state at the end of the current step and give the user a prompt to open a fresh conversation (new plugin versions only load on fresh conversations).
