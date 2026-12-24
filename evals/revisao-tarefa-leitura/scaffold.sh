#!/usr/bin/env bash
set -euo pipefail
bash "$(dirname "$0")/../lib/make-repo.sh" revisao-tarefa-leitura baco/ENT-001
git worktree add -q -b baco/ENT-001-T-002 .worktrees/ENT-001-T-002
