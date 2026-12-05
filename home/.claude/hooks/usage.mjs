// Records the tokens each agent and main session spends, so a finished
// workstream's update can say what it cost, and an audit still has the
// numbers once Claude Code deletes the transcripts (cleanupPeriodDays, 30
// days by default; keeping them longer costs disk: 917M of them in 19 days).
// From the SubagentStop and Stop hooks (`--hook`) it appends to
// ~/.claude/usage/ledger.jsonl, never a prompt or a reply:
// - a "message" row per assistant message the transcript gained since its
//   last stop (each transcript's offset is kept in usage/offsets/): its id,
//   time, session, agent, model and token counts, with the part of its
//   cache write that went to the 1-hour cache (cacheWrite1h): main
//   sessions write the 1-hour cache and agents the 5-minute one, which
//   costs less (every day 2026-11-09 to 11-18). A row recorded before
//   cacheWrite1h (2026-11-18) is weighed by that: an agent's write as
//   5-minute, a main session's as 1-hour
// - a "compact" row per compaction the transcript gained: its uuid as id,
//   its trigger (auto or manual) and the context it compacted (preTokens)
// - an "agent" row per agent stop: its parent, depth, type, description,
//   effort and cwd, from the input and the meta.json beside its transcript;
//   a "session" row per main session stop, with its cwd. Either has `load`,
//   the machine's 1-minute load average as it stopped (stops came a median
//   49 s apart, 2026-11-22 to 25, so they sample a run's load), and says
//   `unreadable` when the new lines held some it couldn't read, which it
//   skips (a run of NULs a crash left)
// - a "steps" row per agent stop, after its agent row: where the agent's
//   time and tokens went so far, from its whole transcript (steps.mjs's
//   profile, ~0.6 s for a 9-hour builder's). The latest one stands for the
//   agent. A review agent's (steps.mjs ROUND) has its `findings` too, read
//   from its review file at its stop (steps.mjs findingsOf)
// - a "fork" row per stop of Claude Code's own progress summary: while a
//   background agent works, every ~30 s it forks the agent for one turn to
//   summarize it (forkLabel "agent_summary", skipTranscript, in 2.1.308's
//   bundle), and that fork stops with agent_type "" and a transcript path
//   never written (seen live 2026-11-10). Its tokens are in no transcript,
//   so the report counts the forks and can't sum them. A fork names no
//   parent, so its row keeps the ids of the agents running as it stopped
//   (the input's background_tasks, ids only): one of them is the one it
//   summarized
// - an "error" row when recording fails, with the event and agent type, which
//   the report counts: a record lost can't be rebuilt once the transcript is
//   gone
// A resumed or forked session's transcript repeats the earlier one's
// messages under its own id (523 of 19,271 message ids sat in two of
// empire-cleaning's transcripts, 2026-11-10), so the report counts each
// message id, and each compaction's, once; that also absorbs a message
// appended twice by two stops at once. An agent stops up to 3 times (waiting on its own agents, then done): each
// stop records only the messages new since the last (an offset per
// transcript), and reads the whole transcript again for its steps row.
//
// From UserPromptSubmit (`--hook`), in a main session, it also names the
// merged PRs due a process review (`reviewsDue`, below).
//
// From UserPromptSubmit and PostToolUse on Agent (`--hook` too), in a main
// session only, it brings a finished agent's "What happened" (`summary`)
// into the main session's context, so the update to the user carries it
// with nobody asking (~40 ms on every prompt and
// every Agent return, node's start most of it; on every task notification,
// a background shell's too, the ledger's parse as well, ~0.22 s for a
// 15 MB ledger; medians of 7 at a load of 0.2 to 0.5 on 12 cores,
// 2026-11-25): a background agent's on the
// prompt that is its `<task-notification>` (each `<task-id>` with rows),
// a foreground one's on its Agent call's return (`status: "completed"`
// and its `agentId`). The agent's last stop is recorded before either
// fires. In an agent it stays silent: its reviewers' reports would sit in
// its context, reread at every later step.
//
// From the SessionStart hook (`--hook` too) it says when the weekly token
// review is due: in a main session's startup (not a resume, clear, compact
// or an agent) once 7 days have passed since both the newest entry of the
// review's log (docs/token-review.md in the dotfiles, found from this
// file's real path, so a worktree's copy reads its own) and the last time
// it said so (usage/review-offered). Once a week, then, whether or not the
// review runs; otherwise it reads two small files and prints nothing.
//
// It is also the status line (`--status`, settings.json's statusLine): the
// model, how full the context is, and the plan's two windows,
// from the input Claude Code gives a status line
// (code.claude.com/docs/en/statusline, Available data: `rate_limits`,
// five_hour and seven_day, each a used_percentage and a resets_at in epoch
// seconds; absent until a session's first reply, seen in 2.1.308). Each
// reading of the windows that differs from the last is appended to
// ~/.claude/usage/windows.jsonl.
//
// By hand:
//
//   node ~/.claude/hooks/usage.mjs --agent <id>             one workstream's What happened (`summary`), its Tokens line (its share of each window), then where it went (`breakdown`)
//   node ~/.claude/hooks/usage.mjs --record <id>[,<id>…]    what one workstream did, item by item, as JSON for a process review (`recordOf`); a change built in phases, each phase's, with the churn across them; with `--worktree`, only what it did in those worktrees (`scoped`: an agent that went on to another PR)
//   node ~/.claude/hooks/usage.mjs [--since <YYYY-MM-DD>]   each workstream and main session since then, in token counts and weighted (default: today)
//   node ~/.claude/hooks/usage.mjs --week [--since <YYYY-MM-DD>]   the weekly review's measures: the 7 days from then beside the 7 before (default: the 7 days before today)
//   node ~/.claude/hooks/usage.mjs --restep [<id>…]         each agent's steps row (or these agents') read again from its transcript, after steps.mjs changes how it reads the calls (`restep`)
//   node ~/.claude/hooks/usage.mjs --due                    the merged PRs due a process review, refreshed unless fresh (`refreshDue`, below; also an async UserPromptSubmit entry, its output dropped)
//
// A workstream is an agent with every agent it started in turn (its
// change-reviewers, say).
//
// The weekly report is the same measures every week, so one week can be
// set against another. Exact: active days, context per turn, agents,
// compactions, progress summaries, and merged PRs (gh's search for the account's own,
// in every repo); and by agent type, from each agent's latest steps row:
// steps per agent, weighted per step, the share of single reads (steps.mjs)
// beside the 2026-11-22 audit's 47% for builders, compactions per agent,
// the mean load at its stops, and the Markdown read (steps.mjs's docs: KB
// in per agent, and rereading it as a share of the type's cost; the
// baseline before agents searched the logs is
// ~/.claude/process/audit/2026-11-25-doc-reads/metrics.md). Estimates: every weighted number (WEIGHTS below) and the
// tokens per 1% of a window (the Tokens line's skews, below). Weighted per
// merged PR is the week's whole spend over the PRs merged in it, so work
// with no PR (a repo with no GitHub origin) and PRs merged a week after
// their work both move it.
//
// The Tokens line is an estimate, and says "about" at each number. The readings are the
// account's, so nothing gives a workstream's own share: it is the
// workstream's ledger tokens inside the window, over all the ledger's
// tokens inside it, times the window's used %. Shares add up to the used %
// by construction, so nothing here checks the estimate yet: windows.jsonl
// keeps every reading so that two in one window can be set against the
// ledger's tokens between them. What is known to skew it:
// - WEIGHTS takes the plan to count tokens as API prices do, which nobody
//   has confirmed.
// - Use on other devices is in the used % and not in the ledger, so every
//   share here reads high by that much.
// - A session or agent still running has no rows for its tokens since its
//   last stop, so a share read while others work reads high.
// - Progress summaries are in the used % and in no transcript, and only
//   agents have them, so a workstream reads low beside a main session.
// - A window that began before the ledger's first row (2026-11-09) reads
//   high: the tokens before it are in the used % only.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, homedir, loadavg } from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { context, flagsOf, git, githubOrigin, hook, jsonLines, lines, list, lock, projectOf, unread } from "./lib.mjs";
import { agentTranscript, contextOf, counted, findingsOf, profileOfFile, ROUND, tokensOf } from "./steps.mjs";

const USAGE = join(homedir(), ".claude/usage");
const LEDGER = join(USAGE, "ledger.jsonl");
const COUNTS = ["cacheRead", "cacheWrite", "output", "input"];
// what a token of each kind costs beside an Opus 5.5 input token, at each
// model's API prices ($/MTok, platform.claude.com/docs/en/about-claude/pricing,
// read 2026-12-04): input, a 5-minute cache write, a 1-hour one, a cache hit,
// output. Haiku 5.5's prices step up for a prompt over 100k tokens. A model
// the table doesn't know weighs as Opus. Opus's cache hit at 0.05 of its input
// fits the plan's own readings best: used % against weighted tokens over 77
// half-hour bins on 10 days, rms 0.95 at 0.05 against 1.18 at 0.1 (the
// 2026-11-22 usage audit; process-log L152)
const PRICES = {
  "claude-opus-5-5": [4, 5, 8, 0.2, 20],
  "claude-sonnet-5-5": [2, 2.5, 4, 0.1, 10],
  "claude-haiku-5-5": [0.1, 0.125, 0.2, 0.01, 0.5],
  "claude-haiku-5-5 long": [0.5, 0.625, 1, 0.05, 2.5],
  "claude-fable-5-2": [8, 10, 16, 0.2, 40],
  "claude-fable-5-1": [10, 12.5, 20, 0.25, 50],
};
const LONG = 100_000;
const WEIGHTS = Object.fromEntries(
  Object.entries(PRICES).map(([model, prices]) => {
    const [input, cacheWrite, cacheWrite1h, cacheRead, output] = prices.map((price) => price / PRICES["claude-opus-5-5"][0]);
    return [model, { input, cacheWrite, cacheWrite1h, cacheRead, output }];
  }),
);
const weightsOf = (row) => {
  const prompt = row.prompt ?? row.input + row.cacheRead + row.cacheWrite;
  const model = prompt > LONG && WEIGHTS[`${row.model} long`] ? `${row.model} long` : row.model;
  return WEIGHTS[model] ?? WEIGHTS["claude-opus-5-5"];
};
const READINGS = join(USAGE, "windows.jsonl");
// ~/.claude, the dotfiles' home/.claude
const CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "..");
// the weekly review's log, and when the hook last said a review was due
const LOG = join(CLAUDE, "../../docs/token-review.md");
const OFFERED = join(USAGE, "review-offered");
const DAY = 24 * 3600 * 1000;
// the user's time zone, for times they read: the machine's clock is UTC, and
// "for the reset time, i want to see it in my current time zone (new york)"
// (the user, 2026-12-04)
const ZONE = "America/New_York";
// the plan's windows as the status line's input names them, in the Tokens
// line's order (the status line walks them shortest first): each with its
// label on the status line and how its reset time shows there, the 5-hour
// window's as a time, the week's with its day
const WINDOWS = [
  { key: "seven_day", hours: 7 * 24, name: "the week", label: "week", reset: new Intl.DateTimeFormat("en-US", { timeZone: ZONE, weekday: "short", hour: "numeric", minute: "2-digit" }) },
  { key: "five_hour", hours: 5, name: "this 5-hour window", label: "5h", reset: new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hour: "numeric", minute: "2-digit" }) },
];

