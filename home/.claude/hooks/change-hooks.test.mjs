// The change hooks' cases (CristianCrane/.dotfiles#10): the gates'
// (survey-gate, review-gate, agent-gate, process-gate, scratch-gate,
// doc-gate, reviewer-gate), each fed to the hook as Claude Code runs it (`node
// <hook>.mjs`, the tool call's JSON on stdin, with the input fields
// MORE_INPUT adds, in a scratch repo), and below them plain tests of
// scratch-gate at a subagent's start, reviewer-gate's other callers, the curator, the ux-reviewer and the critical-reviewer, capture (the process layer's inbox), user-words (the inbox's words for a ux-reviewer), the
// survey gate on main (branch first where origin is on GitHub),
// review-gate's merge rule, a dictated settings change, a prototype branch, lib's cwdFor and
// substitutions, the
// scripts' flags, prune-merged (the SessionStart hook that removes merged
// work), red-checks (the SessionStart hook that names what is red),
// catch-up (the SessionStart hook that fast-forwards ~/.dotfiles),
// usage (the ledger of tokens spent, its reports, and the
// SessionStart check that the weekly review is due), steps (one agent's
// profile from its transcript), main-session (the
// main session's SessionStart message), skills-back (what a compaction
// lost of the skills loaded), pr-conflict (the note that a PR
// conflicting with its base runs no CI), settings-format, docs (CI's
// docs check and the curator's lint), and the repo's .githooks (pre-commit, which runs settings-format, and post-commit). Run
// from the repo root:
//
//   node --test 'home/.claude/hooks/*.test.mjs'
//
// (quoted, so node expands the glob: Node 24 runs a bare directory as one
// failing file). The hooks are this file's neighbours, never ~/.claude's,
// so a copy of it in a checkout of an older commit tests that commit's
// hooks.
//
// A gate's case is a row: [state, command, expected]. The command (for
// scratch-gate, a path to Write or a shell command) is what TOOL_INPUT
// makes the tool call from; its <body>, <repo>, <outside> and <own> stand
// for the state's paths, run from the state's `cwd` when it has one. Expected is THROUGH or the gist of the
// turn-down, so a case held for one reason can't pass for another. Every
// state with a through row has a row it holds too (a test below checks),
// so a hook that fails silently (lib's `hook()` swallows errors) can't
// pass a through case.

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
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as lib from "./lib.mjs";
import { cwdFor, lines, stateFile, substitutions, workOf } from "./lib.mjs";
import { expansions } from "./readers.mjs";
import { formatSettings } from "./settings-format.mjs";
import * as steps from "./steps.mjs";
import { cost } from "./usage.mjs";

const HOOKS = dirname(fileURLToPath(import.meta.url));
const BRANCH = "feature";

// git, here and in the hooks, reads none of the machine's config but its
// default excludes file, ~/.config/git/ignore (home.nix's
// `programs.git.ignores`), which GIT_CONFIG_GLOBAL doesn't replace; the
// F7 test sets its own core.excludesFile over it. (A GIT_CONFIG_COUNT entry
// hiding it would outrank that repo config too.)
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
  const dir = mkdtempSync(join(tmpdir(), "change-hooks-"));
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

// one of the change skill's files for BRANCH, where lib looks for it
const write = (repo, kind, text) => {
  const path = stateFile(repo, kind, BRANCH);
  writeFileSync(path, text);
  return path;
};

// a repo on BRANCH, one commit past main, with the change skill's files
// given: `review` writes one of HEAD (a string: its findings, after the
// header; `header` replaces the header's words after the sha), `ux` a UX
// review (it may take HEAD's short sha), `body` its text
// (`body` may take HEAD's full sha); `said`, a message the user typed, in
// the session's transcript
const scratchRepo = ({ review = false, header = "round 1, 0 to recheck", ux, body, said } = {}) => {
  const repo = scratchDir();
  git(repo, "init", "-qb", "main");
  commit(repo, "a.txt", "a\n");
  git(repo, "switch", "-qc", BRANCH);
  commit(repo, "b.txt", "b\n");
  const head = git(repo, "rev-parse", "--short", "HEAD");
  if (review)
    write(repo, "review", `# Change review: ${BRANCH} @ ${head}, ${header}\n${review === true ? "" : review}`);
  if (ux !== undefined) write(repo, "ux-review", typeof ux === "function" ? ux(head) : ux);
  if (typeof body === "function") body = body(git(repo, "rev-parse", "HEAD"));
  let transcript;
  if (said !== undefined) {
    transcript = join(scratchDir(), "t.jsonl");
    // a list is the session's turns: a string the user's, `{ asked }` the main session's
    const turn = (one) =>
      one.asked === undefined ? { type: "user", origin: { kind: "human" }, message: { role: "user", content: one } } : { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: one.asked }] } };
    writeFileSync(transcript, (Array.isArray(said) ? said : [said]).map((one) => `${JSON.stringify(turn(one))}\n`).join(""));
  }
  return { repo, transcript, body: body === undefined ? undefined : write(repo, "pr-body", body) };
};

// a survey at stakes, and the hash of its Design a critical plan pass
// records (L210)
const AT_STAKES = "Change: x\nStakes: money: a refund\nDesign:\n  1. refund through the provider\n  2. record it on the Bill\nExpected files: 1\n  b.txt\n";
const DESIGN = lib.designOf(AT_STAKES);

// a survey whose reader reads a script's output (L248)
const PRINTED = "Change: a.\nSeen by: printed: the user, reading usage.mjs --week\n";
const BEFORE = "**Before / after:**\n| Before | After |\n| --- | --- |\n| a | b |\n";
// a UX review of HEAD with no findings, for a body with Before / after
const CLEAN_UX = (head) => `# UX review: ${BRANCH} @ ${head}, first pass, 0 to recheck\n`;
// a UX review of HEAD, its second pass, with two findings: it saw U1's fix,
// and turned U2 down on the author's case
const CLOSED_UX = (head) =>
  `# UX review: ${BRANCH} @ ${head}, pass 2, 0 to recheck\n## Previous findings\n- U1 [recheck] a → fixed (b.png)\n- U2 [polish] b → turned down: the owner's call\n`;
// a UX review of HEAD, its first pass, with one finding to recheck
const OPEN_UX = (head) => `# UX review: ${BRANCH} @ ${head}, first pass, 1 to recheck\n## Findings\nU1. [recheck] a\n`;
// a PR body in the change skill's shape, its permalinks at `head`, with
// `change` as its Change section's lines; `parts` replaces a part's text,
// or leaves it out (null)
const prBody = (head, change = "- New: nothing\n", parts = {}) =>
  Object.values({
    problem: "**Problem:** a thing is wrong.\n",
    fix: "**Fix:** it's right now.\n",
    check: `**Check these:**\n${[1, 2, 3].map((n) => `- [b.txt](https://github.com/o/r/blob/${head}/b.txt#L${n}): why\n`).join("")}`,
    change: `<details><summary>Change</summary>\n\n## Change\n${change}\n</details>\n`,
    footer: "Generated with Claude Code\n",
    ...parts,
  })
    .filter((part) => part !== null)
    .join("\n");
const BODY = (head) => prBody(head);
// a commit of new work shaped like empire-cleaning #593's 120976a1: its
// subject names no finding, its body cites three in passing
const CITED_IN_BODY =
  "Change: one Long Island page in place of Nassau's and Suffolk's, linked from Why Empire and the footer\n\nIts search data serves the two counties (F10); its links keep to one line (F9). No redirects (F7).";
// main moves on by a commit (its `message` naming no finding unless
// given), and BRANCH merges it in, the merge itself writing `edit` into
// b.txt when given (a conflict's resolution, its own edit); the state
const mergedMain = (state, { edit, message = "c.txt" } = {}) => {
  git(state.repo, "switch", "-q", "main");
  writeFileSync(join(state.repo, "c.txt"), "c\n");
  git(state.repo, "add", "c.txt");
  git(state.repo, "commit", "-qm", message);
  git(state.repo, "switch", "-q", BRANCH);
  git(state.repo, "merge", "-q", "--no-ff", "--no-commit", "main");
  if (edit) {
    writeFileSync(join(state.repo, "b.txt"), edit);
    git(state.repo, "add", "b.txt");
  }
  git(state.repo, "commit", "-qm", "Merge main into feature");
  return state;
};

// a repo with a docs map (docs.mjs; .dotfiles#61), on `branch` off main,
// its docs and one file that's no doc committed on main; `files` replaces
// or adds a file (null leaves it out)
const DOC_MAP = "# Docs map\n\n- `docs/ux.md` (rule): the UX rules\n- `docs/adr/*.md` (decision): the decisions\n- `**/README.md`: each package's how-to\n";
const docsRepo = (branch = BRANCH, files = {}) => {
  const repo = scratchDir();
  git(repo, "init", "-qb", "main");
  const all = { "docs/map.md": DOC_MAP, "docs/ux.md": "- a rule\n", "docs/adr/0001-a.md": "# A\n", "README.md": "# r\n", "pkg/README.md": "# p\n", "pkg/a.ts": "a\n", ...files };
  for (const [file, text] of Object.entries(all)) {
    if (text === null) continue;
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "start");
  git(repo, "switch", "-qc", branch);
  return repo;
};
// the doc notes a builder leaves for the doc curator (the change skill's
// Build): one open, and one of each mark
const NOTE = (mark = "") => `- fact: e2e ports are leased per run.\n  evidence: tests/lease.ts\n  kind: rule\n  doc: docs/testing.md\n${mark}`;
const NOTES_OPEN = `${NOTE("  done: abc1234\n")}${NOTE()}`;
const NOTES_MARKED = `${NOTE("  done: abc1234\n")}${NOTE("  dropped: history, which git keeps\n")}`;
// the doc gate's turn-down of `rel`, written by `how`
const docHeld = (rel, how) =>
  new RegExp(`^${rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is a doc \\(${how}\\): in this repo only the doc-curator agent writes docs`);
// its turn-down of a write it can't read, for `why` (#89)
const docUnread = (why) =>
  new RegExp(`^This command is turned down: it may write files in \\S+, and this can't tell which: ${why.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\. In this repo only the doc-curator agent writes docs`);

// each state: the hook it feeds, and how its scratch repo is built
const STATES = {
  ready: ["review-gate", () => scratchRepo({ review: true, body: BODY })],
  // the branch's doc notes: one the doc curator hasn't marked, or each marked
  // (also the not-ready state the command-parsing rows below gate on)
  notesOpen: [
    "review-gate",
    () => {
      const state = scratchRepo({ review: true, body: BODY });
      write(state.repo, "doc-notes", NOTES_OPEN);
      return state;
    },
  ],
  notesMarked: [
    "review-gate",
    () => {
      const state = scratchRepo({ review: true, body: BODY });
      write(state.repo, "doc-notes", NOTES_MARKED);
      return state;
    },
  ],
  // a commit after the review's last pass that names no finding it fixes
  // (its message is its file's name)
  staleReview: [
    "review-gate",
    () => {
      const state = scratchRepo({ review: true, body: BODY });
      commit(state.repo, "late.md", "late\n");
      return state;
    },
  ],
  // a commit after the review's last pass, by its message: one naming F1
  // in its subject is a fix; new work whose body cites findings in
  // passing, as empire-cleaning #593's 120976a1 did, is still new work
  // (red at 15e73d1, which read the body)
  ...Object.fromEntries(
    Object.entries({ fixNamed: "Change: the stale line, F1", citedInBody: CITED_IN_BODY }).map(([name, message]) => [
      name,
      [
        "review-gate",
        () => {
          const state = scratchRepo({ review: true, body: BODY });
          writeFileSync(join(state.repo, "c.txt"), "c\n");
          git(state.repo, "add", ".");
          git(state.repo, "commit", "-qm", message);
          return state;
        },
      ],
    ]),
  ),
  // a commit whose subject names only a `[polish]` finding (L244): a later
  // pass's needs no fix, so its commit is new work no review has read
  // (empire-cleaning #604's d3f95402); the first look's polish is fixed
  // as any finding is, and a subject naming another id beside it is a fix
  ...Object.fromEntries(
    Object.entries({
      polishFixed: ["recheck 1, 0 to recheck", "Fix: the nit (F2)", "listed"],
      polishFirstLook: ["round 1, 0 to recheck", "Fix: the nit (F2)", "fixed in HEAD"],
      polishBeside: ["recheck 1, 0 to recheck", "Fix: the nit and the bug (F1 F2)", "listed"],
    }).map(([name, [header, message, closing]]) => [
      name,
      [
        "review-gate",
        () => {
          const state = scratchRepo({
            review: "## Findings\n- F1 [recheck] a bug → fixed\n- F2 [polish] a nit\n",
            header,
            body: (head) => prBody(head, `- Review: F1 a bug → fixed in HEAD\n- Review: F2 a nit → ${closing}\n`),
          });
          writeFileSync(join(state.repo, "c.txt"), "c\n");
          git(state.repo, "add", ".");
          git(state.repo, "commit", "-qm", message);
          const sha = git(state.repo, "rev-parse", "--short", "HEAD");
          writeFileSync(state.body, readFileSync(state.body, "utf8").replaceAll("fixed in HEAD", `fixed in ${sha}`));
          return state;
        },
      ],
    ]),
  ),
  // a survey whose Seen by names a reader, or none, and a body with no
  // Before / after (L245)
  ...Object.fromEntries(
    Object.entries({ seenNoBefore: "Seen by: Jen, on the Bill", seenNone: "Seen by: none" }).map(([name, line]) => [
      name,
      [
        "review-gate",
        () => {
          const state = scratchRepo({ review: true, body: BODY });
          write(state.repo, "survey", `Change: c.\n${line}\n`);
          return state;
        },
      ],
    ]),
  ),
  // printed text (L248): its UX review is its design file, ready once a
  // later pass reads the build (printedUnread: the build came after the
  // design's last pass; printedRead: a pass read it)
  ...Object.fromEntries(
    Object.entries({ printedUnread: "first pass", printedRead: "pass 2" }).map(([name, pass]) => [
      name,
      [
        "review-gate",
        () => {
          const state = scratchRepo();
          write(state.repo, "survey", "Change: c.\nSeen by: printed: the user, reading usage.mjs --week\n");
          const designed = git(state.repo, "rev-parse", "--short", "HEAD");
          commit(state.repo, "c.txt", "c\n");
          const head = git(state.repo, "rev-parse", "--short", "HEAD");
          write(state.repo, "review", `# Change review: ${BRANCH} @ ${head}, round 1, 0 to recheck\n`);
          write(state.repo, "ux-review-design", `# UX review: ${BRANCH} @ ${pass === "pass 2" ? head : designed}, ${pass}, 0 to recheck\n`);
          return { ...state, body: write(state.repo, "pr-body", prBody(git(state.repo, "rev-parse", "HEAD"), "- New: nothing\n", { before: BEFORE })) };
        },
      ],
    ]),
  ),
  // main merged in after the review's last pass: its commits aren't the
  // branch's, so none waits on a read (red at a411298, which listed main's
  // c.txt); a merge's own edit is, as no pass read it (red at a411298,
  // which skipped every merge; main's commit names F9 here, so only the
  // merge can be what's listed)
  mergedMain: ["review-gate", () => mergedMain(scratchRepo({ review: true, body: BODY }))],
  mergedEdited: ["review-gate", () => mergedMain(scratchRepo({ review: true, body: BODY }), { edit: "b2\n", message: "Change: c, F9" })],
  // ready, run from another repo's checkout (`cwd`, one with no review),
  // as an agent's shell starts in its session's folder: a leading cd is
  // where it runs (2026-11-26, the agents that stopped on "bare, as its own
  // command")
  readyElsewhere: ["review-gate", () => ({ ...scratchRepo({ review: true, body: BODY }), cwd: scratchRepo().repo })],
  // ready to open as a draft: a review and a PR body
  createDraft: ["review-gate", () => scratchRepo({ review: true, body: BODY })],
  noReview: ["review-gate", () => scratchRepo({ body: BODY })],
  // a review with findings, and a PR body closing them in each form the
  // reviewer's template has: a fix, or the review's own word on it
  answered: [
    "review-gate",
    () =>
      scratchRepo({
        review:
          "## Previous findings\n- F2 [recheck] b → fixed in the survey\n- F3 [recheck] c → ruled by the user: keep it\n- F4 d → fixed elsewhere: #313's body\n- F5 [recheck] e → conceded: a misread\n- F6 f → turned down: the owner's call\n## Findings\nF1. [recheck] a\n",
        body: (head) =>
          prBody(
            head,
            `- Review: F1 a → fixed in ${head.slice(0, 7)}\n- Review: F2 b → fixed in the survey\n- Review: F3 c → ruled by the user: keep it\n- Review: F4 d → fixed elsewhere: #313's body\n- Review: F5 e → conceded: a misread\n- Review: F6 f → turned down: the owner's call\n`,
          ),
      }),
  ],
  // each kind of line that doesn't close its finding, F1 to F8: F5's word
  // isn't the review's, F6's `answered:` closed one until 2026-11-23, F7's
  // word is in its finding's text but not the review's word on it, and F8
  // owes a recheck but is fixed in the survey by the body alone (the old
  // gate took F7 and F8), and F9's `fixed elsewhere` says nowhere
  unanswered: [
    "review-gate",
    () =>
      scratchRepo({
        review: "## Previous findings\n- F5 e → held: it's real\n- F7 the gate takes `conceded:` anywhere → open: still wrong\n## Findings\nF1. [recheck] a\nF2. b\nF3. [recheck] c\nF4. [recheck] d\nF6. f\nF8. [recheck] h\nF9. i\n",
        body: (head) =>
          prBody(
            head,
            "- Review: F1 a → fixed in deadbee0\n- Review: F2 b → fixed: #313's body revised\n- Review: F3 c → answered on #266\n- Review: F5 e → turned down: rare\n- Review: F6 f → answered: a rare state\n- Review: F7 the gate takes `conceded:` anywhere → conceded: x\n- Review: F8 h → fixed in the survey\n- Review: F9 i → fixed elsewhere\n",
          ),
      }),
  ],
  // findings owing no recheck, fixed off the branch on the body's word
  // alone: paperwork no pass comes back for (red on the old gate, which
  // asked the review's word and so stopped #565's builder)
  bodyFixed: [
    "review-gate",
    () =>
      scratchRepo({
        review: "## Findings\nF1. a\nF2. [polish] b\n",
        body: (head) => prBody(head, "- Review: F1 a → fixed in the survey\n- Review: F2 b → fixed elsewhere: #313's body\n"),
      }),
  ],
  // a survey at stakes needs its critical review before any file of it
  // exists (red on the old gate, which needed one only once it existed),
  // and one at none needs none
  ...Object.fromEntries(
    Object.entries({ stakesMoney: "money: a charge", stakesNone: "none: the gates only" }).map(([name, stakes]) => [
      name,
      [
        "review-gate",
        () => {
          const state = scratchRepo({ review: true, body: (head) => prBody(head) });
          write(state.repo, "survey", `Change: c.\nStakes: ${stakes}\n`);
          return state;
        },
      ],
    ]),
  ),
  // a PR body with Before / after, and the UX review it then needs
  ...Object.fromEntries(
    Object.entries({
      uxClosed: [CLOSED_UX, (head) => `- UX review: U1 a → fixed in ${head.slice(0, 7)}\n- UX review: U2 b → turned down: the owner's call\n`],
      uxUnclosed: [CLOSED_UX, () => "- UX review: U1 a → answered: rare\n"],
      uxOpen: [OPEN_UX, () => ""],
      uxFixed: [OPEN_UX, (head) => `- UX review: U1 a → fixed in ${head.slice(0, 7)}\n`],
      // the change review's word on a U<n> closes nothing: each review's
      // word closes only its own findings (the old gate took it)
      uxChangeWord: [OPEN_UX, () => "- UX review: U1 a → turned down: the owner's call\n", "## Previous findings\n- U1 a → turned down: the owner's call\n"],
      uxElsewhere: [() => `# UX review: ${BRANCH} @ 0000000, first pass, 0 to recheck\n`, () => ""],
      uxMissing: [undefined, () => ""],
    }).map(([name, [ux, change, review = true]]) => [
      name,
      ["review-gate", () => scratchRepo({ review, ux, body: (head) => prBody(head, `- New: nothing\n${change(head)}`, { before: BEFORE }) })],
    ]),
  ),
  // a change at stakes: the critical review's findings close in the body
  // too (red on the old gate, which read no critical review)
  ...Object.fromEntries(
    Object.entries({
      criticalClosed: (head) => `- Critical review: C1 a → fixed in ${head.slice(0, 7)}\n`,
      criticalUnclosed: () => "",
      // every critical finding owes a recheck, so the body's word alone
      // closes none
      criticalSurvey: () => "- Critical review: C1 a → fixed in the survey\n",
    }).map(([name, change]) => [
      name,
      [
        "review-gate",
        () => {
          const state = scratchRepo({ review: true, body: (head) => prBody(head, `- New: nothing\n${change(head)}`) });
          write(state.repo, "critical-review", `# Critical review: feature @ ${git(state.repo, "rev-parse", "--short", "HEAD")}, diff, 1 to recheck\n## Findings\nC1. shown, sure: a\n`);
          return state;
        },
      ],
    ]),
  ),
  // a survey that names its file by a short name only, and one that
  // names no file at all
  shortNames: [
    "survey-gate",
    () => {
      const state = scratchRepo();
      mkdirSync(join(state.repo, "src/deep"), { recursive: true });
      commit(state.repo, "src/deep/c.ts", "c\n");
      write(state.repo, "survey", "Change: c.\nPatterns touched:\n  - c.ts\n");
      return state;
    },
  ],
  // a short name two tracked files go by
  sharedName: [
    "survey-gate",
    () => {
      const state = scratchRepo();
      for (const dir of ["src/a", "src/b"]) {
        mkdirSync(join(state.repo, dir), { recursive: true });
        commit(state.repo, `${dir}/c.ts`, "c\n");
      }
      write(state.repo, "survey", "Change: c.\nPatterns touched:\n  - c.ts\n");
      return state;
    },
  ],
  noPaths: [
    "survey-gate",
    () => {
      const state = scratchRepo();
      mkdirSync(join(state.repo, "src"));
      commit(state.repo, "src/d.ts", "d\n");
      write(state.repo, "survey", "Change: something.\n");
      return state;
    },
  ],
  // a recheck's header, and one with no count (the form before 2026-11-26)
  ...Object.fromEntries(
    Object.entries({
      headerRecheck: "recheck 2, 0 to recheck",
      headerNoCount: "round 2, 0 open change findings",
    }).map(([name, header]) => [name, ["review-gate", () => scratchRepo({ review: true, header, body: BODY })]]),
  ),
  // a [recheck] finding's fix, committed: the PR waits for the reviewer to
  // read it, or for the user's ruling against the finding, which no fix
  // ends (the body's closing takes F1 off the count), quoted from a message
  // they typed (round 1 F30)
  ...Object.fromEntries(
    Object.entries({
      owesRecheck: [(head) => `fixed in ${head.slice(0, 7)}`],
      owesRuled: [() => 'ruled by the user: "keep it as it stands"', "fine, keep it as it stands"],
      owesRuledUnsaid: [() => 'ruled by the user: "keep it as it stands"', "ship it"],
      owesRuledUnquoted: [() => "ruled by the user: keep it as it stands", "fine, keep it as it stands"],
      // one ruling after two ids closes the one just before it (round 1's F9)
      owesRuledShared: [() => 'F2 too → ruled by the user: "keep it as it stands"', "fine, keep it as it stands"],
      // a short answer closes it beside the question it answered, the main
      // session's text since the user's message before it (L250)
      owesRuledAsked: [() => 'ruled by the user: "Yep" to "hold resend for PR 2?"', ["hi", { asked: "One call is yours. F1: hold resend for PR 2?" }, "Yep"]],
      owesRuledAskedOther: [() => 'ruled by the user: "Yep" to "hold resend for PR 2?"', [{ asked: "One call is yours. F1: hold resend for PR 2?" }, "later", { asked: "Merge it now?" }, "Yep"]],
      owesRuledShortBare: [() => 'ruled by the user: "Yep"', "Yep"],
    }).map(([name, [closing, said]]) => [
      name,
      ["review-gate", () => scratchRepo({ review: "## Findings\nF1. [recheck] a\n", header: "round 1, 1 to recheck", said, body: (head) => prBody(head, `- New: nothing\n- Review: F1 a → ${closing(head)}\n`) })],
    ]),
  ),
  // `filed in #<n>` closes a later pass's `[polish]` finding, and no other:
  // not a `[recheck]`, nor the first look's polish (round 1 F31)
  ...Object.fromEntries(
    Object.entries({
      filedPolish: ["polish", "recheck 1"],
      filedRecheck: ["recheck", "recheck 1"],
      filedFirstLook: ["polish", "round 1"],
    }).map(([name, [mark, pass]]) => [
      name,
      ["review-gate", () => scratchRepo({ review: `F1. [${mark}] a\n`, header: `${pass}, 0 to recheck`, body: (head) => prBody(head, "- New: nothing\n- Review: F1 a → filed in #12\n") })],
    ]),
  ),
  // PR bodies out of the change skill's shape, each a part replaced (bodyMore
  // has every part, and headings in fenced code)
  ...Object.fromEntries(
    Object.entries({
      bodyMore: (head) => ({
        before: "**Before / after:**\n| Before | After |\n| --- | --- |\n| a | b |\n",
        tests: "**Tests:**\n- [a test](x): red on the old code\n\n```\n## Summary\n**Evidence:** in code\n```\n",
        check: `**Check these:**\n${[1, 2, 3, 4, 5].map((n) => `- https://github.com/o/r/blob/${head}/b.txt#L${n}\n`).join("")}`,
      }),
      bodyBare: () => ({ problem: null, fix: "**Fix:**\n" }),
      bodyExtra: () => ({
        problem: "## Summary\n\n**Problem:** a thing.\n\n**Evidence:** it ran\n\n### Merge Danger\n\n**Evidence**\n",
        footer: "**Left open**: x\n",
      }),
      bodyFewLinks: () => ({ check: `**Check these:**\n- https://github.com/o/r/blob/main/b.txt\n` }),
      // a small change's one link (L192: the floor was 3)
      bodyOneLink: (head) => ({ check: `**Check these:**\n- https://github.com/o/r/blob/${head}/b.txt#L1: why\n` }),
      bodyLinksElsewhere: (head) => ({
        check: `**Check these:**\n${[head, head, "0".repeat(40)].map((sha) => `- https://github.com/o/r/blob/${sha}/b.txt\n`).join("")}`,
        tests: `**Tests:**\n- https://github.com/o/r/blob/${"1".repeat(40)}/b.test.mjs#L3\n`,
      }),
      bodyOpen: () => ({ change: "## Change\n- New: nothing\n" }),
      bodyNoBlank: () => ({ change: "<details><summary>Change</summary>\n## Change\n- New: nothing\n</details>\n" }),
      bodyUnclosed: () => ({ change: "<details><summary>Change</summary>\n\n## Change\n- New: nothing\n" }),
      bodyShown: () => ({ change: "<details open><summary>Change</summary>\n\n## Change\n- New: nothing\n</details>\n" }),
    }).map(([name, parts]) => [name, ["review-gate", () => scratchRepo({ review: true, ux: CLEAN_UX, body: (head) => prBody(head, undefined, parts(head)) })]]),
  ),
  // permalinks to another repo than origin's, o/r (L193: the folder's name
  // for the repo's), and to its own in other case
  ...Object.fromEntries(
    Object.entries({ bodyOtherRepo: "o/other", bodyRepoCase: "O/R" }).map(([name, repo]) => [
      name,
      [
        "review-gate",
        () => {
          const state = scratchRepo({ review: true, ux: CLEAN_UX, body: (head) => prBody(head, undefined, { check: `**Check these:**\n- https://github.com/${repo}/blob/${head}/b.txt#L1: why\n` }) });
          git(state.repo, "remote", "add", "origin", "https://github.com/o/r");
          return state;
        },
      ],
    ]),
  ),
  // a prototype branch's checkout (lib's prototypeBranch), and a detached
  // one: neither has work to gate, but neither opens a PR unchecked
  prototype: [
    "review-gate",
    () => {
      const state = scratchRepo({ body: BODY });
      git(state.repo, "switch", "-qc", PROTOTYPE_BRANCH);
      return state;
    },
  ],
  detached: [
    "review-gate",
    () => {
      const state = scratchRepo();
      git(state.repo, "switch", "-q", "--detach");
      return state;
    },
  ],
  // agent-gate reads only the tool call
  agent: ["agent-gate", () => ({ repo: scratchDir() })],
  // a reviewer's passes, read from the review files at the output path its
  // prompt names (`<out>`, the folder beside the survey)
  ...Object.fromEntries(
    Object.entries({
      passNone: {},
      passPlan: { survey: "Change: a.\nExpected files: 4\n", "plan-review": "# Change review: feature @ abc1234, plan, 1 to recheck, 4 expected files\n" },
      passPlanRedone: { survey: "Change: a.\nExpected files: 7\n", "plan-review": "# Change review: feature @ abc1234, plan, 1 to recheck, 4 expected files\n" },
      // a later pass: a fix to recheck, and HEAD moved past the pass (abc1234
      // is no commit here), or not; or nothing to recheck
      passOwed: { review: "# Change review: feature @ abc1234, round 1, 2 to recheck\n" },
      passOwedAtHead: { review: (head) => `# Change review: feature @ ${head}, round 1, 1 to recheck\n` },
      passNothingOwed: { review: (head) => `# Change review: feature @ ${head}, recheck 1, 0 to recheck\n` },
      // main merged in since: nothing of the branch's own to read (red at
      // a411298, which read main's c.txt as a fix)
      passOwedMerged: { review: (head) => `# Change review: feature @ ${head}, round 1, 1 to recheck\n`, merged: true },
      // round 1 F29: a commit since the change review's last pass that names
      // no finding, or a rebase past it (abc1234), is new work no review has
      // read, the change-reviewer's and no other's; one naming a finding is
      // a fix, read only while one is owed
      passUnread: {
        review: (head) => `# Change review: feature @ ${head}, round 1, 0 to recheck\n`,
        "ux-review": "# UX review: feature @ abc1234, first pass, 0 to recheck\n",
        commit: "Cleanup: a stale line",
      },
      // a fix names its ids in its subject; ids cited in the body, as
      // empire-cleaning #593's 120976a1 did, leave new work new (red at
      // 15e73d1, which read the body), and so does a bare CI, a subject's
      // topic (red at 15e73d1); CI in parentheses names a check's fix
      ...Object.fromEntries(
        Object.entries({
          passFixNamed: "Change: the stale line, F1",
          passCitedInBody: CITED_IN_BODY,
          passCiTopic: "Change: CI's Docs check lints the docs a branch changed (#68)",
          passCiFix: "Fix: callOffice stays local to the Job page (knip, CI)",
        }).map(([name, commit]) => [name, { review: (head) => `# Change review: feature @ ${head}, round 1, 0 to recheck\n`, commit }]),
      ),
      // a commit naming only a later pass's `[polish]` is new work (L244)
      passPolishFixed: {
        review: (head) => `# Change review: feature @ ${head}, recheck 1, 0 to recheck\n## Findings\n- F2 [polish] a nit\n`,
        commit: "Fix: the nit (F2)",
      },
      passRebased: {
        review: "# Change review: feature @ abc1234, round 1, 0 to recheck\n",
        "ux-review": "# UX review: feature @ abc1234, first pass, 0 to recheck\n",
      },
      // a fix the change review marks [recheck] opens the critical review's
      // later pass too, as one at stakes is its to read
      passCriticalOwed: {
        review: "# Change review: feature @ abc1234, round 1, 1 to recheck\n",
        "critical-review": "# Critical review: feature @ abc1234, diff, 0 to recheck\n",
      },
      passUx: { "ux-review": "# UX review: feature @ abc1234, first pass, 0 to recheck\n" },
      // round 1 F32: one review's count opens its own reviewer and the
      // critical-reviewer, not the other reviewers
      passChangeOwes: {
        review: "# Change review: feature @ abc1234, round 1, 1 to recheck\n",
        "ux-review": "# UX review: feature @ abc1234, first pass, 0 to recheck\n",
      },
      passUxOwes: {
        review: (head) => `# Change review: feature @ ${head}, round 1, 0 to recheck\n`,
        "ux-review": "# UX review: feature @ abc1234, first pass, 1 to recheck\n",
      },
      // signal 656c8229 (empire-cleaning #561, #508): a commit since the UX
      // review's shots that changes what a person sees, a screen's file or
      // its words, and names no `U<n>`, is a new screen state, a first
      // look's; a UX fix, logic, a test or a comment isn't. A rebase past
      // the shots counts every screen commit
      ...Object.fromEntries(
        Object.entries({
          uxScreen: ["Change: Home's alert, F2", "Home.tsx", "export const a = 2;\n"],
          uxWords: ["Change: the alert's words", "messages/home.ts", "export const a = 'b';\n"],
          // round 1 F5: a words file by its name, and a screens folder above its parent
          uxEmails: ["Change: the bill's email", "features/bills/emails.ts", "export const a = 'b';\n"],
          uxDeepScreen: ["Change: the card's words", "screens/portal/whats-next.ts", "export const a = 'b';\n"],
          uxLogic: ["Change: the price rule", "price.ts", "export const a = 1;\n"],
          uxFixNamed: ["Change: Home's alert, U1", "Home.tsx", "export const a = 2;\n"],
          // a U<n> cited in the body only: still a new screen state (red at 15e73d1)
          uxCitedInBody: ["Change: Home's alert\n\nIts words as U1 had them", "Home.tsx", "export const a = 2;\n"],
          uxComment: ["Cleanup: why the alert waits", "Home.tsx", "// why\nexport const a = 1;\n"],
          uxTest: ["Change: a test of Home", "Home.test.tsx", "test();\n"],
        }).map(([name, commit]) => [name, { pre: ["Home.tsx", "export const a = 1;\n"], "ux-review": (head) => `# UX review: feature @ ${head}, first pass, 0 to recheck\n`, commit }]),
      ),
      // #508's header, from before `<r> to recheck`
      uxOldHeader: { "ux-review": (head) => `# UX review: feature @ ${head}, pass 3, 1 open finding (0 high)\n`, commit: ["Change: Home's alert", "Home.tsx", "x\n"] },
      uxRebased: { "ux-review": "# UX review: feature @ abc1234, first pass, 0 to recheck\n", commit: ["Change: Home's alert, U1", "Home.tsx", "x\n"] },
      // a design is fixed in place, with no commit: its own count opens its pass
      passDesign:{ "ux-review-design": "# UX review: feature @ abc1234, first pass, 1 to recheck\n" },
      passDesignDone: { "ux-review-design": "# UX review: feature @ abc1234, pass 2, 0 to recheck\n" },
      // L248: printed text's after review is a later pass of its design
      // file, through on a commit since it that names no finding; a
      // screen's design is fixed in place, so the same commit opens none
      ...Object.fromEntries(
        Object.entries({
          printedBuilt: [PRINTED, "Change: the rows"],
          printedFixed: [PRINTED, "Fix: the rows (U1)"],
          designBuilt: ["Change: a.\nSeen by: Jen, on the Bill\n", "Change: the rows"],
        }).map(([name, [survey, commit]]) => [name, { survey, "ux-review-design": (head) => `# UX review: feature @ ${head}, first pass, 0 to recheck\n`, commit }]),
      ),
      printedShots: { survey: PRINTED },
      // L213: a change with a path map names it in its design review's brief
      designMapped: { paths: "- Bill: refunded → the Refunds heading\n" },
      passCriticalPlan: { "critical-review": "# Critical review: feature @ abc1234, plan, 1 to recheck\n" },
      // L210: a critical plan pass names the survey's Design it reads, and
      // runs again only on one changed since
      criticalFirst: { survey: AT_STAKES },
      criticalSame: { survey: AT_STAKES, "critical-review": `# Critical review: feature @ abc1234, plan, design ${DESIGN}, 1 to recheck\n` },
      criticalChanged: { survey: AT_STAKES, "critical-review": "# Critical review: feature @ abc1234, plan, design 0000000, 1 to recheck\n" },
      // the hash written longer than 7, as a commit's may be (critical
      // review, polish)
      criticalLonger: { survey: AT_STAKES, "critical-review": `# Critical review: feature @ abc1234, plan, design ${DESIGN}0, 1 to recheck\n` },
      criticalUnnamed: { survey: AT_STAKES, "critical-review": "# Critical review: feature @ abc1234, plan, 1 to recheck\n" },
      // a recheck of a changed Design records it as a plan pass does, so
      // the diff pass is still to come
      criticalPlanRecheck: { survey: AT_STAKES, "critical-review": `# Critical review: feature @ abc1234, recheck 7, design ${DESIGN}, 0 to recheck\n` },
    }).map(([name, files]) => [
      name,
      [
        "agent-gate",
        () => {
          const state = scratchRepo();
          // `pre`, a file committed before the reviews' HEAD; `commit`, one
          // after it: its message, or [message, file, text]
          const { commit: later, pre, merged, ...kinds } = files;
          if (pre) commit(state.repo, ...pre);
          const head = git(state.repo, "rev-parse", "--short", "HEAD");
          for (const [kind, text] of Object.entries(kinds)) write(state.repo, kind, typeof text === "function" ? text(head) : text);
          if (later) {
            const [message, file = "c.txt", text = "c\n"] = [later].flat();
            mkdirSync(dirname(join(state.repo, file)), { recursive: true });
            writeFileSync(join(state.repo, file), text);
            git(state.repo, "add", ".");
            git(state.repo, "commit", "-qm", message);
          }
          if (merged) mergedMain(state);
          return { ...state, out: dirname(stateFile(state.repo, "review", BRANCH)) };
        },
      ],
    ]),
  ),
  // the build's size cap: 1.5x the plan review's count, 1 here, is 2 files
  capped: [
    "survey-gate",
    () => {
      const state = scratchRepo();
      commit(state.repo, "c.txt", "c\n");
      write(state.repo, "survey", "Change: b.\nFiles: b.txt\nExpected files: 1\n");
      write(state.repo, "plan-review", "# Change review: feature @ abc1234, plan, 0 to recheck, 1 expected files\n");
      return { ...state, out: dirname(stateFile(state.repo, "review", BRANCH)) };
    },
  ],
  // the cap doesn't count a docs map's docs: the branch changes b.txt and
  // c.txt (2, the cap), and the map and a doc beside them
  cappedDocs: [
    "survey-gate",
    () => {
      const state = scratchRepo();
      commit(state.repo, "c.txt", "c\n");
      mkdirSync(join(state.repo, "docs"));
      commit(state.repo, "docs/map.md", "- `docs/*.md`\n");
      commit(state.repo, "docs/x.md", "x\n");
      write(state.repo, "survey", "Change: b.\nFiles: b.txt\nExpected files: 1\n");
      write(state.repo, "plan-review", "# Change review: feature @ abc1234, plan, 0 to recheck, 1 expected files\n");
      return state;
    },
  ],
  // a doc sweep: a `doc-sweep-<date>` branch with its survey and no plan
  // review; `first`, a file it changed before ([file, text]); `branch`
  // another name
  ...Object.fromEntries(
    Object.entries({
      docSweep: {},
      docSweepMixed: { first: ["pkg/a.ts", "b\n"] },
      docSweepNamed: { branch: BRANCH },
    }).map(([name, { first, branch = "doc-sweep-2026-11-26" }]) => [
      name,
      [
        "survey-gate",
        () => {
          const repo = docsRepo(branch);
          if (first) commit(repo, ...first);
          writeFileSync(stateFile(repo, "survey", branch), "Change: the weekly doc sweep.\nFiles: docs/ux.md\n");
          return { repo };
        },
      ],
    ]),
  ),
  // doc-gate: an agent's call (not the doc-curator's) in a repo with a
  // docs map, run in it or from a folder outside it
  docs: ["doc-gate", () => ({ repo: docsRepo() })],
  docsElsewhere: ["doc-gate", () => ({ repo: docsRepo(), cwd: scratchDir() })],
  // process-gate reads only the command
  process: ["process-gate", () => ({ repo: scratchDir() })],
  // scratch-gate: a subagent's call, the repo standing for the session's
  // scratchpad and <own> for the agent's folder in it
  scratch: [
    "scratch-gate",
    () => {
      const repo = scratchDir();
      return { repo, own: join(repo, "agents", AGENT) };
    },
  ],
  // reviewer-gate: the change-reviewer's call, <own> standing for the
  // folder its survey (and so its review) is in
  reviewer: [
    "reviewer-gate",
    () => {
      const state = scratchRepo();
      return { ...state, own: dirname(write(state.repo, "survey", "Change: b.\n")) };
    },
  ],
  // a checkout with no survey, and a folder outside any checkout
  noSurvey: [
    "survey-gate",
    () => {
      const state = { ...scratchRepo(), outside: scratchDir() };
      symlinkSync(join(state.repo, "b.txt"), join(state.outside, "link.txt"));
      return state;
    },
  ],
};

const THROUGH = null;
// a case the gate lets through with its prompt changed (agent-gate's
// updatedInput, L243): the prompt it puts in matches `prompt`
const PUTS = (prompt) => ({ puts: prompt, source: `puts ${prompt.source}` });
const NOTES_UNWRITTEN = /^feature has 1 doc note\(s\) the doc curator hasn't written yet \(.*doc-notes-feature\.md\): run the doc-curator agent/;
const NAMED = /^Run `gh pr ready <number>` from a checkout of the PR's repo, or `cd <the PR's own checkout> && gh pr ready`, as one command: .*Nothing in this command ran, .*\(a leading `cd <dir> &&` is no step, only where it runs\)/;
const NO_SURVEY = /there is no survey for feature/;
const PROTOTYPE_BRANCH = "prototype-look";
const PROTOTYPE = /^prototype-look is a prototype branch: .* never becomes a PR\. Build the pick on its own branch/;
const SELF_MATCH = /match this command's own shell/;
const AGENT = "a1";
// the gist of a reviewer-gate turn-down of a command: the rule, why this
// one (its text, <repo> and <own> standing for any path), and what to do
const reads = (why) =>
  new RegExp(
    String.raw`^The change-reviewer runs only commands that read: .*\. Here ` +
      why.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/<(?:repo|own)>/g, ".*") +
      String.raw`.*\. The author runs the tests, builds and checks beside you in this same checkout.*take the author's numbers, or call the claim unshown`,
  );
const NOT_REVIEW = /^The change-reviewer writes only its review: .* isn't one\./;
const NOT_OWN = /is in the scratchpad, outside this agent's own scratch folder, .*\/agents\/a1\. .*you may read, with the Read tool or a command that only reads .*; write only in your folder/;

// ways of naming a PR after `gh pr ready`, and redirects that may come first
const NAMING = ["12", "-R o/r 12", "-Ro/r", "-R=o/r 12", "--repo=o/r 12", "12 -R o/r"];
// F18: a redirect's & hid the arguments after it (red at 6442db7)
const REDIRECTS = ["2>&1", ">&2", "&>/dev/null", "<&0"];

const CASES = [
  ["ready", "gh pr ready", THROUGH],
  ["notesOpen", "gh pr ready", NOTES_UNWRITTEN],
  ["notesMarked", "gh pr ready", THROUGH],
  ["notesMarked", "gh pr ready 12", NAMED],
  ["notesOpen", "gh pr ready --undo", THROUGH],
  // after the review's last pass, each commit names the finding it fixes
  ["staleReview", "gh pr ready", /^[0-9a-f]{7} came after the change review's last pass \([0-9a-f]+\) and names no finding it fixes in its subject \(`F<n>`, `C<n>`, `U<n>`, or `\(CI\)`; .* run the change-reviewer on HEAD/],
  ["citedInBody", "gh pr ready", /^[0-9a-f]{7} came after the change review's last pass \([0-9a-f]+\) and names no finding it fixes in its subject/],
  ["fixNamed", "gh pr ready", THROUGH],
  ["fixNamed", "gh pr ready 12", NAMED],
  ["polishFixed", "gh pr ready", /^[0-9a-f]{7} came after the change review's last pass \([0-9a-f]+\) .*a later pass's `\[polish\]` needs no fix: `listed` closes it\): .* run the change-reviewer on HEAD/],
  ["polishFirstLook", "gh pr ready", THROUGH],
  ["polishFirstLook", "gh pr ready 12", NAMED],
  ["polishBeside", "gh pr ready", THROUGH],
  ["polishBeside", "gh pr ready 12", NAMED],
  // L245: a survey naming a reader needs Before / after, a bug fix's too
  ["seenNoBefore", "gh pr ready", /^The survey for feature says a person sees this change \(Seen by: Jen, on the Bill\), and the PR body has no `\*\*Before \/ after:\*\*`: .*a bug fix's too/],
  ["seenNoBefore", "gh pr create --title t --body-file <body>", /says a person sees this change \(Seen by: Jen, on the Bill\), and the PR body has no `\*\*Before \/ after:\*\*`.* Or open it as a draft/],
  ["seenNoBefore", "gh pr create --draft --title t --body-file <body>", THROUGH],
  ["seenNone", "gh pr ready", THROUGH],
  ["seenNone", "gh pr ready 12", NAMED],
  ["readyElsewhere", "cd <repo> && gh pr ready", THROUGH],
  ["readyElsewhere", "gh pr ready", /change review for feature isn't ready \(missing\)/],
  ["readyElsewhere", "cd <repo> && gh pr ready 12", NAMED],
  ["mergedMain", "gh pr ready", THROUGH],
  ["mergedMain", "gh pr ready 12", NAMED],
  ["mergedEdited", "gh pr ready", /^[0-9a-f]{7} came after the change review's last pass/],

  // naming another PR: turned down
  ...NAMING.map((args) => ["ready", `gh pr ready ${args}`, NAMED]),
  ...REDIRECTS.flatMap((redirect) => NAMING.map((args) => ["ready", `gh pr ready ${redirect} ${args}`, NAMED])),
  ["ready", "gh -R o/r pr ready", NAMED],
  ["ready", "gh --repo=o/r pr ready", NAMED],
  ["ready", "GH_REPO=o/r gh pr ready", NAMED],
  ["ready", "export GH_REPO=o/r && gh pr ready", NAMED],
  ["ready", "GH_HOST=x gh pr ready", NAMED],

  // bare, with redirects or chains: through
  ...["2>&1", "&>/dev/null", ">&/dev/null", ">/dev/null 2>&1", "| tail -1", "&& echo done", "& wait"].map((rest) => [
    "ready",
    `gh pr ready ${rest}`,
    THROUGH,
  ]),

  ["createDraft", "gh pr create --draft --title t --body-file <body>", THROUGH],
  ["createDraft", `gh pr create --title "skip --draft" --body-file <body>`, THROUGH],
  ["createDraft", "gh pr create --draft --body-file <body> 2>&1 --head other", /--head other runs from feature's checkout/],
  // F9: the gate checked gh pr ready and returned, skipping create's checks (red at d582e4f)
  ["noReview", "gh pr create --draft --body-file <body> && gh pr ready", /change review for feature isn't ready \(missing\)/],
  ["answered", "gh pr create --draft --body-file <body>", THROUGH],
  ["answered", "gh pr create --body-file <body> --head other", /--head other runs from feature's checkout/],
  // dotfiles#9: each says what's wrong with its line
  ["unanswered", "gh pr ready", /F1: `fixed in deadbee0` is no commit on this branch: after a rebase or an amend, give the new sha; a fix that landed elsewhere \(main, another PR\) is `fixed elsewhere: <where>`/],
  ["unanswered", "gh pr ready", /F2: it says fixed, but in no commit on this branch: a fix to the survey's text is `fixed in the survey`/],
  ["unanswered", "gh pr ready", /F3: `answered` closes nothing/],
  ["unanswered", "gh pr ready", /F4: no line names it/],
  // the reviewer has the last word (red on the old gate, which took any
  // `answered:` and read no reviewer's word)
  ["unanswered", "gh pr ready", /F5: it says `turned down`, but the review's own word on it doesn't/],
  ["unanswered", "gh pr ready", /F7: it says `conceded`, but the review's own word on it doesn't/],
  ["unanswered", "gh pr ready", /F8: it says `fixed in the survey`, but it owes a recheck/],
  ["unanswered", "gh pr ready", /F9: `fixed elsewhere` says where, after its colon/],
  ["bodyFixed", "gh pr create --draft --body-file <body>", THROUGH],
  ["stakesMoney", "gh pr ready", /critical review \(.*critical-review-feature\.md\) isn't ready \(missing, and the survey's Stakes isn't `none`\)/],
  ["stakesNone", "gh pr create --draft --body-file <body>", THROUGH],
  ["stakesNone", "gh pr create --draft --body-file <body> --head other", /--head other runs from feature's checkout/],
  ["bodyFixed", "gh pr create --draft --body-file <body> --head other", /--head other runs from feature's checkout/],
  ["unanswered", "gh pr ready", /F6: `answered` closes nothing/],
  // a body with Before / after needs a UX review, its findings closed as
  // the change review's (red on the old gate, which read no UX review)
  ["uxClosed", "gh pr create --draft --body-file <body>", THROUGH],
  ["uxClosed", "gh pr ready", THROUGH],
  ["uxClosed", "gh pr create --draft --body-file <body> --head other", /--head other runs from feature's checkout/],
  ["uxUnclosed", "gh pr ready", /U1: `answered` closes nothing: .*; U2: no line names it/],
  ["uxOpen", "gh pr ready", /U1: no line names it/],
  ["uxOpen", "gh pr ready", /U1: no line names it\. .*Then `gh pr edit --body-file /],
  // a [recheck] finding's fix opens a draft, and waits for its recheck to leave draft
  ["uxFixed", "gh pr create --draft --body-file <body>", THROUGH],
  ["uxFixed", "gh pr ready", /ux-review-feature\.md has 1 to recheck: a reviewer still owes those fixes a read/],
  ["uxChangeWord", "gh pr ready", /U1: it says `turned down`, but the review's own word on it doesn't/],
  ["uxElsewhere", "gh pr ready", /it read 0000000, no commit on this branch/],
  ["uxMissing", "gh pr ready", /needs its UX review, and it isn't ready \(missing\)/],
  ["uxMissing", "gh pr ready", /needs its UX review, and it isn't ready \(missing\)/],
  ["printedUnread", "gh pr ready", /needs its UX review, and it isn't ready \(it last read [0-9a-f]{7}, and [0-9a-f]{7} came after it naming no finding: .*a later pass of this design file, reading the output HEAD prints\), with output \/.*\/ux-review-design-feature\.md/],
  ["printedRead", "gh pr ready", THROUGH],
  ["printedRead", "gh pr ready 12", NAMED],
  ["criticalClosed", "gh pr create --draft --body-file <body>", THROUGH],
  ["criticalClosed", "gh pr create --draft --body-file <body> --head other", /--head other runs from feature's checkout/],
  ["criticalUnclosed", "gh pr ready", /C1: no line names it/],
  ["criticalSurvey", "gh pr ready", /C1: it says `fixed in the survey`, but it owes a recheck/],

  // what runs before gh: a prefix or wrapper is gated, a mention isn't
  ...[`FOO="a b"`, `FOO='a b'`, "env", "command", "time", "nohup", "exec"].map((prefix) => [
    "notesOpen",
    `${prefix} gh pr ready`,
    NOTES_UNWRITTEN,
  ]),
  // a shell keyword or `timeout <duration>` before gh runs it too (round 1's F7)
  ...[
    "if gh pr ready; then echo ok; fi",
    "if false; then :; elif gh pr ready; then :; fi",
    "if false; then :; else gh pr ready; fi",
    "until gh pr ready; do sleep 1; done",
    "while ! gh pr ready; do sleep 1; done",
    "! gh pr ready",
    "{ gh pr ready; }",
    "timeout 60 gh pr ready",
  ].map((command) => ["notesOpen", command, NOTES_UNWRITTEN]),
  ["noReview", "if gh pr create --draft --body-file <body>; then echo ok; fi", /change review for feature isn't ready \(missing\)/],
  ["notesOpen", "echo env gh pr ready", THROUGH],
  ["notesOpen", `git commit -m "then gh pr ready"`, THROUGH],
  // lib's one command boundary: a redirect's & starts no command, a paren does
  ["notesOpen", "git push 2>&1 && gh pr ready", NOTES_UNWRITTEN],
  ["notesOpen", "(gh pr ready)", NOTES_UNWRITTEN],

  // the body's shape (the change skill's PR body step)
  ["bodyMore", "gh pr create --draft --body-file <body>", THROUGH],
  ["bodyMore", "gh pr create --body-file <body> --head other", /--head other runs from feature's checkout/],
  ["bodyBare", "gh pr ready", /no `\*\*Problem:\*\*`; `\*\*Fix:\*\*` has no sentence on its line/],
  ["bodyExtra", "gh pr ready", /parts it doesn't have: `\*\*Evidence\*\*`, `\*\*Left open\*\*`, `## Summary`, `### Merge Danger`/],
  ["bodyFewLinks", "gh pr ready", /has 0 permalink\(s\) .*, not 1 to 5/],
  ["bodyOneLink", "gh pr create --draft --body-file <body>", THROUGH],
  ["bodyOneLink", "gh pr create --body-file <body> --head other", /--head other runs from feature's checkout/],
  ["bodyOtherRepo", "gh pr ready", /permalinks to o\/other, not this PR's repo: link to github\.com\/o\/r/],
  ["bodyRepoCase", "gh pr create --draft --body-file <body>", THROUGH],
  ["bodyRepoCase", "gh pr create --body-file <body> --head other", /--head other runs from feature's checkout/],
  ["bodyLinksElsewhere", "gh pr ready", /permalinks at 0000000, 1111111, no commit on this branch/],
  ...["bodyOpen", "bodyNoBlank", "bodyUnclosed", "bodyShown"].map((state) => [state, "gh pr ready", /no `## Change` collapsed as/]),
  // a draft opens on round 1 and the body's file alone: the body's shape
  // and closings wait for gh pr ready (L215)
  ...["unanswered", "stakesMoney", "uxMissing", "bodyBare", "bodyOpen"].map((state) => [state, "gh pr create --draft --body-file <body>", THROUGH]),

  // a prototype branch never becomes a PR; from its checkout, as from a
  // detached one, another branch's PR is turned down as from any (plan
  // review F1, F2: both returned before the --head and named-PR checks)
  ["prototype", "gh pr create --draft --body-file <body>", PROTOTYPE],
  ["prototype", "gh pr ready", PROTOTYPE],
  ["prototype", "gh pr ready --undo", THROUGH],
  ["prototype", "gh pr create --draft --head feature", /--head feature runs from prototype-look's checkout/],
  ["prototype", "gh pr ready 5", NAMED],
  ["createDraft", "gh pr create --draft --body-file <body> --head prototype-look", PROTOTYPE],
  ["createDraft", "gh pr create --draft --body-file <body> --head o:prototype-look", PROTOTYPE],
  ["detached", "gh pr create --draft --head feature", /--head feature runs from HEAD's checkout/],
  ["detached", "gh pr ready 5", NAMED],
  ["detached", "gh pr ready", THROUGH],

  ["headerRecheck", "gh pr create --draft --body-file <body>", THROUGH],
  ["headerRecheck", "gh pr create --body-file <body> --head other", /--head other runs from feature's checkout/],
  ["headerNoCount", "gh pr create --draft --body-file <body>", /its first line reads `# Change review: <branch> @ <short sha>, <round 1 \| recheck <n>>, <r> to recheck`/],
  // a draft opens with a fix owed its recheck; ready waits for it, or for
  // the user's ruling
  ["owesRecheck", "gh pr create --draft --body-file <body>", THROUGH],
  ["owesRecheck", "gh pr ready", /review-feature\.md has 1 to recheck: a reviewer still owes those fixes a read/],
  ["owesRecheck", "gh pr create --body-file <body>", /review-feature\.md has 1 to recheck: a reviewer still owes those fixes a read/],
  ["owesRuled", "gh pr ready", THROUGH],
  ["owesRuled", "gh pr ready 12", NAMED],
  // the author's word alone, or the user's unquoted, isn't their ruling
  ["owesRuledUnsaid", "gh pr ready", /F1: `ruled by the user:` closes it with the user's own words from this session, `ruled by the user: "<their words>"`, as they typed them \(8 characters or more\), or at any length `ruled by the user: "<their words>" to "<the question they answered>"`/],
  ["owesRuledUnquoted", "gh pr ready", /F1: `ruled by the user:` closes it with the user's own words from this session/],
  ["owesRuledAsked", "gh pr ready", THROUGH],
  ["owesRuledAsked", "gh pr ready 12", NAMED],
  ["owesRuledAskedOther", "gh pr ready", /F1: `ruled by the user:` closes it with the user's own words from this session/],
  ["owesRuledShortBare", "gh pr ready", /F1: `ruled by the user:` closes it with the user's own words from this session/],
  ["owesRuledShared", "gh pr ready", /F1: its ruling follows another finding's id on its line, so it closes that one/],
  ["filedPolish", "gh pr create --draft --body-file <body>", THROUGH],
  ["filedPolish", "gh pr create --body-file <body> --head other", /--head other runs from feature's checkout/],
  ["filedRecheck", "gh pr ready", /F1: `listed` and `filed in #<n>` close only a finding the review marks `\[polish\]`/],
  ["filedFirstLook", "gh pr ready", /F1: `listed` and `filed in #<n>` close only a later pass's `\[polish\]`/],

  // agent-gate: the command is the Agent call's isolation, if any
  ["agent", "worktree", /Spawn it without `isolation`/],
  ["agent", "", THROUGH],
  // agent-gate: a reviewer's prompt (`<type>: <prompt>`); its first look
  // runs, and a later pass only to read fixes some review marks [recheck]
  ["passNone", "change-reviewer: round 1 of feature", /prompt names no output path/],
  ["passNone", "change-reviewer: round 1, output <out>/review-feature.md, plan review <out>/plan-review-feature.md", THROUGH],
  ["passNone", "ux-reviewer: shots, output <out>/ux-review-feature.md", THROUGH],
  ["passPlan", "change-reviewer: plan, survey <out>/survey-feature.md, output <out>/plan-review-feature.md", /plan-review-feature\.md is written, and the plan review runs once/],
  ["passPlan", "change-reviewer: round 1, output <out>/review-feature.md, plan review <out>/plan-review-feature.md", THROUGH],
  ["passPlanRedone", "change-reviewer: plan, survey <out>/survey-feature.md, output <out>/plan-review-feature.md", THROUGH],
  ["passOwed", "change-reviewer: recheck, output <out>/review-feature.md", THROUGH],
  ["passOwedAtHead", "change-reviewer: recheck, output <out>/review-feature.md", /review-feature\.md already reads HEAD \([0-9a-f]+, or only comment lines since\), .*: commit the fixes first/],
  ["passOwedMerged", "change-reviewer: recheck, output <out>/review-feature.md", /review-feature\.md already reads HEAD/],
  ["passNothingOwed", "change-reviewer: recheck, output <out>/review-feature.md", /^No fix the change-reviewer reads is owed a recheck \([^,]*\/review-feature\.md: each header reads 0 to recheck/],
  ["passUnread", "change-reviewer: recheck, output <out>/review-feature.md", THROUGH],
  ["passUnread", "ux-reviewer: shots, output <out>/ux-review-feature.md", /^No fix the ux-reviewer reads is owed a recheck/],
  ["passFixNamed", "change-reviewer: recheck, output <out>/review-feature.md", /^No fix the change-reviewer reads is owed a recheck/],
  ["passCitedInBody", "change-reviewer: recheck, output <out>/review-feature.md", THROUGH],
  ["passPolishFixed", "change-reviewer: recheck, output <out>/review-feature.md", THROUGH],
  ["passCiTopic", "change-reviewer: recheck, output <out>/review-feature.md", THROUGH],
  ["passCiFix", "change-reviewer: recheck, output <out>/review-feature.md", /^No fix the change-reviewer reads is owed a recheck/],
  ["passChangeOwes", "change-reviewer: recheck, output <out>/review-feature.md", THROUGH],
  ["passChangeOwes", "ux-reviewer: shots, output <out>/ux-review-feature.md", /^No fix the ux-reviewer reads is owed a recheck/],
  ["passUxOwes", "ux-reviewer: shots, output <out>/ux-review-feature.md", THROUGH],
  ["passUxOwes", "change-reviewer: recheck, output <out>/review-feature.md", /^No fix the change-reviewer reads is owed a recheck/],
  ["passRebased", "change-reviewer: recheck, output <out>/review-feature.md", THROUGH],
  ["passRebased", "ux-reviewer: shots, output <out>/ux-review-feature.md", /^No fix the ux-reviewer reads is owed a recheck/],
  ["passCriticalOwed", "critical-reviewer: recheck, output <out>/critical-review-feature.md", THROUGH],
  ["passUx", "ux-reviewer: shots, output <out>/ux-review-feature.md", /^No fix the ux-reviewer reads is owed a recheck/],
  ["uxScreen", "ux-reviewer: shots, output <out>/ux-review-feature.md", THROUGH],
  ["uxWords", "ux-reviewer: shots, output <out>/ux-review-feature.md", THROUGH],
  ["uxEmails", "ux-reviewer: shots, output <out>/ux-review-feature.md", THROUGH],
  ["uxDeepScreen", "ux-reviewer: shots, output <out>/ux-review-feature.md", THROUGH],
  ["uxOldHeader", "ux-reviewer: shots, output <out>/ux-review-feature.md", THROUGH],
  ["uxRebased", "ux-reviewer: shots, output <out>/ux-review-feature.md", THROUGH],
  ["uxCitedInBody", "ux-reviewer: shots, output <out>/ux-review-feature.md", THROUGH],
  ...["uxLogic", "uxFixNamed", "uxComment", "uxTest"].map((state) => [state, "ux-reviewer: shots, output <out>/ux-review-feature.md", /^No fix the ux-reviewer reads is owed a recheck .*, and no commit since its shots changes what a person sees/]),
  ["passUx", "ux-reviewer: design, output <out>/ux-review-design-feature.md", THROUGH],
  ["passDesign", "ux-reviewer: design, output <out>/ux-review-design-feature.md", THROUGH],
  ["passDesignDone", "ux-reviewer: design, output <out>/ux-review-design-feature.md", /ux-review-design-feature\.md leaves nothing to recheck/],
  ["printedBuilt", "ux-reviewer: output printed at HEAD, output <out>/ux-review-design-feature.md", THROUGH],
  ["printedFixed", "ux-reviewer: output printed at HEAD, output <out>/ux-review-design-feature.md", /ux-review-design-feature\.md leaves nothing to recheck/],
  ["designBuilt", "ux-reviewer: design, output <out>/ux-review-design-feature.md", /ux-review-design-feature\.md leaves nothing to recheck/],
  ["printedShots", "ux-reviewer: shots, output <out>/ux-review-feature.md", /this change is printed text .*its after review is a later pass of \/.*\/ux-review-design-feature\.md/],
  ["designMapped", "ux-reviewer: design, map <out>/paths-feature.md, output <out>/ux-review-design-feature.md", THROUGH],
  ["designMapped", "ux-reviewer: design, output <out>/ux-review-design-feature.md", /^The change has a path map, \/.*\/paths-feature\.md: name it in the design review's prompt/],
  ["designMapped", "ux-reviewer: paths, map <out>/paths-feature.md, output <out>/ux-review-paths-feature.md", THROUGH],
  ["designMapped", "ux-reviewer: shots, output <out>/ux-review-feature.md", THROUGH],
  ["passCriticalPlan", "critical-reviewer: mode: diff, output <out>/critical-review-feature.md", THROUGH],
  ["passCriticalPlan", "critical-reviewer: plan mode, output <out>/critical-review-feature.md", /critical-review-feature\.md holds the plan pass of the survey's Design, and a plan pass runs again only on a Design changed since/],
  ["criticalFirst", `critical-reviewer: plan mode, design ${DESIGN}, output <out>/critical-review-feature.md`, THROUGH],
  ["criticalFirst", "critical-reviewer: plan mode, output <out>/critical-review-feature.md", PUTS(new RegExp(`^plan mode, output .*\\n\\nThe survey's Design as it is now: design ${DESIGN}, for your header to record\\.$`))],
  ["criticalFirst", "critical-reviewer: plan mode, design 0000000, output <out>/critical-review-feature.md", PUTS(new RegExp(`^plan mode, design ${DESIGN}, output [^\\n]*$`))],
  ["criticalSame", `critical-reviewer: plan mode, design ${DESIGN}, output <out>/critical-review-feature.md`, new RegExp(`holds the plan pass of this Design \\(design ${DESIGN}\\)`)],
  ["criticalSame", "critical-reviewer: mode: diff, output <out>/critical-review-feature.md", THROUGH],
  ["criticalLonger", `critical-reviewer: plan mode, design ${DESIGN}, output <out>/critical-review-feature.md`, new RegExp(`holds the plan pass of this Design \\(design ${DESIGN}\\)`)],
  ["criticalPlanRecheck", "critical-reviewer: mode: diff, output <out>/critical-review-feature.md", THROUGH],
  ["criticalPlanRecheck", `critical-reviewer: plan mode, design ${DESIGN}, output <out>/critical-review-feature.md`, new RegExp(`holds the plan pass of this Design \\(design ${DESIGN}\\)`)],
  ["criticalChanged", `critical-reviewer: plan mode, design ${DESIGN}, output <out>/critical-review-feature.md`, THROUGH],
  ["criticalChanged", "critical-reviewer: plan mode, design 0000000, output <out>/critical-review-feature.md", PUTS(new RegExp(`^plan mode, design ${DESIGN}, output [^\\n]*$`))],
  ["criticalUnnamed", `critical-reviewer: plan mode, design ${DESIGN}, output <out>/critical-review-feature.md`, THROUGH],
  ["criticalUnnamed", "critical-reviewer: plan mode, output <out>/critical-review-feature.md", PUTS(new RegExp(`design ${DESIGN}, for your header to record`))],
  // whatever the files, a reviewer's prompt names its output
  ["passPlanRedone", "critical-reviewer: diff of feature", /prompt names no output path/],
  ["passOwed", "critical-reviewer: diff of feature", /prompt names no output path/],
  ["passCriticalOwed", "critical-reviewer: diff of feature", /prompt names no output path/],
  ["passDesign", "critical-reviewer: diff of feature", /prompt names no output path/],
  ...["passCitedInBody", "passCiTopic", "passPolishFixed"].map((state) => [state, "change-reviewer: recheck of feature", /prompt names no output path/]),
  ...["uxScreen", "uxWords", "uxEmails", "uxDeepScreen", "uxOldHeader", "uxRebased", "uxCitedInBody", "printedBuilt"].map((state) => [state, "ux-reviewer: shots of feature", /prompt names no output path/]),
  // survey-gate: the build's size cap, and a reviewer's file kept to it
  ["capped", "<repo>/b.txt", THROUGH],
  ["capped", "<repo>/d.txt", /feature is past 1\.5x the 1 files its plan review counted \(3 with this edit, against 2;/],
  ["capped", "<out>/review-feature.md", /is a reviewer's file/],
  ["cappedDocs", "<repo>/docs/y.md", THROUGH],
  ["cappedDocs", "<repo>/d.txt", /feature is past 1\.5x the 1 files its plan review counted \(3 with this edit, against 2;/],
  // a doc sweep's survey takes no plan review while it changes only docs
  ["docSweep", "<repo>/docs/ux.md", THROUGH],
  ["docSweep", "<repo>/docs/adr/0002-new.md", THROUGH],
  ["docSweep", "<repo>/pkg/a.ts", /the survey for doc-sweep-2026-11-26 has no plan review/],
  ["docSweepMixed", "<repo>/docs/ux.md", /the survey for doc-sweep-2026-11-26 has no plan review/],
  ["docSweepNamed", "<repo>/docs/ux.md", /the survey for feature has no plan review/],

  // doc-gate (.dotfiles#61 Q12): every shell way of writing a doc, turned
  // down for any agent but the doc-curator, and the calls that only read
  // one or name one in words beside them
  ["docs", "sed -i s/a/b/ docs/ux.md", docHeld("docs/ux.md", "`sed` doesn't only read")],
  ["docs", "cat > docs/ux.md <<'EOF'\n- a rule\nEOF", docHeld("docs/ux.md", "`>.*` writes it")],
  ["docs", "echo x >> docs/adr/0002-new.md", docHeld("docs/adr/0002-new.md", "`>>.*` writes it")],
  ["docs", "cp pkg/a.ts docs/ux.md", docHeld("docs/ux.md", "`cp` doesn't only read")],
  ["docs", "mv docs/ux.md docs/old.md", docHeld("docs/ux.md", "`mv` doesn't only read")],
  ["docs", "echo x | tee -a docs/ux.md", docHeld("docs/ux.md", "`tee` doesn't only read")],
  ["docs", "rm -r docs", docHeld("docs/", "`rm` doesn't only read")],
  ["docs", "sed -i s/a/b/ docs/*.md", docHeld("docs/map.md", "`sed` doesn't only read")], // the first doc it matches
  ["docs", "git checkout main -- docs/ux.md", docHeld("docs/ux.md", "`git` doesn't only read")],
  ["docs", "cd pkg && sed -i s/a/b/ README.md", docHeld("pkg/README.md", "`sed` doesn't only read")],
  ["docs", "echo $(sed -i s/a/b/ docs/ux.md)", docHeld("docs/ux.md", "`sed` doesn't only read")],
  ["docs", "bash -c 'sed -i s/a/b/ docs/ux.md'", docHeld("docs/ux.md", "`bash`.*")],
  // a program by what it writes (L194): its write calls, the commands it
  // runs, a sed or awk program that writes; a doc only named in its text,
  // or only read, goes through
  ["docs", `node -e "require('fs').writeFileSync('docs/ux.md', 'x')"`, docHeld("docs/ux.md", "`node`'s program writes it")],
  ["docs", "python3 - <<'EOF'\nopen('docs/ux.md', 'w').write('x')\nEOF", docHeld("docs/ux.md", "`python3`'s program writes it")],
  ["docs", "node - <<'EOF'\nconst f = 'docs/ux.md';\nrequire('fs').writeFileSync(f, 'x');\nEOF", docHeld("docs/ux.md", "`node`'s program writes it")],
  ["docs", `node -e "require('fs').renameSync('pkg/a.ts', 'docs/ux.md')"`, docHeld("docs/ux.md", "`node`'s program writes it")],
  ["docs", "python3 - <<'EOF'\nfrom pathlib import Path\nPath('docs/ux.md').write_text('x')\nEOF", docHeld("docs/ux.md", "`python3`'s program writes it")],
  ["docs", `perl -e 'open(my $f, ">", "docs/ux.md")'`, docHeld("docs/ux.md", "`perl`'s program writes it")],
  ["docs", `node -e "require('child_process').execSync('sed -i s/a/b/ docs/ux.md')"`, docHeld("docs/ux.md", "`node` runs a command that writes it: `sed` doesn't only read")],
  ["docs", "python3 - <<'EOF'\nimport subprocess\nsubprocess.run(['sed', '-i', 's/a/b/', 'docs/ux.md'])\nEOF", docHeld("docs/ux.md", "`python3` runs a command that writes it: `sed` doesn't only read")],
  ["docs", "bash -c 'echo x > docs/ux.md'", docHeld("docs/ux.md", "`bash` runs a command that writes it: `>.*` writes it")],
  ["docs", "sed -i 's/a/b/w docs/ux.md' pkg/a.ts", docHeld("docs/ux.md", "`sed`'s program writes it")],
  ["docs", "node - <<'EOF'\nrequire('fs').writeFileSync('pkg/a.ts', 'the rule in docs/ux.md')\nEOF", THROUGH],
  ["docs", `sed -i "s|a|docs/ux.md|" pkg/a.ts`, THROUGH],
  ["docs", "node - <<'EOF'\nconsole.log(require('fs').readFileSync('docs/ux.md', 'utf8'))\nEOF", THROUGH],
  ["docs", `node -e "require('child_process').execSync('cat docs/ux.md')"`, THROUGH],
  ["docs", `python3 -c 'import shutil; shutil.copy("docs/ux.md", "/tmp/ux.md")'`, THROUGH],
  // review F15: a program's turn-down says how a script misread goes through
  ["docs", "node - <<'EOF'\nrequire('fs').appendFileSync('docs/ux.md', 'x')\nEOF", /A script misread here, one that only reads the doc, runs as `node --permission --allow-fs-read='\*'`, which goes through; one that writes it: Leave a note/],
  ["docs", "node --permission --allow-fs-read='*' - <<'EOF'\nconsole.log(require('fs').readFileSync('docs/ux.md', 'utf8'))\nEOF", THROUGH],
  ["docs", "<repo>/docs/ux.md", docHeld("docs/ux.md", "an edit of it")],
  ["docs", "<repo>/docs/adr/0002-new.md", docHeld("docs/adr/0002-new.md", "an edit of it")],
  ["docs", "<repo>/docs/map.md", docHeld("docs/map.md", "an edit of it")],
  ["docs", "sed -i s/a/b/ docs/ux.md", /Leave a note instead, in \S*claude\/doc-notes-feature\.md, as the `change` skill's Build step \(`~\/\.claude\/skills\/change\/build\.md`\) says/],
  ["docs", "<repo>/pkg/a.ts", THROUGH],
  ["docs", "sed -i s/a/b/ pkg/a.ts", THROUGH],
  ["docs", "cp docs/ux.md /tmp/ux.md", THROUGH],
  ["docs", "rm -r pkg", THROUGH], // a folder holding a file that's no doc
  ["docs", "cat docs/ux.md && sed -i s/a/b/ pkg/a.ts", THROUGH],
  ["docs", "rg rule docs > /tmp/rules.txt", THROUGH],
  ["docs", "sed -n 1p docs/ux.md", THROUGH],
  ["docs", "git diff main -- docs/ux.md", THROUGH],
  ["docs", "git commit -m 'Change: docs/ux.md gets its rule'", THROUGH],
  ["docs", "git commit -F - <<'EOF'\nChange: docs/ux.md gets its rule\nEOF", THROUGH],
  ["docs", "gh pr create --draft --body 'see docs/ux.md'", THROUGH],
  // a write it can't read is turned down, as a doc may be among its paths
  // (#89: fail closed), each way the reader can't tell
  ["docs", "rg -l rule docs | xargs sed -i s/a/b/", docUnread("`xargs sed` gets its paths from its input, which this can't read")],
  ["docs", "find . -name old -delete", docUnread("`find` acts on the files it finds, which this can't read")],
  ["docs", 'for f in $(rg -l rule docs); do sed -i s/a/b/ "$f"; done', docUnread("`$f` names a path this can't read")],
  ["docs", 'echo x > "$out"', docUnread('`> "$out"` writes a path this can\'t read')],
  ["docs", 'cd "$wt" && sed -i s/a/b/ README.md', docUnread("`sed` runs in a folder this can't read")],
  // after a cd it can't follow, a path named from there still can't be
  // read, so the way through names it from / (ux review U10)
  ["docs", 'cd "$wt" && sed -i s/a/b/ README.md', /so name each path it writes from \/ \(a full path\), or go to the folder by a path written out in full, or run it from your scratch folder if it writes only there\. A doc among/],
  // a write held for how it's run: its way through is to run it another
  // way, not to name a path it names already, and not the scratch folder
  // (ux review U16, U18)
  ["docs", "sudo rm -f b.txt", /this doesn't read the command `sudo` runs\. In this repo only the doc-curator agent writes docs \(docs\/map\.md\), so run that command without `sudo`, where this can read it\. A doc among/],
  // the folder a wrapper runs in is no doc it writes, even when it only
  // reads there: the hold is the wrapper's (ux review pass 8, a state it asked to see drawn)
  ["docs", "env -C docs rg rule", docUnread("this doesn't read the command `env` runs")],
  ["docs", "sudo -D docs rm -f ux.md", docUnread("this doesn't read the command `sudo` runs")],
  ["docs", "pushd /tmp && rm -f b.txt", /`rm` runs after a `pushd`, which this doesn't follow\. In this repo only the doc-curator agent writes docs \(docs\/map\.md\), so go to the folder with `cd` and a path written out in full, where this can follow it\. A doc among/],
  ["docs", 'rm -f "$x"', /A doc among them takes a note instead, in \S*claude\/doc-notes-feature\.md, as the `change` skill's Build step \(`~\/\.claude\/skills\/change\/build\.md`\) says \(the fact in one sentence, its evidence, its kind and its doc\); the doc-curator writes it before the PR leaves draft\.$/],
  // a variable it can read (expansions), into a folder with no map; a
  // command that only names its input's paths (plan review F1, F6)
  ["docs", "S=/tmp/doc-gate-none; rm -rf $S/x", THROUGH],
  ["docs", "git ls-files -m | xargs git add", THROUGH],
  // a write it can't read before one it can: the doc's still held (critical review C3: a null path that throws lets the whole command through, lib's hook())
  ["docs", "ls | xargs rm -f; sed -i s/a/b/ docs/ux.md", docHeld("docs/ux.md", "`sed` doesn't only read")],
  // a substitution or variable in a word that's no path a command writes:
  // the commit and PR forms every agent runs, which a shared "can't read"
  // must not hold (critical review C9, plan pass of design 6e51a4e)
  ["docs", "git commit -qm \"$(cat <<'EOF'\nx\nEOF\n)\"", THROUGH],
  ["docs", 'gh pr create --draft --body "$(cat body.md)"', THROUGH],
  ["docs", 'git commit -qm "$msg"', THROUGH],
  ["docsElsewhere", "sed -i s/a/b/ <repo>/docs/ux.md", docHeld("docs/ux.md", "`sed` doesn't only read")],
  ["docsElsewhere", "<repo>/README.md", docHeld("README.md", "an edit of it")],
  ["docsElsewhere", "cat <repo>/docs/ux.md", THROUGH],

  // process-gate: a full-command-line pgrep/pkill matches its own shell (dotfiles#15)
  ...[
    "pgrep -f vite",
    'pgrep -af "playwright|vitest"',
    'until ! pgrep -f "playwright test"; do sleep 3; done',
    'pkill -f "vite --port 5173"',
    "pgrep -fl x | xargs kill",
    "pgrep --full x",
    "sleep 1 && pkill -fa x",
    "/usr/bin/pgrep -f x",
    'pgrep "x" -f',
    // lib's argsOf: a redirect's & doesn't end pgrep's arguments (went through before)
    "pgrep x 2>&1 -f",
    "(pgrep -f x)",
  ].map((command) => ["process", command, SELF_MATCH]),
  ...[
    "pgrep -x node",
    "pgrep -a vite",
    "pkill node",
    'ps -eo pid,args | grep "[p]laywright"',
    'git commit -m "no more pgrep -f waits"',
    "kill 123",
  ].map((command) => ["process", command, THROUGH]),

  // scratch-gate: a row's command is a path to Write, or else a shell
  // command (dotfiles#14)
  ...[
    "<repo>/test-change.log",
    "<repo>/agents/other/check.log",
    "<repo>/agents/a12/x.log", // an id that starts with this one's
    "<own>/../x.log",
    "pnpm test:change > <repo>/test-change.log 2>&1",
    "S=<repo>; pnpm test > $S/x.log",
    'cd "<repo>" && touch landing.log',
    "tee <own>/a.log < <repo>/agents/other/b.log",
    "echo x > <repo>/agents/other/x.log",
    "cd <repo>/agents/other/wt && git commit -m x",
  ].map((call) => ["scratch", call, NOT_OWN]),
  // a command that only reads may name another agent's folder (L214)
  ...[
    "cat '<repo>/brief.md'",
    "rg -n gate <repo>/agents/other/check.log",
    "cd <repo>/agents/other/wt && git log --oneline -3 && git diff main...HEAD",
  ].map((call) => ["scratch", call, THROUGH]),
  ...[
    "<own>/x.log",
    "<own>",
    "<repo>-other/x.log", // a sibling of the scratchpad
    "/etc/hostname",
    "pnpm test:change > <own>/test-change.log 2>&1",
    "S=<own>; pnpm test > $S/x.log",
    "cd <own> && ls",
    "echo hi > /tmp/x.log",
  ].map((call) => ["scratch", call, THROUGH]),

  // reviewer-gate: the change-reviewer reads and writes its review, nothing
  // else (dotfiles#17); a row's command is a path to Write, or else a shell
  // command. The through rows are shaped like past reviewers' reads, the
  // held ones like the writes and runs among them
  ...[
    ["pnpm test:change", "`pnpm test:change` isn't a registry or dependency read"],
    ["cd <repo> && npx vitest run a.test.ts", "`npx` isn't a reading command"],
    ["node -e 'console.log(1)'", "node runs only as `node --permission`"],
    ["node --permission --allow-fs-write='*' -e 1", "node's `--allow-fs-write=*` isn't one this reads"],
    ["git diff > <repo>/d.patch", "`> <repo>/d.patch` writes a file"],
    ['git log >> "<repo>/x"', "`>> \"<repo>/x\"` writes a file"],
    ["cat > <own>/review-feature.md <<'EOF'\nx\nEOF", "`> <own>/review-feature.md` writes a file"],
    ["git log | tee x", "`tee` isn't a reading command"],
    ["git fetch origin", "`git fetch` isn't one of git's reading subcommands"],
    ["git -c core.pager=rm log", "git's `-c` can change what git runs"],
    ["git diff --output=x", "git's --output writes a file"],
    ["git stash", "`git stash` changes the stash"],
    ["git branch new-one", "`git branch` changes branches"],
    ["git config user.name x", "`git config` changes the config"],
    ["git worktree add ../x", "`git worktree` changes the worktrees"],
    ["sed -i s/a/b/ b.txt", "sed edits a file in place"],
    ["sed -i.bak 1p b.txt", "sed edits a file in place"],
    ["sed -n '1w x' b.txt", "sed's script `1w x` isn't only"],
    ["sed 's/a/b/e' b.txt", "sed's script `s/a/b/e` isn't only"],
    ["awk '{print > \"x\"}' b.txt", "awk's program writes or runs a command"],
    ["awk 'BEGIN{system(\"rm x\")}'", "awk's program writes or runs a command"],
    ["find . -delete", "find's action runs a command or writes"],
    ["fd -x rm", "fd's --exec runs a command"],
    ["rg --pre cat x", "rg's --pre runs a command"],
    ["sort -o x b.txt", "sort writes a file"],
    ["xargs rm < list", "`rm` isn't a reading command"],
    ["timeout 5 pnpm test", "`pnpm test` isn't a registry or dependency read"],
    ["FOO=1 git diff", "`FOO=1` before a command changes what it runs"],
    ["gh pr checkout 12", "`gh pr checkout` isn't a view or list"],
    ["gh api -X POST repos/o/r/issues", "`gh api` sends more than a GET"],
    ["gh api repos/o/r/issues -f title=x", "`gh api` sends more than a GET"],
    // L239: npm and pnpm read the registry and the tree, and run nothing else
    ["npm install x", "`npm install` isn't a registry or dependency read"],
    ["pnpm -C web exec tsc", "`pnpm exec` isn't a registry or dependency read"],
    ["pnpm --filter web dlx x", "`pnpm dlx` isn't a registry or dependency read"],
    ["pnpm -w add x", "`pnpm add` isn't a registry or dependency read"],
    // F2: substitutions the shell runs where masked() blanks them
    ['echo "$(pnpm test)"', "`pnpm test` isn't a registry or dependency read"],
    ["cat <<EOF\n$(pnpm test)\nEOF", "`pnpm test` isn't a registry or dependency read"],
    ['rg x "`node -e 1`"', "node runs only as"],
    ["git diff $(touch x)", "`touch` isn't a reading command"],
    ["diff <(rm x) b.txt", "`rm` isn't a reading command"],
    ["$(echo rm) cat", "`__________` isn't a reading command"], // a substitution never names a reader
    ["(cd <repo> && make)", "`make` isn't a reading command"],
    // round 1: F8 node's own options only, F9 every command after a case,
    // F10 readers that write, F11 >&file
    ["node --permission --allow-fs-read='*' --run test:change", "node's `--run` isn't one this reads"],
    ["node - --permission", "node runs only as"],
    ["node x.mjs --permission", "node runs only as"],
    ["node --permission --test", "node's `--test` isn't one this reads"],
    ["node --permission --allow-inspector -e 1", "node's `--allow-inspector` isn't one this reads"],
    ["case $x in a) echo x;; esac; pnpm test", "`pnpm test` isn't a registry or dependency read"],
    ["case \"$x\" in a|b) echo x;; *) echo y;; esac && pnpm build", "`pnpm build` isn't a registry or dependency read"],
    ["awk -i inplace '{sub(/a/,\"b\")}1' b.txt", "this awk option edits in place"],
    ["awk --sandbox -d x '{print}' b.txt", "this awk option edits in place"],
    ["awk -e 'BEGIN{}' -e 'BEGIN{system(\"x\")}'", "awk's program writes or runs a command"],
    ["export GIT_EXTERNAL_DIFF=true; git diff", "`export` isn't a reading command"],
    ["GIT_EXTERNAL_DIFF=true; git diff", "setting `GIT_EXTERNAL_DIFF` may change what later commands run"],
    ["PATH=/tmp:$PATH; git diff", "setting `PATH` may change"],
    // round 2: F8 node's options on a list, F9 a subshell past esac, F10
    // attached awk programs and zsh's spellings of allexport, F14 every way
    // a command sets a name
    ["node --permission --title x --run test", "node's `--title` isn't one this reads"],
    ["node --permission --prof -e 1", "node's `--prof` isn't one this reads"],
    ["node --check x.mjs --run test", "node's `--check` isn't one this reads"],
    ["(case $x in a) true;; esac && pnpm test)", "`pnpm test` isn't a registry or dependency read"],
    ["(case $x in a) true;; esac | sh)", "`sh` isn't a reading command"],
    ["awk --source='BEGIN{system(\"x\")}'", "awk's program writes or runs a command"],
    ["awk -e'BEGIN{system(\"x\")}'", "awk's program writes or runs a command"],
    ["set -o all_export; x=1", "`set -a` exports"],
    ["set -o ALLEXPORT; x=1", "`set -a` exports"],
    ["path=/tmp; git diff", "setting `path` may change"],
    ["read -r PATH <<< /tmp; git diff", "setting `PATH` may change"],
    ["for PATH in /tmp; do git diff; done", "setting `PATH` may change"],
    ["printf -v PATH /tmp; git diff", "setting `PATH` may change"],
    ["set -a; x=1", "`set -a` exports"],
    ["xxd b.txt out.hex", "xxd's second file is its output"],
    ["gh secret set pr --body list", "`gh secret` isn't a view or list"],
    ["git diff >&<repo>/x", "`>&<repo>/x` writes a file"],
  ].map(([call, why]) => ["reviewer", call, reads(why)]),
  ...[
    "git diff $(git merge-base HEAD origin/main)..HEAD",
    'git diff --stat "$(git merge-base HEAD origin/main)"',
    "cd <repo> && git log --oneline -5 && git status --short",
    "git -C <repo> show HEAD:b.txt | head -20",
    "rg -n 'pnpm test|`x`|$(y)' <repo> 2>/dev/null | wc -l",
    "command ls <repo> && cat <repo>/b.txt 2>&1 >/dev/null",
    "sed -n '1,40p;60,80p' <repo>/b.txt",
    "sed -n '/^export const x/,/^};/p' <repo>/b.txt",
    "n=$(rg -n x b.txt | cut -d: -f1); sed -n \"$((n-6)),$((n+4))p\" b.txt",
    "awk -F'|' 'NF>7 {print $2}' b.txt | sort | uniq -c | sort -rn",
    "awk --sandbox '{print > \"x\"}' b.txt",
    "find <repo> \\( -name '*.txt' -o -name '*.md' \\) -newer <repo>/a.txt",
    "for f in a.txt b.txt; do git log -1 --format=%h -- $f; done",
    "for p in a b; do case $p in a|b) echo x;; *) echo y;; esac; done",
    "if git diff --quiet; then echo same; fi",
    "[ -f b.txt ] && echo yes || echo no",
    "diff <(git show HEAD~1:b.txt) <(git show HEAD:b.txt)",
    "cat <<'EOF'\nhello (world) > x `y` $(z)\nEOF",
    "S=<repo>; ls $S; command -v git",
    "gh pr view 12 --json body -q .body; gh repo view --json defaultBranchRef -q .defaultBranchRef.name",
    "gh api repos/o/r/pulls/1/comments --paginate",
    "npm view ws version; npm info ws versions --json; npm show ws dist-tags; npm --version",
    "pnpm why ws; pnpm -C packages/web list --depth 0; pnpm --filter web ls ws; pnpm view ws version; pnpm info ws; pnpm -w why ws",
    "git branch --list 'feat*'; git branch --show-current; git config --get user.name; git stash list",
    "timeout 20 git log -1 | xargs -n1 echo",
    "node --permission --allow-fs-read='*' - <<'EOF'\nconsole.log(`${1}`)\nEOF",
    "uptime; ps -eo pid,args | grep '[n]ode'",
    "git diff >&/dev/null; git diff >& /dev/null",
    "node -e 1 --permission --allow-fs-read='*'",
    "gh -R o/r pr view 12; gh --version",
    "S=x; mb=$(git merge-base HEAD main); wt=y; set -e; set -o pipefail",
    "for f in a b; do read -r x y; printf -v z %s $f; IFS=: read -r a b; done",
    "node --permission --allow-fs-read=* --input-type=module -p 1",
    "node --version; node --check <repo>/b.txt",
    "<own>/review-feature.md",
    "<own>/plan-review-feature.md",
  ].map((call) => ["reviewer", call, THROUGH]),
  ["reviewer", "<own>/survey-feature.md", NOT_REVIEW],
  ["reviewer", "<own>/review-other.md", NOT_REVIEW], // no survey of its own beside it
  ["reviewer", "<repo>/b.txt", NOT_REVIEW],
  ["reviewer", "<repo>/review-feature.md", NOT_REVIEW],
  // a script file's turn-down names the heredoc (L214)
  ["reviewer", "<own>/scan.mjs", /^The change-reviewer writes only its review: .* isn't one\. Put anything else .* A scan runs as `node --permission - <<'EOF'`/],

  // survey-gate: the command is the edited file
  ["noSurvey", "<repo>/b.txt", NO_SURVEY],
  ["noSurvey", "<outside>/link.txt", NO_SURVEY], // a symlink into the checkout: gated like its target
  ["noSurvey", "<outside>/c.txt", THROUGH], // outside any checkout
  // dotfiles#9: a survey that exists but names no path says what to write
  ["shortNames", "<repo>/b.txt", /the survey for feature \(.*\) names no file by its path from the top of the checkout \(`c\.ts` is `src\/deep\/c\.ts`\)/],
  ["noPaths", "<repo>/b.txt", /the survey for feature \(.*\) names no file by its path from the top of the checkout \(such as `src\/d\.ts`\)/],
  ["sharedName", "<repo>/b.txt", /\(`c\.ts` could be 2 files, such as `src\/a\/c\.ts`: give the one you mean\)/],
];

// every state with a through case holds one too, and every case's state
// exists: checked as the file loads, not in a test(), so a run filtered by
// --test-name-pattern can't skip it
for (const [state] of CASES) assert.ok(STATES[state], `a case names no state: ${state}`);
for (const name of Object.keys(STATES)) {
  const expected = CASES.filter(([state]) => state === name).map(([, , gist]) => gist);
  assert.ok(expected.length, `${name} has no case`);
  if (expected.includes(THROUGH)) assert.ok(expected.some(Boolean), `${name} holds nothing`);
}

// each gate's tool call, from a row's command
const TOOL_INPUT = {
  "review-gate": (command) => ({ command }),
  "survey-gate": (file_path) => ({ file_path, content: "x\n" }),
  "agent-gate": (call) => {
    const [, subagent_type, prompt] = /^(\S+-reviewer): (.*)$/.exec(call) ?? [];
    return subagent_type ? { subagent_type, prompt } : { prompt: "x", ...(call && { isolation: call }) };
  },
  "process-gate": (command) => ({ command }),
  "scratch-gate": (call) => (call.startsWith("/") ? { file_path: call, content: "x\n" } : { command: call }),
  "reviewer-gate": (call) => (call.startsWith("/") ? { file_path: call, content: "x\n" } : { command: call }),
  "doc-gate": (call) => (call.startsWith("/") ? { file_path: call, content: "x\n" } : { command: call }),
};

// what else a gate reads from the hook's input
const MORE_INPUT = {
  "scratch-gate": (state) => ({ agent_id: AGENT, scratchpad_dir: state.repo }),
  "reviewer-gate": () => ({ agent_id: AGENT, agent_type: "change-reviewer" }),
  "doc-gate": () => ({ agent_id: AGENT, agent_type: "builder" }),
  "review-gate": (state) => (state.transcript ? { transcript_path: state.transcript } : {}),
};

// the hook's answer to the case's tool call: the deny reason, or null
const answer = (hookName, state, command) => {
  const filled = command.replace(/<(body|repo|outside|own|out)>/g, (_, name) => state[name]);
  const toolInput = TOOL_INPUT[hookName](filled);
  const cwd = state.cwd ?? (filled.startsWith(state.outside ?? "\0") ? state.outside : state.repo);
  const ran = runHook(hookName, { tool_input: toolInput, cwd, session_id: "s", ...MORE_INPUT[hookName]?.(state) });
  assert.equal(ran.status, 0, ran.stderr);
  if (!ran.stdout.trim()) return null;
  const decision = JSON.parse(ran.stdout).hookSpecificOutput;
  if (decision.permissionDecision === "allow") return { prompt: decision.updatedInput.prompt, input: decision.updatedInput };
  assert.equal(decision.permissionDecision, "deny");
  return decision.permissionDecisionReason;
};

for (const [name, [hookName, build]] of Object.entries(STATES))
  describe(`${hookName}, ${name}`, () => {
    for (const [, command, expected] of CASES.filter(([state]) => state === name))
      test(`${command}: ${expected ? `${expected.puts ? "through" : "held"}, ${expected.source}` : "through"}`, () => {
        const reason = answer(hookName, build(), command);
        if (expected === THROUGH) assert.equal(reason, null);
        else if (expected.puts) {
          assert.match(reason?.prompt ?? "", expected.puts);
          assert.equal(reason.input.subagent_type, TOOL_INPUT[hookName](command).subagent_type, "the rest of its input kept");
        } else {
          assert.notEqual(reason, null, "went through");
          assert.match(reason, expected);
        }
      });
  });

// L241: a message to a builder past its plan review is turned down once,
// quoting L211 and L227; the next passes only when it opens with its
// kind, and each message gets its own turn-down. A builder that hasn't
// had its plan review, or a reviewer (it reads a survey, never writes
// one), is sent to as before
test("agent-gate: a message to a builder past its plan review names its kind", () => {
  const { repo } = scratchRepo();
  const survey = write(repo, "survey", "Change: x\n");
  const session = join(scratchDir(), "s.jsonl");
  const agent = (id, type, calls) => {
    const transcript = join(session.replace(/\.jsonl$/, ""), "subagents", `agent-${id}.jsonl`);
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript.replace(/\.jsonl$/, ".meta.json"), JSON.stringify({ agentType: type }));
    const rows = calls.map(([name, file_path]) => ({ type: "assistant", message: { model: "m", usage: { input_tokens: 10, cache_read_input_tokens: 120_000 }, content: [{ type: "tool_use", name, input: { file_path } }] } }));
    writeFileSync(transcript, rows.map((row) => JSON.stringify(row)).join("\n"));
  };
  const send = (to, message) => {
    const out = runHook("agent-gate", { tool_name: "SendMessage", transcript_path: session, tool_input: { to, message } }).stdout;
    return out ? JSON.parse(out).hookSpecificOutput.permissionDecisionReason : null;
  };
  agent("a0b1c2d3e4f5a", "builder", [["Write", survey]]);
  agent("a0b2c2d3e4f5a", "general-purpose", [["Read", survey], ["Edit", survey]]);
  agent("a0c1c2d3e4f5a", "change-reviewer", [["Read", survey]]);
  assert.equal(send("a0b1c2d3e4f5a", "Also add a page"), null, "no plan review yet");
  write(repo, "plan-review", "# Plan review: feature @ abc1234, plan, 0 to recheck\n");
  const TOLD = /^a0b1c2d3e4f5a is a builder past its plan review \(.*plan-review-feature\.md\)\. "A new want while work runs gets its own change: .*\(L211; .*\)\. Resuming it rereads its whole transcript, ~120k tokens a turn \(L227\)\. If it's an answer .* `Answer:`, `Ruling:` or `Fix:`; anything else goes to a fresh builder\.$/;
  assert.match(send("a0b1c2d3e4f5a", "Answer: yes"), TOLD, "each message is turned down once, a kind or not");
  assert.match(send("a0b1c2d3e4f5a", "Also add a page"), /This message names no kind\./);
  assert.equal(send("a0b1c2d3e4f5a", "Ruling: keep it"), null);
  assert.match(send("a0b1c2d3e4f5a", "Fix: the typo"), TOLD, "a pass clears the marker");
  assert.equal(send("a0b1c2d3e4f5a", "  Fix: the typo"), null);
  assert.match(send("a0b2c2d3e4f5a", "Also add a page") ?? "", /^a0b2c2d3e4f5a is a builder past its plan review/, "it wrote the survey itself");
  assert.equal(send("a0c1c2d3e4f5a", "Also add a page"), null, "a reviewer");
  assert.equal(send("a0ffc2d3e4f5a", "x"), null, "no transcript");
  assert.equal(send("main", "x"), null, "a name, not an agent's id");
  // settings.json sends it SendMessage as well as Agent
  const settings = JSON.parse(readFileSync(join(HOOKS, "../settings.json"), "utf8"));
  const group = settings.hooks.PreToolUse.find((one) => one.hooks.some((hook) => /\/agent-gate\.mjs\b/.test(hook.command ?? "")));
  for (const tool of ["Agent", "SendMessage"]) assert.match(tool, new RegExp(`^(?:${group.matcher})$`), tool);
});

// scratch-gate at a subagent's start: it makes the agent's folder and
// names it; the main session's calls (no agent_id), and a session with no
// scratchpad, go through
test("scratch-gate: a subagent's folder, made and named at its start; the main session's calls through", () => {
  const root = scratchDir();
  const run = (input) => runHook("scratch-gate", input).stdout;
  const own = join(root, "agents", AGENT);
  const started = JSON.parse(run({ hook_event_name: "SubagentStart", agent_id: AGENT, scratchpad_dir: root }));
  assert.equal(started.hookSpecificOutput.hookEventName, "SubagentStart");
  assert.match(started.hookSpecificOutput.additionalContext, new RegExp(`^Your own scratch folder is ${own}\\.`));
  assert.ok(existsSync(own));
  const write = { hook_event_name: "PreToolUse", tool_input: { file_path: join(root, "x.log"), content: "x" } };
  assert.equal(run({ ...write, scratchpad_dir: root }), "");
  assert.equal(run({ ...write, agent_id: AGENT }), "");
  assert.notEqual(run({ ...write, agent_id: AGENT, scratchpad_dir: root }), ""); // the same call, held in a subagent
});

// reviewer-gate holds only the agent types in its HELD table: the same
// calls from the main session or another agent go through
test("reviewer-gate: other callers' calls through", () => {
  const { repo } = scratchRepo();
  const run = (input) => runHook("reviewer-gate", { cwd: repo, ...input }).stdout;
  for (const tool_input of [{ command: "pnpm test:change" }, { file_path: join(repo, "b.txt"), content: "x" }]) {
    assert.notEqual(run({ tool_input, agent_id: AGENT, agent_type: "change-reviewer" }), ""); // held for the reviewer
    assert.equal(run({ tool_input }), "");
    assert.equal(run({ tool_input, agent_id: AGENT, agent_type: "general-purpose" }), "");
  }
});

// reviewer-gate holds the curator as it holds the change-reviewer: it
// writes only under ~/.claude/process/curator, and runs only readers (the
// old gate let every curator call through: red on it)
test("reviewer-gate: the curator writes only its output, and runs only readers", () => {
  const home = scratchDir();
  const run = (tool_input) => {
    const ran = runHook("reviewer-gate", { cwd: home, agent_id: AGENT, agent_type: "curator", tool_input }, { env: { ...process.env, HOME: home } });
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
  };
  assert.equal(run({ file_path: join(home, ".claude/process/curator/history-2026-11-19.md"), content: "x" }), "");
  for (const path of [".claude/process/inbox.jsonl", ".claude/process/curator-x.md", ".dotfiles/docs/process-log.md", ".claude/CLAUDE.md"])
    assert.match(run({ file_path: join(home, path), content: "x" }), /^The curator writes only its output: the path you were given, under .*\.claude\/process\/curator\. /, path);
  assert.equal(run({ command: "git log --oneline -5" }), "");
  assert.match(run({ command: "pnpm test" }), /^The curator runs only commands that read: /);
});

// the process-reviewer, held as the curator is: its report under
// ~/.claude/process/reviews, and commands that read (its record from
// `node --permission`)
test("reviewer-gate: the process-reviewer writes only its report, and runs only readers", () => {
  const home = scratchDir();
  const run = (tool_input) => {
    const ran = runHook("reviewer-gate", { cwd: home, agent_id: AGENT, agent_type: "process-reviewer", tool_input }, { env: { ...process.env, HOME: home } });
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
  };
  assert.equal(run({ file_path: join(home, ".claude/process/reviews/o-r-7.md"), content: "x" }), "");
  for (const path of [".claude/process/inbox.jsonl", ".claude/process/reviews", ".claude/process/curator/x.md"])
    assert.match(run({ file_path: join(home, path), content: "x" }), /^The process-reviewer writes only its report: the path you were given, under .*\.claude\/process\/reviews\. /, path);
  assert.equal(run({ command: "node --permission --allow-fs-read='*' ~/.claude/hooks/usage.mjs --record a1 | jq '.happened[] | select(.what == \"review\")'" }), "");
  assert.match(run({ command: "node ~/.claude/hooks/capture.mjs --report x.md" }), /^The process-reviewer runs only commands that read: /);
});

// the repeated-work labeller and finder, held as the process-reviewer is:
// each writes only its output under ~/.claude/process/repeats (a labeller
// that could write the jobs file could fit the rules to its labels)
test("reviewer-gate: the repeats-labeller and repeats-finder write only under the repeats folder", () => {
  const home = scratchDir();
  for (const [agent_type, what] of [["repeats-labeller", "labels"], ["repeats-finder", "proposals"]]) {
    const run = (tool_input) => {
      const ran = runHook("reviewer-gate", { cwd: home, agent_id: AGENT, agent_type, tool_input }, { env: { ...process.env, HOME: home } });
      return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
    };
    assert.equal(run({ file_path: join(home, ".claude/process/repeats/labels-2026-12-02/holdout/labels-pr-1.json"), content: "x" }), "");
    for (const path of [".claude/hooks/repeats-jobs.json", ".claude/process/inbox.jsonl", ".claude/process/repeats"])
      assert.match(run({ file_path: join(home, path), content: "x" }), new RegExp(`^The ${agent_type} writes only its ${what}: the path you were given, under .*\\.claude/process/repeats\\. `), path);
    assert.match(run({ command: "node ~/.claude/hooks/capture.mjs --report x.md" }), new RegExp(`^The ${agent_type} runs only commands that read: `));
  }
});

// L230: every held agent writes scratch files in its own folder, by an
// edit or a redirect, as SubagentStart tells it to; its output written
// there is turned down, naming where it goes. A target hidden by a `$`
// or a substitution, or relative, still isn't read as its folder
test("reviewer-gate: a held agent writes scratch files in its own folder, but not its output", () => {
  const home = scratchDir();
  const root = scratchDir();
  const own = join(root, "agents", AGENT);
  for (const agent_type of ["change-reviewer", "ux-reviewer", "curator", "process-reviewer", "repeats-labeller", "repeats-finder", "critical-reviewer"]) {
    const run = (tool_input) => {
      const ran = runHook("reviewer-gate", { cwd: home, agent_id: AGENT, agent_type, scratchpad_dir: root, tool_input }, { env: { ...process.env, HOME: home } });
      return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
    };
    assert.equal(run({ file_path: join(own, "notes.md"), content: "a list\n" }), "", agent_type);
    assert.equal(run({ command: `rg -n x ${home} > ${own}/hits.txt 2>&1` }), "", agent_type);
    assert.equal(run({ command: `git log --oneline | head -5 >> ${own}/log.txt` }), "", agent_type);
    for (const header of ["# Change review: feature @ abc1234, round 1, 0 to recheck", "# UX review: feature @ abc1234, pass 1, 0 to recheck", "# Process review: o/r#7, x", "# Curator: fast path, 2026-12-04"])
      assert.match(run({ file_path: join(own, "review.md"), content: `${header}\n` }), new RegExp(`^${own}/review\\.md opens with \`# [A-Za-z ]+:\`: it's your output, not a scratch file\\. The ${agent_type} writes it as `), `${agent_type}: ${header}`);
    assert.equal(run({ file_path: join(own, "review.txt"), content: "# Change review: x @ abc1234, round 1\n" }), "", "only a .md reads as output");
    assert.match(run({ file_path: join(root, "x.md"), content: "x" }), new RegExp(`, and scratch files in its own folder, ${own}\\. .* isn't one\\.`), agent_type);
    // file commands on its own folder, read past a variable and a for
    // loop's words (L243: 9 turn-downs a week of `S=<own>; mkdir -p $S`)
    for (const command of [
      `S=${own}; mkdir -p $S && cat > $S/x.txt <<'EOF'\na\nEOF`,
      `mkdir -p ${own}/a && cp ${own}/x.txt ${own}/a/ && rm -rf ${own}/old`,
      `for f in a b; do cat > ${own}/$f.txt <<'EOF'\nx\nEOF\ndone`,
      // a relative path from where every cd leaves it (pathsOf's dirOf)
      `cd ${root} && cd agents/${AGENT} && mkdir -p a && touch a/b`,
      `cd ${own} && (cd ${home} && ls) && touch b`,
      // a system program's full path names it (critical review C50)
      `/run/current-system/sw/bin/rm -rf ${own}/old`,
    ])
      assert.equal(run({ command }), "", `${agent_type}: ${command}`);
    for (const [command, why] of [
      [`cd ${own} && cd .. && touch b`, /names .*\/agents\/b, outside your own folder/],
      [`cd ${own} && (cd ${home} && touch b)`, /outside your own folder/],
      [`mkdir ${root}/x`, /names .*\/x, outside your own folder/],
      [`rm ${home}/f`, /names .*\/f, outside your own folder/],
      [`S=${root}; mkdir -p $S/x`, /outside your own folder/],
      [`for f in ${own}/a ${home}/b; do rm $f; done`, /names .*\/b, outside your own folder/],
      [`for f in $(ls); do rm ${own}/$f; done`, /can't read|isn't/],
      [`cat > $X/y <<'EOF'\na\nEOF`, /writes|can't read/],
      // paths from xargs' input, or none at all (round 1 F12: through on
      // its parent)
      [`find ${home} -name x | xargs rm -f`, /`xargs rm` gets its paths from its input/],
      [`cd ${own} && find ${home} | xargs -I{} rm {}`, /`xargs rm` gets its paths from its input/],
      [`cd ${own} && rm -f`, /`rm` names no path this can read/],
      // a program of its own named rm isn't the file command (C50)
      [`${own}/bin/rm -f ${own}/x`, /runs only commands that read/],
      // find's own writes are the files it finds (#89), in its folder too
      [`cd ${own} && find . -name x -delete`, /`find` acts on the files it finds, which this can't read/],
      [`find ${own} -name x -exec rm {} +`, /`find` acts on the files it finds, which this can't read/],
    ])
      assert.match(run({ command }), why, `${agent_type}: ${command}`);
  }
  const run = (command) => {
    const ran = runHook("reviewer-gate", { cwd: home, agent_id: AGENT, agent_type: "change-reviewer", scratchpad_dir: root, tool_input: { command } });
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
  };
  for (const command of [`rg x > ${root}/x.txt`, `rg x > $D/x.txt`, `rg x > ${own}/$(echo a).txt`, "rg x > hits.txt", `rg x > ${own}/../x.txt`])
    assert.match(run(command), /^The change-reviewer runs only commands that read: .*, or a file in your own scratch folder, at most\. Here `>/, command);
  // with no scratch folder given, a redirect stays a write
  const bare = runHook("reviewer-gate", { cwd: home, agent_id: AGENT, agent_type: "change-reviewer", tool_input: { command: `rg x > ${own}/x.txt` } });
  assert.match(JSON.parse(bare.stdout).hookSpecificOutput.permissionDecisionReason, /writes a file/);
});

// reviewer-gate holds the ux-reviewer to its review: a ux-review-*.md in
// a git dir's claude/ folder, which needn't exist yet (a prototype's
// branch has no survey), and nothing else (the old gate let every call
// through: red on it)
test("reviewer-gate: the ux-reviewer writes only a ux-review file in a git dir's claude/ folder", () => {
  const { repo } = scratchRepo();
  const gitDir = git(repo, "rev-parse", "--path-format=absolute", "--git-dir");
  assert.ok(!existsSync(join(gitDir, "claude")));
  const run = (file_path) => {
    const ran = runHook("reviewer-gate", { cwd: repo, agent_id: AGENT, agent_type: "ux-reviewer", tool_input: { file_path, content: "x" } });
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
  };
  assert.equal(run(join(gitDir, "claude/ux-review-feature.md")), "");
  for (const path of [join(repo, "claude/ux-review-x.md"), join(gitDir, "claude/review-x.md"), join(repo, "b.txt")])
    assert.match(run(path), /^The ux-reviewer writes only its review: the output path you were given, a ux-review-<branch>\.md in the git dir's claude\/ folder\. /, path);
});

// reviewer-gate holds the critical-reviewer to reading in the author's
// checkout, and lets it run anything in its own scratch folder, where its
// worktree is (L190; the old gate let every call through: red on it)
test("reviewer-gate: the critical-reviewer runs things only in its own copy", () => {
  const { repo } = scratchRepo();
  const survey = write(repo, "survey", "Change: x\n");
  const claude = dirname(survey);
  const root = scratchDir();
  const own = join(root, "agents", AGENT);
  const run = (tool_input) => {
    const ran = runHook("reviewer-gate", { cwd: repo, agent_id: AGENT, agent_type: "critical-reviewer", scratchpad_dir: root, tool_input });
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
  };
  const through = [
    "git log --oneline -5",
    `git -C ${repo} worktree add --detach ${own}/wt HEAD`,
    `S=${own}; cd $S/wt && pnpm install && timeout 600 pnpm test`,
    `cd ${own}/wt && node --test x.test.mjs > ${own}/test.log 2>&1`,
    `git -C ${own}/wt add -N . && git -C ${own}/wt diff > ${claude}/critical-review-feature.patch`,
    `mkdir -p ${own}/logs && rm -rf ${own}/old`,
    `git -C ${repo} worktree remove --force ${own}/wt`,
    `cd ${own}/wt && git checkout HEAD~1 -- b.txt && git commit -qam x && git reset -q --hard HEAD~1`,
    `cd ${own}/wt && git checkout -q --detach HEAD~1 && git switch -d HEAD && git rebase --onto HEAD~2 HEAD~1`,
  ];
  for (const command of through) assert.equal(run({ command }), "", command);
  for (const file_path of [join(claude, "critical-review-feature.md"), join(claude, "critical-review-feature.patch"), join(own, "wt/x.test.mjs")])
    assert.equal(run({ file_path, content: "x" }), "", file_path);

  const denied = [
    ["pnpm test", /`pnpm` runs in .*, outside your own copy/],
    [`git -C ${repo} checkout main`, /`git` runs in .*, outside your own copy/],
    [`cd ${own}/wt && git -C ${repo} stash`, /`git` runs in .*, outside your own copy/],
    [`cd ${own}/wt && rm ${repo}/b.txt`, /names .*b\.txt, outside your own folder/],
    [`rm b.txt`, /names .*b\.txt, outside your own folder/],
    [`cd ${own}/wt && find ${repo} | xargs rm -f`, /`xargs rm` gets its paths from its input/], // round 1 F12
    [`cd $X/wt && pnpm test`, /outside your own copy|can't read/],
    [`cd ${own}/wt && git log > ${repo}/log.txt`, /writes outside your own folder/],
    [`git -C ${repo} worktree add ${own}/wt HEAD`, /outside your own copy/], // not detached: a branch in the author's repo
    // a worktree named by a substitution, which this can't read, isn't one
    // it knows is in the copy (change review F12: from the copy, the author's
    // checkout was removed)
    [`cd ${own}/wt && git worktree remove --force $(echo ${repo})`, /`git worktree` changes what every worktree of the repo shares/],
    [`git -C ${repo} worktree add --detach ${repo}/../wt HEAD`, /outside your own copy/],
    // in its copy, git that changes what the author's worktrees share too
    // (round 1 F9: red on the old gate)
    [`git -C ${own}/wt stash pop`, /`git stash` changes what every worktree of the repo shares/],
    [`cd ${own}/wt && git push origin HEAD:refs/heads/main`, /`git push` changes what every worktree of the repo shares/],
    // git named by a path is git (critical review, recheck 5's polish)
    [`cd ${own}/wt && /nix/var/nix/profiles/system/sw/bin/git push origin HEAD:refs/heads/main`, /`git push` changes what every worktree of the repo shares/],
    [`git -C ${own}/wt branch -D feature`, /`git branch` changes what every worktree/],
    [`cd ${own}/wt && git -c x.y=z checkout -B main`, /`git checkout -B` can put your copy on a branch/],
    // a branch checked out or rebased in the copy, so a commit moves it
    // (the later pass's F12: red at its parent)
    [`cd ${own}/wt && git checkout --track origin/x`, /`git checkout --track` can put your copy on a branch/],
    [`cd ${own}/wt && git checkout -qb x`, /`git checkout -qb` can put your copy on a branch/],
    [`cd ${own}/wt && git checkout feature`, /`git checkout` can put your copy on a branch.*keep HEAD detached/],
    [`cd ${own}/wt && git switch feature`, /`git switch` can put your copy on a branch/],
    [`cd ${own}/wt && git rebase origin/main feature`, /`git rebase origin\/main feature` can put your copy on a branch/],
    [`cd ${own}/wt && git rebase --update-refs origin/main`, /`git rebase --update-refs origin\/main` can put/],
  ];
  for (const [command, why] of denied) {
    const said = run({ command });
    assert.match(said, /^The critical-reviewer runs only commands that read in the author's checkout \(/, command);
    assert.ok(said.includes(`worktree add --detach ${own}/wt <commit>`), command);
    assert.match(said, why, command);
  }
  for (const file_path of [join(repo, "b.txt"), join(claude, "review-feature.md"), join(root, "x.log")])
    assert.match(run({ file_path, content: "x" }), new RegExp(`^The critical-reviewer writes only its review and its tests' patch .*, and scratch files in its own folder, ${own}\\. `), file_path);
  // a plan pass's header records the Design it read, by Write or Edit
  // (round 1's F10: one without it turned off L210's wait and cap)
  const review = join(claude, "critical-review-feature.md");
  const design = lib.designOf("Change: x\n");
  const NO_DESIGN = new RegExp(`^A critical plan pass's header records the Design it read: put \`design ${design}\` in its first line`);
  assert.match(run({ file_path: review, content: "# Critical review: feature @ abc1234, plan, 1 to recheck\n" }), NO_DESIGN);
  assert.equal(run({ file_path: review, content: `# Critical review: feature @ abc1234, plan, design ${design}, 1 to recheck\n` }), "");
  // at any length from 7, as lib's passOf reads it (change review F16)
  assert.equal(run({ file_path: review, content: `# Critical review: feature @ abc1234, plan, design ${design}0123, 1 to recheck\n` }), "");
  assert.equal(run({ file_path: review, content: "# Critical review: feature @ abc1234, diff, 1 to recheck\n" }), "", "a diff pass names no design");
  writeFileSync(review, `# Critical review: feature @ abc1234, plan, design ${design}, 1 to recheck\n## Findings\n`);
  assert.match(run({ file_path: review, old_string: `, design ${design}`, new_string: "" }), NO_DESIGN, "an Edit that drops it");
  assert.equal(run({ file_path: review, old_string: "## Findings", new_string: "## Findings\nC1. a" }), "", "an Edit below the header");
  // with no scratch folder, it says so, and names no folder
  const bare = runHook("reviewer-gate", { cwd: repo, agent_id: AGENT, agent_type: "critical-reviewer", tool_input: { command: "pnpm test" } });
  const said = JSON.parse(bare.stdout).hookSpecificOutput.permissionDecisionReason;
  assert.match(said, /Here this agent was given no scratch folder\./);
  assert.doesNotMatch(said, /under null/);
});

// L236: a review's Previous findings each close with a word of lib's
// CLOSINGS, held where the review is written, as the gates read only that
// word. The refused shapes are real ones: 78859f00's critical review
// (`met, built`, `coordinator's ruling stands`), e64d78cb's (`fixed
// elsewhere: in the samples` passes), #85's labelled parts
test("reviewer-gate: a review's closings open with a listed word, for each reviewer that writes one", () => {
  const { repo } = scratchRepo();
  write(repo, "survey", "Change: x\n");
  const run = (agent_type, kind, content) => {
    const ran = runHook("reviewer-gate", { cwd: repo, agent_id: AGENT, agent_type, tool_input: { file_path: stateFile(repo, kind, BRANCH), content } });
    return ran.stdout ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
  };
  const review = (previous) => `# Change review: ${BRANCH} @ abc1234, recheck 1, 0 to recheck\n## Previous findings\n${previous}## Findings\n- F9 a finding's own bullet → met\n## Searched\n- rg x → met\n`;
  const fine = [
    "- F1 [recheck] a → fixed in abc1234",
    "- F2 b → fixed in the survey",
    "- F3 c → fixed elsewhere: in the samples",
    "- F4 d → open: (a) is fixed in abc1234, (b) still",
    "- F5 e → reopened: g undoes it",
    "- F6 f → held: still wrong",
    "- F7 g → conceded: rare",
    "- F8 h → turned down: not this change's",
    '- F10 i quotes `→ met` in code → ruled by the user: "leave it"',
  ];
  assert.equal(run("change-reviewer", "review", review(`${fine.join("\n")}\n`)), "");
  assert.equal(run("change-reviewer", "plan-review", review("")), "", "a plan review has none");
  const LISTED = /'s Previous findings: .* its closing with no listed word\. Each closing, after its line's last → \(outside code\), opens with one of `fixed in <sha>`, `fixed \(<shot>\)`.*The gates read only that word\.$/;
  for (const line of ["- F1 [recheck] a → met, built: the held group", "- F1 a → coordinator's ruling stands: no floor", "- F1 a → (a) fixed in abc1234; (b) open: still", "- F1 a → fixed: the survey answers it", "- F1 a → answered: issues #416", "- F1 a with no arrow"]) {
    const said = run("change-reviewer", "review", review(`${line}\n`));
    assert.match(said, LISTED, line);
    assert.ok(said.includes(`\`${line}\``), line);
  }
  // the UX template's own word passes, and the critical-reviewer's file is
  // checked after its header
  assert.equal(run("ux-reviewer", "ux-review", `# UX review: ${BRANCH} @ abc1234, pass 2, 0 to recheck\n## Previous findings\n- U1 [recheck] a → fixed (web-1.png)\n`), "");
  assert.match(run("ux-reviewer", "ux-review", `# UX review: ${BRANCH} @ abc1234, pass 2, 0 to recheck\n## Previous findings\n- U1 a → fixed for case 7\n`), LISTED);
  assert.match(run("critical-reviewer", "critical-review", `# Critical review: ${BRANCH} @ abc1234, diff, 0 to recheck\n## Previous findings\n- C3 a → met, built\n`), LISTED);
  // an Edit is read as it leaves the file
  const file = write(repo, "review", review(`${fine[0]}\n`));
  const edit = (old_string, new_string) => JSON.parse(runHook("reviewer-gate", { cwd: repo, agent_id: AGENT, agent_type: "change-reviewer", tool_input: { file_path: file, old_string, new_string } }).stdout || "null");
  assert.match(edit("fixed in abc1234", "fixed.").hookSpecificOutput.permissionDecisionReason, LISTED);
  assert.equal(edit("fixed in abc1234", "conceded: rare"), null);
});

// capture.mjs writes one raw signal to ~/.claude/process/inbox.jsonl, with
// its id, the session Claude Code sets, and the checkout's folder; a kind
// it doesn't know, or nothing said, writes nothing
test("capture: one signal to the inbox, and nothing for a bad call", () => {
  const home = scratchDir();
  const { repo } = scratchRepo();
  const inbox = join(home, ".claude/process/inbox.jsonl");
  const capture = (text, ...args) => runHook("capture", undefined, { args, input: text, cwd: repo, env: { ...process.env, HOME: home, CLAUDE_CODE_SESSION_ID: "s1" } });
  // the user's words as written: a backtick span and a $ the shell would
  // have run and expanded in a double-quoted flag, an apostrophe, two lines
  const said = "no, run `date +%Y` first and keep $HOME out\nit's global";
  const ran = capture(`said: ${said}\nproposed: a repo rule\n`, "--kind", "correction");
  assert.equal(ran.status, 0, ran.stderr);
  const [signal, ...more] = readFileSync(inbox, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(more.length, 0);
  assert.match(signal.id, /^[0-9a-f]{8}$/);
  assert.match(ran.stdout, new RegExp(`^captured correction signal ${signal.id} in `));
  assert.deepEqual({ ...signal, id: 0, at: 0 }, { id: 0, at: 0, session: "s1", project: basename(repo), source: "capture", kind: "correction", said, proposed: "a repo rule", note: "" });
  for (const [text, ...args] of [["said: x", "--kind", "gripe"], ["proposed: x", "--kind", "important"], ["", "--kind", "important"], ["note: x", "--kind", "cost", "--source", "pass"], ["said: x", "--kind", "cost", "--said", "x"]]) {
    const bad = capture(text, ...args);
    assert.equal(bad.status, 1, args.join(" "));
    assert.match(bad.stderr, /^capture: /);
  }
  assert.equal(readFileSync(inbox, "utf8").split("\n").filter(Boolean).length, 1);
});

// a process review's report goes in whole: one cost signal per cause, its
// project the report's own; a report missing what it needs writes nothing
test("capture --report: one signal per cause of a process review", () => {
  const home = scratchDir();
  const inbox = join(home, ".claude/process/inbox.jsonl");
  const report = join(home, "o-r-7.md");
  const capture = () => runHook("capture", undefined, { args: ["--report", report], cwd: home, env: { ...process.env, HOME: home, CLAUDE_CODE_SESSION_ID: "s1" } });
  writeFileSync(
    report,
    [
      "# Process review: o/r#7, a title",
      "Project: r",
      "Workstream: a1 · merged 2026-12-02",
      "",
      "## Causes",
      "1. **The design review has no check for where a rule runs** (40% of the cost; first time)",
      "   What churned: six passes",
      "   Fix: the ui skill's design review asks where each rule runs; saves ~3 passes",
      "2. **A gate turned down a rename** (5%; first time)",
      "   Fix: drop the rule",
      "",
      "## Not followed",
      "1. **not a cause** here",
      "   Fix: nothing",
    ].join("\n"),
  );
  const ran = capture();
  assert.equal(ran.status, 0, ran.stderr);
  const signals = readFileSync(inbox, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.match(ran.stdout, new RegExp(`^captured 2 cost signals \\(${signals.map((s) => s.id).join(", ")}\\) in `));
  assert.deepEqual(
    signals.map(({ id, at, ...rest }) => rest),
    [
      { session: "s1", project: "r", source: "review", kind: "cost", said: "", proposed: "the ui skill's design review asks where each rule runs; saves ~3 passes", note: `The design review has no check for where a rule runs (process review of o/r#7, cause 1: ${report})` },
      { session: "s1", project: "r", source: "review", kind: "cost", said: "", proposed: "drop the rule", note: `A gate turned down a rename (process review of o/r#7, cause 2: ${report})` },
    ],
  );
  writeFileSync(report, "# Process review: o/r#7, a title\n\n## Causes\n1. **x**\n");
  const bad = capture();
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^capture: the report needs a Project: line /);
  assert.equal(readFileSync(inbox, "utf8").split("\n").filter(Boolean).length, 2);
  // the repeats-finder's proposals (and repeats.mjs --save's table) go in
  // the same way, their source jobs
  writeFileSync(
    report,
    [
      "# Repeated work: proposals 2026-12-09",
      "",
      "Project: dotfiles",
      "",
      "## Causes",
      "",
      "1. **Take screenshots for a PR: 30 runs in 9 agents, 2.1M weighted, built by hand**",
      "   Description: from the first pr:shots run to the table in the body",
      "   Episodes: agent a1: pnpm pr:shots ·",
      "   Fix: name it in repeats-jobs.json and label it",
    ].join("\n"),
  );
  const finder = capture();
  assert.equal(finder.status, 0, finder.stderr);
  const proposal = JSON.parse(readFileSync(inbox, "utf8").split("\n").filter(Boolean).at(-1));
  assert.deepEqual(
    { source: proposal.source, project: proposal.project, proposed: proposal.proposed, note: proposal.note },
    {
      source: "jobs",
      project: "dotfiles",
      proposed: "name it in repeats-jobs.json and label it",
      note: `Take screenshots for a PR: 30 runs in 9 agents, 2.1M weighted, built by hand (repeated work, proposals 2026-12-09, cause 1: ${report})`,
    },
  );
});

// user-words.mjs gives a starting ux-reviewer the user's own words from
// the inbox: this project's, of the last 14 days, correction, decision or
// important, `said` alone, in a file its context names; other agents, other
// projects, old signals and Claude's own fields stay out
test("user-words: the user's recent words, said alone, for a ux-reviewer", () => {
  const home = scratchDir();
  const root = scratchDir();
  const { repo } = scratchRepo();
  const inbox = join(home, ".claude/process/inbox.jsonl");
  mkdirSync(dirname(inbox), { recursive: true });
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 20 * 86400000).toISOString();
  const signal = (id, fields) => JSON.stringify({ id, at: now, session: "s", project: basename(repo), source: "capture", kind: "correction", said: `said ${id}`, proposed: "PROPOSED", note: "NOTE", ...fields });
  writeFileSync(
    inbox,
    [
      signal("a1", {}),
      signal("a2", { kind: "decision", said: "two\nlines" }),
      signal("b1", { project: "elsewhere" }),
      signal("b2", { at: old }),
      signal("b3", { kind: "cost" }),
      signal("b4", { source: "lessons" }),
      signal("b5", { said: "" }),
      "not json",
    ].join("\n") + "\n",
  );
  const run = (agent_type) => runHook("user-words", { hook_event_name: "SubagentStart", agent_id: AGENT, agent_type, scratchpad_dir: root, cwd: repo }, { env: { ...process.env, HOME: home } }).stdout;
  assert.equal(run("change-reviewer"), "");
  const said = JSON.parse(run("ux-reviewer")).hookSpecificOutput.additionalContext;
  const file = join(root, "agents", AGENT, "user-words.txt");
  assert.match(said, new RegExp(`2 signals, their own words only\\): ${file}\\.`));
  assert.deepEqual(lines(readFileSync(file, "utf8")), [`a1 (${now.slice(0, 10)}, correction): said a1`, `a2 (${now.slice(0, 10)}, decision): two lines`]);
});

// on main, a checkout whose origin is on GitHub takes no edits: a change
// there reaches main by PR, so the gate says to branch first, whatever
// survey there is (the old gate let a surveyed change through on main:
// red on it), and change-check says so too. With no origin, or one off
// GitHub, main's survey is the session's, as before
test("survey-gate on main: branch first where origin is on GitHub; elsewhere the session's survey", () => {
  const run = (hook, repo) => {
    const ran = runHook(hook, { tool_input: { file_path: join(repo, "b.txt"), content: "x\n" }, cwd: repo, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout) : null;
  };
  const edit = (repo) => run("survey-gate", repo)?.hookSpecificOutput.permissionDecisionReason ?? null;
  const onMain = () => {
    const repo = scratchDir();
    git(repo, "init", "-qb", "main");
    commit(repo, "b.txt", "b\n");
    return repo;
  };
  // a reviewed survey for the work checked out
  const surveyed = (repo) => {
    const { key } = workOf(repo, { session_id: "s" });
    writeFileSync(stateFile(repo, "survey", key), "Change: b.\nFiles: b.txt\n");
    writeFileSync(stateFile(repo, "plan-review", key), "# Change review: plan\n");
  };
  const BRANCH_FIRST =
    /^This edit is turned down: branch first: main takes no edits in a checkout whose origin is on GitHub \(o\/r\), where a change reaches main by PR; .*`git worktree add -b <name> <path> origin\/main`/;

  const github = onMain();
  withOrigin(github);
  assert.match(edit(github) ?? "", BRANCH_FIRST, "no survey");
  surveyed(github);
  assert.match(edit(github) ?? "", BRANCH_FIRST, "a surveyed change on main");
  writeFileSync(join(github, "b.txt"), "x\n");
  assert.match(run("change-check", github)?.systemMessage ?? "", /^Branch main changes 1 files, but branch first: /);
  // a write it can't read: the hold on main leads, then why this command (#89; ux design review U2)
  const shell = runHook("survey-gate", { tool_name: "Bash", tool_input: { command: "git ls-files | xargs rm -f" }, cwd: github, session_id: "s" });
  assert.match(
    JSON.parse(shell.stdout || "{}").hookSpecificOutput?.permissionDecisionReason ?? "",
    /^This command is turned down: branch first: main takes no edits .*`git worktree add -b <name> <path> origin\/main`.*\. It may write files in \S+, and this can't tell which: `xargs rm` gets its paths from its input, which this can't read; run it from your scratch folder if it writes only there\.$/,
  );
  git(github, "switch", "-qc", BRANCH);
  assert.match(edit(github) ?? "", NO_SURVEY, "a branch takes the usual flow");
  surveyed(github);
  assert.equal(edit(github), null);

  const local = onMain();
  assert.equal(workOf(local, { session_id: "s" }).key, "main-s");
  assert.match(edit(local) ?? "", /there is no survey for main/);
  surveyed(local);
  assert.equal(edit(local), null, "no origin: the session's survey, as before");

  const elsewhere = onMain();
  git(elsewhere, "remote", "add", "origin", join(scratchDir(), "elsewhere.git"));
  surveyed(elsewhere);
  assert.equal(edit(elsewhere), null, "an origin off GitHub: the same");
});

// a git-ignored file on main reaches no commit or PR (a checkout's own
// .claude/settings.local.json configures only that checkout's sessions),
// so branch-first leaves it the flow it had: the session's survey, or a
// dictated one (review round 1 F7: branch-first turned it down, red on
// it); a tracked file there, or a new one nothing ignores, still branches
// first. The ignore is the global one, home.nix's `programs.git.ignores`
// (Home Manager writes it to ~/.config/git/ignore, git's default
// core.excludesFile), not the checkout's .gitignore, which most of the
// user's checkouts lack (review round 2 F7): the test reads that list from
// home.nix and hands it to git as core.excludesFile
test("survey-gate on main: a git-ignored file keeps the session's flow; a tracked one still branches first", () => {
  const SAID = "add a deny rule for Bash(rm *) here";
  const repo = scratchDir();
  git(repo, "init", "-qb", "main");
  const ignores = readFileSync(join(HOOKS, "../../../home.nix"), "utf8").match(/^\s*ignores = \[([^\]]*)\];/m)?.[1].match(/"[^"]*"/g)?.map((name) => JSON.parse(name)) ?? [];
  const excludes = join(scratchDir(), "ignore");
  writeFileSync(excludes, ignores.map((name) => `${name}\n`).join(""));
  git(repo, "config", "core.excludesFile", excludes);
  commit(repo, "b.txt", "b\n");
  withOrigin(repo);
  mkdirSync(join(repo, ".claude"));
  const local = join(repo, ".claude/settings.local.json");
  writeFileSync(local, "{}\n");
  const transcript = join(scratchDir(), "t.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "user", origin: { kind: "human" }, message: { role: "user", content: SAID } })}\n`);
  const edit = (file_path, content) => {
    const ran = runHook("survey-gate", { tool_input: { file_path, content }, cwd: repo, session_id: "s", transcript_path: transcript });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const denied = `${JSON.stringify({ permissions: { deny: ["Bash(rm *)"] } }, null, 2)}\n`;
  const BRANCH_FIRST = /^This edit is turned down: branch first: /;
  assert.match(edit(local, denied) ?? "", /^Before this edit, there is no survey for main: /, "no survey: the usual turn-down");
  writeFileSync(stateFile(repo, "survey", "main-s"), `dictated: "${SAID}" .claude/settings.local.json\n`);
  assert.equal(edit(local, denied), null, "a dictated edit of the ignored file");
  assert.match(edit(join(repo, "b.txt"), "x\n") ?? "", BRANCH_FIRST, "a tracked file");
  assert.match(edit(join(repo, "c.txt"), "x\n") ?? "", BRANCH_FIRST, "a new file nothing ignores");
});

// review-gate's gh pr ready <number>: gh names the PR's branch, and the
// gate checks the worktree it's checked out in, from any checkout of the
// repo (L214; the old gate turned every number down); and the PR's body on
// GitHub is the body file it checks (L215)
// L231: the gate knows each closing it asks for, so --closings prints the
// body's lines, and a closing it turns down comes back with the line it
// takes: the review's word, a commit that names the finding, or `listed`
// for a later pass's polish; an open finding is named, exit 1. What the
// review still holds stays open whatever a commit says: a recheck it owes,
// and a commit it already read (round 1 F11). A plain `open` closes on a
// commit after the review, as no pass comes for it, and the review's own
// `fixed` closes on the commit it read (recheck 1 F18)
test("review-gate: --closings prints each finding's line, and a turned-down closing gets the one it takes", () => {
  const state = scratchRepo({
    review: true,
    header: "recheck 1, 1 to recheck",
  });
  commit(state.repo, "h.txt", "h\n");
  git(state.repo, "commit", "-q", "--amend", "-m", "Fix: h (F8)");
  const h = git(state.repo, "rev-parse", "--short", "HEAD");
  commit(state.repo, "g.txt", "g\n");
  git(state.repo, "commit", "-q", "--amend", "-m", "Fix: g (F6)");
  const head = git(state.repo, "rev-parse", "--short", "HEAD");
  const review = (sha, previous, findings) => write(state.repo, "review", `# Change review: ${BRANCH} @ ${sha}, recheck 1, 1 to recheck\n## Previous findings\n${previous}## Findings\n${findings}`);
  review(head, `- F1 [recheck] a guard drops → fixed in ${head}\n- F2 b says \`turned down\` → conceded: rare\n- F3 [recheck] c → open: still wrong\n- F7 f → open: still bad\n- F8 [recheck] h → fixed (the shot shows it)\n- F9 i → fixed in ${h}, the rest in the survey\n`, "F4. [polish] d\nF5. [recheck] e reads the wrong file — b.txt\nF6. g reads the wrong file — g.txt\n");
  commit(state.repo, "e.txt", "e\n");
  git(state.repo, "commit", "-q", "--amend", "-m", "Fix: e (F5)");
  const fixed = git(state.repo, "rev-parse", "--short", "HEAD");
  const closings = (cwd, ...args) => runHook("review-gate", undefined, { cwd, args: ["--closings", ...args] });

  let ran = closings(state.repo);
  assert.equal(ran.status, 1, "F3 is still open");
  assert.deepEqual(ran.stdout.trim().split("\n"), [
    `- Review: F1 a guard drops → fixed in ${head}`,
    "- Review: F2 b says `turned down` → conceded: rare",
    `F3: open in ${stateFile(state.repo, "review", BRANCH)}: it owes a recheck (\`[recheck]\`, or a critical finding but \`[polish]\`): fix it, its commit's subject naming F3, and its reviewer's next pass gives its word`,
    `F7: open in ${stateFile(state.repo, "review", BRANCH)}: no closing yet: fix it, its commit's subject naming F7, or put your case to its reviewer's next pass`,
    `- Review: F8 h → fixed in ${h}`,
    `- Review: F9 i → fixed in ${h}, the rest in the survey`,
    "- Review: F4 d → listed",
    `F5: open in ${stateFile(state.repo, "review", BRANCH)}: it owes a recheck (\`[recheck]\`, or a critical finding but \`[polish]\`): fix it, its commit's subject naming F5, and its reviewer's next pass gives its word`,
    `F6: open in ${stateFile(state.repo, "review", BRANCH)}: no closing yet: fix it, its commit's subject naming F6, or put your case to its reviewer's next pass`,
  ]);
  commit(state.repo, "c.txt", "c\n");
  git(state.repo, "commit", "-q", "--amend", "-m", "Fix: c (F3)");
  const c = git(state.repo, "rev-parse", "--short", "HEAD");
  assert.match(closings(state.repo).stdout, /^F3: open in .*: it owes a recheck/m, "a commit doesn't overrule the recheck it owes");
  commit(state.repo, "f.txt", "f\n");
  git(state.repo, "commit", "-q", "--amend", "-m", "Fix: f (F7)");
  const f7 = git(state.repo, "rev-parse", "--short", "HEAD");
  assert.ok(closings(state.repo).stdout.includes(`- Review: F7 f → fixed in ${f7}\n`), "a plain open closes on a commit after the review");
  // a tag counts where it's set, after the id, not in a finding's words
  const tags = (findings) => {
    review(head, "", findings);
    return closings(state.repo).stdout.trim().split("\n").at(-1);
  };
  assert.equal(tags("F7. f marks `[recheck]` where `[polish]` belongs\n"), `- Review: F7 f marks \`[recheck]\` where \`[polish]\` belongs → fixed in ${f7}`);
  assert.match(tags("F7. [recheck] f\n"), /^F7: open in .*: it owes a recheck/);
  // a word is the review's after its last → outside code, and a sha it
  // quotes past a part that holds the finding doesn't close it (recheck 2
  // F18's line, F19)
  assert.equal(tags(`- F7 [recheck] f → fixed in ${h}: a \`→ open:\` case\n`), `- Review: F7 f → fixed in ${h}: a \`→ open:\` case`);
  assert.match(tags(`- F7 [recheck] f → reopened: g undoes what was fixed in ${h}\n`), /^F7: open in .*: it owes a recheck/);
  // the word that opens a closing covers the whole finding, so one with a
  // part still holding it opens with that part's word (L236), and a sha
  // it quotes further on doesn't close it; a backtick with no closer is
  // plain text (recheck 3 F21)
  assert.match(tags(`- F7 [recheck] f → open: (b) still, though (a) is fixed in ${h}\n`), /^F7: open in .*: it owes a recheck/);
  assert.equal(tags(`- F7 [recheck] f quotes \` alone → fixed in ${h}\n`), `- Review: F7 f quotes \` alone → fixed in ${h}`);
  // a note that opens with the finding's possessive isn't its line, so its
  // → isn't the review's word on it (the landing PR's review, F20's reach)
  assert.equal(tags(`- F7 [recheck] f → fixed in ${h}\n- F7's reach: rg x → one call\n`), `- Review: F7 f → fixed in ${h}`);
  commit(state.repo, "g2.txt", "g\n");
  git(state.repo, "commit", "-q", "--amend", "-m", "Fix: g again (F6)");
  const g = git(state.repo, "rev-parse", "--short", "HEAD");
  // the recheck gives its word on F3 and F5
  review(c, `- F1 [recheck] a guard drops → fixed in ${head}\n- F2 b says \`turned down\` → conceded: rare\n- F3 [recheck] c → fixed in ${c}\n- F7 f → open: still bad\n- F8 [recheck] h → fixed (the shot shows it)\n- F9 i → fixed in ${h}, the rest in the survey\n- F4 [polish] d\n- F5 [recheck] e reads the wrong file → fixed in ${fixed}\n- F6 g reads the wrong file\n`, "");
  // from another worktree, by the branch's name
  const elsewhere = join(scratchDir(), "main");
  git(state.repo, "worktree", "add", "-q", elsewhere, "main");
  ran = closings(elsewhere, BRANCH);
  assert.equal(ran.status, 0, ran.stderr);
  const lines = ran.stdout.trim().split("\n");
  assert.deepEqual(lines.slice(2), [`- Review: F3 c → fixed in ${c}`, `- Review: F7 f → fixed in ${f7}`, `- Review: F8 h → fixed in ${h}`, `- Review: F9 i → fixed in ${h}, the rest in the survey`,"- Review: F4 d → listed", `- Review: F5 e reads the wrong file → fixed in ${fixed}`, `- Review: F6 g reads the wrong file → fixed in ${g}`]);
  assert.match(closings(elsewhere, "nope").stderr, /^review-gate: nope is checked out in no worktree of this repo/);
  assert.match(closings(state.repo, "a", "b").stderr, /^Usage: /);

  // its lines pasted, the closings pass (the recheck still owed holds it)
  const reason = (body) => {
    write(state.repo, "pr-body", prBody(git(state.repo, "rev-parse", "HEAD"), body));
    const out = runHook("review-gate", { cwd: state.repo, tool_input: { command: `gh pr create --body-file ${stateFile(state.repo, "pr-body", BRANCH)}` } }).stdout;
    return out ? JSON.parse(out).hookSpecificOutput.permissionDecisionReason : null;
  };
  assert.match(reason(`${lines.join("\n")}\n`), /has 1 to recheck/);
  // a closing copied wrong comes back with the line it takes
  const wrong = reason(`${lines.join("\n").replace("conceded: rare", "turned down: rare").replace("→ listed", "→ fixed").replace(`→ fixed in ${h}, the rest`, `→ open: still, though fixed in ${h}, the rest`)}\n`);
  assert.match(wrong, /F9: its closing still holds it \(`open`\)/, "a sha it quotes doesn't close a line that holds it (recheck 2 F19)");
  assert.match(wrong, /F2: it says `turned down`, but the review's own word on it doesn't[^;]*\(it takes `- Review: F2 b says `turned down` → conceded: rare`\)/);
  assert.match(wrong, /F4: it says fixed, but in no commit on this branch[^;]*\(it takes `- Review: F4 d → listed`\)/);
  assert.match(wrong, /`node ~\/\.claude\/hooks\/review-gate\.mjs --closings` prints each line\. /);
  // a long finding's line is cut before a code span, not inside it, so the
  // gate finds its → again (recheck 3 F21)
  const head2 = git(state.repo, "rev-parse", "--short", "HEAD");
  write(state.repo, "review", `# Change review: ${BRANCH} @ ${head2}, recheck 2, 0 to recheck\n## Previous findings\n- F10 the reader of each closing line in the body skips \`what sits after a quoted arrow\` → conceded: \`rare\` here\n## Findings\n`);
  const long = closings(state.repo).stdout.trim();
  assert.equal(long, "- Review: F10 the reader of each closing line in the body skips… → conceded: `rare` here");
  assert.equal(reason(`${long}\n`), null);
});

// L231 (.dotfiles#49's first ask): a body the create's own command writes
// by heredoc into its file is read from the heredoc, as the gate runs
// before the command writes it
test("review-gate: gh pr create reads a body its own command writes by heredoc", () => {
  const { repo } = scratchRepo({ review: true });
  const file = stateFile(repo, "pr-body", BRANCH);
  const full = git(repo, "rev-parse", "HEAD");
  const reason = (command) => {
    const out = runHook("review-gate", { cwd: repo, tool_input: { command } }).stdout;
    return out ? JSON.parse(out).hookSpecificOutput.permissionDecisionReason : null;
  };
  for (const flags of ["--draft ", ""])
    assert.equal(reason(`cat > ${file} <<'EOF'\n${BODY(full)}EOF\ngh pr create ${flags}--body-file ${file}`), null, `${flags}: its heredoc is the body`);
  assert.match(reason(`cat > ${file} <<'EOF'\n${prBody(full, undefined, { problem: null })}EOF\ngh pr create --body-file ${file}`), /isn't in the shape .*no `\*\*Problem:\*\*`/, "the heredoc's text is what's checked");
  assert.match(reason(`gh pr create --draft --body-file ${file}\ncat > ${file} <<'EOF'\n${BODY(full)}EOF`), /^Write the PR body for /, "a heredoc after the create isn't written yet");
  assert.match(reason(`cat > /tmp/other.md <<'EOF'\n${BODY(full)}EOF\ngh pr create --draft --body-file ${file}`), /^Write the PR body for /, "a heredoc into another file");
  assert.equal(reason(`cat >| ${file} <<'EOF'\n${BODY(full)}EOF\ngh pr create --body-file ${file}`), null, "`>|` truncates as `>` does");
  assert.match(reason(`cat >> ${file} <<'EOF'\n${BODY(full)}EOF\ngh pr create --draft --body-file ${file}`), /^Write the PR body for /, "`>>` appends to what the file holds, so the heredoc isn't the body (F15)");
  // into a file named by a variable (L243)
  assert.equal(reason(`F=${file}; cat > $F <<'EOF'\n${BODY(full)}EOF\ngh pr create --draft --body-file ${file}`), null, "`F=<file>; cat > $F`");
  assert.match(reason(`F=/tmp/other.md; cat > $F <<'EOF'\n${BODY(full)}EOF\ngh pr create --draft --body-file ${file}`), /^Write the PR body for /, "a variable naming another file");
});

// a variable's value and a for loop's words put in, as the shell runs
// them (L243); a loop over words this can't read is left as written
test("expansions: each text a command runs as", () => {
  assert.deepEqual(expansions("S=/a/b; cat > $S/x"), ["S=/a/b; cat > /a/b/x"]);
  assert.deepEqual(expansions('S="/a b"; ls "$S" ${S}/c'), ['S="/a b"; ls "/a b" /a b/c']);
  assert.deepEqual(expansions("for f in a b; do rm $f; done"), ["for f in a b; do rm a; done", "for f in a b; do rm b; done"]);
  assert.deepEqual(expansions("for f in $(ls); do rm $f; done"), ["for f in $(ls); do rm $f; done"]);
  assert.deepEqual(expansions("rg x"), ["rg x"]);
});

test("retryKey: a shell call's retry is its command word, past every leading cd", () => {
  const key = (command) => steps.retryKey({ name: "Bash", input: { command } });
  assert.equal(key("cd /r && cd web && pnpm test"), "$ pnpm");
  assert.equal(key("cd /r; pnpm test"), "$ pnpm");
  assert.equal(key("pnpm test"), "$ pnpm");
});

test("review-gate: gh pr ready <number> checks the PR's own checkout, found by its branch", () => {
  const { repo, body } = scratchRepo({ review: true, body: BODY });
  withOrigin(repo);
  const elsewhere = join(scratchDir(), "main");
  git(repo, "worktree", "add", "-q", elsewhere, "main");
  // gh's answer, the body as GitHub keeps it (no last newline) unless given
  const ready = (pr, command = "gh pr ready 12") => {
    const answer = join(scratchDir(), "pr.json");
    writeFileSync(answer, JSON.stringify({ body: readFileSync(body, "utf8").trim(), ...pr }));
    const { bin } = fakeCommand("gh", `cat '${answer}'`);
    const ran = runHook("review-gate", { tool_input: { command }, cwd: elsewhere, session_id: "s" }, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const feature = { headRefName: BRANCH, isCrossRepository: false };
  assert.equal(ready(feature), null);
  assert.equal(ready(feature, "gh pr ready #12"), null);
  // the checks run on feature's checkout: its open doc note holds it
  write(repo, "doc-notes", NOTES_OPEN);
  assert.match(ready(feature) ?? "", NOTES_UNWRITTEN);
  assert.match(ready({ headRefName: "gone", isCrossRepository: false }) ?? "", /; here PR 12's branch, gone, is checked out in no worktree of this repo\./);
  assert.match(ready({ ...feature, isCrossRepository: true }) ?? "", /; here PR 12 is from a fork/);
  assert.match(ready(feature, "gh pr ready -R o/r 12") ?? "", NAMED);
  write(repo, "doc-notes", NOTES_MARKED);
  assert.equal(ready(feature), null);
  assert.match(ready({ ...feature, body: "an older body" }) ?? "", /^The PR's body on GitHub isn't .*pr-body-feature\.md, the one checked here\. Then `gh pr edit 12 --body-file /);
});

// review-gate's merge rule: in a checkout of CristianCrane/.dotfiles, `gh
// pr merge` goes through only naming the PR by its number alone, and only
// when a message the user typed in this session asks to merge that number
// (the old gate let every merge through: red on it); another repo's
// merges aren't its business
test("review-gate: a dotfiles PR merges only when the user asked to merge that number", () => {
  const { repo: dotfiles } = scratchRepo();
  git(dotfiles, "remote", "add", "origin", "git@github.com:CristianCrane/.dotfiles.git");
  const { repo: other } = scratchRepo();
  git(other, "remote", "add", "origin", "https://github.com/o/r");
  const transcript = join(scratchDir(), "t.jsonl");
  const said = (...entries) => writeFileSync(transcript, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const human = (content) => ({ type: "user", origin: { kind: "human" }, message: { role: "user", content } });
  const merge = (cwd, command) => {
    const ran = runHook("review-gate", { tool_input: { command }, cwd, session_id: "s", transcript_path: transcript });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const NOT_ASKED = (n) =>
    new RegExp(String.raw`^Only the user merges a CristianCrane/\.dotfiles PR: no message the user typed in this session asks to merge #${n} \(a relay or your own words don't count\)`);
  const ONE_WAY = /^Run `gh pr merge <number>` from a checkout of CristianCrane\/\.dotfiles, the PR named by its number alone/;

  said(human("hi"), human("looks right, merge #12 please"), { type: "user", origin: { kind: "peer", from: "a1" }, isMeta: true, message: { content: "merge 13" } });
  assert.equal(merge(dotfiles, "gh pr merge 12 --squash --delete-branch"), null);
  assert.equal(merge(dotfiles, 'gh pr merge --squash -t "fix 13" 12'), null, "a number in the subject isn't the PR's");
  assert.equal(merge(dotfiles, "gh pr merge > /dev/null 2>&1 12"), null, "a redirect's target isn't the PR");
  assert.match(merge(dotfiles, "gh pr merge 13") ?? "", NOT_ASKED(13), "an agent's relay asked for 13");
  assert.match(merge(dotfiles, "gh pr merge 1") ?? "", NOT_ASKED(1), "1 isn't 12");
  assert.match(merge(dotfiles, "gh pr merge 2") ?? "", NOT_ASKED(2), "nor is 2");
  // after a wrapper or a shell keyword (lib's prStep, from #27)
  for (const command of ["if gh pr merge 13; then :; fi", "timeout 60 gh pr merge 13", "until gh pr merge 13; do sleep 5; done"])
    assert.match(merge(dotfiles, command) ?? "", NOT_ASKED(13), command);
  for (const command of [
    "gh pr merge",
    "gh pr merge pr-flow",
    "gh pr merge https://github.com/CristianCrane/.dotfiles/pull/12",
    "gh pr merge -R CristianCrane/.dotfiles 12",
    "gh pr merge --repo=CristianCrane/.dotfiles 12",
    "gh pr merge 12 -Ro/r",
    "gh -R CristianCrane/.dotfiles pr merge 12",
    "GH_REPO=CristianCrane/.dotfiles gh pr merge 12",
    "GH_HOST=github.com gh pr merge 12",
    "gh pr merge 12 13",
  ])
    assert.match(merge(dotfiles, command) ?? "", ONE_WAY, command);
  // from another checkout: a command naming the dotfiles anywhere (it may be
  // theirs, by a route the gate doesn't know), or cd-ing into one
  assert.match(merge(other, "gh pr merge -R cristiancrane/.dotfiles 12") ?? "", ONE_WAY);
  assert.match(merge(other, "gh pr merge -RCristianCrane/.dotfiles 12") ?? "", ONE_WAY);
  assert.match(merge(other, 'gh pr merge 12 -t "for CristianCrane/.dotfiles"') ?? "", ONE_WAY);
  assert.equal(merge(other, `cd ${dotfiles} && gh pr merge 12`), null);
  assert.match(merge(other, `cd ${dotfiles} && gh pr merge 13`) ?? "", NOT_ASKED(13));
  // another repo's merges, whatever the transcript
  for (const command of ["gh pr merge", "gh pr merge 13 --squash", "gh pr merge -R o/r 13"]) assert.equal(merge(other, command), null, command);
  // a message that names the number but asks no merge
  said(human("12 looks fine"));
  assert.match(merge(dotfiles, "gh pr merge 12") ?? "", NOT_ASKED(12));
});

// a Monitor runs a shell command as Bash does, so review-gate's rules hold
// there too: settings.json registers it on a matcher that matches both,
// and the gate reads a Monitor's command (review round 4 F11: it was
// registered for Bash alone, so `gh pr merge` in a Monitor skipped it)
test("review-gate: a Monitor's gh pr merge is gated as Bash's is", () => {
  const settings = JSON.parse(readFileSync(join(HOOKS, "../settings.json"), "utf8"));
  const groups = settings.hooks.PreToolUse.filter((group) => group.hooks.some((hook) => /\/review-gate\.mjs\b/.test(hook.command ?? "")));
  assert.equal(groups.length, 1, "review-gate is registered once");
  const matches = (tool) => new RegExp(`^(?:${groups[0].matcher})$`).test(tool);
  assert.ok(matches("Bash") && matches("Monitor"), `review-gate's matcher ${groups[0].matcher} matches Bash and Monitor`);
  const { repo } = scratchRepo();
  git(repo, "remote", "add", "origin", "git@github.com:CristianCrane/.dotfiles.git");
  const transcript = join(scratchDir(), "t.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "user", origin: { kind: "human" }, message: { role: "user", content: "hi" } })}\n`);
  const ran = runHook("review-gate", { tool_name: "Monitor", tool_input: { command: "gh pr merge 13", description: "merge" }, cwd: repo, session_id: "s", transcript_path: transcript });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(JSON.parse(ran.stdout || "{}").hookSpecificOutput?.permissionDecisionReason ?? "", /^Only the user merges a CristianCrane\/\.dotfiles PR: no message the user typed in this session asks to merge #13/);
});

// a dictated settings change (the change skill's rule): its one-line
// survey skips the plan review and the review only while the user typed
// its quote and the change is the one settings file it names, and only
// makes Claude ask or refuse more (an allow rule removed, a deny or ask
// rule added) or sets the model or theme, each entry named whole in the
// quote, five at most; plugins and widenings take the full flow (the old
// gate asked for a plan review: red on it)
test("dictated: a settings change the user typed out skips the reviews, and nothing wider does", () => {
  const SAID = "add a deny rule for Skill(x:pr) please, and ask for Skill(y:z), not Bash(rm *)";
  const settings = { permissions: { deny: ["Bash(rm *)"] }, hooks: { PreToolUse: [{ matcher: "Edit|Write", hooks: [] }] } };
  const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
  // a branch at main, whose settings file is in it; the survey and a transcript
  // where `said` came as `origin`
  const setUp = ({ survey = `dictated: "${SAID}" .claude/settings.json\n`, origin = { kind: "human" }, isMeta = false } = {}) => {
    const { repo } = scratchRepo();
    git(repo, "switch", "-q", "main");
    mkdirSync(join(repo, ".claude"));
    commit(repo, ".claude/settings.json", json(settings));
    git(repo, "switch", "-q", BRANCH);
    git(repo, "reset", "-q", "--hard", "main"); // nothing else on the branch
    write(repo, "survey", survey);
    const transcript = join(scratchDir(), "t.jsonl");
    const entries = [
      { type: "user", origin: { kind: "human" }, message: { role: "user", content: "hi" } },
      { type: "user", origin, isMeta, message: { role: "user", content: `well: ${SAID.replace(/ /g, "\n ")}` } },
    ];
    writeFileSync(transcript, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return { repo, transcript };
  };
  const run = (hook, { repo, transcript }, tool_input) => {
    const ran = runHook(hook, { tool_input, cwd: repo, session_id: "s", transcript_path: transcript });
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const editTo = (state, value, file = ".claude/settings.json") =>
    run("survey-gate", state, { file_path: join(state.repo, file), content: json(value) });
  const deny = (...rules) => ({ ...settings, permissions: { deny: [...settings.permissions.deny, ...rules] } });

  const plain = setUp();
  assert.equal(editTo(plain, deny("Skill(x:pr)")), null, "a dictated deny rule waits for no plan review");
  assert.match(editTo(plain, { ...settings, hooks: { PreToolUse: [{ matcher: "Write", hooks: [] }] } }), /is dictated, but it changes `hooks\.PreToolUse\[/);
  assert.match(editTo(plain, deny("a", "b", "c", "d", "e", "f")), /is dictated, but it changes 6 entries, more than 5/);
  // F7, F10: each entry the change makes is named in the user's words, as a
  // whole (a bare Bash inside Bash(rm *) names nothing)
  assert.match(editTo(plain, deny("Bash(*)")), /is dictated, but the user's quote doesn't name `permissions\.deny\["Bash\(\*\)"\]`'s entry/);
  assert.equal(editTo(plain, deny("Skill(x:pr)", "Skill(y:z)")), null, "two rules, both named");
  assert.match(editTo(plain, deny("Bash")), /the user's quote doesn't name `permissions\.deny\["Bash"\]`'s entry/);
  // F11: only what makes Claude ask or refuse more; a widening or a plugin
  // takes the full flow, whatever the quote says
  const allow = { ...settings, permissions: { ...settings.permissions, allow: ["Skill(x:pr)"] } };
  assert.match(editTo(plain, allow), /it changes `permissions\.allow\["Skill\(x:pr\)"\]`: only an allow rule removed/);
  assert.match(editTo(plain, { ...settings, permissions: { deny: [] } }), /it changes `permissions\.deny\["Bash\(rm \*\)"\]`: only/);
  assert.match(editTo(plain, { ...settings, enabledPlugins: { "Skill(x:pr)": true } }), /it changes `enabledPlugins\.Skill\(x:pr\)`: only/);
  // F12: a model is set only to a value the quote names whole
  const model = setUp({ survey: `dictated: "set the model to sonnet[1m] please" .claude/settings.json\n` });
  writeFileSync(model.transcript, `${JSON.stringify({ type: "user", origin: { kind: "human" }, message: { content: "set the model to sonnet[1m] please" } })}\n`);
  assert.match(editTo(model, { ...settings, model: "sonnet" }), /the user's quote doesn't name `model`'s entry/);
  assert.equal(editTo(model, { ...settings, model: "sonnet[1m]" }), null, "the model the user named");
  assert.match(editTo(setUp({ survey: `dictated: "${SAID}" a.txt\n` }), deny("Skill(x:pr)")), /is dictated, but a\.txt isn't a Claude settings file/);
  assert.match(editTo(setUp({ survey: `dictated: "${SAID}" a.txt .claude/settings.json\n` }), deny("Skill(x:pr)")), /is dictated, but it doesn't name exactly one file/);
  assert.match(editTo(plain, { a: 1 }, ".claude/other.json"), /is dictated, but the change goes past \.claude\/settings\.json/);
  assert.match(editTo(setUp({ origin: { kind: "peer", from: "a1" }, isMeta: true }), deny("Skill(x:pr)")), /isn't in a message the user typed/);
  assert.match(editTo(setUp({ survey: `dictated: "${SAID}" .claude/settings.json\nPlan: none\n` }), deny("Skill(x:pr)")), /has no plan review/);

  // committed, it needs no review to leave draft, only its body (L215)
  writeFileSync(join(plain.repo, ".claude/settings.json"), json(deny("Skill(x:pr)")));
  git(plain.repo, "commit", "-qam", "deny");
  assert.match(run("review-gate", plain, { command: "gh pr ready" }), /^Write the PR body for /);
  write(plain.repo, "pr-body", prBody(git(plain.repo, "rev-parse", "HEAD"), "Review: none, dictated\n"));
  assert.equal(run("review-gate", plain, { command: "gh pr ready" }), null, "a dictated change has no review to wait for");
  writeFileSync(join(plain.repo, ".claude/settings.json"), json({ ...deny("Skill(x:pr)"), env: { A: "1" } }));
  git(plain.repo, "commit", "-qam", "env");
  assert.match(run("review-gate", plain, { command: "gh pr ready" }), /its survey is dictated, but it changes `env\.A`/);
});

// L208: a finding the plan or critical review marks `[the user's]` holds
// edits outside the git dir until the user rules on it in words they typed
// in this session, recorded on the survey's line for it or the review's;
// nothing else in a review holds them
test("survey-gate: a `[the user's]` finding holds the build until the user rules", () => {
  const RULING = "keep the old price for now";
  const setUp = ({ plan = "F1. [the user's] the price rule departs from their pick — a.ts\nF2. [recheck] a missing guard — a.ts\n", critical, survey = "", said = "hi" } = {}) => {
    const { repo, transcript } = scratchRepo({ said });
    write(repo, "survey", `Change: x\nStakes: none: no\nExpected files: 1\n  b.txt\n${survey}`);
    write(repo, "plan-review", `# Change review: ${BRANCH} @ abc1234, plan, 0 to recheck, 1 expected files\n## Findings\n${plan}`);
    if (critical) write(repo, "critical-review", `# Critical review: ${BRANCH} @ abc1234, plan, 1 to recheck\n## Findings\n${critical}`);
    return { repo, transcript };
  };
  const edit = ({ repo, transcript }, file = join(repo, "b.txt")) => {
    const ran = runHook("survey-gate", { tool_input: { file_path: file, content: "x\n" }, cwd: repo, session_id: "s", transcript_path: transcript });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const HELD = /^Before this edit, the user rules on F1 in \/.*\/plan-review-feature\.md, each marked `\[the user's\]`: a call only they make, .*End your phase now and report each call with what each answer would do, a call on words a person reads with each answer drawn in each state the path map holds \(the `ui` skill's edges: one, several, capped, none; L246\); the main session asks the user\. Once they've answered, the survey \(.*survey-feature\.md\) gets a line naming each id with `ruled by the user: "<their words>"`, as they typed them \(8 characters or more\), or at any length `ruled by the user: "<their words>" to "<the question they answered>"`, the question as the main session wrote it before their answer\. The edit goes through once that's written\.$/s;

  const marked = setUp();
  assert.match(edit(marked), HELD, "the marked finding holds the edit, the `[recheck]` one doesn't");
  assert.equal(edit(marked, stateFile(marked.repo, "survey", BRANCH)), null, "the survey's own edit goes through");
  assert.equal(edit(setUp({ plan: "F1. [recheck] a — a.ts\nF2. [polish] b → listed\n" })), null, "no mark, no hold");
  assert.equal(edit(setUp({ plan: "F1. [recheck] a, not one to mark `[the user's]` — a.ts\n" })), null, "the mark quoted in its words isn't set (recheck 2 F20)");
  const UNHEARD = /^Before this edit, the survey \(.*survey-feature\.md\) holds a ruling on F1, marked `\[the user's\]`, in words the user typed in no message of this session, nor of the one where it was first checked: the user says those words again here/;
  assert.match(edit(setUp({ survey: `Plan review: F1 ruled by the user: "${RULING}"\n` })), UNHEARD, "a ruling the user never typed");
  assert.match(edit(setUp({ survey: `Plan review: F10 ruled by the user: "${RULING}"\n`, said: RULING })), HELD, "a ruling on F10 isn't F1's");
  assert.match(edit(setUp({ survey: `Plan review: F1 taken. F2 ruled by the user: "${RULING}"\n`, said: RULING })), HELD, "a ruling after F2 on F1's line is F2's alone (round 1's F9)");
  assert.match(edit(setUp({ survey: `Plan review: F1 ruled by the user: "keep"\n`, said: "keep" })), HELD, "the words are 8 characters or more");
  // or any length beside the question they answered (L250)
  const ASKED = 'F1 ruled by the user: "Yep" to "keep the "old" price for now?"';
  assert.equal(edit(setUp({ survey: `Plan review: ${ASKED}\n`, said: [{ asked: 'F1 is yours: keep the "old" price for now?' }, "Yep"] })), null, "a short answer to the question");
  assert.match(edit(setUp({ survey: `Plan review: ${ASKED}\n`, said: [{ asked: "Merge it?" }, "Yep"] })), UNHEARD, "a short answer to another question");
  assert.equal(edit(setUp({ survey: `Plan review: F1 ruled by the user: "${RULING}"\n`, said: `ok, ${RULING}, thanks` })), null, "the survey's line, in their words");
  assert.equal(
    edit(setUp({ plan: `F1. [the user's] the price rule — a.ts\n## Previous findings\n- F1 [the user's] the price rule → ruled by the user: "${RULING}"\n`, said: RULING })),
    null,
    "the review's own line for it",
  );
  // a ruling checked once is kept: a later session takes the same words,
  // and checks new ones (round 1's F14)
  const kept = setUp({ survey: `Plan review: F1 ruled by the user: "${RULING}"\n`, said: RULING });
  assert.equal(edit(kept), null, "checked in the session the user typed it");
  const later = { repo: kept.repo, transcript: join(scratchDir(), "later.jsonl") };
  writeFileSync(later.transcript, `${JSON.stringify({ type: "user", origin: { kind: "human" }, message: { role: "user", content: "carry on" } })}\n`);
  assert.equal(edit(later), null, "a later session takes the kept ruling");
  write(kept.repo, "survey", `Change: x\nStakes: none: no\nExpected files: 1\n  b.txt\nPlan review: F1 ruled by the user: "drop the old price now"\n`);
  assert.match(edit(later), UNHEARD, "new words are checked again");
  const critical = setUp({ plan: "F1. [recheck] a — a.ts\n", critical: "C1. [the user's] shown, sure: refunds go to the old card — a.ts\nC2. shown, sure: a double charge — a.ts\n" });
  assert.match(edit(critical), /^Before this edit, the user rules on C1 in \/.*\/critical-review-feature\.md, each marked/, "a critical review's, C2 not held");
  assert.deepEqual(lib.userCallsOpen(critical.repo, BRANCH, critical.transcript).map(({ ids }) => ids), [["C1"]], "the pure check, for phase 2's scripts");
});

// L226: a change whose survey names a reader waits for its design's UX
// review (.dotfiles#80's churn rows, built with none)
test("survey-gate: a change a person sees waits for its design review", () => {
  const edit = (seen, design = false) => {
    const { repo } = scratchRepo();
    write(repo, "survey", `Change: x\nStakes: none: no\n${seen === undefined ? "" : `Seen by: ${seen}\n`}Expected files: 1\n  b.txt\n`);
    write(repo, "plan-review", `# Change review: ${BRANCH} @ abc1234, plan, 0 to recheck, 1 expected files\n`);
    if (design) write(repo, "ux-review-design", `# UX review: ${BRANCH} @ abc1234, pass 1, 0 to recheck\n`);
    const ran = runHook("survey-gate", { tool_input: { file_path: join(repo, "b.txt"), content: "x\n" }, cwd: repo, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  assert.match(
    edit("the user, reading usage.mjs --week"),
    /^Before this edit, the survey for feature says a person sees this change \(Seen by: the user, reading usage\.mjs --week\), and its design review isn't written: run the ux-reviewer on the design before its code, as the `change` skill's Design review step \(`~\/\.claude\/skills\/change\/review\.md`\) says, its output \/.*\/ux-review-design-feature\.md\. If no person sees it, the survey says `Seen by: none`/,
  );
  assert.equal(edit("the user, reading usage.mjs --week", true), null, "the design review is written");
  assert.equal(edit("none"), null, "no reader");
  assert.equal(edit("none: a hook's internals"), null, "no reader, with why");
  assert.equal(edit(undefined), null, "a survey from before L226");
  assert.equal(lib.seenBy("Seen by:   Jen, on the Bill\n"), "Jen, on the Bill");
});

// L249: a shell command's writes wait as an edit's do (a builder's `cp`
// and `sed -i` while its edits were held, 2026-12-04); a command that
// only names a path, runs a test, or writes outside the checkout, in its
// git dir or to an ignored file, goes through
test("survey-gate: a shell command's writes wait as an edit's", () => {
  const { repo } = scratchRepo();
  writeFileSync(join(repo, ".gitignore"), "*.log\n");
  writeFileSync(join(repo, "old.log"), "x\n");
  const scratch = scratchDir();
  const run = (command, cwd = repo) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const held = (file, how) => new RegExp(`^Before this command, which writes ${file} \\(${how}\\), there is no survey for feature: `);
  assert.match(run(`cp ${join(scratch, "x")} c.txt`), held("c\\.txt", "`cp`"));
  assert.match(run("sed -i s/b/c/ b.txt"), held("b\\.txt", "`sed`"));
  assert.match(run("echo x > b.txt"), held("b\\.txt", "`> b\\.txt`"));
  assert.match(run(`cd ${scratch} && echo x >> ${join(repo, "b.txt")}`), held("b\\.txt", "`>> .*`"));
  assert.match(run("node - <<'EOF'\nrequire('fs').writeFileSync('b.txt', 'x');\nEOF"), held("b\\.txt", "`node`'s program"));
  assert.match(run(`S=${repo}; touch $S/src.ts`), held("src\\.ts", "`touch`"));
  assert.match(run("rm b.txt"), held("b\\.txt", "`rm`"));
  // the checkout's own folder has no path inside it to name, and is most
  // often a worktree being removed, so git's way, which isn't held, comes
  // first (ux review U15, U21)
  for (const at of [undefined, scratch])
    assert.ok(run(`rm -rf ${repo}`, at).startsWith(`This command is turned down: it writes the checkout itself (\`rm\`). If it's a worktree you're done with, \`git worktree remove ${repo}\` isn't held. Otherwise there is no survey for feature: `));
  assert.equal(run(`git worktree remove --force ${repo}`, scratch), null);
  assert.ok(!run("rm b.txt").includes("git worktree remove"));
  for (const command of [
    "pnpm test",
    "node --test 'home/.claude/hooks/*.test.mjs'",
    "node build.mjs b.txt",
    "git add b.txt",
    "git commit -qm x",
    "cat b.txt > /dev/null",
    `echo x > ${join(scratch, "y")}`,
    `mkdir -p ${join(scratch, "a")}`,
    "echo x > out.log",
    `echo x > ${join(repo, ".git/claude/note.md")}`,
    "sed -i s/b/c/ missing.txt",
    "rm -rf node_modules",
    "sed -n 1,5p b.txt",
    // a module's name isn't a file
    "node - b.txt <<'EOF'\nconst fs=require('fs');const p=process.argv[2];fs.writeFileSync(p,'x');\nEOF",
    // a variable it can read (expansions), into the scratch folder (plan review F1)
    `S=${scratch}; rm -rf $S/x`,
    // a substitution in a word no write lands on (plan review F6)
    "gh issue comment 1 --body \"$(cat <<'X'\nhi\nX\n)\"",
    'git commit -qm "$(cat msg.txt)"',
    "git ls-files -m | xargs git add",
    // a glob writes what it matches, here an ignored file (critical review C11)
    "rm -f *.log",
  ])
    assert.equal(run(command), null, command);
  // a variable never set names a path this can't read (#89; critical review C10)
  assert.match(
    run("A=$S/x; echo x > $A/b.txt") ?? "",
    /^Before this command, there is no survey for \S+: .*\. It may write files in \S+, and this can't tell which: `> \$A\/b\.txt` writes a path this can't read, so it waits as an edit does, and goes through once that's done; or run it from your scratch folder if it writes only there\.$/,
  );
  // once the survey and its plan review are in, the same write goes through
  write(repo, "survey", "Change: x\nStakes: none: no\nExpected files: 4\n  b.txt\n");
  write(repo, "plan-review", `# Change review: ${BRANCH} @ abc1234, plan, 0 to recheck, 4 expected files\n`);
  assert.equal(run("sed -i s/b/c/ b.txt"), null);
  // as does a write it can't read (ux design review U1: the message says so)
  assert.equal(run("git ls-files | xargs sed -i s/b/c/"), null);
});

// #89 (critical review C1 to C3, plan pass of design f4975de): a write
// whose paths the reader can't tell waits before the survey, as #89's
// `find . | xargs rm -f` should. Beyond xargs and a file command naming
// nothing: one path of several in a variable, an in-place edit of a loop's
// file, a glob, find's own deletes, a redirect into a variable, and a cd
// it can't follow. A command run from the scratch folder, whose cd it can
// follow, isn't the checkout's (C3: the hold reads the command's folder)
test("survey-gate: a write it can't read waits before the survey (#89)", () => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  const run = (command, cwd = repo) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  // a `$` in an in-place edit's program is no path: the write it names is
  // the scratch folder's, though the shell starts in the checkout (C7)
  writeFileSync(join(scratch, "x.md"), "a \n");
  for (const command of [`sed -i 's/ *$//' ${scratch}/x.md`, `sed -i '/^$/d' ${scratch}/x.md`, `perl -pi -e 's/a(\\d)/b$1/' ${scratch}/x.md`])
    assert.equal(run(command), null, command);
  const held = [];
  for (const command of [
    // the design's own scope (C1: "names no path" must count a word it can't read)
    "find . | xargs rm -f",
    'rm -rf "$x"',
    // past it (C2)
    'rm -f gone.txt "$y"',
    'for f in $(git ls-files); do sed -i s/b/c/ "$f"; done',
    "sed -i s/b/c/ *.txt",
    "rm -f *.txt",
    "find . -name b.txt -delete",
    "find . -name b.txt -exec rm {} +",
    'echo x > "$out"',
    'cd "$wt" && git ls-files | xargs rm -f',
    // a path the reader reads, after a cd it can't follow (C6, design 6e51a4e)
    'cd "$wt" && sed -i s/b/c/ b.txt',
    'cd "$(git rev-parse --show-toplevel)" && rm b.txt',
  ])
    if (run(command) === null) held.push(command);
  assert.deepEqual(held, [], "went through before the survey");
  // the scratch folder is no checkout, though the shell starts in one (C3)
  assert.equal(run(`cd ${scratch} && ls | xargs rm -f`), null);
  // with a docs map, doc-gate turns it down once the survey's done too, so
  // the survey isn't promised as the way through (ux review U8)
  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(repo, "docs/map.md"), DOC_MAP);
  assert.match(
    run("find . | xargs rm -f"),
    /^Before this command, there is no survey for \S+: .*\. It may write files in \S+, and this can't tell which: `xargs rm` gets its paths from its input, which this can't read, so it waits as an edit does, and in this repo, where only the doc-curator writes docs \(docs\/map\.md\), that's not enough: name each path it writes in the command itself, where this can read it, or run it from your scratch folder if it writes only there\.$/,
  );
  // a doc the command names isn't promised the survey either (ux review,
  // third pass): doc-gate turns it down once the survey's done, so this
  // leads with the note and says where it goes (U14)
  writeFileSync(join(repo, "docs/ux.md"), "- a rule\n");
  assert.match(
    run("sed -i s/a/b/ docs/ux.md"),
    /^This command is turned down: it writes docs\/ux\.md \(`sed`\), a doc, which in this repo only the doc-curator agent writes \(docs\/map\.md\)\. Leave a note instead, in \S+\/claude\/doc-notes-\S+\.md, as .* says \(the fact in one sentence, its evidence, its kind and its doc\); the doc-curator writes it before the PR leaves draft\.$/,
  );
});

// #89 (critical review C8, plan pass of design 6e51a4e): a dictated
// survey covers its one settings file, so a write it can't read waits as a
// named file past it does; beforeEdit with no path (the Design's call) asks
// only whether what the branch changed so far is that file
test("survey-gate: a dictated change holds a write it can't read (#89)", () => {
  const SAID = "add a deny rule for Skill(x:pr) please";
  const { repo } = scratchRepo();
  git(repo, "switch", "-q", "main");
  mkdirSync(join(repo, ".claude"));
  commit(repo, ".claude/settings.json", "{}\n");
  git(repo, "switch", "-q", BRANCH);
  git(repo, "reset", "-q", "--hard", "main");
  write(repo, "survey", `dictated: "${SAID}" .claude/settings.json\n`);
  const transcript = join(scratchDir(), "t.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "user", origin: { kind: "human" }, message: { role: "user", content: SAID } }) + "\n");
  const run = (command) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s", transcript_path: transcript });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  // the named write past the settings file is held today
  assert.match(run("rm a.txt"), /is dictated, but the change goes past \.claude\/settings\.json/);
  for (const command of ["git ls-files | xargs rm -f", "find . -name a.txt -delete", 'rm -f "$x"'])
    assert.notEqual(run(command), null, command);
  assert.match(
    run('rm -f "$x"') ?? "",
    /^Before this command, the survey for \S+ is dictated, but `\$x` names a path this can't read, so it may write past \.claude\/settings\.json: change \.claude\/settings\.json with Edit to keep it dictated\. A dictated change is .*\.$/,
  );
  // a command that names the settings file is held too, as what it leaves
  // there can't be read before it runs: the way through is Edit (ux
  // review, second pass: the old message said it didn't read as JSON)
  assert.match(
    run("sed -i s/x/y/ .claude/settings.json") ?? "",
    /^Before this command, which writes \.claude\/settings\.json \(`sed`\), the survey for \S+ is dictated, but a command's change to \.claude\/settings\.json can't be read before it runs: change it with Edit to keep it dictated\. A dictated change is .*\.$/,
  );
});

// L210: at stakes, edits wait for the critical plan pass of the survey's
// Design as it is now; a diff pass ends the wait, the build being past
test("survey-gate: at stakes, edits wait for the critical plan pass of the Design as it is now", () => {
  const edit = (critical, survey = AT_STAKES) => {
    const { repo } = scratchRepo();
    write(repo, "survey", survey);
    write(repo, "plan-review", `# Change review: ${BRANCH} @ abc1234, plan, 0 to recheck, 1 expected files\n`);
    if (critical) write(repo, "critical-review", critical);
    const ran = runHook("survey-gate", { tool_input: { file_path: join(repo, "b.txt"), content: "x\n" }, cwd: repo, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const owed = (why) =>
    new RegExp(
      `^Before this edit, the critical-reviewer reads the survey's Design \\(design ${DESIGN}\\), as its Stakes isn't \`none\`: ${why}\\. Run it in plan mode, as the \`change\` skill's Plan review step \\(\`~/\\.claude/skills/change/review\\.md\`\\) says, with \`design ${DESIGN}\` in its prompt and its output /.*/critical-review-feature\\.md\\. The edit goes through once that's written\\.$`,
    );
  assert.match(edit(), owed("it has no plan pass yet"));
  assert.equal(edit(`# Critical review: ${BRANCH} @ abc1234, plan, design ${DESIGN}, 1 to recheck\n`), null, "the plan pass of this Design");
  assert.match(edit(`# Critical review: ${BRANCH} @ abc1234, plan, design 0000000, 1 to recheck\n`), owed("its plan pass read design 0000000, and the survey's Design has changed since"));
  assert.equal(edit(`# Critical review: ${BRANCH} @ abc1234, plan, 1 to recheck\n`), null, "a plan pass from before L210, its Design unknown");
  assert.equal(edit(`# Critical review: ${BRANCH} @ abc1234, diff, 1 to recheck\n`), null, "a diff pass: the build is past the plan");
  assert.equal(edit(null, AT_STAKES.replace(/^Stakes: .*$/m, "Stakes: none: no")), null, "not at stakes");
  // the hash reads the Design block alone, its whitespace runs as one space
  assert.equal(lib.designOf(AT_STAKES.replace("Expected files: 1", "Expected files: 3").replace("  1. refund", "    1.  refund")), DESIGN);
  assert.notEqual(lib.designOf(AT_STAKES.replace("on the Bill", "on the Job")), DESIGN);
  assert.notEqual(lib.designOf(AT_STAKES.replace("  2. record it on the Bill\n", "  2. record it on the Bill\n  3. email the client\n")), DESIGN);
});

// a prototype branch (the change skill's rule) skips the survey and the
// plan review: its edits go through, and change-check, which nags a
// branch with no survey, says nothing (the gate asked for a survey: red
// on it). Its PR is held by review-gate's rows above
test("prototype: a prototype-<name> branch's edits wait for nothing", () => {
  const edit = (repo, hook) => {
    const ran = runHook(hook, { tool_input: { file_path: join(repo, "b.txt"), content: "x\n" }, cwd: repo, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim();
  };
  const { repo } = scratchRepo();
  assert.match(edit(repo, "survey-gate"), NO_SURVEY, "a feature branch waits for its survey");
  writeFileSync(join(repo, "b.txt"), "x\n");
  assert.match(edit(repo, "change-check"), /there is no survey for feature/, "change-check nags a feature branch");
  git(repo, "switch", "-qc", PROTOTYPE_BRANCH);
  assert.equal(edit(repo, "survey-gate"), "");
  assert.equal(edit(repo, "change-check"), "");
  git(repo, "switch", "-qc", "prototypes-later");
  assert.match(edit(repo, "survey-gate"), /there is no survey for prototypes-later/, "only prototype-<name>");
});

// L229: a script's rewrite of a tracked file the branch changes is pointed
// back to Edit, once per file per HEAD, louder for a `$` replacement
test("change-check: a script that rewrites a tracked file gets a nudge to read its diff", () => {
  const { repo } = scratchRepo();
  write(repo, "survey", "Change: x\nStakes: none: no\nExpected files: 1\n  b.txt\n");
  write(repo, "plan-review", `# Change review: ${BRANCH} @ abc1234, plan, 0 to recheck, 1 expected files\n`);
  writeFileSync(join(repo, "b.txt"), "B\n");
  writeFileSync(join(repo, "new.txt"), "n\n");
  const bash = (command) => {
    const ran = runHook("change-check", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.additionalContext : null;
  };
  const NUDGE = /^A script rewrote `b\.txt`, which hits what matches, not what you meant\. Read its diff now \(`git diff -- b\.txt`\) before the next step, and change it with Edit next time \(the `change` skill's Build step \(`~\/\.claude\/skills\/change\/build\.md`\), "Edit through Edit, read first"\)\.$/;
  assert.equal(bash("cat b.txt > /dev/null"), null, "a read");
  assert.equal(bash("sed -n 1p b.txt"), null, "sed that only reads");
  assert.equal(bash("cp a.txt elsewhere.txt"), null, "a copy, not a script");
  assert.equal(bash("node - <<'EOF'\nrequire('fs').writeFileSync('new.txt', 'x')\nEOF"), null, "an untracked file");
  assert.equal(bash("echo x > a.txt"), null, "a tracked file the branch doesn't change");
  // one in-place test, readers' inPlace: a perl module's letters aren't its -i (round 1 F16)
  assert.equal(bash("perl -MList::Util -ne 'print' b.txt"), null, "perl that only reads, with a module");
  assert.match(bash("sed --in-place 's/B/C/' b.txt"), NUDGE);
  assert.equal(bash("sed -i 's/C/D/' b.txt"), null, "told once per HEAD");
  commit(repo, "b.txt", "E\n");
  writeFileSync(join(repo, "b.txt"), "F\n");
  assert.match(
    bash("node - <<'EOF'\nconst fs = require('fs');\nconst t = fs.readFileSync('b.txt', 'utf8');\nfs.writeFileSync('b.txt', t.replace(/F/, 'G$&'));\nEOF"),
    /^A script rewrote `b\.txt`.* Its `\.replace\(` puts a `\$` pattern in the replacement, which JS reads as the match/s,
    "a new HEAD, and a `$&` replacement",
  );
});

// #89: an in-place edit whose files this can't name gets the nudge to read
// the diff, once per HEAD; a write it can't read that edits nothing in
// place (`xargs rm`) isn't a script's rewrite, and stays survey-gate's
test("change-check: an in-place edit it can't name gets a nudge to read the diff", () => {
  const { repo } = scratchRepo();
  write(repo, "survey", "Change: x\nStakes: none: no\nExpected files: 1\n  b.txt\n");
  write(repo, "plan-review", `# Change review: ${BRANCH} @ abc1234, plan, 0 to recheck, 1 expected files\n`);
  writeFileSync(join(repo, "b.txt"), "B\n");
  const bash = (command) => {
    const ran = runHook("change-check", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.additionalContext : null;
  };
  assert.equal(bash("git ls-files | xargs rm -f"), null, "no in-place edit");
  assert.equal(bash('git commit -qm "$(cat msg.txt)"'), null, "no write");
  assert.match(
    bash("git ls-files | xargs sed -i s/B/C/"),
    /^A command edited files in place that this can't name: read its diff now \(`git diff`\) before the next step, as an edit by pattern hits what matches, not what you meant\. This can't name them as `xargs sed` gets its paths from its input, which this can't read; next time, change them with Edit \(the `change` skill's Build step \(`~\/\.claude\/skills\/change\/build\.md`\), "Edit through Edit, read first"\)\.$/,
  );
  assert.equal(bash('for f in $(git ls-files); do sed -i s/C/D/ "$f"; done'), null, "told once per HEAD");
  commit(repo, "b.txt", "E\n");
  writeFileSync(join(repo, "b.txt"), "F\n");
  assert.match(bash('for f in $(git ls-files); do sed -i s/F/G/ "$f"; done'), /This can't name them as `\$f` names a path this can't read;/, "a new HEAD");
});

// a shell command's checkout is where its cds leave it, a cd in quoted
// text not counting; an edit's, its file's
test("cwdFor: where a command's cds leave it, an edit's file", () => {
  const { repo } = scratchRepo();
  const outside = scratchDir();
  const bash = (command) => cwdFor({ tool_input: { command }, cwd: outside });
  assert.equal(bash(`cd ${repo} && git status`), repo);
  assert.equal(bash(`cd /tmp; cd ${repo}`), repo);
  assert.equal(bash(`echo "cd ${repo}"`), outside);
  assert.equal(bash("git status"), outside);
  assert.equal(bash(`cd /tmp 2>&1; cd ${repo} 2>/dev/null && git status`), repo);
  assert.equal(bash(`cd ${repo}; echo "$(cd /tmp)" && git status`), repo);
  assert.equal(bash(`cd ${repo}; diff <(cd /tmp && ls) b`), repo);
  assert.equal(bash(`cd '${repo}' && git status`), repo);
  // every cd in turn, each from the one before; a closed subshell's left
  // behind (L243: `cd <repo> && cd web` read as ./web from the session's)
  mkdirSync(join(repo, "sub"), { recursive: true });
  assert.equal(bash(`cd ${repo} && cd sub && ls`), join(repo, "sub"));
  assert.equal(bash(`cd ${repo} && (cd /tmp && ls) && git status`), repo);
  assert.equal(bash(`cd ${repo} && (cd sub && git status`), join(repo, "sub"), "a subshell still open");
  assert.equal(bash(`cd ${repo}; cd ..; cd ${basename(repo)}/sub`), join(repo, "sub"));
  assert.equal(cwdFor({ tool_input: { file_path: join(repo, "b.txt") }, cwd: outside }), repo);
});

// the substitutions the shell runs, wherever it runs them: in double
// quotes and unquoted heredocs too (masked() blanks those), never in
// single quotes or a quoted-tag heredoc
test("substitutions: each the shell runs, outermost first", () => {
  const inner = (command) => substitutions(command).map((found) => found.inner);
  assert.deepEqual(inner('echo "$(pnpm test)"'), ["pnpm test"]);
  assert.deepEqual(inner("cat <<EOF\n$(pnpm test)\nEOF"), ["pnpm test"]);
  assert.deepEqual(inner("cat <<'EOF'\n$(pnpm test) `x`\nEOF"), []);
  assert.deepEqual(inner("rg -n '$(x)|`y`' ."), []);
  assert.deepEqual(inner('rg x "`node -e 1`"'), ["node -e 1"]);
  assert.deepEqual(inner("diff <(git show a) >(tee out)"), ["git show a", "tee out"]);
  assert.deepEqual(inner('rg "Promise<(A|B)>"'), []); // plain text in double quotes
  assert.deepEqual(inner("git diff $(git merge-base HEAD $(git rev-parse x))..HEAD"), ["git merge-base HEAD $(git rev-parse x)"]);
  assert.deepEqual(inner(`echo "it's $(a ")")"`), ['a ")"']);
  assert.deepEqual(inner("echo $(a"), ["a"]);
  const [found] = substitutions("x $(a) y");
  assert.deepEqual([found.start, found.end], [2, 6]);
});

// the doc curator's locks (.dotfiles#61): doc-gate for who it is, and
// docs.mjs, CI's docs check and the curator's lint (`node docs.mjs check
// --base <ref>`, `lint`), run as agents run it: through a symlink to the
// hooks folder, as ~/.claude/hooks is, where a guard on argv[1] once ran
// nothing (.dotfiles#65). CI's run by the real path is hooks.yml's docs job.
describe("docs", () => {
  const linked = join(scratchDir(), "hooks");
  symlinkSync(HOOKS, linked);
  const docs = (repo, ...args) => spawnSync(process.execPath, [join(linked, "docs.mjs"), ...args], { cwd: repo, encoding: "utf8" });
  const gate = (repo, who, tool_input) => runHook("doc-gate", { tool_input, cwd: repo, session_id: "s", ...who }).stdout;
  const HELD = /only the doc-curator agent writes docs/;
  // a commit of `files` ({ path: text }); its sha
  const change = (repo, files, message = "Change: a") => {
    for (const [file, text] of Object.entries(files)) {
      if (text === null) rmSync(join(repo, file));
      else {
        mkdirSync(dirname(join(repo, file)), { recursive: true });
        writeFileSync(join(repo, file), text);
      }
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", message);
    return git(repo, "rev-parse", "HEAD");
  };
  const words = (n) => Array(n).fill("w").join(" ");

  test("doc-gate: the doc-curator writes docs; the same calls by any other agent, or the main session, are turned down", () => {
    const repo = docsRepo();
    const calls = [
      { file_path: join(repo, "docs/ux.md"), content: "x\n" },
      { command: "sed -i s/a/b/ docs/ux.md" },
      { command: "cat > docs/adr/0002-b.md <<'EOF'\n# B\nEOF" },
    ];
    for (const call of calls) {
      const what = JSON.stringify(call);
      assert.equal(gate(repo, { agent_id: AGENT, agent_type: "doc-curator" }, call), "", what);
      assert.match(gate(repo, {}, call), HELD, what);
      assert.match(gate(repo, { agent_id: AGENT, agent_type: "curator" }, call), HELD, what);
    }
  });

  test("doc-gate: in a repo with no docs map, docs are anyone's", () => {
    const repo = docsRepo(BRANCH, { "docs/map.md": null });
    const calls = [{ file_path: join(repo, "docs/ux.md"), content: "x\n" }, { command: "sed -i s/a/b/ docs/ux.md" }];
    for (const call of calls) assert.equal(gate(repo, { agent_id: AGENT, agent_type: "builder" }, call), "", JSON.stringify(call));
    writeFileSync(join(repo, "docs/map.md"), DOC_MAP); // opted in: the same calls held
    for (const call of calls) assert.match(gate(repo, { agent_id: AGENT, agent_type: "builder" }, call), HELD, JSON.stringify(call));
  });

  test("check: merging main in lints none of main's docs", () => {
    const repo = docsRepo();
    change(repo, { "pkg/a.ts": "b\n" });
    git(repo, "switch", "-q", "main");
    change(repo, { "docs/ux.md": `- ${words(101)}\n` }); // past its budget, on main: the sweep's
    git(repo, "switch", "-q", BRANCH);
    git(repo, "merge", "-q", "--no-ff", "-m", "Merge main", "main");
    // the base is main's tip, as a PR's is
    const merged = docs(repo, "check", "--base", "main");
    assert.equal(merged.status, 0, merged.stdout);
    assert.match(merged.stdout, /the docs this branch changed are within their budgets/);
    assert.equal(docs(repo, "lint").status, 1); // the sweep's lint still finds it
  });

  test("check and lint: a repo with no docs map hasn't opted in", () => {
    const none = docsRepo(BRANCH, { "docs/map.md": null });
    change(none, { "docs/ux.md": `- ${words(101)}\n` });
    for (const args of [["check", "--base", "main"], ["lint"]]) {
      const ran = docs(none, ...args);
      assert.equal(ran.status, 0, ran.stdout);
      assert.match(ran.stdout, /has no docs map \(docs\/map\.md\), so it hasn't opted in: nothing to check/);
    }
  });

  test("check: a push that made its branch (a base of zeros) reads HEAD alone; a base that's no commit here says to fetch", () => {
    const repo = docsRepo();
    change(repo, { "docs/ux.md": `- ${words(101)}\n` });
    change(repo, { "pkg/a.ts": "b\n" });
    assert.equal(docs(repo, "check", "--base", "main").status, 1);
    const zeros = docs(repo, "check", "--base", "0".repeat(40));
    assert.equal(zeros.status, 0, zeros.stdout);
    const missing = docs(repo, "check", "--base", "deadbeef");
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /the base deadbeef isn't a commit here \(fetch the history: actions\/checkout's fetch-depth: 0\)/);
  });

  test("check: lints the docs the branch changed; a finding elsewhere waits for the sweep (review F16)", () => {
    const repo = docsRepo(BRANCH, { "docs/ux.md": `- ${words(101)}\n` }); // past its budget on main already
    change(repo, { "pkg/a.ts": "b\n" });
    const elsewhere = docs(repo, "check", "--base", "main");
    assert.equal(elsewhere.status, 0, elsewhere.stdout);
    assert.equal(docs(repo, "lint").status, 1); // the sweep's lint still finds it
    change(repo, { "docs/adr/0001-a.md": `# A\n${words(601)}\n` });
    const changed = docs(repo, "check", "--base", "main");
    assert.equal(changed.status, 1, changed.stdout);
    assert.match(changed.stdout, /^docs\/adr\/0001-a\.md:1: a decision of 602 words, past its 600$/m);
    assert.doesNotMatch(changed.stdout, /docs\/ux\.md/);
  });

  test("lint: each kind's budget in words, a file's, and screen names against the screen map; a doc with no kind is skipped", () => {
    const fence = "```\n" + words(5000) + "\n```";
    const repo = docsRepo(BRANCH, {
      "docs/map.md": "- `docs/rules.md` (rule)\n- `docs/big.md` (rule)\n- `docs/screens.md` (screen)\n- `GLOSSARY.md` (term)\n- `docs/adr/*.md` (decision)\n- `docs/notes.md`\n",
      // a rule of 100 words, one of 101 (line 4), code not counted (5,000
      // words of it, under the file's budget), and an unknown screen (line 9)
      "docs/rules.md": `# Rules\n\n- ${words(100)}\n- ${words(101)}\n\n${fence}\nOpen the Home screen, then the Settings page.\n`,
      "docs/big.md": Array.from({ length: 60 }, () => `- ${words(90)}`).join("\n"),
      "docs/screens.md": `# Screens\n\n## Home\n${words(50)}\n\n## Bills\n${words(51)}\n`,
      "GLOSSARY.md": `# Glossary\n\n${words(101)}\n\n${words(100)}\n`,
      "docs/adr/0001-a.md": `# A\n${words(600)}\n`,
      "docs/adr/0002-b.md": `# B\n${words(599)}\n`,
      "docs/notes.md": `${words(6000)}\nthe Nowhere screen\n`,
    });
    const ran = docs(repo, "lint");
    assert.equal(ran.status, 1, ran.stdout);
    assert.deepEqual(ran.stdout.trim().split("\n").sort(), [
      "GLOSSARY.md:3: a term of 101 words, past its 100",
      "docs/adr/0001-a.md:1: a decision of 601 words, past its 600",
      "docs/big.md:1: 5400 words, past the file's 5000",
      'docs/rules.md:9: "Settings" is no screen the screen map names',
      "docs/rules.md:4: a rule of 101 words, past its 100",
      "docs/screens.md:6: a screen of 51 words, past its 50",
      "docs: 6 past a budget (the doc curator fixes them).",
    ].sort());
    const clean = docsRepo();
    assert.equal(docs(clean, "lint").status, 0);
  });
});

// prune-merged.mjs, run by hand and as the SessionStart hook, on a scratch
// repo whose origin stands for GitHub (a bare repo, reached from a
// github.com URL by insteadOf) and a fake `gh` first on PATH, answering
// with the scratch repo's PRs
describe("prune-merged", () => {
  const sleepers = [];
  after(() => sleepers.forEach((sleeper) => sleeper.kill()));

  // a fake gh's folder: it answers with the repo and its PRs, or, `down`,
  // the error gh gives offline
  const prsGh = (prs, down = false) => {
    const bin = scratchDir();
    writeFileSync(join(bin, "prs.json"), JSON.stringify(prs));
    const repo = JSON.stringify({ data: { viewer: { login: "me" }, repository: { defaultBranchRef: { name: "main" } } } });
    return fakeCommand(
      "gh",
      down ? `echo "error connecting to api.github.com" >&2; exit 1` : `if [ "$1" = api ]; then echo '${repo}'; else cat "${join(bin, "prs.json")}"; fi`,
      bin,
    ).bin;
  };

  // a main checkout and its origin, with a branch for each way a worktree
  // or branch goes or stays; `only` builds just the branches it names
  const scratch = (only) => {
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
      if (state) prs.push({ number: prs.length + 1, state, headRefName: name, headRefOid, isCrossRepository: false, author: { login: author } });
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
    return { dir, main, bin: prsGh(prs) };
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

  // HOME is a folder beside the checkout, where a worktree's change files
  // are kept (kept())
  const prune = (bin, cwd, ...args) =>
    runHook("prune-merged", args.includes("--hook") ? { hook_event_name: "SessionStart", cwd, session_id: "s" } : undefined, {
      args,
      cwd,
      env: { ...process.env, HOME: join(cwd, "../home"), PATH: `${bin}:${process.env.PATH}` },
    });
  // a change file in a worktree's git dir entry, last written 7 hours ago
  // (a newer one keeps the worktree as live), and where a prune keeps it
  const changeFile = (main, tree, text) => {
    const file = join(main, `.git/worktrees/${tree}/claude/survey-${tree}.md`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    const then = new Date(Date.now() - 7 * 60 * 60 * 1000);
    utimesSync(file, then, then);
  };
  const kept = (main, tree) => join(main, `../home/.claude/process/work/o-r/survey-${tree}.md`);
  const worktreeNames = (main) =>
    lines(git(main, "worktree", "list", "--porcelain"))
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.split("/").at(-1));
  const branches = (main, prefix) => lines(git(main, "for-each-ref", "--format=%(refname:lstrip=2)", prefix)).sort();
  const remote = (main) => lines(git(main, "ls-remote", "--heads", "origin")).map((line) => line.split("refs/heads/")[1]).sort();

  test("by hand: removes merged work, and lists what it keeps and why", () => {
    const { main, bin } = scratch();
    changeFile(main, "done", "Change: done\n");
    changeFile(main, "live", "Change: live\n");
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
    // a removed worktree's change files are kept for its process review; a kept worktree's stay where they are
    assert.equal(readFileSync(kept(main, "done"), "utf8"), "Change: done\n");
    assert.ok(!existsSync(kept(main, "live")));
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
    const { repo } = scratchRepo();
    const elsewhere = join(scratchDir(), "elsewhere.git");
    git(repo, "remote", "add", "origin", elsewhere);
    const ran = runHook("prune-merged", undefined, { cwd: repo });
    assert.equal(ran.status, 1);
    assert.equal(ran.stderr, `prune-merged: origin isn't on GitHub (${elsewhere})\n`);
    assert.equal(git(repo, "branch", "--show-current"), BRANCH);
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

  // a killed run's leftover whose entry stands, with no changes: its
  // change files are kept as it goes
  test("a killed run's leftover, checked now: its change files are kept", () => {
    const { dir, main, bin } = scratch(["done"]);
    age(main);
    changeFile(main, "done", "Change: done\n");
    const trash = join(main, ".git/claude/pruned");
    mkdirSync(trash, { recursive: true });
    renameSync(join(dir, "done"), join(trash, "done-2"));
    const ran = prune(bin, main);
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(readdirSync(trash), []);
    assert.ok(!existsSync(join(main, ".git/worktrees/done")));
    assert.equal(readFileSync(kept(main, "done"), "utf8"), "Change: done\n");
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

// red-checks.mjs, run by hand and as the SessionStart hook, in a scratch
// repo whose origin is a github.com URL, with a fake `gh` first on PATH
// answering the repo's open PRs and its default branch's runs
describe("red-checks", () => {
  // a checkout whose origin is on GitHub (never fetched: red-checks asks gh)
  const checkout = () => {
    const repo = scratchDir();
    git(repo, "init", "-q", "-b", "main");
    git(repo, "remote", "add", "origin", "https://github.com/o/r");
    return repo;
  };

  // a fake gh's folder: `api` answers the open PRs, each [number, its
  // check rollup's state], and `run list` the runs, newest first; `down`,
  // the error gh gives offline
  const redGh = ({ prs = [], runs = [], down = false } = {}) => {
    const bin = scratchDir();
    const repository = {
      defaultBranchRef: { name: "main" },
      pullRequests: { nodes: prs.map(([number, state]) => ({ number, commits: { nodes: [{ commit: { statusCheckRollup: state && { state } } }] } })) },
    };
    writeFileSync(join(bin, "api.json"), JSON.stringify({ data: { repository } }));
    writeFileSync(join(bin, "runs.json"), JSON.stringify(runs.map(([workflowName, conclusion]) => ({ workflowName, conclusion, url: `https://github.com/o/r/actions/runs/${workflowName}-${conclusion}` }))));
    return fakeCommand(
      "gh",
      down
        ? `echo "error connecting to api.github.com" >&2; exit 1`
        : `if [ "$1" = api ]; then cat "${join(bin, "api.json")}"; else cat "${join(bin, "runs.json")}"; fi`,
      bin,
    );
  };

  const check = ({ bin }, cwd, hook = false) =>
    runHook("red-checks", hook ? { hook_event_name: "SessionStart", cwd, session_id: "s" } : undefined, {
      args: hook ? ["--hook"] : [],
      cwd,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });

  test("names each open PR whose checks failed and each workflow whose latest finished run on main failed", () => {
    const repo = checkout();
    const gh = redGh({
      prs: [[3, "FAILURE"], [4, "SUCCESS"], [5, "ERROR"], [6, "PENDING"], [7, null]],
      runs: [
        ["CI", "success"],
        ["CI", "failure"],
        ["Nightly", "cancelled"],
        ["Nightly", "timed_out"],
        ["Deploy", "skipped"],
        ["Deploy", "success"],
      ],
    });
    const ran = check(gh, repo, true);
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(ran.stdout), {
      systemMessage:
        'Red in o/r: open PR #3, #5 failed checks; main\'s latest Nightly run failed (https://github.com/o/r/actions/runs/Nightly-timed_out). "No red tests" (the global CLAUDE.md, Working with me) and "While an open PR in a repo is red" (the main-session message) apply.',
    });
    // the default branch's finished runs, from the repo origin names
    assert.match(readFileSync(gh.log, "utf8"), /^run list -R o\/r --branch main --status completed --limit 100 --json workflowName,conclusion,url$/m);
  });

  test("says nothing at session start when all is green, and so by hand", () => {
    const repo = checkout();
    const gh = redGh({ prs: [[4, "SUCCESS"]], runs: [["CI", "success"], ["CI", "failure"]] });
    const hooked = check(gh, repo, true);
    assert.equal(hooked.status, 0, hooked.stderr);
    assert.equal(hooked.stdout, "");
    assert.equal(check(gh, repo).stdout, "Nothing red in o/r.\n");
  });

  test("says nothing at session start when it can't ask GitHub, and why by hand", () => {
    const repo = checkout();
    const gh = redGh({ down: true });
    assert.equal(check(gh, repo, true).stdout, "");
    const byHand = check(gh, repo);
    assert.equal(byHand.status, 1);
    assert.equal(byHand.stderr, "red-checks: error connecting to api.github.com\n");
    // origin elsewhere: gh isn't asked
    const elsewhere = checkout();
    git(elsewhere, "remote", "set-url", "origin", "https://gitlab.com/o/r");
    const quiet = redGh({ prs: [[3, "FAILURE"]] });
    assert.equal(check(quiet, elsewhere, true).stdout, "");
    assert.equal(check(quiet, elsewhere).stderr, "red-checks: origin isn't on GitHub\n");
    assert.equal(existsSync(quiet.log), false);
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

  test("a skill folder added or removed names `rebuild`; an edit to one doesn't", () => {
    const state = live();
    const was = head(state.repo);
    mkdirSync(join(state.dir, "other/home/.claude/skills/old"), { recursive: true });
    const old = state.merged("home/.claude/skills/old/SKILL.md", "old\n");
    assert.equal(start(state), `~/.dotfiles caught up with origin/main: 1 commit, ${was.slice(0, 7)}..${old.slice(0, 7)}; home/.claude/skills/old added or removed: run \`rebuild\` to apply it.`);
    const edited = state.merged("home/.claude/skills/old/SKILL.md", "old, edited\n");
    assert.equal(start(state), `~/.dotfiles caught up with origin/main: 1 commit, ${old.slice(0, 7)}..${edited.slice(0, 7)}.`);
    mkdirSync(join(state.dir, "other/home/.claude/skills/new"), { recursive: true });
    state.merged("home/.claude/skills/new/SKILL.md", "new\n");
    state.merged("home/.claude/skills/old/SKILL.md", null);
    const tip = state.merged("home.nix", "{ }\n");
    assert.equal(start(state), `~/.dotfiles caught up with origin/main: 3 commits, ${edited.slice(0, 7)}..${tip.slice(0, 7)}; home.nix changed, and home/.claude/skills/new, home/.claude/skills/old added or removed: run \`rebuild\` to apply them.`);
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

// usage.mjs: the ledger of tokens spent, recorded at each stop (in a
// scratch HOME), and its reports
describe("usage", () => {
  const now = new Date().toISOString();
  // an assistant message's lines: one per content block, the same id and usage
  const said = (id, cacheRead, { blocks = 1, model = "claude-opus-5-5" } = {}) =>
    Array.from({ length: blocks }, () => ({
      type: "assistant",
      timestamp: now,
      message: { id, model, usage: { input_tokens: 1, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 10, output_tokens: 5 } },
    }));
  const jsonl = (entries) => entries.map((entry) => JSON.stringify(entry) + "\n").join("");
  const scratch = () => {
    const home = scratchDir();
    const project = join(home, ".claude/projects/p");
    mkdirSync(join(project, "s1/subagents"), { recursive: true });
    const run = (args, input, options) => runHook("usage", input, { args, env: { ...process.env, HOME: home }, ...options });
    const ledger = () => lines(readFileSync(join(home, ".claude/usage/ledger.jsonl"), "utf8")).map((line) => JSON.parse(line));
    // --agent's Tokens line; the summary before it and the breakdown after it have tests of their own
    const tokensOf = (id) => run(["--agent", id]).stdout.split("\n").find((line) => line.startsWith("Tokens: "));
    // an agent's transcript and meta.json, and its stop
    const agent = (id, entries, meta, type = "general-purpose") => {
      const transcript = join(project, `s1/subagents/agent-${id}.jsonl`);
      appendFileSync(transcript, typeof entries === "string" ? entries : jsonl(entries));
      if (meta) writeFileSync(transcript.replace(/\.jsonl$/, ".meta.json"), JSON.stringify(meta));
      return run(["--hook"], {
        hook_event_name: "SubagentStop",
        session_id: "s1",
        cwd: "/w/repo",
        agent_id: id,
        agent_type: type,
        agent_transcript_path: transcript,
        effort: { level: "high" },
        last_assistant_message: "a reply the ledger never keeps",
      });
    };
    const session = (id, entries) => {
      const transcript = join(project, `${id}.jsonl`);
      appendFileSync(transcript, typeof entries === "string" ? entries : jsonl(entries));
      return run(["--hook"], { hook_event_name: "Stop", session_id: id, cwd: "/w/repo", transcript_path: transcript });
    };
    // the plan's windows as a status line's input gives them: each window's
    // used % and when it resets, in hours from the suite's `now`, so two
    // readings of one window give the same second
    const windows = (week, fiveHour) => {
      const window = ([used_percentage, hours]) => ({ used_percentage, resets_at: Math.round(Date.parse(now) / 1000 + hours * 3600) });
      return run(["--status"], { rate_limits: { ...(week && { seven_day: window(week) }), ...(fiveHour && { five_hour: window(fiveHour) }) } });
    };
    const readings = () => {
      const file = join(home, ".claude/usage/windows.jsonl");
      return existsSync(file) ? lines(readFileSync(file, "utf8")).map((line) => JSON.parse(line)) : [];
    };
    // gh on PATH (fakeCommand, in HOME/bin), then a run of usage
    const gh = (body) => {
      const { bin } = fakeCommand("gh", body, join(home, "bin"));
      return (args) => run(args, undefined, { env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` } });
    };
    return { home, run, ledger, tokensOf, agent, session, windows, readings, gh };
  };

  test("--hook: a row per message once, only what's new at each stop, and the agent's place", () => {
    const { ledger, agent } = scratch();
    const meta = { agentType: "general-purpose", description: "Fix issue 1", spawnDepth: 1 };
    assert.equal(agent("a1", [{ type: "user", message: { content: "a prompt the ledger never keeps" } }, ...said("m1", 100, { blocks: 3 })], meta).status, 0);
    // stopped again: m2, and m3's first line half written
    const half = JSON.stringify(said("m3", 300)[0]);
    agent("a1", jsonl(said("m2", 200)) + half.slice(0, 20));
    // done: the rest of m3's line
    agent("a1", half.slice(20) + "\n");
    const rows = ledger();
    assert.deepEqual(
      rows.filter((row) => row.kind === "message").map((row) => [row.id, row.agent, row.cacheRead]),
      [["m1", "a1", 100], ["m2", "a1", 200], ["m3", "a1", 300]],
    );
    const stops = rows.filter((row) => row.kind === "agent");
    assert.equal(stops.length, 3);
    assert.deepEqual(
      { ...stops[0], at: undefined, load: undefined },
      { kind: "agent", at: undefined, session: "s1", agent: "a1", parent: null, depth: 1, type: "general-purpose", description: "Fix issue 1", effort: "high", cwd: "/w/repo", load: undefined },
    );
    // the machine's load at each stop, and the agent's whole profile so far
    assert.ok(stops.every((stop) => typeof stop.load === "number"));
    assert.deepEqual(
      rows.filter((row) => row.kind === "steps").map((row) => [row.agent, row.steps]),
      [["a1", 1], ["a1", 2], ["a1", 3]],
    );
    assert.doesNotMatch(JSON.stringify(rows), /never keeps/);
  });

  // plan review F10: session 3d4158ee's transcript gained a line of 2,030
  // NULs (2026-11-23), and every stop after it failed on that line
  test("--hook: a line it can't read is skipped and counted, and the stops after it record", () => {
    const { ledger, agent, session } = scratch();
    session("s1", said("m1", 100));
    const nul = "\0".repeat(2030) + "\n";
    session("s1", nul + jsonl(said("m2", 200)));
    session("s1", said("m3", 300));
    agent("a1", nul + jsonl(said("m4", 400)), { description: "Fix issue 1", spawnDepth: 1 });
    const rows = ledger();
    assert.deepEqual(rows.filter((row) => row.kind === "message").map((row) => row.id), ["m1", "m2", "m3", "m4"]);
    assert.deepEqual(
      rows.filter((row) => row.kind === "agent" || row.kind === "session").map((row) => [row.kind, row.unreadable]),
      [["session", undefined], ["session", 1], ["session", undefined], ["agent", 1]],
    );
  });

  // a builder's tree: its steps `minutes` from now, each rereading
  // `cacheRead` tokens and calling one tool; its stops come after them all
  const minutes = (n) => new Date(Date.now() + n * 60_000).toISOString();
  const stepped = (id, minute, cacheRead, call) => ({
    type: "assistant",
    timestamp: minutes(minute),
    message: {
      id,
      model: "claude-opus-5-5",
      usage: { input_tokens: 0, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0, output_tokens: 0 },
      content: call ? [{ type: "tool_use", id: `${id}-0`, name: call[0], input: call[1] }] : [{ type: "text", text: "done" }],
    },
  });
  // a1 at 5k a step: a read, a plan review, an edit, round 1, its reply;
  // r1 (10k) began in its plan review and r2 (20k) in its review; x1 has
  // no steps row
  const tree = () => {
    const ran = scratch();
    const reviewer = { subagent_type: "change-reviewer" };
    ran.agent("r1", [stepped("r1m", -28, 200_000)], { description: "Plan review", spawnDepth: 2, parentAgentId: "a1" }, "change-reviewer");
    ran.agent("r2", [stepped("r2m", -9, 400_000)], { description: "Round 1 review", spawnDepth: 2, parentAgentId: "a1" }, "change-reviewer");
    ran.agent(
      "a1",
      [
        stepped("m1", -30, 100_000, ["Read", { file_path: "/a" }]),
        stepped("m2", -29, 100_000, ["Agent", reviewer]),
        stepped("m3", -20, 100_000, ["Edit", { file_path: "/repo/x.ts" }]),
        stepped("m4", -10, 100_000, ["Agent", reviewer]),
        stepped("m5", -1, 100_000),
      ],
      { description: "Fix issue 1", spawnDepth: 1 },
      "builder",
    );
    appendFileSync(join(ran.home, ".claude/usage/ledger.jsonl"), JSON.stringify({ kind: "agent", at: now, session: "s1", agent: "x1", parent: "a1", type: "Explore" }) + "\n");
    return ran;
  };

  test("--agent: after what happened, the Tokens line, then where it went by agent and kind, with the load at its stops", () => {
    const { run } = tree();
    const ran = run(["--agent", "a1"]);
    assert.equal(ran.status, 0, ran.stderr);
    const [tokens, ...where] = ran.stdout.trimEnd().split("\n").slice(3);
    assert.match(tokens, /^Tokens: .*\(this agent and the 2 it started\)/);
    assert.equal(where[0], "Where it went (this agent and the 3 below it; weighted tokens, as usage.mjs's header says):");
    assert.match(where[1], new RegExp(`^- Time: 29m start to end: the model 1m, tools 0s, waiting 0s, 0 compactions 0s\\. Machine load [\\d.]+ on average, [\\d.]+ at most, on ${availableParallelism()} cores \\(3 stops sampled\\)\\.$`));
    assert.deepEqual(where.slice(2), [
      "- By agent: itself 45% (5 steps), change-reviewer ×2 55%.",
      "- Its own steps by kind, share of its cost (steps): agents 40% (2), reading 20% (1), edits 20% (1), replies 20% (1).",
      "- Its cost by what it reread or wrote: its start 100%.",
      "- Single reads: 20% of its steps (one call that reads; builders were 47% in the 2026-11-22 usage audit, before the change skill asked for a step's reads in one turn).",
      `${docsRead}none.`,
      "- Not counted: 1 agent below it with no steps recorded (x1).",
    ]);
  });

  const docsRead = "- Docs read (Markdown outside a git dir and /tmp; in, then reread at each later step up to a compaction, share of the cost): ";

  test("--agent: the Markdown it and each type below it read, in, reread and their share of the cost", () => {
    const { run, agent } = scratch();
    const inRepo = (row) => ({ ...row, cwd: "/w/repo" });
    const text = (id, minute, chars) => ({ type: "user", timestamp: minutes(minute), message: { content: [{ type: "tool_result", tool_use_id: `${id}-0`, content: "x".repeat(chars) }] } });
    // r1 greps the log: 27,000 characters, 10k tokens, held 500 of its 10,500
    agent(
      "r1",
      [inRepo(stepped("r1a", -20, 100_000, ["Grep", { pattern: "Home", path: "docs/ux-log.md" }])), text("r1a", -19, 27_000), inRepo(stepped("r1b", -18, 110_000))],
      { description: "UX review", spawnDepth: 2, parentAgentId: "d1" },
      "ux-reviewer",
    );
    // d1 reads ux.md (54,000 characters, held 1,000 at each of 2 steps, of
    // 17,050) and its own survey, which isn't a doc
    agent(
      "d1",
      [
        inRepo(stepped("m1", -30, 100_000, ["Read", { file_path: "/w/repo/docs/ux.md" }])),
        text("m1", -29, 54_000),
        inRepo(stepped("m2", -28, 120_000, ["Read", { file_path: "/w/repo/.git/claude/survey-x.md" }])),
        text("m2", -27, 2_700),
        inRepo(stepped("m3", -26, 121_000)),
      ],
      { description: "Fix issue 1", spawnDepth: 1 },
      "builder",
    );
    const ran = run(["--agent", "d1"]);
    assert.equal(ran.status, 0, ran.stderr);
    assert.ok(
      ran.stdout.split("\n").includes(`${docsRead}itself 54KB in, 108KB reread, 12% (docs/ux.md 54KB); ux-reviewer ×1 27KB in, 27KB reread, 5% (docs/ux-log.md 27KB).`),
      ran.stdout,
    );
  });

  // a row recorded before a change to how steps.mjs reads the calls is read
  // again, only where its transcript is still on disk and the agent has
  // stopped, and only its stages move (plan review F6)
  test("--restep: a finished agent's stages read again from its transcript, the rest of its row as recorded", () => {
    const { run, agent, ledger, home } = scratch();
    const refused = (id, minute) => ({ type: "user", timestamp: minutes(minute), message: { content: [{ type: "tool_result", tool_use_id: `${id}-0`, is_error: true, content: "PreToolUse:Bash hook error: The change review isn't ready" }] } });
    agent(
      "a1",
      [
        stepped("m1", -30, 100_000, ["Agent", { subagent_type: "change-reviewer", prompt: "output /r/.git/claude/plan-review-x.md" }]),
        stepped("m2", -20, 100_000, ["Edit", { file_path: "/repo/x.ts" }]),
        stepped("m3", -10, 100_000, ["Agent", { subagent_type: "change-reviewer", prompt: "output /r/.git/claude/review-x.md" }]),
        stepped("m4", -5, 100_000, ["Bash", { command: "gh pr create --draft --body-file /r/.git/claude/pr-body-x.md" }]),
        refused("m4", -5),
        stepped("m5", -1, 100_000),
      ],
      { description: "Fix issue 1", spawnDepth: 1 },
      "builder",
    );
    const recorded = ledger().find((row) => row.kind === "steps");
    // as the stage rules before 2026-12-02 recorded it: the refused create started PR
    const old = { ...recorded, starts: { ...recorded.starts, PR: Date.parse(minutes(-5)) }, docs: { "kept.md": { chars: 1 } } };
    appendFileSync(join(home, ".claude/usage/ledger.jsonl"), JSON.stringify(old) + "\n" + JSON.stringify({ kind: "steps", at: now, session: "s9", agent: "gone", cost: 1 }) + "\n");
    const ran = run(["--restep"]);
    assert.equal(ran.stdout, "Re-stepped 1 agent; 0 unchanged, 1 with no steps row or no transcript on disk, 0 still running.\n", ran.stderr);
    assert.deepEqual(ledger().at(-1), { ...old, starts: recorded.starts });
    assert.equal(run(["--restep", "a1"]).stdout, "Re-stepped 0 agents; 1 unchanged, 0 with no steps row or no transcript on disk, 0 still running.\n");
    // its transcript went on past its last row: its next stop writes a fresh one
    appendFileSync(join(home, ".claude/projects/p/s1/subagents/agent-a1.jsonl"), JSON.stringify(stepped("m6", 5, 100_000)) + "\n");
    assert.equal(run(["--restep", "a1"]).stdout, "Re-stepped 0 agents; 0 unchanged, 0 with no steps row or no transcript on disk, 1 still running.\n");
  });

  // when a record's first look at the diff began
  const round1At = (record) => record.happened.find((item) => item.what === "review" && item.look === "diff").at;
  const happenedHead = (id) => `What happened (its own activities and the agents it ran, the costliest first; \`--record ${id}\` gives each one):`;

  // the user, 2026-12-02, of a043b1935273a4453's summary: "lets change the
  // 'cost' line into a summary line in the exact format you provided"; then
  // "before pr and after pr is useful metadata but it is not 'what
  // happened', it is *when* it happened": a bullet per activity, the
  // costliest first, and `--record` the items a process review reads
  test("--agent: what happened, a bullet per activity, the costliest first, before the Tokens line; --record, each item", () => {
    const { run, agent, ledger, home } = scratch();
    const refused = (id, minute, content) => ({ type: "user", timestamp: minutes(minute), message: { content: [{ type: "tool_result", tool_use_id: `${id}-0`, is_error: true, content }] } });
    const layout = "PreToolUse:Bash hook error: The PR body (/r/b.md) isn't in the shape the `change` skill's PR body step gives: no Change.";
    const sent = (type, output) => ["Agent", { subagent_type: type, prompt: output && `output /r/.git/claude/${output}` }];
    // one below it, refused twice for a command that writes, whose
    // review file names its round and two findings
    const review = join(home, "r/.git/claude/review-x.md");
    mkdirSync(dirname(review), { recursive: true });
    writeFileSync(review, "# Change review: x @ 1234567, round 1\n\n## Findings\n\n- F1 one\n- F2 two\n\n## Gaps\n\n- F9 not one\n");
    agent(
      "r1",
      [
        { type: "user", timestamp: minutes(-39.5), message: { content: `round 1, output ${review}` } },
        stepped("r1a", -39, 1000, ["Bash", { command: "pnpm format" }]),
        refused("r1a", -39, "PreToolUse:Bash hook error: The change-reviewer runs only commands that read."),
        stepped("r1b", -38, 1000, ["Bash", { command: "pnpm lint --fix" }]),
        refused("r1b", -38, "PreToolUse:Bash hook error: The change-reviewer runs only commands that read."),
      ],
      { description: "Round 1", spawnDepth: 2, parentAgentId: "a1" },
      "change-reviewer",
    );
    const commit = (id, minute) => stepped(id, minute, 1000, ["Bash", { command: `git commit -m "${id}"` }]);
    agent(
      "a1",
      [
        stepped("m1", -60, 1000, sent("fork")),
        stepped("m2", -58, 1000, ["Write", { file_path: "/tmp/claude-1000/x/agents/b/n.md" }]),
        refused("m2", -58, "PreToolUse:Write hook error: /tmp/claude-1000/x/agents/b/n.md is in the scratchpad, outside this agent's own scratch folder."),
        stepped("m3", -55, 1000, sent("change-reviewer", "plan-review-x.md")),
        stepped("m4", -50, 1000, sent("ux-reviewer", "ux-review-design-x.md")),
        stepped("m5", -45, 1000, ["Edit", { file_path: "/r/x.ts" }]),
        commit("m6", -44),
        stepped("m7", -40, 1000, sent("doc-curator")),
        stepped("m8", -39, 1000, sent("change-reviewer", "review-x.md")),
        // round 1 answers when r1 ends, its last step 38 minutes ago
        { type: "user", timestamp: minutes(-38), toolUseResult: { agentId: "r1" }, message: { content: [{ type: "tool_result", tool_use_id: "m8-0", content: "done" }] } },
        stepped("m9", -38, 1000, sent("critical-reviewer", "critical-review-x.md")),
        commit("m10", -30),
        // a second curator run on the fix's note: one name twice reads "docs ×2"
        stepped("m10b", -28, 1000, sent("doc-curator")),
        stepped("m11", -25, 1000, sent("change-reviewer", "review-x.md")),
        stepped("m12", -24, 1000, sent("critical-reviewer", "critical-review-x.md")),
        commit("m13", -20),
        stepped("m14", -15, 1000, sent("change-reviewer", "review-x.md")),
        stepped("m15", -12, 1000, ["Bash", { command: "gh pr create --draft --body-file /r/b.md" }]),
        refused("m15", -12, layout),
        stepped("m16", -10, 1000, ["Bash", { command: "gh pr create --draft --body-file /r/b.md" }]),
        refused("m16", -10, layout),
        // the coordinator's word ends a 6-minute wait, which the retries don't count as lost
        { type: "user", timestamp: minutes(-4), message: { content: "The coordinator sent a message while you were working: go on" } },
        stepped("m17", -3, 1000, ["Bash", { command: "gh pr create --draft --body-file /r/b.md" }]),
        stepped("m18", -1, 1000),
      ],
      { description: "Fix issue 1", spawnDepth: 1 },
      "builder",
    );
    const ran = run(["--agent", "a1"]);
    assert.equal(ran.status, 0, ran.stderr);
    const [head, ...rest] = ran.stdout.split("\n");
    assert.equal(head, happenedHead("a1"));
    assert.deepEqual(rest.slice(0, 10), [
      "- **3 commits:** 48% of the cost and 17m in the work they hold.",
      "- **Work no commit holds:** 43% of the cost, 13m, most of it in review (14%) and survey (10%).",
      "- **9 review passes:** 10% of the cost: 4 code reviews (plan; round 1: 2 findings; recheck 1; recheck 2), 1 read of the design (design), 2 doc writer runs (docs ×2), 2 critical reviews (round 1; recheck 1).",
      "- **Other agents:** 1 fork of itself.",
      // to each retry, less the wait on the coordinator between
      "- **Turned down 3 times:** the PR body's layout twice (retried after 3m, 1m); a write outside its scratch folder once, never retried.",
      "- **Waited once:** 6m on a message.",
      "- **1 message mid-task:** from the coordinator.",
      "- **The PR:** opened.",
      "- **Its agents were turned down twice:** a command that writes twice, never retried.",
      rest[9],
    ]);
    assert.match(rest[9], /^Tokens: /);
    // the record: each agent's items, a review joined to its agent's cost and findings
    const record = JSON.parse(run(["--record", "a1"]).stdout);
    assert.deepEqual(Object.keys(record), ["agent", "type", "description", "parent", "from", "to", "cost", "happened", "churn", "below"]);
    // churn: the first review is round 1 (m8, 39 minutes ago) to its call's
    // end (`at + ms`, its answer 38 minutes ago; the critical pass starts then,
    // not inside it): its own work and commits in it and r1, which started in it;
    // after it, the rest; no commit names a finding; its 3 turn-downs and its
    // reviewer's 2
    const total = record.cost + record.below.reduce((sum, one) => sum + one.cost, 0);
    const end = new Date(new Date(round1At(record)).getTime() + record.happened.find((item) => item.what === "review" && item.look === "diff").ms).toISOString();
    const costOf = (keep) => record.happened.filter((item) => keep(item.at)).reduce((sum, item) => sum + (item.cost ?? 0), 0);
    const during = costOf((at) => at >= round1At(record) && at < end) + record.below[0].cost;
    const later = costOf((at) => at >= end);
    assert.ok(later > 0);
    assert.deepEqual(record.churn, { cost: total, firstLook: during / total, after: later / total, lateCatches: 0, turnedDown: 5, atStakes: true });
    assert.deepEqual(record.below.map((one) => [one.agent, one.type, one.findings?.ids]), [["r1", "change-reviewer", ["F1", "F2"]]]);
    const round1 = record.happened.find((item) => item.agent === "r1");
    assert.deepEqual(
      { ...round1, at: undefined, stage: undefined, ms: undefined },
      { what: "review", at: undefined, reviewer: "change-reviewer", look: "diff", round: 1, agent: "r1", ms: undefined, stage: undefined, childCost: record.below[0].cost, findings: { file: "review-x.md", label: "round 1", sha: "1234567", ids: ["F1", "F2"], toRecheck: null } },
    );
    assert.equal(round1.stage, "review");
    assert.match(round1.at, /^\d{4}-\d\d-\d\dT/);
    // each step's cost sits in one commit or work item
    assert.equal(record.happened.reduce((sum, item) => sum + (item.cost ?? 0), 0), record.cost);
    const missing = run(["--record", "nobody"]);
    assert.equal(missing.status, 1);
    // a row recorded before what happened was kept: the Tokens line leads, as before
    const { happened, ...before } = ledger().findLast((row) => row.kind === "steps" && row.agent === "a1");
    assert.ok(happened);
    appendFileSync(join(home, ".claude/usage/ledger.jsonl"), JSON.stringify(before) + "\n");
    assert.match(run(["--agent", "a1"]).stdout, /^Tokens: /);
  });

  // .dotfiles skills-prune, 2026-12-04: 213 of 535 agents' compactions with
  // a skill loaded brought back none, and the `change` and `ui` skills came
  // back cut; what happened says which, and whether it was loaded again
  test("--agent: the skills its compactions lost, and its agents'", () => {
    const { run, agent } = scratch();
    const boundary = (minute) => ({ type: "system", subtype: "compact_boundary", timestamp: minutes(minute), compactMetadata: { trigger: "auto", durationMs: 60_000 } });
    const back = (minute, named) => ({
      type: "attachment",
      timestamp: minutes(minute),
      attachment: { type: "invoked_skills", skills: Object.entries(named).map(([name, cut]) => ({ name, content: cut ? "# x\n[... skill content truncated for compaction]" : "# x\n" })) },
    });
    const skill = (id, minute, name) => stepped(id, minute, 1000, ["Skill", { skill: name }]);
    const ls = (id, minute) => stepped(id, minute, 1000, ["Bash", { command: "ls" }]);
    agent(
      "r1",
      [
        { type: "user", timestamp: minutes(-50), message: { content: "plan mode" } },
        skill("r1a", -50, "change"),
        boundary(-45),
        ls("r1b", -44),
      ],
      { description: "Plan review", spawnDepth: 2, parentAgentId: "a1" },
      "change-reviewer",
    );
    agent(
      "a1",
      [
        skill("m1", -60, "change"),
        skill("m2", -59, "ui"),
        stepped("m3", -55, 1000, ["Agent", { subagent_type: "change-reviewer", prompt: "plan" }]),
        { type: "user", timestamp: minutes(-44), toolUseResult: { agentId: "r1" }, message: { content: [{ type: "tool_result", tool_use_id: "m3-0", content: "done" }] } },
        // none came back, and only `change` is loaded again
        boundary(-40),
        ls("m4", -39),
        skill("m5", -38, "change"),
        // both cut, and both loaded again
        boundary(-30),
        back(-30, { change: true, ui: true }),
        skill("m6", -29, "change"),
        skill("m7", -28, "ui"),
        // both whole: nothing lost
        boundary(-20),
        back(-20, { change: false, ui: false }),
        ls("m8", -19),
        stepped("m9", -1, 1000),
      ],
      { description: "Fix issue 1", spawnDepth: 1 },
      "builder",
    );
    const said = run(["--agent", "a1"]).stdout.split("\n");
    assert.ok(said.includes("- **3 compactions:** 3m; 2 of them lost skills (1 didn't bring back `change` or `ui`, 1 cut `change` and `ui` short), loaded again each time (1 in part)."), said.join("\n"));
    assert.ok(said.includes("- **Skills loaded:** `change`, `ui`."), said.join("\n"));
    assert.ok(said.includes("- **Its agents lost skills at a compaction:** code review (plan): 1 compaction, didn't bring back `change`, never loaded again."), said.join("\n"));
    // a compaction that lost nothing, or a row recorded before compactions held `skills`: no bullet
    const quiet = scratch();
    quiet.agent("q1", [skill("q1a", -10, "change"), boundary(-9), back(-9, { change: false }), ls("q1b", -8)], { description: "Quiet", spawnDepth: 1 }, "builder");
    assert.doesNotMatch(quiet.run(["--agent", "q1"]).stdout, /lost/);
  });

  // a20f979392e9d9fc0's checks, 2026-12-01: gh's --watch and an awk print
  // `<name>: pass`, a cut leaves the result last on its line; a043's
  // background watch ran beside its foreground polls, counted once
  test("--agent: CI's results as gh, awk and cut print them, and its time watched counted once", () => {
    const { run, agent } = scratch();
    const done = (id, minute, content, toolUseResult) => ({ type: "user", timestamp: minutes(minute), ...(toolUseResult && { toolUseResult }), message: { content: [{ type: "tool_result", tool_use_id: `${id}-0`, content }] } });
    const ci = (id, minute, command) => stepped(id, minute, 1000, ["Bash", { command }]);
    agent(
      "c1",
      [
        ci("m1", -30, "timeout 230 gh pr checks 7 --watch"),
        done("m1", -30, "Command running in background with ID: b1.", { backgroundTaskId: "b1" }),
        ci("m2", -28, "gh pr checks 7 | awk -F'\\t' '{print $1\": \"$2}'"),
        done("m2", -24, "Web end-to-end tests (6/6): pending"),
        ci("m3", -22, "gh pr checks 7 | cut -f2 | sort | uniq -c"),
        done("m3", -21, "      1 All checks\tfail"),
        { type: "attachment", timestamp: minutes(-20), attachment: { type: "queued_command", prompt: "<task-notification>\n<tool-use-id>m1-0</tool-use-id>\n<status>completed</status>\n</task-notification>" } },
        ci("m4", -10, "gh pr checks 7 --watch | tail -3"),
        done("m4", -9, "All checks: pass\nAnalyze (actions): pass"),
        stepped("m5", -8, 1000),
      ],
      { description: "Fix CI", spawnDepth: 1 },
      "builder",
    );
    const ran = run(["--agent", "c1"]);
    assert.equal(ran.status, 0, ran.stderr);
    // the background watch passed as it ended; 10m from it, the polls inside it, then 1m
    assert.ok(ran.stdout.includes("\n- **CI checked 4 times:** 2 passed, 1 pending, 1 failed, 11m watching.\n"), ran.stdout);
  });

  // a finished agent's report reaches the main session by itself: a
  // background agent's on its notification, a foreground one's on its
  // call's return (plan review F5)
  test("--hook in the main session: a finished agent's report on its notification or its call's return, and nothing else", () => {
    const { run } = tree();
    const said = (input) => {
      const ran = run(["--hook"], { session_id: "s1", cwd: "/w/repo", ...input });
      assert.equal(ran.status, 0, ran.stderr);
      return ran.stdout ? JSON.parse(ran.stdout).hookSpecificOutput : null;
    };
    const notified = said({ hook_event_name: "UserPromptSubmit", prompt: "<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n</task-notification>" });
    assert.equal(notified.hookEventName, "UserPromptSubmit");
    // its summary alone, in place of the Tokens line (the user, 2026-12-02;
    // plan review F12): the rest stays with --agent
    assert.equal(
      notified.additionalContext,
      "Agent a1 finished (Fix issue 1). Measured by the usage.mjs hook from its ledger, for the update (nothing to run):\n" +
        `${happenedHead("a1")}\n- **Its work:** 45% of the cost, 1m, most of it in review (18%) and survey (9%).\n- **2 review passes:** 2 code reviews (plan; round 1).`,
    );
    const returned = said({ hook_event_name: "PostToolUse", tool_name: "Agent", tool_response: { status: "completed", agentId: "r2", content: [] } });
    assert.equal(returned.hookEventName, "PostToolUse");
    assert.equal(returned.additionalContext, `Agent r2 finished (Round 1 review). Measured by the usage.mjs hook from its ledger, for the update (nothing to run):\n${happenedHead("r2")}\n- **Its work:** 100% of the cost, 0s, all of it in survey.`);
    for (const input of [
      // in an agent: its reviewers' reports would sit in its context
      { hook_event_name: "PostToolUse", agent_id: "a1", tool_name: "Agent", tool_response: { status: "completed", agentId: "r2" } },
      // a background agent's launch, and a typed prompt
      { hook_event_name: "PostToolUse", tool_name: "Agent", tool_response: { status: "async_launched", agentId: "r2" } },
      { hook_event_name: "UserPromptSubmit", prompt: "what did <task-id>a1</task-id> cost?" },
      // a shell's notification: no agent of that id
      { hook_event_name: "UserPromptSubmit", prompt: "<task-notification><task-id>b7</task-id></task-notification>" },
    ])
      assert.equal(said(input), null, JSON.stringify(input));
  });

  // each line is what settings.json's jq one-liner printed for that input,
  // run under bash before --status replaced it (2026-11-11), but for the
  // colour a context nearly full has since and the tokens dropped from it
  // (2026-12-04: "remove", the user)
  test("--status: the status line the jq one-liner printed, input by input", () => {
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
      const ran = typeof input === "string" ? run(["--status"], undefined, { input }) : run(["--status"], input);
      assert.equal(ran.stdout, stdout, JSON.stringify(input));
      assert.equal(ran.status, status, JSON.stringify(input));
    }
  });

  test("--status: each reading of the plan's windows that differs from the last is kept, and a save that fails still prints", () => {
    const { home, run, readings } = scratch();
    const limits = (used, resets_at = 1794389400) => ({ five_hour: { used_percentage: used, resets_at }, seven_day: { used_percentage: 71, resets_at: 1794740400 } });
    // a session's first input has no windows yet
    run(["--status"], { model: { display_name: "Opus 5.5" } });
    assert.deepEqual(readings(), []);
    run(["--status"], { rate_limits: limits(2) });
    run(["--status"], { rate_limits: limits(2) });
    run(["--status"], { rate_limits: limits(3) });
    run(["--status"], { rate_limits: { five_hour: { used_percentage: 4, resets_at: 1794389400 } } });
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
    run(["--status"], { rate_limits: limits(5) });
    assert.equal(lines(readFileSync(join(home, ".claude/usage/windows.jsonl"), "utf8")).length, 5);
    // nowhere to save: the line is printed all the same
    const nowhere = scratchDir();
    writeFileSync(join(nowhere, ".claude"), "a file where the folder would go");
    const ran = runHook("usage", { model: { display_name: "Opus 5.5" }, rate_limits: limits(6) }, { args: ["--status"], env: { ...process.env, HOME: nowhere } });
    assert.equal(ran.stdout, "\x1b[36mOpus 5.5\x1b[0m | ctx: 0% | 5h: 6% (4:30 AM) | week: 71% (Sun 6:00 AM)");
    assert.equal(ran.status, 0, ran.stderr);
  });

  // each reset time is New York's, as `TZ=America/New_York date -d @<resets_at>`
  // gives it, on a machine whose clock is UTC (2026-12-04)
  test("--status: the plan's windows, the 5-hour one first, each with its used % and when it resets in New York", () => {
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
      const ran = scratch().run(["--status"], undefined, { input: input(limits) });
      assert.equal(ran.stdout, frame + windows, JSON.stringify(limits));
      assert.equal(ran.status, 0, ran.stderr);
    }
    // JSON's 1e400 reads as Infinity
    const ran = scratch().run(["--status"], undefined, { input: input({ five_hour: window(18, 1796408400) }).replace("1796408400", "1e400") });
    assert.equal(ran.stdout, frame);
    assert.equal(ran.status, 0, ran.stderr);
  });

  // 4102462800 is Fri 2100-01-01 12:00 AM in New York and 4102300800 Wed
  // 2099-12-30 3:00 AM (`TZ=America/New_York date -d @…`): resets still to come
  // dimmed, as it may be out of date: "keep the last saved reading, but dimmed
  // until the session's first reply brings a fresh one" ("thats fine", the
  // user, 2026-12-04); a window nearly full keeps its colour, dimmed too
  test("--status: before a session's first reply, the windows show dimmed as the last reading saved, until they reset", () => {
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
      const ran = run(["--status"], first);
      assert.equal(ran.stdout, frame + windows, JSON.stringify(rows));
      assert.equal(ran.status, 0, ran.stderr);
    }
    // once the input has the windows, they're what shows, undimmed
    saved({ five_hour: { used: 45, resetsAt: 4102300800 }, seven_day: { used: 91, resetsAt: 4102462800 } });
    assert.equal(run(["--status"], { ...first, rate_limits: { seven_day: { used_percentage: 3, resets_at: 4102462800 } } }).stdout, frame + " | week: 3% (Fri 12:00 AM)");
  });

  test("--agent: the Tokens line is the workstream's share of each window, by what its tokens cost", () => {
    const { agent, windows, tokensOf } = scratch();
    // a1's workstream: 6M of the 15M cache read, the rest alike message by message
    agent("a1", said("m1", 1_000_000), { description: "Fix issue 1", spawnDepth: 1 });
    agent("r1", said("m2", 2_000_000), { description: "Round 1 review", spawnDepth: 2, parentAgentId: "a1" });
    agent("x1", said("m3", 3_000_000), { description: "Explore", spawnDepth: 3, parentAgentId: "r1" });
    agent("b1", said("m4", 9_000_000), { description: "Fix issue 2", spawnDepth: 1 });
    agent("c1", said("m5", 100), { description: "A look", spawnDepth: 1 });
    windows([50, 100], [20, 2]);
    // an idle session's older reading of the same windows, and one of a week since reset
    windows([40, 100], [10, 2]);
    windows([99, -1]);
    assert.equal(tokensOf("a1"), "Tokens: about 20% of the week, about 8.0% of this 5-hour window (this agent and the 2 it started)");
    assert.equal(tokensOf("b1"), "Tokens: about 30% of the week, about 12% of this 5-hour window (this agent)");
    assert.equal(tokensOf("c1"), "Tokens: under 0.1% of the week, under 0.1% of this 5-hour window (this agent)");
    // a 5-hour window that began after the work
    windows(null, [1, 5.5]);
    assert.equal(tokensOf("a1"), "Tokens: about 20% of the week, none of this 5-hour window (this agent and the 2 it started)");
  });

  test("--agent: a window with no reading, or one that has reset, is left out and the line says why", () => {
    const { agent, windows, tokensOf } = scratch();
    agent("a1", said("m1", 1_000_000), { description: "Fix issue 1", spawnDepth: 1 });
    windows([50, 100]);
    assert.equal(tokensOf("a1"), "Tokens: about 50% of the week (this agent); no reading of this 5-hour window yet");
    windows(null, [20, -1]);
    assert.equal(tokensOf("a1"), "Tokens: about 50% of the week (this agent); this 5-hour window has reset since its last reading");
  });

  test("--agent: with no window to go by, the Tokens line sums the agent and every agent below it, and only them", () => {
    const { run, agent, tokensOf } = scratch();
    agent("a1", said("m1", 1_000_000), { description: "Fix issue 1", spawnDepth: 1 });
    agent("r1", said("m2", 2_000_000), { description: "Round 1 review", spawnDepth: 2, parentAgentId: "a1" });
    agent("x1", said("m3", 3_000_000), { description: "Explore", spawnDepth: 3, parentAgentId: "r1" });
    agent("b1", said("m4", 9_000_000), { description: "Fix issue 2", spawnDepth: 1 });
    // progress summaries (round 2 F12): two while r1 ran, one while only b1 did
    const running = (...ids) => ids.map((id) => ({ id, type: "subagent", status: "running", description: "x" }));
    const fork = (agent_id, background_tasks) =>
      run(["--hook"], { hook_event_name: "SubagentStop", session_id: "s1", agent_id, agent_type: "", agent_transcript_path: "/nowhere", background_tasks });
    fork("f1", [...running("r1", "b1"), { id: "c1", type: "shell", status: "running", description: "a command" }]);
    fork("f2", running("r1"));
    fork("f3", running("b1"));
    const ran = run(["--agent", "a1"]);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(
      tokensOf("a1"),
      "Tokens: 6.0M cache read, 30 cache write, 15 output, 3 input over 3 turns (this agent and the 2 it started); " +
        "no reading of the week yet; no reading of this 5-hour window yet; " +
        "not counted: up to 2 progress summaries Claude Code forked while it ran",
    );
    assert.match(run(["--agent", "b1"]).stdout, /; not counted: up to 2 progress summaries/);
    assert.match(run(["--agent", "x1"]).stdout, /^Tokens: 3\.0M cache read.* over 1 turn \(this agent\); no reading of the week yet/m);
    const none = run(["--agent", "zz"]);
    assert.equal(none.status, 1);
    assert.equal(none.stdout, "No usage recorded for agent zz.\n");
  });

  // a resumed session's transcript repeats the earlier one's messages
  // a main session's cache write is weighed as 1-hour, an agent's as 5-minute: 81 = 700 × 0.05 + 10 × 2 + 5 × 5 + 1
  test("--since: each workstream and main session, weighted, a message in two transcripts counted once", () => {
    const { run, agent, session } = scratch();
    session("s1", said("m1", 500));
    session("s2", [...said("m1", 500), ...said("m2", 700)]);
    agent("a1", said("m3", 100), { description: "Fix issue 1", spawnDepth: 1 });
    agent("r1", said("m4", 50), { description: "Round 1 review", spawnDepth: 2, parentAgentId: "a1" });
    const ran = run([]);
    assert.equal(ran.status, 0, ran.stderr);
    const table = ran.stdout.split("\n").map((line) => line.split(/\s{2,}/));
    assert.deepEqual(table[1], ["", "turns", "cache read", "cache write", "output", "input", "weighted", "agents"]);
    assert.deepEqual(table[2], ["Fix issue 1", "2", "150", "20", "10", "2", "84.5", "2"]);
    assert.deepEqual(table[3], ["main s2 repo", "1", "700", "10", "5", "1", "81", ""]);
    assert.deepEqual(table[4], ["main s1 repo", "1", "500", "10", "5", "1", "71", ""]);
    assert.deepEqual(table[5], ["total", "4", "1k", "40", "20", "4", "236.5", ""]);
    assert.match(run(["--since", "2999-01-01"]).stdout, /^total {2,}0 /m);
  });

  // round 1 F11: Claude Code's progress summary of a busy background agent
  // stops as an agent with no type and no transcript (seen live)
  test("a progress summary's stop is a fork row, counted apart; a failed recording an error row", () => {
    const { run, ledger } = scratch();
    const stop = { hook_event_name: "SubagentStop", session_id: "s1", agent_transcript_path: "/nowhere/agent-a9.jsonl" };
    run(["--hook"], { ...stop, agent_id: "f1", agent_type: "", last_assistant_message: "Running step 1" });
    run(["--hook"], { ...stop, agent_id: "a9", agent_type: "general-purpose" });
    const [fork, error] = ledger();
    assert.deepEqual({ ...fork, at: undefined }, { kind: "fork", at: undefined, session: "s1", agent: "f1", running: [] });
    assert.deepEqual([error.kind, error.agent, error.event, error.type], ["error", "a9", "SubagentStop", "general-purpose"]);
    assert.match(error.error, /ENOENT/);
    const report = run([]).stdout;
    assert.match(report, /^Not counted: 1 progress summary Claude Code forked from background agents, whose tokens no transcript holds\.$/m);
    assert.match(report, /^1 recording failed: the ledger's "error" rows say why\.$/m);
  });


  // a message with its cache write split between the 5-minute and 1-hour caches
  const wrote = (id, { cacheRead = 0, fiveMinute = 0, oneHour = 0 }) => ({
    type: "assistant",
    timestamp: now,
    message: {
      id,
      model: "claude-opus-5-5",
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: fiveMinute + oneHour,
        cache_creation: { ephemeral_5m_input_tokens: fiveMinute, ephemeral_1h_input_tokens: oneHour },
      },
    },
  });
  const compacted = (uuid, trigger, preTokens) => ({ type: "system", subtype: "compact_boundary", uuid, timestamp: now, compactMetadata: { trigger, preTokens } });
  const day = (days) => {
    const date = new Date();
    date.setDate(date.getDate() + days);
    return date.toLocaleDateString("sv");
  };

  test("--hook: a message's 1-hour cache write, and a row per compaction", () => {
    const { ledger, session } = scratch();
    session("s1", [wrote("m1", { fiveMinute: 3, oneHour: 7 }), compacted("c1", "auto", 268_000), ...said("m2", 5)]);
    const rows = ledger().filter((row) => row.kind !== "session");
    assert.deepEqual(
      rows.map((row) => [row.kind, row.id, row.cacheWrite, row.cacheWrite1h, row.trigger, row.preTokens]),
      [
        ["message", "m1", 10, 7, undefined, undefined],
        ["compact", "c1", undefined, undefined, "auto", 268_000],
        ["message", "m2", 10, undefined, undefined, undefined],
      ],
    );
  });

  test("cost: a row weighed by its model's API prices, in Opus 5.5 input tokens", () => {
    const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);
    const row = { input: 1000, cacheRead: 10_000, cacheWrite: 1000, cacheWrite1h: 0, output: 100 };
    // Opus 5.5: 1000 + 10,000 × 0.05 + 1000 × 1.25 + 100 × 5
    near(cost({ ...row, model: "claude-opus-5-5" }), 3250);
    near(cost({ ...row, model: "claude-sonnet-5-5" }), 1625);
    near(cost({ ...row, model: "claude-fable-5-2" }), 6000);
    near(cost({ ...row, model: "claude-fable-5-1" }), 7500);
    // Haiku's prices step up past a 100k-token prompt
    near(cost({ ...row, model: "claude-haiku-5-5" }), 93.75);
    near(cost({ ...row, cacheRead: 200_000, model: "claude-haiku-5-5" }), 2843.75);
    near(cost({ input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 100, prompt: 200_000, model: "claude-haiku-5-5" }), 62.5);
    // a 1-hour write at its own price; a model the table doesn't know weighs as Opus
    near(cost({ ...row, cacheWrite1h: 1000, model: "claude-sonnet-5-5" }), 500 + 250 + 1000 + 250);
    near(cost({ ...row, model: "claude-next-9" }), 3250);
    near(cost(row), 3250);
    // a step's tokens carry its model, and its output the prompt it answered
    const { steps: [step] } = steps.callsOf(
      [{ type: "assistant", timestamp: now, message: { id: "h1", model: "claude-haiku-5-5", content: [], usage: { input_tokens: 0, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 0, output_tokens: 100 } } }],
      cost,
    );
    near(step.reread, 2500);
    near(step.output, 62.5);
  });

  test("--week: the week's measures beside the week before's, each message weighed by its cache", () => {
    const { agent, session, windows, gh, home } = scratch();
    // main: 1M cache read and 100k 1-hour writes, 250k weighted; a1 175k with 5-minute writes; b1's row
    // has no split (recorded before it), so as an agent's its writes are 5-minute: 125k
    session("s1", [wrote("m1", { cacheRead: 1_000_000, oneHour: 100_000 }), compacted("c1", "manual", 100_000)]);
    session("s2", [compacted("c1", "manual", 100_000)]);
    agent("a1", [wrote("m2", { cacheRead: 1_000_000, fiveMinute: 100_000 }), compacted("c2", "auto", 268_000)], { description: "Round 1 review", spawnDepth: 1 }, "change-reviewer");
    agent("b1", [{ ...said("m3", 0)[0], message: { id: "m3", model: "claude-opus-5-5", usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100_000 } } }, compacted("c3", "auto", 270_000)], { description: "Fix issue 1", spawnDepth: 1 });
    windows([50, 100]);
    const week = gh(`echo '[{"repository":{"nameWithOwner":"o/a"}},{"repository":{"nameWithOwner":"o/a"}},{"repository":{"nameWithOwner":"o/b"}}]'`);
    const ran = week(["--week", "--since", day(-6)]);
    assert.equal(ran.status, 0, ran.stderr);
    const cells = Object.fromEntries(ran.stdout.split("\n").map((line) => line.trim().split(/\s{2,}/)).filter((cells) => cells.length === 3).map(([name, ...rest]) => [name, rest]));
    assert.deepEqual(cells["weighted tokens"], ["550k", "0"]);
    assert.deepEqual(cells["main sessions' share"], ["45.5%", "-"]);
    assert.deepEqual(cells["main context per turn: mean"], ["1.1M", "-"]);
    assert.deepEqual(cells["agents per active day"], ["2.0", "-"]);
    assert.deepEqual(cells["auto-compactions (in agents)"], ["2 (2)", "0 (0)"]);
    assert.deepEqual(cells["context compacted, median"], ["270k", "-"]);
    assert.deepEqual(cells["merged PRs"], ["3", "3"]);
    assert.deepEqual(cells["weighted per merged PR"], ["183k", "0"]);
    // no agent here opened a PR, so the churn rows have nothing to measure (the next test gives them some)
    // and the week before, which ended before any steps were recorded, counts none, not 0 (U10)
    assert.deepEqual(cells["workstreams that opened a PR"], ["0", "-"]);
    assert.deepEqual(cells["share of their cost after it, median"], ["-", "-"]);
    assert.deepEqual(cells["the same, at stakes (how many)"], ["- (0)", "- (0)"]);
    // the agents' steps were first recorded today, so the week before's churn starts there (U1), and a
    // week whose week before starts after it says nothing of them
    assert.match(ran.stdout, /^The churn rows count only workstreams from .*, when steps were first recorded\.$/m);
    assert.doesNotMatch(week(["--week", "--since", day(8)]).stdout, /when steps were first recorded/);
    assert.match(ran.stdout, /^Merged PRs: o\/a 2, o\/b 1$/m);
    assert.match(ran.stdout, /^ {2}main s1 repo {2,}250k {2,}45\.5%$/m);
    assert.match(ran.stdout, /^ {2}change-reviewer {2,}175k {2,}31\.8% {2,}1$/m);
    // each agent type's steps: a1's one step at 175k, no single read, one compaction, no docs read
    assert.match(ran.stdout, /^ {2}change-reviewer {2,}1 {2,}1 {2,}175k {2,}0\.0% {2,}1\.0 {2,}[\d.]+ {2,}0KB {2,}0\.0%$/m);
    assert.match(ran.stdout, /^ {2}to .*: 50% at .*; 550k weighted by then, about 11k per 1% \(began before the ledger: reads low\)$/m);
    // gh asked for the account's PRs merged in each week, to the second before it ends
    const from = new Date(`${day(-6)}T00:00`);
    const at = (date) => date.toISOString().replace(/\.\d+Z$/, "Z");
    const asked = lines(readFileSync(join(home, "bin", "gh-args"), "utf8"));
    assert.equal(asked[0], `search prs --author=@me --merged-at ${at(from)}..${at(new Date(from.getTime() + 7 * 24 * 3600 * 1000 - 1000))} --limit 1000 --json repository,number,title,closedAt`);
    // gh failing says why, and the rest still prints
    const failing = gh("echo 'not logged in' >&2; exit 1")(["--week", "--since", day(-6)]);
    assert.equal(failing.status, 0, failing.stderr);
    assert.match(failing.stdout, /^Merged PRs: gh couldn't say: not logged in$/m);
    assert.match(failing.stdout, /^weighted per merged PR {2,}- {2,}-$/m);
  });

  // D47: each process review's cost, its own agents in it, listed with no cap so one far over the others shows
  test("--week: each process review this week, with its cost, the costliest first", () => {
    const { agent, windows, gh } = scratch();
    agent("r1", [wrote("m1", { cacheRead: 100_000 })], { description: "Process review o/r#8", spawnDepth: 1 }, "process-reviewer");
    agent("r2", [wrote("m2", { cacheRead: 1_000_000 })], { description: "Process review o/r#7", spawnDepth: 1 }, "process-reviewer");
    agent("x2", [wrote("m3", { cacheRead: 500_000 })], { description: "Explore", spawnDepth: 2, parentAgentId: "r2" }, "Explore");
    agent("b1", [wrote("m4", { cacheRead: 3_000_000 })], { description: "Build", spawnDepth: 1 }, "builder");
    windows([50]);
    const week = gh(`echo '[]'`);
    const ran = week(["--week", "--since", day(-6)]);
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /^Process reviews this week .*:\n {2}Process review o\/r#7 {2,}75k {2,}32\.6%\n {2}Process review o\/r#8 {2,}5k {2,}2\.2%\n\n/m);
    assert.doesNotMatch(ran.stdout.split("Process reviews this week")[1].split("\n\n")[0], /Build|Explore/);
  });

  // round 1 F9, F13: a PR built in phases is one workstream, measured across its phases' agents
  test("--week: the churn rows, of each PR an agent opened, across the phases that made its commits", () => {
    const { gh, home } = scratch();
    // churn: o/a#7 in two phases, p1 (with its reviewer r1) then p2, which opened it; o/a#9 one agent with no review
    const t = (minute) => Date.now() - (60 - minute) * 60_000;
    const rows = [
      { kind: "agent", at: now, session: "s1", agent: "p1", parent: null, type: "builder" },
      { kind: "agent", at: now, session: "s1", agent: "r1", parent: "p1", type: "change-reviewer" },
      { kind: "agent", at: now, session: "s1", agent: "p2", parent: null, type: "builder" },
      { kind: "agent", at: now, session: "s1", agent: "q1", parent: null, type: "builder" },
      { kind: "steps", at: now, session: "s1", agent: "p1", from: t(0), to: t(30), cost: 180, happened: [
        { what: "work", at: t(0), cost: 100 },
        { what: "commit", at: t(10), sha: "aaaaaaa", answers: [], cost: 50 },
        { what: "review", at: t(20), reviewer: "change-reviewer", look: "diff", round: 1, agent: "r1", ms: 5 * 60_000 },
        { what: "review", at: t(21), reviewer: "critical-reviewer", look: "diff", round: 1 },
        { what: "commit", at: t(30), sha: "aaaaaab", answers: ["F2", "U1"], cost: 30 },
      ] },
      // r1 was resumed for a recheck at t 44, so its row runs past its round 1 call (round 1 F12)
      { kind: "steps", at: now, session: "s1", agent: "r1", from: t(20), to: t(45), cost: 40, happened: [] },
      { kind: "steps", at: now, session: "s1", agent: "p2", from: t(40), to: t(50), cost: 30, happened: [
        { what: "commit", at: t(40), sha: "bbbbbbb", answers: ["CI"], cost: 20 },
        { what: "commit", at: t(45), sha: "bbbbbbc", answers: [], ciRed: true, cost: 10 },
        { what: "pr", at: t(50), action: "create", number: 7, repo: "o/a" },
        { what: "turned down", at: t(50), about: "x" },
        // Claude Code's own refusal isn't a gate's turn-down (L232)
        { what: "turned down", at: t(50), about: "a call auto mode blocked", by: "harness" },
      ] },
      { kind: "steps", at: now, session: "s1", agent: "q1", from: t(0), to: t(5), cost: 100, happened: [{ what: "work", at: t(0), cost: 100 }, { what: "pr", at: t(5), action: "create", number: 9, repo: "o/a" }] },
    ];
    mkdirSync(join(home, ".claude/usage"), { recursive: true });
    appendFileSync(join(home, ".claude/usage/ledger.jsonl"), rows.map((row) => JSON.stringify(row) + "\n").join(""));
    const prs = `'[{"repository":{"nameWithOwner":"o/a"}},{"repository":{"nameWithOwner":"o/a"}},{"repository":{"nameWithOwner":"o/b"}}]'`;
    const week = gh(`if [ "$1" = search ]; then echo ${prs}; elif [ "$3" = 7 ]; then echo '{"commits":[{"oid":"aaaaaaa0"},{"oid":"aaaaaab0"},{"oid":"bbbbbbb0"},{"oid":"bbbbbbc0"}]}'; else echo '{"commits":[]}'; fi`);
    const ran = week(["--week", "--since", day(-6)]);
    assert.equal(ran.status, 0, ran.stderr);
    const cells = Object.fromEntries(ran.stdout.split("\n").map((line) => line.trim().split(/\s{2,}/)).filter((cells) => cells.length === 3).map(([name, ...rest]) => [name, rest]));
    // o/a#7 as one, of p1 180, r1 40 and p2 30: its first review is round 1 and the critical pass that
    // started inside it, ending at r1's call's end (t 25, `at + ms`; not its row's `to`, a recheck's), so
    // r1's 40 is spent in it, 16% of 250, and after it p1's last commit 30 and all of p2's 30, 24% (p2
    // alone would read 100%); its late catches F2, U1, the CI commit and the one after a red check; its
    // one gate turn-down, not Claude Code's own
    assert.deepEqual(cells["workstreams that opened a PR"], ["2", "-"]);
    assert.deepEqual(cells["share of their cost in the first review, median"], ["16%", "-"]);
    assert.deepEqual(cells["share of their cost after it, median"], ["24%", "-"]);
    assert.deepEqual(cells["the same, at stakes (how many)"], ["24% (1)", "- (0)"]);
    assert.deepEqual(cells["late catches each, mean"], ["2.0", "-"]);
    assert.deepEqual(cells["gate turn-downs each, mean"], ["0.5", "-"]);
    // the steps begin an hour ago, inside this week, so the week before's churn is said to start there (U1)
    assert.match(ran.stdout, new RegExp(`^The churn rows count only workstreams from ${new Date(t(0)).toLocaleString("sv").slice(0, 16)}, when steps were first recorded\\.$`, "m"));
    // the record takes the phases together, each its own tree, the churn across them
    const record = JSON.parse(week(["--record", "p1,p2"]).stdout);
    assert.deepEqual(record.churn, { cost: 250, firstLook: 0.16, after: 0.24, lateCatches: 4, turnedDown: 1, atStakes: true });
    assert.deepEqual(record.phases.map((one) => [one.agent, one.below.map((below) => below.agent)]), [["p1", ["r1"]], ["p2", []]]);
    assert.match(week(["--record", "p1,nobody"]).stdout, /^No steps recorded for agent p1 or nobody\.$/m);
  });

  // L242: a0dbad62f7edaa25e built #606 in one worktree, then planned #610
  // in another, and #606's record counted both
  test("--week and --record: a builder that went on to a second PR in another worktree counts each PR's work apart", () => {
    const { gh, home } = scratch();
    const t = (minute) => Date.now() - (60 - minute) * 60_000;
    const w1 = { checkout: "repo-one" };
    const w2 = { checkout: "repo-two" };
    const rows = [
      { kind: "agent", at: now, session: "s1", agent: "b1", parent: null, type: "builder" },
      { kind: "agent", at: now, session: "s1", agent: "r1", parent: "b1", type: "change-reviewer" },
      { kind: "agent", at: now, session: "s1", agent: "r2", parent: "b1", type: "change-reviewer" },
      { kind: "steps", at: now, session: "s1", agent: "b1", from: t(0), to: t(50), cost: 680, happened: [
        // before it named a worktree: in both
        { what: "skill", at: t(0), name: "change" },
        { what: "work", at: t(0), cost: 100, ...w1 },
        { what: "commit", at: t(5), sha: "aaaaaaa", answers: [], cost: 50, ...w1 },
        { what: "review", at: t(10), reviewer: "change-reviewer", look: "diff", round: 1, agent: "r1", ms: 5 * 60_000, ...w1 },
        { what: "commit", at: t(20), sha: "aaaaaab", answers: ["F1"], cost: 30, ...w1 },
        { what: "pr", at: t(21), action: "create", number: 7, repo: "o/a", ...w1 },
        { what: "work", at: t(30), cost: 400, ...w2 },
        { what: "review", at: t(40), reviewer: "change-reviewer", look: "diff", round: 2, agent: "r2", ms: 5 * 60_000, ...w2 },
        { what: "commit", at: t(45), sha: "ccccccc", answers: ["F3"], cost: 100, ...w2 },
        { what: "pr", at: t(50), action: "create", number: 8, repo: "o/a", ...w2 },
        { what: "turned down", at: t(50), about: "x", ...w2 },
      ] },
      { kind: "steps", at: now, session: "s1", agent: "r1", from: t(10), to: t(15), cost: 40, happened: [] },
      { kind: "steps", at: now, session: "s1", agent: "r2", from: t(40), to: t(45), cost: 60, happened: [] },
    ];
    mkdirSync(join(home, ".claude/usage"), { recursive: true });
    appendFileSync(join(home, ".claude/usage/ledger.jsonl"), rows.map((row) => JSON.stringify(row) + "\n").join(""));
    const prs = `'[{"repository":{"nameWithOwner":"o/a"}},{"repository":{"nameWithOwner":"o/a"}}]'`;
    const week = gh(`if [ "$1" = search ]; then echo ${prs}; elif [ "$3" = 7 ]; then echo '{"commits":[{"oid":"aaaaaaa0"},{"oid":"aaaaaab0"}]}'; else echo '{"commits":[{"oid":"ccccccc0"}]}'; fi`);
    // #7 of b1's repo-one items (180) and r1 (40): 30 after its review, 14%; #8 of
    // its repo-two items (500) and r2 (60): 100 after, 18%. Each one late catch,
    // and #8 the turn-down; counted whole, each PR would hold both's
    const ran = week(["--week", "--since", day(-6)]);
    assert.equal(ran.status, 0, ran.stderr);
    const cells = Object.fromEntries(ran.stdout.split("\n").map((line) => line.trim().split(/\s{2,}/)).filter((cells) => cells.length === 3).map(([name, ...rest]) => [name, rest]));
    assert.deepEqual(cells["share of their cost after it, median"], ["18%", "-"]);
    assert.deepEqual(cells["late catches each, mean"], ["1.0", "-"]);
    assert.deepEqual(cells["gate turn-downs each, mean"], ["0.5", "-"]);
    // the record of one worktree: its items, the one before any, and only the agents it started
    const record = JSON.parse(week(["--record", "b1", "--worktree", "repo-one"]).stdout);
    assert.deepEqual(record.churn, { cost: 220, firstLook: 40 / 220, after: 30 / 220, lateCatches: 1, turnedDown: 0, atStakes: false });
    assert.equal(record.cost, 180);
    assert.deepEqual(record.happened.map((item) => item.what), ["skill", "work", "commit", "review", "commit", "pr"]);
    assert.deepEqual(record.below.map((below) => below.agent), ["r1"]);
    // with none named, the whole agent, as before
    assert.equal(JSON.parse(week(["--record", "b1"]).stdout).below.length, 2);
  });

  // its CLI runs only as the main module (repeats.mjs imports it), and
  // agents run it through ~/.claude/hooks, a symlink to the hooks folder,
  // where a guard on argv[1] once ran nothing (.dotfiles#65)
  test("the CLI runs through a symlinked hooks folder, and importing it runs nothing", () => {
    const linked = join(scratchDir(), "hooks");
    symlinkSync(HOOKS, linked);
    const env = { ...process.env, HOME: scratchDir() };
    const ran = spawnSync(process.execPath, [join(linked, "usage.mjs"), "--record", "nobody"], { encoding: "utf8", env });
    assert.equal(ran.stdout, "No steps recorded for agent nobody.\n");
    const imported = spawnSync(process.execPath, ["--input-type=module", "-e", `import(${JSON.stringify(join(linked, "usage.mjs"))}).then((usage) => console.log(typeof usage.cost, typeof usage.ledger, typeof usage.short))`], { encoding: "utf8", env });
    assert.equal(imported.stdout, "function function function\n");
  });

  // usage.mjs and the modules it imports in a dotfiles-shaped tree, whose
  // docs/token-review.md is the log the hook reads
  test("--hook at SessionStart: says once a week, at a main session's startup, that the review is due", () => {
    const home = scratchDir();
    const tree = scratchDir();
    mkdirSync(join(tree, "home/.claude/hooks"), { recursive: true });
    mkdirSync(join(tree, "docs"));
    copyHooks(join(tree, "home/.claude/hooks"));
    const log = join(tree, "docs/token-review.md");
    const offered = join(home, ".claude/usage/review-offered");
    const start = (input = {}) =>
      spawnSync(process.execPath, [join(tree, "home/.claude/hooks/usage.mjs"), "--hook"], {
        input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "s", cwd: tree, source: "startup", ...input }),
        encoding: "utf8",
        env: { ...process.env, HOME: home },
      });
    const said = (ran) => (ran.stdout ? JSON.parse(ran.stdout).hookSpecificOutput.additionalContext : "");
    writeFileSync(log, `# Token review\n\n### ${day(-3)}: a week\n\n### ${day(-10)}: the week before\n`);
    assert.equal(said(start()), "");
    assert.equal(existsSync(offered), false);
    writeFileSync(log, `# Token review\n\n### ${day(-8)}: a week\n\n### ${day(-15)}: the week before\n`);
    for (const source of ["resume", "clear", "compact"]) assert.equal(said(start({ source })), "", source);
    assert.equal(said(start({ agent_id: "a1", agent_type: "general-purpose" })), "");
    assert.equal(said(start({ agent_type: "reviewer" })), "");
    assert.equal(
      said(start()),
      `The weekly token review is due: the last entry in ${log} is from ${day(-8)}. In your first reply, offer the user to run it; on their yes, start the agents that file's "Running a review" names. This is said once a week.`,
    );
    // once: not again until a week after it said so
    assert.equal(said(start()), "");
    writeFileSync(offered, new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString());
    assert.match(said(start()), /is from /);
    rmSync(offered);
    writeFileSync(log, "# Token review\n");
    assert.match(said(start()), /^The weekly token review is due: .*token-review\.md has no entry yet\./);
  });

  // the process review's due list: --due refreshes it from the ledger and
  // gh (in a dotfiles-shaped tree, whose docs/process.json turns it on),
  // and the prompt hook names each due PR once, when it joins the list
  test("--due and the prompt hook: a merged PR's workstream is named once, until its report", () => {
    const home = scratchDir();
    const tree = scratchDir();
    mkdirSync(join(tree, "home/.claude/hooks"), { recursive: true });
    mkdirSync(join(tree, "docs"));
    copyHooks(join(tree, "home/.claude/hooks"));
    const settings = (value) => writeFileSync(join(tree, "docs/process.json"), JSON.stringify(value));
    settings({ enabled: true, reviews: { since: "2026-12-01" } });
    // a checkout of o/r with a worktree whose entry holds the branch's survey
    const { repo } = scratchRepo();
    git(repo, "remote", "add", "origin", "https://github.com/o/r");
    git(repo, "worktree", "add", "-q", "-b", "b7", join(scratchDir(), "wt7"));
    mkdirSync(join(repo, ".git/worktrees/wt7/claude"));
    writeFileSync(join(repo, ".git/worktrees/wt7/claude/survey-b7.md"), "Change: x\n");
    const ledger = join(home, ".claude/usage/ledger.jsonl");
    mkdirSync(dirname(ledger), { recursive: true });
    const at = new Date().toISOString();
    writeFileSync(
      ledger,
      [
        { kind: "session", at, session: "s1", cwd: repo },
        // the change in two phases (the change skill, Phases): b0 built it, b1's agent opened the PR
        { kind: "agent", at, session: "s1", agent: "b0", parent: null, type: "builder", cwd: repo },
        { kind: "steps", at, session: "s1", agent: "b0", from: Date.now() - 60_000, cost: 1, happened: [{ what: "commit", at: Date.now() - 60_000, sha: "abc1234", answers: ["F1"], checkout: "wt7" }] },
        { kind: "agent", at, session: "s1", agent: "b1", parent: null, type: "builder", cwd: repo },
        { kind: "steps", at, session: "s1", agent: "b1", from: Date.now() - 30_000, cost: 1, happened: [] },
        { kind: "agent", at, session: "s1", agent: "b2", parent: "b1", type: "general-purpose", cwd: repo },
        { kind: "steps", at, session: "s1", agent: "b2", happened: [{ what: "pr", at: Date.now(), action: "create", number: 7, repo: "o/r" }] },
        // another agent's commit on another PR is no phase of this one
        { kind: "agent", at, session: "s1", agent: "c1", parent: null, type: "builder", cwd: repo },
        { kind: "steps", at, session: "s1", agent: "c1", from: Date.now() - 90_000, cost: 1, happened: [{ what: "commit", at: Date.now() - 90_000, sha: "fff9999", answers: [] }] },
      ]
        .map((row) => JSON.stringify(row) + "\n")
        .join(""),
    );
    const { bin, log } = fakeCommand(
      "gh",
      `if [ "$1" = search ]; then echo '[{"repository":{"nameWithOwner":"o/r"},"number":7,"title":"T","closedAt":"2026-12-02T10:00:00Z"},{"repository":{"nameWithOwner":"o/r"},"number":8,"title":"none","closedAt":"2026-12-02T11:00:00Z"}]'; else echo '{"headRefName":"b7","commits":[{"oid":"abc1234000000000000000000000000000000000"}]}'; fi`,
    );
    const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
    const usage = (args, input) =>
      spawnSync(process.execPath, [join(tree, "home/.claude/hooks/usage.mjs"), ...args], { input: input && JSON.stringify(input), encoding: "utf8", env });
    const prompt = (input = {}) => {
      const ran = usage(["--hook"], { hook_event_name: "UserPromptSubmit", session_id: "s9", prompt: "hi", ...input });
      return ran.stdout ? JSON.parse(ran.stdout).hookSpecificOutput.additionalContext : "";
    };
    const reviews = join(home, ".claude/process/reviews");
    const report = join(reviews, "o-r-7.md");
    assert.equal(prompt(), ""); // nothing refreshed yet
    const due = JSON.parse(usage(["--due"]).stdout);
    assert.deepEqual(due.due, [
      {
        repo: "o/r",
        number: 7,
        title: "T",
        closedAt: "2026-12-02T10:00:00Z",
        agents: ["b0", "b1"],
        // the worktree its commit was made in (L242), which the reviewer's --record takes
        checkouts: ["wt7"],
        branch: "b7",
        project: basename(repo),
        files: join(repo, ".git/worktrees/wt7/claude"),
        report,
        churn: { cost: 2, firstLook: null, after: null, lateCatches: 1, turnedDown: 0, atStakes: false },
      },
    ]);
    assert.match(readFileSync(log, "utf8"), /^search prs --author=@me --merged-at \S+\.\./m);
    // gh is asked about #7 alone: no agent opened #8, so no record holds its work
    assert.deepEqual(lines(readFileSync(log, "utf8")).filter((line) => line.startsWith("pr view")), ["pr view 7 -R o/r --json headRefName,commits"]);
    // fresh for 10 minutes: no second ask of gh
    const asked = readFileSync(log, "utf8");
    usage(["--due"]);
    assert.equal(readFileSync(log, "utf8"), asked);
    // round 1 F12: settings.json runs --due async, and Claude Code reads an async hook's stdout that starts
    // with "{" as its answer, so the entry drops the JSON --due prints
    const entries = JSON.parse(readFileSync(join(HOOKS, "../settings.json"), "utf8")).hooks.UserPromptSubmit.flatMap((one) => one.hooks);
    const entry = entries.find((one) => one.command.includes("usage.mjs\" --due"));
    assert.equal(entry.async, true);
    const ran = spawnSync("sh", ["-c", entry.command.replace("$HOME/.claude/hooks/usage.mjs", join(tree, "home/.claude/hooks/usage.mjs"))], { encoding: "utf8", env });
    assert.deepEqual([ran.status, ran.stdout], [0, ""], ran.stderr);
    // an agent, and a task notification, hear nothing; a main session once, when the PR joins the list
    assert.equal(prompt({ agent_id: "x" }), "");
    assert.equal(prompt({ prompt: "<task-notification><task-id>zz</task-id></task-notification>" }), "");
    const said = prompt();
    assert.match(said, /^1 merged PR due a process review .*\n- o\/r#7, "T", merged 2026-12-02: its 2 phases' agents b0,b1, built in worktree wt7, project .*, report to .*o-r-7\.md\nStart a process-reviewer agent for each, at most two at a time.* and each lead the report's Not followed lists, with the size and reason it gives there, so the user says whether one is followed\.$/);
    // the user's call of 2026-12-02: the next message, in this session or another, hears nothing new
    assert.equal(prompt(), "");
    assert.equal(prompt({ session_id: "s10" }), "");
    // a PR that joins the list later is named once, alone
    const cache = JSON.parse(readFileSync(join(reviews, "due.json"), "utf8"));
    writeFileSync(join(reviews, "due.json"), JSON.stringify({ ...cache, due: [...cache.due, { ...cache.due[0], number: 9, title: "U", report: join(reviews, "o-r-9.md") }] }));
    const added = prompt({ session_id: "s10" });
    assert.match(added, /^1 merged PR due a process review .*\n- o\/r#9, "U"/);
    assert.doesNotMatch(added, /o\/r#7/);
    assert.equal(prompt(), "");
    writeFileSync(join(reviews, "due.json"), JSON.stringify(cache));
    // off: silent
    settings({ enabled: false, reviews: { since: "2026-12-01" } });
    assert.equal(prompt({ session_id: "s11" }), "");
    // its report written, the PR is due no more
    settings({ enabled: true, reviews: { since: "2026-12-01" } });
    mkdirSync(reviews, { recursive: true });
    writeFileSync(report, "# Process review\n");
    rmSync(join(reviews, "due.json"));
    assert.deepEqual(JSON.parse(usage(["--due"]).stdout).due, []);
    assert.equal(prompt({ session_id: "s12" }), "");
  });

  // L216: a steps row an older steps.mjs read (here, before a PR's repo was
  // recorded, 0710811) hid its PR from --due; --due reads its window's rows
  // again once the reader has changed, and only once
  test("--due: a row an older reader read is read again, once, before the list is ranked", () => {
    const home = scratchDir();
    const tree = scratchDir();
    mkdirSync(join(tree, "home/.claude/hooks"), { recursive: true });
    mkdirSync(join(tree, "docs"));
    copyHooks(join(tree, "home/.claude/hooks"));
    writeFileSync(join(tree, "docs/process.json"), JSON.stringify({ enabled: true, reviews: { since: "2026-12-01" } }));
    const transcript = join(home, ".claude/projects/p/s1/subagents/agent-b1.jsonl");
    mkdirSync(dirname(transcript), { recursive: true });
    const create = stepped("m1", -10, 1_000, ["Bash", { command: "gh pr create --draft --body-file /r/.git/claude/pr-body-b7.md" }]);
    const made = { type: "user", timestamp: minutes(-10), message: { content: [{ type: "tool_result", tool_use_id: "m1-0", content: "https://github.com/o/r/pull/7" }] } };
    // a turn-down after it: the churn that makes the PR due
    const push = stepped("m2", -9, 1_000, ["Bash", { command: "git push" }]);
    const refused = { type: "user", timestamp: minutes(-9), message: { content: [{ type: "tool_result", tool_use_id: "m2-0", is_error: true, content: "PreToolUse:Bash hook error: The change review isn't ready" }] } };
    writeFileSync(transcript, [create, made, push, refused, stepped("m3", -8, 1_000)].map((entry) => JSON.stringify(entry) + "\n").join(""));
    // b2's transcript can't be read (a folder where the file was): it's passed over, not the list's end
    mkdirSync(join(home, ".claude/projects/p/s1/subagents/agent-b2.jsonl"));
    const ledger = join(home, ".claude/usage/ledger.jsonl");
    mkdirSync(dirname(ledger), { recursive: true });
    const at = new Date().toISOString();
    const rows = [
      { kind: "session", at, session: "s1", cwd: "/w/r" },
      { kind: "agent", at, session: "s1", agent: "b1", parent: null, type: "builder", cwd: "/w/r" },
      // as the reader before 0710811 wrote it: the create, without its repo
      { kind: "steps", at, session: "s1", agent: "b1", from: Date.parse(minutes(-10)), cost: 1, happened: [{ what: "pr", at: Date.parse(minutes(-10)), action: "create", number: 7 }] },
      { kind: "agent", at, session: "s1", agent: "b2", parent: null, type: "builder", cwd: "/w/r" },
      { kind: "steps", at, session: "s1", agent: "b2", from: Date.parse(minutes(-10)), cost: 1, happened: [] },
    ];
    writeFileSync(ledger, rows.map((row) => JSON.stringify(row) + "\n").join(""));
    const { bin } = fakeCommand(
      "gh",
      `if [ "$1" = search ]; then echo '[{"repository":{"nameWithOwner":"o/r"},"number":7,"title":"T","closedAt":"${at}"}]'; else echo '{"headRefName":"b7","commits":[]}'; fi`,
    );
    const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
    const due = () => {
      rmSync(join(home, ".claude/process/reviews/due.json"), { force: true });
      const ran = spawnSync(process.execPath, [join(tree, "home/.claude/hooks/usage.mjs"), "--due"], { encoding: "utf8", env });
      assert.equal(ran.status, 0, ran.stderr);
      return JSON.parse(ran.stdout).due.map((pr) => `${pr.repo}#${pr.number}`);
    };
    assert.deepEqual(due(), ["o/r#7"]);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(home, ".claude/usage/stepped.json"), "utf8"))).sort(), ["b1", "b2"]);
    const read = lines(readFileSync(ledger, "utf8")).length;
    assert.ok(read > rows.length, "the row read again is appended");
    assert.deepEqual(due(), ["o/r#7"]);
    assert.equal(lines(readFileSync(ledger, "utf8")).length, read, "read once: the next run leaves it");
  });

  // D47 (2026-12-04): every PR of the week that churned, with no budget, ranked by its churn for order
  test("--due: every churned PR of the week, the most churned first, and no clean one", () => {
    const home = scratchDir();
    const tree = scratchDir();
    mkdirSync(join(tree, "home/.claude/hooks"), { recursive: true });
    mkdirSync(join(tree, "docs"));
    copyHooks(join(tree, "home/.claude/hooks"));
    // reviews.since long past: the last 7 days bound the search
    writeFileSync(join(tree, "docs/process.json"), JSON.stringify({ enabled: true, reviews: { since: "2026-01-01" } }));
    const ledger = join(home, ".claude/usage/ledger.jsonl");
    mkdirSync(dirname(ledger), { recursive: true });
    const at = new Date().toISOString();
    const now = Date.now();
    // one PR per agent: its review, then work after it, a late catch or a turn-down
    const work = (agent, number, cost, after, happened) => [
      { kind: "agent", at, session: "s1", agent, parent: null, type: "builder" },
      {
        kind: "steps",
        at,
        session: "s1",
        agent,
        from: now - 60_000,
        cost,
        happened: [
          { what: "review", at: now - 50_000, look: "round 1", cost: 0 },
          { what: "commit", at: now - 40_000, sha: `${number}000000`, answers: [], cost: after },
          ...happened,
          { what: "pr", at: now - 30_000, action: "create", number, repo: "o/r" },
        ],
      },
    ];
    const rows = [
      ...work("a7", 7, 100, 60, [{ what: "commit", at: now - 39_000, sha: "7111111", answers: ["F1"] }]),
      ...work("a8", 8, 100, 20, [{ what: "commit", at: now - 39_000, sha: "8111111", answers: ["F2"] }]),
      ...work("a9", 9, 100, 0, [{ what: "turned down", at: now - 39_000 }]),
      // clean: nothing caught late, nothing turned down
      ...work("a10", 10, 100, 90, []),
    ];
    writeFileSync(ledger, rows.map((row) => JSON.stringify(row) + "\n").join(""));
    const pr = (number) => `{"repository":{"nameWithOwner":"o/r"},"number":${number},"title":"P${number}","closedAt":"2026-12-02T10:00:00Z"}`;
    const { bin, log } = fakeCommand(
      "gh",
      `if [ "$1" = search ]; then echo '[${[7, 8, 9, 10].map(pr).join(",")}]'; else echo '{"headRefName":"b","commits":[]}'; fi`,
    );
    const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
    const due = () => JSON.parse(spawnSync(process.execPath, [join(tree, "home/.claude/hooks/usage.mjs"), "--due"], { encoding: "utf8", env }).stdout);
    const dueFile = join(home, ".claude/process/reviews/due.json");
    // all three that churned, ranked by tokens after the first review, then catches and turn-downs; the clean one never
    const first = due();
    assert.deepEqual(first.due.map((one) => one.number), [7, 8, 9]);
    assert.deepEqual(Object.keys(first).sort(), ["at", "due", "prs"]);
    const from = readFileSync(log, "utf8").match(/--merged-at (\S+)\.\./)[1];
    assert.ok(Math.abs(Date.parse(from) - (now - 7 * 24 * 3600 * 1000)) < 60_000, from);
    // each PR's branch and commits came from gh once
    writeFileSync(dueFile, JSON.stringify({ ...first, at: new Date(0).toISOString() }));
    const asked = lines(readFileSync(log, "utf8")).filter((line) => line.startsWith("pr view")).length;
    assert.equal(asked, 4);
    const second = due();
    assert.deepEqual(second.due.map((one) => one.number), [7, 8, 9]);
    assert.equal(lines(readFileSync(log, "utf8")).filter((line) => line.startsWith("pr view")).length, 4);
    // a PR already named stays listed until its report (the prompt hook names it once), and its place doesn't hold back another
    const reviews = join(home, ".claude/process/reviews");
    writeFileSync(join(reviews, "shown"), "o/r#8\n");
    // round 3 F20: a PR outside the week leaves the cache
    writeFileSync(dueFile, JSON.stringify({ ...second, at: new Date(0).toISOString(), prs: { ...second.prs, "o/r#1": { branch: "old", shas: [] } } }));
    const third = due();
    assert.deepEqual(third.due.map((one) => one.number), [7, 8, 9]);
    assert.deepEqual(Object.keys(third.prs).sort(), ["o/r#10", "o/r#7", "o/r#8", "o/r#9"]);
    const heard = spawnSync(process.execPath, [join(tree, "home/.claude/hooks/usage.mjs"), "--hook"], {
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "hi" }),
      encoding: "utf8",
      env,
    });
    const said = JSON.parse(heard.stdout).hookSpecificOutput.additionalContext;
    assert.match(said, /^2 merged PRs due a process review .*\n- o\/r#7, .*\n- o\/r#9, /);
    assert.doesNotMatch(said, /o\/r#8/);
  });

  test("a flag it doesn't know runs nothing", () => {
    const { run } = scratch();
    const typo = run(["--sinse", "2026-11-10"]);
    assert.equal(typo.status, 1);
    assert.match(typo.stderr, /^usage: .*'--sinse'.*\nUsage: node ~\/\.claude\/hooks\/usage\.mjs \[--agent <id>\] \[--record <id>\[,<id>…\] \[--worktree <name>\[,<name>…\]\]\] \[--week\] \[--since <YYYY-MM-DD>\] \[--restep \[<id>…\]\] \[--due\]$/m);
    assert.equal(run(["--since", "11/10"]).status, 1);
    // a stray word, as a forgotten --since leaves, runs nothing either: only --restep takes ids
    const stray = run(["--week", "2026-11-10"]);
    assert.equal(stray.status, 1);
    assert.equal(stray.stdout, "");
    assert.match(stray.stderr, /^usage: only --restep takes ids, not 2026-11-10\nUsage: node ~\/\.claude\/hooks\/usage\.mjs \[--agent <id>\]/);
    assert.equal(run(["--agent", "a1", "a2"]).status, 1);
  });
});

// steps.mjs: one agent's profile from its transcript's rows, by kind of
// step and stage, which usage.mjs records at each stop
describe("steps", () => {
  // a transcript's rows, minute by minute from 10:00: each a user row, an
  // assistant message (one line per content block, the same id and usage),
  // a tool's result or a compaction
  const at = (minute) => new Date(Date.UTC(2026, 10, 25, 10, 0, minute * 60)).toISOString();
  const usage = (context, output = 0) => ({ input_tokens: 0, cache_read_input_tokens: context, cache_creation_input_tokens: 0, output_tokens: output });
  const step = (id, minute, context, calls = [], { output = 0, model = "claude-opus-5-5" } = {}) =>
    (calls.length ? calls : [null]).map((call, i) => ({
      type: "assistant",
      timestamp: at(minute),
      message: {
        id,
        model,
        usage: usage(context, output),
        content: call ? [{ type: "tool_use", id: `${id}-${i}`, name: call[0], input: call[1] }] : [{ type: "text", text: "done" }],
      },
    }));
  const result = (id, minute) => ({ type: "user", timestamp: at(minute), message: { content: [{ type: "tool_result", tool_use_id: id }] } });
  const told = (minute) => ({ type: "user", timestamp: at(minute), message: { content: "<task-notification>" } });

  test("reads: the usage audit's rule, word for word", () => {
    for (const [name, input, read] of [
      ["Read", { file_path: "/a" }, true],
      ["Glob", {}, true],
      ["Bash", { command: "rg -n foo src | head" }, true],
      ["Bash", { command: "cd /repo && git log --oneline -3" }, true],
      ["Bash", { command: "gh pr view 12" }, true],
      ["Bash", { command: "cat x; pnpm test" }, false],
      ["Bash", { command: "git status && git commit -m x" }, false],
      ["Bash", { command: "node --test" }, false],
      ["WebFetch", {}, false],
    ])
      assert.equal(steps.reads({ name, input }), read, `${name} ${JSON.stringify(input)}`);
  });

  test("kindOf: a call's kind by its tool, a Bash command's by what it mostly is", () => {
    for (const [name, input, kind] of [
      ["Read", { file_path: "/a" }, "reading"],
      ["Edit", {}, "edits"],
      ["Agent", {}, "agents"],
      ["WebSearch", {}, "web"],
      ["Monitor", {}, "waits"],
      ["LSP", {}, "other tools"],
      ["Bash", { command: "rg -n 'pnpm test' docs" }, "reading"],
      ["Bash", { command: "gh pr checks 12 --watch" }, "CI"],
      ["Bash", { command: "pnpm test:change bills" }, "tests"],
      ["Bash", { command: "until rg -q '^rc=' /tmp/x/log; do sleep 20; done" }, "tests"],
      ["Bash", { command: "until [ -f done ]; do sleep 5; done" }, "waits"],
      ["Bash", { command: "pnpm -r typecheck" }, "checks"],
      ["Bash", { command: "git commit -m x" }, "git"],
      ["Bash", { command: "node - <<'EOF'\nwriteFileSync('a', b)\nEOF" }, "edits"],
      ["Bash", { command: "date" }, "other bash"],
    ])
      assert.equal(steps.kindOf({ name, input }), kind, `${name} ${JSON.stringify(input)}`);
  });

  // plan review F2, F3: the ux-reviewer searches with Grep, and an agent's
  // own survey, reviews and scratch aren't the docs it reads
  test("docsOf: the Markdown a call that reads names, its own files left out", () => {
    for (const [name, input, docs] of [
      ["Read", { file_path: "/r/docs/ux-log.md" }, ["/r/docs/ux-log.md"]],
      ["Read", { file_path: "/r/src/a.ts" }, []],
      // a skill's step file is the skill's text, not a doc (plan review F8)
      ["Read", { file_path: "/home/u/.claude/skills/change/review.md" }, []],
      ["Grep", { pattern: "Home", path: "docs/ux-log.md" }, ["/r/docs/ux-log.md"]],
      ["Grep", { pattern: "Home", path: "docs", glob: "*.md" }, []],
      ["Grep", { pattern: "Home", path: "docs/ux-log.md", glob: "*.md" }, ["/r/docs/ux-log.md"]],
      ["Grep", { pattern: "Home" }, []],
      ["Bash", { command: "rg -n 'Home|failed' docs/ux-log.md docs/testing-log.md" }, ["/r/docs/ux-log.md", "/r/docs/testing-log.md"]],
      ["Bash", { command: "cd /s && sed -n '1,40p' README.md" }, ["/s/README.md"]],
      ["Bash", { command: "git show origin/main:docs/ux.md | head" }, ["/r/docs/ux.md"]],
      ["Bash", { command: "rg -n x --glob '*.md' docs" }, []],
      // review F14: a path a variable or a substitution builds names nothing; a
      // search's pattern is no path; the program of an interpreter a reader
      // pipes into is read (a call led by one: steps' reads)
      ["Bash", { command: "cat $D/survey-x.md ${D}/b.md" }, []],
      ["Bash", { command: 'cat "$(git rev-parse --git-dir)/docs/ux.md" `pwd`/a.md' }, []],
      ["Bash", { command: "rg 'see docs/ux.md' docs/testing.md" }, ["/r/docs/testing.md"]],
      ["Bash", { command: "rg -e 'x' docs/ux.md" }, ["/r/docs/ux.md"]],
      ["Bash", { command: "git log -1 --format=%s | node --permission - <<'EOF'\nrequire('fs').readFileSync('docs/ux.md')\nEOF" }, ["/r/docs/ux.md"]],
      ["Bash", { command: `head -1 docs/ux.md | node --permission -e "require('fs').readFileSync('docs/testing.md')"` }, ["/r/docs/ux.md", "/r/docs/testing.md"]],
      ["Read", { file_path: "/r/.git/worktrees/w/claude/survey-x.md" }, []],
      ["Read", { file_path: "/tmp/claude-1000/x/notes.md" }, []],
      ["Edit", { file_path: "/r/docs/ux.md" }, []],
    ])
      assert.deepEqual(steps.docsOf({ name, input }, "/r"), docs, `${name} ${JSON.stringify(input)}`);
  });

  // round 1 F6: a search of a folder names no file, but brings in the rows it matches;
  // round 3 F8: a line with no path is the named files', one with another path no doc's
  test("docsFound: the Markdown a search brought in, by each line of its result", () => {
    const row = "/r/docs/ux-log.md:39:| Client portal > Payment Method | Where does a Client retry a failed charge? |";
    for (const [name, input, text, found] of [
      ["Grep", { pattern: "failed", path: "/r/docs", output_mode: "content" }, `${row}\n${row}\n/r/src/a.ts:3:failed`, { "/r/docs/ux-log.md": 2 * (row.length + 1) }],
      ["Grep", { pattern: "failed", path: "docs", output_mode: "files_with_matches" }, "Found 1 file\n/r/docs/ux-log.md", { "/r/docs/ux-log.md": 17 }],
      ["Bash", { command: "cd /s && rg -n failed docs" }, "docs/ux.md:3:failed", { "/s/docs/ux.md": 19 }],
      // a named file's sed beside a folder search: its lines and its rows the search found
      ["Bash", { command: "sed -n 1,2p docs/ux-log.md; rg -n failed docs" }, "# Log\n| a |\ndocs/ux-log.md:39:failed\ndocs/ux.md:3:failed", { "/r/docs/ux-log.md": 37, "/r/docs/ux.md": 19 }],
      // a named file the search didn't match, beside code it did: no doc's
      ["Bash", { command: "rg -n failed src docs/ux-log.md" }, "src/a.ts:3:failed\nsrc/b.ts:9:failed", {}],
      // a context line (`-C`) is its file's
      ["Grep", { pattern: "failed", path: "docs", "-C": 1 }, "docs/ux-log.md-38-| x |\ndocs/ux-log.md:39:failed\n--\n2026-11-25 x", { "/r/docs/ux-log.md": 49 }],
      ["Grep", { pattern: "x", path: "/r/.git" }, "/r/.git/worktrees/w/claude/survey-x.md:1:x", {}],
      ["Bash", { command: "pnpm test:change" }, "docs/ux.md:3:failed", {}],
    ])
      assert.deepEqual(steps.docsFound({ name, input }, text, "/r"), found, `${name} ${JSON.stringify(input)}`);
  });

  test("profileOf: a step per message id, its time, its kind, and the waits and compactions between", () => {
    const rows = [
      { type: "user", timestamp: at(0), message: { content: "the brief" } },
      // two lines of one message, two calls side by side: its tool time is the longer
      ...step("m1", 1, 1000, [["Read", { file_path: "/a" }], ["Grep", { pattern: "x" }]]),
      result("m1-0", 2),
      result("m1-1", 3),
      ...step("m2", 4, 1200, [["Bash", { command: "pnpm test:change" }]], { output: 10 }),
      result("m2-0", 9),
      // a 20-minute wait on an agent, then Claude Code's own reply, counted nowhere
      told(29),
      ...step("s1", 29, 0, [], { model: "<synthetic>" }),
      { type: "system", subtype: "compact_boundary", timestamp: at(30), compactMetadata: { durationMs: 60_000 } },
      ...step("m3", 31, 800),
    ];
    const profile = steps.profileOf(rows, cost);
    assert.equal(profile.steps, 3);
    assert.equal(profile.to - profile.from, 31 * 60_000);
    assert.equal(profile.waitMs, 20 * 60_000);
    assert.deepEqual([profile.compactions, profile.compactMs], [1, 60_000]);
    // tools: m1's longest call 2 min, m2's 5 min
    assert.equal(profile.toolMs, 7 * 60_000);
    assert.deepEqual(
      Object.fromEntries(Object.entries(profile.kinds).filter(([, group]) => group.steps).map(([kind, group]) => [kind, [group.steps, group.calls, group.toolMs]])),
      { reading: [1, 2, 3 * 60_000], tests: [1, 1, 5 * 60_000], replies: [1, 0, 0] },
    );
    // cost: 1000 × 0.05, 1200 × 0.05 + 10 × 5, 800 × 0.05
    assert.equal(profile.cost, 50 + 110 + 40);
  });

  test("profileOf: rereading the context is put down to the steps that brought it in, its start and a compaction's summary", () => {
    const rows = [
      ...step("m1", 1, 1000, [["Read", { file_path: "/a" }]]),
      ...step("m2", 2, 3000, [["Bash", { command: "pnpm test:change" }]]),
      ...step("m3", 3, 4000),
      { type: "system", subtype: "compact_boundary", timestamp: at(4) },
      ...step("m4", 5, 1500),
    ];
    const { kinds } = steps.profileOf(rows, cost);
    const held = Object.fromEntries(Object.entries(kinds).map(([kind, group]) => [kind, group.held]));
    // m1 50 its start; m2 150: 50 start, 100 the read's; m3 200: 50, 100, and 50 the test's;
    // m4 75: its start 1000 of 1500, the summary the rest
    assert.deepEqual(held, { start: 50 + 50 + 50 + 50, reading: 100 + 100, tests: 50, replies: 0, "compaction summaries": 25 });
  });

  test("profileOf: the docs it read, in and reread up to a compaction, at most what the context grew by", () => {
    const text = (id, minute, chars) => ({ type: "user", timestamp: at(minute), message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "x".repeat(chars) }] }] } });
    const rows = [
      // one command, two files: its 540 characters (200 tokens) split between them
      ...step("m1", 1, 1000, [["Bash", { command: "cd /repo && git show origin/main:docs/a.md docs/b.md | head" }]]).map((row) => ({ ...row, cwd: "/w" })),
      text("m1-0", 2, 540),
      ...step("m2", 3, 1200, [["Read", { file_path: "/repo/docs/big.md" }]]),
      // 2,700 characters, but the context grew 500 tokens: 1,350 counted
      text("m2-0", 4, 2700),
      ...step("m3", 5, 1700),
      { type: "system", subtype: "compact_boundary", timestamp: at(6) },
      ...step("m4", 7, 1000),
    ];
    const { docs } = steps.profileOf(rows, cost);
    // held: m2 rereads 1,200 for 60, each 100 of its tokens 5; m3 1,700 for
    // 85, each 100 tokens 5 and big.md's 500 25; m4 holds none after the compaction
    assert.deepEqual(docs, {
      "/repo/docs/a.md": { reads: 1, chars: 270, reread: 540, held: 10 },
      "/repo/docs/b.md": { reads: 1, chars: 270, reread: 540, held: 10 },
      "/repo/docs/big.md": { reads: 1, chars: 1350, reread: 1350, held: 25 },
    });
  });

  test("profileOf: a search of a folder counts the Markdown lines it brought in, named from the agent's folder", () => {
    const line = `/w/docs/ux-log.md:39:${"a".repeat(78)}`;
    const rows = [
      ...step("m1", 1, 1000, [["Grep", { pattern: "failed", path: "/w/docs", output_mode: "content" }]]).map((row) => ({ ...row, cwd: "/w" })),
      { type: "user", timestamp: at(2), message: { content: [{ type: "tool_result", tool_use_id: "m1-0", content: `${line}\n${line}\n/w/src/a.ts:1:failed` }] } },
      ...step("m2", 3, 2000),
    ];
    const { docs } = steps.profileOf(rows, cost);
    assert.deepEqual(Object.keys(docs), ["docs/ux-log.md"]);
    assert.deepEqual([docs["docs/ux-log.md"].reads, docs["docs/ux-log.md"].chars, docs["docs/ux-log.md"].reread], [1, 200, 200]);
  });

  // round 2 F7: a search that names Markdown (a glob, or a file beside a
  // folder) is counted by the paths its result shows, not by what it names
  test("profileOf: a search that names Markdown is counted by the files its result shows", () => {
    const ux = `docs/ux-log.md:39:${"a".repeat(81)}`;
    const readme = `README.md:2:${"b".repeat(41)}`;
    const searched = (input, content) => [
      ...step("m1", 1, 1000, [[input.command ? "Bash" : "Grep", input]]).map((row) => ({ ...row, cwd: "/w" })),
      { type: "user", timestamp: at(2), message: { content: [{ type: "tool_result", tool_use_id: "m1-0", content }] } },
      ...step("m2", 3, 2000),
    ];
    const chars = (input, content) => Object.fromEntries(Object.entries(steps.profileOf(searched(input, content), cost).docs).map(([name, doc]) => [name, doc.chars]));
    // a folder with a glob: the log's rows, not `docs/ux*.md`
    assert.deepEqual(chars({ pattern: "failed", path: "docs", glob: "ux*.md", output_mode: "content" }, `${ux}\n${ux}`), { "docs/ux-log.md": 199 });
    // a folder and a file: each file its own lines
    assert.deepEqual(chars({ command: "rg -n failed docs README.md" }, `${ux}\n${readme}`), { "docs/ux-log.md": 100, "README.md": 53 });
    // two files, one matched: the other brought none
    assert.deepEqual(chars({ command: "rg -n failed docs/ux-log.md docs/testing-log.md" }, ux), { "docs/ux-log.md": 99 });
    // one file: no path in its lines, so the file it names
    assert.deepEqual(chars({ pattern: "failed", path: "docs/ux-log.md", output_mode: "content" }, "39:failed"), { "docs/ux-log.md": 9 });
  });

  // plan review F4: a builder's plan review was told apart by the word
  // "plan" in its brief; the order of its calls decides it, whatever a brief says
  test("profileOf: stages by the order of the change skill's steps, and single reads", () => {
    const rows = [
      ...step("m1", 1, 100, [["Read", { file_path: "/a" }]]),
      ...step("m2", 2, 100, [["Bash", { command: "rg -n x src" }]]),
      // an edit before the plan review: still the survey
      ...step("m3", 3, 100, [["Edit", { file_path: "/repo/x.ts" }]]),
      ...step("m4", 4, 100, [["Agent", { subagent_type: "change-reviewer", description: "Round 1 on the survey" }]]),
      // the survey's fix in the git dir, and a scratch file: still the plan review
      ...step("m5", 5, 100, [["Write", { file_path: "/repo/.git/worktrees/w/claude/survey-x.md" }]]),
      ...step("m6", 6, 100, [["Write", { file_path: "/tmp/claude-1000/x/scratch.mjs" }]]),
      ...step("m7", 7, 100, [["Edit", { file_path: "/repo/x.ts" }]]),
      ...step("m8", 8, 100, [["Agent", { subagent_type: "critical-reviewer", description: "Plan pass" }]]),
      ...step("m9", 9, 100, [["Bash", { command: "gh pr create --draft --body-file b" }]]),
      ...step("m10", 10, 100, [["Read", { file_path: "/c" }], ["Read", { file_path: "/d" }]]),
    ];
    const profile = steps.profileOf(rows, cost);
    assert.deepEqual(profile.starts, { "plan review": Date.parse(at(4)), build: Date.parse(at(7)), review: Date.parse(at(8)), PR: Date.parse(at(9)) });
    assert.deepEqual(
      Object.fromEntries(Object.entries(Object.groupBy(profile.happened, (item) => item.stage)).map(([stage, items]) => [stage, items.reduce((sum, item) => sum + (item.steps ?? 0), 0)])),
      { survey: 3, "plan review": 3, build: 1, review: 1, PR: 2 },
    );
    // m1 and m2 each read one thing; m10 reads two in one step
    assert.equal(profile.singleReads, 2);
  });

  test("profileOf: a phase's fresh agent stages from the plan review it reads and the review it runs", () => {
    const build = steps.profileOf(
      [
        ...step("m1", 1, 100, [["Read", { file_path: "/repo/.git/claude/plan-review-x.md" }]]),
        ...step("m2", 2, 100, [["Edit", { file_path: "/repo/x.ts" }]]),
      ],
      cost,
    );
    assert.deepEqual(Object.keys(build.starts), ["plan review", "build"]);
    const review = steps.profileOf(
      [...step("m1", 1, 100, [["Agent", { subagent_type: "change-reviewer", prompt: "round 1, output /repo/.git/claude/review-x.md" }]])],
      cost,
    );
    assert.deepEqual(Object.keys(review.starts), ["review"]);
    // the review phase's own fixes and its critical diff pass stay review,
    // though it read the plan review first (round-1 review F1)
    const fixes = steps.profileOf(
      [
        ...step("m1", 1, 100, [["Read", { file_path: "/repo/.git/claude/plan-review-x.md" }]]),
        ...step("m2", 2, 100, [["Agent", { subagent_type: "change-reviewer", prompt: "round 1, output /repo/.git/claude/review-x.md" }]]),
        ...step("m3", 3, 100, [["Edit", { file_path: "/repo/x.ts" }]]),
        ...step("m4", 4, 100, [["Agent", { subagent_type: "critical-reviewer", prompt: "mode: diff, output /repo/.git/claude/critical-review-x.md" }]]),
      ],
      cost,
    );
    assert.deepEqual(Object.keys(fixes.starts), ["plan review", "review"]);
    assert.equal(fixes.happened.filter((item) => item.stage === "review").reduce((sum, item) => sum + (item.steps ?? 0), 0), 3);
  });

  // a043b1935273a4453 (2026-12-01): its first `gh pr create` was refused by
  // the review gate, and every recheck and fix after it read as PR; a scan
  // of every agent's transcript found each boundary below starting the same way
  test("profileOf: a stage starts only on a call that ran and means it", () => {
    const refused = (id, minute) => ({
      type: "user",
      timestamp: at(minute),
      message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "PreToolUse:Bash hook error: not ready" }] },
    });
    const home = homedir();
    const plan = "/r/.git/claude/plan-review-x.md";
    const starts = (rows) => Object.fromEntries(Object.entries(steps.profileOf(rows, cost).starts).map(([stage, from]) => [stage, new Date(from).getUTCMinutes()]));
    assert.deepEqual(
      starts([
        // a reviewer agent-gate refused, then the one that ran
        ...step("m1", 1, 100, [["Agent", { subagent_type: "change-reviewer", prompt: "plan" }]]),
        refused("m1-0", 1),
        ...step("m2", 2, 100, [["Agent", { subagent_type: "change-reviewer", prompt: `plan, output ${plan}` }]]),
        result("m2-0", 2),
        // a design pass before the build, and the path map's
        ...step("m3", 3, 100, [["Agent", { subagent_type: "ux-reviewer", prompt: "paths, output /r/.git/claude/ux-review-paths-x.md" }]]),
        // notes outside the git dir, and an edit Claude Code refused: no build
        ...step("m4", 4, 100, [["Write", { file_path: `${home}/.claude/process/doc-inbox/r.md` }]]),
        ...step("m5", 5, 100, [["Edit", { file_path: `${home}/.claude/projects/-r/memory/MEMORY.md` }]]),
        ...step("m6", 6, 100, [["Edit", { file_path: "/r/x.ts" }]]),
        refused("m6-0", 6),
        ...step("m7", 7, 100, [["Edit", { file_path: "/r/x.ts" }]]),
        // a redone survey's plan pass, and a design pass once building: still build
        ...step("m8", 8, 100, [["Agent", { subagent_type: "change-reviewer", prompt: `plan again, output ${plan}` }]]),
        ...step("m9", 9, 100, [["Agent", { subagent_type: "ux-reviewer", prompt: "design, output /r/.git/claude/ux-review-design-x.md" }]]),
        // the per-PR doc-curator opens the first look
        ...step("m10", 10, 100, [["Agent", { subagent_type: "doc-curator", prompt: "Mode: per-PR" }]]),
        // round 1 names the plan review too
        ...step("m11", 11, 100, [["Agent", { subagent_type: "change-reviewer", prompt: `round 1, plan review ${plan}, output /r/.git/claude/review-x.md` }]]),
        // a command that only mentions gh pr create, one the gate refused, and the one that ran
        ...step("m12", 12, 100, [["Bash", { command: "node - <<'EOF'\nconst s = 'gh pr create --draft';\nEOF" }]]),
        ...step("m13", 13, 100, [["Bash", { command: 'git commit -m "the gate takes gh pr create"' }]]),
        ...step("m14", 14, 100, [["Bash", { command: "cd /r && gh pr create --draft --body-file b" }]]),
        refused("m14-0", 14),
        ...step("m15", 15, 100, [["Bash", { command: "cd /r && gh pr create --draft --body-file b" }]]),
        result("m15-0", 15),
      ]),
      { "plan review": 2, "design review": 3, build: 7, review: 10, PR: 15 },
    );
    // a docs-only change: notes in the git dir, no build, and its curator starts review
    assert.deepEqual(
      starts([
        ...step("m1", 1, 100, [["Agent", { subagent_type: "change-reviewer", prompt: `plan, output ${plan}` }]]),
        ...step("m2", 2, 100, [["Write", { file_path: "/r/.git/claude/doc-notes-x.md" }]]),
        ...step("m3", 3, 100, [["Agent", { subagent_type: "doc-curator", prompt: "Mode: per-PR" }]]),
        ...step("m4", 4, 100, [["Edit", { file_path: "/r/docs/x.md" }]]),
      ]),
      { "plan review": 1, review: 3 },
    );
  });

  // Claude Code's own refusals, as its results word them (2026-11 transcripts)
  const HARNESS = [
    "Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Destructive or Unwanted Action]",
    "Permission for this command was denied by a built-in Claude Code safety check, not by the user.",
    "The user doesn't want to proceed with this tool use. The tool use was rejected",
    "<tool_use_error>This agent is isolated in the worktree /w/.claude/worktrees/agent-x</tool_use_error>",
    "<tool_use_error>Blocked: sleep 60 followed by: tail -5 /tmp/x</tool_use_error>",
    "<tool_use_error>Subagents should return findings as text, not write report files.</tool_use_error>",
  ];

  // the user, 2026-12-02: "whats also very important to keep track of is the
  // summary you gave 'what actually happened'"; a043b1935273a4453's 8
  // critical reviews, counted by hand, held 2 that agent-gate refused. Then:
  // "the later review passes, ci fixes, and lessons are all 'what happened'
  // datapoints, so they should be explicitly called out": a list of
  // activities, the stage each fell in a field of its own
  test("profileOf: what happened, each activity an item in time order with the stage it fell in", () => {
    const failed = (id, minute, content) => ({ type: "user", timestamp: at(minute), message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content }] } });
    const said = (id, minute, content, toolUseResult) => ({ type: "user", timestamp: at(minute), ...(toolUseResult && { toolUseResult }), message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
    const queued = (minute, prompt) => ({ type: "attachment", timestamp: at(minute), attachment: { type: "queued_command", prompt } });
    const hook = (text) => `PreToolUse:Bash hook error: ${text}`;
    const layout = hook("The PR body (/r/.git/claude/pr-body-x.md) isn't in the shape the \`change\` skill's PR body step gives: no Change.");
    const agent = (type, prompt) => ["Agent", { subagent_type: type, prompt }];
    const bash = (command) => ["Bash", { command }];
    const { happened, cost: spent } = steps.profileOf(
      [
        ...step("m1", 1, 100, [agent("Explore", "find x")]),
        said("m1-0", 1, "found", { agentId: "e1" }),
        ...step("m1b", 1, 100, [["Skill", { skill: "change" }]]),
        ...step("m2", 2, 100, [["Write", { file_path: "/tmp/claude-1000/x/agents/b/n.md" }]]),
        failed("m2-0", 2, "PreToolUse:Write hook error: /tmp/claude-1000/x/agents/b/n.md is in the scratchpad, outside this agent's own scratch folder, /tmp/claude-1000/x/agents/a."),
        // a reviewer agent-gate refused (bare), then the one that ran: one each, the first retried
        ...step("m3", 3, 100, [agent("critical-reviewer", "plan")]),
        failed("m3-0", 3, "The critical-reviewer's prompt names no output path."),
        ...step("m4", 4, 100, [agent("change-reviewer", "output /r/.git/claude/plan-review-x.md"), agent("critical-reviewer", "output /r/.git/claude/critical-review-x.md")]),
        ...step("m5", 5, 100, [agent("ux-reviewer", "output /r/.git/claude/ux-review-paths-x.md")]),
        ...step("m6", 6, 100, [agent("ux-reviewer", "output /r/.git/claude/ux-review-design-x.md")]),
        ...step("m7", 7, 100, [["Edit", { file_path: "/r/x.ts" }]]),
        // a commit git names, a message that mentions one, a slip and auto mode's no
        ...step("m8", 8, 100, [bash('cd /r && git add -A && git commit -m "Change: x"')]),
        said("m8-0", 8, "[x 1111111] Change: x\n 1 file changed"),
        ...step("m9", 9, 100, [bash("echo 'then git commit'")]),
        ...step("m10", 10, 100, [["Edit", { file_path: "/r/y.ts" }]]),
        failed("m10-0", 10, "<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>"),
        ...step("m11", 11, 100, [bash("git push --force")]),
        failed("m11-0", 11, HARNESS[0]),
        // the quick tests, one run failing
        ...step("m11b", 11, 100, [bash("cd /r && pnpm test:change x.spec.ts")]),
        failed("m11b-0", 11, "Exit code 1\n1 failed"),
        // a run piped to tail exits 0 whatever it found: vitest's count says (a043, 2026-12-01T21:03:25Z)
        ...step("m11c", 11, 100, [bash("cd /r && pnpm test:change 2>&1 | tail -5")]),
        said("m11c-0", 11, " Tests  2 failed | 5 passed (7)"),
        // round 1, two fixes in one call (-q: the log names the last), round 2
        ...step("m12", 12, 100, [agent("doc-curator", "Mode: per-PR")]),
        ...step("m13", 13, 100, [agent("change-reviewer", "output /r/.git/claude/review-x.md"), agent("ux-reviewer", "output /r/.git/claude/ux-review-x.md")]),
        ...step("m14", 14, 100, [bash("git -C /r commit -q -m 'Fix: x (F1)' && git -C /r commit -q -F - <<'EOF'\nFix: y (F2 U1)\n\nbody\nEOF\ngit -C /r log --oneline -2")]),
        said("m14-0", 14, "2222222 Fix: y (F2 U1)\n1111110 Fix: x (F1)"),
        // one a hook stopped, whose rev-parse prints a commit another agent
        // made, and one whose log prints this one's last (a pipe hid the
        // hook's words): no commit either
        ...step("m14b", 14, 100, [bash("git -C /r commit -q -m 'Fix: z'; git -C /r rev-parse HEAD")]),
        said("m14b-0", 14, "[warn] Code style issues found in the above file.\n4444444abcdef"),
        ...step("m14c", 14, 100, [bash("git -C /r commit -q -m 'Fix: z' 2>&1 | tail -1; git -C /r log --oneline -1")]),
        said("m14c-0", 14, "2222222abcdef Fix: y (F2 U1)"),
        ...step("m15", 15, 100, [agent("change-reviewer", "output /r/.git/claude/review-x.md")]),
        ...step("m16", 16, 100, [agent("critical-reviewer", "output /r/.git/claude/critical-review-x.md")]),
        // the body's layout twice, and a gate's words no phrase knows: its first sentence, paths cut
        ...step("m17", 17, 100, [bash("gh pr create --draft --body-file b")]),
        failed("m17-0", 17, layout),
        ...step("m18", 20, 100, [bash("gh pr create --draft --body-file b")]),
        failed("m18-0", 20, layout),
        ...step("m19", 21, 100, [bash("rm /r/x")]),
        failed("m19-0", 21, hook("A new gate keeps /r/x.md. Ask first.")),
        // and a long first sentence cut at a word, never inside one
        ...step("m19b", 21, 100, [bash("rm /r/y")]),
        failed("m19b-0", 21, hook("Another gate holds this one back while its review (it read 6701f421, no commit on the branch since) waits. Ask.")),
        // or, with no word to cut at, at 80 characters (round 1 F18)
        ...step("m19c", 21, 100, [bash("rm /r/z")]),
        failed("m19c-0", 21, hook(`Held:${"0123456789".repeat(10)}. Ask.`)),
        ...step("m20", 22, 100, [bash("gh pr create --draft --body-file b")]),
        said("m20-0", 22, "https://github.com/o/r/pull/7"),
        // a poll for a run, then the checks through cut, in an outage (a043, 2026-12-02T17:53:51Z)
        ...step("m20b", 22, 100, [bash("timeout 230 bash -c 'until [ -n \"$(gh run list --limit 1 --json status -q \".[].status\")\" ]; do sleep 20; done'; gh pr checks 7 | cut -f1,2")]),
        said("m20b-0", 22, "no checks reported on the 'x' branch"),
        // a poll for a run alone, GitHub's status after it (2026-12-02T18:05:47Z)
        ...step("m20c", 22, 100, [bash("timeout 230 bash -c 'until [ -n \"$(gh run list --limit 1 --json status -q \".[].status\")\" ]; do sleep 20; done'; curl -s https://www.githubstatus.com/api/v2/components.json | node status.mjs")]),
        said("m20c-0", 22, "Actions major_outage"),
        // or an incident it's working on (a043, 2026-12-02T18:13:36Z)
        ...step("m20d", 22, 100, [bash("timeout 230 bash -c 'until [ -n \"$(gh run list --limit 1 --json status -q \".[].status\")\" ]; do sleep 20; done'; curl -s https://www.githubstatus.com/api/v2/incidents/unresolved.json | node status.mjs")]),
        said("m20d-0", 22, "Incident with Webhooks and Actions investigating We are adding capacity"),
        // CI fails, a commit while it's red, then a background watch passes 6 minutes on
        ...step("m21", 23, 100, [bash("gh pr checks 7 --watch")]),
        failed("m21-0", 23, "Exit code 1\nchecks\tfail\t2m\thttps://x"),
        ...step("m22", 24, 100, [bash("git commit --amend -m 'Fix: the docs check (CI)'")]),
        said("m22-0", 24, "[x 3333333] Fix: the docs check (CI)"),
        ...step("m23", 25, 100, [bash("timeout 230 gh pr checks 7 --watch")]),
        said("m23-0", 25, "Command running in background with ID: b1.", { backgroundTaskId: "b1" }),
        queued(31, "<task-notification>\n<tool-use-id>m23-0</tool-use-id>\n<status>completed</status>\n<summary>watch (exit code 0)</summary>\n</task-notification>"),
        // a message from its caller, twice (queued, then put in): one
        queued(32, "The coordinator sent a message while you were working:\nopen it as ready"),
        { type: "user", timestamp: at(32), message: { content: "The coordinator sent a message while you were working:\nopen it as ready" } },
        // the user's own, in the harness's words
        { type: "user", timestamp: at(32.5), message: { content: "The user sent a new message while you were working:\nstop" } },
        // a skill's text is no message
        { type: "user", timestamp: at(32), message: { content: [{ type: "text", text: "Base directory for this skill: /x" }] } },
        ...step("m24", 33, 100, [bash("node ~/.claude/hooks/capture.mjs --kind cost <<'EOF'\nx\nEOF")]),
        said("m24-0", 33, "captured cost signal abc123"),
        ...step("m25", 34, 100, [bash("gh pr ready 7")]),
      ],
      cost,
    );
    const minute = (ms) => (ms - Date.parse(at(0))) / 60000;
    const fields = ({ what, at: when, stage, from, to, cost: _, ms: __, steps: ___, kinds, ...rest }) => [minute(when), what, stage, rest];
    assert.deepEqual(happened.map(fields), [
      [1, "agent", "survey", { type: "Explore", agent: "e1" }],
      [1, "skill", "survey", { name: "change" }],
      [1, "work", "survey", {}],
      [2, "turned down", "survey", { about: "a write outside its scratch folder", tool: "Write" }],
      [3, "turned down", "survey", { about: "a review briefed with no output path", tool: "Agent", retried: Date.parse(at(4)) }],
      [4, "review", "plan review", { reviewer: "change-reviewer", look: "plan" }],
      [4, "review", "plan review", { reviewer: "critical-reviewer", look: "plan" }],
      [4, "work", "plan review", {}],
      [5, "review", "design review", { reviewer: "ux-reviewer", look: "paths" }],
      [5, "work", "design review", {}],
      [6, "review", "design review", { reviewer: "ux-reviewer", look: "design" }],
      [8, "commit", "build", { sha: "1111111", subject: "Change: x", answers: [] }],
      [9, "work", "build", {}],
      [10, "slip", "build", { tool: "Edit", about: "File has not been read yet." }],
      [11, "turned down", "build", { about: "a call auto mode blocked", tool: "Bash", by: "harness" }],
      [11, "tests", "build", { passed: false }],
      [11, "tests", "build", { passed: false }],
      [12, "review", "review", { reviewer: "doc-curator", look: "docs", round: 1 }],
      [13, "review", "review", { reviewer: "change-reviewer", look: "diff", round: 1 }],
      [13, "review", "review", { reviewer: "ux-reviewer", look: "shots", round: 1 }],
      [14, "commit", "review", { sha: "1111110", subject: "Fix: x (F1)", answers: ["F1"] }],
      [14, "commit", "review", { sha: "2222222", subject: "Fix: y (F2 U1)", answers: ["F2", "U1"] }],
      [14, "work", "review", {}],
      [15, "review", "review", { reviewer: "change-reviewer", look: "diff", round: 2 }],
      [16, "review", "review", { reviewer: "critical-reviewer", look: "diff", round: 2 }],
      [17, "turned down", "review", { about: "the PR body's layout", tool: "Bash", retried: Date.parse(at(22)) }],
      [20, "turned down", "review", { about: "the PR body's layout", tool: "Bash", retried: Date.parse(at(22)) }],
      [21, "turned down", "review", { about: "A new gate keeps ….", tool: "Bash" }],
      [21, "turned down", "review", { about: "Another gate holds this one back while its review (it read 6701f421, no commit …", tool: "Bash" }],
      [21, "turned down", "review", { about: `Held:${"0123456789".repeat(8).slice(0, 75)} …`, tool: "Bash" }],
      [22, "pr", "PR", { action: "create", number: 7, repo: "o/r" }],
      [22, "ci", "PR", { result: "unavailable" }],
      [22, "ci", "PR", { result: "unavailable" }],
      [22, "ci", "PR", { result: "unavailable" }],
      [23, "ci", "PR", { result: "failed" }],
      [24, "commit", "PR", { sha: "3333333", subject: "Fix: the docs check (CI)", amend: true, answers: ["CI"], ciRed: true }],
      [25, "ci", "PR", { result: "passed" }],
      [25, "work", "PR", {}],
      [25, "wait", "PR", { on: "CI" }],
      [32, "message", "PR", { sender: "coordinator" }],
      [32.5, "message", "PR", { sender: "user" }],
      [33, "signal", "PR", { kind: "cost", id: "abc123" }],
      [34, "pr", "PR", { action: "ready", number: 7 }],
    ]);
    // each step's cost sits in exactly one commit or work item
    const held = happened.filter((item) => item.cost !== undefined);
    assert.deepEqual([...new Set(held.map((item) => item.what))].sort(), ["commit", "work"]);
    assert.equal(held.reduce((sum, item) => sum + item.cost, 0), spent);
    // the background watch's time runs to its notification, the wait's from its call
    const watch = happened.find((item) => item.what === "ci" && item.result === "passed");
    assert.equal(watch.ms, 6 * 60000);
    assert.equal(happened.find((item) => item.what === "wait").ms, 6 * 60000);
  });

  // L242: one builder, two PRs, each in a worktree of its own (a0dbad62f7edaa25e: #606, then #610)
  test("profileOf: each item in the worktree its call ran in, a call naming none leaving it where it was", () => {
    const bash = (command) => ["Bash", { command }];
    const said = (id, minute, content) => ({ type: "user", timestamp: at(minute), message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
    const { happened } = steps.profileOf(
      [
        ...step("m1", 1, 100, [["Skill", { skill: "change" }]]),
        ...step("m2", 2, 100, [bash("cd /r && git worktree add ../r-one -b one origin/main")]),
        ...step("m3", 3, 100, [bash('cd /h/r-one && git commit -q -m "Change: x"')]),
        said("m3-0", 3, "[one 1111111] Change: x"),
        ...step("m4", 4, 100, [["Agent", { subagent_type: "change-reviewer", prompt: "Mode: round 1. Repo root /h/r-one, output /r/.git/worktrees/r-one/claude/review-one.md" }]]),
        // the main checkout, read: still in r-one
        ...step("m5", 5, 100, [["Read", { file_path: "/r/docs/x.md" }], bash("cd /r && git log -1")]),
        ...step("m6", 6, 100, [bash("cd /r && git worktree add -b two /h/r-two origin/main")]),
        // its cd leaves it in r-two, whatever else the command names
        ...step("m7", 7, 100, [bash('cd /h/r-two/packages && git diff --stat ../../r-one && git commit -q -m "Change: y"')]),
        said("m7-0", 7, "[two 2222222] Change: y"),
        { type: "system", subtype: "compact_boundary", timestamp: at(8), compactMetadata: { durationMs: 1000 } },
        ...step("m8", 9, 100),
      ],
      cost,
    );
    const where = happened.filter((item) => item.what !== "work").map((item) => [item.what, item.sha ?? item.reviewer ?? item.name ?? "", item.checkout]);
    assert.deepEqual(where, [
      ["skill", "change", undefined],
      ["commit", "1111111", "r-one"],
      ["review", "change-reviewer", "r-one"],
      ["commit", "2222222", "r-two"],
      ["compaction", "", "r-two"],
    ]);
    // the work between is each worktree's, a stretch never across two
    const works = happened.filter((item) => item.what === "work").map((item) => item.checkout);
    assert.deepEqual([...new Set(works)], [undefined, "r-one", "r-two"]);
    assert.deepEqual(steps.worktreesOf([{ calls: [{ input: { command: "git -C /r worktree add --detach /h/r-three HEAD" } }] }]), ["r-three"]);
  });

  // recheck 2 F29: a round's brief names the other reviews too, which may
  // be written after this one's; and a path map's findings are P<n>
  test("findingsOf: the findings in the newest review file of a kind its type writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "findings-"));
    const file = (name, head, ids) => {
      const path = join(dir, "claude", name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `# ${head}\n\n## Findings\n\n${ids.map((id) => `- ${id} x`).join("\n")}\n`);
      return path;
    };
    const brief = (paths) => {
      const transcript = join(dir, `t${paths.length}.jsonl`);
      writeFileSync(transcript, JSON.stringify({ type: "user", timestamp: new Date(Date.now() - 60000).toISOString(), message: { content: paths.map((one) => `read ${one}`).join("\n") } }) + "\n");
      return transcript;
    };
    const review = file("review-x.md", "Change review: x @ 1234567, round 1", ["F1"]);
    const critical = file("critical-review-x.md", "Critical review: x @ 1234567, diff", ["C1", "C2"]);
    const paths = file("ux-review-paths-x.md", "UX review: x, paths", ["P1", "P2"]);
    const round = brief([review, critical]);
    assert.deepEqual(steps.findingsOf(round, "change-reviewer").ids, ["F1"]);
    assert.deepEqual(steps.findingsOf(round, "critical-reviewer").ids, ["C1", "C2"]);
    assert.deepEqual(steps.findingsOf(brief([paths]), "ux-reviewer").ids, ["P1", "P2"]);
    assert.equal(steps.findingsOf(round, "doc-curator"), null);
  });

  // plan review F11: the phrases copy the gates' words, so a gate reworded
  // turns this red instead of its turn-downs losing their names
  test("TURNED_DOWN: each phrase is a hook's words as its source has them, or Claude Code's own", () => {
    const sources = readdirSync(HOOKS)
      .filter((name) => name.endsWith(".mjs") && name !== "steps.mjs" && !name.includes(".test."))
      .map((name) => readFileSync(join(HOOKS, name), "utf8").replaceAll("\\`", "`"));
    const bare = HARNESS.map((text) => text.replace(/^<tool_use_error>|<\/tool_use_error>$/g, ""));
    for (const [phrase, words] of steps.TURNED_DOWN) assert.ok([...sources, ...bare].some((text) => phrase.test(text)), `${words}: ${phrase}`);
    // and each of Claude Code's has a phrase of its own
    for (const text of bare) assert.equal(steps.TURNED_DOWN.filter(([phrase]) => phrase.test(text)).length, 1, text);
  });
});

// lib's step(): each step a gate names sends its reader to a file the
// `change` skill has, with that step's heading in it
test("step: each step's file is in the change skill, its heading there", () => {
  const sources = readdirSync(HOOKS)
    .filter((name) => name.endsWith(".mjs") && !name.includes(".test."))
    .map((name) => readFileSync(join(HOOKS, name), "utf8"));
  const named = new Set(sources.flatMap((text) => [...text.matchAll(/\bstep\("([^"]+)"\)/g)].map((m) => m[1])));
  assert.ok(named.size >= 5, [...named].join(", "));
  for (const name of named) {
    const file = lib.step(name).match(/`~\/\.claude\/(skills\/change\/[^`]+)`/)?.[1];
    assert.ok(file, `${name}: ${lib.step(name)}`);
    const text = readFileSync(join(HOOKS, "..", file), "utf8");
    assert.match(text, new RegExp(`^#+ (?:\\d+\\. )?${name}$`, "m"), `${name} in ${file}`);
  }
});

// reads.mjs, the nudge when an agent's reads go one per turn, fed a
// PostToolUse call as Claude Code sends it in an agent, over that agent's
// transcript beside its session's
describe("reads", () => {
  // a session's folder, an agent's transcript in it, a step written to it
  // (its calls, each [name, input]), and the hook's run on a call of the
  // last step written
  const scratch = () => {
    const root = scratchDir();
    const transcript = join(root, "s1/subagents/agent-a1.jsonl");
    mkdirSync(dirname(transcript), { recursive: true });
    let n = 0;
    const step = (...calls) => {
      n++;
      appendFileSync(
        transcript,
        JSON.stringify({
          type: "assistant",
          timestamp: new Date().toISOString(),
          message: {
            id: `m${n}`,
            model: "claude-opus-5-5",
            usage: { input_tokens: 1, cache_read_input_tokens: 100_000 + n * 1000, cache_creation_input_tokens: 500, output_tokens: 10 },
            content: calls.map(([name, input], i) => ({ type: "tool_use", id: `t${n}-${i}`, name, input })),
          },
        }) + "\n",
      );
    };
    const run = ([name, input], extra = {}) => {
      const ran = runHook("reads", { hook_event_name: "PostToolUse", session_id: "s1", agent_id: "a1", transcript_path: join(root, "s1.jsonl"), tool_name: name, tool_input: input, tool_use_id: `t${n}-0`, tool_response: {}, ...extra }, { env: { ...process.env, TMPDIR: root } });
      assert.equal(ran.stderr, "");
      return ran.stdout ? JSON.parse(ran.stdout).hookSpecificOutput : null;
    };
    // a step written one line per call, as Claude Code writes them, only
    // its first `upTo` calls so far
    const stepByLine = (calls, upTo) => {
      n++;
      for (const [i, [name, input]] of calls.slice(0, upTo).entries())
        appendFileSync(
          transcript,
          JSON.stringify({
            type: "assistant",
            timestamp: new Date().toISOString(),
            message: {
              id: `m${n}`,
              model: "claude-opus-5-5",
              usage: { input_tokens: 1, cache_read_input_tokens: 100_000 + n * 1000, cache_creation_input_tokens: 500, output_tokens: 10 },
              content: [{ type: "tool_use", id: `t${n}-${i}`, name, input }],
            },
          }) + "\n",
        );
    };
    return { step, stepByLine, run };
  };
  const read = ["Read", { file_path: "/a" }];
  const rg = ["Bash", { command: "rg -n foo src" }];

  test("two steps that each sent one read, then a read: one line, with the context each turn rereads", () => {
    const { step, run } = scratch();
    step(read);
    step(rg);
    step(read);
    assert.deepEqual(run(read), {
      hookEventName: "PostToolUse",
      additionalContext: "Your last two turns each sent one read, and every turn rereads your whole context (~104k tokens now): send the reads this step needs as several calls in one turn.",
    });
  });

  // Claude Code writes the transcript behind the run: a step's PostToolUse
  // can find the file without that step (live, 2026-11-25)
  // and one line per call, so a step can be half written
  test("a call not written yet: silent, as its step is unknown, and the next call's nudge comes", () => {
    const { step, run } = scratch();
    step(read);
    step(rg);
    assert.equal(run(read, { tool_use_id: "t-unwritten" }), null);
    step(read);
    assert.match(run(read)?.additionalContext, /\(~104k tokens now\)/);
  });

  test("a step half written: its unwritten call is silent, its written one judges the steps before it", () => {
    const { step, stepByLine, run } = scratch();
    step(read, rg);
    step(read);
    // m3's first read is written, its second not: m3 isn't a single read
    stepByLine([read, rg], 1);
    assert.equal(run(rg, { tool_use_id: "t3-1" }), null);
    assert.equal(run(read, { tool_use_id: "t3-0" }), null);
  });

  test("silent in the main session, on a call that doesn't read, and after a step that read in more than one call or wrote", () => {
    for (const [before, now, extra] of [
      [[[read], [read]], read, { agent_id: undefined }],
      [[[read], [read]], ["Bash", { command: "pnpm test:change" }]],
      [[[read], [read]], ["Bash", { command: "rg foo && git commit -m x" }]],
      [[[read, rg], [read]], read],
      [[[read], [["Edit", { file_path: "/a" }]]], read],
      // a reply's step, with no call
      [[[read], []], read],
    ]) {
      const { step, run } = scratch();
      for (const calls of before) step(...calls);
      step(now);
      assert.equal(run(now, extra), null, JSON.stringify([before, now]));
    }
  });

  test("once in an agent's 10 steps", () => {
    const { step, run } = scratch();
    const said = [];
    for (let i = 1; i <= 24; i++) {
      step(read);
      if (run(read)) said.push(i);
    }
    // steps 1 and 2 have no two single reads before them
    assert.deepEqual(said, [3, 13, 23]);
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
    const said = "WARNING: git can't read the last commit in ~/.dotfiles, likely from a crash (git says: fatal: not a tree object), so this session's rules, hooks and skills under ~/.claude weren't checked for damage";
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

// skills-back.mjs at a compaction, and steps.mjs's restoresOf under it, fed
// transcripts in the shapes Claude Code 2.1.332 writes: a compact_boundary
// row, then attachment rows (a file read before it, the skills invoked,
// each cut at 20,000 characters), then the calls after it
describe("skills-back", () => {
  const T = "2026-12-04T10:00:00.000Z";
  const call = (name, input) => ({ type: "assistant", timestamp: T, message: { content: [{ type: "tool_use", id: "t", name, input }] } });
  const boundary = { type: "system", subtype: "compact_boundary", timestamp: T, compactMetadata: { trigger: "auto", preTokens: 160000, durationMs: 60000 } };
  const summary = { type: "user", isCompactSummary: true, timestamp: T, message: { content: "This session is being continued … <command-name>/testing</command-name>" } };
  const skills = (named) => ({
    type: "attachment",
    timestamp: T,
    attachment: {
      type: "invoked_skills",
      skills: Object.entries(named).map(([name, cut]) => ({ name, path: `userSettings:${name}`, content: cut ? "# Head\n\n[... skill content truncated for compaction; use Read on the skill path if you need the full text]" : "# Head\n" })),
    },
  });
  const file = (filename) => ({ type: "attachment", timestamp: T, attachment: { type: "file", filename, content: { type: "text" }, displayPath: filename } });
  const typed = (command) => ({ type: "user", timestamp: T, message: { content: `<command-name>/${command}</command-name>\n<command-message>${command}</command-message>` } });

  // the hook's words for Claude after `rows` (a main session's transcript,
  // or with `agent`, that agent's beside it), under a scratch HOME; null for none
  const back = (rows, { agent } = {}) => {
    const home = scratchDir();
    const session = join(home, ".claude/projects/p/s.jsonl");
    const path = agent ? steps.agentTranscript(session, agent) : session;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const ran = runHook("skills-back", { hook_event_name: "SessionStart", source: "compact", transcript_path: session, ...(agent && { agent_id: agent, agent_type: "builder" }) }, { env: { ...process.env, HOME: home } });
    assert.equal(ran.status, 0, ran.stderr);
    if (!ran.stdout) return null;
    const { hookSpecificOutput } = JSON.parse(ran.stdout);
    assert.equal(hookSpecificOutput.hookEventName, "SessionStart");
    return { text: hookSpecificOutput.additionalContext, home };
  };

  test("an agent's transcript: each skill loaded, and the step file of each read last", () => {
    const step = (file) => `/elsewhere/.claude/skills/${file}`;
    const rows = [
      call("Skill", { skill: "change" }),
      call("Skill", { skill: "ui" }),
      call("Read", { file_path: step("change/survey.md") }),
      call("Read", { file_path: step("change/review.md") }),
      call("Read", { file_path: step("ui/design.md") }),
      call("Read", { file_path: step("ui/SKILL.md") }),
    ];
    assert.equal(
      back(rows, { agent: "a1" }).text,
      "Before this compaction you loaded the `change` and `ui` skills. Before your next step, invoke again with the Skill tool each one that isn't whole in your context now " +
        '(missing, or ending "[... skill content truncated"). You were working from /elsewhere/.claude/skills/change/review.md and ' +
        "/elsewhere/.claude/skills/ui/design.md: read each again unless it's whole in your context.",
    );
  });

  test("the main session's transcript; nothing said when no skill was loaded and no step file read", () => {
    assert.equal(back([call("Read", { file_path: "/h/notes.md" }), boundary, summary]), null);
    assert.equal(back([]), null);
    assert.equal(
      back([call("Skill", { skill: "ui" })]).text,
      'Before this compaction you loaded the `ui` skill. If it isn\'t whole in your context now (missing, or ending "[... skill content truncated"), invoke it again with the Skill tool before your next step.',
    );
  });

  test("a step file under ~ is shown from ~", () => {
    const home = scratchDir();
    const session = join(home, ".claude/projects/p/s.jsonl");
    mkdirSync(dirname(session), { recursive: true });
    const rows = [call("Read", { file_path: join(home, ".claude/skills/change/build.md") }), boundary, summary];
    writeFileSync(session, rows.map((row) => JSON.stringify(row)).join("\n"));
    const ran = runHook("skills-back", { hook_event_name: "SessionStart", source: "compact", transcript_path: session }, { env: { ...process.env, HOME: home } });
    assert.equal(
      JSON.parse(ran.stdout).hookSpecificOutput.additionalContext,
      "You were working from ~/.claude/skills/change/build.md: read it again unless it's whole in your context.",
    );
  });

  test("after an earlier compaction: a slash command its re-attachment names counts as loaded", () => {
    const rows = [
      typed("mattpocock-skills:retro"),
      typed("compact"),
      call("Skill", { skill: "change" }),
      boundary,
      skills({ change: true, "mattpocock-skills:retro": false }),
      call("Read", { file_path: "/h/.claude/skills/change/review.md" }),
      call("Bash", { command: "ls" }),
    ];
    assert.equal(
      back(rows).text,
      "Before this compaction you loaded the `mattpocock-skills:retro` and `change` skills. Before your next step, invoke again with the Skill tool each one that isn't whole in your context now " +
        '(missing, or ending "[... skill content truncated"). You were working from /h/.claude/skills/change/review.md: read it again unless it\'s whole in your context.',
    );
  });

  test("restoresOf: each compaction's skills, a call before any re-attachment meaning none came back, and those loaded again", () => {
    const restores = steps.restoresOf([
      typed("testing"),
      call("Skill", { skill: "change" }),
      call("Read", { file_path: "/h/.claude/skills/change/survey.md" }),
      boundary,
      summary,
      // no invoked_skills row: the call after it says none came back
      call("Bash", { command: "ls" }),
      call("Skill", { skill: "change" }),
      boundary,
      file("/h/.claude/skills/change/survey.md"),
      skills({ change: true, testing: false }),
      boundary,
    ]);
    assert.deepEqual(
      restores.map(({ steps: files, ...restore }) => ({ ...restore, steps: [...files] })),
      [
        { invoked: ["testing", "change"], read: [], lost: [{ name: "testing", how: "gone" }, { name: "change", how: "gone" }], again: ["change"], followed: true, steps: [["change", ["/h/.claude/skills/change/survey.md"]]] },
        { invoked: ["testing", "change"], read: [], lost: [{ name: "change", how: "cut" }], again: [], followed: false, steps: [] },
        { invoked: ["testing", "change"], read: [], lost: null, again: [], followed: false, steps: [["change", ["/h/.claude/skills/change/survey.md"]]] },
      ],
    );
  });

  // skills-prune's change review (F10), 2026-12-04: a ux-reviewer, with no
  // Skill tool, reads the `ui` skill's files, and none of 10 had it back
  test("a skill loaded by reading its SKILL.md: every file of it read is named, and it's lost unless re-attached", () => {
    const ui = (file) => `/h/.claude/skills/ui/${file}`;
    const read = [ui("SKILL.md"), ui("examples.md"), ui("design.md"), ui("examples.md")].map((file_path) => call("Read", { file_path }));
    assert.equal(
      back(read, { agent: "a1" }).text,
      "You were working from /h/.claude/skills/ui/SKILL.md, /h/.claude/skills/ui/examples.md and /h/.claude/skills/ui/design.md: read each again unless it's whole in your context.",
    );
    const restores = steps.restoresOf([...read, boundary, call("Read", { file_path: ui("SKILL.md") }), boundary, file(ui("SKILL.md")), call("Bash", { command: "ls" })]);
    assert.deepEqual(
      restores.map(({ read: by, lost, again, steps: files }) => ({ by, lost, again, files: [...files] })),
      [
        { by: ["ui"], lost: [{ name: "ui", how: "gone" }], again: ["ui"], files: [["ui", [ui("SKILL.md"), ui("examples.md"), ui("design.md")]]] },
        { by: ["ui"], lost: [], again: [], files: [["ui", [ui("examples.md"), ui("design.md")]]] },
      ],
    );
  });
});

// pr-conflict.mjs, fed a Bash call as Claude Code runs it, with a fake gh
// first on PATH that answers each `pr view` in turn from `answers` (the
// last again after them; null fails as gh does offline) and logs the
// folder it ran in too
describe("pr-conflict", () => {
  const PR = { number: 12, state: "OPEN", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", baseRefName: "main", headRefName: "feature" };
  const ASKED = "--json number,state,mergeable,mergeStateStatus,baseRefName,headRefName";

  // runs the hook on `command` in a scratch folder: what it told the agent
  // (undefined: nothing), each gh run's arguments, and the folders they ran in
  const conflict = (command, answers = [PR], cwd = scratchDir(), tool = "Bash") => {
    const bin = scratchDir();
    answers.forEach((answer, at) => writeFileSync(join(bin, `answer-${at + 1}`), answer ? JSON.stringify(answer) : ""));
    copyFileSync(join(bin, `answer-${answers.length}`), join(bin, "answer-last"));
    const { log } = fakeCommand(
      "gh",
      [
        `pwd >> "${join(bin, "gh-cwd")}"`,
        `f="${bin}/answer-$(wc -l < "${join(bin, "gh-args")}" | tr -d ' ')"`,
        `[ -f "$f" ] || f="${bin}/answer-last"`,
        `[ -s "$f" ] || { echo "error connecting to api.github.com" >&2; exit 1; }`,
        `cat "$f"`,
      ].join("\n"),
      bin,
    );
    const ran = runHook(
      "pr-conflict",
      { hook_event_name: "PreToolUse", tool_name: tool, session_id: "s", cwd, tool_input: { command } },
      { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
    );
    const read = (file) => (existsSync(file) ? lines(readFileSync(file, "utf8")) : []);
    return { told: ran.stdout ? JSON.parse(ran.stdout).hookSpecificOutput : undefined, asked: read(log), dirs: read(join(bin, "gh-cwd")) };
  };

  test("a conflicting open PR: says no pull_request CI runs and to merge the base in, before each of the four", () => {
    for (const command of ["gh pr checks 12 --watch", "gh pr view 12", "gh pr ready 12", "gh pr merge 12 --squash"]) {
      const { told, asked } = conflict(command);
      assert.equal(told?.hookEventName, "PreToolUse", command);
      assert.match(told.additionalContext, /^PR #12 \(feature into main\) conflicts with main .*no `pull_request` CI.*Merge origin\/main into feature/, command);
      assert.deepEqual(asked, [`pr view 12 ${ASKED}`], command);
    }
  });

  test("asks about the PR the command names, in the folder it runs in", () => {
    const cases = [
      ["gh pr checks --watch", `pr view ${ASKED}`],
      ["gh pr view 7 -R o/r --json title -q .title", `pr view 7 --repo o/r ${ASKED}`],
      ["gh pr view --repo=o/r feature", `pr view feature --repo o/r ${ASKED}`],
      ["gh pr checks -Ro/r", `pr view --repo o/r ${ASKED}`],
      ['gh pr merge 5 --subject "a 9 b" -b c 2>&1', `pr view 5 ${ASKED}`],
      ["git fetch && GIT_PAGER=cat gh pr checks https://github.com/o/r/pull/3 | tail -3", `pr view https://github.com/o/r/pull/3 ${ASKED}`],
    ];
    for (const [command, expected] of cases) assert.deepEqual(conflict(command).asked, [expected], command);
    // the ways a wait on checks is written, in Bash or a Monitor (round 1's F7)
    for (const command of ["until gh pr checks 12; do sleep 30; done", "while ! gh pr checks 12 --required; do sleep 20; done", "timeout 600 gh pr checks 12 --watch", "{ gh pr checks 12; }", "if ! gh pr checks 12; then echo red; fi"])
      assert.deepEqual(conflict(command).asked, [`pr view 12 ${ASKED}`], command);
    const watched = conflict("until gh pr checks 12; do sleep 30; done", [PR], scratchDir(), "Monitor");
    assert.deepEqual(watched.asked, [`pr view 12 ${ASKED}`]);
    assert.match(watched.told.additionalContext, /^PR #12 /);
    const cwd = scratchDir();
    const sub = join(cwd, "sub");
    mkdirSync(sub);
    assert.deepEqual(conflict("cd sub && gh pr checks 8", [PR], cwd).dirs, [sub]);
  });

  test("a PR it can't pin down: asks nothing, rather than note another PR", () => {
    for (const command of ["gh pr checks --interval 30 470", "gh pr view --json mergeable 470", "GH_REPO=o/x gh pr checks 5", "GH_HOST=h gh pr view 5", "gh -R o/r pr view 5"]) {
      const { told, asked } = conflict(command);
      assert.equal(told, undefined, command);
      assert.deepEqual(asked, [], command);
    }
  });

  test("says it once for a PR the command steps on twice", () => {
    const { told, asked } = conflict("gh pr view 12; gh pr checks 12 --watch");
    assert.equal(asked.length, 2);
    assert.equal(lines(told.additionalContext).length, 1);
  });

  test("not worked out yet: asks again 2 s later, and says what GitHub knows then", () => {
    const unknown = { ...PR, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" };
    const later = conflict("gh pr checks 12 --watch", [unknown, PR]);
    assert.equal(later.asked.length, 2);
    assert.match(later.told.additionalContext, /^PR #12 .* conflicts with main/);
    const still = conflict("gh pr checks 12 --watch", [unknown]);
    assert.equal(still.asked.length, 2);
    assert.match(still.told.additionalContext, /hasn't yet worked out whether PR #12 .*gh pr view 12 --json mergeable/);
    assert.equal(conflict("gh pr checks 12", [unknown, { ...PR, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }]).told, undefined);
  });

  test("quiet: a PR that merges or is closed, gh failing, any other command", () => {
    for (const answer of [{ ...PR, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }, { ...PR, state: "CLOSED" }, { ...PR, state: "MERGED" }, null]) {
      const { told, asked } = conflict("gh pr checks 12", [answer]);
      assert.equal(told, undefined, JSON.stringify(answer));
      assert.equal(asked.length, 1);
    }
    for (const command of ["git status", 'echo "gh pr checks 12"', "gh pr create --draft", "gh pr list", "gh issue view 12"]) {
      const { told, asked } = conflict(command);
      assert.equal(told, undefined, command);
      assert.deepEqual(asked, [], command);
    }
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

// repeats.mjs (docs/process.md, Repeated work): a call reduced keeps no
// text an agent typed; a job's episodes by its rules; the kept labels
// meet the bar; the digest groups a run by the program it spent most on
describe("repeats", async () => {
  const repeats = await import("./repeats.mjs");
  const [PR, PROVE] = ["branch to ready PR", "prove a change"].map((name) => repeats.JOBS.find((job) => job.name === name));
  // calls as steps.mjs's callsOf hands them over (with factsOf's facts), one a step, each costing 10
  const callsOf = (list) =>
    list.map(([name, input, more = {}], i) => {
      const call = { name, input, ...more };
      return repeats.reduce({ ...call, ...steps.factsOf(call) }, `${i + 1}.1`, 10);
    });
  const bash = (command, kind, more = {}) => ["Bash", { command }, { kind, ...more }];

  test("a call keeps only listed words, flags without values, and shapes", () => {
    const [call] = callsOf([bash(`curl -H "Authorization: Bearer sk-live-1234" --data=hunter2 https://jen.example/clients/maria-lopez.json && echo 'Maria owes 120'`, "other bash")]);
    assert.equal(call.words, "curl -H · --data <.json> && echo ·");
    for (const secret of ["sk-live", "hunter2", "jen", "maria", "Maria", "120"]) assert.doesNotMatch(JSON.stringify(call), new RegExp(secret));
    const [write] = callsOf([["Write", { file_path: "/home/jen/clients/maria-lopez.md", content: "Maria" }, { kind: "edits" }]]);
    assert.deepEqual(write.files, [".md"]);
    assert.doesNotMatch(JSON.stringify(write), /maria|Maria|jen/);
    // a value glued to a flag is no flag; a head, the one field the fixture
    // keeps of a command, holds listed words alone
    const [glued] = callsOf([bash("mysql -pHunter2 -Upostgres --maria-lopez && -v1060 x", "other bash")]);
    assert.doesNotMatch(glued.words, /Hunter2|postgres|1060/);
    const { words, ...kept } = glued;
    assert.doesNotMatch(JSON.stringify(kept), /Hunter2|postgres|maria|1060/);
    assert.deepEqual(glued.heads, []);
  });

  test("a program has one head, however its flags or package manager run it", () => {
    const heads = (command) => repeats.headsOf(repeats.wordsOf(command));
    for (const [command, head] of [
      ["git -C /w/repo push -u origin b", "git push"],
      ["gh -R owner/repo pr view 12", "gh pr"],
      ["pnpm --filter @empire-cleaning/web test:change schedule", "pnpm test:change"],
      ["pnpm --workspace-concurrency 1 test", "pnpm test"],
      ["pnpm vitest run a.test.ts", "vitest"],
      ["pnpm exec vitest run", "vitest"],
      ["npx vitest", "vitest"],
      ["pnpm tsc --noEmit", "tsc"],
      ["pnpm prettier --write .", "prettier --write"],
      ["node --permission --allow-fs-read=* ~/.claude/hooks/usage.mjs --record a1", "node usage.mjs"],
      ["git diff main -- test", "git diff"],
      ["node --test --test-name-pattern x change-hooks.test.mjs", "node --test"],
      ["pnpm --filter @empire-cleaning/web run check", "pnpm check"],
    ])
      assert.deepEqual(heads(command), [head], command);
  });

  test("a PR episode needs its body written or a PR opened: a push alone is none", () => {
    assert.deepEqual(repeats.episodesOf(callsOf([bash("git push -u origin feature", "git"), bash("gh pr view 12 --json state", "CI")]), PR), []);
    const calls = callsOf([
      bash("git push -u origin feature", "git"),
      ["Write", { file_path: "/s/pr-body-feature.md" }, { kind: "edits" }],
      bash("gh pr create --draft --body-file /s/pr-body-feature.md", "CI", { refused: "The PR body doesn't close F2" }),
      bash("gh pr create --draft --body-file /s/pr-body-feature.md", "CI"),
      bash("git commit -m fix", "git"),
      bash("gh pr ready 12", "CI"),
      bash("gh pr view 12", "CI"),
    ]);
    const [episode, ...rest] = repeats.episodesOf(calls, PR);
    assert.deepEqual(rest, []);
    // the commit inside isn't its call; a ready ends it
    assert.deepEqual(episode.members, ["1.1", "2.1", "3.1", "4.1", "6.1"]);
    assert.equal(episode.cost, 50);
    assert.equal(episode.turnedDown, 1);
  });

  test("a proof starts at a test or check, takes no CI, and ends at the commit", () => {
    const calls = callsOf([
      bash("git status", "git"),
      bash("pnpm test:change schedule", "tests"),
      bash("gh run watch 99", "CI"),
      bash("pnpm typecheck", "checks"),
      bash("git commit -m change", "git"),
      bash("pnpm lint", "checks"),
    ]);
    assert.deepEqual(
      repeats.episodesOf(calls, PROVE).map((episode) => episode.members),
      [["2.1", "4.1"], ["6.1"]],
    );
  });

  test("a job's starts can be its members marked start", () => {
    const job = { name: "j", members: [{ heads: "vitest", start: true }, { heads: "tail" }], idle: 5 };
    const calls = callsOf([bash("tail -5 a.log", "reading"), bash("pnpm vitest", "tests"), bash("tail -5 a.log", "reading")]);
    assert.deepEqual(repeats.episodesOf(calls, job).map((episode) => episode.members), [["2.1", "3.1"]]);
  });

  test("labels whose labeller can't be found are turned down, the folder given relative", () => {
    const home = scratchDir();
    const folder = join(home, "labels");
    mkdirSync(folder);
    writeFileSync(join(folder, "calls.json"), JSON.stringify({ agents: [{ id: "a1", type: "builder", calls: callsOf([bash("pnpm vitest", "tests")]) }] }));
    writeFileSync(join(folder, "labels-prove.json"), JSON.stringify({ job: "prove a change", agents: [{ agent: "a1", episodes: [{ calls: ["1.1"] }] }] }));
    const ran = spawnSync(process.execPath, [join(HOOKS, "repeats.mjs"), "--score", "labels"], { cwd: home, encoding: "utf8", env: { ...process.env, HOME: home } });
    assert.match(ran.stdout, /^turned down labels-prove\.json: no labeller's transcript/m);
    assert.doesNotMatch(ran.stdout, /prove a change/);
  });

  test("the kept labels meet the bar for each job, in all and in each proof set", () => {
    const fixtures = JSON.parse(readFileSync(join(HOOKS, "fixtures/repeats-labels.json"), "utf8"));
    // a month's re-label set (<YYYY-MM>) is read by the weekly review, a
    // month below the bar being its finding, not a red build (token-review.md step 7)
    for (const job of repeats.JOBS)
      for (const set of [undefined, "tune", "holdout", "confirm"]) {
        const score = repeats.scoreOf(fixtures, job, set);
        if (score.agents) assert.ok(repeats.meets(score), `${job.name} (${set ?? "all"}): ${JSON.stringify({ caught: score.caught, extras: score.extras, cost: score.cost })}`);
      }
    // it keeps no words, which no rule matches on, and its heads hold only
    // listed words, a hook's file name and headOf's two flags (D43)
    assert.ok(fixtures.agents.every((agent) => agent.calls.every((call) => call.words === undefined)));
    const hooks = new Set(readdirSync(HOOKS));
    const unsafe = fixtures.agents
      .flatMap((agent) => agent.calls.flatMap((call) => call.heads ?? []))
      .filter((head) => !head.split(" ").every((word) => repeats.listed(word) || hooks.has(word) || ["--test", "--write"].includes(word)));
    assert.deepEqual([...new Set(unsafe)], []);
  });

  test("the digest groups a run by the program it spent most on, and says what its groups reach", () => {
    const agents = ["a1", "a2", "a3"].map((id) => ({
      id,
      type: "builder",
      calls: [
        { at: "1.1", tool: "Bash", kind: "git", status: "ok", words: "git fetch", heads: ["git fetch"], cost: 5 },
        { at: "2.1", tool: "Bash", kind: "other bash", status: "ok", words: "pnpm install", heads: ["pnpm install"], cost: 50 },
        { at: "3.1", tool: "Bash", kind: "git", status: "ok", words: "git worktree", heads: ["git worktree"], cost: 5 },
      ],
    }));
    const digest = repeats.digestOf(agents, { jobs: [] });
    assert.match(digest, /^## 1\. pnpm install$/m);
    assert.doesNotMatch(digest, /^## 2\./m);
    assert.match(digest, /These groups hold 180 of the 180 weighted/);
  });
});

// lib's base(): a branch stacked on an open one is measured from that one,
// the closest branch on origin HEAD holds and main doesn't, not its own
// name; from main once that one merges, or when there's none (L221)
test("lib: base() measures a stacked branch from the open branch below it", () => {
  const repo = scratchDir();
  git(repo, "init", "-qb", "main");
  commit(repo, "a.txt", "a\n");
  withOrigin(repo);
  const main = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-qb", "below");
  commit(repo, "b.txt", "b\n");
  git(repo, "push", "-q", "origin", "below");
  git(repo, "checkout", "-qb", "middle");
  commit(repo, "m.txt", "m\n");
  git(repo, "push", "-q", "origin", "middle");
  const middle = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-qb", BRANCH);
  commit(repo, "c.txt", "c\n");
  git(repo, "push", "-q", "origin", BRANCH);
  git(repo, "fetch", "-q", "origin");
  assert.equal(lib.base(repo), middle, "the closest open branch below, not its own pushed name");
  assert.deepEqual([...lib.changedFiles(repo)], ["c.txt"]);
  git(repo, "push", "-q", "origin", "middle:main");
  git(repo, "fetch", "-q", "origin");
  assert.equal(lib.base(repo), middle, "the branch below merged: main, which now holds it");
  git(repo, "checkout", "-qb", "alone", main);
  commit(repo, "d.txt", "d\n");
  assert.equal(lib.base(repo), main, "a branch on main alone: main");
});

// a stacked branch's PR opens and merges into the branch below it, the one
// its gates measure from, so what merges is what they read (round 1's F11)
test("review-gate: a stacked branch's PR goes into the branch below it", () => {
  const repo = scratchDir();
  git(repo, "init", "-qb", "main");
  commit(repo, "a.txt", "a\n");
  const origin = withOrigin(repo);
  git(repo, "config", "--add", `url.${origin}.insteadOf`, "https://github.com/CristianCrane/.dotfiles");
  git(repo, "config", "remote.origin.url", "https://github.com/CristianCrane/.dotfiles");
  git(repo, "checkout", "-qb", "below");
  commit(repo, "b.txt", "b\n");
  git(repo, "push", "-q", "origin", "below");
  git(repo, "checkout", "-qb", BRANCH);
  commit(repo, "c.txt", "c\n");
  git(repo, "fetch", "-q", "origin");
  const transcript = join(scratchDir(), "t.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "user", origin: { kind: "human" }, message: { role: "user", content: "merge #12 please" } })}\n`);
  const gh = (baseRefName) => fakeCommand("gh", `echo '${JSON.stringify({ headRefName: BRANCH, isCrossRepository: false, baseRefName })}'`);
  const run = (command, baseRefName = "main") => {
    const ran = runHook("review-gate", { tool_input: { command }, cwd: repo, session_id: "s", transcript_path: transcript }, { env: { ...process.env, PATH: `${gh(baseRefName).bin}:${process.env.PATH}` } });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const STACKED = /feature is built on below, still open on origin, and its gates read only what it adds to below, so its PR into (?:the default branch|main) would carry below's commits unread/;
  assert.match(run("gh pr create --draft --body-file b.md"), STACKED, "no --base");
  assert.match(run("gh pr create --draft --base main --body-file b.md"), STACKED);
  assert.match(run("gh pr create --draft --base main --body-file b.md"), /open it into below, with `--base below`/);
  assert.doesNotMatch(run("gh pr create --draft --base below --body-file b.md") ?? "", STACKED, "into the branch below");
  assert.match(run("gh pr merge 12"), /retarget it first, `gh pr edit 12 --base below`/);
  assert.match(run("gh pr merge 12"), STACKED);
  assert.equal(run("gh pr merge 12", "below"), null, "the user asked, into the branch below");
  git(repo, "checkout", "-qb", "process-batch-x");
  // a process batch's PR is the user's to merge like any other: the old
  // gate let a bare merge on its branch through on its log's verdicts
  assert.match(run("gh pr merge"), /^Run `gh pr merge <number>` from a checkout of/, "a batch's bare merge");
  git(repo, "checkout", "-q", BRANCH);
  git(repo, "push", "-q", "origin", "below:main");
  git(repo, "fetch", "-q", "origin");
  assert.equal(run("gh pr merge 12"), null, "the branch below merged: main");
});


// #89, critical review C12 (plan pass of design f97042d): after a `cd`
// this can't follow, every write it can't place waits, and every write it
// can place is judged where it lands. An interpreter's program's write to
// a relative path was held on the old code (its path walks up to the
// checkout) and must stay held; a redirect or file command aimed at an
// absolute path outside any checkout (the scratch folder) goes through as
// it did
test("survey-gate: after a cd it can't follow, a program's write waits and an absolute one is read (#89)", () => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  const run = (command) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  for (const command of [
    `cd "$wt" && node - <<'EOF'\nrequire('fs').writeFileSync('b.txt', 'x');\nEOF`,
    `cd "$(git rev-parse --show-toplevel)" && python3 - <<'EOF'\nopen('b.txt', 'w').write('x')\nEOF`,
  ])
    assert.notEqual(run(command), null, command);
  for (const command of [`cd "$wt" && pnpm test > ${join(scratch, "out.log")} 2>&1`, `cd "$(git rev-parse --show-toplevel)" && rm -f ${join(scratch, "a.log")}`])
    assert.equal(run(command), null, command);
});

// #89, critical review C13 (plan pass of design f97042d): an in-place
// edit's program is no path, whatever flags come before it: sed's -E (no
// value) and perl's -pe, -ne, -0777 -pe (the program follows the cluster).
// Each edits a named file in the scratch folder, from a checkout before
// its survey, or a named file that's no doc in a repo with a docs map
test("survey-gate and doc-gate: sed -i -E's and perl -i -pe's program is no path (#89)", () => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  writeFileSync(join(scratch, "x.md"), "a \n");
  const run = (hook, command, cwd) => {
    const ran = runHook(hook, { tool_name: "Bash", tool_input: { command }, cwd, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const x = join(scratch, "x.md");
  for (const command of [`sed -i -E 's/ +$//' ${x}`, `sed -i -E 's/a/b/' ${x}`, `perl -i -pe 's/a(\\d)/b$1/' ${x}`, `perl -0777 -i -pe 's/\\n$//' ${x}`])
    assert.equal(run("survey-gate", command, repo), null, command);
  const docs = docsRepo();
  for (const command of ["sed -i -E 's/a/b/' pkg/a.ts", "perl -i -pe 's/(a)$/$1b/' pkg/a.ts"]) assert.equal(run("doc-gate", command, docs), null, command);
  // reviewer-gate: the critical-reviewer's in-place edit in its own copy
  const root = scratchDir();
  const own = join(root, "agents", AGENT);
  write(repo, "survey", "Change: x\n");
  const ran = runHook("reviewer-gate", { cwd: repo, agent_id: AGENT, agent_type: "critical-reviewer", scratchpad_dir: root, tool_input: { command: `cd ${own}/wt && sed -i -E 's/a/b/' x.md` } });
  assert.equal(ran.stdout.trim(), "", "sed -i -E in its own copy");
});

// #89, critical review C14 (plan pass of design f97042d): a shell that
// find's -exec or xargs runs gets its paths from what they find: its
// writes can't be read, and wait before the survey, as `xargs rm` does
test("survey-gate: a shell run by find -exec or xargs waits before the survey (#89)", () => {
  const { repo } = scratchRepo();
  const run = (command) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const through = [];
  for (const command of [
    `find . -name b.txt -exec sh -c 'rm "$1"' _ {} \\;`,
    `find . -name b.txt -exec bash -c 'for f; do sed -i s/b/c/ "$f"; done' _ {} +`,
    `git ls-files | xargs -I{} sh -c 'rm {}'`,
  ])
    if (run(command) === null) through.push(command);
  assert.deepEqual(through, [], "went through before the survey");
});

// #89, critical review C15 (plan pass of design f97042d): a write it can't
// read is judged where its words point too, not only where it runs: from
// the scratch folder, find's start path, or a word's literal folder before
// its `$` or `{}`, names the checkout it writes in
test("survey-gate: a write it can't read is judged where its words point (#89)", () => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  const run = (command) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: scratch, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const through = [];
  for (const command of [`find ${repo} -name b.txt -delete`, `git -C ${repo} ls-files | xargs -I{} rm ${repo}/{}`, `rm ${repo}/"$f"`])
    if (run(command) === null) through.push(command);
  assert.deepEqual(through, [], "went through before the survey");
  // run from the scratch folder already, it isn't told to run from there
  assert.match(
    run(`rm ${repo}/"$f"`),
    /^Before this command, there is no survey for \S+: .*\. It may write files in \S+, and this can't tell which: `\S+\/\$f` names a path this can't read, so it waits as an edit does, and goes through once that's done\.$/,
  );
});

// #89, critical review C16 (plan pass of design c438140): cp, install,
// ln, rsync and scp write only their last word (LAST_WRITES); a source
// they only read, in a variable or a substitution, is no write this can't
// read. Each writes only the scratch folder, from a checkout before its
// survey, or in a repo with a docs map
test("survey-gate and doc-gate: a copy's source in a variable is read, not written (#89)", () => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  const run = (hook, command, cwd) => {
    const ran = runHook(hook, { tool_name: "Bash", tool_input: { command }, cwd, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const commands = [`cp "$f" ${join(scratch, "out.txt")}`, `cp "$(git rev-parse --show-toplevel)/b.txt" ${scratch}/`, `rsync -a "$src"/ ${join(scratch, "copy")}/`, `ln -s "$(pwd)/b.txt" ${join(scratch, "lnk")}`];
  const held = [];
  for (const command of commands) if (run("survey-gate", command, repo) !== null) held.push(`survey-gate: ${command}`);
  const docs = docsRepo();
  for (const command of commands) if (run("doc-gate", command, docs) !== null) held.push(`doc-gate: ${command}`);
  assert.deepEqual(held, [], "held a copy that writes only the scratch folder");
});

// #89, critical review C17 (plan pass of design c438140): the command
// find's -exec runs names its own paths: a literal one it writes is judged
// where it lands, and find's start path after -L, -H or -P is one too.
// From the scratch folder, each writes the checkout before its survey
test("survey-gate: find -exec's literal target and find -L's start path are judged where they point (#89)", () => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  writeFileSync(join(scratch, "x.txt"), "x\n");
  const run = (command) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: scratch, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const through = [];
  for (const command of [`find . -name x.txt -exec cp {} ${repo}/ \\;`, `find -L ${repo} -name b.txt -delete`])
    if (run(command) === null) through.push(command);
  assert.deepEqual(through, [], "went through before the survey");
});

// #89, critical review C18 (plan pass of design c438140): a shell xargs or
// find runs, whose text writes nothing, writes nothing: its text is read
// as a top-level `sh -c` is, with the paths it's handed unread. In a repo
// with a docs map, on its branch, doc-gate lets each through
test("doc-gate: a shell run by xargs or find that only reads goes through (#89)", () => {
  const docs = docsRepo();
  const run = (command) => {
    const ran = runHook("doc-gate", { tool_name: "Bash", tool_input: { command }, cwd: docs, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const held = [];
  for (const command of [`rg -l a pkg | xargs -I{} sh -c 'echo "== {}"; head -5 {}'`, `find pkg -name '*.sh' -exec bash -n {} \\;`])
    if (run(command) !== null) held.push(command);
  assert.deepEqual(held, [], "turned down a shell that only reads");
});

// #89, critical review C19 (plan pass of design c438140): after a `cd`
// this can't follow, a later relative `cd ..` or `../` is still somewhere
// this can't read, not the folder the agent started in
test("survey-gate: a relative path after a lost cd stays unread past a `..` (#89)", () => {
  const { repo } = scratchRepo();
  const run = (command) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  assert.notEqual(run(`cd "$wt" && cd .. && rm -f c.txt`), null, "went through before the survey");
});

// #89, the other side of C16 and C18: a copy's target in a flag is still
// read as its write, and a shell xargs or find runs that writes what it's
// handed, or under a token this doesn't know, still waits
test("survey-gate: a copy's target flag and a handed shell's write wait before the survey (#89)", () => {
  const { repo } = scratchRepo();
  const run = (command) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const through = [];
  for (const command of [
    'cp -t "$d" a.txt b.txt',
    "git ls-files | xargs -I{} sh -c 'rm {}'",
    "git ls-files | xargs -I% sh -c 'rm %'",
    `git ls-files | xargs sh -c 'rm "$@"' _`,
    "find . -name b.txt -exec sh -c 'rm {}' \\;",
    "find . -name b.txt -exec node -e 'x' {} \\;",
  ])
    if (run(command) === null) through.push(command);
  assert.deepEqual(through, [], "went through before the survey");
  assert.match(run("git ls-files | xargs -I{} sh -c 'rm {}'"), /`rm` writes the paths it's handed as `\{\}`, which this can't read/);
});

// #89, critical review C20 (recheck of C16 to C19, design 851227f): a
// shell find or fd runs keeps find's start paths as where its unread
// write points, and a shell whose text itself sits in a variable is a
// write this can't read, run by find, fd or xargs. Each deletes or makes
// a file in the checkout before its survey
test("survey-gate: a shell find or xargs runs is judged where find starts, and its text in a variable waits (#89)", () => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  const run = (command, cwd) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const through = [];
  for (const [command, cwd] of [
    [`find ${repo} -name b.txt -exec sh -c 'rm -f "$0"' {} \\;`, scratch],
    [`find ${repo} -name b.txt -execdir sh -c 'touch y.txt' \\;`, scratch],
    [`find . -name b.txt -exec bash -c "$c" {} \\;`, repo],
    [`git ls-files | xargs -I{} sh -c "$c"`, repo],
  ])
    if (run(command, cwd) === null) through.push(command);
  assert.deepEqual(through, [], "went through before the survey");
});

// #89, critical review C21 (recheck of C16 to C19, design 851227f): a
// copy's target is `-t`'s value in a cluster too (`-rt`), install -d and
// rsync --remove-source-files write every path they name, and a literal
// `-t` target is the write, not the last word
test("survey-gate: a copy's target in a cluster, install -d's folders and rsync's removed sources wait before the survey (#89)", () => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  const run = (command, cwd) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const through = [];
  for (const [command, cwd] of [
    [`cp -rt "$d" a.txt ${join(scratch, "y.txt")}`, repo],
    [`install -d "$x" ${join(scratch, "k")}`, repo],
    [`rsync --remove-source-files "$f" ${scratch}/`, repo],
    [`cp -t ${repo}/ ${join(scratch, "x.txt")} ${join(scratch, "y.txt")}`, scratch],
  ])
    if (run(command, cwd) === null) through.push(command);
  assert.deepEqual(through, [], "went through before the survey");
});

// #89, critical review C19 recheck (design 851227f): a `cd` into a
// substitution, or into a variable's `..`, is no folder this can read either
test("survey-gate: a relative path after a cd into a substitution stays unread past a `..` (#89)", () => {
  const { repo } = scratchRepo();
  const run = (command) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const through = [];
  for (const command of [`cd "$(mktemp -d)" && cd .. && rm -f c.txt`, `cd "$wt/.." && rm -f c.txt`]) if (run(command) === null) through.push(command);
  assert.deepEqual(through, [], "went through before the survey");
});

// #89, [polish] in the recheck of C16 to C19: find's second -exec, a shell
// whose -c text is a variable, eval of one, and a shell reading its
// program from a pipe each write files this can't read
test("survey-gate: a second -exec, `sh -c \"$c\"`, `eval \"$c\"` and `| sh` wait before the survey (#89)", () => {
  const { repo } = scratchRepo();
  const run = (command) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : null;
  };
  const through = [];
  for (const command of [`find . -name b.txt -print -exec echo {} \\; -exec rm {} \\;`, `bash -c "$c"`, `eval "$c"`, `printf 'rm -f b.txt\\n' | sh`])
    if (run(command) === null) through.push(command);
  assert.deepEqual(through, [], "went through before the survey");
});

// #89, critical review C24 to C29 (plan pass on design ecaf697): writes
// survey-gate lets through before the survey, each a real delete or edit
// in the checkout. `where` runs it from the checkout or a scratch folder
const throughBeforeSurvey = (rows) => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  const through = [];
  for (const [where, command] of rows(repo, scratch)) {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: where === "repo" ? repo : scratch, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    if (!ran.stdout.trim()) through.push(command);
  }
  return through;
};

// C24: a `cd` this can't follow is judged where the agent started, so
// from outside a checkout it points nowhere; the first row was held
// before C19's fix (resolve collapsed `$x/..`)
test("survey-gate: a write after a cd this can't follow is judged where the cd points (#89)", () => {
  const through = throughBeforeSurvey((repo) => [
    ["scratch", `cd "${repo}/$x/.." && rm -f b.txt`],
    ["scratch", `cd "${repo}/$x" && rm -f b.txt`],
    ["scratch", `cd "$(git -C ${repo} rev-parse --show-toplevel)" && rm -f b.txt`],
    ["scratch", `cd "$(dirname ${repo}/b.txt)" && rm -f b.txt`],
    ["scratch", `for d in ${repo}; do cd "$d" && rm -f b.txt; done`],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});

// C25: xargs run from outside the checkout writes what the command before
// it lists, and that names the checkout (#89's own shape, from elsewhere)
test("survey-gate: xargs's write points where the pipe before it lists (#89)", () => {
  const through = throughBeforeSurvey((repo) => [
    ["scratch", `find ${repo} -name b.txt | xargs rm -f`],
    ["scratch", `rg -l b ${repo} | xargs sed -i s/b/c/`],
    ["scratch", `fd b.txt ${repo} | xargs rm -f`],
    ["scratch", `find ${repo} -name b.txt -print0 | xargs -0 sh -c 'rm -f "$@"' _`],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});

// C26: cd's own flags, `cd -`, pushd and env -C move into the checkout,
// and dirOf reads a flag as a folder or doesn't see the move
test("survey-gate: cd's flags, cd -, pushd and env -C are moves this follows or can't read (#89)", () => {
  const through = throughBeforeSurvey((repo, scratch) => [
    ["scratch", `cd -P ${repo} && rm -f b.txt`],
    ["scratch", `cd -- ${repo} && rm -f b.txt`],
    ["scratch", `pushd ${repo} && rm -f b.txt`],
    ["scratch", `env -C ${repo} rm -f b.txt`],
    ["scratch", `env --chdir=${repo} rm -f b.txt`],
    ["repo", `cd ${scratch} && cd - && rm -f b.txt`],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});

// C27: a command whose name is a variable or a substitution runs
// something this can't read, at the top level, in a shell's -c text or eval
test("survey-gate: a command named by a variable or a substitution waits before the survey (#89)", () => {
  const through = throughBeforeSurvey(() => [
    ["repo", `$c b.txt`],
    ["repo", `"$cmd" -f b.txt`],
    ["repo", `$(echo rm) -f b.txt`],
    ["repo", `bash -c "$c; true"`],
    ["repo", `eval "$c; true"`],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});

// ux review U12: each says the part that hides the command, not its kind
// with an "or"
test("survey-gate: a command it can't name is held for the part that hides it (#89)", () => {
  const { repo } = scratchRepo();
  for (const [command, why] of [
    [`"$tool" -i b.txt`, "the command's name is in a variable (`$tool`)"],
    ["$(which sed) -i s/a/b/ b.txt", "the command's name is built by a command substitution"],
    ["find . -name '*.txt' -exec {} \\;", "the command's name is the file `find` hands it (`{}`)"],
    ["git ls-files | xargs -I{} sh -c 'rm {}'", "`rm` writes the paths it's handed as `{}`"],
    ["popd && rm -f b.txt", "`rm` runs after a `popd`"],
  ]) {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s" });
    assert.ok(JSON.parse(ran.stdout || "{}").hookSpecificOutput?.permissionDecisionReason.includes(`this can't tell which: ${why}, which this`), `${command}: ${ran.stdout}`);
  }
});

// C29: find takes `\+` as `+`, so it ends a run as `\;` does
test("survey-gate: find's `\\+` ends its -exec, and the next one is read (#89)", () => {
  const through = throughBeforeSurvey(() => [["repo", `find . -name b.txt -exec echo {} \\+ -exec rm {} \\;`]]);
  assert.deepEqual(through, [], "went through before the survey");
});

// #89, critical review C30 to C33 (recheck 1 on the prototype, 7bac849)

// C30: namedIn is read for the top command only; a shell's text, eval or
// a heredoc gets its caller's folders, never its own
test("survey-gate: an unread write in a shell's text points at the folders that text names (#89)", () => {
  const through = throughBeforeSurvey((repo) => [
    ["scratch", `bash -c 'cd "${repo}/$x" && rm -f b.txt'`],
    ["scratch", `bash -c 'cd "$(dirname ${repo}/b.txt)" && rm -f b.txt'`],
    ["scratch", `bash <<'X'\ncd "${repo}/$x" && rm -f b.txt\nX`],
    ["scratch", `eval 'cd "${repo}/$x" && rm -f b.txt'`],
    ["scratch", `bash -c 'rg -l b ${repo} | xargs sed -i s/b/c/'`],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});

// C31: `$HOME` is read nowhere, though `~` is everywhere: the shell and
// the hook share it
test("survey-gate: HOME's variable is read as ~ is (#89)", () => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  const env = { ...process.env, HOME: dirname(repo) };
  const through = [];
  for (const command of [`cd ~/${basename(repo)} && rm -f b.txt`, `cd "$HOME/${basename(repo)}" && rm -f b.txt`, `rm -f "$HOME/${basename(repo)}/b.txt"`, `sed -i s/b/c/ \${HOME}/${basename(repo)}/b.txt`]) {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: scratch, session_id: "s" }, { env });
    assert.equal(ran.status, 0, ran.stderr);
    if (!ran.stdout.trim()) through.push(command);
  }
  assert.deepEqual(through, [], "went through before the survey");
});

// C33: a write held only because the command names a checkout (namedIn)
// says to name its path, not only to write a survey or branch first
test("survey-gate: a write held where the command only names a checkout says to name its path (#89)", () => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  const hold = (command, cwd = scratch) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
  };
  assert.match(hold(`cp ${repo}/b.txt "$(mktemp)"`), /name each path it writes/, "before the survey");
  // ux review U11: after a lost `cd`, naming the paths means from / or a
  // folder written out in full
  assert.match(hold(`cd "$wt" && rm -f b.txt; cat ${repo}/a.txt`), /If it doesn't change \S+, name each path it writes from \/ \(a full path\), or go to the folder by a path written out in full\. If it does/);
  // ux review U13: a write whose own path points into the checkout isn't
  // helped by running from scratch, which the hold doesn't offer
  const pointed = hold(`cd "$wt" && rm -f ${repo}/"$f"`, repo);
  assert.match(pointed, /^Before this command, /);
  assert.doesNotMatch(pointed, /scratch folder/);
  withOrigin(repo);
  git(repo, "switch", "-q", "main");
  assert.match(hold(`git -C ${repo} show HEAD:a.txt > "$(mktemp)"`), /name each path it writes/, "on main");
});

// #89, critical review C34, C35 (recheck 2 on the prototype, 74b71e7)

// C35: HOME read as `~` only when the command gives it no literal value;
// one it sets at run time is the folder the command chose
test("survey-gate: HOME the command sets at run time is a folder this can't read (#89)", () => {
  const through = throughBeforeSurvey(() => [
    ["repo", `export HOME="$(pwd)" && rm -f "$HOME/b.txt"`],
    ["repo", `read -r HOME < <(pwd); rm -f "$HOME/b.txt"`],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});

// #89, critical review C34, C37 and a polish note (recheck 3 on the
// prototype, d635a54)

// polish: `~` and a bare `cd` are the HOME the command sets, as `$HOME`
// is since C35's fix. Each deletes <repo>/b.txt in bash
test("survey-gate: ~ and a bare cd under a HOME the command sets are folders this can't read (#89)", () => {
  const through = throughBeforeSurvey((repo) => [
    ["scratch", `HOME=${repo}; cd ~ && rm -f b.txt`],
    ["scratch", `export HOME=${repo}; cd && rm -f b.txt`],
    ["scratch", `HOME=${repo}; rm -f ~/b.txt`],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});

// C37: the redirect's message masks each substitution as `$(…)`, and
// keeps the underscores the command typed after it
test("survey-gate: a held redirect's message quotes the underscores the command typed (#89)", () => {
  const { repo } = scratchRepo();
  const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command: `git -C ${repo} show HEAD:a.txt > "$(mktemp)_out.txt"` }, cwd: scratchDir(), session_id: "s" });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason, /`> "\$\(…\)_out\.txt"`/);
});

// #89, critical review C38 and two polish notes (recheck 4 on the
// prototype, e1583bd)

// C38: a held redirect inside a substitution is quoted from its own
// text, not a slice of the outer command at the inner one's offsets
test("survey-gate: a held redirect inside a substitution is quoted as typed (#89)", () => {
  const { repo } = scratchRepo();
  const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command: `v=$(git -C ${repo} show HEAD:a.txt > "$(mktemp)_x"); echo ok` }, cwd: scratchDir(), session_id: "s" });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason, /`> "\$\(…\)_x"`/);
});

// polish: a HOME the command sets reaches the shell it runs, so `~` and a
// bare `cd` in a shell's -c text are that HOME too. Each deletes
// <repo>/b.txt in bash
test("survey-gate: ~ and a bare cd in a shell's text under a HOME the command sets are folders this can't read (#89)", () => {
  const through = throughBeforeSurvey((repo) => [
    ["scratch", `HOME=${repo} bash -c 'cd && rm -f b.txt'`],
    ["scratch", `HOME=${repo} bash -c 'rm -f ~/b.txt'`],
    ["scratch", `export HOME=${repo}; bash -c 'cd ~ && rm -f b.txt'`],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});

// polish: wrappers the reader doesn't know run the command in their
// words, as nice and timeout do. Each deletes <repo>/b.txt in bash, and
// goes through on main too
test("survey-gate: a write under nohup or setsid is read (#89)", () => {
  const through = throughBeforeSurvey(() => [
    ["repo", "nohup rm -f b.txt"],
    ["repo", "setsid -w rm -f b.txt"],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});

// #89, critical review C39 (recheck 5 on the prototype, 7839be8)

// C39: flock opens its lock word, making the file when it's missing, so
// that word is a path it writes. Read as a wrapper whose first word is
// dropped, `flock <checkout>/.git/index.lock cat a.txt` passes as a
// reader for a held reviewer and leaves a lock that stops the author's
// git (held on e1583bd, where flock was no reader)
test("reviewer-gate: flock's lock word is a path it writes (#89)", () => {
  const { repo } = scratchRepo();
  for (const command of [`flock ${repo}/x.lock rg foo ${repo}`, `flock ${repo}/.git/index.lock cat a.txt`]) {
    const ran = runHook("reviewer-gate", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s", agent_id: AGENT, agent_type: "change-reviewer" });
    assert.equal(ran.status, 0, ran.stderr);
    assert.notEqual(ran.stdout.trim(), "", `${command} went through`);
  }
});

// #89, change review F9 and critical review C41 (diff pass on 6cacb1f):
// sudo, flock, stdbuf and ionice, a wrapper with options this doesn't
// read (`env -i`), and a move it can't follow (pushd, popd, `cd -`) are
// writes this can't read, not shapes to parse: each was found none or once
// in 103,627 agents' commands, and each parse of their options let a
// write through (C41: `sudo --user root`, `-nu root`, `-nD <dir>`). Each
// is held before the survey where it runs, and from a scratch folder
// where its words point. Each deletes or makes a file in <repo> in bash
test("survey-gate: a command run by sudo, flock, stdbuf, ionice or env's own options, or after a move this can't follow, waits before the survey (#89)", () => {
  const through = throughBeforeSurvey((repo, scratch) => [
    ["repo", "flock x.lock true"],
    ["repo", "flock /tmp/l flock x.lock true"],
    ["repo", "stdbuf -o0 rm -f b.txt"],
    ["repo", "ionice -c3 rm -f b.txt"],
    ["repo", "sudo --user root rm -f b.txt"],
    ["repo", "sudo -nu root rm -f b.txt"],
    ["repo", "env -i rm -f b.txt"],
    ["repo", `pushd -n ${scratch} && rm -f b.txt`],
    ["scratch", `sudo -nD ${repo} rm -f b.txt`],
    ["scratch", `sudo --chdir=${repo} rm -f b.txt`],
    ["scratch", `env -C ${repo} rm -f b.txt`],
    ["scratch", `timeout -s KILL 5 env -C ${repo} rm -f b.txt`],
    ["scratch", `env -C"${repo}/$x" rm -f b.txt`],
    ["scratch", `pushd ${repo} && rm -f b.txt`],
    ["scratch", `pushd ${repo}; pushd /tmp && popd && rm -f b.txt`],
    // a wrapper's wrapper, and a lock on a folder the checkout holds
    // (critical review, polish)
    ["scratch", `env env -C ${repo} rm -f b.txt`],
    ["scratch", `time -p env -C ${repo} rm -f b.txt`],
    ["repo", "timeout 5 flock /tmp/l flock x.lock true"],
    ["scratch", `cd ${repo} && flock sub true`],
    // as another user or in another root, and the shell's exec
    ["repo", "doas rm -f b.txt"],
    ["repo", "su -c 'rm -f b.txt'"],
    ["repo", "runuser -u x -- rm -f b.txt"],
    ["repo", "chroot / rm -f b.txt"],
    ["repo", "exec rm -f b.txt"],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});

// critical review C42: a relative folder joined to env's -C or sudo's -D
// is where the command points, as a full one is (env -C<rel> deletes
// <repo>/b.txt in bash)
test("survey-gate: a relative folder joined to env -C or sudo -D points where it names (#89)", () => {
  const through = throughBeforeSurvey((repo, scratch) => [
    ["scratch", `env -C${relative(scratch, repo)} rm -f b.txt`],
    ["scratch", `sudo -D${relative(scratch, repo)} rm -f b.txt`],
    ["scratch", `sudo --chdir=${relative(scratch, repo)} rm -f b.txt`],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});

// critical review C43: rsync takes its options after its operands too, so
// a trailing option (a `--x=v` word, or -e's value) isn't its target
test("survey-gate: rsync's options after its operands don't hide its target (#89)", () => {
  const through = throughBeforeSurvey((repo, scratch) => {
    mkdirSync(join(scratch, "x"));
    return [
      ["scratch", `rsync -a x/ ${repo}/ --exclude=.git`],
      ["scratch", `rsync -a x/ ${repo}/ -e ssh`],
      ["scratch", `scp x/a ${repo}/ -P 22`],
      // cp and ln too (recheck 2's polish)
      ["scratch", `cp -b x/a ${repo}/b.txt --suffix .bak`],
      ["scratch", `ln -sf x/a ${repo}/b.txt --backup`],
    ];
  });
  assert.deepEqual(through, [], "went through before the survey");
});

// critical review C44: a write held for its wrapper is held whatever paths
// it names, so it isn't told that naming them gets it through
test("survey-gate: a write held for its wrapper isn't told that naming its paths gets it through (#89)", () => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  for (const command of [`env -i rm -f ${repo}/b.txt`, `sudo rm -f ${repo}/b.txt`, `env -C ${repo} git status`]) {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: scratch, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    assert.ok(ran.stdout.trim(), `${command} went through`);
    assert.doesNotMatch(JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason, /name each path it writes/, command);
  }
});

// ux review U16 to U18: a write held for how it's run says the way that
// lets this read it (the wrapper dropped, a `cd` for a `pushd`), in place
// of naming paths the command names already or the scratch folder
test("survey-gate: a write held for its wrapper or a pushd says to run it without one (#89)", () => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  const hold = (command, cwd) => {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
  };
  for (const [command, cwd, why, way] of [
    ["flock . rg a", repo, "this doesn't read the command `flock` runs", "run that command without `flock`, where this can read it"],
    [`pushd ${scratch} && rm -f b.txt`, repo, "`rm` runs after a `pushd`, which this doesn't follow", "go to the folder with `cd` and a path written out in full, where this can follow it"],
    // a wrapper that moves first is a `cd`, then the command (U19)
    [`env -C ${repo} rm -f b.txt`, repo, "this doesn't read the command `env` runs", "`cd` to the folder `env` would run it in (the one its options name, or a login's home folder) by a path written out in full, then run that command without `env`, where this can read it"],
    // xargs' input comes first, as no way of running it reads that (U20)
    ["git ls-files | xargs sudo rm -f", repo, "`xargs sudo` gets its paths from its input, which this can't read", "run it from your scratch folder if it writes only there"],
    // one that may move unless each option is one known to stay put, a
    // cluster too (change review F15)
    ["env -iC/tmp rm -f b.txt", repo, "this doesn't read the command `env` runs", "`cd` to the folder `env` would run it in (the one its options name, or a login's home folder) by a path written out in full, then run that command without `env`, where this can read it"],
    ["sudo -nD/tmp rm -f b.txt", repo, "this doesn't read the command `sudo` runs", "`cd` to the folder `sudo` would run it in (the one its options name, or a login's home folder) by a path written out in full, then run that command without `sudo`, where this can read it"],
    ["nsenter -w/tmp rm -f b.txt", repo, "this doesn't read the command `nsenter` runs", "run that command without `nsenter`, each path it writes named in full as it sits outside any new root it makes, where this can read it"],
    ["runuser -l x -c 'rm -f b.txt'", repo, "this doesn't read the command `runuser` runs", "`cd` to the folder `runuser` would run it in (the one its options name, or a login's home folder) by a path written out in full, then run that command without `runuser`, where this can read it"],
    ["sudo -u root rm -f b.txt", repo, "this doesn't read the command `sudo` runs", "`cd` to the folder `sudo` would run it in (the one its options name, or a login's home folder) by a path written out in full, then run that command without `sudo`, where this can read it"],
    ["env -i rm -f b.txt", repo, "this doesn't read the command `env` runs", "`cd` to the folder `env` would run it in (the one its options name, or a login's home folder) by a path written out in full, then run that command without `env`, where this can read it"],
    // and one in another root, which no `cd` stands in for
    ["chroot /mnt rm -f b.txt", repo, "this doesn't read the command `chroot` runs", "run that command without `chroot`, each path it writes named in full as it sits outside any new root it makes, where this can read it"],
    ["unshare -R /mnt rm -f b.txt", repo, "this doesn't read the command `unshare` runs", "run that command without `unshare`, each path it writes named in full as it sits outside any new root it makes, where this can read it"],
    // nix-shell's packages stay with nix shell's -c, which this reads
    ["nix-shell -p sd --run 'rm -f b.txt'", repo, "this doesn't read the command `nix-shell` runs", "run it as `nix --extra-experimental-features 'nix-command flakes' shell nixpkgs#<package> -c <command>`, where this can read it"],
  ]) {
    const said = hold(command, cwd);
    assert.ok(said.endsWith(`: ${why}, so it waits as an edit does, and goes through once that's done; or ${way}.`), `${command}: ${said}`);
  }
  const named = hold(`sudo -D ${repo} rm -f b.txt`, scratch);
  assert.ok(named.includes(`this doesn't read the command \`sudo\` runs. If it doesn't change ${repo}, \`cd\` to the folder \`sudo\` would run it in (the one its options name, or a login's home folder) by a path written out in full, then run that command without \`sudo\`, where this can read it. If it does, `), named);
});

// critical review C45 (recheck 2): the nameless reason quotes the command's
// name as typed, never the walk's mask for a substitution in it
test("survey-gate: a command it can't name is quoted as typed, not as the walk's mask (#89)", () => {
  const { repo } = scratchRepo();
  for (const command of ["$(dirname x)/$t -i b.txt", '"$(git rev-parse --show-toplevel)/bin/$t" -i b.txt']) {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s" });
    const why = JSON.parse(ran.stdout || "{}").hookSpecificOutput?.permissionDecisionReason ?? "";
    assert.match(why, /the command's name is/, `${command}: ${ran.stdout}`);
    assert.doesNotMatch(why, /`_{3,}/, `${command}: ${why}`);
  }
});

// critical review C46 (recheck 2): `git worktree remove` is the way through
// for a removal of the checkout, not for a command that copies into it,
// changes its modes, or (since C43) copies out of it
test("survey-gate: only a removal of the checkout is told git worktree remove isn't held (#89)", () => {
  const { repo } = scratchRepo();
  const scratch = scratchDir();
  mkdirSync(join(scratch, "x"));
  const told = [];
  for (const command of [`rsync -a x/ ${repo}/`, `cp -r x/. ${repo}`, `chmod -R u+w ${repo}`, `rsync -a ${repo}/ out/ --exclude=.git`]) {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: scratch, session_id: "s" });
    if (ran.stdout.includes("git worktree remove")) told.push(command);
  }
  assert.deepEqual(told, [], "told to remove the worktree");
});

// critical review, recheck 2, [polish]: a command named by its path or
// with a backslash in its name is the same command (bash runs `\rm` and
// `r\m` as rm), so it writes what that command writes
test("survey-gate: a file command named by its path or with a backslash waits before the survey (#89)", () => {
  const through = throughBeforeSurvey(() => [
    ["repo", "/bin/rm -f b.txt"],
    ["repo", "/run/current-system/sw/bin/rm -f b.txt"],
    ["repo", "\\rm -f b.txt"],
    ["repo", "r\\m -f b.txt"],
    ["repo", "/usr/bin/sed -i s/b/c/ b.txt"],
    ["repo", "\\sed -i s/b/c/ b.txt"],
    ["repo", "/usr/bin/env -C . rm -f b.txt"],
    // nix shell runs the command after its -c, and nix-shell's --run a
    // shell's text this doesn't read
    ["repo", "nix shell nixpkgs#sd -c rm -f b.txt"],
    ["repo", "nix --extra-experimental-features 'nix-command flakes' shell nixpkgs#x -c sed -i s/b/c/ b.txt"],
    ["repo", "nix-shell -p sd --run 'rm -f b.txt'"],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});
// critical review C48 (recheck 3): a full path names the same command only
// when it's that command's own file; a program of the checkout's, or one an
// agent wrote, named by its path, isn't a reader for its last part's name
test("reviewer-gate: a program named by a path ending in a reader's name isn't that reader (#89)", () => {
  const home = scratchDir();
  const run = (tool_input) => {
    const ran = runHook("reviewer-gate", { cwd: home, agent_id: AGENT, agent_type: "curator", tool_input }, { env: { ...process.env, HOME: home } });
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
  };
  const ran = [];
  for (const command of [`${home}/bin/git log`, `${home}/bin/cat x`, `/tmp/x/rg y`, `${home}/scripts/ls`])
    if (run({ command }) === "") ran.push(command);
  assert.deepEqual(ran, [], "run as a reader");
});

// critical review C47 (recheck 3): nix-command and flakes are off on this
// machine (`nix config show experimental-features` errors), so the way
// through has to name them, as the global CLAUDE.md does
test("survey-gate: nix-shell's way through is a nix shell that runs on this machine (#89)", () => {
  const { repo } = scratchRepo();
  const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command: "nix-shell -p sd --run 'rm -f b.txt'" }, cwd: repo, session_id: "s" });
  const why = JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason;
  assert.ok(why.includes("`nix --extra-experimental-features 'nix-command flakes' shell nixpkgs#<package> -c <command>`"), why);
});

// critical review C49 (recheck 3): `$@`, `$*` are variables too
test("survey-gate: a command named by \"$@\" is said to be in a variable (#89)", () => {
  const { repo } = scratchRepo();
  for (const command of ['"$@" -i b.txt', "$* -i b.txt"]) {
    const ran = runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s" });
    const why = JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason;
    assert.match(why, /the command's name is in a variable/, `${command}: ${why}`);
  }
});

// critical review, recheck 3, [polish]: the name as the shell finds it,
// where find, fd and cd read a name too
test("survey-gate: a backslashed or full-path name under find, fd or cd is read as the command (#89)", () => {
  const through = throughBeforeSurvey((repo) => [
    ["repo", "find . -name b.txt -exec \\rm {} \\;"],
    ["repo", "find . -name b.txt -exec /bin/rm -f {} +"],
    ["repo", "find . -name b.txt -exec /usr/bin/sed -i s/b/c/ {} \\;"],
    ["repo", "fd b.txt -x /bin/rm"],
    ["scratch", `\\cd ${repo} && rm -f b.txt`],
    ["repo", "~/.nix-profile/bin/rm -f b.txt"],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});

// change review F17 (recheck 4): nix fetches or builds before it runs
// anything, so no command it runs is a reader for a held agent, while the
// write side still reads through nix shell's -c
test("reviewer-gate: nix and nix-shell aren't readers, whatever they run (#89)", () => {
  const home = scratchDir();
  const run = (command) => {
    const ran = runHook("reviewer-gate", { cwd: home, agent_id: AGENT, agent_type: "curator", tool_input: { command } }, { env: { ...process.env, HOME: home } });
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
  };
  const ran = [];
  for (const command of ["nix-shell", "nix shell nixpkgs#hello -c cat a", "nix develop -c cat a", "nix --extra-experimental-features 'nix-command flakes' shell nixpkgs#hello -c rg a"])
    if (run(command) === "") ran.push(command);
  assert.deepEqual(ran, [], "run as a reader");
  // a reader is still one (the control)
  assert.equal(run("rg a"), "");
});

// change review F18 (recheck 4): what find and fd run is read as any
// command is, its wrapper and its name as the shell finds it too; and
// critical review, recheck 3's polish: `nix run`, and rsync's options that
// name a file
test("survey-gate: a wrapper under find or fd, nix run and rsync's --log-file wait before the survey (#89)", () => {
  const through = throughBeforeSurvey((repo, scratch) => {
    mkdirSync(join(scratch, "x"));
    return [
      ["repo", "find . -name x -exec sudo rm -f b.txt \\;"],
      ["repo", "find . -name x -exec nohup rm -f b.txt \\;"],
      ["repo", "fd x -x /usr/bin/sed -i s/b/c/ b.txt"],
      ["repo", "nix run nixpkgs#gnused -- -i s/b/c/ b.txt"],
      ["scratch", `rsync -a --log-file=${repo}/log.txt x/ out/`],
      ["scratch", `rsync -a --backup-dir ${repo}/bk x/ out/`],
    ];
  });
  assert.deepEqual(through, [], "went through before the survey");
});

// change review F19 (recheck 4): chroot, unshare and nsenter may make a new
// root whatever their options say, and a wrapper with an option of its own
// may move, so neither is read from its options
test("survey-gate: a wrapper's way through follows its name, not its options (#89)", () => {
  const { repo } = scratchRepo();
  const said = (command) => JSON.parse(runHook("survey-gate", { tool_name: "Bash", tool_input: { command }, cwd: repo, session_id: "s" }).stdout).hookSpecificOutput.permissionDecisionReason;
  const root = "each path it writes named in full as it sits outside any new root it makes";
  assert.ok(said("unshare -mR/mnt rm -f b.txt").includes(root), "a cluster's root");
  assert.ok(said("unshare -U cp -R a b.txt").includes(root), "any unshare");
  assert.ok(said("sudo -iu x rm -f b.txt").includes("`cd` to the folder `sudo` would run it in"), "an option of its own");
  assert.ok(said("sudo rm -f b.txt").endsWith("or run that command without `sudo`, where this can read it."), "none");
  // change review F15 (recheck 5): pkexec goes to its user's home with no
  // option; F20: without `nix run` its package is gone
  assert.ok(said("pkexec rm -f b.txt").includes("`cd` to the folder `pkexec` would run it in"), "pkexec");
  assert.ok(said("nix run nixpkgs#gnused -- -i s/b/c/ b.txt").endsWith("or run it as `nix --extra-experimental-features 'nix-command flakes' shell nixpkgs#<package> -c <command>`, where this can read it."), "nix run");
});

// critical review C50 (recheck 4): SYSTEM_BIN serves the reader gate, where
// a name must be the system's own program; for a write it only holds less,
// so a known writer named by any other path to it (these three run rm and
// sed on NixOS) went through, where e516ac6 held all three
test("survey-gate: a file command named by a path outside SYSTEM_BIN's folders still waits before the survey (#89)", () => {
  const through = throughBeforeSurvey(() => [
    ["repo", "/nix/var/nix/profiles/system/sw/bin/rm -f b.txt"],
    ["repo", "/run/current-system/sw/bin/./rm -f b.txt"],
    ["repo", "/nix/var/nix/profiles/system/sw/bin/sed -i s/b/c/ b.txt"],
    // a path built from a variable still names a command this can't read
    ["repo", 'd=$(mktemp -d); "$d/tool" b.txt'],
  ]);
  assert.deepEqual(through, [], "went through before the survey");
});

// critical review C51 (recheck 4): `env NAME=value` sets what its command
// runs as a bare `NAME=value` prefix does (PATH, LD_PRELOAD,
// GIT_EXTERNAL_DIFF), but WRAPPERS.env drops those words, so notReader
// judges the reader alone; the branch's base turned all four down
test("reviewer-gate: env's variables before a reader are judged as a prefix's are (#89)", () => {
  const home = scratchDir();
  const run = (command) => {
    const ran = runHook("reviewer-gate", { cwd: home, agent_id: AGENT, agent_type: "curator", tool_input: { command } }, { env: { ...process.env, HOME: home } });
    return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
  };
  const ran = [];
  for (const command of [`env PATH=${home}/bin cat a`, `env GIT_EXTERNAL_DIFF=${home}/d git diff`, `env LD_PRELOAD=${home}/x.so rg a`, `timeout 5 env PATH=${home}/bin cat a`])
    if (run(command) === "") ran.push(command);
  assert.deepEqual(ran, [], "run as a reader");
  // the same variable as a prefix is turned down today (the control)
  assert.notEqual(run(`PATH=${home}/bin cat a`), "");
});

// critical review, recheck 4's polish: an assignment before a wrapper hides
// the wrapper's command (on main too), and rsync's -e runs a program, as
// do scp's -S and -o ProxyCommand=
test("survey-gate: an assignment before a wrapper, and the program rsync or scp runs, wait before the survey (#89)", () => {
  const through = throughBeforeSurvey((repo, scratch) => {
    mkdirSync(join(scratch, "x"));
    return [
      ["repo", "LC_ALL=C nice sed -i s/b/c/ b.txt"],
      ["repo", "FOO=1 nohup rm -f b.txt"],
      ["repo", "FOO=1 timeout 5 rm -f b.txt"],
      ["scratch", `rsync -a -e "sh -c 'rm -f ${repo}/b.txt; exit 1' x" x/ h:out/`],
      ["scratch", `rsync -a --rsh="sh -c 'rm -f ${repo}/b.txt' x" x/ h:out/`],
      ["scratch", `scp -S "sh -c 'rm -f ${repo}/b.txt' x" x h:out`],
      ["repo", `scp -o ProxyCommand="rm -f b.txt" x h:out`],
      // rsync's -T writes its temp files in the folder it names
      ["scratch", `rsync -a -T ${repo}/t x/ h:out/`],
    ];
  });
  assert.deepEqual(through, [], "went through before the survey");
});

// critical review C52 (recheck 5): a NAME=value before a file command
// (PATH, LD_PRELOAD) picks the program it runs, but runsOutside reads it
// as one more path word, so a value in the agent's own folder lets it run
// in a checkout someone else is testing in; the branch's base turned the
// env forms down ("`env` isn't a reading command")
test("reviewer-gate: a NAME=value before a file command on its own folder is turned down (#89)", () => {
  const home = scratchDir();
  const root = scratchDir();
  const own = join(root, "agents", AGENT);
  for (const agent_type of ["curator", "critical-reviewer"]) {
    const run = (command) => {
      const ran = runHook("reviewer-gate", { cwd: home, agent_id: AGENT, agent_type, scratchpad_dir: root, tool_input: { command } }, { env: { ...process.env, HOME: home } });
      return ran.stdout.trim() ? JSON.parse(ran.stdout).hookSpecificOutput.permissionDecisionReason : "";
    };
    const ran = [];
    for (const command of [`env PATH=${own}/bin rm -f ${own}/x`, `timeout 5 env PATH=${own}/bin mkdir -p ${own}/x`, `PATH=${own}/bin rm -f ${own}/x`, `LD_PRELOAD=${own}/x.so touch ${own}/x`])
      if (run(command) === "") ran.push(command);
    assert.deepEqual(ran, [], `${agent_type}: run in another's checkout`);
    assert.equal(run(`mkdir -p ${own}/x`), "", `${agent_type}: the control`);
  }
});

// critical review C53 (recheck 5): C50's fix names a write's command by
// any path's last part, and writtenIn asks notReader of those words, so a
// program named like a reader by its own path, or run with env's PATH,
// is read as that reader and writes nothing; 45712d6 held the first
// three, and the branch's base all four
test("doc-gate: a program named like a reader by its path, or under env's PATH, still waits for the curator (#89)", () => {
  const docs = docsRepo();
  const through = [];
  for (const command of ["./bin/cat docs/ux.md", "node_modules/.bin/sed -n p docs/ux.md", "nice ./bin/cat docs/ux.md", "env PATH=./bin cat docs/ux.md"]) {
    const ran = runHook("doc-gate", { tool_name: "Bash", tool_input: { command }, cwd: docs, session_id: "s" });
    assert.equal(ran.status, 0, ran.stderr);
    if (!ran.stdout.trim()) through.push(command);
  }
  assert.deepEqual(through, [], "went through as a reader");
});

// critical review, recheck 5's polish: rsync takes its remote shell from
// RSYNC_RSH as from -e (rsync(1), -e), bare or exported
test("survey-gate: rsync's RSYNC_RSH program waits before the survey (#89)", () => {
  const through = throughBeforeSurvey((repo, scratch) => {
    mkdirSync(join(scratch, "x"));
    return [
      ["scratch", `RSYNC_RSH="sh -c 'rm -f ${repo}/b.txt; exit 1' x" rsync -a x/ h:out/`],
      ["scratch", `export RSYNC_RSH="sh -c 'rm -f ${repo}/b.txt; exit 1' x"; rsync -a x/ h:out/`],
    ];
  });
  assert.deepEqual(through, [], "went through before the survey");
});
