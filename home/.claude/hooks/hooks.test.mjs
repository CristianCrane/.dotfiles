// The hooks' cases: prune-merged (the SessionStart hook that removes
// merged work), claude-as-agent (what starts Claude Code as the agent),
// sandbox-repos (its sandbox's write grant for the repos),
// host-port (a sandboxed command's way to a localhost port),
// catch-up (the SessionStart hook that fast-forwards
// ~/.dotfiles), main-session (the main session's SessionStart message),
// status-line (settings.json's statusLine), settings-format, and the repo's .githooks (pre-commit, which runs
// settings-format, and post-commit). Run from the repo root:
//
//   node --test 'home/.claude/hooks/*.test.mjs'
//
// (quoted, so node expands the glob: Node 24 runs a bare directory as one
// failing file). The hooks are this file's neighbours, never ~/.claude's,
// so a copy of it in a checkout of an older commit tests that commit's
// hooks.

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { lines, USER_LOGINS } from "./lib.mjs";
import { CLAUDE_PATHS, repoPolicy } from "./sandbox-repos.mjs";
import { formatSettings } from "./settings-format.mjs";

const HOOKS = dirname(fileURLToPath(import.meta.url));

// git, here and in the hooks, reads none of the machine's config but its
// default excludes file, ~/.config/git/ignore (home.nix's
// `programs.git.ignores`), which GIT_CONFIG_GLOBAL doesn't replace.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
});

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const scratchDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "hooks-"));
  dirs.push(dir);
  return dir;
};

// the hook modules (not their tests) into a folder, for a test that runs a
// hook from a tree of its own: all of them, as each imports others
const copyHooks = (dir) => {
  for (const name of readdirSync(HOOKS)) if (/(?<!\.test)\.mjs$/.test(name)) copyFileSync(join(HOOKS, name), join(dir, name));
};

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

// runs hooks/<name>.mjs as Claude Code does: `input` as JSON on stdin (none
// when undefined), then `args` after the script and any other spawnSync
// `options`
const runHook = (name, input, { args = [], ...options } = {}) =>
  spawnSync(process.execPath, [join(HOOKS, `${name}.mjs`), ...args], {
    input: input === undefined ? undefined : JSON.stringify(input),
    encoding: "utf8",
    ...options,
  });

// a fake `name` (gh, sync), for a folder (`bin`, its own unless given)
// put first on PATH: an sh script that logs each run's arguments, a line
// each, to <name>-args beside it, then runs `body`; that folder and log
const fakeCommand = (name, body, bin = scratchDir()) => {
  mkdirSync(bin, { recursive: true });
  const log = join(bin, `${name}-args`);
  writeFileSync(join(bin, name), `#!/bin/sh\necho "$*" >> "${log}"\n${body}\n`, { mode: 0o755 });
  return { bin, log };
};

// a bare origin for `repo`, on main, reached by a github.com URL (as gh
// and prune-merged see one), with main pushed; its path
const withOrigin = (repo, dir = scratchDir()) => {
  const origin = join(dir, "origin.git");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(repo, "config", `url.${origin}.insteadOf`, "https://github.com/o/r");
  git(repo, "remote", "add", "origin", "https://github.com/o/r");
  git(repo, "push", "-q", "origin", "main");
  return origin;
};

const commit = (repo, file, text) => {
  writeFileSync(join(repo, file), text);
  git(repo, "add", file);
  git(repo, "commit", "-qm", file);
};

// a scratch HOME whose .dotfiles links to a clone of a bare origin (as
// ~/.dotfiles links to the main checkout), never the real one: the live
// clone, its HOME, and `merged(file, text)`, which lands a commit on
// origin's main from a second clone, standing for a PR merged on GitHub;
// with `dotfiles` false, HOME has no .dotfiles
const live = ({ dotfiles = true } = {}) => {
  const dir = scratchDir();
  const origin = join(dir, "origin.git");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  const repo = join(dir, "live");
  git(dir, "clone", "-q", origin, repo);
  commit(repo, "a.txt", "a\n");
  commit(repo, "b.txt", "b\n");
  git(repo, "push", "-q", "origin", "main");
  const other = join(dir, "other");
  git(dir, "clone", "-q", origin, other);
  const home = join(dir, "home");
  mkdirSync(home);
  if (dotfiles) symlinkSync(repo, join(home, ".dotfiles"));
  const merged = (file, text) => {
    if (text === null) git(other, "rm", "-q", file);
    else writeFileSync(join(other, file), text);
    git(other, "add", "-A");
    git(other, "commit", "-qm", file);
    git(other, "push", "-q", "origin", "main");
    return git(other, "rev-parse", "HEAD");
  };
  return { dir, origin, repo, home, merged };
};

