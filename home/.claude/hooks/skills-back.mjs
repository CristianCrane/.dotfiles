// After a compaction, tells whoever is working (an agent or the main
// session) to load again each skill it loaded that isn't whole in its
// context, and to read again the skill files it was working from.
// Claude Code re-attaches the skills a
// conversation invoked, each cut at 20,000 characters (the vendor's 5,000
// tokens: https://code.claude.com/docs/en/skills.md), so the `change` and
// `ui` skills came back cut; and up to 2026-12-04, 213 of 535 agents'
// compactions with a skill loaded brought back none, cause unknown (3 of 59
// in the main session; steps.mjs's restoresOf over every transcript on
// disk). Then the work went on from the summary's memory of the skill. A
// step file it read (the `change` skill's survey.md, review.md, …) comes
// back as a file when Claude Code picks it, else only in the summary, and so
// does a skill an agent with no Skill tool loaded by reading its SKILL.md
// (the ux-reviewer's `ui` skill: of the ux-reviewers that read it from
// 2026-11-25 to 2026-12-04 and then compacted, none of 10 had it back, the
// change review of skills-prune found).
//
// From SessionStart (matcher compact), in the main session and in agents,
// whose input carries `agent_id` there. It runs before this compaction's
// rows reach the transcript: its boundary, re-attached skills and files were
// on disk after the hook in each compaction seen live (the main session's and
// an agent's twice, 2026-12-04), so it can't see what came back. It names
// what was loaded before the compaction and asks for what isn't whole, and
// is silent when no skill was loaded and no skill file read.
//
// What it costs: one run per compaction, nothing at startup, ~60-120 tokens
// when it speaks; it reads the whole transcript, 0.6 s on 90 MB and 0.7-0.75
// s on 120 MB, the largest on disk (a load of 0.2 on 12 cores, 2026-12-04),
// under its 10 s timeout. Agents compacting at once each run their own.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { context, hook, list } from "./lib.mjs";
import { agentTranscript, restoresOf, SKILL_CUT } from "./steps.mjs";

// only the lines restoresOf can use are parsed: a builder's transcript runs to 77 MB
const KEEP = /"name":"(?:Skill|Read)"|"invoked_skills"|<command-name>/;

const named = (names) => `the ${list(names.map((name) => `\`${name}\``))} skill${names.length > 1 ? "s" : ""}`;
const shown = (path) => (path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path);

// the skills loaded and each one's files to read again, up to now
const loaded = (text) => {
  const rows = [];
  for (const line of text.split("\n"))
    if (KEEP.test(line))
      try {
        rows.push(JSON.parse(line));
      } catch {}
  return restoresOf([...rows, { type: "system", subtype: "compact_boundary" }]).at(-1);
};

// the words for Claude, or null when nothing was loaded
const words = ({ invoked, steps }) => {
  const said = [];
  const files = [...steps.values()].flat().map(shown);
  // and in brackets, what a skill that isn't whole looks like
  const whole = `whole in your context now (missing, or ending "[... ${SKILL_CUT}")`;
  if (invoked.length)
    said.push(
      `Before this compaction you loaded ${named(invoked)}. ` +
        (invoked.length > 1
          ? `Before your next step, invoke again with the Skill tool each one that isn't ${whole}.`
          : `If it isn't ${whole}, invoke it again with the Skill tool before your next step.`),
    );
  if (files.length) said.push(`You were working from ${list(files)}: read ${files.length > 1 ? "each" : "it"} again unless it's whole in your context.`);
  return said.length ? said.join(" ") : null;
};

hook((input) => {
  if (!input.transcript_path) return;
  const path = input.agent_id && !input.transcript_path.includes("/subagents/") ? agentTranscript(input.transcript_path, input.agent_id) : input.transcript_path;
  const said = words(loaded(readFileSync(path, "utf8")));
  return said && context("SessionStart", said);
});
