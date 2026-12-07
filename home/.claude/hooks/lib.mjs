// What the change hooks share: git, and the survey, plan review and review
// files the `change` skill writes into the git dir (never committed, kept
// per worktree): one set per branch. On main, a checkout whose origin is
// on GitHub takes no edits (a change reaches main by PR); one with none
// keeps one set per session there.
//
// A gate that must know what a command acts on (which PR) takes it named
// the ways it can resolve (bare, from the PR's checkout; for gh pr ready
// also by number, found in the repo's worktrees: review-gate's prCheckout,
// L214) and turns every other way down, saying how to run it: reading each
// spelling the tool accepts (-R…, GH_REPO, flags before `pr`) kept missing
// routes, round after round (47b0a6c, 3b948a6, then 6442db7 took this
// shape; the cases: change-hooks.test.mjs).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { entryOf, mapAt, onlyDocs } from "./docs.mjs";

export const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 << 20,
  }).trim();

// the project a signal is filed under: the checkout's folder, a
// worktree's being its main checkout's; the cwd's name outside one
export const projectOf = (cwd) => {
  try {
    return basename(dirname(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")));
  } catch {
    return basename(cwd);
  }
};

export const lines = (text) => text.split("\n").filter(Boolean);

// "a", "a and b", "a, b and c" ("or" for `and`: "a or b")
export const list = (items, and = "and") =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} ${and} ${items.at(-1)}`;

// a JSONL file's text as its rows, and how many of its lines couldn't be
// read (cut short by a crash, or a run of NULs, as a WSL crash leaves)
export const jsonLines = (text) => {
  const rows = [];
  let unreadable = 0;
  for (const line of lines(text)) {
    try {
      rows.push(JSON.parse(line));
    } catch {
      unreadable++;
    }
  }
  return { rows, unreadable };
};

// a file's whole lines after `from` (from the start, if it has since
// shrunk), and the offset just past them: a line still being written is
// left for the next read
export const unread = (file, from) => {
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    const start = from <= size ? from : 0;
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const end = buffer.lastIndexOf(10) + 1;
    return { text: buffer.subarray(0, end).toString("utf8"), to: start + end };
  } finally {
    closeSync(fd);
  }
};

// a command that may reach the network (fetch, push, gh), or whose refusal
// the report quotes: its output, or a throw with its first error line; never
// a prompt, and at most 30 s
export const run = (cwd, command, ...args) => {
  const ran = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
  });
  if (ran.status === 0) return ran.stdout.trim();
  throw new Error(lines(ran.stderr ?? "")[0] ?? ran.error?.message ?? `${command} failed`);
};

// takes the lock folder `dir` for one run of a script at a time: made
// atomically, holding its pid; false while another run holds it. A dead
// run's lock is taken over; one with no pid yet counts as live for a minute.
// The caller removes it when done
export const lock = (dir) => {
  mkdirSync(dirname(dir), { recursive: true });
  for (let tries = 0; tries < 2; tries++) {
    try {
      mkdirSync(dir);
      writeFileSync(join(dir, "pid"), String(process.pid));
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    let pid;
    try {
      pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    } catch {
      if (Date.now() - statSync(dir).mtimeMs < 60_000) return false;
    }
    if (pid) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if (error.code === "EPERM") return false;
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
  return false;
};

// the GitHub repo a remote's URL names, as { owner, name }; null off GitHub
export const githubRepo = (url) => {
  const [, owner, name] = url.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/) ?? [];
  return owner ? { owner, name } : null;
};

// the flags a script run by hand was given (node's parseArgs, strict): a
// flag it doesn't know prints how it runs and exits 1, so a typo never runs
// it (`prune-merged.mjs --dryrun` ran a real prune when flags were looked
// up one by one)
export const flagsOf = (name, usage, config) => {
  try {
    return parseArgs({ ...config, strict: true });
  } catch (error) {
    console.error(`${name}: ${error.message}\nUsage: node ~/.claude/hooks/${name}.mjs ${usage}`);
    process.exit(1);
  }
};

// the top folder of the checkout `cwd` is in
export const topOf = (cwd) => git(cwd, "rev-parse", "--show-toplevel");

// Runs a hook's body on its input and prints what the body returns. Any
// failure (not a git checkout, bad input) stays silent, so the tool call
// goes through.
export const hook = (body) => {
  try {
    const output = body(JSON.parse(readFileSync(0, "utf8")));
    if (output) console.log(JSON.stringify(output));
  } catch {}
};

export const deny = (reason) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
});

// what a hook answers to add `text` to the agent's context on `event`
// (SessionStart, PostToolUse, SubagentStart …)
export const context = (event, text) => ({
  hookSpecificOutput: { hookEventName: event, additionalContext: text },
});

// a heredoc: its opening line (the tag quoted or not), its body, and the
// line closing it
export const HEREDOC = /(<<-?\s*(['"]?)(\w+)\2[^\n]*\n)([\s\S]*?\n)(\t*\3)(?=\n|$)/g;

// the command with heredoc bodies and quoted text blanked out, keeping
// every other character where it was
export const masked = (command) =>
  command
    .replace(HEREDOC, (_, open, _q, _tag, body, close) => open + body.replace(/[^\n]/g, " ") + close)
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, (quoted) => quoted[0] + " ".repeat(quoted.length - 2) + quoted[0]);

// where one command ends and the next starts, in the masked text: an &
// in a redirect (2>&1, >&2, &>f, <&0) is no command boundary, nor is an
// escaped character (find's `\(`), and a paren (a subshell, a
// substitution) is one
export const BOUNDARY = String.raw`(?<!\\)(?:[;|\n()]|(?<![<>])&(?!>))`;

// a redirect, in the masked text: its fd, its operator, and its target
// (group 1: a word, quoted or not; `>&file` is `&>file`), or an fd it
// copies or closes (>&2, <&-)
export const REDIRECT = String.raw`(?:\d*|&)(?:>\||>>?|<>|<<<|<<-?|<)(?:&[\d-](?=[\s;&|<>()]|$)|&?\s*((?:"[^"]*"|'[^']*'|[^\s;&|<>()'"])*))`;

// a shell word: unquoted runs and quoted strings, with nothing between
export const WORD = /(?:[^\s'"]+|'[^']*'|"(?:\\.|[^"\\])*")+/g;

// a word's text, its quotes taken off, and a backslash outside them, which
// quotes only the letter after it (bash runs `\rm` and `r\m` as rm, `\cd`
// as cd; critical review, recheck 3's polish)
export const unquote = (word) =>
  word.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g, (_, single, double, escaped) => single ?? double?.replace(/\\(.)/g, "$1") ?? escaped);

// a command's words that aren't flags (nor flag values, which this can't
// tell apart)
export const positional = (words) => words.filter((word) => !word.startsWith("-"));

// whether any word is one of `flags`: a long one alone or, ending in `=`,
// with its value; a one-letter one alone, among a cluster's letters
// (`-nri`), or with its value attached (`-o/tmp/x`)
export const has = (words, ...flags) =>
  words.some((word) =>
    flags.some((flag) =>
      flag.endsWith("=")
        ? word === flag.slice(0, -1) || word.startsWith(flag)
        : word === flag || (/^-\w$/.test(flag) && (word.startsWith(flag) || (/^-[a-zA-Z]+$/.test(word) && word.includes(flag[1])))),
    ),
  );

// the command substitutions the shell runs in `command`: $( ), backticks,
// <( ) and >( ) (not in double quotes), outermost ones only, each as { start, end, inner } (its
// command). None in single quotes or a quoted-tag heredoc's body, which are
// literal; one left open runs to the end of the command
export const substitutions = (command) => {
  const bodies = [...command.matchAll(HEREDOC)].map((found) => {
    const start = found.index + found[1].length;
    return { start, end: start + found[4].length, quoted: Boolean(found[2]) };
  });
  const found = [];
  // reads from `from` to the `close` that ends the substitution it's in
  // (none at the top), and gives that close's index
  const walk = (from, close, depth) => {
    let double = false;
    let parens = 0;
    for (let at = from; at < command.length; at++) {
      const body = bodies.find((one) => at >= one.start && at < one.end);
      if (body?.quoted) {
        at = body.end - 1;
        continue;
      }
      // quotes are plain characters in an unquoted-tag heredoc's body, though
      // not in a substitution there
      const plain = body && depth === 0;
      const char = command[at];
      if (char === "\\") at++;
      else if (close === "`" && char === "`") return at;
      else if (!plain && char === '"') double = !double;
      else if (!plain && !double && char === "'") {
        const shut = command.indexOf("'", at + 1);
        at = shut < 0 ? command.length : shut;
      }
      // <( ) and >( ) are plain text in double quotes; $( ) and backticks aren't
      else if (char === "`" || (char === "(" && (command[at - 1] === "$" || (!double && /[<>]/.test(command[at - 1] ?? ""))))) {
        const end = walk(at + 1, char === "`" ? "`" : ")", depth + 1);
        if (depth === 0) found.push({ start: char === "`" ? at : at - 1, end: Math.min(end + 1, command.length), inner: command.slice(at + 1, end) });
        at = end;
      } else if (close === ")" && !double && char === "(") parens++;
      else if (close === ")" && !double && char === ")" && parens-- === 0) return at;
    }
    return command.length;
  };
  walk(0, null, 0);
  return found;
};