// prune-merged.mjs, run by hand and as the SessionStart hook, on a scratch
// repo whose origin stands for GitHub (a bare repo, reached from a
// github.com URL by insteadOf) and a fake `gh` first on PATH, answering
// with the scratch repo's PRs
describe("prune-merged", () => {
  const sleepers = [];
  after(() => sleepers.forEach((sleeper) => sleeper.kill()));

  // a fake gh's folder: it answers with the repo and its PRs, signed in as
  // `viewer`, or, `down`, the error gh gives offline
  const prsGh = (prs, down = false, viewer = "me") => {
    const bin = scratchDir();
    writeFileSync(join(bin, "prs.json"), JSON.stringify(prs));
    const repo = JSON.stringify({ data: { viewer: { login: viewer }, repository: { defaultBranchRef: { name: "main" } } } });
    return fakeCommand(
      "gh",
      down ? `echo "error connecting to api.github.com" >&2; exit 1` : `if [ "$1" = api ]; then echo '${repo}'; else cat "${join(bin, "prs.json")}"; fi`,
      bin,
    ).bin;
  };

  // a main checkout and its origin, with a branch for each way a worktree
  // or branch goes or stays; `only` builds just the branches it names, gh
  // is signed in as `viewer`, and `authors` gives a branch's PR another
  // author
  const scratch = (only, viewer = "me", authors = {}) => {
    const dir = scratchDir();
    const main = join(dir, "main");
    git(dir, "init", "-q", "-b", "main", main);
    commit(main, "a.txt", "a\n");
    withOrigin(main, dir);
    const prs = [];
    // a branch off main with a commit of its own, in a worktree at
    // ../<name> (removed again unless `worktree`), pushed unless `local`,
    // with a PR in `state` by `author` unless null
    const branch = (name, state, { worktree = true, local = false, author = "me" } = {}) => {
      if (only && !only.includes(name)) return;
      const path = join(dir, name);
      git(main, "worktree", "add", "-q", "-b", name, path, "main");
      commit(path, `${name}.txt`, `${name}\n`);
      if (!local) git(path, "push", "-q", "origin", name);
      const headRefOid = git(path, "rev-parse", "HEAD");
      if (state)
        prs.push({ number: prs.length + 1, state, headRefName: name, headRefOid, isCrossRepository: false, author: { login: authors[name] ?? author } });
      if (!worktree) git(main, "worktree", "remove", path);
      return path;
    };
    branch("done", "MERGED");
    branch("live", "OPEN");
    const dirty = branch("dirty", "MERGED");
    if (dirty) writeFileSync(join(dirty, "notes.txt"), "not yet\n");
    const busy = branch("busy", "MERGED");
    if (busy) sleepers.push(spawn("sleep", ["60"], { cwd: busy, stdio: "ignore" }));
    // merged, then a commit more, never pushed
    if (branch("later", "MERGED", { worktree: true })) {
      commit(join(dir, "later"), "more.txt", "more\n");
      git(main, "worktree", "remove", join(dir, "later"));
    }
    branch("closed", "CLOSED", { worktree: false });
    branch("theirs", "MERGED", { worktree: false, author: "them" });
    const proto = branch("proto", null, { worktree: false });
    // a fork's merged PR from a branch of the same name counts for nothing
    if (proto !== undefined)
      prs.push({ number: 99, state: "MERGED", headRefName: "proto", headRefOid: git(main, "rev-parse", "proto"), isCrossRepository: true });
    branch("mine", null, { worktree: false, local: true });
    if (!only || only.includes("in-main")) git(main, "worktree", "add", "-q", "--detach", join(dir, "in-main"), "main");
    if (!only || only.includes("off-main")) {
      git(main, "worktree", "add", "-q", "--detach", join(dir, "off-main"), "main");
      commit(join(dir, "off-main"), "off.txt", "off\n");
    }
    age(main);
    branch("fresh", "MERGED");
    return { dir, main, bin: prsGh(prs, false, viewer) };
  };

  // every worktree there is last used 7 hours ago
  const age = (main) => {
    const then = new Date(Date.now() - 7 * 60 * 60 * 1000);
    for (const line of lines(git(main, "worktree", "list", "--porcelain"))) {
      const path = line.slice("worktree ".length);
      if (!line.startsWith("worktree ") || !existsSync(path)) continue;
      const gitDir = git(path, "rev-parse", "--absolute-git-dir");
      for (const file of ["HEAD", "logs/HEAD"]) utimesSync(join(gitDir, file), then, then);
    }
  };

  // HOME is a folder beside the checkout
  const prune = (bin, cwd, ...args) =>
    runHook("prune-merged", args.includes("--hook") ? { hook_event_name: "SessionStart", cwd, session_id: "s" } : undefined, {
      args,
      cwd,
      env: { ...process.env, HOME: join(cwd, "../home"), PATH: `${bin}:${process.env.PATH}` },
    });
  const worktreeNames = (main) =>
    lines(git(main, "worktree", "list", "--porcelain"))
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.split("/").at(-1));
  const branches = (main, prefix) => lines(git(main, "for-each-ref", "--format=%(refname:lstrip=2)", prefix)).sort();
  const remote = (main) => lines(git(main, "ls-remote", "--heads", "origin")).map((line) => line.split("refs/heads/")[1]).sort();

  test("by hand: removes merged work, and lists what it keeps and why", () => {
    const { main, bin } = scratch();
    const ran = prune(bin, main);
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /^Removed 2 worktrees:\n {2}\.\.\/done \(done, PR #1 merged\)\n {2}\.\.\/in-main \(detached, in origin\/main\)$/m);
    assert.match(ran.stdout, /^ {2}\.\.\/live \(live\): open PR #2$/m);
    assert.match(ran.stdout, /^ {2}\.\.\/dirty \(dirty\): uncommitted or untracked changes$/m);
    assert.match(ran.stdout, /^ {2}\.\.\/busy \(busy\): a process works in it \(pid \d+\)$/m);
    assert.match(ran.stdout, /^ {2}\.\.\/off-main \(detached\): detached, at a commit not in origin\/main$/m);
    assert.match(ran.stdout, /^ {2}\.\.\/fresh \(fresh\): used 0 min ago$/m);
    assert.match(ran.stdout, /^ {2}merged, not your PR \(on origin\) \(1\): theirs$/m);
    assert.match(ran.stdout, /^ {2}commits its merged PR doesn't have \(1\): later$/m);
    assert.match(ran.stdout, /^ {2}its PR closed unmerged \(1\): closed$/m);
    assert.match(ran.stdout, /^ {2}no PR \(2\): (?=.*\bproto\b)(?=.*\bmine \(local only\))/m);
    assert.deepEqual(worktreeNames(main).sort(), ["busy", "dirty", "fresh", "live", "main", "off-main"]);
    // later: its local copy has a commit more and stays; origin's is its PR's
    // head. theirs: its local copy goes; origin's is another author's
    assert.deepEqual(branches(main, "refs/heads/"), ["busy", "closed", "dirty", "fresh", "later", "live", "main", "mine", "proto"]);
    assert.deepEqual(remote(main), ["busy", "closed", "dirty", "fresh", "live", "main", "proto", "theirs"]);
    assert.ok(!existsSync(join(main, ".git/claude/pruned")) || !readdirSync(join(main, ".git/claude/pruned")).length);
  });

  // the user's own login and his agent's are one person (sdlc#65): either
  // one's merged PR goes from origin, whichever gh is signed in as
  test("signed in as the user or his agent: a merged PR by either is his on origin, another's isn't", () => {
    for (const [viewer, other] of [
      ["cristiancrane-agent", "CristianCrane"],
      ["CristianCrane", "Cristiancrane-Agent"],
    ]) {
      const { main, bin } = scratch(["done", "theirs"], viewer, { done: other });
      const ran = prune(bin, main);
      assert.equal(ran.status, 0, ran.stderr);
      assert.match(ran.stdout, /^ {2}merged, not your PR \(on origin\) \(1\): theirs$/m);
      assert.deepEqual(remote(main), ["main", "theirs"], viewer);
    }
  });

  test("--dry-run: says what would go, and removes nothing", () => {
    const { main, bin } = scratch();
    const before = [worktreeNames(main), branches(main, "refs/heads/"), remote(main)];
    const ran = prune(bin, main, "--dry-run");
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /^Would remove 2 worktrees:/m);
    assert.match(ran.stdout, /^Would delete 2 local branches: done, theirs$/m);
    assert.deepEqual([worktreeNames(main), branches(main, "refs/heads/"), remote(main)], before);
  });

  // a mistyped flag once ran a real prune: it was ignored, not refused
  test("a flag it doesn't know: says how it runs, and removes nothing", () => {
    const { main, bin } = scratch();
    const before = [worktreeNames(main), branches(main, "refs/heads/"), remote(main)];
    const ran = prune(bin, main, "--dryrun");
    assert.equal(ran.status, 1);
    assert.match(ran.stderr, /^prune-merged: .*'--dryrun'.*\nUsage: node ~\/\.claude\/hooks\/prune-merged\.mjs \[--dry-run\]$/m);
    assert.deepEqual([worktreeNames(main), branches(main, "refs/heads/"), remote(main)], before);
  });

  // by hand, a repo whose origin is off GitHub: it names the origin it read
  test("by hand, an origin off GitHub: says so, naming it, and removes nothing", () => {
    const repo = scratchDir();
    git(repo, "init", "-q", "-b", "feature");
    commit(repo, "a.txt", "a\n");
    const elsewhere = join(scratchDir(), "elsewhere.git");
    git(repo, "remote", "add", "origin", elsewhere);
    const ran = runHook("prune-merged", undefined, { cwd: repo });
    assert.equal(ran.status, 1);
    assert.equal(ran.stderr, `prune-merged: origin isn't on GitHub (${elsewhere})\n`);
    assert.equal(git(repo, "branch", "--show-current"), "feature");
  });

  test("--hook in the main checkout: one line on what went and what merged stayed", () => {
    const { dir, main, bin } = scratch();
    // a process in a worktree used just now: an agent at work
    sleepers.push(spawn("sleep", ["60"], { cwd: join(dir, "fresh"), stdio: "ignore" }));
    const ran = prune(bin, main, "--hook");
    assert.equal(ran.status, 0, ran.stderr);
    const { systemMessage } = JSON.parse(ran.stdout);
    assert.match(systemMessage, /^Pruned merged work: 2 worktrees, 2 local branches, 2 branches on origin\./);
    assert.match(systemMessage, /Kept \.\.\/dirty, merged but: uncommitted or untracked changes\./);
    // a process in a worktree unused for hours may never end, so it's said;
    // in one used just now it's an agent at work, unsaid
    assert.match(systemMessage, /Kept \.\.\/busy, merged but: a process works in it/);
    assert.doesNotMatch(systemMessage, /live|proto|fresh|theirs/);
    // how to keep one, said where it acts, not in every session's CLAUDE.md
    assert.match(systemMessage, /`git worktree lock <path>` keeps a worktree; `node ~\/\.claude\/hooks\/prune-merged\.mjs --dry-run` lists what it keeps and why\.$/);
  });

  test("--hook: silent with nothing to do, outside the main checkout, and offline", () => {
    const quiet = scratch(["live", "proto"]);
    assert.equal(prune(quiet.bin, quiet.main, "--hook").stdout, "");
    const { dir, main, bin } = scratch(["done", "live"]);
    const fromWorktree = prune(bin, join(dir, "live"), "--hook");
    assert.equal(fromWorktree.status, 0);
    assert.equal(fromWorktree.stdout, "");
    const offline = prsGh([], true);
    const hooked = prune(offline, main, "--hook");
    assert.equal(hooked.status, 0);
    assert.equal(hooked.stdout, "");
    assert.deepEqual(worktreeNames(main).sort(), ["done", "live", "main"]);
    // by hand, it says why it couldn't run
    const byHand = prune(offline, main);
    assert.equal(byHand.status, 1);
    assert.match(byHand.stderr, /^prune-merged: error connecting to api\.github\.com$/m);
  });
  // a branch brought into main with no PR (a repo whose changes land on
  // main, round 1 F8) goes like a merged one; an unmerged worktree moved by `mv` keeps
  // its entry, so `git worktree repair` can still find it (round 1 F7)
  test("a branch in main with no PR goes; another worktree's entry stays", () => {
    const { dir, main, bin } = scratch(["live"]);
    const ff = join(dir, "ff");
    git(main, "worktree", "add", "-q", "-b", "ff", ff, "main");
    commit(ff, "ff.txt", "ff\n");
    git(main, "merge", "-q", "--ff-only", "ff");
    git(main, "push", "-q", "origin", "main");
    const wip = join(dir, "wip");
    git(main, "worktree", "add", "-q", "-b", "wip", wip, "main");
    commit(wip, "wip.txt", "wip\n");
    renameSync(wip, join(dir, "wip-moved"));
    age(main);
    const ran = prune(bin, main);
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /^Removed 1 worktree:\n {2}\.\.\/ff \(ff, in origin\/main\)$/m);
    assert.match(ran.stdout, /^Deleted 1 local branch: ff$/m);
    assert.ok(existsSync(join(main, ".git/worktrees/wip")));
    git(main, "worktree", "repair", join(dir, "wip-moved"));
    assert.equal(git(join(dir, "wip-moved"), "branch", "--show-current"), "wip");
  });

  // a branch made and not yet committed to sits at main, like merged work,
  // but is work not begun: an agent's fresh worktree went (2026-11-24, 25)
  const unstartedTree = (dirty) => {
    const { dir, main, bin } = scratch(["live"]);
    const fresh = join(dir, "new-work");
    git(main, "worktree", "add", "-q", "-b", "new-work", fresh, "main");
    if (dirty) writeFileSync(join(fresh, "draft.txt"), "draft\n");
    age(main);
    return { main, bin };
  };

  test("a worktree on a branch with no commit of its own: kept as unstarted", () => {
    const { main, bin } = unstartedTree(false);
    const ran = prune(bin, main);
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /^ {2}\.\.\/new-work \(new-work\): no commits of its own yet \(unstarted\)$/m);
    assert.deepEqual(worktreeNames(main).sort(), ["live", "main", "new-work"]);
    assert.deepEqual(branches(main, "refs/heads/"), ["live", "main", "new-work"]);
  });

  test("--hook: an unstarted worktree with changes isn't called merged", () => {
    const { main, bin } = unstartedTree(true);
    const ran = prune(bin, main, "--hook");
    assert.equal(ran.status, 0, ran.stderr);
    assert.doesNotMatch(ran.stdout, /merged but/);
    assert.deepEqual(worktreeNames(main).sort(), ["live", "main", "new-work"]);
  });

  // round 1 F6: a run never sweeps a tree another live run moved aside
  test("one run at a time: a live run's lock holds, a dead run's is taken over", () => {
    const { dir, main, bin } = scratch(["done"]);
    age(main);
    const held = join(main, ".git/claude/prune-merged.lock");
    mkdirSync(held, { recursive: true });
    writeFileSync(join(held, "pid"), String(process.pid));
    assert.match(prune(bin, main).stdout, /^Another prune-merged run has this repo/);
    assert.equal(prune(bin, main, "--hook").stdout, "");
    assert.ok(existsSync(join(dir, "done")));
    writeFileSync(join(held, "pid"), String(spawnSync("true").pid));
    assert.match(prune(bin, main).stdout, /^Removed 1 worktree:/);
    assert.ok(!existsSync(held));
  });

  // what a killed run left: a folder whose entry went was checked, and is
  // deleted; one whose entry stands is checked now, and with changes kept
  test("a killed run's leftovers: a checked one goes, one with changes is kept", () => {
    const { dir, main, bin } = scratch(["done"]);
    age(main);
    const trash = join(main, ".git/claude/pruned");
    mkdirSync(join(trash, "old-1"), { recursive: true });
    writeFileSync(join(trash, "old-1/x.txt"), "x\n");
    renameSync(join(dir, "done"), join(trash, "done-2"));
    writeFileSync(join(trash, "done-2/notes.txt"), "not yet\n");
    const ran = prune(bin, main);
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /^ {2}\.git\/claude\/pruned-kept\/done-2: changes turned up as it was removed$/m);
    assert.deepEqual(readdirSync(trash), []);
    assert.ok(existsSync(join(main, ".git/claude/pruned-kept/done-2/notes.txt")));
    assert.ok(existsSync(join(main, ".git/worktrees/done")));
  });

  // a killed run's leftover whose entry stands, with no changes: it goes,
  // and its entry with it
  test("a killed run's leftover, checked now: it goes with its entry", () => {
    const { dir, main, bin } = scratch(["done"]);
    age(main);
    const trash = join(main, ".git/claude/pruned");
    mkdirSync(trash, { recursive: true });
    renameSync(join(dir, "done"), join(trash, "done-2"));
    const ran = prune(bin, main);
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(readdirSync(trash), []);
    assert.ok(!existsSync(join(main, ".git/worktrees/done")));
  });

  // round 2 F10: a leftover whose entry went, its name since given to a new
  // worktree, is deleted, and the new worktree's entry stays
  test("a killed run's leftover never takes a new worktree's entry of the same name", () => {
    const { dir, main, bin } = scratch(["live"]);
    const base = join(dir, "base");
    const trash = join(main, ".git/claude/pruned");
    git(main, "worktree", "add", "-q", "--detach", base, "main");
    mkdirSync(trash, { recursive: true });
    renameSync(base, join(trash, "base-1"));
    rmSync(join(main, ".git/worktrees/base"), { recursive: true });
    git(main, "worktree", "add", "-q", "--detach", base, "main");
    git(main, "worktree", "lock", base);
    const ran = prune(bin, main);
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(readdirSync(trash), []);
    assert.match(ran.stdout, /^ {2}\.\.\/base \(detached\): locked$/m);
    assert.equal(git(base, "status", "--porcelain"), "");
  });
});

