// Where one agent's time and tokens went, step by step, from its
// transcript: usage.mjs records it at each of the agent's stops and puts an
// agent's tree of them together after its summary and Tokens line; reads.mjs uses
// `reads` to see a builder's reads go one per step.
//
// A step is one assistant message (one message spans several transcript
// lines with the same id and usage: `counted` takes each once). At each
// step the model reads its whole context again, then calls tools or
// replies, so a step's cost is mostly its context, and the number of steps
// an agent takes decides what it costs.
// - Kind: what a step did, by its first tool call (a Bash command by what
//   it mostly is, `kindOf`); a step that calls nothing replies.
// - Cost: a step's tokens, weighed by the caller's `cost` (usage.mjs's
//   WEIGHTS, by the step's model). `held` puts the cost of rereading the
//   context down to what put it there: the step whose output and tool
//   results grew it (the next step's context less this one's), for every
//   later step it stays in, up to a compaction; the agent's start (system prompt, tools, its brief)
//   and a compaction's summary hold the rest. So "reading: held 34%" says
//   34% of the cost went to rereading what reads brought in.
// - Time: the model's is the gap before each of its lines under 5 minutes;
//   a call's is from the call to its result (a step's calls run side by
//   side, so a step's tool time is its longest); a compaction's is its
//   compactMetadata.durationMs; a wait is a gap of 5 minutes or more that
//   ends in a message no tool sent (a task notification).
// - Stage: the `change` skill's, by the order of the agent's own calls, not
//   their wording: survey, then plan review (a change- or critical-reviewer
//   started before build, or one named a plan review's output), design
//   review (a ux-reviewer named a design's or a path map's output, before
//   build), build (the first edit outside a git dir, /tmp, the process
//   inbox and memory once plan review has started), review (a reviewer
//   started after build, or the per-PR doc-curator that opens its first
//   look) and PR (`gh pr create` run as a command). A call starts its stage
//   only if it ran: one a hook refused or that failed (its result an error)
//   starts nothing, so a `gh pr create` the review gate turns down leaves
//   the agent in review (a043b1935273a4453, 2026-12-01: 2 hours of
//   rechecks read as PR).
// - What happened (`happened`): a list of what the agent did, in time
//   order, for a process review to read (the user, 2026-12-02: "the later
//   review passes, ci fixes, and lessons are all 'what happened'
//   datapoints"). Each item has `what`, `at` and the `stage` it fell in
//   (stage "PR" is after the PR opened), and its own fields:
//   - commit: each `git commit` a command ran (commitsOf): `subject`, `amend`, and
//     `sha` where its output shows one; `answers` (the finding ids or CI
//     its subject names, lib's FIXES), `ciRed` when the last CI check it saw
//     had failed (no later check seen: whether CI was still red, it can't say)
//   - work: the agent's own steps no commit holds, one item per stretch
//     of a stage. A commit or work item holds its steps' `cost`, `ms`,
//     `steps` and steps by `kinds`, from the last commit or the stage's
//     start: each step is in one, so they add up to `cost`
//   - review: a round's agent (ROUND) that ran: `reviewer`, `look` (plan,
//     diff, docs, or a ux-reviewer's paths, design or shots), `round` for
//     a look at the work (round agents sent with no commit between are one
//     round), its `agent` id and `ms` to its result
//   - agent: any other agent that ran: `type`, `agent`, `ms`
//   - tests: a test run: `passed` (testsPassed: its runner's count, else
//     its exit where the command ends in the runner; null when neither),
//     `ms`; ci: a CI check (CI_RUN): `result` (ciResult) passed, failed,
//     pending, unavailable (no checks, an outage) or unknown
//   - turned down: a call refused before it ran (a hook's refusal, Claude
//     Code's own: HARNESS): `about` (TURNED_DOWN), `tool`, `by: "harness"`
//     for Claude Code's own (L232: the churn counts our gates'), and
//     `retried`, when the same call next ran. A refused call is only a
//     turn-down
//   - slip: a call other than Bash or Agent that failed and wasn't
//     refused (a file not read yet): `tool`, `about` (a Bash exit code
//     isn't one: an `rg` with no match exits 1)
//   - wait: a gap of 5 minutes or more ending in a message no tool sent:
//     `ms`, and `on` what ended it (a task notification's call by kind,
//     or an agent's hand-back: `agent`; a message, by its `sender`)
//   - message: a message mid-task: `sender` ("coordinator", "user"; none:
//     its caller), no text
//   - compaction: `ms`, `preTokens`, and `skills` it lost when a call
//     followed it (restoresOf: `name`, `how`, `again`); signal: a capture.mjs run's `kind`
//     and `id`; skill: `name`; pr: `gh pr create|ready|edit`: `action`,
//     `number`, and for a create the `repo` (owner/name) its URL names: an
//     agent's cwd is its session's, not the PR's repo
// - A single read is a step whose one call reads (`reads`): reads.mjs asks
//   for a step's reads in one turn.
// - Docs: the Markdown its calls read (`docsOf`, or for a search, its
//   result's lines, `docsFound`), each file's reads, the
//   characters its results brought into the context, those characters
//   again at every later step they stay in up to a compaction (reread),
//   and the cost of rereading them (held, as above). A result's tokens are
//   its characters over CHARS_PER_TOKEN, at most the context's growth.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { BOUNDARY, dirOf, FIXES, has, jsonLines, masked, passOf, positional, prStep, REVIEW_KINDS, reviewFiles } from "./lib.mjs";
import { pathsOf } from "./readers.mjs";

const GAP = 5 * 60 * 1000;

// A call that only reads, as the 2026-11-22 usage audit counts it
// (~/.claude/process/audit/2026-11-22-usage/metrics.mjs), word for word,
// so a share of single reads here sits beside its 47% builder baseline:
// Read, Grep, Glob, or a Bash command (past a leading `cd`) that starts
// with a reading command and chains no pnpm or git write.
const RO = /^(sed -n|rg|grep|cat|head|tail|command ls|ls|wc|git (show|log|diff|status|grep|blame)|gh (issue|pr) view|find|jq)\b/;
export const reads = ({ name, input }) => {
  if (["Read", "Grep", "Glob"].includes(name)) return true;
  const command = String(input?.command ?? "")
    .replace(/^cd [^;&]+(;|&&)\s*/, "")
    .trim();
  return name === "Bash" && RO.test(command) && !/[;&|]\s*(pnpm|git (commit|push|merge))/.test(command);
};