const append = (rows, file = LEDGER) => {
  mkdirSync(USAGE, { recursive: true });
  appendFileSync(file, rows.map((row) => JSON.stringify(row) + "\n").join(""));
};

// a row per assistant message in `rows` (one message spans several lines,
// each with the same id and usage) and per compaction
const messages = (lines, who) => {
  const rows = new Map();
  for (const line of lines) {
    const { type, subtype, uuid, timestamp, message, compactMetadata } = line;
    if (type === "system" && subtype === "compact_boundary") {
      rows.set(uuid, { kind: "compact", id: uuid, at: timestamp, ...who, trigger: compactMetadata?.trigger ?? null, preTokens: compactMetadata?.preTokens ?? null });
      continue;
    }
    if (!counted(line) || rows.has(message.id)) continue;
    rows.set(message.id, { kind: "message", id: message.id, at: timestamp, ...who, model: message.model, ...tokensOf(message.usage) });
  }
  return [...rows.values()];
};

const record = (input) => {
  const at = new Date().toISOString();
  const { session_id: session, agent_id: agent = null, agent_type: type, cwd } = input;
  if (agent && type === "") {
    const running = (input.background_tasks ?? []).filter((task) => task.type === "subagent" && task.status === "running");
    return append([{ kind: "fork", at, session, agent, running: running.map((task) => task.id) }]);
  }
  try {
    const transcript = agent ? input.agent_transcript_path : input.transcript_path;
    const offsetFile = join(USAGE, "offsets", `${session}-${agent ?? "main"}`);
    const { text, to } = unread(transcript, existsSync(offsetFile) ? Number(readFileSync(offsetFile, "utf8")) : 0);
    const meta = transcript.replace(/\.jsonl$/, ".meta.json");
    const { parentAgentId, spawnDepth, description } = agent && existsSync(meta) ? JSON.parse(readFileSync(meta, "utf8")) : {};
    // a line it can't read is skipped and counted, and the offset moves past
    // it: thrown, it stopped the transcript's recording for good (session
    // 3d4158ee, 2026-11-23: one line of 2,030 NULs, then ~70 error rows)
    const { rows, unreadable } = jsonLines(text);
    const load = loadavg()[0];
    // the agent's whole profile, before the rows land: a finished
    // background agent's notification follows its last stop's hook, and
    // the breakdown it brings reads this row
    let steps = [];
    if (agent)
      try {
        steps = [{ kind: "steps", at, session, agent, ...profileOfFile(transcript, (tokens) => cost({ ...tokens, agent })), reader: reader() }];
        // a review's findings, from the file the next pass replaces: read now or never
        if (ROUND.includes(type)) steps[0].findings = findingsOf(transcript, type);
      } catch (error) {
        steps = [{ kind: "error", at, session, agent, event: input.hook_event_name, type, error: `steps: ${error.message}` }];
      }
    append([
      ...messages(rows, { session, agent }),
      agent
        ? {
            kind: "agent",
            at,
            session,
            agent,
            parent: parentAgentId ?? null,
            depth: spawnDepth ?? null,
            type,
            description: description ?? null,
            effort: input.effort?.level ?? null,
            cwd,
            load,
            ...(unreadable && { unreadable }),
          }
        : { kind: "session", at, session, cwd, load, ...(unreadable && { unreadable }) },
      ...steps,
    ]);
    mkdirSync(dirname(offsetFile), { recursive: true });
    writeFileSync(offsetFile, String(to));
  } catch (error) {
    append([{ kind: "error", at, session, agent, event: input.hook_event_name, type, error: error.message }]);
  }
};

// the ledger: each agent's and session's latest row, each agent's latest
// steps row, every stop's row with a load, each message id's first row,
// each compaction's, and the forks and errors (a row that can't be read
// is one)
export const ledger = () => {
  const agents = new Map();
  const sessions = new Map();
  const steps = new Map();
  const loads = [];
  const firsts = new Map();
  const compactions = new Map();
  const forks = [];
  const { rows, unreadable } = jsonLines(existsSync(LEDGER) ? readFileSync(LEDGER, "utf8") : "");
  let errors = unreadable;
  for (const row of rows) {
    if (row.kind === "agent") agents.set(row.agent, row);
    else if (row.kind === "session") sessions.set(row.session, row);
    else if (row.kind === "steps") steps.set(row.agent, row);
    else if (row.kind === "message" && !firsts.has(row.id)) firsts.set(row.id, row);
    else if (row.kind === "compact" && !compactions.has(row.id)) compactions.set(row.id, row);
    else if (row.kind === "fork") forks.push(row);
    else if (row.kind === "error") errors++;
    if (typeof row.load === "number") loads.push(row);
  }
  return { agents, sessions, steps, loads, messages: [...firsts.values()], compactions: [...compactions.values()], forks, errors };
};

// the agents up from `agent` to the one the main session started
const lineage = (agents, agent) => {
  const up = [agent];
  while (agents.get(up.at(-1))?.parent) up.push(agents.get(up.at(-1)).parent);
  return up;
};

const total = (rows) =>
  rows.reduce(
    (sum, row) => {
      sum.turns++;
      for (const count of COUNTS) sum[count] += row[count];
      return sum;
    },
    { turns: 0, cacheRead: 0, cacheWrite: 0, output: 0, input: 0 },
  );

// every reading of the plan's windows kept, a row that can't be read left out
const readings = () => jsonLines(existsSync(READINGS) ? readFileSync(READINGS, "utf8") : "").rows;

// when the plan's window `key` that resets at `resetsAt` (epoch seconds) began
const windowFrom = (key, resetsAt) => new Date((resetsAt - WINDOWS.find((window) => window.key === key).hours * 3600) * 1000);

// Each window as last read, or why it can't be used. The reading that
// counts is the one of the latest window (resets_at), and in it the highest
// used %: several sessions append, and an idle one's is older.
const windowsNow = () => {
  const rows = readings();
  return WINDOWS.map(({ key, name }) => {
    const read = rows.map((row) => row[key]).filter(Boolean);
    if (!read.length) return { why: `no reading of ${name} yet` };
    const resetsAt = Math.max(...read.map((window) => window.resetsAt));
    if (resetsAt * 1000 <= Date.now()) return { why: `${name} has reset since its last reading` };
    const used = Math.max(...read.filter((window) => window.resetsAt === resetsAt).map((window) => window.used));
    return { name, used, from: windowFrom(key, resetsAt), to: new Date(resetsAt * 1000) };
  });
};

// what a message cost, in Opus 5.5 input tokens, by its model (`prompt`,
// when given, is the prompt its tokens answered, for Haiku's long-prompt
// prices); a row with no split (recorded before it) is weighed by who wrote
// it, as the header says
export const cost = (row) => {
  const weights = weightsOf(row);
  return (
    COUNTS.reduce((sum, count) => sum + row[count] * weights[count], 0) +
    (row.cacheWrite1h ?? (row.agent ? 0 : row.cacheWrite)) * (weights.cacheWrite1h - weights.cacheWrite)
  );
};

const weighed = (rows) => rows.reduce((sum, row) => sum + cost(row), 0);

// groups of rows (each with its `rows`), each given its weighed cost, the costliest first
const costliest = (groups) => groups.map((group) => ({ ...group, cost: weighed(group.rows) })).sort((a, b) => b.cost - a.cost);

// whether a row is from `from` up to `to`
const within =
  ({ from, to }) =>
  (row) =>
    new Date(row.at) >= from && new Date(row.at) < to;

export const short = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

const plural = (n, word, words = `${word}s`) => `${n} ${n === 1 ? word : words}`;

// One workstream, the agent and every agent below it, as its share of each
// of the plan's windows (the header says how far to trust it). A window
// with no reading to go by is left out and the line says why; with
// neither, the line gives the counts.
const tokensLine = (id, book = ledger()) => {
  const { agents, messages, forks } = book;
  const own = messages.filter((row) => row.agent && lineage(agents, row.agent).includes(id));
  if (!own.length) return null;
  const ids = new Set(own.map((row) => row.agent));
  // forks while one of its agents ran; with others running too, the fork
  // may have summarized one of them
  const summaries = forks.filter((row) => row.running?.some((agent) => ids.has(agent))).length;
  const windows = windowsNow();
  const shares = windows
    .filter((window) => !window.why)
    .map(({ name, used, from, to }) => {
      const inside = within({ from, to });
      const mine = weighed(own.filter(inside));
      if (!mine) return `none of ${name}`;
      const share = (mine / weighed(messages.filter(inside))) * used;
      // most workstreams are under 1% of a week (a PR's whole one was 0.55%), so a share under 10% keeps a decimal
      return `${share < 0.1 ? "under 0.1%" : `about ${share < 9.95 ? share.toFixed(1) : Math.round(share)}%`} of ${name}`;
    });
  const sum = total(own);
  return (
    (shares.length
      ? `Tokens: ${shares.join(", ")}`
      : `Tokens: ${short(sum.cacheRead)} cache read, ${short(sum.cacheWrite)} cache write, ${short(sum.output)} output, ` +
        `${short(sum.input)} input over ${plural(sum.turns, "turn")}`) +
    ` (this agent${ids.size > 1 ? ` and the ${ids.size - 1} it started` : ""})` +
    windows.map((window) => (window.why ? `; ${window.why}` : "")).join("") +
    (summaries ? `; not counted: up to ${summaries} progress ${summaries === 1 ? "summary" : "summaries"} Claude Code forked while it ran` : "")
  );
};

// how long `ms` is: 3h05, 52m, 40s
const duration = (ms) => {
  const minutes = Math.round(ms / 60000);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
  return minutes ? `${minutes}m` : `${Math.round(ms / 1000)}s`;
};

// 1,626
const count = (n) => n.toLocaleString("en-US");

const mean = (numbers) => numbers.reduce((sum, n) => sum + n, 0) / numbers.length;

// characters as KB, or MB past 1,000 KB
const kb = (chars) => (chars >= 1e6 ? `${(chars / 1e6).toFixed(1)}MB` : `${Math.round(chars / 1e3)}KB`);

