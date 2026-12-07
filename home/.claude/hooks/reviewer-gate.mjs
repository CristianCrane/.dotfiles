// The change-reviewer reads, and writes its review and its own scratch
// files: nothing else (and the curator, the process-reviewer, the
// ux-reviewer and the repeated-work labeller and finder, each of which
// writes only its own output and scratch files; the critical-reviewer,
// below: HELD). In
// empire-cleaning#374 it ran vitest in the author's checkout while the
// author's quick tests ran there, and 36 of theirs failed; its file's "use
// Bash for reading only" didn't hold it (CristianCrane/.dotfiles#17). Its
// tool calls carry `agent_type: "change-reviewer"` (seen live, for a repo's
// copy of the agent too); every caller whose agent_type isn't in HELD goes
// through.
//
// Its Bash runs only when every command in it, substitutions included, is
// a reader on readers.mjs's READERS (built from past reviewers' Bash calls), with
// output to /dev/null, stdout, stderr, another fd, or a file in its own
// scratch folder (lib's ownScratch, which SubagentStart tells every agent
// to use: L230, ~20 turn-downs a week of a redirect there) at most; a
// file command (rm, mkdir, cp …) whose paths are all in that folder runs
// too (L243). What this can't read (a VAR= prefix, a command it doesn't know) is turned down, as
// is any error reading the call: lib's hook() would let it through. Its
// Write (or Edit) goes only to a plan-review or review file beside a
// survey in a git dir, or to its own folder, unless what it writes there
// opens as its output (OUTPUT), which is turned down naming where that
// goes.
//
// The critical-reviewer runs things too, in a worktree of its own
// (critical-reviewer.md, Your own copy), and twice ran them in the
// author's checkout instead (signals 87992f97, a8b1a199; L190). So in the
// author's checkout it runs only what the change-reviewer may; anything
// else runs in its own scratch folder (lib's ownScratch), where its copy
// is: the folder a command runs in (where its `cd`s lead, or git's `-C`) and
// every path its words name are there, or it's a file command (rm, mkdir,
// cp …) whose paths all are; git there runs only what changes that copy
// alone (COPY_ONLY) on a HEAD kept detached (a checkout or switch with
// `--detach`, or of paths after `--`; a rebase of HEAD alone), as its
// branches, stash and config are the author's too, and a commit on a
// branch moves it. `git worktree add --detach` and `git worktree
// remove` of a path there run from anywhere, as they make and drop the
// copy. A literal `S=<folder>` is read into `$S`, and a for loop's plain
// words into its name, one pass each (readers.mjs's expansions); any
// other expansion in such a command is turned down. It writes its review, its patch, and
// anything in its folder.
//
// It holds a reviewer's own calls and their plain workarounds; it is no
// sandbox. It reads words as written, so an expansion's value (`git diff
// $x` with x=--output=f), zsh's rarer ways to set a name (`set -A`,
// `${X::=}`) and gawk's abbreviated long options aren't read (round 3's
// F15 lists each). Closing the first would turn down `git diff $mb`. In
// the critical-reviewer's copy, what a program writes itself (`node -e`,
// a test) or an exported GIT_DIR isn't read either. And since a held reviewer writes in its own folder (L230), a
// reader can run what it wrote there: a git config in a repo there
// (`diff.external`, `core.pager`) runs under `git -C <own>/r diff`
// (round 1 F13, by git-config(1), not run).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { cantRead, CLOSINGS, deny, DESIGN, designOf, hook, inGitDir, inside, ownScratch, unlistedClosings } from "./lib.mjs";
import { builds, expansions, FILE_COMMANDS, notReader, notReading, pathIn, pathsOf, unwrapped, walk, writes } from "./readers.mjs";

// a file in a git dir's claude/ folder, where the surveys and reviews
// live; git runs from the folder's parent, the git dir itself, so the
// folder needn't exist yet
const inClaudeFolder = (file) => basename(dirname(file)) === "claude" && inGitDir(dirname(dirname(file)), file);

// a file beside a survey in a git dir, its name matching `pattern`, whose
// first group is the survey's key
const besideSurvey = (path, pattern) => {
  try {
    const file = resolve(path);
    const key = basename(file).match(pattern)?.[1];
    return Boolean(key && existsSync(join(dirname(file), `survey-${key}.md`)) && inClaudeFolder(file));
  } catch {
    return false;
  }
};

