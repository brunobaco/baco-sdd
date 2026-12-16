# Verifying an account

Load this reference when you list accounts, run `baco account check`, choose an account before a batch of calls, or see an account that failed on its first call. It belongs to [ambientes.md](ambientes.md), section 5, "Multiple accounts of the same tool".

`baco account list` no longer says `livre`. With no mark and no recent check it says `sem registro de impedimento`, which is not a quota reading: a reserve shown as free once returned a usage limit on its first call. An account is `verificada às HH:MM para o modelo <m>` for 30 minutes after a check, `sem cota até <data, fuso>` while a mark holds, and `sem login` without a login.

## What each tool offers

Confirmed on a machine with the three tools installed:

| Tool | Reading the quota without spending it | What BACO does |
|---|---|---|
| Antigravity | `antigravity usage --json` (help text: "Show account quota usage"). The envelope's `command.data.groups[]` (one per model family, such as `Gemini Models` and `Claude and GPT models`) hold `buckets[]` with `window`, `remaining_fraction` (0 to 1) and `reset_time` (ISO, or the text `undefined` when the bucket does not apply) | `baco account check <entry> --model <m>`; `harness-run start` runs it before choosing an account. A bucket at zero marks the account until its reset |
| Codex | No command: `codex login status` shows only the login. Each call writes `rate_limits` to its session file (`token_count` events: `primary` and `secondary` windows with `used_percent`, `window_minutes`, `resets_at` in epoch seconds) | After a call that wrote its answer, `harness-run wait` reads them: the account is verified, or marked until the reset when a window is full |
| Claude Code | No command: `claude auth status` shows only whether the login is valid | Verified only by a successful call; a quota or login failure marks it as before |

## How to use it

1. Before a batch of calls on Antigravity, run `baco account check <entry> --model <m>` in its own command: the conductor sees which reserves have no quota before the first call. A group is chosen by the model's family; an unknown family, a missing program, a timeout or an unreadable answer leave the account as it was, and the marks and the call's own response decide, as before.
2. `baco account pick` and `harness-run start` offer verified accounts first, then those with no record, and never one marked without quota before its mark ends.
3. `baco account list --model <m>` also shows, per account, the failed attempts out of all and the minutes lost, so a reserve that keeps failing shows up. The counters and the checks live in `.baco/logs/contas-estado.json` (ids, model names and numbers only; written where git ignores the logs), never in `contas.json`.
4. Quota state is a hint, not a promise: a verified account can still fail on the call, and then the usual mark and switch apply.