// steps rows' docs together: the characters in and reread, what rereading
// them cost and the rows' whole cost, and each file's (rows recorded before
// steps.mjs kept docs are left out)
const docsTogether = (rows) => {
  const all = { chars: 0, reread: 0, held: 0, cost: 0, files: {} };
  for (const row of rows.filter((row) => row.docs)) {
    all.cost += row.cost;
    for (const [name, doc] of Object.entries(row.docs)) {
      all.chars += doc.chars;
      all.reread += doc.reread;
      all.held += doc.held;
      const file = (all.files[name] ??= { chars: 0, held: 0 });
      file.chars += doc.chars;
      file.held += doc.held;
    }
  }
  return all;
};

// what the context held, as the breakdown names it (steps.mjs's `held`)
const carried = (kind) => (kind === "start" ? "its start" : kind === "compaction summaries" ? kind : `what ${{ reading: "reads", replies: "its replies" }[kind] ?? kind} brought in`);

// Where a workstream went, after its summary and Tokens line: the agent `id` and every
// agent below it, each by its latest steps row (steps.mjs says what each
// number is). An agent below with no steps row (stopped before they were
// recorded, or its profile failed: an error row) is named; null when `id`
// has none.
const breakdown = (id, { agents, steps, loads }) => {
  const root = steps.get(id);
  if (!root) return null;
  const below = [...agents.keys()].filter((agent) => agent !== id && lineage(agents, agent).includes(id));
  const profiled = below.filter((agent) => steps.has(agent));
  const missing = below.filter((agent) => !steps.has(agent));
  const all = root.cost + profiled.reduce((sum, agent) => sum + steps.get(agent).cost, 0);
  const share = (n, of = all) => `${of ? Math.round((100 * n) / of) : 0}%`;
  const types = new Map();
  for (const agent of profiled) {
    const { cost } = steps.get(agent);
    const type = agents.get(agent)?.type || "agent";
    const sum = types.get(type) ?? { n: 0, cost: 0, rows: [] };
    sum.n++;
    sum.cost += cost;
    sum.rows.push(steps.get(agent));
    types.set(type, sum);
  }
  // the Markdown read, by itself then each type below, each with its three costliest files
  const docs = [["itself", [root]], ...[...types].map(([type, { n, rows }]) => [`${type} ×${n}`, rows])]
    .map(([who, rows]) => [who, docsTogether(rows)])
    .filter(([, read]) => read.chars);
  const docsLine =
    root.docs &&
    `- Docs read (Markdown outside a git dir and /tmp; in, then reread at each later step up to a compaction, share of the cost): ${
      docs
        .map(
          ([who, read]) =>
            `${who} ${kb(read.chars)} in, ${kb(read.reread)} reread, ${share(read.held, read.cost)} (${Object.entries(read.files)
              .sort((a, b) => b[1].held - a[1].held)
              .slice(0, 3)
              .map(([name, file]) => `${name} ${kb(file.chars)}`)
              .join(", ")})`,
        )
        .join("; ") || "none"
    }.`;
  // its span runs on to its last stop, which comes after its last message
  const end = Math.max(root.to, Date.parse(root.at));
  const sampled = loads.filter((row) => Date.parse(row.at) >= root.from && Date.parse(row.at) <= end).map((row) => row.load);
  const kinds = Object.entries(root.kinds).filter(([, group]) => group.steps && group.cost >= 0.02 * root.cost);
  const held = Object.entries(root.kinds).filter(([, group]) => group.held >= 0.05 * root.cost);
  const byCost = (key) => (a, b) => b[1][key] - a[1][key];
  return [
    `Where it went (${below.length ? `this agent and the ${below.length} below it` : "this agent"}; weighted tokens, as usage.mjs's header says):`,
    `- Time: ${duration(root.to - root.from)} start to end: the model ${duration(root.modelMs)}, tools ${duration(root.toolMs)}, waiting ${duration(root.waitMs)}, ` +
      `${plural(root.compactions, "compaction")} ${duration(root.compactMs)}. ` +
      (sampled.length
        ? `Machine load ${mean(sampled).toFixed(1)} on average, ${Math.max(...sampled).toFixed(1)} at most, on ${availableParallelism()} cores (${plural(sampled.length, "stop")} sampled).`
        : "No load sampled in its span."),
    `- By agent: itself ${share(root.cost)} (${count(root.steps)} step${root.steps === 1 ? "" : "s"})${[...types].sort(byCost("cost")).map(([type, { n, cost }]) => `, ${type} ×${n} ${share(cost)}`).join("")}.`,
    `- Its own steps by kind, share of its cost (steps): ${kinds.sort(byCost("cost")).map(([kind, group]) => `${kind} ${share(group.cost, root.cost)} (${count(group.steps)})`).join(", ")}.`,
    `- Its cost by what it reread or wrote: ${held.sort(byCost("held")).map(([kind, group]) => `${carried(kind)} ${share(group.held, root.cost)}`).join(", ")}.`,
    `- Single reads: ${share(root.singleReads, root.steps)} of its steps (one call that reads; builders were 47% in the 2026-11-22 usage audit, before the change skill asked for a step's reads in one turn).`,
    docsLine,
    missing.length && `- Not counted: ${plural(missing.length, "agent")} below it with no steps recorded (${missing.join(", ")}).`,
  ]
    .filter(Boolean)
    .join("\n");
};

// an agent a workstream ran, as the user names it, one and more
const DOING = {
  "change-reviewer": ["code review", "code reviews"],
  "critical-reviewer": ["critical review", "critical reviews"],
  "ux-reviewer": ["read of the screenshots", "reads of the screenshots"],
  "ux-reviewer design": ["read of the design", "reads of the design"],
  "ux-reviewer paths": ["read of the path map", "reads of the path map"],
  "doc-curator": ["doc writer run", "doc writer runs"],
  fork: ["fork of itself", "forks of itself"],
  "web-fetch": ["web page read", "web page reads"],
  Explore: ["search agent", "search agents"],
};
const doing = (key, n) => `${n} ${(DOING[key] ?? [`${key} agent`, `${key} agents`])[n === 1 ? 0 : 1]}`;
const times = (n) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);
// how many of `items` came after the PR opened (stage "PR")
const afterPR = (items) => {
  const n = items.filter((item) => item.stage === "PR").length;
  return n ? `${n} after the PR opened` : "";
};
// the time a list's spans cover, each counted once (CI watched by a background
// watch and a loop beside it)
const coverOf = (list) => {
  let [total, end] = [0, -Infinity];
  for (const { at, ms = 0 } of [...list].sort((a, b) => a.at - b.at)) {
    total += Math.max(0, at + ms - Math.max(at, end));
    end = Math.max(end, at + ms);
  }
  return total;
};
const sumOf = (list, key) => list.reduce((sum, item) => sum + (item[key] ?? 0), 0);
const listed = (...parts) => parts.filter(Boolean).join(", ");
// turn-downs by what they were about, the most first, each with the time
// it lost: to the call's retry, less the waits (on the user, CI, an agent)
// that began in between, shown from a minute; or how many never were retried
const turned = (items, waits = []) =>
  [...Map.groupBy(items, (item) => item.about.replace(/\.$/, ""))]
    .map(([about, all]) => ({
      about,
      n: all.length,
      lost: all
        .filter((item) => item.retried)
        .map((item) => item.retried - item.at - sumOf(waits.filter((wait) => wait.at >= item.at && wait.at < item.retried), "ms"))
        .filter((ms) => ms >= 60_000),
      never: all.filter((item) => !item.retried).length,
    }))
    .sort((a, b) => b.n - a.n || Math.max(0, ...b.lost) - Math.max(0, ...a.lost))
    .map(({ about, n, lost, never }) => `${about} ${times(n)}${lost.length ? ` (retried after ${lost.map(duration).join(", ")})` : ""}${never ? `, ${never === n ? "" : `${never} `}never retried` : ""}`)
    .join("; ");
// What `compactions` did to the skills loaded before them (each one's
// `skills`, steps.mjs's profileOf), the compactions alike said once: "each
// lost skills (4 cut `change` short, 3 didn't bring back `change` or
// `testing`), never loaded again". Empty when none lost one (or the row was
// recorded before compactions held `skills`)
const skillsLost = (compactions) => {
  const lossy = compactions.filter((item) => item.skills?.length);
  if (!lossy.length) return "";
  const named = (skills, and) => list(skills.map(({ name }) => `\`${name}\``), and);
  const what = (skills) => {
    const cut = skills.filter((skill) => skill.how === "cut");
    const gone = skills.filter((skill) => skill.how === "gone");
    return [cut.length && `cut ${named(cut)} short`, gone.length && `didn't bring back ${named(gone, "or")}`].filter(Boolean).join(" and ");
  };
  const alike = [...Map.groupBy(lossy, (item) => what(item.skills))];
  const n = lossy.length;
  const which = n === compactions.length ? (n === 1 ? "" : "each ") : `${n} of them `;
  const lost = alike.length === 1 ? `${which}${alike[0][0]}` : `${which}lost skills (${alike.map(([text, list]) => `${list.length} ${text}`).join(", ")})`;
  // again: compactions whose lost skills were all loaded again; some: some of them
  const again = lossy.filter((item) => item.skills.every((skill) => skill.again)).length;
  const some = lossy.filter((item) => item.skills.some((skill) => skill.again)).length - again;
  const back =
    again + some === 0
      ? "never loaded again"
      : again === n
        ? n === 1 ? "loaded again after it" : "loaded again each time"
        : again + some === n
          ? !again ? `loaded again ${n === 1 ? "after it" : "each time"}, in part` : `loaded again each time (${some} in part)`
          : `loaded again after ${again + some} of ${n}${some ? ` (${some} in part)` : ""}`;
  return `${lost}, ${back}`;
};

// the passes "Review passes" groups a pass with: its reviewer's, and a
// ux-reviewer's by what it looked at but shots
const passKey = (item) => item.reviewer + (item.reviewer === "ux-reviewer" && item.look !== "shots" ? ` ${item.look}` : "");
// a review pass as its file's header names it, else by what it looked at:
// its group's diff looks among `reviews`, round 1 then its rechecks
const passName = (item, findings, reviews) => {
  const nth = reviews.filter((one) => one.look === "diff" && passKey(one) === passKey(item)).indexOf(item) + 1;
  return findings?.label ?? (item.look === "diff" ? (nth === 1 ? "round 1" : `recheck ${nth - 1}`) : { plan: "plan", design: "design", paths: "path map", docs: "docs" }[item.look] ?? item.look);
};
const found = (findings) => (findings ? (findings.ids.length ? plural(findings.ids.length, "finding") : "none") : "");