// a plan-review or review file beside a survey, in a git dir
const ownReview = (path) => besideSurvey(path, /^(?:plan-review|review)-(.+)\.md$/);

// the critical-reviewer's review or its tests' patch, beside a survey
// (its own folder is every held agent's: the hook)
const criticalOwns = (path) => besideSurvey(path, /^critical-review-(.+)\.(?:md|patch)$/);

// whether a redirect writes into a path `mine` takes: its target read as
// written, as a `$` or a substitution's mask (`unseen`) hides where it
// goes. A relative target counts only where the caller resolved it
// (pathsOf's `path`), as a `cd` can move it
const ownTarget = (redirect, unseen, mine) => {
  const { target } = redirect;
  if (!target || cantRead(target, unseen)) return false;
  const path = redirect.path ?? (/^(?:\/|~(?:\/|$))/.test(target) ? resolve(target.replace(/^~(?=\/|$)/, homedir())) : null);
  return Boolean(path && mine(path));
};

// the text a Write or Edit leaves in `file`
const written = (file, input) => {
  const { content, old_string, new_string = "", replace_all } = input.tool_input ?? {};
  if (content !== undefined || old_string === undefined) return content;
  const now = existsSync(file) ? readFileSync(file, "utf8") : "";
  return replace_all ? now.split(old_string).join(new_string) : now.replace(old_string, () => new_string);
};

// the first line of a held agent's output (lib's passOf's review headers,
// a process review's, the curator's, the repeats-finder's): one written in
// its own folder is its output gone astray, as the gate read it (L230)
const OUTPUT = /^# (?:(?:Change|UX|Critical|Process) review|Curator|Repeated work):/;

// why a write of a critical review can't go as it is: a plan pass's
// header records the Design it read (`design <hash>`), which the edit
// gate's wait and agent-gate's one plan pass per Design read (L210). A
// header without it read as one written before L210, so a reviewer's slip
// turned both off without a word (round 1's F10). Its first line as the
// Write or Edit leaves it
const criticalHeader = (path, input) => {
  const file = resolve(path);
  if (!/^critical-review-.+\.md$/.test(basename(file))) return;
  const head = String(written(file, input) ?? "").split("\n", 1)[0];
  if (!/,\s*plan\b/.test(head) || DESIGN.test(head)) return;
  const survey = join(dirname(file), basename(file).replace(/^critical-review-/, "survey-"));
  const design = existsSync(survey) ? designOf(readFileSync(survey, "utf8")) : "<the hash in your prompt>";
  return `A critical plan pass's header records the Design it read: put \`design ${design}\` in its first line (\`# Critical review: <branch> @ <short sha>, plan, design ${design}, <n> to recheck\`), as critical-reviewer.md's Output says. The edit gate and the next plan pass read it.`;
};

// why a review's Previous findings can't go as written: a closing that
// opens with no word of lib's CLOSINGS, as the gates read only that word
// (L236; .dotfiles#85's reader of free closings cost four rechecks, ~1.7M
// of 8.0M). Its text as the Write or Edit leaves it
const closings = (path, input) => {
  const unlisted = unlistedClosings(written(resolve(path), input));
  if (!unlisted.length) return;
  const cut = (line) => (line.length > 160 ? `${line.slice(0, 157)}…` : line);
  return `${path}'s Previous findings: ${unlisted.map((line) => `\`${cut(line)}\``).join("; ")} ${unlisted.length === 1 ? "opens" : "open"} its closing with no listed word. Each closing, after its line's last → (outside code), opens with one of ${CLOSINGS}, and that word covers the whole finding: one with parts takes the word of a part that still holds it (\`open\`, \`reopened\`, \`held\`), and the parts follow in plain words (change-reviewer.md, Output). The gates read only that word.`;
};

// `git worktree add`'s flags that keep a detached copy
const ADD_FLAGS = new Set(["--detach", "-d", "-f", "--force", "-q", "--quiet", "--no-checkout", "--checkout"]);

// the folder a git command runs in, past its `-C`s, and its words after them
const gitIn = (args, dir) => {
  while (args[0] === "-C") [dir, args] = [resolve(dir, args[1] ?? ""), args.slice(2)];
  return { dir, args };
};

