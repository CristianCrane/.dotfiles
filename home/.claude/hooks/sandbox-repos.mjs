// The sandbox's write grant for the user's repos (~/github/CristianCrane,
// .dotfiles#101), with what it keeps read-only: every path under them
// whose contents later run outside the sandbox. claude-as-agent.sh runs it
// at each start and adds what it prints to the sandbox it hands Claude
// Code, so the grant never goes out without its denials:
//
//   node sandbox-repos.mjs <root> [<live checkout>]
//
// prints {"allowWrite": [...], "denyWrite": [...]}, absolute paths, or
// nothing to add ({} lists empty) when <root> isn't a folder. Over
// MAX_PATHS (bubblewrap takes 9,000 arguments, about 3,000 mounts, Claude
// Code's own included), or on any error, it says why and exits 1, and the launcher
// starts Claude Code without the grant.
//
// Linux's sandbox takes no globs in these lists (settings-reference, "Where
// wildcards work in sandbox paths"), and Claude Code's own denials
// (.git/hooks, .git/config, .mcp.json, .claude's settings, hooks and
// skills) cover only the session's own folders, never a write grant
// (sandbox-environments, "What the runtime blocks on its own"), so each
// path is listed here, per repo and worktree found now. A repo or
// worktree made later in the session isn't covered until the next start.
//
// Denied, in <root> and in each git working tree at its top level or
// listed by one of their .git/worktrees:
// - .git/hooks, .git/config and config.worktree, and a worktree's .git
//   file and its commondir and gitdir: where git finds hooks, fsmonitor and
//   the other commands it runs, the next time you or Claude Code (whose
//   worktree commands run outside the sandbox) run git there;
// - the folder core.hooksPath names (.githooks in dotfiles and
//   empire-cleaning);
// - .claude's settings, hooks, skills, commands, agents and the rest
//   Claude Code loads (CLAUDE_PATHS, its own list for a session's folder),
//   and .mcp.json: a session started there runs them;
// - .vscode and .idea, whose tasks and run settings an editor runs.
// And in the live checkout (~/.dotfiles), everything but .git and .claude:
// home.nix links its home/ into ~ (nvim, wezterm, starship, ~/.claude's
// settings and hooks) and `rebuild` applies its Nix files as root.
//
// A path with folders inside it can be renamed away, its read-only mounts
// going with it, and a new one put in its place, unless it is a mount
// itself: so each folder on the way to a denied path (each tree, its
// .git, .git/worktrees and each entry, .claude and .claude/worktrees) is
// granted on its own, which bubblewrap mounts separately.
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { git } from "./lib.mjs";

// what Claude Code keeps read-only in a session's own .claude
export const CLAUDE_PATHS = [
  "settings.json",
  "settings.local.json",
  "hooks",
  "skills",
  "commands",
  "agents",
  "workflows",
  "routines",
  "output-styles",
  "launch.json",
  "scheduled_tasks.json",
  "loop.md",
];
// at each tree's top level
export const TREE_PATHS = [".mcp.json", ".vscode", ".idea"];
export const MAX_PATHS = 2000;

const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};
const kind = (path) => {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other";
  } catch {
    return null;
  }
};
const within = (root, path) => path === root || path.startsWith(root + sep);
const list = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

// a working tree's core.hooksPath, resolved (null when unset), and
// whether git reads config.worktree files there (extensions.worktreeConfig)
const gitConfig = (tree) => {
  let found = "";
  try {
    found = git(tree, "config", "--get-regexp", "^(core\\.hookspath|extensions\\.worktreeconfig)$");
  } catch {}
  let hooks = null;
  let worktreeConfig = false;
  for (const line of found.split("\n")) {
    const [, key, value = ""] = line.match(/^(\S+) ?(.*)$/) ?? [];
    if (key === "extensions.worktreeconfig") worktreeConfig = value === "" || /^(true|yes|on|1)$/i.test(value);
    if (key === "core.hookspath" && value) {
      const path = value === "~" || value.startsWith("~/") ? join(homedir(), value.slice(1)) : value;
      hooks = resolve(tree, path);
    }
  }
  return { hooks, worktreeConfig };
};