// The record of what a workstream did, from each agent's latest steps row
// (steps.mjs's `happened`): the agent `id` and each agent below it, each
// item a review or agent joined to that agent's own cost (`childCost`)
// and findings. For a process review to read (`--record`); times as ISO
// strings. Null when `id` has no steps row.
const recordOf = (ids, { agents, steps }) => {
  if (!ids.length || !ids.every((id) => steps.has(id))) return null;
  const iso = (item) => Object.fromEntries(Object.entries(item).map(([key, value]) => [key, ["at", "from", "to", "retried"].includes(key) && typeof value === "number" ? new Date(value).toISOString() : value]));
  const one = (agent) => {
    const row = steps.get(agent);
    const { type = null, description = null, parent = null } = agents.get(agent) ?? {};
    const happened = Array.isArray(row.happened)
      ? row.happened.map((item) => {
          const child = item.agent && steps.get(item.agent);
          return iso(child ? { ...item, childCost: child.cost, ...(child.findings && { findings: child.findings }) } : item);
        })
      : null;
    return { agent, type, description, parent, ...iso({ from: row.from, to: row.to }), cost: row.cost, ...(row.findings && { findings: row.findings }), happened };
  };
  const tree = (id) => ({ ...one(id), below: [...agents.keys()].filter((agent) => agent !== id && lineage(agents, agent).includes(id) && steps.has(agent)).map(one) });
  const churn = churnOf(ids, { agents, steps });
  if (ids.length > 1) return { churn, phases: ids.map(tree) };
  const { below, ...root } = tree(ids[0]);
  return { ...root, churn, below };
};

// How much of a workstream went on churn (the process review's measure,
// the dotfiles' docs/process.md, Measures), from the steps rows of `ids`
// (a change built in phases has one top agent per phase: the change
// skill, Phases) and the agents below each, or null when one was recorded
// before `happened` was a list:
// - `firstLook`, `after`: the share of its cost spent in its first review
//   of the built work, and after it ended (L232: the first review's own
//   cost read as churn). The first review is the earliest review of the
//   built work (not plan, paths, design or docs; in any phase) and every
//   one that started before it ended (round 1, the critical diff pass and
//   the UX first pass run beside each other), ending at the last of their
//   ends (`at + ms`; a background reviewer's `ms` runs to its
//   notification, steps.mjs's `ended`, and its steps row's `to` isn't one,
//   as a resumed recheck moves it past every fix between). Each share takes
//   each top agent's own work and commits in its span, and each agent
//   below that started in it. Null with no such review
// - `lateCatches`: the finding ids its commits answer (lib's FIXES; a
//   plan's findings are fixed on the survey, not by a commit), and its
//   commits that answer CI or follow a failed check
// - `turnedDown`: its own turn-downs by our gates and its agents', not
//   Claude Code's own (`by: "harness"`, steps.mjs)
// - `atStakes`: whether a critical-reviewer looked, for the weekly split
const churnOf = (ids, { agents, steps }) => {
  const roots = ids.map((id) => steps.get(id));
  if (!roots.length || !roots.every((root) => Array.isArray(root?.happened))) return null;
  const time = (at) => new Date(at).getTime();
  const items = roots.flatMap((root) => root.happened);
  const looks = items.filter((item) => item.what === "review" && !["plan", "paths", "design", "docs"].includes(item.look)).sort((a, b) => time(a.at) - time(b.at));
  const first = looks[0];
  const at = first && time(first.at);
  const endOf = (look) => time(look.at) + (look.ms ?? 0);
  let end = first ? endOf(first) : 0;
  for (const look of looks.slice(1)) if (time(look.at) < end) end = Math.max(end, endOf(look));
  let all = 0;
  let during = 0;
  let after = 0;
  const turns = [];
  for (const [i, id] of ids.entries()) {
    const root = roots[i];
    const under = [...agents.keys()].filter((agent) => agent !== id && lineage(agents, agent).includes(id) && steps.has(agent));
    // when the agent started each agent below it, by the one of its own it went through
    const started = new Map(root.happened.filter((item) => item.agent).map((item) => [item.agent, time(item.at)]));
    const startedAt = (agent) => {
      const up = lineage(agents, agent);
      return started.get(up[up.indexOf(id) - 1]) ?? time(steps.get(agent).from);
    };
    all += root.cost + sumOf(under.map((agent) => steps.get(agent)), "cost");
    // the cost of its own items and of the agents below it that started in [from, to)
    const spent = (from, to) =>
      sumOf(root.happened.filter((item) => time(item.at) >= from && time(item.at) < to), "cost") +
      sumOf(under.filter((agent) => startedAt(agent) >= from && startedAt(agent) < to).map((agent) => steps.get(agent)), "cost");
    if (first) {
      during += spent(at, end);
      after += spent(end, Infinity);
    }
    turns.push(...[root, ...under.map((agent) => steps.get(agent))].flatMap((row) => (Array.isArray(row.happened) ? row.happened : [])).filter((item) => item.what === "turned down" && item.by !== "harness"));
  }
  const commits = items.filter((item) => item.what === "commit");
  const answered = new Set(commits.flatMap((item) => item.answers.filter((answer) => answer !== "CI")));
  return {
    cost: all,
    firstLook: first ? during / (all || 1) : null,
    after: first ? after / (all || 1) : null,
    lateCatches: answered.size + commits.filter((item) => item.ciRed || item.answers.includes("CI")).length,
    turnedDown: turns.length,
    atStakes: items.some((item) => item.what === "review" && item.reviewer === "critical-reviewer"),
  };
};