// a Bash command that doesn't only read: the first kind whose rule
// matches, heredoc bodies included (a node script that writes a file is an
// edit). A loop waiting on a test's log (`until rg -q '^rc=' log`) is the
// test's time. A test run and a CI check (a run's log, `gh run view`, is
// CI's time but no check) are what `happened` lists of each; a CI check
// is `gh pr checks`, `gh run watch`, or an `until` loop polling `gh run
// list|view`. A loop on a background task's output file (`tasks/<id>.output`)
// is that task's kind (profileOf)
const TEST_RUN = /\b(vitest|playwright|test:change|test:quick|pr:shots|node\s+--test|pnpm\s+(-\S+\s+)*test)\b/;
const CI_RUN = /\bgh\s+(pr\s+checks|run\s+watch)\b|\buntil\b[^\n]*\bgh\s+run\s+(list|view)\b/;
const BASH = [
  ["CI", new RegExp(String.raw`${CI_RUN.source}|\bgh\s+run\s+(view|list)\b`)],
  ["tests", new RegExp(String.raw`\buntil\b[\s\S]*\b(rc|RC)=|${TEST_RUN.source}`)],
  ["waits", /\buntil\b|\bsleep\s+\d|\bwait\b/],
  ["checks", /\b(lint|tsc|typecheck|prettier|eslint|pnpm\s+(-\S+\s+)*(check|build))\b/],
  ["git", /\bgit\s+(add|commit|push|rebase|merge|cherry-pick|reset|checkout|worktree|fetch|pull)\b|\bgh\s+(pr|issue)\s+(create|edit|comment|ready|close)\b/],
  ["edits", /writeFileSync|\bsed\s+-i\b|(^|[;&|]\s*)cat\s*>|\btee\b|\bcp\b|\bmv\b|\brm\b/],
];

const TOOLS = {
  reading: ["Read", "Grep", "Glob"],
  web: ["WebFetch", "WebSearch"],
  edits: ["Edit", "Write", "MultiEdit", "NotebookEdit"],
  agents: ["Agent", "Task", "SendMessage", "TaskStop", "TaskOutput"],
  setup: ["Skill", "ToolSearch"],
  waits: ["Monitor"],
};

export const kindOf = (call) =>
  reads(call)
    ? "reading"
    : call.name === "Bash"
      ? (BASH.find(([, rule]) => rule.test(String(call.input?.command ?? "")))?.[0] ?? "other bash")
      : (Object.entries(TOOLS).find(([, names]) => names.includes(call.name))?.[0] ?? "other tools");

// a message's usage as the ledger's token counts; cacheWrite1h only when
// the usage splits its cache writes (usage.mjs's `cost` weighs a row
// without one by who wrote it)
export const tokensOf = (usage) => ({
  cacheRead: usage.cache_read_input_tokens ?? 0,
  cacheWrite: usage.cache_creation_input_tokens ?? 0,
  ...(usage.cache_creation && { cacheWrite1h: usage.cache_creation.ephemeral_1h_input_tokens ?? 0 }),
  output: usage.output_tokens ?? 0,
  input: usage.input_tokens ?? 0,
});

// the context a message read: everything sent, cached or not
export const contextOf = (tokens) => tokens.input + tokens.cacheRead + tokens.cacheWrite;

// a step whose one call reads: reads.mjs asks for a step's reads in one turn
export const single = (step) => step.calls.length === 1 && reads(step.calls[0]);

// a transcript line of an assistant message with its tokens counted (Claude
// Code's own `<synthetic>` replies cost nothing)
export const counted = (row) => row.type === "assistant" && Boolean(row.message?.usage) && row.message.model !== "<synthetic>";

// a file an agent keeps for its own work, not the work's: one in a git dir
// (a survey, a review) or under /tmp (its scratch)
export const own = (path) => /\/\.git\/|^\/tmp\//.test(String(path));

// Markdown Read results ran 2.66 characters a token (the context's growth
// after a step whose one call read it, median of 184 results of 10,000
// characters or more, p10 2.27, p90 2.90; every transcript, 2026-11-25)
export const CHARS_PER_TOKEN = 2.7;

// where a call's relative paths start: `cwd`, or the folder a Bash
// command's `cd`s leave it in (lib's dirOf)
const baseOf = (call, cwd) => {
  const command = call.name === "Bash" && String(call.input?.command ?? "");
  return command ? dirOf(command, masked(command), command.length, cwd) : cwd;
};

// absolute paths of the Markdown named, an agent's own files left out
// (`own`), and a skill's: its step files are the skill's text, read as the
// skill says, as its SKILL.md comes by the Skill tool, which no doc count holds
const markdown = (named, base) => {
  const paths = named.filter((path) => typeof path === "string" && path.endsWith(".md")).map((path) => resolve(base, path.replace(/^~(?=\/)/, homedir())));
  return [...new Set(paths)].filter((path) => !own(path) && !path.includes("/.claude/skills/"));
};

// the Markdown a call that reads names, each file as an absolute path
// (from `cwd`, or the folder a `cd` leaves): Read's file, Grep's path, a
// Bash command's words and `<` inputs (readers.mjs's pathsOf: `git show
// ref:path` by its path), a glob, a search's pattern and a word a variable
// builds aside, and the paths an interpreter's program names. A search is
// counted by its result's lines instead (`docsFound`), so a Grep's glob
// names nothing: its result shows the files it matched.
export const docsOf = (call, cwd = "/") => {
  if (!reads(call)) return [];
  const input = call.input ?? {};
  let named = [];
  if (call.name === "Read") named = [input.file_path];
  else if (call.name === "Grep") named = [input.path];
  else if (call.name === "Bash")
    named = pathsOf(String(input.command ?? ""), cwd).flatMap(({ words, dir, paths, redirects, program }) => [
      ...[...paths, ...program].filter(({ glob, path }) => !glob && path !== patternOf(words, dir)).map(({ path }) => path),
      ...redirects.filter(({ op, path }) => op === "<" && path).map(({ path }) => path),
    ]);
  return markdown(named, cwd);
};

// a shell search's pattern as a path from `dir` (its first word that's no
// flag, when no -e or -f gives it), so it isn't read as a file it names
const patternOf = (words, dir) => {
  const args = words[0] === "git" && words[1] === "grep" ? words.slice(2) : /^(?:rg|[ef]?grep)$/.test(words[0] ?? "") ? words.slice(1) : null;
  if (!args || has(args, "-e", "-f", "--regexp=", "--file=")) return null;
  const pattern = positional(args)[0];
  return pattern === undefined ? null : resolve(dir, pattern);
};

// a search: Grep, or a shell rg, grep or git grep
const searches = (call) => call.name === "Grep" || (call.name === "Bash" && /(?:^|[;&|(]\s*)(?:rg|grep|git\s+grep)\b/.test(String(call.input?.command ?? "")));

// the path a search's result line starts with: `path:N:` or `path:` (a
// search over several files), `path-N-` (a context line) or a path alone
// (a list of files). A path has a `/` or an extension, so a file's own
// lines (`39:…`, `2026-11-25 …`) start with none.
const pathOf = (line) => {
  const path = /^([^\s:]+?\.\w+)-\d+-/.exec(line)?.[1] ?? /^([^\s:]+)(?=:|$)/.exec(line)?.[1];
  return path && (path.includes("/") || /\.[A-Za-z]\w*$/.test(path)) ? path : undefined;
};

// the Markdown a search brought in, by each line of its result: a line
// that starts with a Markdown path is that file's, one that starts with
// another path (`src/a.ts:12:`) is no doc's, and one with no path (a
// one-file search's `39:…`, or a `sed` of a named file beside the search
// in one command) is shared evenly by the files the call names. A search
// of a folder (Grep on `docs`, `rg` over the repo) names no file but
// brings in the log rows it matches.
export const docsFound = (call, text, cwd = "/") => {
  if (!reads(call) || !searches(call)) return {};
  const base = baseOf(call, cwd);
  const found = {};
  let loose = 0;
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    const chars = line.length + (i < lines.length - 1 ? 1 : 0);
    const path = pathOf(line);
    if (!path) loose += chars;
    else for (const absolute of path.endsWith(".md") ? markdown([path], base) : []) found[absolute] = (found[absolute] ?? 0) + chars;
  });
  const named = docsOf(call, cwd);
  if (loose) for (const absolute of named) found[absolute] = (found[absolute] ?? 0) + loose / named.length;
  return found;
};

