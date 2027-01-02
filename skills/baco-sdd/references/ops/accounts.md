# Multi-Account Rotation (`baco account`)

When a machine has multiple accounts configured for Claude Code, Codex or Antigravity, BACO rotates accounts automatically before falling back to a reserve harness.

## 1. Machine-Local Configuration (Never Committed)

Accounts are machine-specific and live outside git:
- Account folders detected automatically by the environment, OR
- Lists in `.baco/local.env` (gitignored): `BACO_ACCOUNTS_CLAUDE_CODE`, `BACO_ACCOUNTS_CODEX`, `BACO_ACCOUNTS_ANTIGRAVITY`.
- Set `harnesses.<name>.accounts: off` in `.baco/config.yaml` to disable rotation for a specific harness entry.

## 2. Engine Commands

- `baco account list <harness> [--model <model>]`: shows available accounts, active default and any recorded cooldowns (family-aware).
- `baco account pick <harness> [--account <id>] [--model <model>]`: returns the environment prefix for the next available account with quota for that model family (exits non-zero when every account for that family is spent).
- `baco account spent <harness> <id> [--until <iso>] [--reason quota|login] [--model <model>]`: records quota or login exhaustion for a specific account/model family so subsequent calls skip it automatically.
- `baco account check <harness> --model <model> [--force]`: checks login and quota readiness without starting work.

Isolated Antigravity calls and readers get a fresh temporary home with a private copy of `config.json` when present. Resuming a call keeps its home. If preparing a folder fails, check the folder and retry. Never mark an account spent based on a folder error.

## 3. Rotation Order

1. Prefer the primary harness and its healthy accounts (`baco account pick`).
2. If all accounts of the primary harness are spent for the needed model family, advance to the next entry in `roles.<role>` of `.baco/config.yaml`.
3. Never hardcode account paths or credentials inside `.baco/config.yaml`, `plano.md` or commits.
