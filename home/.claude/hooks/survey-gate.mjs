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
// checkout. What editsBy can't read (a path in a variable it can't
// resolve, one a program builds, a word another command only names) stays
// change-check's nudge.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, relative } from "node:path";
import { beforeEdit, cwdFor, deny, hook, ignored, inGitDir, reviewFiles, step, topOf, workOf } from "./lib.mjs";
import { editsBy } from "./readers.mjs";

// the file's text once this edit is made: Write's content, or Edit's and
// MultiEdit's replacements applied to the file as it is
const after = (path, { content, old_string, new_string, replace_all, edits }) => {
  if (content !== undefined) return content;
  let text = existsSync(path) ? readFileSync(path, "utf8") : "";
  for (const one of edits ?? [{ old_string, new_string, replace_all }])
    text = one.replace_all ? text.split(one.old_string).join(one.new_string) : text.replace(one.old_string, () => one.new_string);
  return text;
};

// why a shell command is turned down, if it is: the first path it writes
// that an edit there would wait on
const shellHeld = (command, input) => {
  const seen = new Set();
  for (const one of editsBy(command, input.cwd)) {
    if (seen.has(one.path)) continue;
    seen.add(one.path);
    let at = one.path;
    while (!existsSync(at)) at = dirname(at);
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
    const { missing, branchFirst } = beforeEdit(dir, work, input, { path: one.path });
    if (!missing) continue;
    const how = one.kind === "redirect" ? `\`${one.raw}\`` : one.kind === "program" ? `\`${one.name}\`'s program` : `\`${one.name}\``;
    const what = `writes ${relative(top, one.path)} (${how})`;
    if (branchFirst) return deny(`This command is turned down: it ${what}, and ${missing}.`);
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
