// `gh pr create` waits for the branch's change review (the `change` skill):
// it is turned down until the review exists (a dictated change that holds
// has none: lib's dictatedHolds) with a valid header, of a commit on the
// branch, and the PR body's file exists: a draft opens on that (L215). A
// PR leaves draft (`gh pr ready`, or `gh pr create` without `--draft`)
// once the body, read from its file (and for gh pr ready, the same as the
// PR's on GitHub), is in the skill's shape (its parts, Check these's
// permalinks, Change collapsed, nothing else) and closes in its Change
// section every finding of that review, of the UX review (which a body
// with Before / after needs) and of the critical review: as fixed, as
// `listed` or `filed in #<n>` for one marked `[polish]`, as the user ruled
// in words they typed, or in the review's own word on it, each review's
// for its own findings; and once, besides that (notReady), no
// review owes a fix its recheck (a header's `<r> to recheck` above 0, less
// what the user ruled on), the change review has read every commit since
// its last pass whose subject names no finding it fixes nor `(CI)` (lib's unreadSince),
// and the doc curator has marked every note in the branch's doc notes (in a
// repo with a docs map: .dotfiles#61, docs.mjs). It once also waited for the
// branch's lessons file; a process review of the merged work reads its
// costs instead (the dotfiles' docs/process-decisions.md, D40).
// The closing check is the backstop for the reviewer's last word (the
// change skill, Review), not a rule of its own: in words alone, the
// principle failed three times in two days, builders answering UX
// findings away on empire-cleaning #527, #536 and #538 (2026-11-22, 23).
// A prototype branch's PR (lib's prototypeBranch) is turned down either
// way: it skipped the reviews because it never merges.
//
// The gate knows each closing it asks for, so it gives it (L231): a
// turned-down closing comes back with the line it takes, and
// `node review-gate.mjs --closings [<branch>]` prints every finding's line
// for the body (closingFor). A body the create's own command writes by
// heredoc into its file is read from the heredoc (heredocInto).
//
// Only the user merges a PR of the dotfiles (DOTFILES; their CLAUDE.md):
// `gh pr merge` on one goes through only naming the PR by its number
// alone, from a checkout of it, and only when a message the user typed in
// this session asks to merge that number. The one exception is a process
// batch (lib's processBatch; the dotfiles' docs/process.md, Landing),
// whose approval is the user's verdicts in its log: run bare from its own
// checkout, it merges once its review reads HEAD and owes no recheck (so a
// reviewer has read every fix the agent would merge), its first commit
// only adds log entries, and every later commit names one of them (`L<n>`)
// with a yes or edit verdict (batchUnapproved). Another repo's merges go
// through. What it can't hold:
// a message that negates the ask ("don't merge #12"), and a merge by any
// other route (`gh api`, the web).
//
// It reads Bash and Monitor commands alike (settings.json registers it on
// `Bash|Monitor`): a Monitor runs its command in a shell too, so a
// `gh pr merge`, create or ready there is gated as in Bash.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import {
  argsOf,
  arrowAt,
  CLOSINGS,
  closingOf,
  STANDS,
  POLISH,
  atStakes,
  base,
  stackedOn,
  branchOf,
  deny,
  dirOf,
  findingLine,
  tagsOf,
  findingLines,
  flagsOf,
  git,
  githubOrigin,
  has,
  hook,
  idsOf,
  lines,
  masked,
  onBranch,
  passOf,
  polishIds,
  positional,
  processBatch,
  prArgs,
  prototypeBranch,
  prStep,
  review,
  RULED,
  rulingOn,
  seenBy,
  stateFile,
  step,
  stillHead,
  unquote,
  unreadSince,
  userMessages,
  userRuled,
  uxReviewKind,
  WORD,
  workOf,
  worktrees,
} from "./lib.mjs";
import { expansions, pathsOf } from "./readers.mjs";

// the repo whose PRs only the user merges
const DOTFILES = "CristianCrane/.dotfiles";

const PR_STEP = prStep("create", "ready", "merge");

// the value a flag (`long` or `short`) takes, if any, in this gh
// command's own arguments: found in the masked text (so a title or body
// that mentions it doesn't count) and read from the original
const flagOf = (command, hidden, end, long, short) => {
  const args = argsOf(hidden, end);
  const flag = new RegExp(`(?:^|\\s)(?:${long}|${short})(?:=|\\s+)("[^"]+"|'[^']+'|\\S+)`, "d").exec(args);
  if (!flag) return undefined;
  const [start, finish] = flag.indices[1];
  return unquote(command.slice(end + start, end + finish));
};
// the branch `--head` names, its owner aside
const headOf = (command, hidden, end) => flagOf(command, hidden, end, "--head", "-H")?.replace(/^[^:]*:/, "");

// why a stacked branch's PR can't open or merge into `target` (its
// `--base`, or baseRefName), if it can't: its gates read only what it adds
// to the open branch below it (lib's stackedOn, L221), so a PR into main
// would carry that branch's commits unread (round 1's F11)
const offStack = (cwd, target, fix) => {
  const below = stackedOn(cwd)?.name;
  if (!below || target === below) return null;
  return `${branchOf(cwd)} is built on ${below}, still open on origin, and its gates read only what it adds to ${below}, so its PR ${target ? `into ${target}` : "into the default branch"} would carry ${below}'s commits unread: ${fix(below)}`;
};

// a turn-down stops the whole command, so it says so: a push or an edit of
// the body chained before the gh command didn't run either
const turnDown = (reason, verb) =>
  deny(`${reason} Nothing in this command ran, steps before gh pr ${verb} included: run each step as its own command (a leading \`cd <dir> &&\` is no step, only where it runs).`);

// a prototype branch's PR, turned down whatever else it has
const prototypeTurnDown = (branch, verb) =>
  turnDown(
    `${branch} is a prototype branch: it skipped the survey and the reviews because it never merges, so it never becomes a PR. Build the pick on its own branch (not prototype-…) with the full flow, as the \`change\` skill's Prototype rule says.`,
    verb,
  );

