// Edits in a git checkout wait for the survey (the `change` skill) and
// what follows it before code: the edit is turned down until each wait
// lib's beforeEdit lists is done (its comment names them, in order), or
// the survey is a dictated one that holds with this edit made (lib's
// dictatedHolds).
// On main in a checkout whose origin is on GitHub, every edit of a file
// git doesn't ignore is turned down: a change there reaches main by PR, so
// it starts on a branch (lib's beforeEdit). Edits outside a checkout, inside the git dir (where
// those files live) and on a detached HEAD or a prototype branch (lib's
// prototypeBranch) go through, but for a review file, which only its
// reviewer writes: its header holds the passes agent-gate counts and the
// file count the build's size cap reads (lib's passOf).
// A shell command's writes wait the same way (L249: a builder's `cp` and
// `sed -i` while its edits were held, 2026-12-04): each path readers'
// editsBy reads it surely writes, in a checkout, outside its git dir and
// not ignored, goes through beforeEdit. The scratch folder is in no
// checkout. A write whose paths editsBy can't tell (a path in a variable
// it can't resolve, a loop's, xargs', find's or fd's, one after a `cd` it
// can't follow: kind "unread") waits too, in the checkout it runs in, as
// an edit there with no path would (#89). A path a program builds, and a
// word another command only names, stay change-check's nudge.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, relative } from "node:path";
import { beforeEdit, cwdFor, deny, hook, ignored, inGitDir, nearest, reviewFiles, step, topOf, workOf } from "./lib.mjs";
import { docAt, mapAt, MAP, noteIn } from "./docs.mjs";
import { editsBy, FROM_SCRATCH, namePaths, rerun } from "./readers.mjs";

// the file's text once this edit is made: Write's content, or Edit's and
// MultiEdit's replacements applied to the file as it is
const after = (path, { content, old_string, new_string, replace_all, edits }) => {
  if (content !== undefined) return content;
  let text = existsSync(path) ? readFileSync(path, "utf8") : "";
  for (const one of edits ?? [{ old_string, new_string, replace_all }])
    text = one.replace_all ? text.split(one.old_string).join(one.new_string) : text.replace(one.old_string, () => one.new_string);
  return text;
};

// why a write this can't read (editsBy's kind "unread") is turned down, if
// it is: one run in a checkout, not in its git dir or a folder it ignores,
// waits as an edit there with no path would (#89: "if its too convoluted
// to parse it shouldnt be let through", the user, 2026-12-07). Outside a
// checkout it goes through; any error once in one holds it
const unreadHeld = (one, input) => {
  const at = nearest(one.dir);
  let top;
  try {
    top = topOf(at);
  } catch {
    return null;
  }
  const where = `It may write files in ${top}, and this can't tell which: ${one.why}`;
  // run from elsewhere already, or pointed into this checkout by a path of
  // its own, it isn't helped by running from scratch (ux review U13); one
  // held for how it's run is let through by running it another way (U16
  // to U18)
  const into = (dir) => dir === top || dir.startsWith(`${top}/`);
  const scratch = rerun(one) ? namePaths(one) : one.pointed || one.own.some(into) ? "" : FROM_SCRATCH;
  // in a checkout with a docs map, doc-gate turns the command down even once
  // the survey's done, so the way through there is to name its paths
  const mapped = mapAt(top);
  try {
    if (inGitDir(at, at + "/") || ignored(at, at)) return null;
    const work = workOf(at, input);
    if (!work) return null;
    const { missing, branchFirst, dictated } = beforeEdit(at, work, input, { path: null, why: one.why });
    if (!missing) return null;
    // held only because the command names the checkout, not where its
    // write points (critical review C33): it may only read there, so naming its paths comes first, and
    // the checkout's own hold is for a command that does change it
    if (one.named) return deny(`This command is turned down: it names ${top}, and this can't tell what it writes: ${one.why}. If it doesn't change ${top}, ${namePaths(one)}. If it does, ${missing}${mapped ? `; and a doc there takes a note even then, as only the doc-curator writes docs in this repo (${MAP}): leave it ${noteIn(top, input)}` : ""}.`);
    // the hold that blocks whatever the command names comes first, then
    // why this one is held, then the way through
    if (branchFirst) return deny(`This command is turned down: ${missing}. ${where}${scratch && `; ${scratch}`}.`);
    if (dictated) return deny(`Before this command, ${missing}.`);
    if (mapped) return deny(`Before this command, ${missing}. ${where}, so it waits as an edit does, and in this repo, where only the doc-curator writes docs (${MAP}), that's not enough: ${namePaths(one)}${scratch && !rerun(one) ? `, or ${scratch}` : ""}.`);
    return deny(`Before this command, ${missing}. ${where}, so it waits as an edit does, and goes through once that's done${scratch && `; or ${scratch}`}.`);
  } catch (error) {
    return deny(`This command is turned down: checking the checkout it runs in failed (${error.message.split("\n")[0]}). ${where}: ${namePaths(one)}${rerun(one) ? "" : `, or ${FROM_SCRATCH}`}.`);
  }
};

