#!/usr/bin/env bash
# Starts Claude Code as cristiancrane-agent, the GitHub account Claude
# acts as, so CristianCrane is only the asker (sdlc#65). home.nix's zsh
# `claude()` and nvim's claudecode (terminal_cmd) start Claude Code through
# it; any arguments go on to `claude`.
#
# It reads the agent's token from ~/.config/claude-github/env (mode 600:
# CLAUDE_GITHUB_TOKEN='…', and CLAUDE_GITHUB_LOGIN, which must be the
# agent's when given) here, outside the sandbox, and hands it to this one
# Claude Code process only:
# - GH_TOKEN, for gh;
# - GIT_HTTP_BASIC, the same token as git's HTTPS credential, given by a
#   credential helper set in GIT_CONFIG_* (which also drops any other
#   github.com helper, and sends SSH remotes to HTTPS, since ~/.ssh is
#   the asker's, and keeps fetch off submodules);
# - the agent as git's author and committer.
# settings.json masks both variables inside the sandbox: a command there
# sees a stand-in, and the sandbox proxy puts the token back only on
# requests to api.github.com and github.com.
#
# Two known costs: a `!` command typed in a session runs outside the
# sandbox, as the agent with its real token; and since the proxy puts the
# token back anywhere in a request, a session can send the stand-in to
# GitHub, read it echoed back, and so hold the agent's own token, never
# the asker's (accepted on sdlc#65).
#
# The sandbox it hands Claude Code also lets Bash write in your repos,
# ~/github/CristianCrane, except where a write would later run outside it
# (git hooks and config, .claude, .mcp.json, editor tasks, and all of the
# live ~/.dotfiles but its .git and .claude): sandbox-repos.mjs lists them
# at each start (.dotfiles#101).
#
# Anything wrong (no file, a file others can read, no token, another
# login, no bubblewrap, socat or jq, no sandbox in settings.json, a
# --settings of yours that isn't JSON or a readable file) stops it
# with what to do, exit 1, and Claude Code doesn't start: never as the
# asker.
set -euo pipefail

agent=cristiancrane-agent
email=367964951+cristiancrane-agent@users.noreply.github.com
file=~/.config/claude-github/env
shown='~/.config/claude-github/env'

stop() {
  printf 'Claude Code didn'\''t start: %s\n' "$1" >&2
  shift
  printf '%s\n' "$@" >&2
  exit 1
}

if [[ ! -f $file ]]; then
  stop "it runs as $agent on GitHub, and its token file, $shown, is missing." \
    "Sign in to GitHub as $agent, make it a token (as on CristianCrane/sdlc#65), and save it:" \
    "  mkdir -p ~/.config/claude-github && install -m 600 /dev/null $shown" \
    "  then put CLAUDE_GITHUB_TOKEN='<the token>' in it, and run claude again."
