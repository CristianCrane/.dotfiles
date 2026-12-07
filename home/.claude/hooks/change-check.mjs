// After each edit, points out once per commit what the survey gate would
// have turned down (lib's beforeEdit, whose comment names each wait), for
// a change a Bash edit slipped past it: survey-gate holds each write
// readers' editsBy reads, and each it can't (L249, #89), so this is for
// what it doesn't (a path a program builds, a build step's output). A
// nudge, never a block. A detached HEAD or a prototype branch (lib's
// prototypeBranch) is never counted.
//
// After a Bash call, it also says when a script rewrote a tracked file the
// branch changes (L229): a program's own write (readers.mjs's writtenBy,
// kind "program", node's writeFileSync from a heredoc among them), or
// `sed -i` / `perl -i` on it, or an in-place edit whose files it can't
// name (writtenBy's kind "unread": `xargs sed -i`, a loop's, find's
// -exec; once per HEAD, #89). Read its diff now, and use Edit next time
// (the `change` skill's Build, "Edit through Edit, read first"): on
// .dotfiles#78 a script's replace hit what matched, not what was meant,
// and #78's hand count was 59 such rewrites a week. Louder when a
// `.replace(` call's replacement holds a `$` pattern (`$&`, `` $` ``,
// `$'`, `$1`), which JS reads as the match or around it. Told once per
// file per HEAD. It runs after the call, as a PreToolUse hook's context
// lands beside the result too (probed 2026-12-04, L229). Its end (L229):
// the week to 2026-12-18 (.dotfiles#84) is counted as #78's was, by hand from its process
// reviews (script edits that hit what they shouldn't: 59 among ~993 script
// edits in #78's week), and if that hasn't fallen, it goes. Its own
// firings count rewrites, not misses, so they sit beside that count, not
// in place of it, read from hook results only:
// `rg -c '"hookName":"PostToolUse:Bash".*A script rewrote '` over the
// week's transcripts (the words alone match wherever they're read: this
// file, its test, a review; round 1 F9b).
import { readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { base, beforeEdit, changedFiles, context, cwdFor, git, hook, lines, stateFile, step, topOf, workOf } from "./lib.mjs";
import { editsInPlace, inPlace, writtenBy } from "./readers.mjs";

const say = (text) => ({
  systemMessage: text.split(". ")[0] + ".",
  ...context("PostToolUse", text),
});

// a `.replace(` / `.replaceAll(` whose replacement string holds a pattern
// JS expands
const DOLLAR_REPLACE = /\.replace(?:All)?\s*\(\s*(?:\/(?:\\.|[^/\\\n])+\/[a-z]*|(['"`])(?:\\.|(?!\1)[^\\])*\1)\s*,\s*(['"`])(?:\\.|(?!\2)[^\\])*?\$[&`'\d<$](?:\\.|(?!\2)[^\\])*\2/;

// the tracked files the branch changes that `command` rewrote by script,
// from the top of the checkout
const scripted = (command, cwd, top) => {
  let tracked;
  try {
    tracked = new Set(lines(git(top, "diff", "--no-relative", "--name-only", base(top))));
  } catch {
    return [];
  }
  const found = new Set();
  for (const one of writtenBy(command, cwd)) {
    if (one.glob) continue;
    if (one.kind !== "program" && !(one.kind === "words" && inPlace(one.name, one.words))) continue;
    const rel = relative(top, one.path);
    if (tracked.has(rel)) found.add(rel);
  }
  return [...found];
};

hook((input) => {
  const cwd = cwdFor(input);
  const work = workOf(cwd, input);
  if (!work) return;
  const { branch } = work;

  const { missing } = beforeEdit(cwd, work, input);
  const files = changedFiles(cwd);
  if (files.size === 0) return;

  // per worktree: what this work was already told
  const marker = stateFile(cwd, "change-check", work.key);
  let told = { unsurveyedAt: null, unreadAt: null, scripted: { head: null, files: [] } };
  try {
    told = { ...told, ...JSON.parse(readFileSync(marker, "utf8")) };
  } catch {}

  const head = git(cwd, "rev-parse", "HEAD");
  if (missing && told.unsurveyedAt !== head) {
    writeFileSync(marker, JSON.stringify({ ...told, unsurveyedAt: head }));
    return say(
      `Branch ${branch} changes ${files.size} files, but ${missing}. Do that now, before going on.`,
    );
  }

  const command = input.tool_input?.command;
  if (typeof command !== "string") return;
  // an in-place edit whose files this can't name (#89): once per HEAD
  const unread = told.unreadAt === head ? null : [...writtenBy(command, input.cwd ?? cwd)].find((one) => one.kind === "unread" && editsInPlace(one.words));
  if (unread) {
    writeFileSync(marker, JSON.stringify({ ...told, unreadAt: head }));
    return say(
      `A command edited files in place that this can't name: read its diff now (\`git diff\`) before the next step, as an edit by pattern hits what matches, not what you meant. This can't name them as ${unread.why}; next time, change them with Edit (${step("Build")}, "Edit through Edit, read first").`,
    );
  }
  const already = told.scripted.head === head ? told.scripted.files : [];
  const fresh = scripted(command, input.cwd ?? cwd, topOf(cwd)).filter((file) => !already.includes(file));
  if (!fresh.length) return;
  writeFileSync(marker, JSON.stringify({ ...told, scripted: { head, files: [...already, ...fresh] } }));
  const named = fresh.map((file) => `\`${file}\``).join(", ");
  const dollar = DOLLAR_REPLACE.test(command)
    ? " Its `.replace(` puts a `$` pattern in the replacement, which JS reads as the match (`$&`) or the text around it (`` $` ``, `$'`), not a `$`: check those lines first."
    : "";
  return say(
    `A script rewrote ${named}, which hits what matches, not what you meant. Read its diff now (\`git diff -- ${fresh.join(" ")}\`) before the next step, and change it with Edit next time (${step("Build")}, "Edit through Edit, read first").${dollar}`,
  );
});
