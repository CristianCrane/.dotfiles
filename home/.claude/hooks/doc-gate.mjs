// In a repo with a docs map (docs.mjs), only the `doc-curator` agent writes
// its docs (.dotfiles#61 Q12): any other agent, and the main session,
// leaves a note instead, which the curator turns into the doc's change
// before the PR leaves draft. So the docs every agent reads stay short and
// each fact sits in one place.
//
// It turns down, for everyone but the doc-curator:
// - an edit tool's write of a doc (Write, Edit, MultiEdit, NotebookEdit)
// - a shell command (Bash, Monitor) with a simple command that names a doc
//   and doesn't only read (readers.mjs's pathsOf and notReader): `sed -i`,
//   `cp x docs/a.md` (cp by its target alone, so copying a doc out reads
//   it), `mv`, `tee`, `rm`, `git checkout -- docs/a.md`, a glob that
//   matches a doc, a folder whose tracked files are all docs
// - a redirect that writes a doc (`>`, `>>`, `>|`, `<>`), a heredoc's
//   included
// - an interpreter's own program (its words and the heredoc it reads) that
//   writes a doc, judged by what it writes, not by a doc's name in its text
//   (readers.mjs's programWrites): a write call aimed at a doc in node,
//   python, perl, ruby or php, a command it runs (exec, system, backticks)
//   or a shell's -c, stdin or eval, read again as a shell command; a sed or
//   awk program that writes, an editor's, naming one. So a script that
//   writes a survey quoting a doc's name, a commit message, a PR body or an
//   issue comment goes through (2026-11-30, L194: seven false alarms). Its
//   turn-down says a script this misreads runs under node's --permission,
//   which goes through as a reader.
// - a write whose paths it can't read (readers.mjs's writtenBy, kind
//   "unread": `rg -l x | xargs sed -i …`, `rm "$x"`, a loop's, find's
//   -exec or -delete, one after a `cd` it can't follow) run in a checkout
//   with a docs map: it may write a doc, so it waits for its paths to be
//   named (#89)
// What it can't hold, which the PR's change review catches (a doc commit
// without the curator's trailer: the change-reviewer's hunt 12): a command
// that names no doc and writes what it names (`git checkout main -- .`, a
// script file that writes docs, a path a program's code builds, a
// formatter run on the repo), and any command that fails here, which goes
// through (lib's hook()).
//
// Cost: one node start per Bash, Monitor and edit call. With no docs map
// in the call's checkout and no path outside it in the command, it ends
// after one `git rev-parse`. Measured on its branch (2026-11-26, the median
// of 31 calls, load ~6 with the hooks suite running beside it): a hook that
// only reads its input took 56 ms; this one 80 ms with no map, 81 ms for
// `git status` in a checkout with one, 93 ms for a five-command chain, and
// 103 ms turning down a `sed -i` of a doc. So ~25 to 45 ms a call more than
// any hook's start.
import { statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { docAt, docsIn, globRe, mapAt, MAP, topAt } from "./docs.mjs";
import { cwdFor, deny, git, hook, stateFile, step, workOf } from "./lib.mjs";
import { FROM_SCRATCH, namePaths, writtenBy } from "./readers.mjs";

const CURATOR = "doc-curator";

// the doc a path names, as { top, rel }: a doc, a folder whose tracked
// files are all docs (its checkout's top aside), or a glob matching a doc;
// null for any other
const docNamed = ({ path, glob }) => {
  if (glob) {
    const top = topAt(statDir(path));
    if (!top || !mapAt(top)) return null;
    const test = globRe(relative(top, path));
    const rel = docsIn(top).find((one) => test.test(one));
    return rel ? { top, rel } : null;
  }
  const doc = docAt(path);
  if (doc) return doc;
  if (!isDir(path)) return null;
  const top = topAt(path);
  if (!top || top === path || !mapAt(top)) return null;
  const rel = relative(top, path);
  if (rel.startsWith("..")) return null;
  const docs = docsIn(top);
  return docs.some((file) => file.startsWith(`${rel}/`)) && !trackedOutside(top, rel, docs) ? { top, rel: `${rel}/` } : null;
};

const isDir = (path) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

// the nearest folder that exists
const statDir = (path) => {
  while (!isDir(path)) path = resolve(path, "..");
  return path;
};

// whether a folder holds a tracked file that's no doc
const trackedOutside = (top, rel, docs) => {
  const set = new Set(docs);
  return lsFiles(top, rel).some((file) => !set.has(file));
};

const lsFiles = (top, rel) => {
  try {
    return git(top, "ls-files", "-z", "--", rel).split("\0").filter(Boolean);
  } catch {
    return [];
  }
};

// how a written path is written, for the turn-down
const HOW = {
  redirect: (one) => `\`${one.raw}\` writes it`,
  words: (one) => `\`${one.name || one.words[0]}\` doesn't only read`,
  program: (one) => `\`${one.name}\`'s program writes it`,
};

// the doc a shell command writes, as { top, rel, how, program }; else
// the first write it can't read (writtenBy's kind "unread") run in, or
// pointing at, a checkout with a docs map, as { top, unread }; or null. A path this
// fails to judge is no doc, as before
const docWritten = (command, cwd) => {
  const unread = [];
  for (const one of writtenBy(command, cwd)) {
    if (one.kind === "unread") {
      unread.push(one);
      continue;
    }
    let doc;
    try {
      doc = docNamed(one);
    } catch {
      continue;
    }
    if (!doc) continue;
    const how = one.via.reduceRight((inner, name) => `\`${name}\` runs a command that writes it: ${inner}`, HOW[one.kind](one));
    return { ...doc, how, program: one.kind === "program" || one.via.length > 0 };
  }
  for (const one of unread)
    for (const dir of new Set([one.dir, ...one.dirs])) {
      const top = topAt(statDir(dir));
      if (top && mapAt(top)) return { top, unread: { ...one, pointed: dir !== one.dir } };
    }
  return null;
};

// where a doc's note goes
const notesFor = (top, input) => {
  const work = workOf(top, input);
  return work ? stateFile(top, "doc-notes", work.key) : `the branch's claude/doc-notes-<branch>.md in the git dir`;
};

// where a doc's change goes instead, and what it holds
const noteIn = (top, input) => `in ${notesFor(top, input)}, as ${step("Build")} says (the fact in one sentence, its evidence, its kind and its doc); the doc-curator writes it before the PR leaves draft`;

// a doc's turn-down: where the note goes instead
const turnDown = (rel, how, top, input, program) =>
  deny(
    `${rel} is a doc (${how}): in this repo only the doc-curator agent writes docs, each fact in its one home (${MAP}).${program ? " A script misread here, one that only reads the doc, runs as `node --permission --allow-fs-read='*'`, which goes through; one that writes it:" : ""} Leave a note instead, ${noteIn(top, input)}.`,
  );

// a write this can't read, in a checkout with a docs map: it may write a
// doc, so it waits for the paths to be named (#89)
const unreadDown = (top, unread, input) =>
  deny(
    `This command is turned down: it may write files in ${top}, and this can't tell which: ${unread.why}. In this repo only the doc-curator agent writes docs (${MAP}), so ${namePaths(unread)}${unread.pointed ? "" : `, or ${FROM_SCRATCH}`}. A doc among them takes a note instead, ${noteIn(top, input)}.`,
  );

hook((input) => {
  if (input.agent_type === CURATOR) return;
  const { file_path, notebook_path, command } = input.tool_input ?? {};
  const path = file_path ?? notebook_path;
  if (path) {
    const doc = docAt(resolve(input.cwd ?? "/", path));
    return doc && turnDown(doc.rel, "an edit of it", doc.top, input);
  }
  if (typeof command !== "string") return;
  // the cheap way out: no map where it runs, and no path elsewhere
  const top = topAt(statDir(cwdFor(input)));
  if (!(top && mapAt(top)) && !/(?:^|[\s=:'"(<>])(?:\/|~|\.\.)/.test(command)) return;
  const found = docWritten(command, input.cwd);
  if (found?.unread) return unreadDown(found.top, found.unread, input);
  return found && turnDown(found.rel, found.how, found.top, input, found.program);
});