// a command's own arguments, from `end` up to the next command, in the
// masked text (so a quoted title or body is blanks)
export const argsOf = (hidden, end) => {
  const stop = hidden.slice(end).search(new RegExp(BOUNDARY));
  return hidden.slice(end, stop < 0 ? undefined : end + stop);
};

// where a `gh … pr <verb>` command starts (not inside a message that
// mentions it), after any VAR=value prefixes, wrappers and shell keywords,
// with any gh flags before `pr`; group 1 is the verb. Read in the masked
// text. (A VAR=value prefix's value may be quoted: in the masked text its
// quotes hold blanks. A wrapper such as env, command, time or `timeout
// <duration>` runs gh all the same, and so does a keyword: `until gh pr
// checks …; do`, `if gh pr create …; then`, `! gh …`, `{ gh …; }`)
export const prStep = (...verbs) =>
  new RegExp(
    String.raw`(?:^|${BOUNDARY})\s*(?:(?:\w+=(?:"[^"]*"|'[^']*'|[^\s"'])*|env|command|time|nohup|exec|timeout\s+\S+|if|elif|then|else|do|while|until|!|\{)\s+)*gh\s+(?:-\S+(?:\s+[^-\s]\S*)?\s+)*pr\s+(${verbs.join("|")})\b`,
    "g",
  );

// a prStep match's own arguments, with its redirects blanked (each
// character kept in its place, so a word found there reads its text from
// the original at the same place), and whether the command may name the PR
// where they can't show it: GH_REPO or GH_HOST anywhere in it, or gh flags
// before `pr`. A hook that must know which PR stands aside, or turns the
// command down, when `elsewhere`
export const prArgs = (command, hidden, step) => {
  const end = step.index + step[0].length;
  const args = argsOf(hidden, end).replace(new RegExp(REDIRECT, "g"), (redirect) => " ".repeat(redirect.length));
  const elsewhere = /\bGH_(?:REPO|HOST)\b/.test(command) || /gh\s+-/.test(hidden.slice(step.index, end));
  return { end, args, elsewhere };
};

// whether a word holds a variable or a substitution: a `$`, or the walk's
// mask (`unseen`, readers' walk), and with `braces` the `{}` find or
// xargs fills in
export const cantRead = (word, unseen, { braces = false } = {}) => word.includes("$") || (braces && word.includes("{}")) || Boolean(unseen && word.includes(unseen));

// the nearest path at or above `path` that exists
export const nearest = (path) => {
  while (!existsSync(path)) path = dirname(path);
  return path;
};

// the folder a command runs in at `at`: each `cd` before it in turn, a
// relative one from where the last left it (`cd repo && cd web`), found
// in the masked command with its substitutions and each `( … )` closed
// before `at` blanked too (so a `cd` in a heredoc, a quote, a
// substitution or a finished subshell doesn't count; L243) and read from
// the original. A `)` with no `(` open (a case pattern's) closes nothing.
// A `cd` to a folder this can't read (a `$`, or the substitution mask
// `unseen` a caller's masked text holds) leads to a folder that keeps it
// as one word, its `/`s as `\` so no `..` in it or after it collapses
// (`<cwd>/$wt\..`), and stays there through a relative `cd` (critical
// review C19): only a `cd` to a full path finds a folder again
export const lostIn = (dir, to) => `${dir}/${to.replaceAll("/", "\\")}`;
export const dirOf = (command, hidden, at, cwd, unseen) => {
  const lost = (path) => cantRead(path, unseen);
  const outside = hidden.slice(0, at).split("");
  for (const { start, end } of substitutions(command)) outside.fill(" ", start, end);
  const open = [];
  outside.forEach((char, index) => {
    if (char === "(") open.push(index);
    else if (char === ")" && open.length) outside.fill(" ", open.pop(), index + 1);
  });
  // cd's flags (-L, -P, -e, -@, --) come before the folder, after a
  // loop's or a branch's keyword (`do cd "$d"`) or `builtin`; `cd` alone
  // goes home, and `cd -` goes back to one this can't read (C26), as do
  // pushd and popd, which no agent's command uses (change review F9); a
  // backslash before the name runs the same `cd` (critical review, recheck
  // 3's polish)
  const moves = [...outside.join("").matchAll(new RegExp(String.raw`(?:^|${BOUNDARY})\s*(?:(?:do|then|else|elif|if|while|until|!|\{|builtin|command)\s+)*\\?(cd|pushd|popd)\b([^;&|)\n]*)`, "dg"))];
  return moves.reduce((dir, move) => {
    if (move[1] !== "cd") return lost(dir) ? dir : lostIn(dir, `$(${move[1]})`);
    const [start, end] = move.indices[2];
    const words = [...command.slice(start, end).matchAll(WORD)].map(([word]) => unquote(word));
    let at = 0;
    while (/^-[LPe@]+$/.test(words[at] ?? "")) at++;
    if (words[at] === "--") at++;
    if (words[at] === undefined) return homedir();
    if (/^[-+]\d*$/.test(words[at])) return lost(dir) ? dir : lostIn(dir, `$(cd ${words[at]})`);
    const to = words[at].replace(/^~(?=\/|$)/, homedir());
    if (to.startsWith("/") && !lost(to)) return resolve(to);
    return lost(dir) ? dir : lost(to) ? lostIn(dir, to) : resolve(dir, to);
  }, cwd);
};

// the edited file's own checkout (the nearest folder that exists: a new
// file's own may not yet), so an edit in a worktree counts that worktree;
// through a symlink (~/.claude's links into the dotfiles), the checkout
// it really is in, so the link is gated like its target; for a shell
// command, the folder its `cd`s leave (an agent's shell starts in its
// parent's folder on every call, so it works in its own worktree by cd)
export const cwdFor = (input) => {
  const command = input.tool_input?.command;
  if (command) return dirOf(command, masked(command), command.length, input.cwd);
  const path = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (!path) return input.cwd;
  const at = nearest(path);
  const real = realpathSync(at);
  return at === path ? dirname(real) : real;
};

// the branch checked out in `cwd`'s checkout; "HEAD" when it's detached
export const branchOf = (cwd) => git(cwd, "rev-parse", "--abbrev-ref", "HEAD");

// A prototype branch (the change skill's rule): `prototype-<name>` holds a
// throwaway look, pushed as the record and never merged; the pick is built
// on its own branch with the full flow. So it skips the survey, plan
// review and review (workOf), and its PR is turned down (review-gate).
// What it can't hold: a prototype merged into the default branch with no
// PR, the usual route in a repo with no GitHub origin; no gate watches a
// merge, so there only the rule's text holds it.
export const prototypeBranch = (branch) => /^prototype-/.test(branch);

// what a default branch is called
const DEFAULT_BRANCHES = ["main", "master"];