// a doc's name: from `cwd` when under it, else from the top of its
// checkout under ~/github/<owner>/ (an agent in a repo's main checkout
// reads its worktree's docs), else from ~
const nameOf = (path, cwd) => {
  const home = homedir();
  if (cwd && cwd !== "/" && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
  const checkout = path.startsWith(`${home}/github/`) && /^[^/]+\/[^/]+\/(.+)$/.exec(path.slice(home.length + 8));
  return checkout ? checkout[1] : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
};

// what a tool result brought in, in characters: its text (an image's tokens aren't a doc's)
const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "");

// the stage at `at`: the one started last by then, by its start's time
// (`starts` as profileOf gives it, a stage to its start); before any, the survey
const stageOf = (starts, at) =>
  Object.entries(starts)
    .sort((a, b) => a[1] - b[1])
    .filter(([, from]) => from <= at)
    .at(-1)?.[0] ?? "survey";

// an agent's transcript, beside its session's: <session>/subagents/agent-<id>.jsonl
export const agentTranscript = (sessionTranscript, agent) => join(sessionTranscript.replace(/\.jsonl$/, ""), "subagents", `agent-${agent}.jsonl`);
// every agent's transcript written to since `since` (ms), with its id, under ~/.claude/projects
export const agentTranscripts = (since) => {
  const projects = join(homedir(), ".claude/projects");
  const found = [];
  for (const project of existsSync(projects) ? readdirSync(projects) : [])
    for (const session of readdirSync(join(projects, project))) {
      const folder = join(projects, project, session, "subagents");
      if (!existsSync(folder)) continue;
      for (const name of readdirSync(folder)) {
        const path = join(folder, name);
        if (/^agent-\w+\.jsonl$/.test(name) && statSync(path).mtimeMs >= since) found.push({ path, id: name.slice(6, -6) });
      }
    }
  return found;
};

// how a skill re-attached after a compaction says it was cut: Claude Code
// brings back each skill a conversation invoked, cut at 20,000 characters
export const SKILL_CUT = "skill content truncated";
// a .md in a skill's folder: the skill, and the file's name
const SKILL_FILE = /\.claude\/skills\/([^/]+)\/([^/]+\.md)$/;
const COMMAND = /<command-name>\/([^<\s]+)<\/command-name>/g;

