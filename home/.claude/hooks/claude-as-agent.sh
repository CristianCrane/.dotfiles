#!/usr/bin/env bash
# Starts Claude Code as cristiancrane-agent, the GitHub account Claude
# acts as, so CristianCrane is only the asker. home.nix's zsh
# `claude()` and nvim's claudecode (terminal_cmd) start Claude Code through
# it; any arguments go on to `claude`.
#
# It reads the agent's token from ~/.config/claude-github/env (mode 600:
# CLAUDE_GITHUB_TOKEN='…', and CLAUDE_GITHUB_LOGIN, which must be the
# agent's when given) and hands it to this one Claude Code process only:
# - GH_TOKEN, for gh;
# - GIT_HTTP_BASIC, the same token as git's HTTPS credential, given by a
#   credential helper set in GIT_CONFIG_* (which also drops any other
#   github.com helper, and sends SSH remotes to HTTPS, since ~/.ssh is
#   the asker's);
# - the agent as git's author and committer.
#
# Anything wrong (no file, a file others can read, no token, another
# login) stops it with what to do, exit 1, and Claude Code doesn't start:
# never as the asker.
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
    "Sign in to GitHub as $agent, make it a personal access token, and save it:" \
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

export GH_TOKEN=$token
GIT_HTTP_BASIC=$(printf 'x-access-token:%s' "$token" | base64 -w0)
export GIT_HTTP_BASIC
unset token
export GIT_AUTHOR_NAME=$agent GIT_COMMITTER_NAME=$agent
export GIT_AUTHOR_EMAIL=$email GIT_COMMITTER_EMAIL=$email
# an empty helper first drops any set before (gh's, the asker's); git 2.46+
# takes a ready Authorization header (authtype) from a helper
export GIT_CONFIG_COUNT=4
export GIT_CONFIG_KEY_0=credential.https://github.com.helper GIT_CONFIG_VALUE_0=
export GIT_CONFIG_KEY_1=credential.https://github.com.helper
export GIT_CONFIG_VALUE_1='!f() { test "$1" = get || exit 0; while IFS= read -r l && [ -n "$l" ]; do :; done; printf "capability[]=authtype\nauthtype=Basic\ncredential=%s\n" "$GIT_HTTP_BASIC"; }; f'
export GIT_CONFIG_KEY_2=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_2=git@github.com:
export GIT_CONFIG_KEY_3=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_3=ssh://git@github.com/
# settings.json's deny list needs no --settings to hold: deny rules from
# every scope combine, and a deny blocks an allow from any other scope
# (https://code.claude.com/docs/en/permissions, "Settings precedence")
exec claude "$@"
