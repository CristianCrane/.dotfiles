// The status line (settings.json's statusLine): the model, how full the
// context is, and the plan's two windows, from the input Claude Code gives
// a status line on stdin (code.claude.com/docs/en/statusline, Available
// data: `rate_limits`, five_hour and seven_day, each a used_percentage and
// a resets_at in epoch seconds; absent until a session's first reply, seen
// in 2.1.308). Each reading of the windows that differs from the last is
// appended to ~/.claude/usage/windows.jsonl, so a session before its first
// reply can show the latest one.
//
// It was usage.mjs's --status, kept on its own when the rest of usage.mjs
// went with the old process layer (the user, 2026-12-08: "remove all
// except the token status line").

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { lines, unread } from "./lib.mjs";

const USAGE = join(homedir(), ".claude/usage");
const READINGS = join(USAGE, "windows.jsonl");
// the user's time zone, for times they read: the machine's clock is UTC, and
// "for the reset time, i want to see it in my current time zone (new york)"
// (the user, 2026-12-04)
const ZONE = "America/New_York";
// the plan's windows as the status line's input names them, in the order
// windows.jsonl's rows keep them (the line shows them shortest first): each
// with its label and how its reset time shows, the 5-hour window's as a
// time, the week's with its day
const WINDOWS = [
  { key: "seven_day", hours: 7 * 24, label: "week", reset: new Intl.DateTimeFormat("en-US", { timeZone: ZONE, weekday: "short", hour: "numeric", minute: "2-digit" }) },
  { key: "five_hour", hours: 5, label: "5h", reset: new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hour: "numeric", minute: "2-digit" }) },
];

// a percentage as a whole number, a half to the even one, as jq's round did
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

// The line: the model in cyan, how full the context is, and each of the
// plan's windows, its used % and when it resets in the user's zone. The
// input has the windows from a session's first reply on; before it, the line
// shows the last reading any session saved, dimmed until the first reply
// brings a fresh one, as a fresh session is when the user picks what to start
// and that reading may be out of date; a window with neither (or reset since)
// is left off, with no placeholder. Input that can't be read still prints the
// line's frame and exits 1, as the jq one-liner this replaced did. The line
// is printed before the reading is saved, and a save that fails costs only
// the reading.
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
  if (row && last?.replace(/^\{"at":"[^"]*",/, "{") !== JSON.stringify(row)) {
    mkdirSync(USAGE, { recursive: true });
    appendFileSync(READINGS, JSON.stringify({ at: new Date().toISOString(), ...row }) + "\n");
  }
} catch {}