// What each compaction in a transcript's rows brought back of the skills
// loaded before it, one entry per compaction, in order: `invoked`, those
// skills loaded by the Skill tool, or a slash command typed once a
// re-attachment names it a skill; `read`, those loaded by reading their
// SKILL.md (an agent with no Skill tool, as the ux-reviewer reads the `ui`
// skill), which come back only as a file; `lost`, each brought back cut
// short or not at all ({ name, how: "cut" | "gone" }), null until a
// re-attachment or a call follows it (a call first: none came back, as on
// 2026-12-04, cause unknown); `steps`, each skill's files to read again
// (skill to paths) not re-attached after it: for a skill read, every file
// of it read, else the one read last (a step file, as the `change` skill's
// build.md); `again`, the lost ones loaded again before the next
// compaction; `followed`, whether a call came after it. skills-back.mjs
// reads the last one, usage.mjs each.
export const restoresOf = (rows) => {
  const typed = (row) =>
    row.type === "user" && !row.isCompactSummary
      ? [typeof row.message?.content === "string" ? row.message.content : (row.message?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("")]
          .flatMap((text) => [...text.matchAll(COMMAND)].map(([, name]) => name))
      : [];
  // a slash command is a skill when some re-attachment names it (not /compact or /clear)
  const skills = new Set(rows.flatMap((row) => (row.attachment?.type === "invoked_skills" ? (row.attachment.skills ?? []).map(({ name }) => name) : [])));
  // each skill loaded, to how: "skill" (the Skill tool, a slash command) or "read"
  const loaded = new Map();
  const files = new Map();
  const restores = [];
  let current = null;
  // what came back after the current compaction: skill to "cut" | "whole"
  let back = new Map();
  const lostOf = () => [...current.invoked, ...current.read].filter((name) => back.get(name) !== "whole").map((name) => ({ name, how: back.has(name) ? "cut" : "gone" }));
  const again = (name) => current?.lost?.some((lost) => lost.name === name) && !current.again.includes(name) && current.again.push(name);
  for (const row of rows) {
    if (row.type === "system" && row.subtype === "compact_boundary") {
      const how = (want) => [...loaded].filter(([, by]) => by === want).map(([name]) => name);
      current = { invoked: how("skill"), read: how("read"), lost: null, steps: new Map([...files].map(([skill, paths]) => [skill, [...paths]])), again: [], followed: false };
      restores.push(current);
      back = new Map();
      continue;
    }
    const attachment = row.attachment;
    if (current && !current.followed && attachment?.type === "invoked_skills") {
      for (const { name, content } of attachment.skills ?? []) back.set(name, String(content).includes(SKILL_CUT) ? "cut" : "whole");
      current.lost = lostOf();
    }
    if (current && !current.followed && attachment?.type === "file") {
      for (const [skill, paths] of current.steps) {
        const left = paths.filter((path) => path !== attachment.filename);
        if (left.length) current.steps.set(skill, left);
        else current.steps.delete(skill);
      }
      const [, skill, name] = SKILL_FILE.exec(attachment.filename ?? "") ?? [];
      if (name === "SKILL.md" && current.read.includes(skill)) {
        back.set(skill, "whole");
        current.lost = lostOf();
      }
    }
    for (const name of typed(row)) if (skills.has(name)) loaded.set(name, "skill");
    if (row.type !== "assistant") continue;
    for (const part of row.message?.content ?? []) {
      if (part.type !== "tool_use") continue;
      // a call with no re-attachment before it: the compaction brought back none
      if (current && !current.followed) current.lost ??= lostOf();
      if (current) current.followed = true;
      if (part.name === "Skill" && part.input?.skill) {
        loaded.set(part.input.skill, "skill");
        again(part.input.skill);
      }
      const [path, skill, name] = (part.name === "Read" && SKILL_FILE.exec(part.input?.file_path ?? "")) || [];
      if (!path) continue;
      const file = part.input.file_path;
      // reading a SKILL.md loads its skill, or loads a lost one again
      if (name === "SKILL.md") {
        again(skill);
        if (loaded.get(skill) === "skill") continue;
        loaded.set(skill, "read");
      }
      if (loaded.get(skill) === "read") files.set(skill, [...new Set([...(files.get(skill) ?? []), file])]);
      else files.set(skill, [file]);
    }
  }
  return restores;
};
const REVIEWERS = ["change-reviewer", "critical-reviewer"];
// any `gh pr` step, its verb; `happened` lists the ones that make or move a PR
const PR_ANY = prStep("[a-z]+");
const PR_STEPS = ["create", "ready", "edit"];
// an agent's notes outside a git dir, which no build is: the process
// layer's inboxes (a doc note found outside a branch) and its memory
const NOTES = [".claude/process/", ".claude/projects/"].map((folder) => join(homedir(), folder));
const note = (path) => NOTES.some((folder) => String(path).startsWith(folder));

// what a ux-reviewer reads, by the output its prompt names: the path map,
// the design, or after-shots (lib's reviewFiles reads a paths pass as
// `ux-review`, which agent-gate's kinds rely on)
const uxPass = (outputs) =>
  outputs.some((one) => /\/ux-review-paths-[^/]*$/.test(one.path)) ? "paths" : outputs.some((one) => one.kind === "ux-review-design") ? "design" : "shots";

// the stage a call starts, given the stages already started (a call that
// failed starts none: profileOf leaves it out)
const stageAt = ({ name, input, pr }, started) => {
  const type = name === "Agent" ? input?.subagent_type : undefined;
  const outputs = type ? reviewFiles(input?.prompt) : [];
  // a phase run as a fresh agent (the change skill's Phases): the build's
  // reading the plan review, a reviewer named a diff review's output, and
  // after the review its fixes and the critical diff pass stay review
  const read = name === "Read" ? reviewFiles(input?.file_path) : [];
  if (read.some((one) => one.kind === "plan-review") && !started.has("build") && !started.has("review")) return "plan review";
  if (REVIEWERS.includes(type) && outputs.some((one) => one.kind === "review")) return "review";
  // the change skill runs the per-PR doc-curator only in Review, first; a
  // sweep has no plan review (a docs-only change may have no build)
  if (type === "doc-curator" && (started.has("plan review") || started.has("build"))) return "review";
  if (started.has("review") && (TOOLS.edits.includes(name) || REVIEWERS.includes(type))) return;
  // a redone survey's plan pass names its plan-review output (a round's
  // brief names a review- one too, caught above)
  if (REVIEWERS.includes(type)) return started.has("build") && !outputs.some((one) => one.kind === "plan-review") ? "review" : "plan review";
  // a design pass that runs once the build has begun stays build: stages start once, in order
  if (type === "ux-reviewer" && uxPass(outputs) !== "shots" && !started.has("build") && !started.has("review")) return "design review";
  if (TOOLS.edits.includes(name) && started.has("plan review") && !own(input?.file_path) && !note(input?.file_path)) return "build";
  if (pr?.includes("create")) return "PR";
};

// `git commit` run as a command (not a message or a script that mentions
// it), in the masked text, as prStep reads `gh pr`
const COMMIT = new RegExp(String.raw`(?:^|${BOUNDARY})\s*(?:\w+=\S*\s+)*git\s+(?:-[Cc]\s+\S+\s+)*commit\b`);
// an agent a round of review sends (the change skill's Review)
export const ROUND = [...REVIEWERS, "ux-reviewer", "doc-curator"];

// What a turn-down was about, in a few plain words, by a phrase of the
// gate's own message (each gate words its own, through lib's deny; a test
// finds each phrase in a hook's source, or in Claude Code's wording). A message none of these
// matches is named by its first sentence, paths cut and a long one cut at
// a word (at 80 characters with none to cut at), so a gate reworded later still reads as its own words.
export const TURNED_DOWN = [
  // the step's words come from lib's step(), so the phrase holds its name alone
  [/isn't in the shape .*PR body/, "the PR body's layout"],
  [/PR body's Change section .*doesn't (?:close|answer) every finding/s, "the PR body not closing every finding"],
  [/Write the PR body for \S+ to/, "opening the PR without its body file"],
  [/The PR's body on GitHub isn't /, "a PR whose body on GitHub wasn't its body file"],
  [/change review for \S+ isn't ready/, "the PR before its code review was ready"],
  [/critical review \(.*?\) isn't ready/, "the PR before its critical review was ready"],
  [/PR body has \*\*Before \/ after:\*\*, so .* needs its UX review/s, "the PR before the screenshots' review was ready"],
  [/prompt names no output path/, "a review briefed with no output path"],
  [/holds the plan pass of /, "a second plan pass of the critical review on the same Design"],
  [/The change has a path map, .*: name it in the design review's prompt/s, "a design review briefed without the path map"],
  [/A critical plan pass's header records the Design it read/, "a critical plan pass's header without its Design"],
  [/the critical-reviewer reads the survey's Design/, "an edit before the critical plan pass of the Design"],
  [/says a person sees this change \(Seen by: /, "an edit before the design's UX review"],
  [/harness-isolated worktree/, "an agent sent into an isolated worktree"],
  [/is a builder past its plan review/, "a message to a builder past its plan review, its kind unnamed"],
  [/is owed a recheck/, "a recheck no fix was owed"],
  [/outside this agent's own scratch folder/, "a write outside its scratch folder"],
  [/`pgrep -f`\/`pkill -f` match/, "a `pgrep -f` or `pkill -f`"],
  [/Run `gh pr ready <number>` from a checkout of the PR's repo, or `cd/, "how it ran `gh pr ready`"],
  [/is a doc .*only the doc-curator/s, "an edit to a doc only the doc writer edits"],
  [/there is no survey for/, "an edit before the survey"],
  [/has no plan review/, "an edit before the plan review"],
  [/the user rules on .*a call only they make/s, "an edit before the user's call"],
  [/holds a ruling on .*in words the user typed in no message/s, "an edit before the user's call"],
  [/is built on \S+, still open on origin, and its gates read only/, "a stacked branch's PR into another branch than the one below it"],
  [/runs only commands that read/, "a command that writes"],
  [/isn't one\. Put anything else you'd note in (?:that file|your output) itself/,"a reviewer's write outside its own file"],
  // Claude Code's own (HARNESS)
  [/denied by the Claude Code auto mode classifier/, "a call auto mode blocked"],
  [/denied by a built-in Claude Code safety check/, "a command Claude Code's safety check blocked"],
  [/^The user doesn't want to proceed/, "a call the user said no to"],
  [/^This agent is isolated in the worktree/, "a call outside its isolated worktree"],
  [/^Blocked: sleep \d+ followed by/, "a sleep before a command"],
  [/^Subagents should return findings as text/, "a report file an agent wrote"],
];
// a message's first sentence, paths cut and a long one cut at a word
const firstSentence = (text) =>
  text
    .replace(/\/[^\s`'",;)]*[^\s`'",;).:!?]/g, "…")
    .split(/(?<=[.:!?])\s/)[0]
    .replace(/^(.{0,79}\S)\s.*$/s, (sentence, head) => (sentence.length > 80 ? `${head} …` : sentence))
    .replace(/^(.{80}).+$/s, "$1 …");
const turnedDown = (text) => TURNED_DOWN.find(([phrase]) => phrase.test(text))?.[1] ?? firstSentence(text);
// Claude Code's own refusals of a call before it ran: its auto mode, its
// safety check, the user's no, an agent's isolated worktree, its sleep
// guard, a subagent's report file. Its other errors ("File has not been
// read yet", a string not found, an exit code) are slips, not turn-downs.
const HARNESS = /^(?:Permission for this (?:action|command) was denied|The user doesn't want to proceed|This agent is isolated in the worktree|Blocked: sleep \d+ followed by|Subagents should return findings as text)/;
// what a turn-down said: a hook's refusal (Claude Code puts "<event>:<tool>
// hook error:" before it; agent-gate's, on an Agent call, comes bare), or
// one of Claude Code's own
const refusal = (call, text) => {
  const hook = text.match(/^\w+:\w* hook error: ([\s\S]*)/);
  if (hook) return hook[1];
  const bare = text.replace(/^<tool_use_error>|<\/tool_use_error>$/g, "");
  return HARNESS.test(bare) || call.name === "Agent" ? bare : undefined;
};

const group = () => ({ steps: 0, calls: 0, modelMs: 0, toolMs: 0, cost: 0, held: 0 });
const bump = (groups, key) => (groups[key] ??= group());
// a profile's numbers as whole numbers, for a ledger row
const whole = (groups) => Object.fromEntries(Object.entries(groups).map(([key, numbers]) => [key, Object.fromEntries(Object.entries(numbers).map(([name, n]) => [name, Math.round(n)]))]));

// a message that reached the agent from no call of its own: a task
// notification, a hand-back or a message from another session, queued
// (an attachment row: most of them) or put in as a user row with its
// marker; null for anything else (a skill's text, a compaction's summary,
// an image's note are user rows too)
const incoming = (row) => {
  if (row.type === "attachment") return row.attachment?.type === "queued_command" ? String(row.attachment.prompt ?? "") : null;
  const text = row.type === "user" ? textOf(row.message?.content) : "";
  return /<task-notification>|sent a (?:new )?message while you were working/.test(text) ? text : null;
};
// a task notification's exit code: "(exit code 1)", "failed with exit code 1"; 0 for one completed with none
const exitOf = (text) => {
  const code = /exit code (\d+)/.exec(text)?.[1];
  return code !== undefined ? Number(code) : /<status>completed<\/status>/.test(text) ? 0 : null;
};
// what a call's result ended on: a background one's notification, else its result
const ended = (call) => (call.done ? call.done.at - call.at : (call.ms ?? 0));
// what a wait was on, by the call a notification names
const onOf = (call) => (call.name === "Agent" ? { on: "agent", ...(call.agentId && { agent: call.agentId }) } : { on: call.kind });

// a test run's or a CI check's exit: a background one's from its
// notification, a foreground one's from its result ("Exit code 1"); null
// unless the command ends in the runner (`run`), as a pipe, `;` or `&&`
// after it gives the exit of what comes last (`| tail`, `; echo`)
const alone = (command, run) => {
  const at = new RegExp(run.source).exec(command)?.index;
  return at !== undefined && !/[|;]|&&|\n\s*\S/.test(command.slice(at).replace(/\d?>&\d/g, ""));
};
const exitCode = (call) => (call.background ? (call.done?.exit ?? null) : call.failed ? Number(/Exit code (\d+)/.exec(call.text ?? "")?.[1] ?? NaN) : 0);
// a CI check's result, by what gh printed: "unavailable" for no checks
// at all or an outage (GitHub's status, an HTTP 5xx), else its table's
// (`gh pr checks`: `<name>\tfail\t…`, or `<name>: fail` as --watch and
// an awk print it; `gh run list`: `completed\tfailure\t…`);
// else, the command ending in gh, its exit (gh pr checks: 8 while pending;
// `timeout` 124 before the watch ended)
const ciResult = (call, command) => {
  const text = call.text ?? "";
  // GitHub's status page: a component's outage, or an incident it's
  // working on that names Actions (a043, 2026-12-02T18:13:36Z)
  if (/no checks reported|\bmajor_outage\b|\bHTTP 5\d\d\b|\b(?:investigating|identified)\b[^\n]*\bActions\b|\bIncident with\b[^\n]*\bActions\b/i.test(text)) return "unavailable";
  const said = (words) => new RegExp(String.raw`(?:\t|: )(?:${words})(?:\t|$)`, "im").test(text);
  if (said(String.raw`fail\w*|cancel\w*|timed_out`) || /checks were not successful/i.test(text)) return "failed";
  if (said("pending|queued|in_progress|waiting")) return "pending";
  if (said("pass|success")) return "passed";
  const exit = alone(command, CI_RUN) ? exitCode(call) : null;
  if (exit === 124 || exit === 8) return "pending";
  if (exit === 0) return "passed";
  return exit === null || Number.isNaN(exit) ? "unknown" : "failed";
};
// a test run's result, by its runner's own count (vitest's "Tests  4
// failed | 1 passed", playwright's "1 failed", node --test's "# fail 1"),
// else, the command ending in the runner, its exit; null when neither says
const testsPassed = (call, command) => {
  const text = call.text ?? "";
  const failed = [/\bTest(?: Files|s)\s+(\d+) failed/g, /^\s*(\d+) failed\b/gm, /^[#ℹ] fail (\d+)/gm].flatMap((re) => [...text.matchAll(re)].map(([, n]) => Number(n)));
  if (failed.some((n) => n > 0)) return false;
  if (failed.length || /\bTests\s+\d+ passed|^\s*\d+ passed\b/m.test(text)) return true;
  const exit = alone(command, TEST_RUN) ? exitCode(call) : null;
  return exit === null || Number.isNaN(exit) ? null : exit === 0;
};

// the commits a command made, in order, each with its `subject` (its
// `-m`, or the first line of the heredoc a `-F -` or `-m "$(cat <<EOF`
// reads) and `sha` where its output shows one: git's `[branch sha]
// subject` line for each, or with `-q` the `<sha> …` lines a `git log`
// or `rev-parse` after prints, newest first, one to each commit from the
// last (and its subject, when the log prints one: `--oneline`, `%s`);
// `amend` for an --amend. A hook that stops a commit (Prettier's check)
// leaves the last one unmade, whatever sha a log prints.
const STOPPED = /Code style issues found|hook exited with code|hook failed/;
const commitsOf = (call, hidden) => {
  const command = String(call.input?.command ?? "");
  const text = call.text ?? "";
  const at = [...hidden.matchAll(new RegExp(COMMIT.source, "g"))].map((match) => match.index);
  const made = at.map((start, i) => {
    const own = command.slice(start, at[i + 1]);
    const heredoc = /\s(?:-F\s*-|-m\s*"\$\(cat)[^\n]*<<-?\s*['"]?\w+['"]?[^\n]*\n([^\n]*)/.exec(own);
    const subject = heredoc ? heredoc[1] : /\s-m\s*(?:(["'])(.*?)(?:\n|\1)|([^\s"'$;&|]+))/s.exec(own)?.slice(2).find(Boolean);
    return { subject: subject || null, ...(/\s--amend\b/.test(own) && { amend: true }) };
  });
  const lines = [...text.matchAll(/^\[[^\]\n]* ([0-9a-f]{7,40})\] (.+)$/gm)];
  if (lines.length) return lines.map(([, sha, subject], i) => ({ sha, subject, ...(made[i]?.amend && { amend: true }) }));
  if (STOPPED.test(text)) made.pop();
  const logged = [...text.matchAll(/^([0-9a-f]{7,40})\b ?(.*)$/gm)].slice(0, made.length);
  logged.forEach(([, sha, rest], k) => Object.assign(made[made.length - 1 - k], { sha }, /--oneline|%s/.test(command) && rest && { subject: rest }));
  return made;
};
// the findings or CI a commit's subject says it answers (lib's FIXES)
const answersOf = (subject) => [...new Set([...String(subject ?? "").matchAll(new RegExp(FIXES.source, "g"))].map(([id]) => (id.startsWith("(") ? "CI" : id)))];

// what a turned-down call's retry looks like: the same gh pr step, a git
// commit, the same command word; an edit of the same file; an agent of the same type
export const retryKey = (call) => {
  const input = call.input ?? {};
  if (call.name === "Bash") {
    const verb = call.pr?.find((one) => PR_STEPS.includes(one));
    if (verb) return `gh pr ${verb}`;
    if (call.commit) return "git commit";
    // past every leading `cd` (`cd repo && cd web && pnpm …`: L243)
    return `$ ${String(input.command ?? "").replace(/^(?:\s*cd [^;&]+(?:;|&&)\s*)+/, "").trim().split(/\s+/)[0]}`;
  }
  if (TOOLS.edits.includes(call.name)) return `edit ${input.file_path ?? input.notebook_path}`;
  if (call.name === "Agent") return `Agent ${input.subagent_type ?? "general-purpose"}`;
  return call.name;
};

// What a command did, as everything that reads calls counts it: a test run
// and a CI check (a call of that kind whose command runs one), a `git
// commit`, and the `gh pr` steps by verb. callsOf sets them once on each
// call (with its kind); profileOf's `happened` and repeats.mjs read them.
export const factsOf = (call) => {
  if (call.name !== "Bash") return {};
  const command = String(call.input?.command ?? "");
  const hidden = masked(command);
  const pr = [...hidden.matchAll(PR_ANY)].map((match) => match[1]);
  return {
    ...(call.kind === "tests" && TEST_RUN.test(command) && { test: true }),
    ...(call.kind === "CI" && CI_RUN.test(command) && { ci: true }),
    ...(COMMIT.test(hidden) && { commit: true }),
    ...(pr.length && { pr }),
  };
};

// One agent's steps from its transcript's rows, each with its calls (their
// kind, result, time, and what each read), weighed by `cost` (a function of
// a message's token counts); with the moments between calls (waits,
// messages, compactions) and the agent's span. profileOf reads it, and so
// does repeats.mjs.
export const callsOf = (rows, cost) => {
  const steps = [];
  const byId = new Map();
  const calls = new Map();
  // the background calls by their task id, whose output file a loop may wait on
  const tasks = new Map();
  // what the rows say happened between the agent's calls: waits, messages, compactions
  const moments = [];
  const heard = new Set();
  let last = null;
  let compacted = false;
  const span = { from: null, to: null, waitMs: 0, compactions: 0, compactMs: 0 };
  for (const row of rows) {
    const at = Date.parse(row.timestamp);
    if (Number.isNaN(at)) continue;
    const gap = last === null ? 0 : at - last;
    last = at;
    span.from ??= at;
    span.to = at;
    if (row.type === "system" && row.subtype === "compact_boundary") {
      compacted = true;
      span.compactions++;
      const ms = row.compactMetadata?.durationMs ?? gap;
      span.compactMs += ms;
      const preTokens = row.compactMetadata?.preTokens;
      moments.push({ what: "compaction", at, ms, ...(preTokens !== undefined && { preTokens }) });
      continue;
    }
    const text = incoming(row);
    if (text !== null && span.from !== at) {
      // the first notification of a call, a hand-back, or a message (once each: most come twice)
      let on = null;
      const notified = /<tool-use-id>([^<\s]+)<\/tool-use-id>/.exec(text)?.[1];
      const from = /<agent-message from="([^"]+)"/.exec(text)?.[1];
      if (notified) {
        const call = calls.get(notified);
        if (call) call.done ??= { at, exit: exitOf(text) };
        on = call ? onOf(call) : { on: "task" };
      } else if (/\[Subagent hand-back\]/.test(text)) on = { on: "agent", ...(from && { agent: from }) };
      else {
        // a message from the session that started it ("The coordinator sent
        // a message while you were working: …"), or queued for it bare
        const said = text.replace(/^[\s\S]*?sent a (?:new )?message while you were working:\s*/, "").slice(0, 300);
        const sender = from ?? /^The (\w+) sent a (?:new )?message while/.exec(text)?.[1];
        on = { on: "message", ...(sender && { sender }) };
        if (!heard.has(said)) moments.push({ what: "message", at, ...(sender && { sender }) });
        heard.add(said);
      }
      if (gap >= GAP) {
        span.waitMs += gap;
        moments.push({ what: "wait", at: at - gap, ms: gap, ...(on ?? { on: "other" }) });
      }
    }
    if (row.type === "user") {
      const content = row.message?.content;
      const results = Array.isArray(content) ? content.filter((part) => part.type === "tool_result") : [];
      for (const part of results) {
        const call = calls.get(part.tool_use_id);
        if (call && call.ms === undefined) call.ms = at - call.at;
        if (!call) continue;
        // refused by a hook or failed: it starts no stage
        call.failed = part.is_error === true;
        const text = textOf(part.content);
        call.chars = text.length;
        const result = row.toolUseResult;
        if (result?.agentId) call.agentId = result.agentId;
        if (result?.backgroundTaskId) {
          call.background = true;
          tasks.set(result.backgroundTaskId, call);
        }
        // what `happened` reads from a result: a commit's sha, capture's signals, a PR's URL, an error
        if (call.name === "Bash" || call.failed) call.text = text;
        if (call.failed) call.refused = refusal(call, text);
        // a search is counted by its result's lines (`docsFound`), summed by name
        if (!searches(call)) continue;
        const shares = {};
        for (const [path, chars] of Object.entries(docsFound(call, text, call.cwd))) {
          const name = nameOf(path, call.cwd);
          shares[name] = (shares[name] ?? 0) + chars;
        }
        call.docs = Object.keys(shares);
        call.shares = shares;
      }
      continue;
    }
    if (!counted(row)) continue;
    let step = byId.get(row.message.id);
    if (!step) {
      const { output, ...tokens } = tokensOf(row.message.usage);
      step = {
        at,
        modelMs: 0,
        calls: [],
        afterCompaction: compacted,
        context: contextOf(tokens),
        reread: cost({ ...tokens, model: row.message.model, output: 0 }),
        output: cost({ input: 0, cacheWrite: 0, cacheWrite1h: 0, cacheRead: 0, output, model: row.message.model, prompt: contextOf(tokens) }),
      };
      compacted = false;
      byId.set(row.message.id, step);
      steps.push(step);
    }
    if (gap < GAP) step.modelMs += gap;
    for (const part of row.message.content ?? [])
      if (part.type === "tool_use") {
        const call = { name: part.name, input: part.input, at, cwd: row.cwd };
        call.kind = tasks.get(/\/tasks\/([\w-]+)\.output\b/.exec(String(part.input?.command ?? ""))?.[1])?.kind ?? kindOf(call);
        Object.assign(call, factsOf(call));
        call.docs = docsOf(call, row.cwd).map((path) => nameOf(path, row.cwd));
        calls.set(part.id, call);
        step.calls.push(call);
      }
  }
  return { steps, moments, span };
};

// The linked worktrees an agent's calls name, by the folder name git keeps
// each one's files under (`.git/worktrees/<name>`, where the `change`
// skill's files live) or the folder a `git worktree add` makes: the
// checkouts it can work in. A main checkout isn't one, as an agent only
// reads there (survey-gate holds edits off the default branch)
const WORKTREE = /\.git\/worktrees\/([\w.-]+?)(?=\/|$|[^\w.-]|\.(?!\w))/g;
const callTexts = (call) => [call.input?.command, call.input?.file_path, call.input?.notebook_path, call.input?.path, call.input?.prompt].filter((text) => typeof text === "string");
export const worktreesOf = (steps) => {
  const names = new Set();
  for (const call of steps.flatMap((step) => step.calls))
    for (const text of callTexts(call)) {
      for (const [, name] of text.matchAll(WORKTREE)) names.add(name);
      for (const [, path] of text.matchAll(/\bgit\b[^\n;&|]*\bworktree\s+add\s+(?:(?:-[bB]|--reason)\s+\S+\s+|-\S+\s+)*["']?([^\s"';&|]+)/g)) names.add(basename(path));
    }
  return [...names];
};

// the worktree (of `names`) a call works in: a shell command's by the
// folder its `cd`s leave, else the first a path in it or its prompt names
// (an Agent's survey and repo root); undefined when it names none, so
// the agent stays where it was
export const checkoutIn = (call, names) => {
  if (!names.length) return;
  const named = new RegExp(String.raw`/(${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?=/|$|[^\w.-]|\.(?!\w))`);
  const command = call.name === "Bash" && typeof call.input?.command === "string" ? call.input.command : "";
  const dir = command && dirOf(command, masked(command), command.length, "/");
  const first = (text) => named.exec(text)?.[1];
  return (dir ? first(dir) : undefined) ?? callTexts(call).map(first).find(Boolean);
};

// One agent's profile from its transcript's rows: its span, steps, time,
// cost (by `cost`, a function of a message's token counts), single reads,
// by kind of step, its stages' starts, and what happened.
export const profileOf = (rows, cost) => {
  const { steps, moments, span } = callsOf(rows, cost);
  // each compaction's lost skills, where the agent worked on after it
  const restores = restoresOf(rows);
  moments
    .filter((moment) => moment.what === "compaction")
    .forEach((moment, i) => {
      const { lost, again, followed } = restores[i] ?? {};
      if (followed && lost?.length) moment.skills = lost.map(({ name, how }) => ({ name, how, again: again.includes(name) }));
    });
  const kinds = {};
  const started = new Map();
  const happened = [];
  // review rounds: round agents sent with no commit between
  let committed = true;
  let rounds = 0;
  // the shas commits made, each to its first 7 characters
  const shas = new Set();
  // a CI check failed, and none has passed since
  let ciFailed = false;
  // turn-downs whose call hasn't run since
  let unretried = [];
  // the steps since the last commit or the stage's start, which the next
  // commit holds, or else a work item when the stage ends
  let stretch = null;
  const hold = (item) => {
    const { stage, from, cost: spent, ms, steps: n, kinds: by } = stretch;
    Object.assign(item, { stage, from, cost: Math.round(spent), ms: Math.round(ms), steps: n, kinds: by });
    stretch = null;
  };
  // the checkout the agent works in (checkoutIn), each item tagged with it,
  // so one agent's two PRs are counted apart (L242)
  const names = worktreesOf(steps);
  let place;
  // in place, as a commit's stretch and a turn-down's retry are put on later
  const note = (item) => {
    if (place) item.checkout = place;
    happened.push(item);
  };
  const work = () => {
    const item = { what: "work", at: stretch.from, to: stretch.to, ...(stretch.checkout && { checkout: stretch.checkout }) };
    hold(item);
    happened.push(item);
  };
  let origin = {};
  // the characters each doc's results put in the context, held as origin is
  let held = {};
  const docs = {};
  let singleReads = 0;
  const total = group();
  steps.forEach((step, i) => {
    step.kind = step.calls[0]?.kind ?? "replies";
    if (single(step)) singleReads++;
    let commit = null;
    for (const call of step.calls) {
      place = checkoutIn(call, names) ?? place;
      const starts = !call.failed && stageAt(call, started);
      if (starts && !started.has(starts)) {
        started.set(starts, call.at);
        committed = true;
      }
      const at = call.at;
      if (call.refused !== undefined) {
        const item = { what: "turned down", at, about: turnedDown(call.refused), tool: call.name, ...(HARNESS.test(call.refused) && { by: "harness" }) };
        note(item);
        unretried.push([retryKey(call), item]);
        continue;
      }
      const key = retryKey(call);
      for (const [one, item] of unretried) if (one === key) item.retried = at;
      unretried = unretried.filter(([, item]) => item.retried === undefined);
      const command = call.name === "Bash" ? String(call.input?.command ?? "") : "";
      if (call.test) {
        note({ what: "tests", at, passed: testsPassed(call, command), ms: ended(call) });
      }
      if (call.ci) {
        const result = ciResult(call, command);
        if (result === "failed") ciFailed = true;
        if (result === "passed") ciFailed = false;
        note({ what: "ci", at, result, ms: ended(call) });
      }
      if (call.failed) {
        if (call.name !== "Bash" && call.name !== "Agent") note({ what: "slip", at, tool: call.name, about: firstSentence(call.text.replace(/^<tool_use_error>|<\/tool_use_error>$/g, "")) });
        continue;
      }
      const type = call.name === "Agent" ? (call.input?.subagent_type ?? "general-purpose") : undefined;
      const agent = call.agentId && { agent: call.agentId };
      if (type && ROUND.includes(type)) {
        const outputs = reviewFiles(call.input?.prompt);
        const planned = (!started.has("build") && !started.has("review")) || (outputs.some((one) => one.kind === "plan-review") && !outputs.some((one) => one.kind === "review"));
        const look = type === "ux-reviewer" ? uxPass(outputs) : type === "doc-curator" ? "docs" : planned ? "plan" : "diff";
        if (look !== "plan" && look !== "paths" && look !== "design" && committed) {
          rounds++;
          committed = false;
        }
        const round = ["plan", "paths", "design"].includes(look) ? {} : { round: rounds };
        note({ what: "review", at, reviewer: type, look, ...round, ...agent, ms: ended(call) });
      } else if (type) note({ what: "agent", at, type, ...agent, ms: ended(call) });
      if (call.name === "Skill") note({ what: "skill", at, name: call.input?.skill ?? null });
      if (!command) continue;
      const hidden = masked(command);
      // a sha seen before is a commit made earlier (by this agent, or one a
      // log printed after a hook stopped this one): it made none
      for (const made of call.commit ? commitsOf(call, hidden) : []) {
        const seen = made.sha?.slice(0, 7);
        if (seen && shas.has(seen)) continue;
        if (seen) shas.add(seen);
        committed = true;
        commit = { what: "commit", at, ...made, answers: answersOf(made.subject), ...(ciFailed && { ciRed: true }) };
        note(commit);
      }
      for (const [, kind, id] of (call.text ?? "").matchAll(/^captured (\w+) signal (\w+)/gm)) note({ what: "signal", at, kind, id });
      for (const [match, action] of hidden.matchAll(PR_ANY)) {
        if (!PR_STEPS.includes(action)) continue;
        const made = action === "create" ? /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(call.text ?? "") : null;
        const number = action === "create" ? made?.[2] : /^\s*(\d+)\b/.exec(command.slice(hidden.indexOf(match) + match.length))?.[1];
        note({ what: "pr", at, action, number: number ? Number(number) : null, ...(made && { repo: made[1] }) });
      }
    }
    // what the context holds, by the kind of step that put it there; the
    // agent's start stays through a compaction, and the rest after one is
    // its summary and what it re-attaches
    if (i === 0) origin = { start: step.context };
    else if (step.afterCompaction) {
      origin = { start: Math.min(steps[0].context, step.context), "compaction summaries": Math.max(0, step.context - steps[0].context) };
      held = {};
    } else {
      const before = steps[i - 1];
      const added = step.context - before.context;
      if (added > 0) origin = { ...origin, [before.kind]: (origin[before.kind] ?? 0) + added };
      else if (added < 0) {
        // a context that shrank with no compaction (a cleared tool result): each part scaled down
        const all = Object.values(origin).reduce((a, b) => a + b, 0) || 1;
        origin = Object.fromEntries(Object.entries(origin).map(([kind, n]) => [kind, (n * step.context) / all]));
        held = Object.fromEntries(Object.entries(held).map(([name, n]) => [name, (n * step.context) / all]));
      }
      // the docs the step before read, a call's characters split among the
      // files it named, together at most what the context grew by
      const brought = before.calls.flatMap((call) => call.docs.map((name) => [name, call.shares?.[name] ?? (call.chars ?? 0) / call.docs.length]));
      const chars = brought.reduce((sum, [, n]) => sum + n, 0);
      const scale = chars ? Math.min(1, (Math.max(0, added) * CHARS_PER_TOKEN) / chars) : 0;
      for (const [name, n] of brought) {
        const doc = (docs[name] ??= { reads: 0, chars: 0, reread: 0, held: 0 });
        doc.reads++;
        doc.chars += n * scale;
        held[name] = (held[name] ?? 0) + n * scale;
      }
    }
    const context = Object.values(origin).reduce((a, b) => a + b, 0) || 1;
    for (const [kind, n] of Object.entries(origin)) bump(kinds, kind).held += (step.reread * n) / context;
    for (const [name, n] of Object.entries(held)) {
      docs[name].reread += n;
      docs[name].held += (step.reread * n) / CHARS_PER_TOKEN / context;
    }
    bump(kinds, step.kind).held += step.output;
    const toolMs = Math.max(0, ...step.calls.map((call) => call.ms ?? 0));
    const stage = stageOf(Object.fromEntries(started), step.at);
    for (const into of [bump(kinds, step.kind), total]) {
      into.steps++;
      into.modelMs += step.modelMs;
      into.cost += step.reread + step.output;
    }
    total.toolMs += toolMs;
    for (const call of step.calls) {
      const own = bump(kinds, call.kind);
      own.calls++;
      own.toolMs += call.ms ?? 0;
    }
    // the step goes whole to the work it's part of: a new stage or checkout closes the last stretch
    if (stretch && (stretch.stage !== stage || stretch.checkout !== place)) work();
    stretch ??= { stage, from: step.at, to: step.at, cost: 0, ms: 0, steps: 0, kinds: {}, checkout: place };
    stretch.cost += step.reread + step.output;
    stretch.ms += step.modelMs + toolMs;
    stretch.steps++;
    stretch.to = step.at;
    stretch.kinds[step.kind] = (stretch.kinds[step.kind] ?? 0) + 1;
    if (commit) hold(commit);
  });
  if (stretch) work();
  const starts = Object.fromEntries(started);
  for (const item of [...happened, ...moments]) item.stage ??= stageOf(starts, item.at);
  // a compaction, message or wait is in the checkout the work before it was
  let last;
  for (const item of [...happened, ...moments].sort((a, b) => a.at - b.at)) {
    if (happened.includes(item)) last = item.checkout;
    else if (last) item.checkout = last;
  }
  const { steps: count, modelMs, toolMs, cost: spent } = total;
  return {
    ...span,
    steps: count,
    modelMs,
    toolMs,
    cost: Math.round(spent),
    singleReads,
    kinds: whole(kinds),
    starts,
    happened: [...happened, ...moments].sort((a, b) => a.at - b.at),
    docs: whole(docs),
  };
};

export const profileOfFile = (transcript, cost) => profileOf(jsonLines(readFileSync(transcript, "utf8")).rows, cost);

// A review agent's findings, read from the review file its brief names
// (lib's reviewFiles) of a kind its type writes (lib's REVIEW_KINDS: a
// round's brief names the other reviews too) that it wrote: the newest of them, changed since it
// started. Its pass (`label`: plan, round 1, recheck <n>, pass <n>; lib's
// passOf), the ids under its `## Findings` and what it left `toRecheck`.
// usage.mjs reads it at the agent's stop, as the next pass replaces the
// file; null when it names or wrote none.
export const findingsOf = (transcript, type) => {
  const rows = jsonLines(readFileSync(transcript, "utf8")).rows;
  const brief = rows.find((row) => row.type === "user");
  const began = Date.parse(brief?.timestamp);
  const path = reviewFiles(textOf(brief?.message?.content))
    .filter((one) => REVIEW_KINDS[type]?.includes(one.kind))
    .map((one) => one.path)
    .filter((one) => existsSync(one) && statSync(one).mtimeMs >= began)
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  if (!path) return null;
  const { plan, round, recheck, pass, toRecheck, sha } = passOf(path);
  const section = readFileSync(path, "utf8").split(/^## Findings\b.*$/m)[1]?.split(/^## /m)[0] ?? "";
  return {
    file: basename(path),
    label: plan ? "plan" : round !== null ? `round ${round}` : recheck !== null ? `recheck ${recheck}` : pass !== null ? `pass ${pass}` : null,
    sha,
    ids: [...new Set([...section.matchAll(/^(?:[-*]\s+|\*\*)?([FCUP]\d+)\b/gm)].map(([, id]) => id))],
    toRecheck,
  };
};
