#!/usr/bin/env bash
# host-port PORT... -- COMMAND...: runs COMMAND where this computer's
# localhost PORTs answer, such as empire-cleaning's test Postgres (5433):
#   host-port 5433 -- pnpm --filter @empire-cleaning/server run test:quick
# home.nix puts it on PATH.
#
# In Claude Code's sandbox on Linux each command has a localhost of its own,
# and database drivers ignore the sandbox's proxy (sandbox-troubleshooting,
# "A sandboxed command can't reach a server on localhost"). So for each PORT
# this listens on the sandbox's 127.0.0.1:PORT and carries each connection
# through the proxy (HTTP CONNECT) to the computer's 127.0.0.1:PORT, which
# the proxy allows only when settings.json's allowedDomains names
# "127.0.0.1:PORT". The command stays sandboxed. Where the ports already
# answer (outside the sandbox) it runs COMMAND as it is.
#
# What an allowed port opens is whatever the server behind it can do: the
# test Postgres's superuser can run programs in its container (COPY ... TO
# PROGRAM), which reaches the internet, so 5433 is a way around
# allowedDomains until empire-cleaning's tests use a role that isn't one.
set -euo pipefail

usage() {
  printf 'usage: host-port PORT... -- COMMAND...\n' >&2
  exit 2
}
ports=()
while (($#)) && [[ $1 != -- ]]; do
  [[ $1 =~ ^[0-9]+$ ]] || usage
  ports+=("$1")
  shift
done
(($# > 1)) || usage
shift
((${#ports[@]})) || usage

answers() { (exec 3<> "/dev/tcp/127.0.0.1/$1") 2> /dev/null; }

missing=()
for port in "${ports[@]}"; do answers "$port" || missing+=("$port"); done
proxy=${HTTPS_PROXY:-${https_proxy:-}}
# nothing to carry, or no proxy to carry it: the command as it is
((${#missing[@]})) && [[ -n $proxy ]] || exec "$@"

[[ $proxy =~ ^https?://(([^:@/]*):([^@/]*)@)?([^:/@]+):([0-9]+)/?$ ]] || {
  printf 'host-port: %s is not a proxy URL it can use\n' "$proxy" >&2
  exit 2
}
user=${BASH_REMATCH[2]} pass=${BASH_REMATCH[3]} host=${BASH_REMATCH[4]} proxyport=${BASH_REMATCH[5]}

pids=() auth=
cleanup() {
  ((${#pids[@]})) && kill "${pids[@]}" 2> /dev/null
  [[ -z $auth ]] || rm -f "$auth"
}
trap cleanup EXIT
options=proxyport=$proxyport
if [[ -n $user ]]; then
  # the proxy's login, from a file so no character in it needs escaping
  auth=$(mktemp)
  # the URL's login is percent-encoded (an @ as %40); the proxy wants it as is
  printf '%b:%b' "${user//%/\\x}" "${pass//%/\\x}" > "$auth"
  options+=,proxyauthfile=$auth
fi
for port in "${missing[@]}"; do
  socat "TCP-LISTEN:$port,bind=127.0.0.1,reuseaddr,fork" "PROXY:$host:127.0.0.1:$port,$options" &
  pids+=($!)
done
# until each listens, for up to 5 seconds
for port in "${missing[@]}"; do
  for ((try = 0; try < 50; try++)); do
    answers "$port" && continue 2
    sleep 0.1
  done
  printf 'host-port: nothing listens on 127.0.0.1:%s\n' "$port" >&2
  exit 1
done

status=0
"$@" || status=$?
exit "$status"
