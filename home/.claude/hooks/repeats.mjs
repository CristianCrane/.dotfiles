// The jobs agents rebuild by hand, counted from their transcripts (the
// dotfiles' docs/process.md, Repeated work). A job is one goal pursued
// across steps ("take a branch to a ready PR"), not one command:
// repeats-jobs.json, beside this file, names each job, says it in plain
// words, and gives the rules that find its calls. An episode is one go at
// a job by one agent: its first call to its last, its own calls (the
// members: fix work in between isn't the job's), the loops in it (a member
// turned down, failed, or run again), its cost (each step's cost split
// evenly over the step's calls; usage.mjs's weights), and whether a script
// did it (a member the job's `scripted` rule matches) or the agent built it
// by hand.
//
//   node ~/.claude/hooks/repeats.mjs [--since <day>] [--until <day>] [--save]
//
// counts every agent whose transcript starts in the window (default: the 7
// days before today) and prints each job's table, the hand-built share
// (deterministic jobs done by hand, of all agent cost), and the share of
// agent cost in no job (overall, and over the mechanical kinds: what the
// finder should be finding). --save writes the table and its numbers to
// ~/.claude/process/repeats/<until>.md and .json; a job whose scripted
// episodes loop more than its hand-built ones (a broken script) is a cause
// in that file, filed in the inbox through capture.mjs --report.
//
//   --sample <n> [--seed <n>] [--exclude <id>,…]   agents to label, at random
//   --render <id>,… --out <dir> [--set <name>]     their calls, for a labeller
//   --score <dir or fixtures file>,… [--keep <file>] the rules against the labels
//   --digest                                       unnamed mechanical runs, for the finder
//   --check                                        the counts beside usage.mjs's ledger
//
// A call is reduced once, the same for the rules, a labeller and the
// fixtures, which this public repo commits: its tool, steps.mjs's kind,
// how it went (a turn-down by TURNED_DOWN's label, or "other"), what it
// did (steps.mjs's factsOf: a `gh pr` verb, a commit, a test run or CI
// check, as profileOf's happened counts them),
// the shapes of the files it names, and its words: each kept only when on
// a fixed list of programs, subcommands, scripts and flags, every other
// word a "·". So no text an agent typed (a message, a name, a key) leaves
// the machine (D13, D43).
//
// The proof (process.md, Repeated work): a repeats-labeller, given a job's
// plain description and the rendered calls, marks the episodes it sees;
// --score sets the rules' episodes against them: caught (a labelled episode
// sharing a member with a counted one), extras (a counted episode sharing
// none), and cost (counted beside labelled, over the matched pairs). Labels
// from a labeller that read the rules (repeats-jobs.json or this file) are
// turned down. The kept labels and their calls, less their words, which no
// rule matches on, are fixtures/repeats-labels.json, which the hooks tests
// hold to the bar; a month's new labels, rendered with --set <YYYY-MM>, are
// scored as their own set beside it, then kept into it (--score <the
// fixture>,<the new folder> --keep <the fixture>).
//
// Agents only: a main session's turns are left out, as its work has no one
// goal to count.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { flagsOf, jsonLines, masked } from "./lib.mjs";
import { agentTranscripts as transcripts, callsOf, TURNED_DOWN } from "./steps.mjs";
import { ledger, percent, short, cost as weigh } from "./usage.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(homedir(), ".claude/process/repeats");
const DAY = 24 * 3600 * 1000;
export const JOBS = JSON.parse(readFileSync(join(HERE, "repeats-jobs.json"), "utf8")).jobs;
// the bar a job's rules meet before their counts are trusted (the spec's Q13)
export const BAR = { caught: 0.8, extras: 0.05, cost: 0.1 };
// the kinds of call (steps.mjs's kindOf) a script could take over; reading
// and editing are judgement's
const MECHANICAL = ["CI", "tests", "waits", "checks", "git", "other bash"];