// whether git's words make or drop a detached worktree in `own`:
// `worktree add --detach <own>/… [commit]`, `worktree remove [--force] <own>/…`;
// a path this can't read (`unread`: a `$`, or a substitution's mask) isn't
// known to be in `own` (change review F12)
const copyOfOwn = (words, dir, own, unread) => {
  const { dir: at, args } = gitIn(words, dir);
  const [worktree, verb, ...rest] = args;
  if (worktree !== "worktree") return false;
  const flags = rest.filter((word) => word.startsWith("-"));
  const [path, ...more] = rest.filter((word) => !word.startsWith("-"));
  if (!path || unread(path) || !inside(resolve(at, path.replace(/^~(?=\/|$)/, homedir())), own)) return false;
  if (verb === "add") return more.length <= 1 && (flags.includes("--detach") || flags.includes("-d")) && flags.every((flag) => ADD_FLAGS.has(flag));
  if (verb === "remove") return more.length === 0 && flags.every((flag) => flag === "--force" || flag === "-f");
  return false;
};

// git's writing subcommands that change one worktree alone (its files,
// index and detached HEAD); any other changes what all the repo's
// worktrees share, the author's included: its branches, tags, stash,
// config and remotes (round 1 F9: `stash pop`, `push` and `branch -D`
// went through from the copy)
const COPY_ONLY = new Set(["add", "rm", "mv", "restore", "reset", "commit", "apply", "am", "cherry-pick", "revert", "merge", "rebase", "checkout", "switch", "clean", "bisect"]);

// a checkout's or switch's options that leave HEAD detached; any other
// (`-b`, `--track`, a bundle like `-qb`) may make or take a branch
const DETACHED = { checkout: new Set(["--detach", "-q", "--quiet", "-f", "--force"]), switch: new Set(["--detach", "-d", "-q", "--quiet", "-f", "--force"]) };

// a rebase's options that take the next word as their value
const REBASE_VALUES = new Set(["--onto", "-s", "--strategy", "-X", "--strategy-option", "-x", "--exec"]);

// why git's words, run in the critical-reviewer's copy, reach past it, or
// null. Its HEAD stays detached, as a commit or reset on a branch moves
// that branch, which every worktree shares (round 1's later pass F12:
// `checkout --track`, `-qb`, `checkout <branch>`, `rebase <base> <branch>`
// went through)
const pastCopy = (args) => {
  let at = 0;
  while (args[at]?.startsWith("-")) at += args[at] === "-c" ? 2 : 1;
  const [sub = "", ...rest] = args.slice(at);
  if (!COPY_ONLY.has(sub)) return `\`git ${sub}\` changes what every worktree of the repo shares (branches, tags, stash, config, remotes), not your copy alone`;
  const attaches = `can put your copy on a branch, which every worktree of the repo shares, and a commit or reset there moves it: keep HEAD detached`;
  if (DETACHED[sub] && !rest.includes("--")) {
    const options = rest.filter((word) => word.startsWith("-"));
    const other = options.find((word) => !DETACHED[sub].has(word));
    if (other || !options.some((word) => word === "--detach" || word === "-d"))
      return `\`git ${sub}${other ? ` ${other}` : ""}\` ${attaches} (\`git ${sub} --detach <commit>\`, or \`git checkout <commit> -- <paths>\`)`;
  }
  if (sub === "rebase") {
    const positional = rest.filter((word, i) => !word.startsWith("-") && !REBASE_VALUES.has(rest[i - 1]));
    if (rest.some((word) => /^--update-refs\b/.test(word)) || positional.length > 1)
      return `\`git rebase ${rest.join(" ")}\` ${attaches} (rebase HEAD alone: \`git rebase <base>\`)`;
  }
  return null;
};