// why the branch's PR can't leave draft yet for its doc notes (the change
// skill's Build): a note the doc curator hasn't marked `done: <sha>` or
// `dropped: <why>`. A note is a list item from its `- fact:` line to the
// next item; no notes file, no hold
const notesOpen = (cwd, work) => {
  const file = stateFile(cwd, "doc-notes", work.key);
  if (!existsSync(file)) return null;
  const notes = readFileSync(file, "utf8").split(/^(?=[-*] )/m).filter((note) => /^[-*] fact:/.test(note));
  const open = notes.filter((note) => !/^\s+(?:done|dropped):\s*\S/m.test(note));
  if (!open.length) return null;
  return `${work.branch} has ${open.length} doc note(s) the doc curator hasn't written yet (${file}): run the doc-curator agent on the branch (${step("Review")}, before round 1), which commits the docs' changes and marks each note \`done: <sha>\` or \`dropped: <why>\`.`;
};

// the PR body's labelled parts (the `change` skill's PR body step), in its
// order: whether each must be there, whether its sentence is on its line, and
// how many permalinks it holds. `## Change` follows, collapsed
const PARTS = [
  { label: "Problem", required: true, sentence: true },
  { label: "Fix", required: true, sentence: true },
  { label: "Check these", required: true, links: [1, 5] },
  { label: "Before / after" },
  { label: "Tests" },
];

