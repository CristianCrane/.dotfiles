// Fast-forwards ~/.dotfiles to origin's main at every session start,
// whatever folder the session is in. Its working tree is linked into
// ~/.claude, live for every session, and a dotfiles PR merges on GitHub,
// where no local hook sees it: without this, every session ran the old
// hooks and rules until someone pulled by hand (7 times on 2026-11-19).
// Run as an async SessionStart hook; it says something only when it moved
// ~/.dotfiles or is stuck, and nothing when there is no ~/.dotfiles
// (another machine, a cloud session) or nothing to do. What it brings under
// home/.claude is live from then on, but for a skill folder added or
// removed (home.nix links, or unlinks, each skill on its own); that, and a change to the
// Nix config (a .nix file, flake.lock), wait for `rebuild`, which its line
// then names.
//
// It never resets, overwrites or stashes: the user's uncommitted changes
// there are theirs. Git refuses a fast-forward over a changed file even
// when it equals the incoming one (the user's own /model save, which a PR
// then landed), so each changed file the merge touches is staged first,
// only when its working copy is byte-equal to origin's and staging it
// loses nothing staged. Anything else (a file changed differently, a
// branch other than main, commits origin lacks, git's index.lock) leaves
// it all as it is, named in one line.
//
// Killed partway (Claude Code kills an async hook at its timeout): the
// fetch, the slow part, is harmless to cut; staging is a step per file, each
// still equal to origin's on the next run; the merge is one ~15 ms git step.
// A merge cut short leaves git's index.lock (named, and left for the user,
// who can see whether a git still runs), or the new tree and index with
// HEAD unmoved, which the next run's staging finds equal and finishes. Two
// runs at once (SessionStart fires on startup, resume, clear and compact):
// the second leaves it to the first (lib's lock).
//
// A machine stop (the WSL VM shut down hard) is worse than a kill: Linux
// holds written data in memory for about 30 s before it writes it back,
// and git flushes no working file, so a stop then can leave the merged
// files empty or full of null bytes, with HEAD moved and no index.lock
// (2026-11-23: the global CLAUDE.md came back empty, and every session
// after ran without it). So once the merge is done, `sync -f` writes the
// filesystem's data back, ~10 ms most runs; what a stop still damages
// (one before the sync, or another writer's file), main-session.mjs warns
// of at the next session start.
//
// `rebuild` (rebuild.sh) runs it too, bare, before it builds (L217: a
// merged PR's Nix change waited for a hand pull, as rebuild built what
// ~/.dotfiles held). That run waits up to 20 s for a session's run to let
// go, says every outcome (up to date, caught up, stuck, a failed fetch, an
// error) in words for a rebuild, and always exits 0: building what's here
// is what rebuild did before. The SessionStart hook runs it with --hook.
import { existsSync, lstatSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { flagsOf, git, hook, lock, run } from "./lib.mjs";

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// a blob's sha (`<ref>:<path>`, or `:<path>` for the index), or null when
// it has none
const blob = (cwd, spec) => {
  try {
    return git(cwd, "rev-parse", "--verify", "--quiet", spec);
  } catch {
    return null;
  }
};

// the sha of `file`'s working copy, or null when it's gone. A symlink
// (the dotfiles track none) hashes by what it points at, never equal to
// git's blob of its target's name, so it's left and named; a dangling one
// throws, and the run says nothing and touches nothing
const working = (top, file) =>
  lstatSync(join(top, file), { throwIfNoEntry: false }) ? git(top, "hash-object", "--", file) : null;

// the paths a -z listing gives
const paths = (listing) => listing.split("\0").filter(Boolean);

// what would catch it up later, for a run from a session start or from a
// rebuild
const NEXT = { hook: "the next session start catches it up", rebuild: "the next `rebuild` or session start catches it up" };

// why ~/.dotfiles can't be fast-forwarded to `theirs` (origin's main), or
// null once it is; `done` collects what it did; `next` says what catches
// it up once the user has acted
const catchUp = (dir, branch, theirs, done, next) => {
  const top = git(dir, "rev-parse", "--show-toplevel");
  let at = null;
  try {
    at = git(top, "symbolic-ref", "--quiet", "--short", "HEAD");
  } catch {}
  if (at !== branch) return `it's on ${at || "a detached HEAD"}, not ${branch}: once it's back on ${branch}, ${next}`;
  const ahead = Number(git(top, "rev-list", "--count", `${theirs}..HEAD`));
  if (ahead)
    return `it has ${plural(ahead, "commit")} ${theirs} lacks (\`git -C ~/.dotfiles log ${theirs}..HEAD\`): they reach ${branch} by PR, or go, before it can catch up`;
  const indexLock = git(top, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
  if (existsSync(indexLock))
    return `${indexLock} is there, left by a git run cut short or held by one running now: once no git runs there, remove it, and ${next}`;

  // the files the merge touches that differ here from HEAD, staged or not,
  // or that are new and untracked
  const touched = new Set(paths(git(top, "diff", "--name-only", "--no-renames", "-z", "HEAD", theirs)));
  const changed = new Set([
    ...paths(git(top, "diff", "--name-only", "--no-renames", "-z", "HEAD")),
    ...paths(git(top, "diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD")),
    ...paths(git(top, "ls-files", "--others", "--exclude-standard", "-z")),
  ]);
  const inTheWay = [...touched].filter((file) => changed.has(file));
  const differ = inTheWay.filter((file) => {
    const incoming = blob(top, `${theirs}:${file}`);
    const staged = blob(top, `:${file}`);
    return working(top, file) !== incoming || ![blob(top, `HEAD:${file}`), incoming].includes(staged);
  });
  if (differ.length) {
    const named = differ.slice(0, 3).join(", ") + (differ.length > 3 ? ` and ${differ.length - 3} more` : "");
    return `${named} changed here and on ${theirs} differently: once each is landed by PR or dropped, ${next}`;
  }
  if (inTheWay.length) git(top, "--literal-pathspecs", "add", "--all", "--", ...inTheWay);
  done.staged = inTheWay.length;
  try {
    run(top, "git", "merge", "--ff-only", "--quiet", theirs);
  } catch (error) {
    return `git merge --ff-only refused: ${error.message}`;
  }
  // the merge's files, index, ref and reflogs onto the disk (the header's
  // machine stop); best effort, as the merge is done either way
  try {
    run(top, "sync", "-f", top);
  } catch {}
  return null;
};

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// catches ~/.dotfiles up with origin's main, for `who` (hook or rebuild):
// the line to say, or nothing when a hook has nothing to say
const catchUpDotfiles = (who) => {
  const rebuilding = who === "rebuild";
  const dir = join(homedir(), ".dotfiles");
  if (!existsSync(dir)) return rebuilding ? "There's no ~/.dotfiles to catch up." : null;
  const held = join(git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir"), "claude/catch-up.lock");
  // a rebuild waits for a session's run to finish, as it builds what's there
  let mine = lock(held);
  for (let waited = 0; !mine && rebuilding && waited < 20_000; waited += 500) {
    sleep(500);
    mine = lock(held);
  }
  if (!mine) return rebuilding ? `~/.dotfiles wasn't caught up: another run still holds ${held} after 20 s. Building what's here.` : null;
  try {
    // offline, or beside another session's fetch: it goes as far as the last
    // fetch brought origin, which a rebuild says
    let fetched = "";
    try {
      run(dir, "git", "fetch", "--quiet", "origin");
    } catch (error) {
      if (rebuilding) fetched = `Couldn't reach origin (${error.message}), so this goes by its last fetch. `;
    }
    let theirs = "origin/main";
    try {
      theirs = git(dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD");
    } catch {}
    const branch = theirs.slice("origin/".length);
    const was = git(dir, "rev-parse", "HEAD");
    const behind = Number(git(dir, "rev-list", "--count", `HEAD..${theirs}`));
    if (!behind) return rebuilding ? `${fetched}~/.dotfiles is up to date with ${theirs}.` : null;
    const done = { staged: 0 };
    const stuck = catchUp(dir, branch, theirs, done, NEXT[who]);
    if (stuck)
      return `${fetched}~/.dotfiles is ${plural(behind, "commit")} behind ${theirs} and was left as it is: ${stuck}.${rebuilding ? " Building what's here." : ""}`;
    const now = git(dir, "rev-parse", "HEAD");
    const matched = done.staged ? ` (${plural(done.staged, "uncommitted file")} there already matched it)` : "";
    const nix = paths(git(dir, "diff", "--name-only", "--no-renames", "-z", was, now, "--", "*.nix", "flake.lock"));
    const skills = (rev) => paths(git(dir, "ls-tree", "-z", "-d", "--name-only", rev, "home/.claude/skills/"));
    const [before, after] = [skills(was), skills(now)];
    const moved = [...after.filter((skill) => !before.includes(skill)), ...before.filter((skill) => !after.includes(skill))];
    const changed = [nix.length && `${nix.join(", ")} changed`, moved.length && `${moved.join(", ")} added or removed`].filter(Boolean);
    const count = nix.length + moved.length;
    const apply = rebuilding ? "this rebuild applies" : "run `rebuild` to apply";
    const rebuild = count ? `; ${changed.join(", and ")}: ${apply} ${count === 1 ? "it" : "them"}` : "";
    return `${fetched}~/.dotfiles caught up with ${theirs}: ${plural(behind, "commit")}, ${was.slice(0, 7)}..${now.slice(0, 7)}${matched}${rebuild}.`;
  } finally {
    rmSync(held, { recursive: true, force: true });
  }
};

if (flagsOf("catch-up", "", { options: { hook: { type: "boolean" } } }).values.hook)
  hook(() => {
    const line = catchUpDotfiles("hook");
    return line && { systemMessage: line };
  });
else {
  try {
    console.log(catchUpDotfiles("rebuild"));
  } catch (error) {
    console.log(`~/.dotfiles wasn't caught up: ${String(error.message).split("\n")[0]}. Building what's here.`);
  }
}
