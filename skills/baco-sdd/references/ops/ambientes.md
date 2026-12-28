# Multi-Harness Operations (Claude Code, Codex, Antigravity)

BACO-SDD v2 supports three first-class tools: **Claude Code**, **Codex** and **Antigravity**. All hooks, role calls, sandboxes and verification guards work identically across all three.

## 1. Running Roles Across Harnesses (`baco harness-run`)

Use native subagents when the role runs on the conductor's own tool, and `baco harness-run` when calling another tool (especially to enforce cross-family cold review):

- **Start:** `baco harness-run start --harness <entry> --agent <role> --model <m> --prompt "<brief>" --answer <file> [--folder <dir>] [--effort alto|medio|baixo] [--ent <ENT-NNN>]`
  - Must run as a standalone shell command (or `cd <dir> && ...`), never chained with `;`, `&&` after it, pipes or loops (enforced by `hooks/autonomy-guard.mjs`).
- **Wait:** `baco harness-run wait <id>... --max 540`
  - Wait in a single long call (up to 9 minutes); repeat only on exit code 2. Never poll in short loops, and never pipe stdout.
- **Collect:** `baco harness-answer <id>` (prints full result and any account/session follow-up).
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
- `baco cleanup-branches <ENT-NNN> [--apply]` cleans merged task branches/worktrees and runs declared `cleanup.commands`.

## 4. Context Size Handoff and Version Change

- When `hooks/context-size.mjs` warns that context crossed `context.handoff_at` (or model compaction margin):
  1. Finish the current atomic step (never stop halfway through a commit or review import).
  2. Update `.baco/state/<ENT-NNN>.json` (`baco state set <ENT-NNN> --status handoff`) and run `baco state render <ENT-NNN>`.
  3. Hand off cleanly to a new conversation with a short prompt naming `baco state show <ENT-NNN> --resume`.
- When `context-size.mjs` warns that a newer BACO plugin version is installed, save state at the end of the current step and give the user a prompt to open a fresh conversation (new plugin versions only load on fresh conversations).