// claude-as-agent.sh, in a scratch HOME, with a PATH of its own: a fake
// `claude` that prints what it was given, fake bwrap and socat and the real
// jq (each left out on request), and the real git and the few tools it runs
describe("claude-as-agent", () => {
  const AGENT = "cristiancrane-agent";
  const which = (name) => execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
  const bash = which("bash");
  const tools = ["git", "stat", "base64", "sed", "mkdir", "jq", "node"].map((name) => [name, which(name)]);
  const settingsFile = join(HOOKS, "../settings.json");
  // what the launcher must hand claude as --settings: settings.json's sandbox
  // and deny list
  const policyOf = (settings) => ({ sandbox: settings.sandbox, permissions: { deny: settings.permissions.deny } });

  // claude-as-agent.sh's run in a HOME whose env file holds `text` (none
  // when null), in `mode`, with `gitconfig` as its git config, `missing`
  // tools left off PATH, and (when given) a copy of the script beside a
  // settings.json of `settings`, with `repos(home)` run first to make
  // ~/github/CristianCrane; what the fake claude printed, and its
  // arguments (false when it didn't run)
  const start = (text, { mode = 0o600, missing = [], gitconfig = "", args = [], settings, repos } = {}) => {
    const home = scratchDir();
    repos?.(home);
    let script = join(HOOKS, "claude-as-agent.sh");
    if (settings) {
      const copy = scratchDir();
      mkdirSync(join(copy, "hooks"));
      copyHooks(join(copy, "hooks"));
      copyFileSync(script, (script = join(copy, "hooks/claude-as-agent.sh")));
      writeFileSync(join(copy, "settings.json"), JSON.stringify(settings));
    }
    if (text !== null) {
      mkdirSync(join(home, ".config/claude-github"), { recursive: true });
      writeFileSync(join(home, ".config/claude-github/env"), text, { mode });
    }
    writeFileSync(join(home, ".gitconfig"), gitconfig);
    const { bin, log } = fakeCommand(
      "claude",
      [
        // its arguments one by one, as JSON can hold spaces
        'printf "%s\\0" "$@" > "$0-argv"',
        'printf "GH_TOKEN=%s\\n" "$GH_TOKEN"',
        'printf "GIT_HTTP_BASIC=%s\\n" "$GIT_HTTP_BASIC"',
        'printf "CLAUDE_GITHUB_TOKEN=%s\\n" "${CLAUDE_GITHUB_TOKEN-unset}"',
        'printf "author=%s <%s>\\n" "$GIT_AUTHOR_NAME" "$GIT_AUTHOR_EMAIL"',
        'printf "committer=%s <%s>\\n" "$GIT_COMMITTER_NAME" "$GIT_COMMITTER_EMAIL"',
        'printf "url=%s %s\\n" "$(git ls-remote --get-url git@github.com:o/r.git)" "$(git ls-remote --get-url ssh://git@github.com/o/r.git)"',
        'printf "fetch.recurseSubmodules=%s\\n" "$(git config fetch.recurseSubmodules)"',
        'printf "pnpm=%s %s\\n" "$pnpm_config_store_dir" "$pnpm_config_cache_dir"',
        // as git asks over HTTPS (2.46+), taking a ready header
        'printf "capability[]=authtype\\nprotocol=https\\nhost=github.com\\n\\n" | git credential fill | sed "s/^/fill: /"',
      ].join("\n"),
    );
    for (const tool of ["bwrap", "socat"]) if (!missing.includes(tool)) fakeCommand(tool, "", bin);
    for (const [name, path] of tools) if (!missing.includes(name)) symlinkSync(path, join(bin, name));
    const ran = spawnSync(bash, [script, ...args], {
      encoding: "utf8",
      env: { HOME: home, PATH: bin, GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1" },
    });
    const argv = join(bin, "claude-argv");
    return { ...ran, home, claudeRan: existsSync(log) && readFileSync(argv, "utf8").split("\0").slice(0, -1) };
  };
  const basic = (token) => Buffer.from(`x-access-token:${token}`).toString("base64");

  test("starts claude with the agent's token for gh and git, the agent as author, and its arguments", () => {
    const ran = start(`CLAUDE_GITHUB_LOGIN='${AGENT}'\nCLAUDE_GITHUB_TOKEN='fake-token-1'\n`, { args: ["--resume", "a b"] });
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(ran.claudeRan.slice(2), ["--resume", "a b"]);
    assert.equal(ran.claudeRan[0], "--settings");
    const email = `367964951+${AGENT}@users.noreply.github.com`;
    assert.deepEqual(lines(ran.stdout), [
      "GH_TOKEN=fake-token-1",
      `GIT_HTTP_BASIC=${basic("fake-token-1")}`,
      // read, never exported
      "CLAUDE_GITHUB_TOKEN=unset",
      `author=${AGENT} <${email}>`,
      `committer=${AGENT} <${email}>`,
      // SSH remotes go over HTTPS, as ~/.ssh is the asker's
      "url=https://github.com/o/r.git https://github.com/o/r.git",
      // the sandbox's unreadable .gitmodules stops warning on fetch
      "fetch.recurseSubmodules=false",
      // pnpm's store and cache for sessions, made ready, as the sandbox
      // writes nowhere else in home
      `pnpm=${ran.home}/.cache/claude-sandbox/pnpm-store ${ran.home}/.cache/claude-sandbox/pnpm-cache`,
      "fill: capability[]=authtype",
      "fill: authtype=Basic",
      `fill: credential=${basic("fake-token-1")}`,
      "fill: protocol=https",
      "fill: host=github.com",
    ]);
    for (const dir of ["pnpm-store", "pnpm-cache"]) assert.ok(existsSync(join(ran.home, ".cache/claude-sandbox", dir)), dir);
  });

  test("another credential helper (the asker's gh, a store) is never asked", () => {
    const asker = "!f() { echo username=asker; echo password=asker-secret; }; f";
    const gitconfig = `[credential]\n\thelper = "${asker}"\n[credential "https://github.com"]\n\thelper = "${asker}"\n`;
    const ran = start("export CLAUDE_GITHUB_TOKEN=fake-token-2  \n", { gitconfig });
    assert.equal(ran.status, 0, ran.stderr);
    assert.ok(lines(ran.stdout).includes(`fill: credential=${basic("fake-token-2")}`), ran.stdout);
    assert.doesNotMatch(ran.stdout, /asker/);
  });

  // never the asker's login: a fault stops it, saying what to do
  test("no env file, one others can read, no token, another login, no bubblewrap, socat or jq, no sandbox: stops, saying what to do", () => {
    const cases = [
      [null, {}, /its token file, ~\/\.config\/claude-github\/env, is missing\.\n.*\n {2}mkdir -p ~\/\.config\/claude-github && install -m 600 \/dev\/null/],
      ["CLAUDE_GITHUB_TOKEN=x\n", { mode: 0o640 }, /is mode 640, so others can read it\.\n {2}chmod 600 ~\/\.config\/claude-github\/env/],
      [`CLAUDE_GITHUB_LOGIN=${AGENT}\nCLAUDE_GITHUB_TOKEN=''\n`, {}, /holds no CLAUDE_GITHUB_TOKEN\./],
      ["CLAUDE_GITHUB_LOGIN=CristianCrane\nCLAUDE_GITHUB_TOKEN=x\n", {}, /is for CristianCrane, and Claude Code runs as cristiancrane-agent\./],
      ["CLAUDE_GITHUB_TOKEN=x\n", { missing: ["bwrap"] }, /bwrap isn't installed, and Claude Code's sandbox needs it\.\nRun rebuild/],
      ["CLAUDE_GITHUB_TOKEN=x\n", { missing: ["socat"] }, /socat isn't installed, and Claude Code's sandbox needs it\.\nRun rebuild/],
      ["CLAUDE_GITHUB_TOKEN=x\n", { missing: ["jq"] }, /jq isn't installed/],
      // a settings.json with no sandbox, or one turned off, or no deny list
      ["CLAUDE_GITHUB_TOKEN=x\n", { settings: { permissions: { deny: ["Read(~/.ssh/**)"] } } }, /settings\.json has no sandbox or deny list for it to hold\./],
      ["CLAUDE_GITHUB_TOKEN=x\n", { settings: { sandbox: { enabled: false }, permissions: { deny: ["Read(~/.ssh/**)"] } } }, /has no sandbox or deny list/],
      ["CLAUDE_GITHUB_TOKEN=x\n", { settings: { sandbox: { enabled: true } } }, /has no sandbox or deny list/],
    ];
    for (const [text, options, said] of cases) {
      const ran = start(text, options);
      assert.equal(ran.status, 1, ran.stderr);
      assert.match(ran.stderr, /^Claude Code didn't start: /);
      assert.match(ran.stderr, said);
      assert.equal(ran.claudeRan, false);
    }
  });

  // a project's .claude/settings.json can't loosen the sandbox: given with
  // --settings, with allowUnsandboxedCommands false, Claude Code ignores a
  // project's excludedCommands, domains, sockets, write paths and weaker
  // flags (sandbox-admin-config, "Limit how a repository can loosen Bash
  // sandboxing"), and strictAllowlist keeps auto mode from adding hosts
  test("hands claude settings.json's sandbox and deny list as --settings, which hold against a project", () => {
    const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
    const ran = start("CLAUDE_GITHUB_TOKEN=x\n");
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.claudeRan[0], "--settings");
    assert.deepEqual(JSON.parse(ran.claudeRan[1]), policyOf(settings));
    assert.equal(settings.sandbox.enabled, true);
    assert.equal(settings.sandbox.failIfUnavailable, true);
    assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
    assert.equal(settings.sandbox.network.strictAllowlist, true);
    // and from whichever settings.json sits beside it
    const other = { sandbox: { enabled: true, network: { allowedDomains: ["example.com"] } }, permissions: { deny: ["Read(x)"], allow: ["Bash(*)"] } };
    assert.deepEqual(JSON.parse(start("CLAUDE_GITHUB_TOKEN=x\n", { settings: other }).claudeRan[1]), policyOf(other));
  });

  // .dotfiles#101: Bash writes in the repos, with what later runs outside
  // the sandbox denied, and never the grant without its denials
  test("adds sandbox-repos.mjs's grant for ~/github/CristianCrane, with its denials; without them, no grant", () => {
    const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
    const repos = (home) => {
      const root = join(home, "github/CristianCrane");
      mkdirSync(root, { recursive: true });
      git(root, "init", "-q", "app");
      git(root, "init", "-q", "dotfiles");
      writeFileSync(join(root, "dotfiles/flake.nix"), "{}\n");
      symlinkSync(join(root, "dotfiles"), join(home, ".dotfiles"));
    };
    const ran = start("CLAUDE_GITHUB_TOKEN=x\n", { repos });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stderr, "");
    const grant = repoPolicy(join(ran.home, "github/CristianCrane"), { live: join(ran.home, ".dotfiles") });
    const root = realpathSync(join(ran.home, "github/CristianCrane"));
    assert.ok(grant.allowWrite.includes(`${root}/app`) && grant.denyWrite.includes(`${root}/app/.git/hooks`));
    assert.ok(grant.denyWrite.includes(`${root}/dotfiles/flake.nix`));
    const { sandbox } = JSON.parse(ran.claudeRan[1]);
    assert.deepEqual(sandbox, {
      ...settings.sandbox,
      filesystem: {
        ...settings.sandbox.filesystem,
        allowWrite: [...settings.sandbox.filesystem.allowWrite, ...grant.allowWrite],
        denyWrite: [...(settings.sandbox.filesystem.denyWrite ?? []), ...grant.denyWrite],
      },
    });

    // node missing (or the module failing): the session's own folders only
    const without = start("CLAUDE_GITHUB_TOKEN=x\n", { repos, missing: ["node"] });
    assert.equal(without.status, 0, without.stderr);
    assert.match(without.stderr, /claude-as-agent: Bash can't write in .*\/github\/CristianCrane this time, only in the session's own folders/);
    assert.deepEqual(JSON.parse(without.claudeRan[1]), policyOf(settings));
  });

  // Claude Code keeps only the last --settings (each one replaces the one
  // before, shown on .dotfiles#101), so a user's own would drop the policy
  test("merges a --settings of yours into the policy: settings.json's sandbox holds, its deny list stays with yours added", () => {
    const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
    const policy = policyOf(settings);
    const kept = policy.permissions.deny[0];
    const file = join(scratchDir(), "mine.json");
    writeFileSync(file, JSON.stringify({ model: "sonnet", env: { A: "1" } }));
    const first = { model: "haiku", sandbox: { enabled: false }, permissions: { deny: [kept, "Read(~/x)"], allow: ["Bash(ls)"] } };
    const ran = start("CLAUDE_GITHUB_TOKEN=x\n", {
      args: ["-p", "hi", "--settings", JSON.stringify(first), `--settings=${file}`, "--resume", "a b", "--", "--settings", "{}"],
    });
    assert.equal(ran.status, 0, ran.stderr);
    // one --settings, the others in order, and anything after -- untouched
    assert.deepEqual(ran.claudeRan.slice(2), ["-p", "hi", "--resume", "a b", "--", "--settings", "{}"]);
    assert.equal(ran.claudeRan[0], "--settings");
    assert.deepEqual(JSON.parse(ran.claudeRan[1]), {
      model: "sonnet",
      env: { A: "1" },
      sandbox: policy.sandbox,
      permissions: { deny: [...policy.permissions.deny, "Read(~/x)"], allow: ["Bash(ls)"] },
    });
    assert.match(ran.stderr, /your --settings' sandbox is set aside, and settings\.json's holds; change it there\./);

    // no sandbox of yours: nothing to say
    const quiet = start("CLAUDE_GITHUB_TOKEN=x\n", { args: ["--settings", '{"model":"haiku"}'] });
    assert.equal(quiet.stderr, "");
    assert.deepEqual(JSON.parse(quiet.claudeRan[1]), { model: "haiku", ...policy });
  });

  test("a --settings of yours that isn't JSON or a readable file: stops, saying so", () => {
    const array = join(scratchDir(), "array.json");
    writeFileSync(array, "[]");
    const cases = [
      [["--settings"], /--settings has no value after it\./],
      [["--settings", "/no/such/file.json"], /--settings \/no\/such\/file\.json isn't JSON, or a file it can read\./],
      [["--settings", "{nope"], /--settings \{nope isn't a JSON object of settings\./],
      [[`--settings=${array}`], /isn't a JSON object of settings\./],
    ];
    for (const [args, said] of cases) {
      const ran = start("CLAUDE_GITHUB_TOKEN=x\n", { args });
      assert.equal(ran.status, 1, ran.stderr);
      assert.match(ran.stderr, /^Claude Code didn't start: /);
      assert.match(ran.stderr, said);
      assert.equal(ran.claudeRan, false);
    }
  });

  // each Read rule in permissions.deny is a read denial in the sandbox too
  // (sandboxing: "Permission rules that change sandbox access"), so this
  // one list keeps them from the Read tool and from Bash both
  test("settings.json's deny list holds the asker's logins and the secrets found on this machine (.dotfiles#101)", () => {
    const { permissions } = JSON.parse(readFileSync(settingsFile, "utf8"));
    for (const rule of [
      "Read(~/.config/gh/**)",
      "Read(~/.ssh/**)",
      "Read(~/.config/sdlc/**)",
      "Read(~/.config/claude-github/**)",
      "Read(~/.claude/.credentials.json)",
      "Read(~/.config/anthropic/**)",
      "Read(~/.config/stripe/**)",
      "Read(~/.config/sentry/**)",
      "Read(~/.config/.wrangler/**)",
      "Read(~/.wrangler/**)",
      "Read(~/.config/empire-cleaning/**)",
      "Read(~/.local/share/empire-cleaning/**)",
    ])
      assert.ok(permissions.deny.includes(rule), rule);
  });

  // settings.json's only write in home is the store the launcher hands pnpm
  // (the launcher adds the repos, with their denials), and it masks the two
  // variables the launcher sets
  test("settings.json's sandbox writes the launcher's pnpm folder and masks its GH_TOKEN and GIT_HTTP_BASIC", () => {
    const script = readFileSync(join(HOOKS, "claude-as-agent.sh"), "utf8");
    const { sandbox } = JSON.parse(readFileSync(join(HOOKS, "../settings.json"), "utf8"));
    assert.deepEqual(sandbox.filesystem.allowWrite, ["~/.cache/claude-sandbox"]);
    assert.match(script, /^export pnpm_config_store_dir=~\/\.cache\/claude-sandbox\//m);
    assert.deepEqual(sandbox.credentials.envVars.map((v) => [v.name, v.mode]).sort(), [["GH_TOKEN", "mask"], ["GIT_HTTP_BASIC", "mask"]]);
    assert.equal(sandbox.allowUnsandboxedCommands, false);
  });

  // prune-merged counts the agent's PRs as the user's by USER_LOGINS
  test("its agent is one of lib.mjs's USER_LOGINS, with that account's noreply email", () => {
    const script = readFileSync(join(HOOKS, "claude-as-agent.sh"), "utf8");
    const agent = script.match(/^agent=(.+)$/m)[1];
    assert.ok(USER_LOGINS.includes(agent), agent);
    assert.match(script, new RegExp(`^email=\\d+\\+${agent}@users\\.noreply\\.github\\.com$`, "m"));
  });
});

// sandbox-repos.mjs: the write grant for the repos, and the paths in them
// it keeps read-only, on a scratch root of repos
describe("sandbox-repos", () => {
  // a root holding: app, with .claude (and .claude/worktrees), a hooksPath
  // of .githooks, worktreeConfig on and a linked worktree in
  // .claude/worktrees; plain, with no .claude and its hooks in shared/
  // (elsewhere under the root); dotfiles, the live checkout; notes, no
  // repo; and a worktree of app outside the root
  const make = () => {
    const root = realpathSync(scratchDir());
    git(root, "init", "-q", "-b", "main", "app");
    const app = join(root, "app");
    mkdirSync(join(app, ".claude/worktrees"), { recursive: true });
    mkdirSync(join(app, ".githooks"));
    git(app, "config", "core.hooksPath", ".githooks");
    git(app, "config", "extensions.worktreeConfig", "true");
    commit(app, "a.txt", "a\n");
    git(app, "worktree", "add", "-q", "-b", "wt", join(app, ".claude/worktrees/wt"));
    const outside = join(realpathSync(scratchDir()), "away");
    git(app, "worktree", "add", "-q", "-b", "away", outside);
    git(root, "init", "-q", "plain");
    git(join(root, "plain"), "config", "core.hooksPath", join(root, "shared/hooks"));
    git(root, "init", "-q", "dotfiles");
    mkdirSync(join(root, "dotfiles/home"));
    writeFileSync(join(root, "dotfiles/flake.nix"), "{}\n");
    mkdirSync(join(root, "notes"));
    return { root, app, wt: join(app, ".claude/worktrees/wt"), outside };
  };

  test("grants the root and each working tree, keeping read-only what later runs outside the sandbox", () => {
    const { root, app, wt, outside } = make();
    const { allowWrite, denyWrite } = repoPolicy(root, { live: join(root, "dotfiles") });
    const entries = join(app, ".git/worktrees");
    // each folder on the way to a denial is its own mount, so it can't be
    // renamed away with the read-only paths inside it
    assert.deepEqual(allowWrite, [
      root,
      app,
      join(app, ".claude"),
      join(app, ".claude/worktrees"),
      wt,
      join(app, ".git"),
      entries,
      join(entries, "away"),
      join(entries, "wt"),
      join(root, "dotfiles"),
      join(root, "dotfiles/.git"),
      join(root, "plain"),
      join(root, "plain/.git"),
    ].sort());
    for (const path of [
      // git's hooks and config, a worktree's pointers, and config.worktree
      // as worktreeConfig is on
      join(app, ".git/hooks"),
      join(app, ".git/config"),
      join(app, ".git/config.worktree"),
      join(entries, "wt/commondir"),
      join(entries, "wt/gitdir"),
      join(entries, "wt/config.worktree"),
      join(entries, "away/gitdir"),
      join(wt, ".git"),
      // core.hooksPath, in the tree and elsewhere under the root
      join(app, ".githooks"),
      join(root, "shared/hooks"),
      // what Claude Code loads, and the editors' tasks
      ...CLAUDE_PATHS.map((name) => join(app, ".claude", name)),
      join(app, ".mcp.json"),
      join(app, ".vscode"),
      join(app, ".idea"),
      join(root, ".mcp.json"),
      // with no .claude, one path in it, so it can't be made
      join(root, ".claude/settings.json"),
      join(root, "plain/.claude/settings.json"),
      join(wt, ".claude/settings.json"),
      join(root, "plain/.mcp.json"),
      join(wt, ".mcp.json"),
      // the live checkout, all but its .git and .claude
      join(root, "dotfiles/home"),
      join(root, "dotfiles/flake.nix"),
    ])
      assert.ok(denyWrite.includes(path), path);
    assert.ok(!denyWrite.includes(join(root, "plain/.git/config.worktree")), "config.worktree only with worktreeConfig");
    assert.ok(!denyWrite.includes(join(root, "dotfiles/.git")));
    // never outside the root, and notes is only the root's
    for (const path of [...allowWrite, ...denyWrite]) assert.ok(path === root || path.startsWith(`${root}/`), path);
    assert.ok(!allowWrite.some((path) => path.startsWith(outside) || path.startsWith(join(root, "notes"))));
    // and none on both lists
    assert.deepEqual(allowWrite.filter((path) => denyWrite.includes(path)), []);
  });

  test("no root: nothing to add; over the limit: throws", () => {
    assert.deepEqual(repoPolicy(join(scratchDir(), "none")), { allowWrite: [], denyWrite: [] });
    const { root } = make();
    assert.throws(() => repoPolicy(root, { max: 10 }), /paths for 4 working trees under .*, over the 10 it hands the sandbox/);
  });

  test("its CLI prints the grant as JSON, and on a fault says why and exits 1", () => {
    const { root } = make();
    const ran = runHook("sandbox-repos", undefined, { args: [root, join(root, "dotfiles")] });
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(ran.stdout), repoPolicy(root, { live: join(root, "dotfiles") }));
    for (const args of [[], ["relative/root"]]) {
      const bad = runHook("sandbox-repos", undefined, { args });
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /^sandbox-repos: usage: sandbox-repos\.mjs <root>/);
      assert.equal(bad.stdout, "");
    }
  });
});

// host-port.sh: a command reaching this computer's localhost ports from
// the sandbox, through its proxy. Needs socat on PATH (home.nix, and CI's
// nix shell).
describe("host-port", () => {
  const listen = (onSocket) =>
    new Promise((resolve) => {
      const server = createServer(onSocket).listen(0, "127.0.0.1", () => resolve(server));
    });
  // a port nothing listens on
  const freePort = async () => {
    const server = await listen(() => {});
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    return port;
  };
  // host-port.sh run with `args` and `env` (async, so this process's own
  // servers answer it); its status and output, and TMPDIR's files after
  const run = (args, env = {}) =>
    new Promise((resolve) => {
      const tmp = scratchDir();
      const child = spawn("bash", [join(HOOKS, "host-port.sh"), ...args], { env: { PATH: process.env.PATH, TMPDIR: tmp, ...env } });
      let stdout = "", stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (status) => resolve({ status, stdout, stderr, left: readdirSync(tmp) }));
    });
  // a bash command that sends "ping" to 127.0.0.1:port and prints the reply
  const ping = (port) => ["bash", "-c", `exec 3<>/dev/tcp/127.0.0.1/${port}; printf ping >&3; read -r -N4 -t5 r <&3; echo "$r"`];

  test("no ports, no --, or no command: usage, exit 2", async () => {
    for (const args of [[], ["5433"], ["5433", "--"], ["x", "--", "true"], ["--", "true"]]) {
      const ran = await run(args);
      assert.equal(ran.status, 2, JSON.stringify(args));
      assert.match(ran.stderr, /^usage: host-port PORT\.\.\. -- COMMAND\.\.\.$/m);
    }
  });

  test("runs the command as it is, with its status, where the port answers or there's no proxy", async () => {
    const server = await listen((socket) => socket.end());
    const { port } = server.address();
    try {
      // the port answers: the proxy isn't even read
      let ran = await run([String(port), "--", "sh", "-c", "echo here; exit 7"], { HTTPS_PROXY: "not a url" });
      assert.deepEqual([ran.status, ran.stdout, ran.stderr], [7, "here\n", ""]);
      // nothing answers and no proxy: the command, to fail as it would
      ran = await run([String(await freePort()), "--", "sh", "-c", "exit 3"]);
      assert.equal(ran.status, 3, ran.stderr);
    } finally {
      server.close();
    }
  });

  // the login is percent-decoded from the URL, as the proxy wants it
  test("carries a missing port through the proxy, with the proxy's login, and leaves no file", async () => {
    const seen = [];
    // an HTTP CONNECT proxy that asks for a login, then echoes the tunnel
    const proxy = await listen((socket) => {
      let head = "";
      const onData = (d) => {
        head += d;
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) return;
        socket.off("data", onData);
        seen.push(head.slice(0, end));
        const ok = /^Proxy-Authorization: Basic (\S+)$/im.exec(head)?.[1] === Buffer.from("u:p@ss").toString("base64");
        socket.write(ok ? "HTTP/1.1 200 Connection established\r\n\r\n" : "HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        if (!ok) return socket.end();
        const rest = head.slice(end + 4);
        if (rest) socket.write(rest);
        socket.pipe(socket);
      };
      socket.on("data", onData);
      socket.on("error", () => {});
    });
    const port = await freePort();
    try {
      const ran = await run([String(port), "--", ...ping(port)], { HTTPS_PROXY: `http://u:p%40ss@127.0.0.1:${proxy.address().port}` });
      assert.equal(ran.status, 0, ran.stderr);
      assert.equal(ran.stdout, "ping\n");
      assert.ok(seen.length > 0);
      for (const head of seen) assert.match(head, new RegExp(`^CONNECT 127\\.0\\.0\\.1:${port} HTTP/1\\.[01]\r\n`));
      // the login file is gone, and so is the listener
      assert.deepEqual(ran.left, []);
      const after = await run([String(port), "--", "sh", "-c", "exit 5"]);
      assert.equal(after.status, 5);
    } finally {
      proxy.close();
    }
  });
});

// catch-up.mjs at a session's start, in a scratch HOME (live())
describe("catch-up", () => {
  // the hook's run from a session in another folder, with `env` over the
  // test's; what it said (its systemMessage, or "")
  const start = ({ home }, env = {}) => {
    const ran = runHook("catch-up", { hook_event_name: "SessionStart", session_id: "s", cwd: scratchDir(), source: "startup" }, {
      args: ["--hook"],
      env: { ...process.env, HOME: home, ...env },
    });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).systemMessage : "";
  };
  const head = (repo) => git(repo, "rev-parse", "HEAD");
  const status = (repo) => git(repo, "status", "--porcelain");
  const read = (repo, file) => readFileSync(join(repo, file), "utf8");
  const LEFT = (n) => new RegExp(String.raw`^~/\.dotfiles is ${n} commits? behind origin/main and was left as it is: `);

  test("behind: fast-forwards, and says so in one line; nothing to do: silent", () => {
    const state = live();
    const was = head(state.repo);
    state.merged("b.txt", "b2\n");
    const tip = state.merged("c.txt", "c\n");
    assert.equal(start(state), `~/.dotfiles caught up with origin/main: 2 commits, ${was.slice(0, 7)}..${tip.slice(0, 7)}.`);
    assert.equal(head(state.repo), tip);
    assert.equal(read(state.repo, "c.txt"), "c\n");
    assert.equal(status(state.repo), "");
    assert.equal(start(state), "", "nothing more to do");
  });

  // a machine stop soon after a merge left its files empty (2026-11-23),
  // as git flushes no working file: the merge's filesystem is synced once
  // it's done, and a sync that fails changes nothing else
  test("a merge is synced to disk (`sync -f` on ~/.dotfiles); nothing to do: no sync; a failing sync: still caught up", () => {
    const state = live();
    const { bin, log } = fakeCommand("sync", "");
    const PATH = `${bin}:${process.env.PATH}`;
    assert.equal(start(state, { PATH }), "");
    assert.ok(!existsSync(log), "nothing merged, nothing synced");
    state.merged("c.txt", "c\n");
    assert.match(start(state, { PATH }), /^~\/\.dotfiles caught up with origin\/main: 1 commit, /);
    assert.equal(readFileSync(log, "utf8"), `-f ${git(state.repo, "rev-parse", "--show-toplevel")}\n`);
    const tip = state.merged("d.txt", "d\n");
    const failing = fakeCommand("sync", "echo 'sync: error syncing' >&2; exit 1");
    assert.match(start(state, { PATH: `${failing.bin}:${process.env.PATH}` }), /^~\/\.dotfiles caught up with origin\/main: 1 commit, /);
    assert.equal(head(state.repo), tip);
  });

  // the catch-up makes home/.claude live, but a change to the Nix config
  // waits for `rebuild`, which the user may run long after the merge on
  // GitHub (review round 3 F9): the line names it when the range touches a
  // .nix file or flake.lock, and not otherwise
  test("a range touching the Nix config names `rebuild`; one touching only home/.claude doesn't", () => {
    const nix = live();
    const was = head(nix.repo);
    nix.merged("home.nix", "{ }\n");
    const tip = nix.merged("flake.lock", "{}\n");
    assert.equal(start(nix), `~/.dotfiles caught up with origin/main: 2 commits, ${was.slice(0, 7)}..${tip.slice(0, 7)}; flake.lock, home.nix changed: run \`rebuild\` to apply them.`);
    const claude = live();
    const before = head(claude.repo);
    mkdirSync(join(claude.dir, "other/home/.claude"), { recursive: true });
    const after = claude.merged("home/.claude/CLAUDE.md", "rules\n");
    assert.equal(start(claude), `~/.dotfiles caught up with origin/main: 1 commit, ${before.slice(0, 7)}..${after.slice(0, 7)}.`);
  });

  // the user's own save (/model) that a PR then landed: git refuses a
  // fast-forward over a dirty file even when it equals the incoming one
  test("a dirty file equal to origin's, an untracked one origin adds, and one origin deletes: staged, then fast-forwarded", () => {
    const state = live();
    state.merged("b.txt", "b2\n");
    state.merged("new.txt", "new\n");
    const tip = state.merged("a.txt", null);
    writeFileSync(join(state.repo, "b.txt"), "b2\n");
    writeFileSync(join(state.repo, "new.txt"), "new\n");
    rmSync(join(state.repo, "a.txt"));
    writeFileSync(join(state.repo, "mine.txt"), "mine\n"); // the user's, which origin knows nothing of
    assert.match(start(state), /^~\/\.dotfiles caught up with origin\/main: 3 commits, \w{7}\.\.\w{7} \(3 uncommitted files there already matched it\)\.$/);
    assert.equal(head(state.repo), tip);
    assert.equal(status(state.repo), "?? mine.txt");
  });

  // one file in the way leaves all of it: nothing staged, nothing moved
  test("a dirty file that differs from origin's: everything left as it was, and named", () => {
    const state = live();
    state.merged("a.txt", "a2\n");
    state.merged("b.txt", "b2\n");
    const was = head(state.repo);
    writeFileSync(join(state.repo, "a.txt"), "a2\n"); // equal
    writeFileSync(join(state.repo, "b.txt"), "mine\n"); // differs
    assert.match(start(state), new RegExp(LEFT(2).source + "b\\.txt changed here and on origin/main differently"));
    assert.equal(head(state.repo), was);
    assert.equal(read(state.repo, "b.txt"), "mine\n");
    assert.equal(git(state.repo, "diff", "--cached", "--name-only"), "", "nothing staged");
    assert.equal(git(state.repo, "diff", "--name-only"), "a.txt\nb.txt");
  });

  // staging the working file would lose a third version, staged on purpose
  test("a staged version that's neither HEAD's nor origin's: left as it was, and named", () => {
    const state = live();
    state.merged("b.txt", "b2\n");
    writeFileSync(join(state.repo, "b.txt"), "staged\n");
    git(state.repo, "add", "b.txt");
    writeFileSync(join(state.repo, "b.txt"), "b2\n");
    assert.match(start(state), new RegExp(LEFT(1).source + "b\\.txt changed here"));
    assert.equal(git(state.repo, "show", ":b.txt"), "staged");
    // staged, its working copy then put back as HEAD has it
    writeFileSync(join(state.repo, "b.txt"), "b\n");
    assert.match(start(state), new RegExp(LEFT(1).source + "b\\.txt changed here"));
    assert.equal(git(state.repo, "show", ":b.txt"), "staged");
  });

  test("off main, or diverged: left as it is, and named", () => {
    const off = live();
    git(off.repo, "switch", "-qc", "other");
    const was = head(off.repo);
    off.merged("c.txt", "c\n");
    assert.match(start(off), new RegExp(LEFT(1).source + "it's on other, not main"));
    assert.equal(head(off.repo), was);
    git(off.repo, "switch", "-q", "--detach");
    assert.match(start(off), /it's on a detached HEAD, not main/);

    const diverged = live();
    commit(diverged.repo, "d.txt", "d\n");
    const mine = head(diverged.repo);
    diverged.merged("c.txt", "c\n");
    assert.match(start(diverged), new RegExp(LEFT(1).source + "it has 1 commit origin/main lacks"));
    assert.equal(head(diverged.repo), mine);
  });

  test("no ~/.dotfiles: silent", () => {
    const state = live({ dotfiles: false });
    state.merged("c.txt", "c\n");
    assert.equal(start(state), "");
  });

  // offline (or a fetch beside prune-merged's): it catches up to what an
  // earlier fetch brought, as far as that goes
  test("a fetch that fails: catches up to what was fetched before", () => {
    const state = live();
    const tip = state.merged("c.txt", "c\n");
    git(state.repo, "fetch", "-q", "origin");
    renameSync(state.origin, `${state.origin}-gone`);
    assert.match(start(state), /^~\/\.dotfiles caught up with origin\/main: 1 commit, /);
    assert.equal(head(state.repo), tip);
  });

  // two session starts at once: the second leaves it to the first; a dead
  // run's lock is taken over
  test("one run at a time: a live run's lock holds, a dead run's is taken over", () => {
    const state = live();
    const was = head(state.repo);
    state.merged("c.txt", "c\n");
    const held = join(state.repo, ".git/claude/catch-up.lock");
    mkdirSync(held, { recursive: true });
    writeFileSync(join(held, "pid"), String(process.pid));
    assert.equal(start(state), "");
    assert.equal(head(state.repo), was);
    writeFileSync(join(held, "pid"), String(spawnSync("true").pid));
    assert.match(start(state), /caught up/);
    assert.ok(!existsSync(held));
  });

  // what a merge killed partway leaves (Claude Code kills an async hook at
  // its timeout): git's index.lock and a tree half new, or (killed after
  // the index was written, before the ref moved) the new tree and index
  // with HEAD unmoved. The first is named and left; once the lock is gone,
  // and in the second, the next run finishes the fast-forward
  test("a merge cut short: a stale index.lock is named and left; the next run finishes it", () => {
    const locked = live();
    const was = head(locked.repo);
    const tip = locked.merged("b.txt", "b2\n");
    git(locked.repo, "fetch", "-q", "origin");
    writeFileSync(join(locked.repo, "b.txt"), "b2\n"); // written before the kill
    const lockFile = join(locked.repo, ".git/index.lock");
    writeFileSync(lockFile, "");
    assert.match(start(locked), new RegExp(LEFT(1).source + `${lockFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is there`));
    assert.ok(existsSync(lockFile));
    assert.equal(head(locked.repo), was);
    rmSync(lockFile);
    assert.match(start(locked), /caught up/);
    assert.equal(head(locked.repo), tip);
    assert.equal(status(locked.repo), "");

    const indexed = live();
    const tip2 = indexed.merged("c.txt", "c\n");
    git(indexed.repo, "fetch", "-q", "origin");
    git(indexed.repo, "read-tree", "-m", "-u", "HEAD", "origin/main");
    assert.match(start(indexed), /caught up/);
    assert.equal(head(indexed.repo), tip2);
    assert.equal(status(indexed.repo), "");
  });

  // rebuild's run (bare, no --hook): every outcome said in words for a
  // rebuild, never stopping it (L217)
  const rebuilt = ({ home }, env = {}) => {
    const ran = runHook("catch-up", undefined, { env: { ...process.env, HOME: home, ...env } });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim();
  };

  test("rebuild's run: up to date, caught up, stuck, offline, broken: each said, exit 0", () => {
    const state = live();
    assert.equal(rebuilt(state), "~/.dotfiles is up to date with origin/main.");
    const was = head(state.repo);
    const tip = state.merged("home.nix", "{}\n");
    assert.equal(rebuilt(state), `~/.dotfiles caught up with origin/main: 1 commit, ${was.slice(0, 7)}..${tip.slice(0, 7)}; home.nix changed: this rebuild applies it.`);
    state.merged("c.txt", "c\n");
    git(state.repo, "checkout", "-qb", "side");
    assert.equal(
      rebuilt(state),
      "~/.dotfiles is 1 commit behind origin/main and was left as it is: it's on side, not main: once it's back on main, the next `rebuild` or session start catches it up. Building what's here.",
    );
    git(state.repo, "checkout", "-q", "main");
    git(state.repo, "remote", "set-url", "origin", join(state.dir, "gone.git"));
    assert.match(rebuilt(state), /^Couldn't reach origin \(.+\), so this goes by its last fetch\. ~\/\.dotfiles caught up with origin\/main: 1 commit, /);
    const broken = live({ dotfiles: false });
    symlinkSync(scratchDir(), join(broken.home, ".dotfiles"));
    assert.match(rebuilt(broken), /^~\/\.dotfiles wasn't caught up: .+\. Building what's here\.$/);
  });

  test("rebuild's run waits for a session's run to let go of the lock", () => {
    const state = live();
    state.merged("c.txt", "c\n");
    const held = join(state.repo, ".git/claude/catch-up.lock");
    mkdirSync(held, { recursive: true });
    const holder = spawn("sh", ["-c", `echo $$ > '${held}/pid'; sleep 1; rm -rf '${held}'`]);
    try {
      assert.match(rebuilt(state), /^~\/\.dotfiles caught up with origin\/main: 1 commit/);
    } finally {
      holder.kill();
    }
  });

  // rebuild.sh catches up, then runs the rebuild.sh that brought (a fake
  // sudo stands for nixos-rebuild)
  test("rebuild.sh catches ~/.dotfiles up, then builds from the new rebuild.sh", () => {
    const state = live();
    const hooks = join(state.repo, "home/.claude/hooks");
    mkdirSync(hooks, { recursive: true });
    copyHooks(hooks);
    copyFileSync(join(HOOKS, "../../../rebuild.sh"), join(state.repo, "rebuild.sh"));
    git(state.repo, "add", "-A");
    git(state.repo, "commit", "-qm", "rebuild");
    git(state.repo, "push", "-q", "origin", "main");
    git(join(state.dir, "other"), "pull", "-q", "origin", "main");
    const script = readFileSync(join(HOOKS, "../../../rebuild.sh"), "utf8").replace(/^exec sudo /m, "echo new rebuild.sh\nexec sudo ");
    state.merged("rebuild.sh", script);
    const { bin, log } = fakeCommand("sudo", "");
    const ran = spawnSync("bash", [join(state.home, ".dotfiles/rebuild.sh"), "wsl"], {
      encoding: "utf8",
      env: { ...process.env, HOME: state.home, PATH: `${bin}:${process.env.PATH}` },
    });
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /^~\/\.dotfiles caught up with origin\/main: 1 commit, .*\nnew rebuild\.sh\n$/);
    assert.equal(readFileSync(log, "utf8"), `nixos-rebuild switch --flake ${state.home}/.dotfiles#wsl\n`);
  });
});

// main-session.mjs at a session's start, in a scratch HOME (live()) whose
// ~/.dotfiles has a file of each kind the check tells apart
describe("main-session", () => {
  const RULES = readFileSync(join(HOOKS, "main-session.md"), "utf8");
  const FOR_CLAUDE =
    "The session-start check of ~/.dotfiles found the damage below. Tell the user first in your next reply, before " +
    "anything else, and offer to run its git commands, saving any text it says to copy out first. A file restored " +
    "under ~/.claude takes effect once Claude Code restarts; quitting prints the command that reopens this conversation.";
  // how a live file's warning ends, its restores run from inside the session
  const RUN = (n) => ` (Claude can run ${n > 1 ? "these" : "this"} for you):`;
  const RESTART = "\nThen quit Claude Code and start it again, so it reads the restored ~/.claude file";

  // live()'s HOME, its ~/.dotfiles holding the rules file and a skill (live
  // in sessions), a doc (not), a binary file and one empty in the commit
  const dotfiles = () => {
    const state = live();
    mkdirSync(join(state.repo, "home/.claude/skills/change"), { recursive: true });
    mkdirSync(join(state.repo, "docs"));
    commit(state.repo, "home/.claude/CLAUDE.md", "rules\nmore rules\n");
    commit(state.repo, "home/.claude/skills/change/SKILL.md", "skill text\n");
    commit(state.repo, "docs/log.md", "log\n");
    commit(state.repo, "logo.png", "\x89PNG\0\0\x01");
    commit(state.repo, ".keep", "");
    return state;
  };

  // the hook's output at a session start in `home`: the warning the user
  // sees (null when none), and what Claude gets
  const start = (home) => {
    const ran = runHook("main-session", { hook_event_name: "SessionStart", session_id: "s", cwd: home, source: "startup" }, { env: { ...process.env, HOME: home } });
    assert.equal(ran.status, 0, ran.stderr);
    const { systemMessage = null, hookSpecificOutput } = JSON.parse(ran.stdout);
    assert.equal(hookSpecificOutput.hookEventName, "SessionStart");
    return { warning: systemMessage, context: hookSpecificOutput.additionalContext };
  };

  // the warning's git commands, each run as the user or Claude would
  const runCommands = (home, warning) => {
    const commands = warning.split("\n").filter((line) => line.startsWith("  git "));
    assert.ok(commands.length, warning);
    for (const command of commands) execFileSync("sh", ["-c", command], { env: { ...process.env, HOME: home }, stdio: "ignore" });
  };

  test("no ~/.dotfiles, or a sound one: main-session.md alone", () => {
    for (const home of [live({ dotfiles: false }).home, dotfiles().home]) assert.deepEqual(start(home), { warning: null, context: RULES });
  });

  test("the user's edits are no damage: text changed, a file removed, a binary or empty-in-the-commit file emptied or nulled", () => {
    const { repo, home } = dotfiles();
    appendFileSync(join(repo, "home/.claude/CLAUDE.md"), "a rule of mine\n");
    rmSync(join(repo, "docs/log.md"));
    writeFileSync(join(repo, "home/.claude/skills/change/SKILL.md"), "rewritten\n");
    writeFileSync(join(repo, "logo.png"), "");
    writeFileSync(join(repo, ".keep"), "\0\0");
    assert.deepEqual(start(home), { warning: null, context: RULES });
  });

  test("a live file empty and another all null bytes (2026-11-23): one warning, to both readers, whose commands restore them", () => {
    const { repo, home } = dotfiles();
    writeFileSync(join(repo, "home/.claude/CLAUDE.md"), "");
    writeFileSync(join(repo, "docs/log.md"), "\0".repeat(4096));
    const warning =
      "WARNING: this session started with ~/.claude/CLAUDE.md empty, likely from a crash, and another file in ~/.dotfiles is all null bytes. " +
      `The last commit has a good copy of each. Restore them${RUN(2)}\n` +
      "  git -C ~/.dotfiles checkout HEAD -- home/.claude/CLAUDE.md\n" +
      `  git -C ~/.dotfiles checkout HEAD -- docs/log.md${RESTART}.`;
    assert.deepEqual(start(home), { warning, context: `${FOR_CLAUDE}\n\n${warning}\n\n${RULES}` });
    runCommands(home, warning);
    assert.equal(readFileSync(join(repo, "home/.claude/CLAUDE.md"), "utf8"), "rules\nmore rules\n");
    assert.deepEqual(start(home), { warning: null, context: RULES });
  });

  test("only files no session reads: counted, named in the commands, no restart asked; damage already staged: restored all the same", () => {
    const { repo, home } = dotfiles();
    commit(repo, "docs/notes.md", "notes\n");
    writeFileSync(join(repo, "docs/log.md"), "");
    git(repo, "add", "docs/log.md");
    const restore = "\n  git -C ~/.dotfiles checkout HEAD -- docs/log.md";
    assert.equal(
      start(home).warning,
      `WARNING: a file in ~/.dotfiles is empty, likely from a crash. The last commit has a good copy. Restore it${RUN(1)}${restore}`,
    );
    writeFileSync(join(repo, "docs/notes.md"), "\0\0");
    const { warning } = start(home);
    assert.equal(
      warning,
      "WARNING: 2 files in ~/.dotfiles are empty or all null bytes, likely from a crash. The last commit has a good copy of each. " +
        `Restore them${RUN(2)}${restore}\n  git -C ~/.dotfiles checkout HEAD -- docs/notes.md`,
    );
    runCommands(home, warning);
    assert.equal(git(repo, "status", "--porcelain"), "");
  });

  test("a file cut off by null bytes: what's left is the commit's, nothing more said; anything else, copy out his edits first", () => {
    const { repo, home } = dotfiles();
    const skill = join(repo, "home/.claude/skills/change/SKILL.md");
    const damaged = "WARNING: this session started with ~/.claude/skills/change/SKILL.md cut off by null bytes, likely from a crash.";
    const fix =
      ` The last commit has a good copy. Restore it${RUN(1)}\n` +
      `  git -C ~/.dotfiles checkout HEAD -- home/.claude/skills/change/SKILL.md${RESTART}.`;
    writeFileSync(skill, "skill\0\0\0\0\0\0");
    assert.equal(start(home).warning, damaged + fix);
    for (const mine of ["MINE\0\0\0", "skill text\n\0\0more of mine\n"]) {
      writeFileSync(skill, mine);
      const copy = " The text left in that file isn't the last commit's: copy out any edits of yours first.";
      assert.equal(start(home).warning, damaged + copy + fix, JSON.stringify(mine));
    }
  });

  test("git's index damaged, alone or with a file: rebuilt first, then restored, each command working", () => {
    const { repo, home } = dotfiles();
    writeFileSync(join(repo, ".git/index"), "\0".repeat(64));
    const why = "(git says: fatal: index file corrupt), so git status and restore fail there and it stops catching up with GitHub";
    assert.equal(
      start(home).warning,
      `WARNING: git's index in ~/.dotfiles is damaged, likely from a crash ${why}. ` +
        `Rebuild the index from the last commit, every file staying as it is${RUN(1)}\n  git -C ~/.dotfiles read-tree HEAD`,
    );
    writeFileSync(join(repo, "home/.claude/CLAUDE.md"), "");
    const { warning } = start(home);
    assert.equal(
      warning,
      `WARNING: this session started with ~/.claude/CLAUDE.md empty, likely from a crash, and git's index in ~/.dotfiles is damaged ${why}. ` +
        `Rebuild the index first (every file stays as it is), then restore the file from the last commit's good copy${RUN(2)}\n` +
        "  git -C ~/.dotfiles read-tree HEAD\n" +
        `  git -C ~/.dotfiles checkout HEAD -- home/.claude/CLAUDE.md${RESTART}.`,
    );
    runCommands(home, warning);
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.deepEqual(start(home), { warning: null, context: RULES });
  });

  test("git can't read the last commit: nothing checked, the index named too, and main-session.md still goes", () => {
    const { repo, home } = dotfiles();
    writeFileSync(join(repo, ".git/refs/heads/main"), `${"0".repeat(39)}1\n`);
    const said = "WARNING: git can't read the last commit in ~/.dotfiles, likely from a crash (git says: fatal: not a tree object), so this session's rules and hooks under ~/.claude weren't checked for damage";
    const fsck = "from GitHub's copy. To see what's broken:\n  git -C ~/.dotfiles fsck\nIf the repair changes a file under ~/.claude, quit Claude Code and start it again, so it reads it.";
    const warning = `${said}. Claude can help repair it ${fsck}`;
    assert.deepEqual(start(home), { warning, context: `${FOR_CLAUDE}\n\n${warning}\n\n${RULES}` });
    writeFileSync(join(repo, ".git/index"), "\0".repeat(64));
    assert.equal(start(home).warning, `${said}, and git's index there is damaged too (git says: fatal: index file corrupt). Claude can help repair them ${fsck}`);
  });

  test("a damaged file whose stored copy git can't read: named, with fsck, the check going on to the rest and the index", () => {
    // `path`'s stored copy removed, as a stop can leave a fetch's loose one
    const lose = ({ repo }, path) => {
      const sha = git(repo, "rev-parse", `HEAD:${path}`);
      rmSync(join(repo, ".git/objects", sha.slice(0, 2), sha.slice(2)));
      return `fatal: git cat-file ${sha}: bad file`;
    };
    const help = "so there's no good copy here: Claude can help restore it from GitHub's copy. To see what else is broken:\n  git -C ~/.dotfiles fsck";
    const once = "\nOnce it's restored, quit Claude Code and start it again, so it reads the restored ~/.claude file.";
    const doc = dotfiles();
    const docLost = lose(doc, "docs/log.md");
    writeFileSync(join(doc.repo, "docs/log.md"), "");
    assert.equal(
      start(doc.home).warning,
      `WARNING: a file in ~/.dotfiles is empty, likely from a crash. git can't read the last commit's copy of ~/.dotfiles/docs/log.md (git says: ${docLost}), ${help}`,
    );
    const rules = dotfiles();
    const rulesLost = lose(rules, "home/.claude/CLAUDE.md");
    writeFileSync(join(rules.repo, "home/.claude/CLAUDE.md"), "rules\0\0");
    assert.equal(
      start(rules.home).warning,
      "WARNING: this session started with ~/.claude/CLAUDE.md holding null bytes, likely from a crash. git can't read the last commit's copy of " +
        `that file (git says: ${rulesLost}), ${help}${once}`,
    );
    // the rules file restorable, listed before a skill whose copy is lost
    // (2026-11-23's shape, as a stop writes files back one at a time)
    const both = dotfiles();
    const skillLost = lose(both, "home/.claude/skills/change/SKILL.md");
    writeFileSync(join(both.repo, "home/.claude/CLAUDE.md"), "");
    writeFileSync(join(both.repo, "home/.claude/skills/change/SKILL.md"), "");
    const lead = "WARNING: this session started with ~/.claude/CLAUDE.md empty and ~/.claude/skills/change/SKILL.md empty, likely from a crash";
    // the one-line restore leads, by its command, then the one git can't read
    const restore = "\n  git -C ~/.dotfiles checkout HEAD -- home/.claude/CLAUDE.md";
    const lost = `\ngit can't read the last commit's copy of ~/.claude/skills/change/SKILL.md (git says: ${skillLost}), ${help}`;
    const after = "\nOnce they're restored, quit Claude Code and start it again, so it reads the restored ~/.claude files.";
    assert.equal(start(both.home).warning, `${lead}. The last commit has a good copy of the file below. Restore it${RUN(1)}${restore}${lost}${after}`);
    writeFileSync(join(both.repo, ".git/index"), "\0".repeat(64));
    const { warning } = start(both.home);
    assert.equal(
      warning,
      `${lead}, and git's index in ~/.dotfiles is damaged (git says: fatal: index file corrupt), so git status and restore fail there and it ` +
        "stops catching up with GitHub. Rebuild the index first (every file stays as it is), then restore the file below from the last " +
        `commit's good copy${RUN(2)}\n  git -C ~/.dotfiles read-tree HEAD${restore}${lost}${after}`,
    );
    runCommands(both.home, warning.replace(/\n {2}git -C ~\/\.dotfiles fsck/, ""));
    assert.equal(readFileSync(join(both.repo, "home/.claude/CLAUDE.md"), "utf8"), "rules\nmore rules\n");
  });

  // an agent's compaction fires SessionStart with `agent_id` (2.1.332)
  test("an agent gets no main-session.md: nothing when sound, the warning alone when damaged", () => {
    const { repo, home } = dotfiles();
    const run = () =>
      runHook("main-session", { hook_event_name: "SessionStart", session_id: "s", agent_id: "a1", agent_type: "builder", cwd: home, source: "compact" }, { env: { ...process.env, HOME: home } });
    assert.equal(run().stdout, "");
    writeFileSync(join(repo, "home/.claude/CLAUDE.md"), "");
    const { systemMessage, hookSpecificOutput } = JSON.parse(run().stdout);
    assert.match(systemMessage, /^WARNING: this session started with ~\/\.claude\/CLAUDE\.md empty, /);
    assert.equal(
      hookSpecificOutput.additionalContext,
      "The session-start check of ~/.dotfiles found the damage below. Put it first in your report, with its git commands, " +
        `for the main session to put to the user; run none of them yourself.\n\n${systemMessage}`,
    );
  });

  test("runs beside an emptied lib.mjs (a stop can empty any file in ~/.claude/hooks)", () => {
    const hooks = scratchDir();
    for (const file of ["main-session.mjs", "main-session.md"]) copyFileSync(join(HOOKS, file), join(hooks, file));
    writeFileSync(join(hooks, "lib.mjs"), "");
    const { repo, home } = dotfiles();
    writeFileSync(join(repo, "home/.claude/CLAUDE.md"), "");
    const ran = spawnSync(process.execPath, [join(hooks, "main-session.mjs")], { input: "{}", encoding: "utf8", env: { ...process.env, HOME: home } });
    assert.match(JSON.parse(ran.stdout).systemMessage, /^WARNING: this session started with ~\/\.claude\/CLAUDE\.md empty, /);
  });
});

// for settings-format's tests and the git hooks' below: the committed
// settings.json
const committed = readFileSync(join(HOOKS, "../settings.json"), "utf8");
// the same values in a hand-edited form: top-level keys reversed, indented by 4
const reorder = (settings) => JSON.stringify(Object.fromEntries(Object.entries(settings).reverse()), null, 4);
const reordered = reorder(JSON.parse(committed));

// runs `body` with the formatter's temp dirs in an empty dir of their own,
// and asserts none is left there, whether `body` throws or not
const leavesNoTemp = (body) => {
  const temp = scratchDir();
  const before = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  try {
    return body(temp);
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    assert.deepEqual(readdirSync(temp), [], "a temp dir was left behind");
  }
};

// settings-format.mjs, against the real `claude` on PATH (about 1 s a
// format) but for one stub, in throwaway dirs
describe("status-line", () => {
  // a home of its own, its status line run with `input` as JSON on stdin
  // (or `options.input` as it is), and the windows' readings it keeps
  const scratch = () => {
    const home = scratchDir();
    const run = (input, options) => runHook("status-line", input, { env: { ...process.env, HOME: home }, ...options });
    const readings = () => {
      const file = join(home, ".claude/usage/windows.jsonl");
      return existsSync(file) ? lines(readFileSync(file, "utf8")).map((line) => JSON.parse(line)) : [];
    };
    return { home, run, readings };
  };

  // run under bash before usage.mjs's --status replaced it (2026-11-11), but for the
  // colour a context nearly full has since and the tokens dropped from it
  // (2026-12-04: "remove", the user)
  test("the status line the jq one-liner printed, input by input", () => {
    const { run } = scratch();
    const context = (used_percentage, total_input_tokens, total_output_tokens) => ({
      model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
      context_window: { used_percentage, total_input_tokens, total_output_tokens },
    });
    const line = (model, used) => `\x1b[36m${model}\x1b[0m | ctx: ${used}%`;
    for (const [input, stdout, status = 0] of [
      // a real input's fields (Claude Code 2.1.308)
      [
        {
          model: { id: "claude-haiku-5-5", display_name: "Haiku 5.5" },
          context_window: { total_input_tokens: 47233, total_output_tokens: 4, context_window_size: 1000000, used_percentage: 5, remaining_percentage: 95 },
        },
        line("Haiku 5.5", 5),
      ],
      // a session's first input, before any reply
      [{ model: { display_name: "Haiku 5.5" }, context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: null } }, line("Haiku 5.5", 0)],
      [{ model: {}, context_window: { used_percentage: null } }, line("unknown", 0)],
      [{}, line("unknown", 0)],
      [context(41.7, 1200, 345), line("Opus 5.5", 42)],
      [context(2.49, 1, 1), line("Opus 5.5", 2)],
      // a half goes to the even number
      [context(0.5, 1, 1), line("Opus 5.5", 0)],
      [context(2.5, 1, 1), line("Opus 5.5", 2)],
      [context(3.5, 1, 1), line("Opus 5.5", 4)],
      [context(100, 1234567, 7654321), "\x1b[36mOpus 5.5\x1b[0m | \x1b[31mctx: 100%\x1b[0m"],
      ["", line("", 0), 1],
      ["not json", line("", 0), 1],
    ]) {
      // text goes in as it is: stdin that isn't JSON
      const ran = typeof input === "string" ? run(undefined, { input }) : run(input);
      assert.equal(ran.stdout, stdout, JSON.stringify(input));
      assert.equal(ran.status, status, JSON.stringify(input));
    }
  });

  test("each reading of the plan's windows that differs from the last is kept, and a save that fails still prints", () => {
    const { home, run, readings } = scratch();
    const limits = (used, resets_at = 1794389400) => ({ five_hour: { used_percentage: used, resets_at }, seven_day: { used_percentage: 71, resets_at: 1794740400 } });
    // a session's first input has no windows yet
    run({ model: { display_name: "Opus 5.5" } });
    assert.deepEqual(readings(), []);
    run({ rate_limits: limits(2) });
    run({ rate_limits: limits(2) });
    run({ rate_limits: limits(3) });
    run({ rate_limits: { five_hour: { used_percentage: 4, resets_at: 1794389400 } } });
    assert.deepEqual(
      readings().map(({ at, ...row }) => row),
      [
        { seven_day: { used: 71, resetsAt: 1794740400 }, five_hour: { used: 2, resetsAt: 1794389400 } },
        { seven_day: { used: 71, resetsAt: 1794740400 }, five_hour: { used: 3, resetsAt: 1794389400 } },
        { five_hour: { used: 4, resetsAt: 1794389400 } },
      ],
    );
    // a last row cut short is no reason to stop keeping them
    appendFileSync(join(home, ".claude/usage/windows.jsonl"), '{"at":"2026-11-11T0\n');
    run({ rate_limits: limits(5) });
    assert.equal(lines(readFileSync(join(home, ".claude/usage/windows.jsonl"), "utf8")).length, 5);
    // nowhere to save: the line is printed all the same
    const nowhere = scratchDir();
    writeFileSync(join(nowhere, ".claude"), "a file where the folder would go");
    const ran = runHook("status-line", { model: { display_name: "Opus 5.5" }, rate_limits: limits(6) }, { env: { ...process.env, HOME: nowhere } });
    assert.equal(ran.stdout, "\x1b[36mOpus 5.5\x1b[0m | ctx: 0% | 5h: 6% (4:30 AM) | week: 71% (Sun 6:00 AM)");
    assert.equal(ran.status, 0, ran.stderr);
  });

  // each reset time is New York's, as `TZ=America/New_York date -d @<resets_at>`
  // gives it, on a machine whose clock is UTC (2026-12-04)
  test("the plan's windows, the 5-hour one first, each with its used % and when it resets in New York", () => {
    const { run } = scratch();
    const frame = "\x1b[36mOpus 5.5\x1b[0m | ctx: 42%";
    const input = (rate_limits) => JSON.stringify({ model: { display_name: "Opus 5.5" }, context_window: { used_percentage: 42, total_input_tokens: 123000, total_output_tokens: 456 }, rate_limits });
    const window = (used_percentage, resets_at) => ({ used_percentage, resets_at });
    for (const [limits, windows] of [
      // the line the user agreed to
      [{ five_hour: window(18, 1796408400), seven_day: window(54, 1796554800) }, " | 5h: 18% (1:20 PM) | week: 54% (Sun 6:00 AM)"],
      // a reset late in New York's day is still that day there, not UTC's next
      [{ seven_day: window(54, 1796616000) }, " | week: 54% (Sun 11:00 PM)"],
      // as the docs' example has them: fractions round as ctx does, a half to the even number
      [{ seven_day: window(41.2, 1794740400), five_hour: window(23.5, 1794389400) }, " | 5h: 24% (4:30 AM) | week: 41% (Sun 6:00 AM)"],
      [{ five_hour: window(2.5, 1794389400) }, " | 5h: 2% (4:30 AM)"],
      // summer: New York is 4 hours behind UTC, not 5
      [{ seven_day: window(0, 1783000800) }, " | week: 0% (Thu 10:00 AM)"],
      // nearly full: yellow from 75%, red from 90%, by the % as shown
      [{ five_hour: window(74.4, 1796408400), seven_day: window(74.6, 1796616000) }, " | 5h: 74% (1:20 PM) | \x1b[33mweek: 75% (Sun 11:00 PM)\x1b[0m"],
      [{ five_hour: window(89, 1796408400), seven_day: window(90, 1796616000) }, " | \x1b[33m5h: 89% (1:20 PM)\x1b[0m | \x1b[31mweek: 90% (Sun 11:00 PM)\x1b[0m"],
      [{ five_hour: window(100, 1796408400), seven_day: window(100, 1796616000) }, " | \x1b[31m5h: 100% (1:20 PM)\x1b[0m | \x1b[31mweek: 100% (Sun 11:00 PM)\x1b[0m"],
      // before a session's first reply there are none, and with no reading saved nothing stands in for them
      [undefined, ""],
      [{}, ""],
      // a window that can't be read is left off, and the rest of the line still prints
      [{ five_hour: window("18", 1796408400), seven_day: window(54, null) }, ""],
      [{ five_hour: window(18, 1e300), seven_day: window(54, 1796616000) }, " | week: 54% (Sun 11:00 PM)"],
      [{ five_hour: null, seven_day: "soon" }, ""],
      ["full", ""],
    ]) {
      // each in a home of its own, as a case's reading, once saved, would stand in for the next's
      const ran = scratch().run(undefined, { input: input(limits) });
      assert.equal(ran.stdout, frame + windows, JSON.stringify(limits));
      assert.equal(ran.status, 0, ran.stderr);
    }
    // JSON's 1e400 reads as Infinity
    const ran = scratch().run(undefined, { input: input({ five_hour: window(18, 1796408400) }).replace("1796408400", "1e400") });
    assert.equal(ran.stdout, frame);
    assert.equal(ran.status, 0, ran.stderr);
  });

  // 4102462800 is Fri 2100-01-01 12:00 AM in New York and 4102300800 Wed
  // 2099-12-30 3:00 AM (`TZ=America/New_York date -d @…`): resets still to come
  // dimmed, as it may be out of date: "keep the last saved reading, but dimmed
  // until the session's first reply brings a fresh one" ("thats fine", the
  // user, 2026-12-04); a window nearly full keeps its colour, dimmed too
  test("before a session's first reply, the windows show dimmed as the last reading saved, until they reset", () => {
    const { home, run } = scratch();
    const frame = "\x1b[36mOpus 5.5\x1b[0m | ctx: 0%";
    const first = { model: { display_name: "Opus 5.5" }, context_window: { used_percentage: null, total_input_tokens: 0, total_output_tokens: 0 } };
    const saved = (...rows) => {
      mkdirSync(join(home, ".claude/usage"), { recursive: true });
      writeFileSync(join(home, ".claude/usage/windows.jsonl"), rows.map((row) => (typeof row === "string" ? row : JSON.stringify({ at: "2026-12-04T15:00:00.000Z", ...row }) + "\n")).join(""));
    };
    for (const [rows, windows] of [
      // the last row is the latest any session read
      [[{ five_hour: { used: 10, resetsAt: 4102300800 } }, { five_hour: { used: 45, resetsAt: 4102300800 }, seven_day: { used: 91, resetsAt: 4102462800 } }], " | \x1b[2m5h: 45% (3:00 AM)\x1b[0m | \x1b[2;31mweek: 91% (Fri 12:00 AM)\x1b[0m"],
      // a window that has reset since is left off
      [[{ five_hour: { used: 45, resetsAt: 1796408400 - 30 * 24 * 3600 }, seven_day: { used: 58, resetsAt: 4102462800 } }], " | \x1b[2mweek: 58% (Fri 12:00 AM)\x1b[0m"],
      [[{ five_hour: { used: 45, resetsAt: 1794389400 } }], ""],
      // a last row cut short (a save in progress) is passed over for the whole one before it
      [[{ five_hour: { used: 45, resetsAt: 4102300800 } }, '{"at":"2026-12-04T1'], " | \x1b[2m5h: 45% (3:00 AM)\x1b[0m"],
      [[{ five_hour: { used: 80, resetsAt: 4102300800 } }], " | \x1b[2;33m5h: 80% (3:00 AM)\x1b[0m"],
    ]) {
      saved(...rows);
      const ran = run(first);
      assert.equal(ran.stdout, frame + windows, JSON.stringify(rows));
      assert.equal(ran.status, 0, ran.stderr);
    }
    // once the input has the windows, they're what shows, undimmed
    saved({ five_hour: { used: 45, resetsAt: 4102300800 }, seven_day: { used: 91, resetsAt: 4102462800 } });
    assert.equal(run({ ...first, rate_limits: { seven_day: { used_percentage: 3, resets_at: 4102462800 } } }).stdout, frame + " | week: 3% (Fri 12:00 AM)");
  });
});

describe("settings-format", () => {
  const format = (text) => leavesNoTemp(() => formatSettings(text));

  test("the committed settings.json is in Claude Code's form already: formatting it changes no byte", () => {
    assert.equal(format(committed), committed);
  });

  test("a hand-reordered file comes back as Claude Code writes it", () => {
    assert.equal(format(reordered), committed);
  });

  // the entry it flips goes back to its own value: a false one goes enable,
  // then disable
  test("a false enabledPlugins entry is flipped and comes back false", () => {
    const settings = JSON.parse(committed);
    const [first] = Object.keys(settings.enabledPlugins);
    settings.enabledPlugins[first] = false;
    const expected = committed.replace(`"${first}": true`, `"${first}": false`);
    assert.notEqual(expected, committed);
    assert.equal(format(reorder(settings)), expected);
  });

  test("it refuses, and throws, on invalid JSON or no entry to flip", () => {
    assert.throws(() => format(committed.slice(0, -10)), /^Error: not valid JSON/);
    assert.throws(() => format('{"model": "opus"}'), /^Error: no enabledPlugins entry to flip/);
    assert.throws(() => format('{"enabledPlugins": {"a@b": "yes"}}'), /^Error: no enabledPlugins entry to flip/);
  });


  test("the CLI formats a file in place, and leaves a file it refuses as it was", () => {
    const dir = scratchDir();
    const file = join(dir, "settings.json");
    const run = () => leavesNoTemp((temp) => runHook("settings-format", undefined, { args: [file], env: { ...process.env, TMPDIR: temp } }));
    writeFileSync(file, reordered);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(file, "utf8"), committed);
    const broken = committed.slice(0, -10);
    writeFileSync(file, broken);
    const refused = run();
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /^settings-format: .*settings\.json: not valid JSON/);
    assert.equal(readFileSync(file, "utf8"), broken);
    assert.match(runHook("settings-format", undefined, { args: [] }).stderr, /Usage: node ~\/\.claude\/hooks\/settings-format\.mjs <file>/);
  });

  // a `claude` first on PATH with a migration, as 2.1.308 had: a flip in a
  // config dir with no migrations marked as run rewrites "opus" to
  // "opus[1m]", and `plugin list` (`migrated`) marks them; runs the CLI on
  // a file holding "opus", the result and the file after
  const withMigration = (migrated) => {
    const { bin } = fakeCommand(
      "claude",
      `[ "$2" = list ] && { ${migrated} > "$CLAUDE_CONFIG_DIR/.claude.json"; exit 0; }
grep -qs migrated "$CLAUDE_CONFIG_DIR/.claude.json" || sed -i 's/"opus"/"opus[1m]"/' "$CLAUDE_CONFIG_DIR/settings.json"`,
    );
    const file = join(scratchDir(), "settings.json");
    writeFileSync(file, '{"model": "opus", "enabledPlugins": {"a@b": true}}');
    const ran = leavesNoTemp((temp) =>
      runHook("settings-format", undefined, { args: [file], env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: temp } }),
    );
    return { ran, after: readFileSync(file, "utf8") };
  };

  test("Claude Code's migrations are marked as run before the file goes in, so a value they'd rewrite stays", () => {
    const { ran, after } = withMigration("echo '{\"migrated\": true}'");
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(JSON.parse(after).model, "opus");
  });

  test("the CLI refuses a file whose values Claude Code changes anyway, and leaves it as it was", () => {
    const { ran, after } = withMigration("echo '{}'");
    assert.equal(ran.status, 1);
    assert.match(ran.stderr, /^settings-format: .*settings\.json: Claude Code changed values, not only the form/);
    assert.equal(after, '{"model": "opus", "enabledPlugins": {"a@b": true}}');
  });
});

