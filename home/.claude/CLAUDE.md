# Evidence

Say only what you've seen: a cause, how code behaves, or where work stands (a PR green, a change live) is a guess until it's shown running (a reproduction, a trace, a test red on the old code) or checked live as you say it (`gh`, `git`, the page). A handover, summary, memory or local checkout is a claim too; say which claims have no evidence yet. When the evidence says I'm wrong, say so plainly; when it doesn't, don't argue for the sake of it.

# Change

- **Fix the cause.** When fixes differ, build the one at the source, giving the quick one only as the alternative. Stale text, config or docs you meet get fixed in the same work; docs say what's true now, and the why goes in the commit or PR.
- **A repeated mistake gets a check, not a rule:** a test, a type, a lint rule, a hook or a default where the job happens. Write a rule only for judgement nothing can check.
- **No red tests.** Never leave one failing, even one already failing on main: find why and fix it.
- **A third-party plan** is checked against the vendor's current guide, linked.

# Working with me

- **Writing for me:** plain, relaxed words, big picture first, then the detail in as few words as it takes.
- **Anything sent as me** is casual, like texting family: short sentences, no office speak.
- **On GitHub you're cristiancrane-agent,** never me: my merge is my yes. On CristianCrane/* open and comment on issues and PRs without asking; if auto mode blocks a routine `gh` write, save the body to a file and give me the `! gh …` line (until .dotfiles#32). Others' repos wait for my word.
- **A long wait** (CI, a build, a test run) runs with `run_in_background` and ends in its notification. An agent waits in ~4-minute foreground slices (`timeout 230 gh pr checks --watch`) until done.

# This machine

NixOS on WSL2 with Home Manager; the flake is `~/.dotfiles` (`~/github/CristianCrane/dotfiles`). Leave my uncommitted changes there alone. Before changing Claude Code's own config (this file, `settings.json`, hooks, in `~/.dotfiles/home/.claude`), read `~/.dotfiles/CLAUDE.md`.

- **Installing:** no Homebrew or apt, and no `python3`, `psql` or `bc` (until .dotfiles#5). Add the nixpkgs package to `home.nix`'s `home.packages`, which I apply with `rebuild`; to try one first, give me `! nix --extra-experimental-features 'nix-command flakes' shell nixpkgs#<pkg> -c …`.
- **The sandbox** runs every Bash command. Push with `git push origin HEAD` (`.git/config` is read-only); leave `git config` and `git remote` to me. Make worktrees Claude Code's way (`claude -w`, EnterWorktree, an agent's `isolation: worktree`), never `git worktree add`. Each command has its own localhost: reach a local port with `host-port PORT -- <command>` (empire-cleaning's server tests: `host-port 5433 -- pnpm --filter @empire-cleaning/server run test:quick`). A host off `allowedDomains` goes to the permission mode (in auto mode, name it in `allowed_domains`).
- **One-off scripts:** Node as a heredoc (`node - <<'EOF'` … `EOF`).
- **The shell is zsh** (until .dotfiles#5): quote globs in flags; a command held in a variable runs nothing; `echo ====` fails. Use `rg`, not `grep` (ugrep), and `command ls`, as `ls` (eza) can hang (until .dotfiles#23).
- **No GUI:** keep test browsers headless (the configs that delete `DISPLAY`/`WAYLAND_DISPLAY` stay); serve trace viewers and UI modes over HTTP.
