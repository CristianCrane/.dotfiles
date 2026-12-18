# Dotfiles

The NixOS-on-WSL2 system (a flake, applied with `rebuild`) and Claude Code's own config, `home/.claude`, which `home.nix` (`claudeSettings`) links into `~/.claude`.

- **Changes reach `main` by PR, and only the user merges.** A ruleset holds `main` (PR only, no force push, no bypass). Build in a Claude Code worktree off `origin/main` and open the PR as cristiancrane-agent. CI (`.github/workflows/hooks.yml`) runs the hook tests. The user's own saves into `~/.dotfiles` (`/model`, a plugin toggle) land the same way when asked: copy the changed files into a worktree off `origin/main`.
- **The links point at `~/.dotfiles`'s working tree,** so whatever it has checked out is live in every session: keep it on `main`. `hooks/catch-up.mjs` fast-forwards it at each session start, so a merged PR is live from the next session. Try a hook change from a worktree first, by registering the worktree's copy in a project's `.claude/settings.local.json` (remove it after).
- **Config changes go here and get committed,** never through installers that write around it, so a new machine gets them from `rebuild`.
- **The agent's login:** `home/.claude/hooks/claude-as-agent.sh` starts Claude Code with the agent's token (`~/.config/claude-github/env`) as `GH_TOKEN` and git's GitHub credential, so sessions act as cristiancrane-agent. `settings.json`'s `permissions.deny` keeps the Read tool off the user's logins; a project can't loosen it, since a deny from any scope wins.
- **Hooks** (`home/.claude/hooks`, each one's header says what it does) have their cases in `hooks.test.mjs`. A change adds cases and runs them: `node --test 'home/.claude/hooks/*.test.mjs'`.
- **A hook that deletes things** survives being killed partway and two runs at once (SessionStart fires on startup, resume, clear, compact and fork): a lock, touching only what this run judged, every step safe to cut short.
- **A hook that prints at session start** is tried on a real, busy repo first. An agent's compaction fires it too (its input has `agent_id`), so it says only what an agent needs, or nothing.