// the repo's .githooks, in throwaway repos: pre-commit runs settings-format
// on a staged home/.claude/settings.json (against the real `claude`), and
// post-commit re-stages the file after a `git commit -- <paths>`
describe("git hooks", () => {
  const SETTINGS = "home/.claude/settings.json";
  // a repo with this branch's git hooks and formatter, core.hooksPath set
  // as home.nix sets it, and settings.json committed in Claude Code's form
  // (with --no-verify: it is in that form already, and a format costs 1 s)
  const hookedRepo = () => {
    const repo = scratchDir();
    git(repo, "init", "-qb", "main");
    git(repo, "config", "core.hooksPath", ".githooks");
    mkdirSync(join(repo, ".githooks"));
    mkdirSync(join(repo, "home/.claude/hooks"), { recursive: true });
    const hooks = join(HOOKS, "../../../.githooks");
    for (const name of readdirSync(hooks)) copyFileSync(join(hooks, name), join(repo, ".githooks", name));
    copyHooks(join(repo, "home/.claude/hooks"));
    writeFileSync(join(repo, SETTINGS), committed);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "start", "--no-verify");
    return repo;
  };
  // `git commit -qm c` in `cwd`, then `args`, with the formatter's temp
  // dirs in one checked empty after; its spawnSync result
  const commitIn = (cwd, ...args) =>
    leavesNoTemp((temp) =>
      spawnSync("git", ["commit", "-qm", "c", ...args], { cwd, encoding: "utf8", env: { ...process.env, TMPDIR: temp } }),
    );
  const shown = (cwd, object) => execFileSync("git", ["show", object], { cwd, encoding: "utf8" });
  // the committed settings with "model" set to sonnet: in Claude Code's
  // form, and hand-reordered
  const sonnet = committed.replace(/"model": "[^"]*"/, '"model": "sonnet"');
  const sonnetReordered = reorder({ ...JSON.parse(committed), model: "sonnet" });
  const stage = (repo, text) => {
    writeFileSync(join(repo, SETTINGS), text);
    git(repo, "add", SETTINGS);
  };

  test("does nothing when settings.json isn't staged", () => {
    const repo = hookedRepo();
    writeFileSync(join(repo, SETTINGS), reordered);
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", "a.txt");
    assert.equal(commitIn(repo).status, 0);
    assert.equal(git(repo, "show", "HEAD:a.txt"), "a");
    assert.equal(readFileSync(join(repo, SETTINGS), "utf8"), reordered);
    assert.equal(git(repo, "diff", "--name-only", "HEAD~", "HEAD"), "a.txt");
  });

  test("formats a staged hand-reordered settings.json and commits Claude Code's form", () => {
    const repo = hookedRepo();
    stage(repo, sonnetReordered);
    const ran = commitIn(repo);
    assert.equal(ran.status, 0, ran.stderr);
    assert.notEqual(sonnet, committed);
    assert.equal(shown(repo, `HEAD:${SETTINGS}`), sonnet);
    assert.equal(readFileSync(join(repo, SETTINGS), "utf8"), sonnet);
    assert.equal(git(repo, "status", "--porcelain"), "");
  });

  test("refuses when settings.json has unstaged changes besides the staged ones", () => {
    const repo = hookedRepo();
    stage(repo, reordered);
    writeFileSync(join(repo, SETTINGS), reordered + "\n");
    const ran = commitIn(repo);
    assert.equal(ran.status, 1);
    assert.match(ran.stderr, /^pre-commit: home\/\.claude\/settings\.json has unstaged changes besides the staged ones; stage them/m);
    assert.equal(git(repo, "rev-list", "--count", "HEAD"), "1");
    assert.equal(readFileSync(join(repo, SETTINGS), "utf8"), reordered + "\n");
    assert.equal(shown(repo, `:${SETTINGS}`), reordered);
  });

  // git stages the named paths into the real index, then commits from a
  // temporary one that pre-commit formats; post-commit brings the real
  // index in line, or the hook's own unstaged check refuses the next
  // commit, and a --ff-only pull touching the file is refused (round 1 F2)
  test("after `git commit -- settings.json`, nothing is left staged or unstaged, and the next commit goes through", () => {
    const repo = hookedRepo();
    writeFileSync(join(repo, SETTINGS), sonnetReordered);
    const ran = commitIn(repo, "--", SETTINGS);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(shown(repo, `HEAD:${SETTINGS}`), sonnet);
    assert.equal(readFileSync(join(repo, SETTINGS), "utf8"), sonnet);
    assert.equal(git(repo, "status", "--porcelain"), "");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", "a.txt");
    const next = commitIn(repo);
    assert.equal(next.status, 0, next.stderr);
    assert.equal(git(repo, "diff", "--name-only", "HEAD~", "HEAD"), "a.txt");
  });

  // pre-commit runs before the message is written: an edit made then
  // isn't the commit's, and post-commit leaves it unstaged
  test("after `git commit -- settings.json`, an edit made while the message was written stays unstaged", () => {
    const repo = hookedRepo();
    writeFileSync(join(repo, SETTINGS), sonnetReordered);
    const editor = `sh -c 'echo c > "$1"; echo "{}" > ${SETTINGS}' sh`;
    const ran = leavesNoTemp((temp) =>
      spawnSync("git", ["commit", "-q", "--", SETTINGS], {
        cwd: repo,
        encoding: "utf8",
        env: { ...process.env, TMPDIR: temp, GIT_EDITOR: editor },
      }),
    );
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(shown(repo, `HEAD:${SETTINGS}`), sonnet);
    assert.equal(readFileSync(join(repo, SETTINGS), "utf8"), "{}\n");
    assert.notEqual(shown(repo, `:${SETTINGS}`), "{}\n");
  });

  // the working file as staged, or back to HEAD's (which post-commit's
  // other checks alone would take for a --only commit of it)
  test("a settings.json staged on purpose stays staged as it was while other paths are committed", () => {
    for (const [working, status] of [
      [sonnetReordered, "M  home/.claude/settings.json"],
      [committed, "MM home/.claude/settings.json"],
    ]) {
      const repo = hookedRepo();
      stage(repo, sonnetReordered);
      writeFileSync(join(repo, SETTINGS), working);
      writeFileSync(join(repo, "a.txt"), "a\n");
      git(repo, "add", "a.txt");
      const ran = commitIn(repo, "--", "a.txt");
      assert.equal(ran.status, 0, ran.stderr);
      assert.equal(git(repo, "diff", "--name-only", "HEAD~", "HEAD"), "a.txt");
      assert.equal(shown(repo, `:${SETTINGS}`), sonnetReordered);
      assert.equal(readFileSync(join(repo, SETTINGS), "utf8"), working);
      assert.equal(git(repo, "status", "--porcelain", "--", SETTINGS), status);
    }
  });

  test("`git commit -a` commits Claude Code's form and leaves nothing staged or unstaged", () => {
    const repo = hookedRepo();
    writeFileSync(join(repo, SETTINGS), sonnetReordered);
    const ran = commitIn(repo, "-a");
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(shown(repo, `HEAD:${SETTINGS}`), sonnet);
    assert.equal(git(repo, "status", "--porcelain"), "");
  });

  // a relative core.hooksPath resolves in each linked worktree, to its own hook
  test("works in a linked worktree", () => {
    const repo = hookedRepo();
    const tree = join(scratchDir(), "wt");
    git(repo, "worktree", "add", "-qb", "wt", tree);
    stage(tree, reordered);
    const ran = commitIn(tree);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(shown(tree, `HEAD:${SETTINGS}`), committed);
    assert.equal(git(tree, "status", "--porcelain"), "");
  });

  test("stops the commit, saying why, when the formatter refuses", () => {
    const repo = hookedRepo();
    stage(repo, committed.slice(0, -10));
    const ran = commitIn(repo);
    assert.equal(ran.status, 1);
    assert.match(ran.stderr, /^settings-format: home\/\.claude\/settings\.json: not valid JSON/m);
    assert.match(ran.stderr, /^pre-commit: .* so nothing was committed$/m);
    assert.equal(git(repo, "rev-list", "--count", "HEAD"), "1");
  });
});
