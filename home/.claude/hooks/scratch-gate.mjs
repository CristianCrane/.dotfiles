// Each subagent keeps its scratch files in a folder of its own,
// `<scratchpad>/agents/<agent_id>`. Claude Code gives every agent of a
// session the session's one scratchpad, so agents running at once wrote
// the same names there (test-change.log, check.log), and one nearly cited
// another branch's test run as its own (CristianCrane/.dotfiles#14, #18).
//
// SubagentStart makes the folder and names it to the agent. PreToolUse
// turns down a subagent's write to a path in the scratchpad outside its
// folder, and any command or Monitor that names such a path and doesn't
// only read (readers.mjs's notReading, the reading commands reviewer-gate
// holds a reviewer to): a command that writes names the scratchpad one way,
// by the agent's own folder (lib's header says why). A read of a parent's
// file or another agent's log goes through, by the Read tool or a command
// (L214: every reviewer's first read of a builder's checkout, kept in the
// builder's folder, was turned down; signals dd554ba9, 04f44cc7).
// The main session's calls carry no agent_id and go through.
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { context, deny, hook, inside, ownScratch } from "./lib.mjs";
import { notReading } from "./readers.mjs";

// the scratchpad's path in a command, up to a character that ends a word
const mentions = (command, root) =>
  command.match(new RegExp(`${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\s'"\`;&|()<>]*`, "g")) ?? [];

hook((input) => {
  const own = ownScratch(input);
  if (!own) return;
  const root = input.scratchpad_dir;
  mkdirSync(own, { recursive: true });
  const route = `A file elsewhere in the scratchpad (one your caller left, another agent's log) you may read, with the Read tool or a command that only reads (cat, rg, sed -n …); write only in your folder.`;

  if (input.hook_event_name === "SubagentStart")
    return context(
      "SubagentStart",
      `Your own scratch folder is ${own}. Keep every scratch file there (logs, scripts, drafts, checkouts), never elsewhere in the scratchpad: the other agents of this session share it, so a file there of the same name can be theirs. A hook turns down writes in the scratchpad outside this folder, and commands that name a path there unless they only read. ${route}`,
    );

  const { file_path, notebook_path, command } = input.tool_input ?? {};
  const path = file_path ?? notebook_path;
  const named = path ? [path] : command ? mentions(command, root) : [];
  const stray = named.map((found) => resolve(found)).find((found) => inside(found, root) && !inside(found, own));
  if (!stray) return;
  let reads = false;
  try {
    reads = !path && notReading(command) === null;
  } catch {}
  if (!reads)
    return deny(
      `${stray} is in the scratchpad, outside this agent's own scratch folder, ${own}. The other agents of this session share the scratchpad, so a file there can be theirs: keep your scratch files in your folder, and name it in commands (\`S=${own}\`). ${route}`,
    );
});