// the Change section, collapsed in a closed <details>: the blank line after
// </summary> lets GitHub draw its heading
const COLLAPSED = /^<details>\s*<summary>Change<\/summary>[ \t]*\n[ \t]*\n(## Change[ \t]*\n[\s\S]*?)^<\/details>/m;

// a permalink: a file's lines at a commit's full sha, with its owner and repo
const PERMALINK = /https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/blob\/([0-9a-f]{40})\//g;

// what keeps the body from the skill's shape, outside fenced code: a part
// missing or short of what it holds, a label (any line led by bold) or
// heading it doesn't have, a permalink at no commit on the branch or to
// another repo than origin's, or
// Change not collapsed. The Change section, when it's there, comes back to
// be checked against the review
const shapeOf = (text, cwd) => {
  const prose = text.replace(/^```[\s\S]*?^```/gm, "");
  const problems = [];
  // each label's block: its line's rest, then the lines up to the next
  // label or the collapsed Change
  const blocks = new Map();
  let block = null;
  for (const line of prose.split("\n")) {
    const label = /^\*\*(.+?):?\*\*:?(.*)$/.exec(line);
    if (label) blocks.set(label[1], (block = { rest: label[2].trim(), text: "" }));
    else if (/^<details>/.test(line)) block = null;
    else if (block) block.text += `${line}\n`;
  }
  for (const { label, required, sentence, links } of PARTS) {
    const part = blocks.get(label);
    if (!part) {
      if (required) problems.push(`no \`**${label}:**\``);
      continue;
    }
    if (sentence && !part.rest) problems.push(`\`**${label}:**\` has no sentence on its line`);
    const count = links && [...part.text.matchAll(PERMALINK)].length;
    if (links && (count < links[0] || count > links[1]))
      problems.push(
        `\`**${label}:**\` has ${count} permalink(s) (\`https://github.com/<owner>/<repo>/blob/<full sha>/<path>#L<a>-L<b>\`), not ${links.join(" to ")}`,
      );
  }
  const stray = [
    ...[...blocks.keys()].filter((label) => !PARTS.some((part) => part.label === label)).map((label) => `**${label}**`),
    ...lines(prose).filter((line) => /^#{1,6}\s/.test(line) && !/^## Change\s*$/.test(line)),
  ];
  if (stray.length) problems.push(`parts it doesn't have: ${stray.map((part) => `\`${part}\``).join(", ")}`);
  const permalinks = [...prose.matchAll(PERMALINK)];
  const elsewhere = [...new Set(permalinks.map((link) => link[3]))].filter((sha) => !onBranch(cwd, sha));
  if (elsewhere.length)
    problems.push(`permalinks at ${elsewhere.map((sha) => sha.slice(0, 7)).join(", ")}, no commit on this branch: link at HEAD's full sha`);
  // a link to the checkout's folder name, not its repo's (CristianCrane/dotfiles
  // for CristianCrane/.dotfiles: 4 PRs, 2026-11-23 to 25; L193)
  const origin = githubOrigin(cwd);
  const own = origin && `${origin.owner}/${origin.name}`;
  const others = own && [...new Set(permalinks.map((link) => `${link[1]}/${link[2]}`))].filter((repo) => repo.toLowerCase() !== own.toLowerCase());
  if (others?.length) problems.push(`permalinks to ${others.join(", ")}, not this PR's repo: link to github.com/${own}`);
  const collapsed = COLLAPSED.exec(prose);
  if (!collapsed)
    problems.push(
      "no `## Change` collapsed as `<details><summary>Change</summary>`, a blank line, `## Change` and its lines, then `</details>`",
    );
  return { problems, section: collapsed ? lines(collapsed[1]) : null, seen: blocks.has("Before / after") };
};

// the words that close a finding with no fix on the branch: the reviewer's
// own, as it has the last word (the `change` skill, Review), so a PR body's
// line passes with one only when the review gives the finding it too, as
// the word after the last → of its own line for the finding, but for a
// fix off the branch (FIXED_WORDS) to a finding owing no recheck (unclosed).
// Both lines are read after their last → (lib's closingOf), as a
// finding's text before it can quote one of the words (dotfiles review
// F13, 2026-11-23), and only by the word that opens the closing (lib's
// CLOSINGS, L236)
const FIXED_WORDS = ["fixed in the survey", "fixed elsewhere"];
const REVIEWERS_WORDS = [...FIXED_WORDS, "conceded", "turned down", "ruled by the user"];
// the user outranks the reviewer: a case put to them, when no pass of the
// reviewer runs to weigh it, closes by their ruling in the body alone
// (lib's userRuled)
// a later pass's polish, marked `[polish]` in the review, needs no fix: it
// closes on the body's list (`listed`) or in an issue (lib's POLISH; the
// `change` skill's Review, 2026-11-26). Only a later pass's (its header's
// `recheck <n>` or `pass <n>`): the first look's file is most changes'
// last, and its polish is fixed (round 1 F31)
const laterPass = (path) => {
  const pass = passOf(path);
  return Boolean(pass?.recheck || pass?.pass);
};
// whether the review marks finding `id` `[tag]`: in the tags that open
// its line, after its id, not in its words (a finding about `[recheck]`
// read as owing one; recheck 1 F18)
const tagged = (review, id, tag) => findingLines(review.text, id).some((line) => tagsOf(line, id).tags.includes(`[${tag}]`));
// whether finding `id`'s fix in `review` (its path and text) owes a
// recheck: in a critical review every finding but a `[polish]` one
// (critical-reviewer.md, Output), in any other one marked `[recheck]`
const owesRecheck = (review, id) =>
  review.path.includes("/critical-review-") ? !tagged(review, id, "polish") : tagged(review, id, "recheck");
const wordOf = (line) => REVIEWERS_WORDS.find((word) => closingOf(line).startsWith(word));

// why no line of the Change section closes finding `id` of `review` (its
// path and text), or null when one does: `fixed in <sha>` (a commit on
// this branch), `listed` or `filed in #<n>` for a later pass's `[polish]`
// finding, the user's ruling in their words (userRuled), or the review's
// own word on it. `fixed in the survey` and `fixed elsewhere:` close one
// owing no recheck on the body's word alone: its fix is paperwork no
// reviewer comes back for, and asking the review's word on it stopped
// builders with no pass to give it (empire-cleaning #565's F11, F12,
// 2026-11-26). `answered:` closed one until 2026-11-23, when builders
// answered real findings away (empire-cleaning #527, #536, #538)
const unclosed = (cwd, section, id, review, transcript) => {
  const named = section.filter((line) => new RegExp(`\\b${id}\\b`).test(line));
  if (!named.length) return "no line names it";
  const words = findingLines(review.text, id)
    .filter((line) => arrowAt(line) >= 0)
    .map(wordOf);
  const whys = named.map((named) => {
    const line = closingOf(named);
    if (STANDS.test(line)) return `its closing still holds it (\`${line.match(STANDS)[0]}\`): fix it, its commit's subject naming ${id}, or put your case to its reviewer's next pass`;
    if (POLISH.test(line)) {
      if (!tagged(review, id, "polish"))
        return "`listed` and `filed in #<n>` close only a finding the review marks `[polish]`: fix this one";
      return laterPass(review.path) ? null : "`listed` and `filed in #<n>` close only a later pass's `[polish]` (its header's `recheck <n>` or `pass <n>`), and the first look's are fixed: fix this one";
    }
    const word = wordOf(line);
    if (word === RULED && userRuled(rulingOn(named, id) ?? "", transcript)) return null;
    if (word === RULED && userRuled(line, transcript))
      return "its ruling follows another finding's id on its line, so it closes that one: give each finding its own line, its ruling after its id";
    if (word === RULED && !words.includes(word))
      return "`ruled by the user:` closes it with the user's own words in quotes (`ruled by the user: \"<their words>\"`, 8 characters or more), as they typed them in this session, and the review's own word on it doesn't say it either";
    if (word && words.includes(word)) return null;
    if (word === "fixed elsewhere" && !/^fixed elsewhere:\s*\S/.test(line)) return "`fixed elsewhere` says where, after its colon (`fixed elsewhere: <where>`)";
    if (FIXED_WORDS.includes(word) && !owesRecheck(review, id)) return null;
    if (FIXED_WORDS.includes(word))
      return `it says \`${word}\`, but it owes a recheck (\`[recheck]\`, or any critical finding but \`[polish]\`), so only the review's own word on it closes it. A fix outside a commit gets no pass of its own (agent-gate runs one only on commits since its last read): a pass a later commit brings can give that word, or else the user rules on it (\`ruled by the user:\`)`;
    if (word) return `it says \`${word}\`, but the review's own word on it doesn't: the reviewer has the last word, so put your case in its next pass`;
    const sha = line.match(/fixed in ([0-9a-f]{7,40})\b/)?.[1];
    if (sha) return onBranch(cwd, sha) ? null : `\`fixed in ${sha}\` is no commit on this branch: after a rebase or an amend, give the new sha; a fix that landed elsewhere (main, another PR) is \`fixed elsewhere: <where>\`, as the review says`;
    if (/\bfixed\b/.test(line))
      return "it says fixed, but in no commit on this branch: a fix to the survey's text is `fixed in the survey`, one anywhere else (an issue, a comment) is `fixed elsewhere: <where>`, as the review says";
    if (/\banswered\b/.test(line)) return `\`answered\` closes nothing: a closing opens with one of ${CLOSINGS}`;
    return `its closing opens with none of ${CLOSINGS}`;
  });
  return whys.includes(null) ? null : whys[0];
};

// the review's own last word on finding `id` of `review`, after its
// line's last →, if any
const saidOf = (review, id) => findingLines(review.text, id).filter((line) => arrowAt(line) >= 0).map(closingOf).at(-1);
// the `fixed in <sha>` a review's word `said` opens with (recheck 2 F19:
// one quoted further on, `reopened: g undoes what was fixed in X`, isn't
// its word)
const fixedSha = (said) => (said ?? "").match(/^fixed in ([0-9a-f]{7,40})\b/)?.[1];
// whether the review's word `said` on a finding is that it's fixed: it
// opens with `fixed` (`fixed in <sha>` of the branch, `fixed (<shot>)`),
// which covers the whole finding, as a part that still holds it would
// open with its own word (lib's CLOSINGS)
const fixedWord = (cwd, said) => {
  if (!/^fixed\b/.test(said ?? "")) return false;
  const sha = fixedSha(said);
  return !sha || onBranch(cwd, sha);
};
// why finding `id` of `review` is open whatever the branch's commits say,
// or null: it owes a recheck (`[recheck]`) the review hasn't given its
// word on, the gate's own hold (round 1 F11: a commit naming it read as
// its closing, so --closings passed what the PR gate holds). A finding
// owing none closes on a fix commit after the review, its `open`
// notwithstanding, as agent-gate runs no pass for it (round 1 recheck 1
// F18)
const stillOpen = (cwd, review, id) => {
  const said = saidOf(review, id);
  const worded = REVIEWERS_WORDS.some((word) => said?.startsWith(word)) || fixedWord(cwd, said);
  if (!worded && owesRecheck(review, id)) return `it owes a recheck (\`[recheck]\`, or a critical finding but \`[polish]\`): fix it, its commit's subject naming ${id}, and its reviewer's next pass gives its word`;
  return null;
};
// the closing finding `id` of `review` takes, or null while it's open
// (L231: builders looked each one up by hand, and copied the template's
// words for one, .dotfiles#80's 3722ae54): none while stillOpen; else the
// review's own word after its last → when it's one a line closes with
// (REVIEWERS_WORDS, or a `fixed in <sha>` on the branch), else `fixed in
// <sha>` from the newest commit that names it in its subject: after the
// review's own, unless the review says it's fixed (a commit it read and
// still holds open can't close it; one it read and called fixed does,
// as the UX review's `→ fixed` names no sha), else `listed` for a later
// pass's `[polish]`
const closingFor = (cwd, review, id) => {
  if (stillOpen(cwd, review, id)) return null;
  const said = saidOf(review, id);
  if (REVIEWERS_WORDS.some((word) => said?.startsWith(word)) || (fixedWord(cwd, said) && fixedSha(said))) return said;
  const subject = new RegExp(`\\b${id}\\b`);
  const read = passOf(review.path)?.sha;
  const from = !fixedWord(cwd, said) && read && onBranch(cwd, read) ? read : base(cwd);
  const named = lines(git(cwd, "log", "--format=%h %s", `${from}..HEAD`)).find((line) => subject.test(line.slice(line.indexOf(" "))));
  if (named) return `fixed in ${named.split(" ")[0]}`;
  if (laterPass(review.path) && tagged(review, id, "polish")) return "listed";
  return null;
};

// the line the PR body's Change gives finding `id` of `review`: its
// review's label, the id, the finding's first words and closingFor's
// closing, or null while it's open
const closingLine = (cwd, review, id) => {
  const closing = closingFor(cwd, review, id);
  if (!closing) return null;
  const label = review.path.includes("/ux-review-") ? "UX review" : review.path.includes("/critical-review-") ? "Critical review" : "Review";
  const finding = tagsOf(findingLine(review.text, id), id).words.split(/\s+[—→]\s+/)[0];
  // a long one is cut, before a code span rather than inside it (recheck 3
  // F21)
  let cut = finding.slice(0, 79);
  if ((cut.match(/`/g) ?? []).length % 2) cut = cut.slice(0, cut.lastIndexOf("`"));
  const words = finding.length > 80 ? `${cut.trimEnd()}…` : finding;
  return `- ${label}: ${id} ${words} → ${closing}`;
};

// the UX or critical review beside the change review: a valid header, of a
// commit on the branch, or why not; null with no file
const otherReview = (cwd, work, kind, title, letter, pass) => {
  const path = stateFile(cwd, kind, work.key);
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  const { head, sha, toRecheck } = passOf(path);
  if (!new RegExp(`^# ${title}:`).test(head) || !sha || toRecheck === null)
    return { path, reason: `its header has no commit and count: its first line reads \`# ${title}: <branch> @ <short sha>, ${pass}, <r> to recheck\`` };
  if (!onBranch(cwd, sha)) return { path, reason: `it read ${sha}, no commit on this branch` };
  return { path, ok: true, text, ids: idsOf(text, letter), toRecheck };
};
// the branch's UX review, which a PR body with Before / after needs, and
// the critical review, which a survey at stakes needs. It went unread here
// until 2026-11-25, and was needed only once its file existed until
// 2026-11-26, when a survey's Stakes, fixed from `none`, could close
// `fixed in the survey` on the body's word with no critical pass run
// (dotfiles review F9)
// A printed change's (L248) is its design file, ready once a later pass has
// read what the build prints: no commit since it names no finding
const uxReview = (cwd, work) => {
  const kind = uxReviewKind(cwd, work.key);
  const path = stateFile(cwd, kind, work.key);
  const sha = kind === "ux-review-design" && existsSync(path) && passOf(path).sha;
  const unread = sha ? unreadSince(cwd, sha) : [];
  if (unread.length)
    return { path, reason: `it last read ${sha}, and ${unread.map((one) => one.slice(0, 7)).join(", ")} came after it naming no finding: the change is printed text, so its after review is a later pass of this design file, reading the output HEAD prints` };
  return otherReview(cwd, work, kind, "UX review", "U", "<first pass | pass <n>>") ?? { path, reason: "missing" };
};
const criticalReview = (cwd, work) =>
  otherReview(cwd, work, "critical-review", "Critical review", "C", "<plan | diff | recheck <n>>") ??
  (atStakes(cwd, work) ? { path: stateFile(cwd, "critical-review", work.key), reason: "missing, and the survey's Stakes isn't `none`" } : null);

// a review not ready, in words for a turn-down
const otherNotReady = (other, branch) =>
  other.path.includes("/ux-review-")
    ? `The PR body has **Before / after:**, so ${branch} needs its UX review, and it isn't ready (${other.reason}), with output ${other.path}: run the \`ux-reviewer\` agent as ${step("Review")} says.`
    : `${branch}'s critical review (${other.path}) isn't ready (${other.reason}): finish it as ${step("Review")} says.`;

// the reviews whose findings the body closes: the change review's, the
// critical review's, and with Before / after (or once it exists) the UX
// review's; or why one isn't ready
const reviewsOf = (cwd, work, found, seen) => {
  const ux = seen || existsSync(stateFile(cwd, uxReviewKind(cwd, work.key), work.key)) ? uxReview(cwd, work) : null;
  const others = [ux, criticalReview(cwd, work)].filter(Boolean);
  const bad = others.find((other) => !other.ok);
  return bad ? { why: otherNotReady(bad, work.branch) } : { reviews: [found, ...others] };
};

// why the body's Change section doesn't close every finding, if it
// doesn't. Each review's word closes only its own findings: a reviewer
// weighs the cases against what it found (the `change` skill's Review)
const unclosedAll = (cwd, work, found, body, section, seen, transcript) => {
  const { why, reviews } = reviewsOf(cwd, work, found, seen);
  if (why) return why;
  const open = reviews.flatMap((one) =>
    one.ids.flatMap((id) => {
      const why = unclosed(cwd, section, id, one, transcript);
      if (!why) return [];
      const line = closingLine(cwd, one, id);
      return [`${id}: ${why}${line ? ` (it takes \`${line}\`)` : ""}`];
    }),
  );
  if (open.length)
    return `The PR body's Change section (${body}) doesn't close every finding of ${reviews.map((one) => one.path).join(" and ")}: ${open.join("; ")}. Each finding gets its own line, its closing after the line's last → opening with one of ${CLOSINGS}: \`fixed in <sha>\` a commit on this branch, \`fixed in the survey\` or \`fixed elsewhere:\` on the body's word for a finding owing no recheck (one owing one in the review's own word too), \`conceded:\` and \`turned down:\` in the review's own word, \`ruled by the user: "<their words>"\` as they typed them. \`node ~/.claude/hooks/review-gate.mjs --closings\` prints each line.`;
};

// the fixes a review still owes a recheck: its header's `<r> to recheck`,
// less each one the body closes by the user's ruling in their words (a
// case with no pass left to weigh it), as its fix needs no read. Open is a
// `[recheck]` finding (every critical one but a `[polish]`) with no word
// after its last →, or one that says it still stands (`open`, `held`,
// `reopened`)
const owedOf = (one, section, transcript) => {
  const ruled = one.ids.filter((id) => {
    const line = findingLine(one.text, id);
    const open = owesRecheck(one, id) && (arrowAt(line) < 0 || STANDS.test(closingOf(line)));
    return open && (section ?? []).some((named) => new RegExp(`\\b${id}\\b`).test(named) && userRuled(rulingOn(named, id) ?? "", transcript));
  });
  return Math.max(0, one.toRecheck - ruled.length);
};

// why the PR can't leave draft (`gh pr ready`, or a create without
// `--draft`), beside its body's closings (unclosedAll), if it can't: a
// review owes a fix its recheck, a commit since the change review's last
// pass names in its subject no finding it fixes (nor `(CI)`, which rests on
// trust), or a doc note is still open (notesOpen). A commit that fixes
// nothing is new work, which the
// change-reviewer reads (agent-gate lets it through)
const notReady = (cwd, work, found, section, seen, transcript) => {
  // a change a person sees shows it before and after, always (L245:
  // empire-cleaning #604 skipped its shots as "a bug fix proven by tests",
  // and its before shot showed the claim about main untrue)
  const surveyPath = stateFile(cwd, "survey", work.key);
  const reader = !seen && existsSync(surveyPath) && seenBy(readFileSync(surveyPath, "utf8"));
  if (reader)
    return `The survey for ${work.branch} says a person sees this change (Seen by: ${reader}), and the PR body has no \`**Before / after:**\`: show what it changes, each screen or output, before (on the default branch) and after, as ${step("PR body")} says, a bug fix's too.`;
  const { why, reviews } = reviewsOf(cwd, work, found, seen);
  if (why) return why;
  const owing = reviews.filter((one) => owedOf(one, section, transcript) > 0);
  if (owing.length)
    return `${owing.map((one) => `${one.path} has ${owedOf(one, section, transcript)} to recheck`).join("; ")}: a reviewer still owes those fixes a read. Commit each fix, its subject naming the finding, and run that reviewer's next pass (${step("Review")}); a case against one goes to the user, and the body closes it \`ruled by the user: "<their words>"\`, as they typed them.`;
  if (found.sha) {
    const unnamed = unreadSince(cwd, found.sha, undefined, reviews.flatMap((one) => polishIds(one.path)));
    if (unnamed.length)
      return `${unnamed.map((sha) => sha.slice(0, 7)).join(", ")} came after the change review's last pass (${found.sha}) and name${unnamed.length === 1 ? "s" : ""} no finding it fixes in its subject (\`F<n>\`, \`C<n>\`, \`U<n>\`, or \`(CI)\`; ids in the body alone are cited in passing; a later pass's \`[polish]\` needs no fix: \`listed\` closes it): name the findings a fix fixes in its subject, as \`Fix: … (F3 U2)\` (\`git commit --amend\` or a reword); a commit that fixes none is new work no review has read, so run the change-reviewer on HEAD (${step("Review")}).`;
  }
  return notesOpen(cwd, work);
};

// the text a heredoc writes into `file` (`cat > <file> <<'EOF'`) in a
// simple command before `before`, the gh command's start, or undefined:
// the gate runs before the command, so that file isn't written yet
// (.dotfiles#49's first ask, L231). Only one that truncates (`>`, `>|`):
// `>>` adds to what the file holds, which the heredoc alone isn't (F15).
// Read past its variables (readers.mjs's expansions), so `F=<file>; cat >
// $F <<'EOF'` counts (L243); `before` moves with the text before it, and
// the body is the one as written, as the same simple command of each
const heredocInto = (command, cwd, file, before) => {
  const [text] = expansions(command);
  const at = expansions(command.slice(0, before))[0].length;
  const into = pathsOf(text, cwd).findLastIndex(
    (one) => one.start < at && one.heredocs.length === 1 && one.redirects.some((redirect) => /^>\|?$/.test(redirect.op) && redirect.path === file),
  );
  return into < 0 ? undefined : pathsOf(command, cwd)[into]?.heredocs[0];
};

// gh pr create: the PR's branch (not a prototype, and the one checked
// out), the review and the body's file; then, unless it opens as a draft,
// the body's shape and its Change section, and notReady. A draft leaves
// those to gh pr ready (L215; signal 1a670584: a draft's create took tries
// over a body ready would check again). The branch is settled before a
// checkout with no work to gate (a detached HEAD, a prototype) stands
// aside, so neither opens another branch's PR unchecked
const createGate = (command, hidden, match, input) => {
  const cwd = dirOf(command, hidden, match.index, input.cwd);
  const branch = branchOf(cwd);
  const end = match.index + match[0].length;
  const turnDownCreate = (reason) => turnDown(reason, "create");

  const head = headOf(command, hidden, end);
  if (prototypeBranch(head ?? branch)) return prototypeTurnDown(head ?? branch, "create");
  // a branch's review lives with its own checkout
  if (head && head !== branch)
    return turnDownCreate(
      `gh pr create --head ${head} runs from ${branch}'s checkout (${cwd}), but a branch's change review lives with its own checkout. Run it from ${head}'s checkout: git switch ${head} first, as its own command, or \`cd <its worktree> && gh pr create …\`.`,
    );
  const work = workOf(cwd, input);
  if (!work) return;
  const stacked = offStack(cwd, flagOf(command, hidden, end, "--base", "-B"), (below) => `open it into ${below}, with \`--base ${below}\`.`);
  if (stacked) return turnDownCreate(stacked);

  const draft = /(?:^|\s)(?:--draft|-d)(?=\s|=|$)/.test(argsOf(hidden, end));
  const found = review(cwd, work, input);
  if (!found.ok)
    return turnDownCreate(
      `The change review for ${work.branch} isn't ready (${found.reason}). Run the change-reviewer agent as ${step("Review")} says, with output ${found.path}. Answer each finding in the PR's Change section, then open the PR. (This checked ${work.branch}, checked out in ${cwd} when the command started.)`,
    );

  // the body comes from its file beside the review, is in the skill's
  // shape, and its Change section answers every finding
  const body = stateFile(cwd, "pr-body", work.key);
  const heredoc = heredocInto(command, input.cwd, body, match.index);
  if (!command.includes(body) || (heredoc === undefined && !existsSync(body)))
    return turnDownCreate(
      `Write the PR body for ${work.branch} to ${body} and open the PR with \`--body-file ${body}\`, as ${step("PR body")} says.`,
    );
  if (draft) return;
  const { problems, section, seen } = shapeOf(heredoc ?? readFileSync(body, "utf8"), cwd);
  if (problems.length)
    return turnDownCreate(
      `The PR body (${body}) isn't in the shape ${step("PR body")} gives: ${problems.join("; ")}.`,
    );
  const why = unclosedAll(cwd, work, found, body, section, seen, input.transcript_path);
  if (why) return turnDownCreate(why);

  const unready = notReady(cwd, work, found, section, seen, input.transcript_path);
  if (unready) return turnDownCreate(`${unready} Or open it as a draft (\`--draft\`) and mark it ready once that's done.`);
};

// a `gh pr <step>` and where it runs: its own arguments, whether it names
// the repo elsewhere, its checkout, and whether it's bare. A bare one acts
// on the PR of the branch checked out where it runs, so a gate can read
// that branch's files; a PR named any other way (a number, URL or branch;
// -R or --repo, before `pr` or after the step; GH_REPO or GH_HOST anywhere
// in the command: lib's prArgs) could be another branch's. Redirects are
// no argument
const stepOf = (command, hidden, match, input) => {
  const { args, elsewhere } = prArgs(command, hidden, match);
  const cwd = dirOf(command, hidden, match.index, input.cwd);
  return { args, elsewhere, cwd, bare: !args.trim() && !elsewhere };
};

// the checkout of PR `number` of the repo checked out in `cwd`, where gh
// looks it up too: gh names its branch, and git's worktree list the folder
// that branch is checked out in (L214; signal 04f44cc7, a ready that took
// three tries). A fork's PR, a branch checked out in no worktree, or gh
// with no answer leaves it unfound, saying why
const prCheckout = (cwd, number) => {
  if (!githubOrigin(cwd)) return { why: `${cwd} has no GitHub origin to look PR ${number} up in` };
  let pr;
  try {
    pr = JSON.parse(
      execFileSync("gh", ["pr", "view", number, "--json", "headRefName,isCrossRepository,baseRefName"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }),
    );
  } catch {
    return { why: `\`gh pr view ${number}\` gave no answer` };
  }
  if (pr.isCrossRepository) return { why: `PR ${number} is from a fork, checked out in no worktree here` };
  const tree = worktrees(cwd).find((one) => one.branch === pr.headRefName)?.path;
  if (!tree) return { why: `PR ${number}'s branch, ${pr.headRefName}, is checked out in no worktree of this repo` };
  return { cwd: tree, base: pr.baseRefName };
};

// a field of the branch's PR (or PR `number`) on GitHub, as its body or
// baseRefName: null in a checkout with no GitHub origin, where gh finds no
// PR either; undefined when gh gives no answer
const prField = (cwd, number, field) => {
  if (!githubOrigin(cwd)) return null;
  try {
    const args = ["pr", "view", ...(number ? [number] : []), "--json", field];
    return JSON.parse(execFileSync("gh", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }))[field] ?? undefined;
  } catch {
    return undefined;
  }
};
// a body's text as GitHub keeps it: its line ends and the space at its ends aside
const flat = (text) => text.replace(/\r\n/g, "\n").trim();

// gh pr ready, from the PR's own checkout, bare or by its number (found in
// the repo's worktrees: prCheckout): the review, the body's closings as
// edited onto the PR, and notReady. --undo puts a PR back in draft, which
// waits for nothing
const readyGate = (command, hidden, match, input) => {
  const call = stepOf(command, hidden, match, input);
  const { args, bare } = call;
  if (/(?:^|\s)--undo(?=\s|$)/.test(args)) return;

  // The gate reads the reviews and notes of the PR's branch where it's
  // checked out: where gh pr ready runs, when bare, or the worktree its
  // number's branch is in. A PR named another way (a URL, -R, GH_REPO)
  // could be another repo's, so it's turned down. Its words give the forms
  // that work from any folder, as an agent's shell starts in its session's
  // on every call: agents read "bare, as its own command" as no `cd`, and
  // stopped (2026-11-26, doc-lookups)
  const number = !call.elsewhere && args.trim().match(/^#?(\d+)$/)?.[1];
  const where = bare ? { cwd: call.cwd } : number ? prCheckout(call.cwd, number) : {};
  if (!where.cwd)
    return turnDown(
      `Run \`gh pr ready <number>\` from a checkout of the PR's repo, or \`cd <the PR's own checkout> && gh pr ready\`, as one command: the gate checks the reviews and doc notes of the PR's branch where it's checked out (\`git worktree list\` names each), so it takes no PR named another way (a URL, -R, --repo, GH_REPO)${where.why ? `; here ${where.why}` : ""}.`,
      "ready",
    );
  const cwd = where.cwd;
  const branch = branchOf(cwd);
  if (prototypeBranch(branch)) return prototypeTurnDown(branch, "ready");
  const work = workOf(cwd, input);
  if (!work) return;

  const found = review(cwd, work, input);
  if (!found.ok)
    return turnDown(
      `The change review for ${work.branch} isn't ready (${found.reason}), with output ${found.path}: finish it as ${step("Review")} says, then mark the PR ready.`,
      "ready",
    );

  // the body's file, in the skill's shape and closing every finding (a
  // later pass may have found more since the PR opened), and the PR's body
  // on GitHub the same text, as a draft opened on round 1 alone (L215)
  const body = stateFile(cwd, "pr-body", work.key);
  const edit = `Then \`gh pr edit${number ? ` ${number}` : ""} --body-file ${body}\`, as its own command.`;
  if (!existsSync(body))
    return turnDown(`Write the PR body for ${work.branch} to ${body}, as ${step("PR body")} says. ${edit}`, "ready");
  const text = readFileSync(body, "utf8");
  const { problems, section, seen } = shapeOf(text, cwd);
  if (problems.length)
    return turnDown(`The PR body (${body}) isn't in the shape ${step("PR body")} gives: ${problems.join("; ")}. ${edit}`, "ready");
  const why = unclosedAll(cwd, work, found, body, section, seen, input.transcript_path);
  if (why) return turnDown(`${why} ${edit}`, "ready");
  const posted = prField(cwd, number, "body");
  if (posted === undefined) return turnDown(`\`gh pr view${number ? ` ${number}` : ""} --json body\` gave no answer, so the PR's body on GitHub is unread: run gh pr ready again once gh answers.`, "ready");
  if (posted !== null && flat(posted) !== flat(text)) return turnDown(`The PR's body on GitHub isn't ${body}, the one checked here. ${edit}`, "ready");

  const unready = notReady(cwd, work, found, section, seen, input.transcript_path);
  if (unready) return turnDown(unready, "ready");
};

// gh pr merge's flags that take a value, so the value is no PR
const MERGE_VALUES = new Set(["-b", "--body", "-F", "--body-file", "-t", "--subject", "--match-head-commit", "-A", "--author-email"]);

// gh pr merge on a dotfiles PR: one it can tell may be the dotfiles' (run
// in a checkout of them, or a command naming them anywhere) is named one
// way, by its number from a checkout of them, and merges only when the
// user asked for that number in a message of their own
const mergeGate = (command, hidden, match, input) => {
  const { args, elsewhere, cwd } = stepOf(command, hidden, match, input);
  const origin = githubOrigin(cwd);
  const here = origin && `${origin.owner}/${origin.name}`.toLowerCase() === DOTFILES.toLowerCase();
  if (!here && !command.toLowerCase().includes(DOTFILES.toLowerCase())) return;
  // GH_REPO, GH_HOST or gh flags before `pr`: lib's prArgs; -R or --repo
  // after `merge`, which prArgs leaves to the hook (pr-conflict hands them
  // on to its own gh), are turned down here. A value-taking flag's value
  // (MERGE_VALUES) is no PR, which lib's positional can't tell
  const words = args.match(WORD) ?? [];
  const named = positional(words.filter((_, at) => !MERGE_VALUES.has(words[at - 1])));
  // a process batch, run bare from its own checkout: its log is the
  // approval (batchUnapproved)
  if (here && !elsewhere && !has(words, "-R", "--repo=") && named.length === 0 && processBatch(branchOf(cwd))) {
    const why = (stackedOn(cwd) && offStack(cwd, prField(cwd, null, "baseRefName"), (below) => `retarget it first, \`gh pr edit --base ${below}\``)) || batchUnapproved(cwd, input);
    if (!why) return;
    return turnDown(
      `A process batch merges by the agent only when the user's verdicts in its log approve every change (the dotfiles' docs/process.md, Landing), and ${branchOf(cwd)}'s can't: ${why}. Fix that, or leave the PR for the user to merge.`,
      "merge",
    );
  }
  if (!here || elsewhere || has(words, "-R", "--repo=") || named.length !== 1 || !/^\d+$/.test(named[0]))
    return turnDown(
      `Run \`gh pr merge <number>\` from a checkout of ${DOTFILES}, the PR named by its number alone (no branch, URL, -R, --repo or GH_REPO): only the user merges its PRs, and the gate checks that they asked to merge that number.`,
      "merge",
    );
  const number = named[0];
  const asked = new RegExp(String.raw`(?<![\w/.-])#?${number}(?!\.?\w)`);
  let messages = [];
  try {
    messages = userMessages(input.transcript_path);
  } catch {}
  if (!messages.some((text) => /\bmerge\b/i.test(text) && asked.test(text)))
    return turnDown(
      `Only the user merges a ${DOTFILES} PR: no message the user typed in this session asks to merge #${number} (a relay or your own words don't count). Leave it for them to merge on GitHub, or merge it once they ask for #${number} by its number.`,
      "merge",
    );
  // a stacked PR merges into the branch below it, where it's checked out here
  const where = prCheckout(cwd, number);
  const stacked = where.cwd && offStack(where.cwd, where.base, (below) => `retarget it first, \`gh pr edit ${number} --base ${below}\`, and tell the user why.`);
  if (stacked) return turnDown(stacked, "merge");
};

// the log a process batch adds its verdicts to
const PROCESS_LOG = "docs/process-log.md";

// why a process batch's PR can't merge without the user, if it can't: its
// review doesn't read HEAD (or only comment lines since) or owes a fix its
// recheck, so no reviewer has read what would merge, or its commits aren't
// the verdicts its log adds (the
// first commit adds them and nothing else; every later one names one, and
// only ones the user said yes to or edited). The log commit alone merges:
// a repo's batch has its entries here and its changes there, and a branch
// reads approvals only from its own first commit, so it approves nothing
// later
const batchUnapproved = (cwd, input) => {
  const work = workOf(cwd, input);
  const found = review(cwd, work, input);
  if (!found.ok) return `its review isn't ready (${found.reason})`;
  // a dictated change passes review() with no review file
  if (!existsSync(found.path)) return "it has no review of its own";
  if (!stillHead(cwd, found.sha)) return `its review is of ${found.sha}, and commits since change more than comment lines: run the change-reviewer's recheck on HEAD`;
  if (found.toRecheck) return `its review has ${found.toRecheck} to recheck: fix them, and run the change-reviewer's recheck`;
  const commits = lines(git(cwd, "rev-list", "--reverse", "--no-merges", `${base(cwd)}..HEAD`));
  if (!commits.length) return "it has no commits";
  const [first, ...changes] = commits;
  // numstat: added, deleted, path. Only adds: an edited or removed line
  // would rewrite a verdict the user gave
  const logged = lines(git(cwd, "diff-tree", "--no-commit-id", "--numstat", "-r", first)).map((line) => line.split("\t"));
  if (logged.length !== 1 || logged[0][2] !== PROCESS_LOG || logged[0][1] !== "0") return `its first commit (${first.slice(0, 7)}) must add the run's entries to ${PROCESS_LOG} and nothing else`;
  const added = git(cwd, "show", "--format=", first, "--", PROCESS_LOG);
  const approved = new Set([...added.matchAll(/^\+- (L\d+) (?:yes|edit)\b/gm)].map((entry) => entry[1]));
  for (const sha of changes) {
    const named = [...git(cwd, "log", "-1", "--format=%B", sha).matchAll(/\bL\d+\b/g)].map((id) => id[0]);
    const wrong = named.filter((id) => !approved.has(id));
    if (!named.length || wrong.length)
      return `commit ${sha.slice(0, 7)} names ${named.length ? `${wrong.join(", ")}, which the log doesn't add with a yes or edit` : "no log entry (L<n>)"}`;
  }
};

const GATES = { create: createGate, ready: readyGate, merge: mergeGate };

// `--closings [<branch>]`: the PR body's Change line for every finding of
// the branch's reviews (the current checkout's branch, or the worktree
// `branch` is checked out in), each closing as closingFor finds it, for
// the body as the gate reads it; an open finding says so, and exits 1
// (L231)
const closings = (branch) => {
  const here = process.cwd();
  const cwd = branch && branch !== branchOf(here) ? worktrees(here).find((one) => one.branch === branch)?.path : here;
  if (!cwd) return [`review-gate: ${branch} is checked out in no worktree of this repo`];
  const work = workOf(cwd, {});
  const found = work && review(cwd, work);
  if (!found?.ok) return [`review-gate: ${work ? `the change review for ${work.branch} isn't ready (${found.reason}, ${found.path})` : `${cwd} has no branch to read`}`];
  const { why, reviews } = reviewsOf(cwd, work, found, false);
  if (why) return [`review-gate: ${why}`];
  const out = reviews.flatMap((one) => one.ids.map((id) => closingLine(cwd, one, id) ?? `${id}: open in ${one.path}: ${stillOpen(cwd, one, id) ?? `no closing yet: fix it, its commit's subject naming ${id}, or put your case to its reviewer's next pass`}`));
  return { out, open: out.some((line) => !line.startsWith("- ")) };
};

if (process.argv.length > 2) {
  const { values, positionals } = flagsOf("review-gate", "--closings [<branch>]", { options: { closings: { type: "boolean" } }, allowPositionals: true });
  if (!values.closings || positionals.length > 1) {
    console.error("Usage: node ~/.claude/hooks/review-gate.mjs --closings [<branch>]");
    process.exit(1);
  }
  const result = closings(positionals[0]);
  if (Array.isArray(result)) {
    console.error(result.join("\n"));
    process.exit(1);
  }
  console.log(result.out.join("\n"));
  process.exit(result.open ? 1 : 0);
} else
  hook((input) => {
    const command = input.tool_input?.command ?? "";
    const hidden = masked(command);
    for (const step of hidden.matchAll(PR_STEP)) {
      const gate = GATES[step[1]];
      const turned = gate(command, hidden, step, input);
      if (turned) return turned;
    }
  });