// why a held agent's command writes outside its own folder, or null, read
// as each text it runs as (readers.mjs's expansions: `S=<folder>`, a for
// loop's words): each redirect that writes lands where `mine` takes, and
// each simple command reads, or is a file command (FILE_COMMANDS) that
// names a path, every one `mine` (L243: `S=<own>; mkdir -p $S && cat >
// $S/x`), and none runs under `xargs`, whose paths come from its input. For
// any other command, `other(name, args, dir, unread)`, when given (the
// critical-reviewer's copy), says it passes (`pass`), why it runs outside
// (`why`), or the folder its words name paths from (`dir`), each of which
// must then be `mine`
const runsOutside = (command, input, mine, other) => {
  for (const text of expansions(command)) {
    const { unseen } = walk(text);
    const unread = (word) => cantRead(word, unseen);
    for (const one of pathsOf(text, input.cwd)) {
      if (one.unread) return one.unread.why;
      const outside = one.redirects.find((redirect) => writes(redirect) && !ownTarget(redirect, unseen, mine));
      if (outside) return `\`${outside.raw}\` writes outside your own folder`;
      const why = builds(one.typed) ?? notReader(one.typed);
      if (!why) continue;
      // the command as notReader names it, so a program named by a path of
      // its own isn't the file command its last part names (C50)
      const ran = unwrapped(one.typed, [], true);
      const at = ran.findIndex((word) => !/^\w+=/.test(word));
      const [name, ...args] = ran.slice(at);
      // a NAME=value before a file command may change which program runs
      // (PATH, LD_PRELOAD), wherever its value points (critical review C52)
      if (at > 0 && FILE_COMMANDS.has(name)) return why;
      let dir = one.dir;
      if (!FILE_COMMANDS.has(name)) {
        const ran = other?.(name, args, one.dir, unread);
        if (!ran) return why;
        if (ran.pass) continue;
        if (ran.why) return ran.why;
        dir = ran.dir;
      }
      for (const word of ran) {
        if (word === name || /^-[^=]*$/.test(word)) continue;
        if (unread(word)) return `\`${word}\` names a path this can't read`;
        const path = pathIn(word, dir, unseen)?.path;
        if (path && !mine(path)) return `\`${word}\` names ${path}, outside your own folder`;
      }
    }
  }
  return null;
};

// the critical-reviewer's commands in its own copy (critical-reviewer.md,
// Your own copy): git that makes or drops the copy passes; anything else
// runs there, and git there changes only the copy (pastCopy)
// git named by any path is held as git is; only git by its own name passes
// (critical review, recheck 5's polish: `/nix/var/nix/profiles/system/sw/bin/git push`)
const inCopy = (own) => (name, args, dir, unread) => {
  if (name === "git" && copyOfOwn(args, dir, own, unread)) return { pass: true };
  const git = /(?:^|\/)git$/.test(name);
  const at = git ? gitIn(args, dir) : { dir, args };
  if (unread(at.dir) || !inside(at.dir, own)) return { why: `\`${name}\` runs in ${at.dir}, outside your own copy` };
  return { why: git ? pastCopy(at.args) : null, dir: at.dir };
};

// why a critical-reviewer's command runs outside its own copy, or null
// when it reads, or runs in its own folder
const criticalRuns = (command, input) => {
  if (!notReading(command)) return null;
  const own = ownScratch(input);
  if (!own) return "this agent was given no scratch folder";
  return runsOutside(command, input, (path) => inside(path, own) || criticalOwns(path), inCopy(own));
};

// where the curator writes its proposals and log entries (the dotfiles'
// docs/process.md, The curator), and the process-reviewer its reports
// (Capture)
const CURATOR = join(homedir(), ".claude/process/curator");
const REVIEWS = join(homedir(), ".claude/process/reviews");
const REPEATS = join(homedir(), ".claude/process/repeats");

// whether a path is a file under `dir`
const under = (dir) => (path) => {
  const from = relative(dir, resolve(path));
  return Boolean(from) && !from.startsWith("..") && !from.startsWith("/");
};

// what a reader's turn-down says it may run
const READS =
  "git's reading subcommands, rg, grep, ls, cat, head, tail, wc, sed with a print-only script, awk without system() or redirects, find and fd without actions, gh's views and lists, npm's view, info and show, pnpm's why, list, ls, view, info and show, jq, `node --permission - <<'EOF'` (a heredoc, no script file; fetch included, for a registry or a web page), file commands (mkdir, cp, rm …) on paths in your own scratch folder, with output to /dev/null, or a file in your own scratch folder, at most";

