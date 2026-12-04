// After a compaction, tells whoever is working (an agent or the main
// session) which skills it loaded came back cut short or not at all, and
// which skill step file to read again. Claude Code re-attaches the skills a
// conversation invoked, each cut at 20,000 characters (the vendor's 5,000
// tokens: https://code.claude.com/docs/en/skills.md), so the `change` and
// `ui` skills came back cut; and up to 2026-12-04, 213 of 535 agents'
// compactions with a skill loaded brought back none, cause unknown (3 of 59
// in the main session; steps.mjs's restoresOf over every transcript on
// disk). Then the work went on from the summary's memory of the skill. A
// step file it read (the `change` skill's survey.md, review.md, …) comes
// back as a file when Claude Code picks it, else only in the summary.
//
// From SessionStart (matcher compact), in the main session and in agents,
// whose input carries `agent_id` there. Silent when every skill came back
// whole and no step file is missing. When this compaction's rows aren't on
// disk yet, it names what was loaded and asks for what isn't whole.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { context, hook } from "./lib.mjs";
import { agentTranscript, restoresOf, SKILL_CUT } from "./steps.mjs";

// only the lines restoresOf can use are parsed: a builder's transcript runs to 77 MB
const KEEP = /"name":"(?:Skill|Read)"|"subtype":"compact_boundary"|"invoked_skills"|"type":"file"|<command-name>/;
const BOUNDARY = '"subtype":"compact_boundary"';

// "a", "a and b", "a, b and c"
const list = (items) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
const named = (names) => `the ${list(names.map((name) => `\`${name}\``))} skill${names.length > 1 ? "s" : ""}`;
const shown = (path) => (path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path);

// the last compaction's restore; when its rows aren't written yet (none, or
// a call already follows the last), one for a boundary at the end
const lastRestore = (text) => {
  const lines = text.split("\n");
  const at = lines.findLastIndex((line) => line.includes(BOUNDARY));
  const pending = at < 0 || lines.slice(at + 1).some((line) => line.includes('"type":"tool_use"'));
  const rows = [];
  for (const line of lines)
    if (KEEP.test(line))
      try {
        rows.push(JSON.parse(line));
      } catch {}
  if (pending) rows.push({ type: "system", subtype: "compact_boundary" });
  return restoresOf(rows).at(-1);
};

// the words for Claude, or null when there's nothing to put right
const words = ({ invoked, lost, steps }) => {
  const said = [];
  const files = [...steps.values()].map(shown);
  if (lost) {
    const cut = lost.filter(({ how }) => how === "cut").map(({ name }) => name);
    const gone = lost.filter(({ how }) => how === "gone").map(({ name }) => name);
    const parts = [gone.length && `not ${named(gone)}`, cut.length && `${named(cut)} cut short`].filter(Boolean);
    if (parts.length)
      said.push(
        `This compaction brought back ${parts.join(", and ")}. Invoke ${lost.length > 1 ? "each" : "it"} again with the Skill tool before your next step, so you work from the whole of ${lost.length > 1 ? "each" : "it"}.`,
      );
    if (files.length)
      said.push(`Read ${list(files)} again${said.length ? " too" : ""}: you were working from ${files.length > 1 ? "them" : "it"}, and the compaction kept only its summary.`);
  } else {
    if (invoked.length)
      said.push(
        `Before this compaction you loaded ${named(invoked)}. If ${invoked.length > 1 ? "one" : "it"} isn't whole in your context now (missing, or ending "[... ${SKILL_CUT}"), invoke it again with the Skill tool before your next step.`,
      );
    if (files.length) said.push(`You were working from ${list(files)}: read ${files.length > 1 ? "each" : "it"} again unless it's whole in your context.`);
  }
  return said.length ? said.join(" ") : null;
};

hook((input) => {
  if (!input.transcript_path) return;
  const path = input.agent_id && !input.transcript_path.includes("/subagents/") ? agentTranscript(input.transcript_path, input.agent_id) : input.transcript_path;
  const restore = lastRestore(readFileSync(path, "utf8"));
  const said = restore && words(restore);
  return said && context("SessionStart", said);
});