fi
mode=$(stat -c %a "$file")
if (( 8#$mode & 8#077 )); then
  stop "$shown, $agent's token, is mode $mode, so others can read it." \
    "  chmod 600 $shown" "then run claude again."
fi

# KEY=value lines, the value bare or in single or double quotes; read,
# not run
token= login=
while IFS= read -r line || [[ -n $line ]]; do
  [[ $line =~ ^[[:space:]]*(export[[:space:]]+)?(CLAUDE_GITHUB_TOKEN|CLAUDE_GITHUB_LOGIN)=(.*)$ ]] || continue
  key=${BASH_REMATCH[2]} value=${BASH_REMATCH[3]%"${BASH_REMATCH[3]##*[![:space:]]}"}
  [[ $value =~ ^\'(.*)\'$ || $value =~ ^\"(.*)\"$ ]] && value=${BASH_REMATCH[1]}
  if [[ $key == CLAUDE_GITHUB_TOKEN ]]; then token=$value; else login=$value; fi
done < "$file"

[[ -n $token ]] || stop "$shown holds no CLAUDE_GITHUB_TOKEN." \
  "Put CLAUDE_GITHUB_TOKEN='<$agent's token>' in it, then run claude again."
if [[ -n $login && ${login,,} != "$agent" ]]; then
  stop "$shown is for $login, and Claude Code runs as $agent." \
    "Put $agent's token in it, with CLAUDE_GITHUB_LOGIN=$agent, then run claude again."
fi

# settings.json's sandbox needs bwrap and socat (failIfUnavailable), and
# jq reads it below: said here with the fix, before Claude Code's own error
for tool in bwrap socat jq; do
  command -v "$tool" > /dev/null ||
    stop "$tool isn't installed, and Claude Code's sandbox needs it." "Run rebuild, open a new terminal, then run claude again."
done

export GH_TOKEN=$token
GIT_HTTP_BASIC=$(printf 'x-access-token:%s' "$token" | base64 -w0)
export GIT_HTTP_BASIC
unset token
export GIT_AUTHOR_NAME=$agent GIT_COMMITTER_NAME=$agent
export GIT_AUTHOR_EMAIL=$email GIT_COMMITTER_EMAIL=$email
# an empty helper first drops any set before (gh's, the asker's); git 2.46+
# takes a ready Authorization header (authtype) from a helper
export GIT_CONFIG_COUNT=5
export GIT_CONFIG_KEY_0=credential.https://github.com.helper GIT_CONFIG_VALUE_0=
export GIT_CONFIG_KEY_1=credential.https://github.com.helper
export GIT_CONFIG_VALUE_1='!f() { test "$1" = get || exit 0; while IFS= read -r l && [ -n "$l" ]; do :; done; printf "capability[]=authtype\nauthtype=Basic\ncredential=%s\n" "$GIT_HTTP_BASIC"; }; f'
export GIT_CONFIG_KEY_2=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_2=git@github.com:
export GIT_CONFIG_KEY_3=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_3=ssh://git@github.com/
# the sandbox makes a missing .gitmodules unreadable, and fetch warns of it
# twice on each run; none of these repos has submodules
export GIT_CONFIG_KEY_4=fetch.recurseSubmodules GIT_CONFIG_VALUE_4=false
# pnpm's store and cache, for the sandbox's commands only: settings.json
# lets them write ~/.cache/claude-sandbox and nowhere else in home but
# your repos, so
# they can't change the store your own pnpm links from
mkdir -p ~/.cache/claude-sandbox/pnpm-store ~/.cache/claude-sandbox/pnpm-cache
export pnpm_config_store_dir=~/.cache/claude-sandbox/pnpm-store
export pnpm_config_cache_dir=~/.cache/claude-sandbox/pnpm-cache
# the sandbox and the deny list, from the settings.json beside this file,
# given again as --settings: that ranks them above a project's .claude
# settings, and makes Claude Code ignore a project's entries that would
# loosen the sandbox (sandbox-admin-config: "Limit how a repository can
# loosen Bash sandboxing")
settings=${BASH_SOURCE[0]%/*}/../settings.json
policy=$(jq -ce '{sandbox, permissions: {deny: .permissions.deny}} | select(.sandbox.enabled and .permissions.deny)' "$settings") ||
  stop "$settings has no sandbox or deny list for it to hold." "Fix it, then run claude again."
# Bash writes in your repos too (~/github/CristianCrane, .dotfiles#101),
# with the paths in them that later run outside the sandbox kept
# read-only: sandbox-repos.mjs lists both from the repos as they are now,
# and the grant goes in only with its denials. If it can't, the session
# starts without the grant, writing only in its own folders
repos=~/github/CristianCrane
if grant=$(node "${BASH_SOURCE[0]%/*}/sandbox-repos.mjs" "$repos" ~/.dotfiles); then
  policy=$(jq -c --argjson g "$grant" 'if ($g.allowWrite | length) == 0 then . else
    .sandbox.filesystem.allowWrite = ((.sandbox.filesystem.allowWrite // []) + $g.allowWrite)
    | .sandbox.filesystem.denyWrite = ((.sandbox.filesystem.denyWrite // []) + $g.denyWrite) end' <<< "$policy")
else
  printf '%s\n' "claude-as-agent: Bash can't write in $repos this time, only in the session's own folders (above)." >&2
fi

# Claude Code keeps only the last --settings it's given, so a --settings of
# your own would drop the one above whole (shown on .dotfiles#101). Yours
# are merged into it instead (JSON or a file, as Claude Code takes them;
# later ones win, key by key): settings.json's sandbox holds over yours, and
# its deny list stays, with yours added
args=() mine=()
while (( $# )); do
  case $1 in
    --) args+=("$@"); break ;;
    --settings)
      (( $# > 1 )) || stop "--settings has no value after it." "Give it JSON or a settings file, then run claude again."
      mine+=("$2"); shift 2 ;;
    --settings=*) mine+=("${1#--settings=}"); shift ;;
    *) args+=("$1"); shift ;;
  esac
done
docs=()
for value in "${mine[@]}"; do
  if [[ $value =~ ^[[:space:]]*\{ ]]; then
    doc=$value
  else
    [[ -f $value && -r $value ]] || stop "--settings $value isn't JSON, or a file it can read." "Fix it, then run claude again."
    doc=$(< "$value")
  fi
  jq -e 'type == "object"' <<< "$doc" > /dev/null 2>&1 ||
    stop "--settings $value isn't a JSON object of settings." "Fix it, then run claude again."
  docs+=("$doc")
done
if (( ${#docs[@]} )); then
  yours=$(printf '%s\n' "${docs[@]}" | jq -cs 'reduce .[] as $s ({}; . * $s)')
  if jq -e --argjson p "$policy" 'has("sandbox") and .sandbox != $p.sandbox' <<< "$yours" > /dev/null; then
    printf '%s\n' "claude-as-agent: your --settings' sandbox is set aside, and settings.json's holds; change it there." >&2
  fi
  policy=$(jq -c --argjson p "$policy" '.sandbox = $p.sandbox
    | .permissions.deny = ($p.permissions.deny + [(.permissions.deny // [])[] | select(IN($p.permissions.deny[]) | not)])' <<< "$yours")
fi
exec claude --settings "$policy" "${args[@]}"