// the agent types held, each with the files it may write (owns), what its
// turn-down says those are (writes), why a command of its is turned down
// (runs; readers.mjs's notReading by default), and what that turn-down
// says (ran)
const HELD = {
  "change-reviewer": {
    owns: ownReview,
    checks: closings,
    writes: () => "its review: the output path you were given, a plan-review or review file beside the survey in the git dir",
  },
  curator: { owns: under(CURATOR), writes: () => `its output: the path you were given, under ${CURATOR}` },
  "process-reviewer": { owns: under(REVIEWS), writes: () => `its report: the path you were given, under ${REVIEWS}` },
  // the repeated-work proof's labeller and the weekly finder
  // (process.md, Repeated work)
  "repeats-labeller": { owns: under(REPEATS), writes: () => `its labels: the path you were given, under ${REPEATS}` },
  "repeats-finder": { owns: under(REPEATS), writes: () => `its proposals: the path you were given, under ${REPEATS}` },
  // a UX review (agents/ux-reviewer.md): of a change's design or
  // after-shots, or of a prototype, which has no survey, so none is asked
  // for beside it
  "ux-reviewer": {
    owns: (path) => {
      try {
        const file = resolve(path);
        return /^ux-review-.+\.md$/.test(basename(file)) && inClaudeFolder(file);
      } catch {
        return false;
      }
    },
    checks: closings,
    writes: () => "its review: the output path you were given, a ux-review-<branch>.md in the git dir's claude/ folder",
  },
  "critical-reviewer": {
    owns: criticalOwns,
    checks: (path, input) => criticalHeader(path, input) ?? (/\.md$/.test(path) ? closings(path, input) : undefined),
    writes: () => "its review and its tests' patch (the output path you were given, and the same with .patch, beside the survey in the git dir)",
    runs: criticalRuns,
    ran: (why, input) => {
      const own = ownScratch(input);
      const copy = own
        ? `, and anything in its own copy under ${own}: \`git -C <repo root> worktree add --detach ${own}/wt <commit>\`, then \`cd ${own}/wt && …\` (critical-reviewer.md, Your own copy)`
        : "";
      return `The critical-reviewer runs only commands that read in the author's checkout (${READS})${copy}. Here ${why}. The author runs their tests in their checkout while you work, and a run there breaks theirs.`;
    },
  },
};

// what a write's turn-down says to a script file: a reviewer's scan runs
// from a heredoc (L214; signal dd554ba9, a reviewer's script file
// turned down on .dotfiles#74)
const SCRIPT = /\.(?:[cm]?js|ts|sh|py)$/;
const SCAN = "A scan runs as `node --permission - <<'EOF'` … `EOF`, from a heredoc, with no script file.";

// what a reader's turn-down says to do instead
const INSTEAD =
  "The author runs the tests, builds and checks beside you in this same checkout, and a second run there breaks theirs. Instead, take the author's numbers, or call the claim unshown and say in the finding how to show it.";

hook((input) => {
  const held = HELD[input.agent_type];
  if (!held) return;
  const name = `The ${input.agent_type}`;
  const { command, file_path, notebook_path } = input.tool_input ?? {};
  const path = file_path ?? notebook_path;
  // every held agent keeps scratch files in its own folder, as
  // SubagentStart tells it to (scratch-gate; L230: ~20 turn-downs a week)
  const own = ownScratch(input);
  const mine = (one) => Boolean(own && inside(resolve(one), own));
  const owned = `${held.writes(input)}${own ? `, and scratch files in its own folder, ${own}` : ""}`;
  if (path !== undefined) {
    if (mine(path)) {
      const output = /\.md$/.test(path) && OUTPUT.exec(String(written(resolve(path), input) ?? ""));
      return output ? deny(`${path} opens with \`${output[0]}\`: it's your output, not a scratch file. ${name} writes it as ${held.writes(input)}, where the gates and your caller read it.`) : undefined;
    }
    if (held.owns(path, input)) {
      const why = held.checks?.(path, input);
      return why ? deny(why) : undefined;
    }
    return deny(`${name} writes only ${owned}. ${path} isn't one. Put anything else you'd note in your output itself.${SCRIPT.test(path) ? ` ${SCAN}` : ""}`);
  }
  if (command === undefined) return;
  let why;
  try {
    if (held.runs) why = held.runs(command, input);
    else {
      why = notReading(command, (redirect, unseen) => ownTarget(redirect, unseen, mine));
      // its file commands in its own folder (L243), read past its variables
      if (why && own) why = runsOutside(command, input, mine);
    }
  } catch {
    why = "this hook couldn't read the command";
  }
  if (why) return deny(held.ran ? held.ran(why, input) : `${name} runs only commands that read: ${READS}. Here ${why}. ${INSTEAD}`);
});