export function repoPolicy(rootPath, { live, max = MAX_PATHS } = {}) {
  const root = real(rootPath);
  if (!root || kind(root) !== "dir") return { allowWrite: [], denyWrite: [] };
  const allow = new Set([root]);
  const deny = new Set();

  // .claude and .mcp.json, wherever a session can start. With no .claude,
  // one path in it is enough: the sandbox mounts an empty read-only folder
  // at a denied path's first missing part, so .claude can't be made
  const claude = (dir) => {
    if (kind(join(dir, ".claude")) !== "dir") return deny.add(join(dir, ".claude", CLAUDE_PATHS[0]));
    allow.add(join(dir, ".claude"));
    if (kind(join(dir, ".claude/worktrees")) === "dir") allow.add(join(dir, ".claude/worktrees"));
    for (const name of CLAUDE_PATHS) deny.add(join(dir, ".claude", name));
  };
  claude(root);
  deny.add(join(root, ".mcp.json"));

  // the working trees: each at the top level, then each a .git/worktrees
  // entry names, by the .git file its gitdir points at
  const trees = [];
  const seen = new Set();
  const add = (path) => {
    const tree = real(path);
    if (!tree || seen.has(tree) || !within(root, tree) || tree === root || !kind(join(tree, ".git"))) return;
    seen.add(tree);
    trees.push(tree);
  };
  for (const name of list(root).sort()) add(join(root, name));
  for (let i = 0; i < trees.length; i++) {
    const tree = trees[i];
    const gitDir = join(tree, ".git");
    const { hooks, worktreeConfig } = gitConfig(tree);
    // config.worktree is read only with extensions.worktreeConfig on, set
    // in .git/config, which is denied
    const configs = worktreeConfig ? ["config.worktree"] : [];
    allow.add(tree);
    if (kind(gitDir) === "dir") {
      allow.add(gitDir);
      for (const name of ["hooks", "config", ...configs]) deny.add(join(gitDir, name));
      const entries = join(gitDir, "worktrees");
      if (kind(entries) === "dir") {
        allow.add(entries);
        for (const name of list(entries).sort()) {
          const entry = join(entries, name);
          if (kind(entry) !== "dir") continue;
          allow.add(entry);
          for (const file of ["commondir", "gitdir", ...configs]) deny.add(join(entry, file));
          try {
            const pointer = readFileSync(join(entry, "gitdir"), "utf8").trim();
            add(dirname(resolve(entry, pointer)));
          } catch {}
        }
      }
    } else {
      deny.add(gitDir);
    }
    if (hooks && within(tree, hooks) && hooks !== tree) {
      // the hooks' top folder in the tree, so it can't be renamed away;
      // in .git, the folder itself
      const top = relative(tree, hooks).split(sep)[0];
      deny.add(top === ".git" ? hooks : join(tree, top));
    } else if (hooks && within(root, hooks)) {
      deny.add(hooks);
    }
    claude(tree);
    for (const name of TREE_PATHS) deny.add(join(tree, name));
  }

  const checkout = live && real(live);
  if (checkout && seen.has(checkout)) {
    for (const name of list(checkout)) if (name !== ".git" && name !== ".claude") deny.add(join(checkout, name));
  }

  const count = allow.size + deny.size;
  if (count > max)
    throw new Error(`${count} paths for ${trees.length} working trees under ${root}, over the ${max} it hands the sandbox`);
  return { allowWrite: [...allow].sort(), denyWrite: [...deny].sort() };
}

if (process.argv[1] && real(process.argv[1]) === real(new URL(import.meta.url).pathname)) {
  const [root, live] = process.argv.slice(2);
  try {
    if (!root || !isAbsolute(root)) throw new Error("usage: sandbox-repos.mjs <root> [<live checkout>], absolute paths");
    process.stdout.write(`${JSON.stringify(repoPolicy(root, { live }))}\n`);
  } catch (error) {
    process.stderr.write(`sandbox-repos: ${error.message}\n`);
    process.exit(1);
  }
}