// the branch being worked on, and the name its files go by: the branch,
// or on main the session's (main takes edits only with no GitHub origin:
// beforeEdit). null on a detached HEAD (a rebase, a bisect) and on a
// prototype branch, neither of which is gated
export const workOf = (cwd, input) => {
  const branch = branchOf(cwd);
  if (branch === "HEAD" || prototypeBranch(branch)) return null;
  if (!DEFAULT_BRANCHES.includes(branch) || !input.session_id) return { branch, key: branch };
  return { branch, key: `${branch}-${input.session_id}` };
};

// whether git ignores `path` in `cwd`'s checkout (a path outside it, or
// any other error, counts as not ignored)
export const ignored = (cwd, path) => {
  try {
    git(cwd, "check-ignore", "--quiet", "--", path);
    return true;
  } catch {
    return false;
  }
};

// the GitHub repo origin's URL names, as written (before any insteadOf), as
// { owner, name }; null with no origin, one off GitHub, or no checkout
export const githubOrigin = (cwd) => {
  try {
    return githubRepo(git(cwd, "config", "--get", "remote.origin.url"));
  } catch {
    return null;
  }
};

export const stateFile = (cwd, kind, key) => {
  const path = git(
    cwd,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    `claude/${kind}-${key.replaceAll("/", "-")}.md`,
  );
  mkdirSync(dirname(path), { recursive: true });
  return path;
};

// a survey field's line by its label (`Stakes`, `Expected files`): what
// follows the label's colon, trimmed, or undefined with no such line. The
// one reader of them; designOf reads a block, not a line
export const fieldOf = (text, label) => String(text ?? "").match(new RegExp(`^${label}:[ \\t]*(.*)$`, "m"))?.[1].trim();

// the `change` skill's step a turn-down sends its reader to, by the step's
// name ("Review"), with the file that holds it, so a reader whose skill a
// compaction cut reads the step whole: the one place that names it, so a
// step that moves is one edit (skills-prune's plan review, F2)
const STEP_FILES = {
  Survey: "survey.md",
  "Plan review": "review.md",
  "Design review": "review.md",
  Build: "build.md",
  Review: "review.md",
  "PR body": "pr-body.md",
};
export const step = (name) => `the \`change\` skill's ${name} step (\`~/.claude/skills/change/${STEP_FILES[name]}\`)`;

// a survey's Expected files, or null: `~14` and `14` alike
export const expectedOf = (text) => Number(fieldOf(text, "Expected files")?.match(/^~?(\d+)/)?.[1]) || null;

// whether the survey's `Stakes:` names money, sign-in or security (the
// `change` skill, Survey); a survey with no such line (a dictated one)
// isn't at stakes
export const atStakes = (cwd, work) => {
  const path = stateFile(cwd, "survey", work.key);
  const stakes = existsSync(path) ? fieldOf(readFileSync(path, "utf8"), "Stakes") : undefined;
  return stakes !== undefined && !/^none\b/.test(stakes);
};

// the checked-out commit's full sha; "" before the first commit
const headSha = (cwd) => {
  try {
    return git(cwd, "rev-parse", "HEAD");
  } catch {
    return "";
  }
};