// why a shell command is turned down, if it is: the first path it writes
// that an edit there would wait on, or the first write it can't read
const shellHeld = (command, input) => {
  const seen = new Set();
  for (const one of editsBy(command, input.cwd)) {
    if (one.kind === "unread") {
      // judged where it runs, and where its words point (critical review C15)
      for (const dir of new Set([one.dir, ...one.dirs])) {
        const held = unreadHeld({ ...one, dir, pointed: dir !== one.dir, named: dir !== one.dir && one.named.includes(dir), own: one.dirs.filter((at) => !one.named.includes(at)) }, input);
        if (held) return held;
      }
      continue;
    }
    if (seen.has(one.path)) continue;
    seen.add(one.path);
    const at = nearest(one.path);
    const dir = statSync(at).isDirectory() ? at : dirname(at);
    let work, top;
    try {
      if (inGitDir(dir, one.path) || ignored(dir, one.path)) continue;
      top = topOf(dir);
      work = workOf(dir, input);
    } catch {
      continue;
    }
    if (!work) continue;
    const { missing, branchFirst, dictated } = beforeEdit(dir, work, input, { path: one.path });
    if (!missing) continue;
    const how = one.kind === "redirect" ? `\`${one.raw}\`` : one.kind === "program" ? `\`${one.shown}\`'s program` : `\`${one.shown}\``;
    const what = `writes ${relative(top, one.path) || "the checkout itself"} (${how})`;
    if (branchFirst) return deny(`This command is turned down: it ${what}, and ${missing}.`);
    if (dictated) return deny(`Before this command, which ${what}, ${missing}.`);
    // a doc, in a checkout with a docs map, takes a note even once the
    // survey's done, so the note is what this says (ux review U14)
    if (docAt(one.path)) return deny(`This command is turned down: it ${what}, a doc, which in this repo only the doc-curator agent writes (${MAP}). Leave a note instead, ${noteIn(top, input)}.`);
    // the checkout itself removed is most often a worktree, which git
    // removes without a survey, so that way through comes first (ux review
    // U15, U21); a copy into it or a mode change isn't one (critical review
    // C46)
    if (one.path === top && one.kind === "words" && /^rm(?:dir)?$/.test(one.name)) return deny(`This command is turned down: it ${what}. If it's a worktree you're done with, \`git worktree remove ${top}\` isn't held. Otherwise ${missing}; a shell write waits as an edit does.`);
    return deny(`Before this command, which ${what}, ${missing}. A shell write waits as an edit does; it goes through once that's written, and a command that writes nothing in the checkout (a test run, \`git add\`, your scratch folder) isn't held.`);
  }
};

hook((input) => {
  const command = input.tool_input?.command;
  if (typeof command === "string") return shellHeld(command, input);
  const path = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (!path) return;
  const cwd = cwdFor(input);
  if (inGitDir(cwd, path)) {
    if (reviewFiles(path).length && !/-reviewer$/.test(input.agent_type ?? ""))
      return deny(`${path} is a reviewer's file: only its reviewer writes it. Give your case against a finding in the prompt of that reviewer's next pass, or, with none owed, to the user, whose ruling closes it, as ${step("Review")} says.`);
    return;
  }
  const work = workOf(cwd, input);
  if (!work) return;

  // a notebook's edit has no text to read: its path alone counts it in the change
  const pending = { path, content: input.tool_input.file_path ? after(path, input.tool_input) : undefined };
  const { missing, branchFirst } = beforeEdit(cwd, work, input, pending);
  if (branchFirst) return deny(`This edit is turned down: ${missing}.`);
  if (missing) return deny(`Before this edit, ${missing}. The edit goes through once that's written.`);
});
