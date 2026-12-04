#!/usr/bin/env bash
set -euo pipefail

# Resolve absolute path to script directory
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# Link ~/.dotfiles to this checkout the first time, and never move it after:
# every ~/.claude link goes through it, so a run from another checkout (a
# worktree) would point them all into a folder that goes away
if [[ ! -e ~/.dotfiles && ! -L ~/.dotfiles ]]; then
  ln -s "$DIR" ~/.dotfiles
elif [[ "$(readlink -f ~/.dotfiles)" != "$DIR" ]]; then
  echo "Error: ~/.dotfiles is $(readlink -f ~/.dotfiles), not this checkout ($DIR). Run ~/.dotfiles/rebuild.sh, or remove ~/.dotfiles to move it here."
  exit 1
fi

# Catch ~/.dotfiles up with origin's main first, so a merged PR is what gets
# built (catch-up.mjs says how, and every outcome; it never stops the
# build), then run again from the rebuild.sh that brought, once. A new
# machine has no node until its first build.
if [[ -z "${REBUILD_CAUGHT_UP:-}" ]] && command -v node >/dev/null; then
  node "$DIR/home/.claude/hooks/catch-up.mjs" || true
  REBUILD_CAUGHT_UP=1 exec "$DIR/rebuild.sh" "$@"
fi

# Allow overriding the configuration name via argument, default to 'windows'
CONFIG_NAME="${1:-windows}"

exec sudo nixos-rebuild switch --flake ~/.dotfiles#"${CONFIG_NAME}"