// --- a call, reduced ------------------------------------------------------
// the words a reduced command keeps: programs, their subcommands, and the
// repos' scripts (empire-cleaning's package.json); with flags (a long one
// cut at its `=`, a short cluster of up to 4 letters: nothing glued on,
// as `-pHunter2` would be), numbers of up to 4 digits, the hooks' own
// scripts, and file shapes
const WORDS = new Set(
  [
    // programs and shell words
    "git gh pnpm npm npx node yarn tsx oxlint bash sh timeout sleep until while for in if then else elif fi do done wait uptime nproc rg grep cat head tail sed awk jq wc ls find fd echo printf cd mkdir rm cp mv touch curl kill pkill pgrep ps lsof ss docker psql nix tsc eslint prettier vitest playwright tee xargs sort uniq diff test true false export source env date stat command exit set trap readlink realpath basename dirname chmod ln which tr cut nohup time exec",
    // git's and gh's subcommands
    "add commit push pull fetch rebase merge checkout switch status log show branch worktree reset stash cherry-pick rev-parse remote config tag restore clone blame describe merge-base ls-files apply am revert clean pr run issue api repo search workflow release auth create ready edit checks view list watch comment close reopen rerun cancel download",
    // package scripts
    "install exec build lint typecheck dev start format check e2e dlx test:change test:full test:quick pr:shots format:check check:packages lint:unused db:up db:down db:reset db:logs db:generate db:migrate db:push db:seed db:studio email:dev knip",
    "&& || | ; ( ) $( > >> 2>&1 < !",
  ]
    .join(" ")
    .split(" "),
);
const HOOKS = new Set(readdirSync(HERE).filter((name) => /\.(m?js|sh)$/.test(name)));
// a file's shape: what the rules and a labeller may know of a path
const SHAPES = [
  ["pr-body", /pr-body[^/\s]*\.md$/],
  ["log", /\.log$/],
  ["task-output", /\/tasks\/[\w-]+\.output$/],
  ["test-report", /test-results|playwright-report/],
];
export const shapeOf = (path) => {
  const text = String(path ?? "");
  const shape = SHAPES.find(([, pattern]) => pattern.test(text))?.[0];
  if (shape) return shape;
  if (HOOKS.has(basename(text))) return basename(text);
  return /\.([a-z]{1,5})$/.exec(text)?.[0] ?? "path";
};
const wordOf = (word) => {
  if (WORDS.has(word) || /^\d{1,4}$/.test(word)) return word;
  const long = /^(--[a-z][a-z-]*)(=.*)?$/.exec(word);
  if (long && long[1].length <= 24) return long[1];
  if (/^-[a-zA-Z]{1,4}$/.test(word)) return word;
  if (/[/.]/.test(word) && !/["'`$]/.test(word)) return `<${shapeOf(word)}>`;
  return "·";
};
// a command's words, reduced, its runs of "·" one
export const wordsOf = (command) =>
  masked(command)
    .replace(/\n/g, " ; ")
    .replace(/(&&|\|\||\$\(|[;|()])/g, " $1 ")
    .split(/\s+/)
    .filter(Boolean)
    .map(wordOf)
    .filter((word, i, all) => word !== "·" || all[i - 1] !== "·")
    .join(" ");
// the programs a reduced command runs, `git push`, `gh pr`, `pnpm
// test:change`, `node usage.mjs`: what the rules and the digest group by.
// A head is only listed words, a hook's file name and headOf's two flags
// (never another flag or a number, which could be anything glued to a
// dash), so it is safe to commit (D43).
const LEAD = new Set(["·", "timeout", "env", "command", "nohup", "time", "exec", "if", "elif", "then", "else", "do", "while", "until", "!", "{"]);
export const listed = (word) => WORDS.has(word) && /^[a-z]/.test(word);
// the tools a package manager runs (`pnpm vitest`, `pnpm exec vitest`,
// `npx vitest`), each read as the tool
const BINS = new Set(["tsx", "oxlint", "tsc", "eslint", "prettier", "vitest", "playwright", "knip"]);
// a formatter or linter that rewrites files (`prettier --write`) does
// another job than one that checks them; `node --test` runs tests
const headOf = (program, rest) =>
  ["prettier", "eslint", "oxlint"].includes(program) && rest.some((word) => ["--write", "--fix", "-w"].includes(word))
    ? `${program} --write`
    : program === "node" && rest.includes("--test")
      ? "node --test"
      : program;
// the first word after a program's flags and their values (`git -C <path>
// push`, `gh -R · pr`, `pnpm --filter · test:change`): a flag's value is
// a word after it that is no flag and not listed
const subcommandOf = (rest) => {
  let k = 0;
  while (rest[k]?.startsWith("-")) {
    k++;
    if (rest[k] !== undefined && !rest[k].startsWith("-") && !listed(rest[k])) k++;
  }
  return rest[k];
};
export const headsOf = (words) =>
  words
    .split(/ (?:(?:&&|\|\||\$\(|[;|()]) )+/)
    .map((part) => {
      const all = part.split(" ").filter(Boolean);
      let i = 0;
      while (i < all.length && (LEAD.has(all[i]) || (/^\d+$/.test(all[i]) && all[i - 1] === "timeout"))) i++;
      const [program, ...rest] = all.slice(i);
      if (!listed(program) || ["cd", "export", "echo", "true", "set", "fi", "done"].includes(program)) return null;
      if (["prettier", "eslint", "oxlint"].includes(program) || (program === "node" && rest.includes("--test"))) return headOf(program, rest);
      // a hook run by node or a shell (`node --permission … <usage.mjs>`)
      const hook = ["node", "bash", "sh"].includes(program) && rest.map((word) => word.replace(/^<|>$/g, "")).find((word) => HOOKS.has(word));
      if (hook) return `${program} ${hook}`;
      if (!["git", "gh", "pnpm", "npm", "npx"].includes(program)) return program;
      // a package script run by name (`pnpm --filter · run check`) is the script
      const first = subcommandOf(rest);
      const next = ["pnpm", "npm"].includes(program) && first === "run" ? subcommandOf(rest.slice(rest.indexOf("run") + 1)) : first;
      // a tool run through its package manager is that tool
      const after = program === "npx" ? rest.slice(rest.indexOf(next)) : ["exec", "dlx"].includes(next) ? rest.slice(rest.indexOf(next) + 1) : BINS.has(next) ? rest.slice(rest.indexOf(next)) : null;
      const tool = after && subcommandOf(after);
      if (BINS.has(tool)) return headOf(tool, after.slice(after.indexOf(tool) + 1));
      return listed(next) && program !== "npx" ? `${program} ${next}` : program;
    })
    .filter(Boolean);

// a call as everything here sees it (the header's "reduced")
export const reduce = (call, at, share) => {
  const input = call.input ?? {};
  const command = call.name === "Bash" ? String(input.command ?? "") : "";
  const hidden = masked(command);
  const status = call.refused !== undefined ? "turned down" : call.failed ? "failed" : "ok";
  const one = { at, tool: call.name, kind: call.kind, status };
  if (status === "turned down") one.why = TURNED_DOWN.find(([phrase]) => phrase.test(call.refused))?.[1] ?? "other";
  if (call.background) one.background = true;
  if (call.name === "Bash") {
    one.words = wordsOf(command);
    one.heads = headsOf(one.words);
    // what it did, as callsOf's factsOf set it
    for (const fact of ["pr", "commit", "test", "ci"]) if (call[fact]) one[fact] = call[fact];
    const files = [...new Set(hidden.split(/[\s;|&()<>=]+/).filter((word) => /[/.]/.test(word) && !/["'`$]/.test(word)).map(shapeOf))].filter((shape) => SHAPES.some(([name]) => name === shape));
    if (files.length) one.files = files;
  } else if (input.file_path ?? input.notebook_path) one.files = [shapeOf(input.file_path ?? input.notebook_path)];
  else if (call.name === "Agent") one.words = /^[\w:-]{1,40}$/.test(input.subagent_type ?? "") ? input.subagent_type : "general-purpose";
  else if (call.name === "Skill") one.words = /^[\w:-]{1,40}$/.test(input.skill ?? "") ? input.skill : "·";
  one.cost = share;
  return one;
};
// an agent's calls, reduced; `at` is step.call, each from 1
export const reducedOf = (steps) =>
  steps.flatMap((step, s) => step.calls.map((call, c) => reduce(call, `${s + 1}.${c + 1}`, Math.round((step.reread + step.output) / step.calls.length))));

// --- agents ---------------------------------------------------------------
// an agent from its transcript: its id, type (meta.json), start, whole
// cost (replies included), and calls
const agentOf = ({ path, id }) => {
  const { steps } = callsOf(jsonLines(readFileSync(path, "utf8")).rows, (tokens) => weigh({ ...tokens, agent: id }));
  let type = "general-purpose";
  try {
    type = JSON.parse(readFileSync(path.replace(/\.jsonl$/, ".meta.json"), "utf8")).agentType ?? type;
  } catch {}
  return { id, type, from: steps[0]?.at ?? null, cost: Math.round(steps.reduce((sum, step) => sum + step.reread + step.output, 0)), calls: reducedOf(steps) };
};
const agentsIn = (since, until) =>
  transcripts(since)
    .map(agentOf)
    .filter((agent) => agent.from !== null && agent.from >= since && agent.from < until);

// --- episodes -------------------------------------------------------------
// A rule matches a call when each field it gives does: tool, kind, status
// (one or a list); pr, heads, files (one or a list, any of the call's);
// commit, test, ci (true).
const one = (want, got) => want === undefined || [].concat(want).includes(got);
const some = (want, got) => want === undefined || [].concat(want).some((item) => (got ?? []).includes(item));
const flag = (want, got) => want === undefined || want === Boolean(got);
const matches = (rule, call) =>
  one(rule.tool, call.tool) &&
  one(rule.kind, call.kind) &&
  one(rule.status, call.status) &&
  some(rule.pr, call.pr) &&
  some(rule.heads, call.heads) &&
  some(rule.files, call.files) &&
  flag(rule.commit, call.commit) &&
  flag(rule.test, call.test) &&
  flag(rule.ci, call.ci);
const any = (rules, call) => (rules ?? []).some((rule) => matches(rule, call));
const stepOf = (at) => Number(at.split(".")[0]);
const shapeOfCall = (call) => `${call.tool} ${call.words ?? (call.files ?? []).join(" ")}`;

// One job's episodes in one agent's calls. An episode opens at a member
// the job's `starts` match (with none given, a member rule marked
// `start`; with neither, any member); takes each member
// after it; and closes at a call its `ends` match (taken, if a member), or
// once `idle` steps pass with no member, or at the agent's end. A call
// its `except` match is no member. One with
// no member its `needs` match, when given, is dropped.
export const episodesOf = (calls, job) => {
  const marked = job.members.filter((rule) => rule.start);
  const starts = job.starts ?? (marked.length ? marked : undefined);
  const episodes = [];
  let open = null;
  const close = () => {
    if (!open) return;
    const { members } = open;
    // an episode that never did the job's core step isn't one (a push before any PR)
    if (job.needs && !members.some((call) => any(job.needs, call))) return void (open = null);
    const shapes = new Set();
    let reruns = 0;
    for (const call of members.filter((member) => member.status === "ok")) {
      if (shapes.has(shapeOfCall(call))) reruns++;
      shapes.add(shapeOfCall(call));
    }
    const turnedDown = members.filter((call) => call.status === "turned down").length;
    const failed = members.filter((call) => call.status === "failed").length;
    episodes.push({
      job: job.name,
      from: members[0].at,
      to: members.at(-1).at,
      members: members.map((call) => call.at),
      steps: new Set(members.map((call) => stepOf(call.at))).size,
      cost: members.reduce((sum, call) => sum + call.cost, 0),
      loops: turnedDown + failed + reruns,
      turnedDown,
      failed,
      reruns,
      scripted: members.some((call) => any(job.scripted, call)),
    });
    open = null;
  };
  for (const call of calls) {
    if (open && stepOf(call.at) - open.last > job.idle) close();
    const member = any(job.members, call) && !any(job.except, call);
    const ends = any(job.ends, call);
    if (!member) {
      if (ends) close();
      continue;
    }
    if (!open && starts && !any(starts, call)) continue;
    open ??= { members: [], last: 0 };
    open.members.push(call);
    open.last = stepOf(call.at);
    if (ends) close();
  }
  close();
  return episodes;
};

// --- count ----------------------------------------------------------------
const median = (numbers) => {
  const sorted = [...numbers].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : 0;
};
const sum = (list, key) => list.reduce((total, item) => total + item[key], 0);

export const countOf = (agents, jobs = JOBS) => {
  const all = sum(agents, "cost");
  const counted = jobs.map((job) => {
    const episodes = agents.flatMap((agent) => episodesOf(agent.calls, job).map((episode) => ({ ...episode, agent: agent.id, type: agent.type })));
    const side = (list) => ({ episodes: list.length, cost: sum(list, "cost"), loops: sum(list, "loops") });
    return {
      name: job.name,
      deterministic: job.deterministic,
      agents: new Set(episodes.map((episode) => episode.agent)).size,
      episodes: episodes.length,
      calls: episodes.reduce((total, episode) => total + episode.members.length, 0),
      steps: median(episodes.map((episode) => episode.steps)),
      loops: sum(episodes, "loops"),
      turnedDown: sum(episodes, "turnedDown"),
      cost: sum(episodes, "cost"),
      hand: side(episodes.filter((episode) => !episode.scripted)),
      scripted: side(episodes.filter((episode) => episode.scripted)),
      list: episodes,
    };
  });
  // a call is named when any job's episode holds it
  let named = 0;
  let mechanical = 0;
  let mechanicalNamed = 0;
  for (const agent of agents) {
    const held = heldBy(counted, agent.id);
    for (const call of agent.calls) {
      const isMechanical = MECHANICAL.includes(call.kind);
      if (isMechanical) mechanical += call.cost;
      if (!held.has(call.at)) continue;
      named += call.cost;
      if (isMechanical) mechanicalNamed += call.cost;
    }
  }
  const hand = counted.filter((job) => job.deterministic).reduce((total, job) => total + job.hand.cost, 0);
  return { agents: agents.length, cost: all, hand, unnamed: all - named, mechanical, mechanicalUnnamed: mechanical - mechanicalNamed, jobs: counted };
};
// the calls an agent's episodes hold, by `at`
const heldBy = (jobs, agent) => new Set(jobs.flatMap((job) => job.list.filter((episode) => episode.agent === agent).flatMap((episode) => episode.members)));

// a job whose scripted episodes loop more than its hand-built ones, with 5
// scripted at least: the script may be broken (the spec's Upkeep)
const brokenOf = (count) => count.jobs.filter(({ hand, scripted }) => scripted.episodes >= 5 && hand.episodes && scripted.loops / scripted.episodes > hand.loops / hand.episodes);

// the saved table: capture.mjs --report's shape (a `Project:` line, the
// heading, and a cause a broken script, each with its Fix)
const tableOf = (count, since, until) => {
  const broken = brokenOf(count);
  const perEpisode = ({ loops, episodes }) => (episodes ? (loops / episodes).toFixed(1) : "-");
  return [
    `# Repeated work: ${since} to ${until}`,
    "",
    "Project: dotfiles",
    "",
    `${count.agents} agents, ${short(count.cost)} weighted. Hand-built share (deterministic jobs done by hand, of all agent cost): **${percent(count.hand, count.cost)}**. In no named job: ${percent(count.unnamed, count.cost)} of all agent cost, ${percent(count.mechanicalUnnamed, count.mechanical)} of its mechanical calls' (${MECHANICAL.join(", ")}).`,
    "",
    "| job | agents | episodes | median steps | loops | turned down | cost | share | by hand (episodes, cost, loops each) | scripted (episodes, cost, loops each) |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...count.jobs.map((job) => {
      const side = (one) => `${one.episodes}, ${short(one.cost)}, ${perEpisode(one)}`;
      return `| ${job.name} | ${job.agents} | ${job.episodes} | ${job.steps} | ${job.loops} | ${job.turnedDown} | ${short(job.cost)} | ${percent(job.cost, count.cost)} | ${side(job.hand)} | ${side(job.scripted)} |`;
    }),
    ...(broken.length
      ? [
          "",
          "## Causes",
          "",
          ...broken.flatMap((job, i) => [
            `${i + 1}. **${job.name}: its scripted episodes loop ${perEpisode(job.scripted)} times each, its hand-built ones ${perEpisode(job.hand)}**`,
            "   Fix: the script may be broken; read its scripted episodes' turn-downs and failures, then fix or drop it.",
          ]),
        ]
      : []),
  ].join("\n");
};

// --- proof ----------------------------------------------------------------
// a seeded random pick (mulberry32), so a sample can be drawn again
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
// n agents with 10 calls or more, each picked at random: three in four
// builders (whose work holds most of both first jobs), half the rest
// general-purpose, the rest any other type
export const sampleOf = (agents, n, seed, exclude = []) => {
  const next = random(seed);
  const pool = agents.filter((agent) => agent.calls.length >= 10 && !exclude.includes(agent.id)).sort((a, b) => a.id.localeCompare(b.id));
  const draw = (list, k) => {
    const left = [...list];
    const out = [];
    while (out.length < k && left.length) out.push(left.splice(Math.floor(next() * left.length), 1)[0]);
    return out;
  };
  const builders = draw(pool.filter((agent) => agent.type === "builder"), Math.round((n * 3) / 4));
  const general = draw(pool.filter((agent) => agent.type === "general-purpose"), Math.round((n - builders.length) / 2));
  const others = draw(pool.filter((agent) => !["builder", "general-purpose"].includes(agent.type)), n - builders.length - general.length);
  return [...builders, ...general, ...others];
};

// what a labeller reads: one line a call, nothing of the rules or of what
// the matchers said
export const renderOf = (agent) =>
  agent.calls
    .map((call) => {
      const status = call.status === "ok" ? "" : `[${call.status}${call.why ? `: ${call.why}` : ""}] `;
      const what = call.words ?? (call.files ?? []).map((file) => `<${file}>`).join(" ");
      return `${call.at} ${call.tool} ${status}${call.background ? "[background] " : ""}${what}`.trimEnd();
    })
    .join("\n");

// A labeller's episodes against the rules', for one job over the labelled
// agents (one set of them, tune or held out, when given): caught, extras,
// and cost off, with the misses and extras listed.
export const scoreOf = (fixtures, job, set) => {
  const labelledAgents = fixtures.agents.filter((agent) => (!set || agent.set === set) && fixtures.labels?.[job.name]?.[agent.id]);
  const score = { job: job.name, set: set ?? "all", agents: labelledAgents.length, labelled: 0, counted: 0, caught: 0, extras: 0, misses: [], extra: [] };
  let labelledCost = 0;
  let countedCost = 0;
  const errors = [];
  for (const agent of labelledAgents) {
    const costOf = new Map(agent.calls.map((call) => [call.at, call.cost]));
    const ours = episodesOf(agent.calls, job);
    const theirs = fixtures.labels[job.name][agent.id].map((episode) => new Set(episode.calls));
    score.labelled += theirs.length;
    score.counted += ours.length;
    for (const calls of theirs) {
      const hit = ours.filter((mine) => mine.members.some((at) => calls.has(at)));
      if (!hit.length) {
        score.misses.push(`${agent.id} ${[...calls][0]}..${[...calls].at(-1)}`);
        continue;
      }
      score.caught++;
      const mine = sum(hit, "cost");
      const their = [...calls].reduce((total, at) => total + (costOf.get(at) ?? 0), 0);
      labelledCost += their;
      countedCost += mine;
      if (their) errors.push(Math.abs(mine - their) / their);
    }
    for (const mine of ours)
      if (!theirs.some((calls) => mine.members.some((at) => calls.has(at)))) {
        score.extras++;
        score.extra.push(`${agent.id} ${mine.from}..${mine.to}`);
      }
  }
  return {
    ...score,
    caught: score.labelled ? score.caught / score.labelled : 1,
    extras: score.counted ? score.extras / score.counted : 0,
    cost: labelledCost ? Math.abs(countedCost - labelledCost) / labelledCost : 0,
    medianError: median(errors),
  };
};
export const meets = (score) => score.caught >= BAR.caught && score.extras <= BAR.extras && score.cost <= BAR.cost;

// the labeller that wrote `labels`, a full path (its transcript holds a
// Write of it), and whether it read the rules
const RULES = /repeats-jobs\.json|hooks\/repeats\.mjs|\brepeats\.mjs\b/;
const sawRules = (labels) => {
  const since = statSync(labels).mtimeMs - DAY;
  for (const found of transcripts(since)) {
    const text = readFileSync(found.path, "utf8");
    if (!text.includes(labels)) continue;
    const { steps } = callsOf(jsonLines(text).rows, () => 0);
    const calls = steps.flatMap((step) => step.calls);
    if (!calls.some((call) => call.name === "Write" && call.input?.file_path === labels)) continue;
    return { agent: found.id, saw: calls.some((call) => call.name !== "Write" && RULES.test(JSON.stringify(call.input ?? {}))) };
  }
  return { agent: null, saw: false };
};

// a --render folder (calls.json, and each labeller's labels-*.json) or a
// fixtures file, as one: { agents, labels: { <job>: { <agent>: [episodes] } } }
const loadOf = (given) => {
  const path = resolve(given);
  if (!statSync(path).isDirectory()) return { fixtures: JSON.parse(readFileSync(path, "utf8")), notes: [] };
  const fixtures = JSON.parse(readFileSync(join(path, "calls.json"), "utf8"));
  fixtures.labels = {};
  const notes = [];
  for (const name of readdirSync(path).filter((file) => /^labels-.+\.json$/.test(file)).sort()) {
    const file = join(path, name);
    const { agent, saw } = sawRules(file);
    if (saw) {
      notes.push(`turned down ${name}: its labeller (${agent}) read the rules`);
      continue;
    }
    // labels whose labeller isn't found can't be checked: out too
    if (!agent) {
      notes.push(`turned down ${name}: no labeller's transcript holds a Write of it, so what it read can't be checked`);
      continue;
    }
    const { job, agents } = JSON.parse(readFileSync(file, "utf8"));
    for (const { agent: id, episodes } of agents) (fixtures.labels[job] ??= {})[id] = episodes.map(({ calls }) => ({ calls }));
  }
  return { fixtures, notes };
};

// --- digest, for the finder -----------------------------------------------
// Runs of an agent's mechanical calls no job holds (up to 2 other calls
// inside one), grouped across agents by the program that cost most in the
// run; the costliest groups seen in 3 agents or more, each with 3 runs
// quoted. Grouped by every program a run holds, 1,684 groups each held one
// run or two, and the top 25 reached 3.1M of the 114M unnamed mechanical
// cost (2026-11-18 to 12-02); by its costliest, 71.9M. The header says how
// much the groups shown reach, so a finder that sees little says so.
export const digestOf = (agents, count, top = 25) => {
  const groups = new Map();
  let unnamed = 0;
  for (const agent of agents) {
    const held = heldBy(count.jobs, agent.id);
    let run = null;
    let gap = 0;
    const end = () => {
      if (run && run.length >= 2) {
        const by = new Map();
        for (const call of run) for (const head of (call.heads ?? [call.tool]).slice(0, 1)) by.set(head, (by.get(head) ?? 0) + call.cost);
        const key = [...by].sort((a, b) => b[1] - a[1])[0][0];
        if (!groups.has(key)) groups.set(key, { key, runs: 0, agents: new Set(), calls: 0, cost: 0, samples: [] });
        const group = groups.get(key);
        group.runs++;
        group.agents.add(agent.id);
        group.calls += run.length;
        group.cost += sum(run, "cost");
        if (group.samples.length < 3 && !group.samples.some((sample) => sample.agent === agent.id)) group.samples.push({ agent: agent.id, type: agent.type, calls: run });
      }
      run = null;
      gap = 0;
    };
    for (const call of agent.calls) {
      if (MECHANICAL.includes(call.kind) && !held.has(call.at)) {
        unnamed += call.cost;
        (run ??= []).push(call);
        gap = 0;
      } else if (run && ++gap > 2) end();
    }
    end();
  }
  const ranked = [...groups.values()].filter((group) => group.agents.size >= 3).sort((a, b) => b.cost - a.cost).slice(0, top);
  return [
    `# Unnamed mechanical work: ${ranked.length} groups`,
    "",
    `Runs of an agent's mechanical calls (CI, tests, waits, checks, git, other Bash) that no named job holds, grouped by the program that cost most in the run, costliest first; each with 3 runs quoted, one call a line (as a labeller reads them: words off the fixed list are ·). These groups hold ${short(sum(ranked, "cost"))} of the ${short(unnamed)} weighted the window's unnamed mechanical calls cost.`,
    "",
    ...ranked.flatMap((group, i) => [
      `## ${i + 1}. ${group.key}`,
      "",
      `${group.runs} runs, ${group.agents.size} agents, ${group.calls} calls, ${short(group.cost)} weighted.`,
      "",
      ...group.samples.flatMap((sample) => [`- agent ${sample.agent} (${sample.type}):`, "  ```", ...renderOf(sample).split("\n").map((line) => `  ${line}`), "  ```"]),
      "",
    ]),
  ].join("\n");
};

// --- cross-check ----------------------------------------------------------
// What usage.mjs's ledger says of the same agents (their latest steps
// row's `happened`, their messages' cost) beside what the counter's
// episodes hold: test runs and CI checks (so each is a member of "prove a
// change" or "branch to ready PR"), PR creates and readies, and the
// agent's cost from its transcript.
export const checkOf = (agents, count, book = ledger()) => {
  const messages = new Map();
  for (const row of book.messages) if (row.agent) messages.set(row.agent, (messages.get(row.agent) ?? 0) + weigh(row));
  const rows = [];
  const total = { agents: 0, tests: [0, 0], ci: [0, 0], create: [0, 0], ready: [0, 0], cost: [0, 0] };
  for (const agent of agents) {
    const steps = book.steps.get(agent.id);
    if (!steps?.happened) continue;
    const held = heldBy(count.jobs, agent.id);
    const ran = agent.calls.filter((call) => held.has(call.at) && call.status !== "turned down");
    const happened = (what, action) => steps.happened.filter((item) => item.what === what && (!action || item.action === action)).length;
    const theirs = { tests: happened("tests"), ci: happened("ci"), create: happened("pr", "create"), ready: happened("pr", "ready"), cost: Math.round(messages.get(agent.id) ?? 0) };
    const ours = {
      tests: ran.filter((call) => call.test).length,
      ci: ran.filter((call) => call.ci).length,
      create: ran.filter((call) => call.status === "ok" && call.pr?.includes("create")).length,
      ready: ran.filter((call) => call.status === "ok" && call.pr?.includes("ready")).length,
      cost: agent.cost,
    };
    total.agents++;
    for (const key of Object.keys(theirs)) {
      total[key][0] += ours[key];
      total[key][1] += theirs[key];
    }
    const off = Object.keys(theirs).filter((key) => (key === "cost" ? Math.abs(ours.cost - theirs.cost) > 0.02 * theirs.cost : ours[key] !== theirs[key]));
    if (off.length) rows.push({ agent: agent.id, type: agent.type, off: Object.fromEntries(off.map((key) => [key, [ours[key], theirs[key]]])) });
  }
  return { total, rows };
};

// --- the command ----------------------------------------------------------
if (import.meta.main) {
  const RUNS = "[--since <day>] [--until <day>] [--save] | --sample <n> [--seed <n>] [--exclude <id>,…] | --render <id>,… --out <dir> [--set <name>] | --score <dir or file> [--keep <file>] | --digest | --check";
  const { values: flags } = flagsOf("repeats", RUNS, {
    options: {
      since: { type: "string" },
      until: { type: "string" },
      save: { type: "boolean" },
      sample: { type: "string" },
      seed: { type: "string", default: "1" },
      exclude: { type: "string", default: "" },
      render: { type: "string" },
      out: { type: "string" },
      set: { type: "string" },
      score: { type: "string" },
      keep: { type: "string" },
      digest: { type: "boolean" },
      check: { type: "boolean" },
    },
  });
  const dayOf = (text, name) => {
    const at = Date.parse(`${text}T00:00`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(at)) {
      console.error(`repeats: --${name} takes a day, YYYY-MM-DD, not ${text}`);
      process.exit(1);
    }
    return at;
  };
  const until = flags.until ?? new Date().toLocaleDateString("sv");
  const untilAt = dayOf(until, "until");
  const since = flags.since ?? new Date(untilAt - 7 * DAY).toLocaleDateString("sv");
  const sinceAt = dayOf(since, "since");
  const pct = (n) => `${Math.round(100 * n)}%`;

  if (flags.score) {
    // each folder or fixtures file, merged (a later agent's calls and labels win)
    const fixtures = { agents: [], labels: {} };
    const notes = [];
    for (const path of flags.score.split(",")) {
      const loaded = loadOf(path);
      notes.push(...loaded.notes);
      const ids = new Set(loaded.fixtures.agents.map((agent) => agent.id));
      fixtures.agents = [...fixtures.agents.filter((agent) => !ids.has(agent.id)), ...loaded.fixtures.agents];
      for (const [job, labels] of Object.entries(loaded.fixtures.labels ?? {})) Object.assign((fixtures.labels[job] ??= {}), labels);
    }
    const lines = [...notes];
    let below = false;
    for (const job of JOBS)
      for (const set of [undefined, ...new Set(fixtures.agents.map((agent) => agent.set).filter(Boolean))]) {
        const score = scoreOf(fixtures, job, set);
        if (!score.agents) continue;
        lines.push(
          `${job.name} (${score.set}, ${score.agents} agents): ${score.labelled} labelled, ${score.counted} counted; caught ${pct(score.caught)} (bar ${pct(BAR.caught)}), extras ${pct(score.extras)} (bar ${pct(BAR.extras)}), cost off by ${pct(score.cost)} (bar ${pct(BAR.cost)}; median episode ${pct(score.medianError)}): ${meets(score) ? "meets the bar" : "below the bar"}`,
          ...score.misses.map((miss) => `  missed ${miss}`),
          ...score.extra.map((extra) => `  extra ${extra}`),
        );
        if (!meets(score)) below = true;
      }
    console.log(lines.join("\n"));
    if (flags.keep) writeFileSync(flags.keep, JSON.stringify({ ...fixtures, agents: fixtures.agents.map(({ calls, ...agent }) => ({ ...agent, calls: calls.map(({ words, ...call }) => call) })) }) + "\n");
    process.exitCode = below ? 1 : 0;
  } else if (flags.render) {
    if (!flags.out) {
      console.error("repeats: --render needs --out <dir>");
      process.exit(1);
    }
    const ids = flags.render.split(",");
    const agents = transcripts(0).filter((found) => ids.includes(found.id)).map(agentOf);
    mkdirSync(flags.out, { recursive: true });
    for (const agent of agents) writeFileSync(join(flags.out, `${agent.id}.txt`), renderOf(agent) + "\n");
    const kept = ids.map((id) => agents.find((agent) => agent.id === id)).filter(Boolean);
    writeFileSync(join(flags.out, "calls.json"), JSON.stringify({ agents: kept.map(({ id, type, calls }) => ({ id, type, ...(flags.set && { set: flags.set }), calls })) }) + "\n");
    const missing = ids.filter((id) => !agents.some((agent) => agent.id === id));
    console.log(`Rendered ${agents.length} of ${ids.length} agents to ${flags.out}${missing.length ? `; no transcript for ${missing.join(", ")}` : ""}.`);
  } else {
    const agents = agentsIn(sinceAt, untilAt);
    if (flags.sample) {
      const picked = sampleOf(agents, Number(flags.sample), Number(flags.seed), flags.exclude.split(",").filter(Boolean));
      console.log(picked.map((agent) => `${agent.id} ${agent.type} ${agent.calls.length} calls`).join("\n"));
    } else {
      const count = countOf(agents);
      if (flags.digest) console.log(digestOf(agents, count));
      else if (flags.check) {
        const { total, rows } = checkOf(agents, count);
        console.log(
          [
            `Beside usage.mjs's ledger: ${total.agents} of ${agents.length} agents have a steps row (in episodes / the ledger's).`,
            ...["tests", "ci", "create", "ready", "cost"].map((key) => `- ${key}: ${short(total[key][0])} / ${short(total[key][1])}`),
            rows.length ? `${rows.length} agents differ:` : "Every agent agrees.",
            ...rows.map((row) => `  ${row.agent} ${row.type}: ${Object.entries(row.off).map(([key, [ours, theirs]]) => `${key} ${short(ours)}/${short(theirs)}`).join(", ")}`),
          ].join("\n"),
        );
      } else {
        const table = tableOf(count, since, until);
        console.log(table);
        if (flags.save) {
          mkdirSync(OUT, { recursive: true });
          const saved = join(OUT, `${until}.md`);
          writeFileSync(saved, table + "\n");
          // each episode by agent, so a process review cites its workstream's
          // (process-reviewer.md); calls by step.call, as a labeller reads them
          const episodes = ({ list, ...job }) => ({ ...job, list: list.map(({ agent, type, from, to, steps, cost, loops, turnedDown, scripted }) => ({ agent, type, from, to, steps, cost: Math.round(cost), loops, turnedDown, scripted })) });
          writeFileSync(join(OUT, `${until}.json`), JSON.stringify({ since, until, ...count, jobs: count.jobs.map(episodes) }) + "\n");
          console.log(`Saved to ${saved} and .json.`);
          if (brokenOf(count).length) console.log(execFileSync(process.execPath, [join(HERE, "capture.mjs"), "--report", saved], { encoding: "utf8" }).trim());
        }
      }
    }
  }
}