// What a workstream did, for the user: one bold-led bullet per kind of
// activity in its own steps row's `happened` (steps.mjs), the costliest
// first, each with its counts and how many came after the PR opened; then
// the agents below's turn-downs together. Cost is a share of the
// workstream's, as the breakdown's; a review's or agent's is that agent's
// own. Null for a row recorded before `happened` was a list (`--restep`,
// or `--due` in its window, redoes it while the transcript is on disk).
const summary = (id, { agents, steps }) => {
  const root = steps.get(id);
  if (!Array.isArray(root?.happened)) return null;
  const items = root.happened;
  const below = [...agents.keys()].filter((agent) => agent !== id && lineage(agents, agent).includes(id) && steps.has(agent));
  const all = root.cost + below.reduce((sum, agent) => sum + steps.get(agent).cost, 0);
  const share = (n) => `${all ? Math.round((100 * n) / all) : 0}%`;
  const of = (what) => items.filter((item) => item.what === what);
  const childCost = (list) => list.reduce((sum, item) => sum + (steps.get(item.agent)?.cost ?? 0), 0);
  // the agents' share, where one of them has a steps row to say it
  const theirShare = (list) => list.some((item) => steps.has(item.agent)) && `${share(childCost(list))} of the cost`;
  // [cost, bullet]: a bullet with no cost of its own goes after those with one, in this order
  const bullets = [];
  const add = (cost, lead, text) => text && bullets.push([cost, `- **${lead}:** ${text}.`]);

  const commits = of("commit");
  const answering = commits.filter((item) => item.answers.some((answer) => answer !== "CI"));
  const fixingCI = commits.filter((item) => item.ciRed || item.answers.includes("CI"));
  const ids = [...new Set(commits.flatMap((item) => item.answers.filter((answer) => answer !== "CI")))];
  add(
    sumOf(commits, "cost"),
    plural(commits.length, "commit"),
    commits.length &&
      listed(
        `${share(sumOf(commits, "cost"))} of the cost and ${duration(sumOf(commits, "ms"))} in the work they hold`,
        answering.length && `${answering.length} answering review findings (${ids.slice(0, 8).join(" ")}${ids.length > 8 ? " …" : ""})`,
        fixingCI.length && `${fixingCI.length} after a failed check or naming CI`,
        afterPR(commits),
      ),
  );
  const work = of("work");
  const byStage = [...Map.groupBy(work, (item) => item.stage)].map(([stage, list]) => [stage, sumOf(list, "cost")]).sort((a, b) => b[1] - a[1]);
  add(
    sumOf(work, "cost"),
    commits.length ? "Work no commit holds" : "Its work",
    work.length &&
      `${share(sumOf(work, "cost"))} of the cost, ${duration(sumOf(work, "ms"))}, ${byStage.length > 1 ? "most" : "all"} of it in ${byStage.slice(0, 2).map(([stage, cost]) => (byStage.length > 1 ? `${stage} (${share(cost)})` : stage)).join(" and ")}`,
  );
  const reviews = of("review");
  const passes = [...Map.groupBy(reviews, passKey)]
    .map(([key, list]) => {
      const named = list.map((item) => {
        const findings = steps.get(item.agent)?.findings;
        return listed(passName(item, findings, list), found(findings)).replace(", ", ": ");
      });
      // a run of one name reads once with its count: "docs ×3", not "docs; docs; docs"
      const runs = named.reduce((acc, name) => (acc.at(-1)?.name === name ? acc.at(-1).n++ : acc.push({ name, n: 1 }), acc), []);
      return `${doing(key, list.length)} (${runs.map(({ name, n }) => (n > 1 ? `${name} ×${n}` : name)).join("; ")})`;
    })
    .join(", ");
  add(childCost(reviews), `${plural(reviews.length, "review pass", "review passes")}`, reviews.length && [listed(theirShare(reviews), afterPR(reviews)), passes].filter(Boolean).join(": "));
  const others = of("agent");
  const kinds = [...Map.groupBy(others, (item) => item.type)].map(([type, list]) => doing(type, list.length)).join(", ");
  add(childCost(others), "Other agents", others.length && listed(kinds, theirShare(others)));

  const refused = of("turned down");
  add(null, `Turned down ${times(refused.length)}${afterPR(refused) && ` (${afterPR(refused)})`}`, refused.length && turned(refused, of("wait")));
  const ci = of("ci");
  const results = [...Map.groupBy(ci, (item) => item.result)].map(([result, list]) => `${list.length} ${result}`).join(", ");
  add(null, `CI checked ${times(ci.length)}`, ci.length && listed(results, fixingCI.length && `${plural(fixingCI.length, "commit")} after a failed check, before the next`, `${duration(coverOf(ci))} watching`));
  const tests = of("tests");
  const failed = tests.filter((item) => item.passed === false).length;
  add(null, plural(tests.length, "test run"), tests.length && listed(`${failed} failed`, `${duration(sumOf(tests, "ms"))}`, afterPR(tests)));
  const waits = of("wait");
  const on = [...Map.groupBy(waits, (item) => item.on)].sort((a, b) => sumOf(b[1], "ms") - sumOf(a[1], "ms"))
    .map(([what, list]) => `${duration(sumOf(list, "ms"))} on ${{ agent: "agents", message: "a message", other: "something unnamed" }[what] ?? what}${list.length > 1 ? ` (${times(list.length)})` : ""}`)
    .join(", ");
  add(null, `Waited ${times(waits.length)}`, waits.length && (on.includes(", ") ? `${duration(sumOf(waits, "ms"))}: ${on}` : on));
  const slips = of("slip");
  const slipped = [...Map.groupBy(slips, (item) => item.about)].sort((a, b) => b[1].length - a[1].length).map(([about, list]) => `${about.replace(/\.$/, "")} ${times(list.length)}`).join("; ");
  add(null, plural(slips.length, "slip"), slips.length && slipped);
  const compactions = of("compaction");
  add(null, plural(compactions.length, "compaction"), compactions.length && [duration(sumOf(compactions, "ms")), skillsLost(compactions)].filter(Boolean).join("; "));
  const messages = of("message");
  add(null, plural(messages.length, "message", "messages") + " mid-task", messages.length && listed(`from ${[...new Set(messages.map((item) => (item.sender ? `the ${item.sender}` : "its caller")))].join(" and ")}`, afterPR(messages)));
  // a row recorded before 2026-12-02 calls a signal a lesson
  const signals = items.filter((item) => item.what === "signal" || item.what === "lesson");
  add(null, `${plural(signals.length, "signal")} captured`, signals.length && [...Map.groupBy(signals, (item) => item.kind)].map(([kind, list]) => `${list.length} ${kind}`).join(", "));
  const prs = of("pr");
  add(null, "The PR", prs.length && [...Map.groupBy(prs, (item) => `${item.action} ${item.number ?? ""}`)].map(([, list]) => `${{ create: "opened", edit: "edited", ready: "marked ready" }[list[0].action]}${list[0].number ? ` #${list[0].number}` : ""}${list.length > 1 ? ` ${times(list.length)}` : ""}`).join(", "));
  const skills = of("skill");
  add(null, "Skills loaded", skills.length && [...new Set(skills.map((item) => `\`${item.name}\``))].join(", "));
  const theirs = below.flatMap((agent) => (Array.isArray(steps.get(agent).happened) ? steps.get(agent).happened : [])).filter((item) => item.what === "turned down");
  add(null, `Its agents were turned down ${times(theirs.length)}`, theirs.length && turned(theirs));
  // each agent below by the name "Review passes" gives it, else its type
  const whoIs = (agent) => {
    const item = items.find((one) => one.agent === agent);
    if (item?.what !== "review") return (DOING[agents.get(agent)?.type] ?? [`${agents.get(agent)?.type ?? "an"} agent`])[0];
    return `${(DOING[passKey(item)] ?? [item.reviewer])[0]} (${passName(item, steps.get(agent)?.findings, reviews)})`;
  };
  const theirsLost = below
    .map((agent) => [agent, (Array.isArray(steps.get(agent).happened) ? steps.get(agent).happened : []).filter((item) => item.what === "compaction")])
    .filter(([, theirs]) => skillsLost(theirs))
    .map(([agent, theirs]) => `${whoIs(agent)}: ${plural(theirs.length, "compaction")}, ${skillsLost(theirs)}`);
  add(null, "Its agents lost skills at a compaction", theirsLost.join("; "));

  const ordered = [...bullets.filter(([cost]) => cost !== null).sort((a, b) => b[0] - a[0]), ...bullets.filter(([cost]) => cost === null)];
  return [
    `What happened (its own activities and the agents it ran, the costliest first; \`--record ${id}\` gives each one):`,
    ...(ordered.length ? ordered.map(([, bullet]) => bullet) : ["- Nothing it ran: no agent, commit or turn-down."]),
  ].join("\n");
};

// a workstream's summary, Tokens line and where it went; null with no tokens of it
const report = (id, book = ledger()) => {
  const line = tokensLine(id, book);
  return line && [summary(id, book), line, breakdown(id, book)].filter(Boolean).join("\n");
};

// For the main session, each finished agent's summary, which the user asked
// for in place of its Tokens line (2026-12-02; the Tokens line for a row
// recorded before the summary was kept): a background one's
// when its notification comes (UserPromptSubmit, a `<task-notification>`
// naming its `<task-id>`, which lands after its last stop's row), a
// foreground one's when its call returns (PostToolUse on Agent, `completed`
// with its agentId). Never in an agent: its own reviewers' reports would
// sit in its context, reread at every later step. The Tokens line and the
// breakdown stay with `--agent`, by hand.
const finished = (input) => {
  if (input.agent_id) return;
  const event = input.hook_event_name;
  const response = input.tool_response;
  const ids =
    event === "UserPromptSubmit"
      ? String(input.prompt ?? "").includes("<task-notification>")
        ? [...String(input.prompt).matchAll(/<task-id>([^<\s]+)<\/task-id>/g)].map(([, id]) => id)
        : []
      : response?.status === "completed" && response.agentId
        ? [response.agentId]
        : [];
  if (!ids.length) return;
  const book = ledger();
  const reports = ids
    .map((id) => {
      const text = tokensLine(id, book) && (summary(id, book) ?? tokensLine(id, book));
      const { description, type } = book.agents.get(id) ?? {};
      return text && `Agent ${id} finished${description ? ` (${description})` : type ? ` (${type})` : ""}. Measured by the usage.mjs hook from its ledger, for the update (nothing to run):\n${text}`;
    })
    .filter(Boolean);
  if (reports.length) return context(event, reports.join("\n\n"));
};

// the workstreams and main sessions `rows` belong to, each with its label,
// its messages and how many agents it ran (none for a main session)
const workstreams = (rows, { agents, sessions }) => {
  const groups = Map.groupBy(rows, (row) => (row.agent ? lineage(agents, row.agent).at(-1) : `session ${row.session}`));
  return [...groups].map(([key, rows]) => {
    if (!key.startsWith("session ")) return { label: agents.get(key)?.description ?? key, agents: new Set(rows.map((row) => row.agent)).size, rows };
    const session = key.slice("session ".length);
    const cwd = sessions.get(session)?.cwd;
    return { label: `main ${session.slice(0, 8)}${cwd ? ` ${basename(cwd)}` : ""}`, agents: 0, rows };
  });
};

// lines of cells in columns: the first padded on the right, the rest on the left
const columns = (cells) => {
  if (!cells.length) return [];
  const widths = cells[0].map((_, i) => Math.max(...cells.map((line) => line[i].length)));
  return cells.map((line) => line.map((cell, i) => (i ? cell.padStart(widths[i]) : cell.padEnd(widths[i]))).join("  "));
};

// each workstream and main session with messages since `day`, the costliest first
const table = (day) => {
  const { agents, sessions, messages, forks, errors } = ledger();
  const from = new Date(`${day}T00:00`);
  const since = messages.filter((row) => new Date(row.at) >= from);
  const rows = costliest(workstreams(since, { agents, sessions })).map(({ label, agents, rows, cost }) => ({ label, agents: agents ? String(agents) : "", cost, ...total(rows) }));
  rows.push({ label: "total", agents: "", cost: weighed(since), ...total(since) });
  const fields = [
    ["", (row) => row.label.slice(0, 44)],
    ["turns", (row) => String(row.turns)],
    ...COUNTS.map((count) => [count.replace(/[A-Z]/, (c) => ` ${c.toLowerCase()}`), (row) => short(row[count])]),
    ["weighted", (row) => short(row.cost)],
    ["agents", (row) => row.agents],
  ];
  const summaries = forks.filter((row) => new Date(row.at) >= from).length;
  return [
    `Usage since ${day} (${LEDGER}):`,
    ...columns([fields.map(([head]) => head), ...rows.map((row) => fields.map(([, cell]) => cell(row)))]),
    summaries &&
      `Not counted: ${summaries} progress ${summaries === 1 ? "summary" : "summaries"} Claude Code forked from background agents, whose tokens no transcript holds.`,
    errors && `${plural(errors, "recording")} failed: the ledger's "error" rows say why.`,
  ]
    .filter(Boolean)
    .join("\n");
};

// printf's %.0f: a half goes to the even number, where toFixed rounds it up
const wholeHalfEven = (n) => {
  const rounded = Math.round(n);
  return Math.abs(n % 1) === 0.5 && rounded % 2 ? rounded - 1 : rounded;
};

// the plan's windows in a status line's input, as a row of windows.jsonl
// keeps them; null when it has none. A window whose used % isn't a finite
// number, or whose resets_at isn't a time a Date can hold, is left out: the
// status line couldn't print it (Intl throws on an invalid date), and a
// reading of it would be noise
const readable = (used, resetsAt) => Number.isFinite(used) && typeof resetsAt === "number" && !Number.isNaN(new Date(resetsAt * 1000).getTime());
const reading = (limits) => {
  const row = {};
  for (const { key } of WINDOWS) {
    const { used_percentage: used, resets_at: resetsAt } = limits?.[key] ?? {};
    if (readable(used, resetsAt)) row[key] = { used, resetsAt };
  }
  return Object.keys(row).length ? row : null;
};

// the windows of windows.jsonl's last row, `line`, that haven't reset yet:
// the latest reading of any session, for one whose input has none yet;
// null when there's none
const lastKnown = (line) => {
  let saved = null;
  try {
    saved = JSON.parse(line);
  } catch {}
  const row = {};
  for (const { key } of WINDOWS) {
    const { used, resetsAt } = saved?.[key] ?? {};
    if (readable(used, resetsAt) && resetsAt * 1000 > Date.now()) row[key] = { used, resetsAt };
  }
  return Object.keys(row).length ? row : null;
};

// a part of the status line in yellow from 75% used and in red from 90%, as
// terminals warn, so a context or a window nearly full shows at a glance (its
// number says it too, for a reader who can't tell the colours apart); dimmed,
// colour and all, when it's a reading that may be out of date
const tinted = (text, used, dim = false) => {
  const codes = [...(dim ? [2] : []), ...(used >= 90 ? [31] : used >= 75 ? [33] : [])];
  return codes.length ? `\x1b[${codes.join(";")}m${text}\x1b[0m` : text;
};

// The status line: the model in cyan, how full the context is, and each of
// the plan's windows, its used % and when it resets in the user's zone. The
// input has the windows from a session's first reply on; before it, the line
// shows the last reading any session saved, dimmed until the first reply
// brings a fresh one, as a fresh session is when the user picks what to start
// and that reading may be out of date; a window with neither (or reset since)
// is left off, with no placeholder. Input that can't be read still prints the
// line's frame and exits 1, as the jq one-liner this replaced did. The line
// is printed before the reading is saved, and a save that fails costs only
// the reading: the Tokens line then says the window has no reading, or has
// reset.
const status = () => {
  let input = null;
  try {
    const parsed = JSON.parse(readFileSync(0, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) input = parsed;
  } catch {}
  const context = input?.context_window;
  const model = input ? (input.model?.display_name ?? "unknown") : "";
  // the last row, from the file's end: the status line runs after every
  // reply, and the file gains a row each time a window's used % moves
  let last = null;
  try {
    last = existsSync(READINGS) ? lines(unread(READINGS, Math.max(0, statSync(READINGS).size - 1024)).text).at(-1) : null;
  } catch {}
  const row = reading(input?.rate_limits);
  const shown = row ?? lastKnown(last);
  const windows = WINDOWS.toSorted((a, b) => a.hours - b.hours)
    .filter(({ key }) => shown?.[key])
    .map(({ key, label, reset }) => {
      const used = wholeHalfEven(shown[key].used);
      return ` | ${tinted(`${label}: ${used}% (${reset.format(new Date(shown[key].resetsAt * 1000))})`, used, !row)}`;
    })
    .join("");
  const ctx = wholeHalfEven(context?.used_percentage ?? 0);
  process.stdout.write(`\x1b[36m${model}\x1b[0m | ${tinted(`ctx: ${ctx}%`, ctx)}${windows}`);
  if (!input) process.exitCode = 1;
  try {
    if (!row) return;
    if (last?.replace(/^\{"at":"[^"]*",/, "{") !== JSON.stringify(row)) append([{ at: new Date().toISOString(), ...row }], READINGS);
  } catch {}
};

// the day `days` after `date`'s, at the same local time
const later = (date, days) => {
  const day = new Date(date);
  day.setDate(day.getDate() + days);
  return day;
};

const stamp = (date) => new Date(date).toLocaleString("sv").slice(0, 16);

export const percent = (part, whole) => (whole ? `${((100 * part) / whole).toFixed(1)}%` : "-");

// The week's churn rows (churnOf), over the PRs whose opening agent last
// stopped in `period`, each with all its phases (phasesOf): the median share
// of cost in the first review of the built work, and after it ended (all,
// and those at stakes), and the late catches and our gates' turn-downs per
// workstream. Their starting point is in docs/process.md, Measures. A week
// that ended before steps were first recorded (`stepped`) counts no
// workstream, as none was seen, not as none opened a PR (U10)
const churnCells = (period, book, stepped) => {
  const inside = within(period);
  const opened = new Map();
  for (const row of book.steps.values())
    if (inside(row) && Array.isArray(row.happened))
      for (const item of row.happened) if (item.what === "pr" && item.action === "create" && item.repo && item.number) opened.set(`${item.repo}#${item.number}`, item);
  const churns = [...opened.values()]
    .map(({ repo, number }) => {
      const shas = prOf(repo, number)?.shas ?? [];
      const ids = phasesOf(repo, number, shas, book);
      return churnOf(ids, scoped(ids, book, prCheckouts(ids, book, repo, number, shas)));
    })
    .filter(Boolean);
  const median = (list) => {
    const sorted = list.filter((n) => n !== null).sort((a, b) => a - b);
    return sorted.length ? `${Math.round(100 * sorted[Math.floor(sorted.length / 2)])}%` : "-";
  };
  const per = (key) => (churns.length ? (sumOf(churns, key) / churns.length).toFixed(1) : "-");
  const atStakes = churns.filter((one) => one.atStakes);
  return [
    ["workstreams that opened a PR", stepped && stepped < period.to ? String(churns.length) : "-"],
    ["  share of their cost in the first review, median", median(churns.map((one) => one.firstLook))],
    ["  share of their cost after it, median", median(churns.map((one) => one.after))],
    ["    the same, at stakes (how many)", `${median(atStakes.map((one) => one.after))} (${atStakes.length})`],
    ["  late catches each, mean", per("lateCatches")],
    ["  gate turn-downs each, mean", per("turnedDown")],
  ];
};

// the PRs the gh account's user merged in [from, to), in every repo: each
// one's repo (owner/name), number, title and when it closed, and a count
// per repo; or why gh can't say
const mergedPRs = (from, to) => {
  const at = (date) => date.toISOString().replace(/\.\d+Z$/, "Z");
  try {
    const found = JSON.parse(
      execFileSync("gh", ["search", "prs", "--author=@me", "--merged-at", `${at(from)}..${at(new Date(to - 1000))}`, "--limit", "1000", "--json", "repository,number,title,closedAt"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
      }),
    );
    const repos = new Map();
    for (const { repository } of found) repos.set(repository.nameWithOwner, (repos.get(repository.nameWithOwner) ?? 0) + 1);
    return { count: found.length, repos, list: found.map(({ repository, number, title, closedAt }) => ({ repo: repository.nameWithOwner, number, title, closedAt })) };
  } catch (error) {
    return { why: `gh couldn't say: ${(error.stderr || error.message || "").trim().split("\n")[0]}` };
  }
};

// each agent type's steps in `period`, from the steps rows of agents whose
// last stop is in it, with the load at its agents' stops there
const stepsByType = (period, { agents, steps, loads }) => {
  const inside = within(period);
  const types = Map.groupBy([...steps.values()].filter(inside), (row) => agents.get(row.agent)?.type || "unknown");
  if (!types.size) return ["  no agent's steps recorded"];
  const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
  return columns([
    ["", "agents", "steps per agent", "weighted per step", "single reads", "compactions per agent", "load", "docs in per agent", "docs' share"],
    ...[...types]
      .sort((a, b) => sum(b[1], "cost") - sum(a[1], "cost"))
      .map(([type, rows]) => {
        const sampled = loads.filter((row) => row.kind === "agent" && row.type === type && inside(row)).map((row) => row.load);
        const read = docsTogether(rows);
        const counted = rows.filter((row) => row.docs).length;
        return [
          `  ${type}`,
          String(rows.length),
          String(Math.round(sum(rows, "steps") / rows.length)),
          short(Math.round(sum(rows, "cost") / (sum(rows, "steps") || 1))),
          percent(sum(rows, "singleReads"), sum(rows, "steps")),
          (sum(rows, "compactions") / rows.length).toFixed(1),
          sampled.length ? mean(sampled).toFixed(1) : "-",
          counted ? kb(read.chars / counted) : "-",
          counted ? percent(read.held, read.cost) : "-",
        ];
      }),
  ]);
};

// The weekly review's measures (the header says which are estimates): the
// 7 days from `day` beside the 7 before, then this week's merged PRs per
// repo, its costliest workstreams, its cost per agent type, each process
// review's cost, and the
// plan's seven_day windows that overlap it, each with the ledger's
// weighted tokens per 1% of it.
const week = (day) => {
  const book = ledger();
  const { agents, messages, compactions, forks, errors, steps, loads } = book;
  const from = new Date(`${day}T00:00`);
  const periods = [
    { from, to: later(from, 7) },
    { from: later(from, -7), to: from },
  ];
  // the first steps row's start: churn has no workstream before it (U1)
  const stepped = [...steps.values()].reduce((earliest, row) => (earliest && earliest <= new Date(row.from) ? earliest : new Date(row.from)), null);
  const measured = periods.map((period) => {
    const rows = messages.filter(within(period));
    const main = rows.filter((row) => !row.agent);
    const days = new Set(rows.map((row) => new Date(row.at).toLocaleDateString("sv"))).size;
    const context = main.map(contextOf).sort((a, b) => a - b);
    const auto = compactions.filter(within(period)).filter((row) => row.trigger === "auto");
    const compacted = auto.map((row) => row.preTokens).filter(Number.isFinite).sort((a, b) => a - b);
    const all = weighed(rows);
    const prs = mergedPRs(period.from, period.to);
    const cells = [
      ["weighted tokens", short(all)],
      ["  per active day", days ? short(all / days) : "-"],
      ["active days", String(days)],
      ["main sessions' share", percent(weighed(main), all)],
      ["main context per turn: mean", context.length ? short(context.reduce((sum, n) => sum + n, 0) / context.length) : "-"],
      ["  p95 / max", context.length ? `${short(context[Math.floor(0.95 * context.length)])} / ${short(context.at(-1))}` : "-"],
      ["agents per active day", days ? (new Set(rows.filter((row) => row.agent).map((row) => row.agent)).size / days).toFixed(1) : "-"],
      ["auto-compactions (in agents)", `${auto.length} (${auto.filter((row) => row.agent).length})`],
      ["  context compacted, median", compacted.length ? short(compacted[Math.floor(compacted.length / 2)]) : "-"],
      ["merged PRs", prs.why ? "-" : String(prs.count)],
      ["weighted per merged PR", prs.count ? short(all / prs.count) : "-"],
      ...churnCells(period, book, stepped),
      ["progress summaries not counted", String(forks.filter(within(period)).length)],
    ];
    return { period, rows, all, prs, cells };
  });
  const [now] = measured;
  const head = ({ from, to }) => `${stamp(from).slice(0, 10)}..${stamp(later(to, -1)).slice(0, 10)}`;
  const first = messages.map((row) => row.at).sort()[0];
  const types = Map.groupBy(now.rows, (row) => (row.agent ? (agents.get(row.agent)?.type ?? "unknown") : "main sessions"));
  // each process review, with the agents it started: listed, not capped
  // (D47), so one far over the others shows beside them
  const reviews = costliest(workstreams(now.rows.filter((row) => row.agent && agents.get(lineage(agents, row.agent).at(-1))?.type === "process-reviewer"), book));
  // each seven_day window that overlaps this week, at its highest reading
  const windows = new Map();
  for (const reading of readings().filter((reading) => reading.seven_day)) {
    const { resetsAt, used } = reading.seven_day;
    const start = windowFrom("seven_day", resetsAt);
    if (start >= periods[0].to || resetsAt * 1000 <= from.getTime()) continue;
    const best = windows.get(resetsAt);
    if (!best || used >= best.used) windows.set(resetsAt, { start, used, at: new Date(reading.at) });
  }
  const readLines = [...windows].map(([resetsAt, { start, used, at }]) => {
    const spent = weighed(messages.filter(within({ from: start, to: at })));
    return (
      `  to ${stamp(resetsAt * 1000)}: ${used}% at ${stamp(at)}; ${short(spent)} weighted by then, ${used ? `about ${short(spent / used)}` : "-"} per 1%` +
      (first && new Date(first) > start ? " (began before the ledger: reads low)" : "")
    );
  });
  return [
    `Week of ${head(periods[0])} beside the week before (weighted numbers are estimates: usage.mjs's header):`,
    ...columns([["", head(periods[0]), head(periods[1])], ...now.cells.map(([name], i) => [name, ...measured.map(({ cells }) => cells[i][1])])]),
    first && new Date(first) > periods[1].from && `The ledger's first row is ${stamp(first)}: the weeks before it read low.`,
    stepped && stepped > periods[1].from && `The churn rows count only workstreams from ${stamp(stepped)}, when steps were first recorded.`,
    errors && `${plural(errors, "recording")} failed in the whole ledger, not only this week: its "error" rows say why.`,
    "",
    now.prs.why ? `Merged PRs: ${now.prs.why}` : `Merged PRs: ${[...now.prs.repos].map(([repo, n]) => `${repo} ${n}`).join(", ") || "none"}`,
    "",
    "Costliest workstreams this week (weighted, share):",
    ...columns(
      costliest(workstreams(now.rows, book))
        .slice(0, 5)
        .map(({ label, agents, cost }) => [`  ${label.slice(0, 60)}${agents ? ` (${plural(agents, "agent")})` : ""}`, short(cost), percent(cost, now.all)]),
    ),
    "",
    "Cost by agent type this week (weighted, share, agents):",
    ...columns(
      costliest([...types].map(([type, rows]) => ({ type, rows }))).map(({ type, rows, cost }) => [
        `  ${type}`,
        short(cost),
        percent(cost, now.all),
        type === "main sessions" ? "" : String(new Set(rows.map((row) => row.agent)).size),
      ]),
    ),
    "",
    "Process reviews this week (weighted, share; each one, to set beside the others):",
    ...(reviews.length ? columns(reviews.map(({ label, cost }) => [`  ${label.slice(0, 60)}`, short(cost), percent(cost, now.all)])) : ["  none"]),
    "",
    "Steps by agent type this week (each agent's latest steps row; single reads: a step whose one call reads, builders 47% in the 2026-11-22 usage audit; docs: the Markdown read, outside a git dir and /tmp, and rereading it as a share of the cost):",
    ...stepsByType(now.period, book),
    "",
    "The plan's week (seven_day) as read, with the ledger's weighted tokens from its start to that reading:",
    ...(readLines.length ? readLines : ["  no reading"]),
  ]
    .filter((line) => typeof line === "string")
    .join("\n");
};

// At a main session's startup, a line for Claude when the weekly review is
// due (the header says when), and the time it said so
const reviewDue = (input) => {
  if (input.source !== "startup" || input.agent_id || input.agent_type) return;
  const entries = [...readFileSync(LOG, "utf8").matchAll(/^### (\d{4}-\d{2}-\d{2})/gm)].map(([, day]) => day).sort();
  const offered = existsSync(OFFERED) ? Date.parse(readFileSync(OFFERED, "utf8")) || 0 : 0;
  const last = entries.at(-1);
  if (Date.now() - Math.max(offered, last ? new Date(`${last}T00:00`).getTime() : 0) < 7 * DAY) return;
  mkdirSync(USAGE, { recursive: true });
  writeFileSync(OFFERED, new Date().toISOString());
  return context(
    "SessionStart",
    `The weekly token review is due: ${last ? `the last entry in ${LOG} is from ${last}` : `${LOG} has no entry yet`}. ` +
      `In your first reply, offer the user to run it; on their yes, start the agents that file's "Running a review" names. This is said once a week.`,
  );
};

// The process review (the dotfiles' docs/process.md, Capture): each merged
// PR that churned gets one, by a fresh process-reviewer agent the main
// session starts, with no budget or cap (D47). `--due` (an async
// UserPromptSubmit entry, and by hand) refreshes REVIEWS/due.json, at most
// every 10 minutes and one run at a time, first reading again the window's
// steps rows an older steps.mjs read (`readAgain`): of the PRs the gh account merged
// in the last 7 days (and since process.json's `reviews.since`) that an
// agent opened and that have no report yet, those with a late catch or a
// gate turn-down (`churnOf`; a clean PR has nothing to explain), all of them,
// the most churned tokens first (its cost after its first review ended), for the
// order the main session starts them in, two at a time. The 7 days only
// bound gh's search: each PR is named once, at the next prompt, so one
// isn't missed while sessions run daily. Each with its phases' agents,
// where its change files are, and the report's path. Its cost: the
// ledger's parse (~0.2 s), one gh search, and a gh call and a few git
// calls per new candidate (a PR's branch and commits are kept in due.json),
// in the background.
// The prompt hook then names each due PR once, at the first main-session
// prompt after it joins the list, in whichever session that is, and stays
// quiet until another joins (REVIEWS/shown, the PRs already named: the
// user's call of 2026-12-02, as a session runs for days and a list said at
// every message is noise), reading those two small files: never in
// an agent, nor on a task notification, whose turn already carries an
// agent's report. While process.json's `enabled` is false it says nothing.
const REVIEWS = join(homedir(), ".claude/process/reviews");
const DUE = join(REVIEWS, "due.json");
// the due PRs the prompt hook has named, one `owner/name#number` a line
const SHOWN = join(REVIEWS, "shown");
const PROCESS = join(CLAUDE, "../../docs/process.json");
const REFRESH = 10 * 60 * 1000;

// process.json's switch and the day reviews start from; an unreadable file is off
const processSettings = () => {
  try {
    const { enabled = false, reviews = null } = JSON.parse(readFileSync(PROCESS, "utf8"));
    return { enabled, since: reviews?.since ?? null };
  } catch {
    return { enabled: false };
  }
};

const reportOf = (repo, number) => join(REVIEWS, `${repo.replace("/", "-")}-${number}.md`);

// the git dirs (common) of the checkouts the ledger's sessions and agents
// ran in, and the dotfiles', each with its project (lib's projectOf, as
// capture.mjs files a signal), by the repo (owner/name) their origin names
const checkouts = (book) => {
  const byRepo = new Map();
  const cwds = new Set([...book.sessions.values(), ...book.agents.values()].map((row) => row.cwd).filter(Boolean));
  cwds.add(join(homedir(), ".dotfiles"));
  const seen = new Set();
  for (const cwd of cwds) {
    if (!existsSync(cwd)) continue;
    try {
      const common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
      if (seen.has(common)) continue;
      seen.add(common);
      const repo = githubOrigin(cwd);
      const key = repo && `${repo.owner}/${repo.name}`;
      if (key) byRepo.set(key, [...(byRepo.get(key) ?? []), { common, project: projectOf(cwd) }]);
    } catch {}
  }
  return byRepo;
};

// the folder holding a branch's change files (its survey-<branch>.md): the
// worktree's entry while it stands, the main checkout's own, or the copy
// prune-merged kept
const filesOf = (repo, branch, places) => {
  const kept = join(homedir(), ".claude/process/work", repo.replace("/", "-"));
  const dirs = [kept];
  for (const { common } of places) {
    dirs.push(join(common, "claude"));
    const trees = join(common, "worktrees");
    if (existsSync(trees)) dirs.push(...readdirSync(trees).map((name) => join(trees, name, "claude")));
  }
  return dirs.find((dir) => existsSync(join(dir, `survey-${branch}.md`))) ?? null;
};

// a PR's head branch and its commits' shas, or null when gh can't say
const prOf = (repo, number) => {
  try {
    const { headRefName, commits } = JSON.parse(
      execFileSync("gh", ["pr", "view", String(number), "-R", repo, "--json", "headRefName,commits"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }),
    );
    return { branch: headRefName ?? null, shas: (commits ?? []).map((commit) => commit.oid) };
  } catch {
    return null;
  }
};

// the workstreams that built `repo`#`number`, oldest first: the top agent
// of each tree that made one of its commits (`shas`, the PR's; each phase
// of a change can be a fresh agent: the change skill, Phases), and of the
// tree that opened it. Empty when no agent opened it (a main session, or
// by hand): none of the ledger's rows says what such a PR's work was
const phasesOf = (repo, number, shas, { agents, steps }) => {
  const rows = [...steps.values()].filter((row) => Array.isArray(row.happened));
  const top = (row) => lineage(agents, row.agent).at(-1);
  const opener = rows.find((row) => row.happened.some((item) => item.what === "pr" && item.action === "create" && item.repo === repo && item.number === number));
  if (!opener) return [];
  const made = (item) => item.what === "commit" && item.sha?.length >= 7 && shas.some((sha) => sha.startsWith(item.sha));
  const tops = new Set([top(opener), ...rows.filter((row) => row.happened.some(made)).map(top)]);
  return [...tops].filter((id) => steps.has(id)).sort((a, b) => new Date(steps.get(a).from) - new Date(steps.get(b).from));
};

// the worktrees `repo`#`number` was built in, by the checkout steps.mjs
// tagged on `ids`' items that opened it or made its commits (`shas`)
const prCheckouts = (ids, { steps }, repo, number, shas) => {
  const its = (item) =>
    (item.what === "pr" && item.action === "create" && item.repo === repo && item.number === number) ||
    (item.what === "commit" && item.sha?.length >= 7 && shas.some((sha) => sha.startsWith(item.sha)));
  const items = ids.flatMap((id) => steps.get(id)?.happened ?? []);
  return [...new Set(items.filter(its).map((item) => item.checkout).filter(Boolean))];
};

// The ledger as one PR's work saw it (L242): `ids`' items in another of
// their worktrees left out, with their cost and the agents they started,
// so a builder that went on to a second PR in a new worktree isn't
// counted in the first's (a0dbad62f7edaa25e: #606, then #610's plan). An
// item tagged with no worktree (before the agent named one, or a row read
// before items had one) stays. The whole ledger when `checkouts` is empty
const scoped = (ids, book, checkouts) => {
  if (!checkouts?.length) return book;
  const steps = new Map(book.steps);
  const gone = new Set();
  for (const id of ids) {
    const row = steps.get(id);
    if (!Array.isArray(row?.happened)) continue;
    const away = (item) => item.checkout && !checkouts.includes(item.checkout);
    const out = row.happened.filter(away);
    if (!out.length) continue;
    for (const item of out) if (item.agent) gone.add(item.agent);
    steps.set(id, { ...row, happened: row.happened.filter((item) => !away(item)), cost: row.cost - sumOf(out, "cost") });
  }
  const agents = new Map([...book.agents].filter(([agent]) => !lineage(book.agents, agent).some((up) => gone.has(up))));
  return { ...book, agents, steps };
};

const shownPRs = () => new Set(existsSync(SHOWN) ? lines(readFileSync(SHOWN, "utf8")) : []);

// how much a PR's work churned, for the ranking: the tokens it spent after
// its first review ended, then its late catches and gate turn-downs together
const churned = ({ churn }) => [(churn.after ?? 0) * churn.cost || 0, churn.lateCatches + churn.turnedDown];
const byChurn = (a, b) => churned(b)[0] - churned(a)[0] || churned(b)[1] - churned(a)[1];

// refreshes due.json (unless fresh, or another run has it) and returns it
const refreshDue = () => {
  const settings = processSettings();
  let cached = null;
  try {
    cached = JSON.parse(readFileSync(DUE, "utf8"));
  } catch {}
  if (cached && Date.now() - Date.parse(cached.at) < REFRESH) return cached;
  if (!settings.enabled || !settings.since) return cached;
  const held = join(REVIEWS, "due.lock");
  if (!lock(held)) return cached;
  try {
    const week = { from: new Date(Date.now() - 7 * DAY), to: new Date(Date.now() + 60_000) };
    const since = new Date(Math.max(Date.parse(`${settings.since}T00:00`), week.from));
    readAgain(ledger().steps, since.getTime());
    const book = ledger();
    // a merged PR's branch and commits don't change: gh is asked once
    const known = new Map(Object.entries(cached?.prs ?? {}));
    const merged = mergedPRs(since, week.to);
    if (merged.why) return cached;
    const places = checkouts(book);
    const candidates = [];
    for (const pr of merged.list) {
      const report = reportOf(pr.repo, pr.number);
      // gh only for a PR an agent opened: no other has a record to read
      if (existsSync(report) || !phasesOf(pr.repo, pr.number, [], book).length) continue;
      const key = `${pr.repo}#${pr.number}`;
      if (!known.has(key)) {
        const asked = prOf(pr.repo, pr.number);
        if (!asked) continue;
        known.set(key, asked);
      }
      const { branch, shas } = known.get(key);
      const agents = phasesOf(pr.repo, pr.number, shas, book);
      const checkouts = prCheckouts(agents, book, pr.repo, pr.number, shas);
      const churn = churnOf(agents, scoped(agents, book, checkouts));
      // a clean PR, or one recorded before `happened` was a list, gets none
      if (!churn || churn.lateCatches + churn.turnedDown === 0) continue;
      const here = places.get(pr.repo) ?? [];
      candidates.push({ ...pr, agents, checkouts, branch, project: here[0]?.project ?? pr.repo.split("/")[1], files: branch && filesOf(pr.repo, branch, here), report, churn });
    }
    const due = candidates.sort(byChurn);
    // only this week's PRs are asked about again
    const inWeek = new Set(merged.list.map((pr) => `${pr.repo}#${pr.number}`));
    for (const key of known.keys()) if (!inWeek.has(key)) known.delete(key);
    const fresh = { at: new Date().toISOString(), due, prs: Object.fromEntries(known) };
    mkdirSync(REVIEWS, { recursive: true });
    writeFileSync(DUE, JSON.stringify(fresh, null, 1));
    return fresh;
  } finally {
    rmSync(held, { recursive: true, force: true });
  }
};

// a due PR as the main session briefs its reviewer with it
const dueLine = (pr) =>
  `- ${pr.repo}#${pr.number}, "${pr.title}", merged ${String(pr.closedAt).slice(0, 10)}: ${pr.agents.length > 1 ? `its ${pr.agents.length} phases' agents ${pr.agents.join(",")}` : `workstream agent ${pr.agents[0]}`}${pr.checkouts?.length ? `, built in worktree ${pr.checkouts.join(",")}` : ""}, project ${pr.project}, ` +
  `its change files ${pr.files ?? `not found (branch ${pr.branch ?? "unknown"})`}, report to ${pr.report}`;

// At a main session's prompt (not a task notification), each due PR not
// yet named in any session
const reviewsDue = (input) => {
  if (input.agent_id || String(input.prompt ?? "").includes("<task-notification>")) return;
  if (!processSettings().enabled || !existsSync(DUE)) return;
  const { due = [] } = JSON.parse(readFileSync(DUE, "utf8"));
  const shown = shownPRs();
  const fresh = due.filter((pr) => !shown.has(`${pr.repo}#${pr.number}`));
  if (!fresh.length) return;
  mkdirSync(REVIEWS, { recursive: true });
  appendFileSync(SHOWN, fresh.map((pr) => `${pr.repo}#${pr.number}\n`).join(""));
  return context(
    "UserPromptSubmit",
    `${plural(fresh.length, "merged PR")} due a process review (usage.mjs's hook, from ${DUE}; each said once, when it joins the list):\n${fresh.map(dueLine).join("\n")}\n` +
      `Start a process-reviewer agent for each, at most two at a time, giving it its line and nothing about what to look for. As each finishes: \`node ~/.claude/hooks/capture.mjs --report <its report>\`, then the curator's fast path on those signals (agents/curator.md), and bring the user its call on each cause as one yes/no, and each lead the report's Not followed lists, with the size and reason it gives there, so the user says whether one is followed.`,
  );
};

// Each agent's latest steps row again from its transcript, where it's
// still on disk: a copy of the row with only what a change to steps.mjs's
// reading of the calls moves (`starts`, `happened`), appended so
// it stands. The rest stays as recorded, so `--week` reads the same: its
// time (`at`), cost, docs counting and a review's `findings`, read from a
// file a later pass has since replaced. An agent whose transcript went on
// past its row is still running, and its next stop writes a fresh one.
const RESTEPPED = ["starts", "happened"];

// The reader's version: a hash of steps.mjs and the lib.mjs and readers.mjs
// readers it imports (L216: a row read before a reader learned a PR's repo
// hid its PR from --due). A steps row carries the one that read it, and
// stepped.json the one each agent's row was last read again with, as a row
// read again unchanged appends nothing.
const STEPPED = join(USAGE, "stepped.json");
let version;
const reader = () =>
  (version ??= createHash("sha256")
    .update(["steps.mjs", "lib.mjs", "readers.mjs"].map((name) => readFileSync(join(CLAUDE, "hooks", name), "utf8")).join("\0"))
    .digest("hex")
    .slice(0, 12));

// --due's upkeep, before it ranks: each steps row in its window (at or after
// `from`, ms) an older reader read is read again, once per reader, each
// moved row appended as it's found and each read recorded, so a kill keeps
// what's done; stepped.json keeps only the window's agents
const readAgain = (steps, from) => {
  const live = reader();
  let stepped = {};
  try {
    stepped = JSON.parse(readFileSync(STEPPED, "utf8"));
  } catch {}
  const kept = {};
  for (const [id, row] of steps) {
    if (!(Date.parse(row.at) >= from)) continue;
    if (row.reader === live || stepped[id] === live) {
      if (stepped[id]) kept[id] = stepped[id];
      continue;
    }
    // a transcript that can't be read (gone since the check) counts as read,
    // as a gone one does, so one bad file doesn't stop --due every run
    let again = {};
    try {
      again = restepOne(id, row);
    } catch {}
    if (again.row) append([again.row]);
    kept[id] = stepped[id] = live;
    mkdirSync(USAGE, { recursive: true });
    writeFileSync(STEPPED, JSON.stringify(stepped));
  }
  writeFileSync(STEPPED, JSON.stringify(kept));
};
// an agent's transcript from its ledger row, in whichever project folder
// holds its session; undefined once it's gone from disk
const transcriptOf = (row) => {
  const projects = join(homedir(), ".claude/projects");
  const folders = existsSync(projects) ? readdirSync(projects).map((name) => join(projects, name)) : [];
  return folders.map((folder) => agentTranscript(join(folder, `${row.session}.jsonl`), row.agent)).find(existsSync);
};
// what reading one agent's row again found: gone (no row or no
// transcript), running, same, or moved, with the row to append
const restepOne = (id, row) => {
  const transcript = row && transcriptOf(row);
  if (!transcript) return { found: "gone" };
  const profile = profileOfFile(transcript, (tokens) => cost({ ...tokens, agent: id }));
  if (profile.to > Date.parse(row.at)) return { found: "running" };
  const again = Object.fromEntries(RESTEPPED.map((key) => [key, profile[key]]));
  if (RESTEPPED.every((key) => JSON.stringify(row[key]) === JSON.stringify(again[key]))) return { found: "same" };
  return { found: "moved", row: { ...row, ...again, reader: reader() } };
};

const restep = (ids) => {
  const { steps } = ledger();
  const tally = { moved: 0, same: 0, gone: 0, running: 0 };
  const rows = [];
  for (const id of ids.length ? ids : [...steps.keys()]) {
    const { found, row } = restepOne(id, steps.get(id));
    tally[found]++;
    if (row) rows.push(row);
  }
  if (rows.length) append(rows);
  return `Re-stepped ${plural(tally.moved, "agent")}; ${tally.same} unchanged, ${tally.gone} with no steps row or no transcript on disk, ${tally.running} still running.`;
};

// the CLI, when run rather than imported (repeats.mjs reads the ledger,
// cost and its number formats through its exports)
if (import.meta.main) {
  const RUNS = "[--agent <id>] [--record <id>[,<id>…] [--worktree <name>[,<name>…]]] [--week] [--since <YYYY-MM-DD>] [--restep [<id>…]] [--due]";
  const { values: flags, positionals } = flagsOf("usage", RUNS, {
    options: { hook: { type: "boolean" }, status: { type: "boolean" }, agent: { type: "string" }, record: { type: "string" }, worktree: { type: "string" }, week: { type: "boolean" }, since: { type: "string" }, restep: { type: "boolean" }, due: { type: "boolean" } },
    allowPositionals: true,
  });
  // only --restep takes ids; a stray word anywhere else (`--week 2026-11-20`,
  // a forgotten --since) is turned down as flagsOf turns down a typo
  if (positionals.length && !flags.restep) {
    console.error(`usage: only --restep takes ids, not ${positionals.join(" ")}\nUsage: node ~/.claude/hooks/usage.mjs ${RUNS}`);
    process.exit(1);
  }

  const HOOKS = { SessionStart: reviewDue, UserPromptSubmit: (input) => finished(input) ?? reviewsDue(input), PostToolUse: finished };
  if (flags.hook) hook((input) => (HOOKS[input.hook_event_name] ?? record)(input));
  else if (flags.due) {
    const now = refreshDue();
    console.log(now ? JSON.stringify(now, null, 1) : "Nothing due: the process layer is off, docs/process.json has no reviews.since, or gh couldn't say.");
  } else if (flags.status) status();
  else if (flags.restep) console.log(restep(positionals));
  else if (flags.record) {
    const ids = flags.record.split(",");
    const record = recordOf(ids, scoped(ids, ledger(), flags.worktree?.split(",")));
    console.log(record ? JSON.stringify(record, null, 1) : `No steps recorded for agent ${flags.record.split(",").join(" or ")}.`);
    if (!record) process.exitCode = 1;
  }
  else if (flags.agent) {
    const text = report(flags.agent);
    console.log(text ?? `No usage recorded for agent ${flags.agent}.`);
    if (!text) process.exitCode = 1;
  } else {
    // the week defaults to the 7 days before today, the table to today
    const day = flags.since ?? later(new Date(), flags.week ? -7 : 0).toLocaleDateString("sv");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(new Date(`${day}T00:00`).getTime())) {
      console.error(`usage: --since takes a day, YYYY-MM-DD, not ${day}`);
      process.exitCode = 1;
    } else console.log(flags.week ? week(day) : table(day));
  }
}