// the survey and whether it counts: it must name a path that exists,
// from the top of the checkout or absolute, with or without its lines
// (`path:12`, `path:3-5`). When it names none, `fix` says what to
// write: the full path of a file it names by its name alone, or the files
// that name could be, or else a path from the top as an example
const survey = (cwd, key) => {
  const path = stateFile(cwd, "survey", key);
  if (!existsSync(path)) return { path, ok: false };
  const text = readFileSync(path, "utf8");
  const top = topOf(cwd);
  const words = text
    .split(/[\s,;()`'"<>]+/)
    .map((word) => word.replace(/[:.]+$/, "").replace(/:\d[\d-]*$/, ""))
    .filter((word) => /\w/.test(word) && /[/.]/.test(word));
  if (!words.some((word) => existsSync(isAbsolute(word) ? word : join(top, word)))) {
    const tracked = lines(git(top, "ls-files"));
    const short = words
      .map((word) => [word, tracked.filter((file) => file.endsWith(`/${word}`))])
      .find(([, files]) => files.length);
    const fix = !short
      ? `such as \`${tracked.find((file) => file.includes("/")) ?? "src/index.ts"}\``
      : short[1].length === 1
        ? `\`${short[0]}\` is \`${short[1][0]}\``
        : `\`${short[0]}\` could be ${short[1].length} files, such as \`${short[1][0]}\`: give the one you mean`;
    return { path, ok: false, fix };
  }
  return { path, ok: true, expected: expectedOf(text) };
};

// the reviewers' files beside a survey, each absolute path in `text` (a
// prompt, a file_path) with its kind: the one list of them, for agent-gate,
// survey-gate and steps.mjs
// the review files each reviewer writes, by reviewFiles' kinds: agent-gate
// reads a reviewer's passes from them, steps.mjs findingsOf its findings
export const REVIEW_KINDS = {
  "change-reviewer": ["review", "plan-review"],
  "ux-reviewer": ["ux-review", "ux-review-design"],
  "critical-reviewer": ["critical-review"],
};
export const reviewFiles = (text) =>
  [...String(text ?? "").matchAll(/(\/[^\s`'"),]*\/claude\/(plan-review|review|ux-review-design|ux-review|critical-review)-[^\s`'"),/]+\.md)\b/g)].map(([, path, kind]) => ({ path, kind }));

// a review file's first line, as the reviewer writes it (change-reviewer.md,
// ux-reviewer.md, critical-reviewer.md, Output): the commit it read, which
// pass it is (plan, round 1, recheck <n>, pass <n>), its `<r> to recheck`
// (the fixes it still owes a look: the `change` skill's Review), for a
// plan review the survey's Expected files it read, and for a critical
// plan pass the survey's Design it read (`design <hash>`: designOf, the
// hash at 7 characters or longer, as with a commit's: readDesign). The one
// reader of the headers: review(), review-gate and agent-gate take them
// from it. Null
// when there's no file
// a header's `design <hash>`, the one pattern each reader of it uses
// (change review F16)
export const DESIGN = /\bdesign ([0-9a-f]{7,40})\b/;
export const passOf = (path) => {
  if (!existsSync(path)) return null;
  const head = readFileSync(path, "utf8").split("\n", 1)[0];
  const number = (pattern) => (pattern.test(head) ? Number(head.match(pattern)[1]) : null);
  return {
    head,
    sha: head.match(/ @ ([0-9a-f]{7,40}),/)?.[1] ?? null,
    // a recheck of a changed Design records it too (critical-reviewer.md)
    plan: /,\s*plan\b/.test(head) || DESIGN.test(head),
    round: number(/\bround (\d+)\b/),
    recheck: number(/\brecheck (\d+)\b/),
    pass: number(/\bpass (\d+)\b/),
    toRecheck: number(/\b(\d+) to recheck\b/),
    files: number(/\b(\d+) expected files?\b/),
    design: head.match(DESIGN)?.[1] ?? null,
  };
};

// the reviewer's read of the survey, before any code: once is enough
const planReview = (cwd, key) => {
  const path = stateFile(cwd, "plan-review", key);
  return existsSync(path) ? { path, ok: true, files: passOf(path).files } : { path, ok: false, reason: "missing" };
};

// the repo's worktrees, the main checkout first (as git lists them):
// prune-merged's, and review-gate's lookup of a branch's checkout
export const worktrees = (cwd) =>
  git(cwd, "worktree", "list", "--porcelain")
    .split("\n\n")
    .filter(Boolean)
    .map((block) => {
      const fields = Object.fromEntries(
        lines(block).map((line) => [line.split(" ")[0], line.slice(line.indexOf(" ") + 1)]),
      );
      return {
        path: fields.worktree,
        head: fields.HEAD,
        branch: fields.branch?.replace(/^refs\/heads\//, ""),
        skip: "bare" in fields || "prunable" in fields,
        locked: "locked" in fields,
      };
    });

// the checkout a file in a git dir's claude/ folder belongs to: the git
// dir's parent, or, for a linked worktree's, the folder its `gitdir` names
export const checkoutOf = (file) => {
  const gitDir = dirname(dirname(file));
  const link = join(gitDir, "gitdir");
  return dirname(existsSync(link) ? readFileSync(link, "utf8").trim() : gitDir);
};

// the build's size cap: 1.5x the survey's Expected files as the plan
// review recorded them, so a change that outgrows one reviewable PR stops
// while splitting it is cheap (2026-11-25: #508's tree, #561 at round 5).
// The count is read from the reviewer's header, so raising the survey's
// opens nothing: a redone survey gets a plan pass of its own (agent-gate).
// The docs a docs map lists aren't counted (docs.mjs): the doc curator's
// commits ride the builder's PR, and no plan counted them
const CAP = 1.5;
const pastCap = (cwd, work, plan, found, pending) => {
  if (!plan.files) return null;
  const cap = Math.ceil(plan.files * CAP);
  const top = topOf(cwd);
  const files = new Set([...changedFiles(cwd)].filter((rel) => !isDoc(top, rel)));
  // a write this can't read (`path` null) counts as one more file
  const rel = pending?.path && relative(top, pending.path);
  const adds = pending && (!pending.path || (!files.has(rel) && !isDoc(top, rel))) ? 1 : 0;
  if (files.size + adds <= cap) return null;
  return `${work.branch} is past ${CAP}x the ${plan.files} files its plan review counted (${files.size + adds} with this edit, against ${cap}; ${plan.path}). Split it: commit what's built as its own PR, put the rest in an issue it links, and end with a report that says so; or redo the survey (${found.path}) with a new Expected files and run the change-reviewer on it in plan mode again, as ${step("Build")} says`;
};

// A doc sweep (the dotfiles' docs/process.md; .dotfiles#61 Q3, Q4): the
// doc curator's weekly pass over a repo's docs, on a `doc-sweep-<date>`
// branch, takes a one-line survey and no plan review, as its PR gets one
// round-1 review; it holds only while every file the branch changes is a
// doc its docs map lists (docs.mjs), the pending edit's too
const docSweep = (cwd, work, pending) =>
  /^doc-sweep-/.test(work.branch) && !(pending && !pending.path) && onlyDocs(topOf(cwd), [...changedFiles(cwd)], pending?.path);

// whether a path from the checkout's top is a doc its docs map lists
const isDoc = (top, rel) => Boolean(mapAt(top) && entryOf(mapAt(top), rel));

// A dictated change (the change skill's rule): a config change the user
// dictated exactly skips the plan review and the review, held as tight as
// a gate can hold it. Its survey is one line, `dictated:` and the user's
// words in double quotes, found (whitespace aside) in a message the user
// typed: the transcript's `origin.kind: "human"` entries, never an
// agent's relay, a tool result or a task notification (a subagent's hook
// input carries the main session's transcript_path, seen live). It names
// one file, a Claude settings file, and that file is the whole change.
// Both sides parse as JSON, and every key path that differs (an array's
// entries by value) only makes Claude ask or refuse more: an allow rule
// removed, a deny or ask rule added, or the model or theme set (NARROWS);
// five at most, each named in the quote as a whole word (between spaces
// or quote marks, trailing punctuation aside: the rule itself, the
// value), so a bare `Bash` inside `Bash(rm *)`, or `sonnet` inside
// `sonnet[1m]`, names nothing. Anything that widens what runs, and a
// plugin either way, takes the full flow: a rule change can only ask
// more, and a model or theme is set only to a value the quote names whole.
//
// What it can't hold: a quote cut from a sentence that negates it ("don't
// add …"), and the transcript itself, which sits outside any checkout, so
// no gate stops a write to it.
const NARROWS = [
  [/^permissions\.allow\[/, (was, is) => is === undefined],
  [/^permissions\.(?:deny|ask)\[/, (was) => was === undefined],
  [/^(?:model|theme)$/, (was, is) => is !== undefined],
];
const DICTATED_MOST = 5;

// text with its whitespace runs as one space
const flat = (text) => text.replace(/\s+/g, " ").trim();

// a JSON value's leaves as { path: value }, an array's entries by value
const leaves = (value, path = "", into = {}) => {
  if (Array.isArray(value)) for (const entry of value) into[`${path}[${JSON.stringify(entry)}]`] = true;
  else if (value && typeof value === "object")
    for (const [key, inner] of Object.entries(value)) leaves(inner, path ? `${path}.${key}` : key, into);
  else into[path] = JSON.stringify(value);
  return into;
};

// the transcript's entries in order, each as { said, asked }: `said` the
// text of a message the user typed (an `origin.kind: "human"` entry, never
// an agent's relay, a tool result or a task notification; a subagent's
// hook input carries the main session's transcript_path), `asked` the
// main session's own text, each with its whitespace runs as one space
const turnsOf = (transcript) =>
  lines(readFileSync(transcript, "utf8")).flatMap((line) => {
    try {
      const entry = JSON.parse(line);
      const content = entry.message?.content;
      const text = () => flat(typeof content === "string" ? content : (content ?? []).map((part) => (part.type === "text" ? part.text : "")).join(" "));
      if (entry.type === "user" && !entry.isMeta && entry.origin?.kind === "human") return [{ said: text() }];
      if (entry.type === "assistant" && !entry.isSidechain) return [{ asked: text() }];
      return [];
    } catch {
      return [];
    }
  });

// the messages the user typed in this session
export const userMessages = (transcript) => turnsOf(transcript).flatMap(({ said }) => (said === undefined ? [] : [said]));

// whether the user typed `quote` in this session
export const userTyped = (transcript, quote) => userMessages(transcript).some((text) => text.includes(flat(quote)));

// whether the user typed `words` in answer to `question`: a message of
// theirs holds the words, and the main session's text since their message
// before it holds the question
export const userAnswered = (transcript, words, question) => {
  let asked = "";
  for (const turn of turnsOf(transcript)) {
    if (turn.asked !== undefined) asked += ` ${turn.asked}`;
    else if (turn.said.includes(flat(words)) && asked.includes(flat(question))) return true;
    else asked = "";
  }
  return false;
};

// the user outranks the reviewer: a case put to them closes by their
// ruling (RULING_FORM, at the start of `line`), from a message they typed
// in this session: their words alone at 8 characters or more (userTyped,
// as a dictated survey's quote is), or at any length beside the question
// they answer (userAnswered: a "Yep" to a precise question had to be said
// again in more words, 3ff638d9, L250). The author's word alone ended a
// `[recheck]` finding with no fix and no reader (review-gate's round 1
// F30). Every turn-down and doc that asks for a ruling quotes this form
export const RULED = "ruled by the user";
export const RULING_FORM =
  '`ruled by the user: "<their words>"`, as they typed them (8 characters or more), or at any length `ruled by the user: "<their words>" to "<the question they answered>"`, the question as the main session wrote it before their answer';
// a ruling's words and the question they answer, if it names one (it runs
// to the line's last `"`, so it may quote too); null for no ruling, short
// words with no question, or a question under 8 characters
export const rulingOf = (ruling) => {
  const [, words, question] = ruling.match(/^ruled by the user:\s*"([^"]+)"(?:\s+to\s+"(.+)")?/) ?? [];
  if (!words || (question === undefined ? words.length < 8 : flat(question).length < 8)) return null;
  return { words, question };
};
export const userRuled = (line, transcript) => {
  const ruling = rulingOf(line);
  try {
    return Boolean(ruling && transcript && (ruling.question === undefined ? userTyped(transcript, ruling.words) : userAnswered(transcript, ruling.words, ruling.question)));
  } catch {
    return false;
  }
};
// a line's ruling on finding `id`, from `ruled by the user` on: one that
// follows `id` with no other finding's id between them, else null. A
// survey answers its plan review on one line, and one ruling there closed
// every id the line named (round 1's F9)
export const rulingOn = (line, id) => line.match(new RegExp(`\\b${id}\\b(?:(?!\\b[FCU]\\d+\\b).)*?(${RULED}.*)$`))?.[1] ?? null;

// null when the survey isn't dictated; else { holds: true }, or { why }:
// the first limit the change is past. `pending` is the edit about to be
// made, { path, content }, if any; `path` null for a write this can't
// read (#89), which may be any file, and `content` undefined for a shell
// command's, whose result can't be read before it runs
export const dictatedHolds = (cwd, work, input, pending) => {
  const path = stateFile(cwd, "survey", work.key);
  if (!existsSync(path)) return null;
  const said = lines(readFileSync(path, "utf8")).filter((line) => line.trim());
  const quote = said.length === 1 && said[0].match(/\bdictated:.*?"([^"]{8,})"/)?.[1];
  if (!quote) return null;
  try {
    if (!input.transcript_path || !userTyped(input.transcript_path, quote))
      return { why: "its quote isn't in a message the user typed in this session (a relay or your own words don't count)" };
    const top = topOf(cwd);
    const named = [...new Set(said[0].split(/[\s,;()`'"<>]+/).filter((word) => /[/.]/.test(word) && existsSync(isAbsolute(word) ? word : join(top, word))))];
    if (named.length !== 1) return { why: "it doesn't name exactly one file" };
    const file = isAbsolute(named[0]) ? named[0].slice(top.length + 1) : named[0];
    if (!/(?:^|\/)\.claude\/settings(?:\.local)?\.json$/.test(file)) return { why: `${file} isn't a Claude settings file` };
    if (pending && !pending.path) return { why: `${pending.why ?? "a write this can't read"}, so it may write past ${file}: change ${file} with Edit to keep it dictated` };
    const changed = changedFiles(cwd);
    if (pending) changed.add((existsSync(pending.path) ? realpathSync(pending.path) : resolve(pending.path)).slice(top.length + 1));
    if ([...changed].some((one) => one !== file)) return { why: `the change goes past ${file}` };
    if (pending && pending.content === undefined) return { why: `a command's change to ${file} can't be read before it runs: change it with Edit to keep it dictated` };
    let before = {};
    try {
      before = JSON.parse(git(top, "show", `${base(top)}:${file}`));
    } catch (error) {
      if (lines(git(top, "ls-tree", "--name-only", base(top), "--", file)).length) throw error;
    }
    const after = JSON.parse(pending ? pending.content : readFileSync(join(top, file), "utf8"));
    const [old, now] = [leaves(before), leaves(after)];
    const differ = [...new Set([...Object.keys(old), ...Object.keys(now)])].filter((key) => old[key] !== now[key]);
    const wider = differ.find((key) => !NARROWS.some(([path, narrows]) => path.test(key) && narrows(old[key], now[key])));
    if (wider)
      return { why: `it changes \`${wider}\`: only an allow rule removed, a deny or ask rule added, or the model or theme set may be dictated` };
    if (differ.length > DICTATED_MOST) return { why: `it changes ${differ.length} entries, more than ${DICTATED_MOST}` };
    // each entry's own text (an array's entry, a value), as a whole token
    const spoken = flat(quote);
    const unnamed = differ.find((key) => {
      const entry = key.match(/\[(.*)\]$/)?.[1];
      const text = flat(String(entry ? JSON.parse(entry) : JSON.parse(now[key])));
      return !new RegExp(String.raw`(?<=^|[\s"'\x60])` + text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + String.raw`(?=[,;.!?)]*(?:$|[\s"'\x60]))`).test(spoken);
    });
    if (unnamed) return { why: `the user's quote doesn't name \`${unnamed}\`'s entry` };
    return { holds: true };
  } catch {
    return { why: "its file or its base doesn't read as JSON" };
  }
};

// what an edit waits for, in this order: the survey; its plan review
// (unless the change is dictated and holds); the user's ruling on each
// finding marked theirs (userCallsMissing, L208); at stakes, the critical
// plan pass of the Design as it is now (designMissing, L210); when the
// survey's Seen by names a reader, the design's UX review
// (designReviewMissing, L226); and the build's size cap (pastCap). `missing` says the first one not done yet.
// On main in a checkout whose origin is on GitHub no survey is enough: a
// change there reaches main by PR (`branchFirst`), and edits made on main
// would leave the checkout diverged from it. A file git ignores there reaches
// no commit or PR, so its edit keeps the session's survey, or a dictated one:
// `.claude/settings.local.json` is ignored in every checkout by the global git
// ignore home.nix sets (`programs.git.ignores`, written to ~/.config/git/ignore)
export const beforeEdit = (cwd, work, input = {}, pending = null) => {
  const github = DEFAULT_BRANCHES.includes(work.branch) && !(pending?.path && ignored(cwd, pending.path)) && githubOrigin(cwd);
  if (github)
    return {
      survey: { ok: false },
      branchFirst: true,
      missing: `branch first: ${work.branch} takes no edits in a checkout whose origin is on GitHub (${github.owner}/${github.name}), where a change reaches ${work.branch} by PR; make a worktree off origin/${work.branch} (\`git worktree add -b <name> <path> origin/${work.branch}\`), work there, and open a PR from it, as the \`change\` skill says`,
    };
  const found = survey(cwd, work.key);
  if (!found.ok)
    return {
      survey: found,
      missing: found.fix
        ? `the survey for ${work.branch} (${found.path}) names no file by its path from the top of the checkout (${found.fix}): name each file it touches so`
        : `there is no survey for ${work.branch}: load the \`change\` skill and write its survey to ${found.path}`,
    };
  const plan = planReview(cwd, work.key);
  if (!plan.ok && docSweep(cwd, work, pending)) return { survey: found, missing: null };
  const waits = () => userCallsMissing(cwd, work, found, input) ?? designMissing(cwd, work) ?? designReviewMissing(cwd, work) ?? pastCap(cwd, work, plan, found, pending);
  if (!plan.ok) {
    const dictated = dictatedHolds(cwd, work, input, pending);
    if (dictated?.holds) return { survey: found, missing: null };
    return {
      survey: found,
      dictated: Boolean(dictated),
      missing: dictated
        ? `the survey for ${work.branch} is dictated, but ${dictated.why}. A dictated change is one Claude settings file the user named, that only makes Claude ask or refuse more, or sets the model or theme to a value the user named, each entry in the user's words; anything wider gets the full flow: a full survey (${found.path}) and its plan review (the change-reviewer agent in plan mode, output ${plan.path})`
        : `the survey for ${work.branch} has no plan review: run the change-reviewer agent on it in plan mode, as ${step("Plan review")} says, with survey ${found.path} and output ${plan.path}`,
    };
  }
  return { survey: found, missing: waits() };
};

// A call only the user makes (L208; empire-cleaning #599, where ~8M of
// 21M went on two stand-ins for answers the user then dropped): a finding
// whose first line the plan or critical review marks `[the user's]` holds
// the build until the user rules on it, in words they typed in this
// session (userRuled): a line of the survey, or of the review's own for
// it, carries a ruling (RULING_FORM) after its id (rulingOn).
// A ruling checked so is kept, its words' hash by review and id, in a
// state file beside the survey (`rulings-<key>.md`), so a later session
// takes the same words without the user saying them again (round 1's
// F14: only this session's transcript is read, and searching every
// session's, 4.2G here, won't fit a hook's 10 s); new words are checked
// again. The file goes with the worktree's git dir, as the survey does.
// The ids still open in each review, by path
export const USERS = "[the user's]";
export const userCallsOpen = (cwd, key, transcript) => {
  const surveyPath = stateFile(cwd, "survey", key);
  const survey = existsSync(surveyPath) ? lines(readFileSync(surveyPath, "utf8")) : [];
  const keptPath = stateFile(cwd, "rulings", key);
  let kept = {};
  try {
    kept = JSON.parse(readFileSync(keptPath, "utf8"));
  } catch {}
  const before = JSON.stringify(kept);
  const ruled = (kind, id) => (line) => {
    const ruling = rulingOn(line, id) ?? "";
    const said = rulingOf(ruling);
    if (!said) return false;
    const hash = createHash("sha1")
      .update(said.question === undefined ? flat(said.words) : `${flat(said.words)}\0${flat(said.question)}`)
      .digest("hex")
      .slice(0, 12);
    if (kept[`${kind} ${id}`] === hash) return true;
    if (!userRuled(ruling, transcript)) return false;
    kept[`${kind} ${id}`] = hash;
    return true;
  };
  const open = [
    ["plan-review", "F"],
    ["critical-review", "C"],
  ].flatMap(([kind, letter]) => {
    const path = stateFile(cwd, kind, key);
    if (!existsSync(path)) return [];
    const text = readFileSync(path, "utf8");
    const ids = idsOf(text, letter).filter(
      (id) =>
        tagsOf(findingLine(text, id), id).tags.includes(USERS) &&
        !findingLines(text, id).some(ruled(kind, id)) &&
        !survey.some(ruled(kind, id)),
    );
    // the ids the survey holds a ruling on that no check here took: words
    // typed in a session before rulings were kept, or changed since
    const unheard = ids.filter((id) => survey.some((line) => rulingOf(rulingOn(line, id) ?? "")));
    return ids.length ? [{ path, ids, unheard }] : [];
  });
  try {
    if (JSON.stringify(kept) !== before) writeFileSync(keptPath, JSON.stringify(kept));
  } catch {}
  return open;
};
const userCallsMissing = (cwd, work, found, input) => {
  const open = userCallsOpen(cwd, work.key, input.transcript_path);
  if (!open.length) return null;
  const named = open.map(({ path, ids }) => `${ids.join(", ")} in ${path}`).join("; ");
  const unheard = open.flatMap(({ unheard }) => unheard);
  if (unheard.length)
    return `the survey (${found.path}) holds a ruling on ${unheard.join(", ")}, marked \`${USERS}\`, in words the user typed in no message of this session, nor of the one where it was first checked: the user says those words again here, as they typed them, and the edit goes through. If they were never the user's words, end your phase and report each call with what each answer would do`;
  return `the user rules on ${named}, each marked \`${USERS}\`: a call only they make, and work built on a guess at it is work their answer can undo (empire-cleaning #599). End your phase now and report each call with what each answer would do, a call on words a person reads with each answer drawn in each state the path map holds (the \`ui\` skill's edges: one, several, capped, none; L246); the main session asks the user. Once they've answered, the survey (${found.path}) gets a line naming each id with ${RULING_FORM}`;
};

// The Design a critical plan pass read (L210; empire-cleaning #601, where
// a fix redesigned money code that no one read again until it was built):
// the survey's `Design:` block, each run of whitespace one space, as the
// first 7 hex of its sha1. The plan pass records it in its header
// (`design <hash>`), so a Design changed after it is read again: agent-gate
// lets one more plan pass through for it, and the edit gate waits for that
// pass while the survey is at stakes (designOwed). The wait ends when the
// pass's file is written, not when its call starts, so a call turned down
// or cut short spends nothing; a diff pass's header ends it, the build
// being past the plan. A plan header naming no design was written before
// L210 and can't show what it read, so it owes nothing: on 2026-12-04 one
// such pass (empire-cleaning's money-lint) would have held a build running
// then for a pass with no change shown. reviewer-gate turns down a plan
// header without one since (round 1's F10), so this ends once prune-merged
// removes the worktrees, and their git dirs, of the reviews written before
export const designOf = (survey) => {
  const block = survey.match(/^Design:[^\n]*(?:\n(?:[ \t][^\n]*|))*/m)?.[0] ?? "";
  return createHash("sha1").update(flat(block)).digest("hex").slice(0, 7);
};
// whether a plan pass read this Design (designOf), its hash written at any
// length from 7 (critical review, polish)
export const readDesign = (pass, design) => pass?.design?.startsWith(design) ?? false;
export const designOwed = (cwd, key) => {
  const surveyPath = stateFile(cwd, "survey", key);
  if (!existsSync(surveyPath) || !atStakes(cwd, { key })) return null;
  const design = designOf(readFileSync(surveyPath, "utf8"));
  const path = stateFile(cwd, "critical-review", key);
  const pass = passOf(path);
  if (!pass) return { path, design, why: "it has no plan pass yet" };
  if (!pass.plan || !pass.design || readDesign(pass, design)) return null;
  return { path, design, why: `its plan pass read design ${pass.design}, and the survey's Design has changed since` };
};
const designMissing = (cwd, work) => {
  const owed = designOwed(cwd, work.key);
  if (!owed) return null;
  return `the critical-reviewer reads the survey's Design (design ${owed.design}), as its Stakes isn't \`none\`: ${owed.why}. Run it in plan mode, as ${step("Plan review")} says, with \`design ${owed.design}\` in its prompt and its output ${owed.path}`;
};

// A change a person sees waits for its design review (L226; the `change`
// skill's Design review; #80, whose status line was settled from its
// after-shots, ~50% of its cost): the survey's `Seen by:` names who reads
// what it changes, or `none`. While it names a reader and the design
// review's file (`ux-review-design-<key>.md`) isn't written, an edit is
// turned down; files in the git dir (a path map) aren't edits here
// (survey-gate). A survey with no such line, written before L226 or
// dictated, owes none. Whether `none` is true is the change-reviewer's
// hunt, against `seen()`
export const seenBy = (text) => {
  const reader = fieldOf(text, "Seen by");
  return reader === undefined || /^none\b/.test(reader) ? null : reader;
};
// A change whose reader reads a script's output (`Seen by: printed: …`)
// has one UX loop (L248; .dotfiles#80's churn rows, built with no design
// read): its design review's samples are printed by code, and its after
// review is a later pass of that same file, reading the real output. Its
// UX review's kind is `ux-review-design`; every other change's after-shots
// review is `ux-review`
export const printed = (text) => /^printed:/.test(seenBy(text) ?? "");
export const uxReviewKind = (cwd, key) => {
  const survey = stateFile(cwd, "survey", key);
  return existsSync(survey) && printed(readFileSync(survey, "utf8")) ? "ux-review-design" : "ux-review";
};
const designReviewMissing = (cwd, work) => {
  const path = stateFile(cwd, "survey", work.key);
  const reader = existsSync(path) && seenBy(readFileSync(path, "utf8"));
  const review = stateFile(cwd, "ux-review-design", work.key);
  if (!reader || existsSync(review)) return null;
  return `the survey for ${work.branch} says a person sees this change (Seen by: ${reader}), and its design review isn't written: run the ux-reviewer on the design before its code, as ${step("Design review")} says, its output ${review}. If no person sees it, the survey says \`Seen by: none\``;
};

// how a comment line starts: `#` in HASH files, `//` in SLASHES files;
// C_STYLE files also have block comments, from a line starting `/*` to
// one ending in its first `*/`. A shebang, a `///` directive or a pragma
// on the PRAGMA list (it changes what a tool checks; any `@` tag counts as
// one) is never a comment line here; a directive missing from the list
// is. The reader knows nothing of strings, so a comment-like line inside a
// multi-line string counts as a comment.
const HASH = /\.(sh|bash|zsh|nix|py|ya?ml|toml)$/;
const SLASHES = /\.(m?js|cjs|jsx|tsx?)$/;
const C_STYLE = /\.(m?js|cjs|jsx|tsx?|css)$/;
const PRAGMA =
  /^#!|^\/\/\/\s*<|@|-\*-|^\/\*\s*(?:globals?|exported)\s|eslint-|tslint:|prettier-ignore|biome-ignore|c8 ignore|v8 ignore|istanbul ignore|noqa|type:|mypy:|pyright:|pragma:|pylint:|shellcheck|fmt:/;

// reads one side of a file line by line, following its block comments,
// and says whether each line is a comment line
const commentReader = (file) => {
  let inBlock = false;
  return (line) => {
    if (inBlock || (C_STYLE.test(file) && line.startsWith("/*"))) {
      const close = line.indexOf("*/");
      inBlock = close < 0;
      return close < 0 || close === line.length - 2;
    }
    return HASH.test(file) ? line.startsWith("#") : SLASHES.test(file) && line.startsWith("//");
  };
};

// whether every line changed from `from` to `to` is blank or a comment
// line, each in a file whose comments these know; a new, deleted or
// renamed file, a submodule, a mode change, or any other kind of file
// isn't. Both diffs are plumbing (diff-tree, run from the top of the
// checkout), which skips most diff config: relative paths, colour,
// external drivers and textconv never apply, though suppressBlankEmpty
// still does (see below).
const commentOnly = (cwd, from, to) => {
  try {
    const top = topOf(cwd);
    const diffOf = (...args) => git(top, "diff-tree", "-r", "--ignore-submodules=none", ...args);
    return lines(diffOf("--name-status", "--no-renames", from, to)).every((entry) => {
      const [status, file] = entry.split("\t");
      if (status !== "M" || !(HASH.test(file) || C_STYLE.test(file))) return false;
      // the whole file as context, so each side's block comments are
      // followed; a file .gitattributes marks binary has no hunk
      const diff = diffOf("-p", "--unified=100000000", from, to, "--", file);
      const hunk = diff.search(/^@@/m);
      if (hunk < 0 || /^(?:old|new) mode /m.test(diff)) return false;
      const read = { "-": commentReader(file), "+": commentReader(file) };
      return diff
        .slice(hunk)
        .split("\n")
        .slice(1)
        .every((raw) => {
          const mark = raw[0] ?? " "; // diff.suppressBlankEmpty drops a blank context line's space
          if (mark === "\\") return true; // "\ No newline at end of file"
          const line = raw.slice(1).trim();
          if (mark === " ") {
            read["-"](line);
            read["+"](line);
            return true;
          }
          return read[mark](line) ? !PRAGMA.test(line) : !line;
        });
    });
  } catch {
    return false;
  }
};

// the branch's own commits after `sha`, or all of them when `sha` is
// none of its own (a rebase moved it off): what HEAD reaches that neither
// `sha` nor the base does, so main's commits, merged in, aren't among them
// (they listed after a merge of main, 2026-11-26: PR 57's four on
// doc-lookups). A merge counts only for its own edits, a conflict's
// resolution (`diff-tree --cc` shows nothing of a clean one), which no
// pass has read
const ownSince = (cwd, sha) => {
  const on = onBranch(cwd, sha);
  const commits = lines(git(cwd, "rev-list", "--parents", "HEAD", `^${base(cwd)}`, ...(on ? [`^${sha}`] : [])));
  const own = commits
    .map((line) => line.split(" "))
    .filter(([one, ...parents]) => parents.length < 2 || git(cwd, "diff-tree", "--cc", "--no-commit-id", one) !== "")
    .map(([one, parent]) => ({ sha: one, parent }));
  return { on, own };
};

// whether a review of `sha` still reads HEAD: it is HEAD, or the
// branch's own commits since change only comment lines (any change when
// `sha` is no commit of its own, from `sha` to HEAD)
export const stillHead = (cwd, sha) => {
  if (headSha(cwd).startsWith(sha)) return true;
  const { on, own } = ownSince(cwd, sha);
  return on ? own.every((one) => commentOnly(cwd, one.parent, one.sha)) : commentOnly(cwd, sha, "HEAD");
};

// the commits a review of `sha` hasn't read: each of the branch's own
// since it (ownSince) whose subject names none of `fixes`, by default any
// finding (`F<n>`, `C<n>`, `U<n>`) or `CI` in parentheses (`(knip, CI)`),
// or every one of them once a rebase moves `sha` off it. Review-gate holds
// the PR in draft on them, and agent-gate lets the change-reviewer read
// them: new work, a first look's, not a recheck (round 1 F29). The subject
// alone, as a fix names its ids there ("Fix: … (U4)") and new work can
// cite findings in passing in its body: empire-cleaning #593's 120976a1,
// 17 files of new work after round 1, cited F7, F9 and F10 there and got
// no review. A bare CI is a subject's topic ("Change: CI's Docs check …").
// FIXES is what a subject names it fixes (steps.mjs reads a commit's answers by it)
// A subject naming only `polish`, ids of a later pass's `[polish]`
// (polishIds), is unread too: that finding needs no fix, so a commit
// for it is new work, as empire-cleaning #604's d3f95402 merged rule
// logic no reviewer read (L244)
export const FIXES = /\b[FCU]\d+\b|\([^)]*\bCI\b[^)]*\)/;
export const unreadSince = (cwd, sha, fixes = FIXES, polish = []) => {
  const { on, own } = ownSince(cwd, sha);
  const onlyPolish = (subject) => {
    const ids = subject.match(/\b[FCU]\d+\b/g) ?? [];
    return ids.length > 0 && ids.every((id) => polish.includes(id)) && !/\([^)]*\bCI\b[^)]*\)/.test(subject);
  };
  return own
    .map((one) => one.sha)
    .filter((one) => {
      if (!on) return true;
      const subject = git(cwd, "log", "-1", "--format=%s", one);
      return !fixes.test(subject) || onlyPolish(subject);
    });
};

// the ids a review file marks `[polish]` when it's a later pass's (its
// header's `recheck <n>` or `pass <n>`; the first look's polish is
// fixed): unreadSince's `polish`. None for a missing file
export const polishIds = (path) => {
  const pass = passOf(path);
  if (!pass?.recheck && !pass?.pass) return [];
  const text = readFileSync(path, "utf8");
  return ["F", "C", "U"]
    .flatMap((letter) => idsOf(text, letter))
    .filter((id) => findingLines(text, id).some((line) => tagsOf(line, id).tags.includes("[polish]")));
};

// whether a file changes what a person sees: one a page is drawn from
// (its markup, styles), or source with a folder or a name for screens or
// their words, as a server message or an email's text lives in .ts
// (empire-cleaning's screens/portal/whats-next.ts, messages/quotes.ts,
// features/bills/emails.ts). Not a test, story or shot spec. Of
// empire-cleaning's commits since 2026-11-10 beyond tests and docs, 459
// change a drawn file, 48 more only such words, and 623 only logic, which
// opens no pass (round 1 F5)
const DRAWN = /\.(tsx|jsx|vue|svelte|astro|html|css|scss|sass|less|mdx)$/;
const WORDS = /(^|\/)(screens?|pages?|components?|views?|layouts?|messages?|emails?|words|labels|copy|i18n|locales?)(\/|\.[cm]?[jt]s$)/;
const UNSEEN = /(^|\/)(e2e|tests?|__tests__)\/|\.(test|spec|stories|shots)\.[^/]+$/;
export const seen = (file) => !UNSEEN.test(file) && (DRAWN.test(file) || (/\.[cm]?[jt]s$/.test(file) && WORDS.test(file)));

// the commits a UX review of the shots at `sha` hasn't seen: those of
// unreadSince's whose subject names no `U<n>` (a UX fix is a recheck, read only
// while one is owed) and change more than comments in a file a person
// sees. Each is a new screen state, a first look's (signal 656c8229:
// empire-cleaning #561 and #508 changed screens after a pass owing none)
export const unseenScreens = (cwd, sha) =>
  unreadSince(cwd, sha, /\bU\d+\b/).filter(
    (one) =>
      !commentOnly(cwd, `${one}^`, one) &&
      lines(git(cwd, "diff-tree", "-r", "--cc", "--name-only", "--no-commit-id", one)).some(seen),
  );

// the reviewer's read of the diff: a valid header ("… @ <sha>, round 1 |
// recheck <n>, <r> to recheck"), of a commit on the branch. What else a PR
// needs before it leaves draft (no fix owed a recheck, every commit since
// naming in its subject what it fixes) is review-gate's notReady, which reads the other
// reviews too. A dictated change that holds (dictatedHolds) has no review,
// and passes with no findings.
export const review = (cwd, work, input = {}) => {
  const path = stateFile(cwd, "review", work.key);
  if (!existsSync(path)) {
    const dictated = dictatedHolds(cwd, work, input, null);
    if (dictated?.holds) return { path, ok: true, ids: [], text: "" };
    return { path, ok: false, reason: dictated ? `missing: its survey is dictated, but ${dictated.why}, so it takes the full flow` : "missing" };
  }
  const text = readFileSync(path, "utf8");
  const { head, sha, round, recheck, toRecheck } = passOf(path);
  if (!/^# Change review:/.test(head) || !sha || (round === null && recheck === null) || toRecheck === null)
    return {
      path,
      ok: false,
      reason:
        "its header has no commit, pass and count: its first line reads `# Change review: <branch> @ <short sha>, <round 1 | recheck <n>>, <r> to recheck`",
    };
  if (!onBranch(cwd, sha)) return { path, ok: false, reason: `it reviewed ${sha}, no commit on this branch` };
  // the review (each replaces the last) lists every finding of the change,
  // each with the reviewer's word on it
  return { path, ok: true, ids: idsOf(text, "F"), text, sha, toRecheck };
};

// a review's findings by their letter (F, U, C, P), each id once: a line
// that starts with it (or `- ` and it) is that finding's, but for one
// that opens with its possessive, a note on it (`- F20's reach: … → …`,
// whose → --closings read as the finding's closing, 2026-12-07)
const OWN = "\\b(?!['’])";
export const idsOf = (text, letter) => [...new Set([...text.matchAll(new RegExp(`^(?:- )?(${letter}\\d+)${OWN}`, "gm"))].map((id) => id[1]))];
// the lines of a review's `text` that are finding `id`'s, and its first
export const findingLines = (text, id) => lines(text).filter((line) => new RegExp(`^(?:- )?${id}${OWN}`).test(line));
export const findingLine = (text, id) => findingLines(text, id)[0] ?? "";
// a finding's `line` split at its tags, the ones that open it after its
// id (`[recheck]`, `[polish]`, `[the user's]`), from the words after
// them, so a tag counts only where it's set, not quoted in its words
// (recheck 1 F18, recheck 2 F20)
export const tagsOf = (line, id) => {
  const opening = line.match(new RegExp(`^(?:- )?${id}\\.?\\s*((?:\\[[^\\]]*\\]\\s*)*)`));
  return { tags: opening?.[1] ?? "", words: opening ? line.slice(opening[0].length) : line };
};

// where a line's closing begins: its last → outside a `code` span, or -1
// (a review that quotes `→ open:` in its word isn't saying open; recheck 2
// F18's own line). A backtick opens a span only with a closer after it,
// as Markdown pairs them: a stray one, or one a cut left alone, is plain
// text (recheck 3 F21)
export const arrowAt = (line) => {
  const chars = [...line];
  let at = -1;
  let code = false;
  for (const [i, char] of chars.entries()) {
    if (char === "`" && (code || chars.indexOf("`", i + 1) >= 0)) code = !code;
    else if (char === "→" && !code) at = i;
  }
  return at;
};
export const closingOf = (line) => [...line].slice(arrowAt(line) + 1).join("").trim();

// The words a finding's closing opens with: one list (L236). A reviewer
// writes one of them first, and that word covers the whole finding (one
// with parts takes the word of a part that still holds it), as
// reviewer-gate holds a review to when it's written; so review-gate reads
// only that word. A reader of free closings cost .dotfiles#85 four
// rechecks (~1.7M of 8.0M), each fix to its reading making a new bug.
// FIXED: a commit on the branch, a UX review's shot, the survey, or off
// the branch; STANDS: the finding still holds; REVIEWERS: the reviewer's
// own word, or the user's ruling; POLISH: a PR body's, for a later pass's
// `[polish]`
export const FIXED = /^fixed (?:in (?:the survey\b|[0-9a-f]{7,40}\b)|elsewhere\b|\()/;
export const STANDS = /^(?:open|reopened|held)\b/;
export const REVIEWERS = /^(?:conceded|turned down|ruled by the user)\b/;
export const POLISH = /^(?:listed\b|filed in #\d+\b)/;
export const CLOSINGS =
  "`fixed in <sha>`, `fixed (<shot>)` (a UX review's), `fixed in the survey`, `fixed elsewhere: <where>`, `open: <why>`, `reopened: <how>`, `held: <why>`, `conceded: <why>`, `turned down: <reason>` or `ruled by the user: <ruling>`, and in a PR body, for a later pass's `[polish]`, `listed` or `filed in #<n>`";
export const listedClosing = (closing) => [FIXED, STANDS, REVIEWERS, POLISH].some((word) => word.test(closing));
// the lines of a review's Previous findings whose closing doesn't open
// with a listed word, a finding's line with no → among them
export const unlistedClosings = (text) => {
  const at = String(text ?? "").search(/^## Previous findings\b/m);
  if (at < 0) return [];
  const section = lines(text.slice(at)).slice(1);
  const end = section.findIndex((line) => /^## /.test(line));
  return section
    .slice(0, end < 0 ? undefined : end)
    .filter((line) => /^- [A-Z]\d+\b/.test(line) && !(arrowAt(line) >= 0 && listedClosing(closingOf(line))));
};

// whether `sha` names a commit the branch adds to its base
export const onBranch = (cwd, sha) => {
  try {
    const full = git(cwd, "rev-parse", "--verify", "--quiet", `${sha}^{commit}`);
    return lines(git(cwd, "rev-list", `${base(cwd)}..HEAD`)).includes(full);
  } catch {
    return false;
  }
};

// origin's default branch, the first of these refs that names a commit;
// null with no origin
const originDefault = (cwd) => {
  for (const ref of ["origin/HEAD", ...DEFAULT_BRANCHES.map((branch) => `origin/${branch}`)]) {
    try {
      git(cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
      return ref;
    } catch {}
  }
  return null;
};

// where HEAD meets origin's default branch, as a full sha; null with no
// origin
export const originBase = (cwd) => {
  const main = originDefault(cwd);
  try {
    return main && git(cwd, "merge-base", "HEAD", main);
  } catch {
    return null;
  }
};

// a branch stacked on another open one: the closest branch on origin that
// HEAD contains and the default branch doesn't, leaving out the branch's
// own name (L221: a stacked branch was measured from main, so its gates read
// the branch below's commits as its own), as { name, sha }; null when
// there's none. Its PR merges into that branch (review-gate's createGate
// and mergeGate), so what merges is what its gates read
export const stackedOn = (cwd) => {
  const main = originDefault(cwd);
  if (!main) return null;
  try {
    const own = `refs/remotes/origin/${branchOf(cwd)}`;
    const below = lines(
      git(cwd, "for-each-ref", "--merged", "HEAD", "--no-merged", main, "--format=%(refname)", "refs/remotes/origin"),
    ).filter((ref) => ref !== own && ref !== "refs/remotes/origin/HEAD");
    let best = null;
    for (const ref of below) {
      const ahead = Number(git(cwd, "rev-list", "--count", `${ref}..HEAD`));
      if (!best || ahead < best.ahead) best = { ref, ahead };
    }
    return best && { name: best.ref.replace(/^refs\/remotes\/origin\//, ""), sha: git(cwd, "rev-parse", best.ref) };
  } catch {
    return null;
  }
};

// what the branch is measured against: where it left the branch below it on
// origin, or the default branch
export const base = (cwd) => {
  const found = stackedOn(cwd)?.sha ?? originBase(cwd);
  if (found) return found;
  for (const ref of DEFAULT_BRANCHES) {
    try {
      return git(cwd, "merge-base", "HEAD", ref);
    } catch {}
  }
  return "HEAD";
};

// files the branch changes against its base, untracked ones included,
// across the whole checkout wherever `cwd` sits in it
export const changedFiles = (cwd) => {
  const top = topOf(cwd);
  return new Set([
    ...lines(git(top, "diff", "--no-relative", "--name-only", base(top))),
    ...lines(git(top, "ls-files", "--others", "--exclude-standard")),
  ]);
};

// whether `path` sits in the git dir (where the survey and review live)
export const inGitDir = (cwd, path) =>
  [
    git(cwd, "rev-parse", "--path-format=absolute", "--git-dir"),
    git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  ].some((dir) => path.startsWith(dir + "/"));

// a subagent's own scratch folder, in the session's scratchpad (Claude
// Code's `scratchpad_dir`): null for the main session, or with no
// scratchpad
export const ownScratch = ({ agent_id: agent, scratchpad_dir: root }) => (agent && root ? join(root, "agents", agent) : null);

// whether `path` is `dir` or inside it
export const inside = (path, dir) => path === dir || path.startsWith(dir + "/");
