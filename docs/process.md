# Process

How the guidance agents follow learns from the user. Nothing the user corrects, or agrees is important, gets lost: each **signal** is captured raw, a **curator** decides what it teaches with every rules file in view, the user gives a **verdict**, and the change lands in the right form and place. The user designed it in a grilling session, 2026-11-19; each decision (`D<n>`) is in [process-decisions.md](process-decisions.md), and the verdicts in [process-log.md](process-log.md).

This file is the curator's brief, and the change reviewer's when a diff touches guidance (D30). Changes to it, its principles included, always go to the user (D5).

## Policy

### Guidance

**Guidance** is everything an agent reads or obeys that we own (D1): the global CLAUDE.md (`home/.claude/CLAUDE.md`), this repo's CLAUDE.md, each repo's CLAUDE.md and, in a repo with no docs map, the docs it says to read first, memory (`~/.claude/projects/*/memory`), our skills, agent types and hooks (`home/.claude/`), `settings.json`, and the session-start messages (`home/.claude/hooks/main-session.md`). A third-party plugin's skill counts only as on or off (`enabledPlugins`).

A repo with a docs map (`docs/map.md`) keeps its docs with the `doc-curator` (D32): its `docs/`, READMEs, `GLOSSARY.md` and ADRs are no guidance here, and a lesson that teaches one of its rules is forwarded (The curator). The dotfiles' own docs stay here.

One policy and one log, here, for every repo (D4). A repo keeps only what is about it.

### Every line

Each line of guidance holds four things, and a line missing one is a finding (D29):

- **A reason:** what it prevents, with the event that showed it (a PR, an issue, a date). A line with no reason found gets "keep, cite a reason" or "remove".
- **One copy:** one meaning in one place. A copy elsewhere is cut to a pointer or removed.
- **An end condition:** when it goes, said when it isn't "never" ("until .dotfiles#5", "while Stripe is in test mode"). A line whose end has come is removed.
- **The right place:** where its scope puts it (Place, below; principle 1).

### Place

| A line about | Goes in |
|---|---|
| how the user works, or any project | the global CLAUDE.md |
| main sessions only (updates, turns, notes) | the main-session message; agents never get it |
| Claude Code's config, the dotfiles, this layer | the dotfiles' CLAUDE.md, or a doc it points at |
| one repo's code, product or workflow | that repo's CLAUDE.md, or a doc it says to read first; with a docs map, its doc inbox (D32) |
| temporary project state, or a fact about the user | memory (D12): every lasting rule lives in a versioned file |
| one kind of task, every repo | a skill, or the agent type that runs it |

### Form

The environment first (principle 4, D41):

1. **The environment**, by default: what makes the right thing automatic. In the repo, a lint rule, a type that makes the wrong state unwritable, a test that fails on the wrong thing; around the agents, a gate that works the answer out, a script at the step where the job happens, a default, a hook. Each says what it builds, where, and what it costs (the dotfiles' CLAUDE.md, on a new hook). The log's kind of call `environment` names it.
2. **A line**, only for the judgement nothing can automate: a principle with its reason (principle 3). The log's kind of call `rule line` names it. A line broken again is a sign its rule wants the environment.
3. **A skill**, when 3 or more related rules or steps cluster on one kind of task.
4. **An agent type**, only for a fresh view, limited tools, its own model or effort, or a role's stance that every brief would otherwise restate: the `builder`, after builders briefed with a change list answered real findings away (empire-cleaning #527, #536, #538, 2026-11-23).
5. **Removal**, when a line or any machinery is stale, was never needed, or costs more than it catches.

A **snag** (a refused command, a gate that misreads, a missing tool) is no rule at all: it's fixed at its source (the config, the hook, the package), never written down as a workaround. A workaround line that must stay meanwhile names the issue that holds the fix ("until <issue>") and goes when it lands; one whose source isn't ours says so. Before calling a snag in how Claude Code behaves not ours, check what hooks can see and do (code.claude.com/docs/en/hooks.md: `agent_id`, `agent_type`, `updatedInput`, SubagentStart's context): a gate on them fixes it at the source. A miss the review should have caught goes first to what would catch it without a reviewer remembering (a gate, a test, a check the reviewer runs), then to a line for the change reviewer (`home/.claude/agents/change-reviewer.md`).

The user's verdicts tune these thresholds; a new threshold is a policy change.

### Budgets

| File | Budget |
|---|---|
| each memory index (`MEMORY.md`) | 400 tokens |
| the main-session message | 1,000 tokens |

A CLAUDE.md has no size budget: each line earns its place by Every line's four things (the user, 2026-12-04; D46). Over budget is an item on the weekly list: trim, move, or raise. Raising a budget is a policy change (D22). Until step 2's size measure, a file's tokens are estimated as its characters over 4, and the list says so.

### Reach

What may ever change without asking (D19b): only a repo's files, one skill, or memory. The global CLAUDE.md, this policy and its principles, and a hook that gates every session always wait for the user's verdict. This policy never graduates (D5).

## Curation principles

Each is a reason the user gave when they overrode a call, written here once they approved it (D19a). Read them before every call; a call that breaks one is wrong whatever its count.

1. **Scope comes from what a rule is about, not from where it has come up so far.** A rule first met in one repo is global when it is about something every repo meets. On 2026-11-19 the context audit moved the vendor-guide check (a third-party setup plan is checked against the vendor's own guide) and the mergeable check into empire-cleaning's CLAUDE.md (f4e8764b), because they had come up there; the user moved them back the same day (2f6d152a): the vendor-guide check is about any third-party service, so global, and the mergeable check is about a dotfiles hook (`pr-conflict.mjs`).
2. **Background upkeep scales with activity, not with how many things exist.** A recurring sweep (of tests, or of guidance lines) picks its work by what changed since it last looked, under one budget that doesn't grow with the count, so a repo nobody touches costs nothing. On 2026-11-20 a weekly test sweep was proposed that rotated through a repo's whole suite; the user asked how it would hold a year on, ten projects later, and chose about 2 slices a week in all, picked by recent change across repos (the `test-sweep` skill).
3. **A line is a guiding principle with its reason, written so the reader thinks it through, not a rule to obey.** A rule stifles the judgement this layer exists to grow, and a case can come up where it bends or breaks: its reason is what lets an agent tell that case apart, while an absolute with no reason breaks silently, or is obeyed where it shouldn't be. A hard rule is the last resort, kept for what has no grey area (the inbox is never committed, browsers run headless), with its harm beside it. The user's caution on the 2026-11-21 UX batch, when the screen audit the same day bent three of the ui skill's firm lines, and their words on 2026-11-23: "I honestly hate rules. They stifle critical thinking. I want to encourage guiding principles" (L165). Older lines get the same treatment when each is next touched, with no sweep through them all (principle 2).
4. **A fix is environment engineering** (the global CLAUDE.md, Change): it makes the right thing automatic rather than one more thing for an agent to remember, and it's the spirit of every fix this layer or any agent proposes; Form gives the order. The user on 2026-12-02, naming what process honing is for: "were designing an environment for our agents where its completely effortless to do the right thing … a true fix is not something additional our agents need to remember", "so, things like: lint rules, type guards, etc" (signals 22e00e45, 50120445, d90f5603, ad47e539).

## Design

```
capture ──> inbox ──> curator ──> the user's verdicts ──> log ──> applied by PR
(pass, command,       (batch, every                (yes / no / edit;   (one commit
 review)               rules file in view)          fast path or        per change)
                                                    weekly list)
```

### Signals

A signal is a moment that may teach something (D3, D15): the user disagrees or redirects, says "yes exactly" or "that's important", a decision is made, a claim is retracted, the user explains something twice, frustration; and from work, what it cost (corrections, redone work, review findings, red runs), and the weekly numbers.

### Capture

Capture writes raw signals and decides nothing (D8). Four routes:

- **The background pass** (step 2, not built yet): when a main session ends or compacts, a cheap fast model reads what's new and pulls out every candidate signal, wide net (D14, D15); at each session start, a catch-up for conversations that never ended cleanly. Main sessions only. It is its own script: `hooks/catch-up.mjs` is the dotfiles' fast-forward to `origin/main`, a different job.
- **In the moment** (D16): `node ~/.claude/hooks/capture.mjs`, run by the main session when the user corrects it or either side flags something as important, as the main-session message says. `--help` gives its flags and its text's labelled lines.
- **The process review** (D33 to D42, D47): once a workstream's PR merges, a fresh `process-reviewer` agent reads what happened in it (`usage.mjs --record`, the work's files, the PR, the inbox's signals about it, transcripts only at its churn points) and finds why it churned, down to a cause in the process a change could remove: a skill's line, a gate, a brief, an agent's setup, missing information or a tool, a rule that costs more than it catches included. Its report, under `~/.claude/process/reviews/`, ranks the causes by cost, each with its evidence and a fix (a drop included), and says whether an earlier report found it. A PR is due one when an agent opened it, it merged in the last 7 days (and since `process.json`'s `reviews.since`), it had a late catch or a gate turn-down, and it has no report yet: a clean PR has nothing to explain. All due PRs are listed, with no weekly budget (D47), ranked by the tokens spent after their first review ended (D42) for the order they start in. The reviewer has no token cap either: it follows leads largest first, by the record's costs, stops when those left are small by those numbers, and lists each it left under its report's `## Not followed`, with its size and why, which the main session brings to the user. `usage.mjs`'s prompt hook names each listed PR once, at the user's next message after it joins the list, then stays quiet, with the top agent of each phase that made its commits (the `change` skill, Phases; `--record` takes them together), and the main session starts a reviewer for each, two at a time; prune-merged keeps a merged worktree's `claude/` files in `~/.claude/process/work/<owner>-<name>/` for it. `capture.mjs --report <path>` then makes one signal per cause (`source: review`). It replaced the builders' own lessons (D20), which no gate waits for now: the `lessons` skill stays for a retro the user asks for.
- **Repeated work** (D43 to D45): each week the counter's broken scripts and the finder's proposed jobs, through the same `capture.mjs --report` (`source: jobs`; Repeated work, below).

### The inbox

`~/.claude/process/inbox.jsonl`, local, never committed: its quotes can name clients (D13). It and memory (`~/.claude/projects`) have no backup: a sudden disk loss can cost up to a week of undecided signals, accepted for simplicity (D24, 2026-11-20); moving machines, the README says what to copy. One JSON object per line:

```
{"id":"<8 hex>","at":"2026-11-19T21:30:00.000Z","session":"<session id>","project":"<repo or folder>","source":"capture|pass|lessons|review|jobs","kind":"correction|important|decision|retraction|repeat|frustration|cost","said":"<the user's words, quoted>","proposed":"<what Claude proposed or did>","note":"<one line of context>"}
```

The session is `CLAUDE_CODE_SESSION_ID`, which Claude Code sets in every Bash command. The curator marks nothing in it; the log says which signals each entry decided, by their `id`. Beside the curator, the `ux-reviewer` reads the user's own words from it, those of the last 14 days for its repo, which `hooks/user-words.mjs` gives it at its start, locally, citing each by `id` and quoting none (L159).

### The curator

The `curator` agent type (D9): a fresh view, never the session that made the mistake; it reads the guidance (below) and runs at high effort. It writes only its output, under `~/.claude/process/curator/`: the proposals, and once the verdicts are in, the log's entries. `hooks/reviewer-gate.mjs` holds it there, and to commands that read, as it holds the change reviewer. It never edits guidance or the log: an approved change is applied by an ordinary agent through the `change` skill, which commits the run's log entries as the batch's first commit. For each signal it decides, with the inbox, this policy and every guidance file in view (D8): the global files and the guidance of the repos its signals come from read whole, every other repo's searched for each lesson's words (principle 2):

- whether it teaches anything, and which signals are the same lesson (a **repeat**);
- the rule that should have caught it, or "no rule" (D23);
- the form and place (Form, Place, the principles), and the exact words, or for an environment fix what it builds, where, and what it costs; a lesson whose place is a doc of a repo with a docs map is a forward: a note, in the `change` skill's note shape (its Build, `home/.claude/skills/change/build.md`), that the change applying the yes adds to that repo's doc inbox (`~/.claude/process/doc-inbox/<project>.md`), for the doc curator's weekly sweep to place;
- what the change replaces or prunes.

A signal teaches a **lesson** only when all four hold:

- **It recurs:** it would happen again in other work. A fact about one ticket, or a taste call about one screen already built, is noise.
- **It's unrecorded,** or recorded and broken: search the code, its comments, the docs (a repo's ADRs, `docs/ux.md`), git history and the guidance first. Recorded and held is noise; recorded and broken is a **repeat**, which names the line that didn't hold.
- **It changes behaviour:** it reads as "when X, do Y", with why.
- **It's foundational:** it changes how work is approached, across many changes. A slip that cost one quick fix, a fact about one helper, or a snag (Form) is no lesson, even if it recurs. Few lessons, each heavy.

**Prune** in the same change: a line the lesson replaces, contradicts or makes stale goes, as does a memory whose fact is now fixed or recorded elsewhere. Done when no two places hold one lesson.

**A process review's causes** (D37) are decided right after the review, on the fast path below: the curator reads the report and its signals, and each fix it proposes reaches the user in the main session's next update as one yes/no; a minor one joins the weekly list.

### Verdicts

- **The fast path** (D10, D17): a lesson the user explicitly agrees to make a rule is applied then. Whoever put it to the user, the curator or the main session, shows its place in one line ("→ global CLAUDE.md, Evidence") for their OK, and the change lands as a batch of one; the batch's agent writes its log entries, and the batch's change reviewer is its fresh view (One gate for every route).
- **The weekly list** (D18): everything else waits for the weekly review, one review with cost and PR quality (D6; [token-review.md](token-review.md) folds in at step 3). The list is short and numbered; each item says what was seen (a short quote), the proposal, a recommendation, and the rule that should have caught it or "no rule". The user answers in one line ("1 yes, 2 no: …, 3 edit: …"). A section "done without asking" lists the automatic changes (D19c).

### Landing

One PR per repo per batch, on a branch `process-batch-<date>-<slug>` (a fast-path change is a batch of one), through the `change` skill, and each change is one commit naming the log entry it applies (`L<n>`) (D27). The entries live only here, in the dotfiles: the dotfiles' batch PR's first commit adds the run's entries to [process-log.md](process-log.md), even when the batch changes nothing else here (that PR is then the log commit alone), and a repo's batch PR names those same `L<n>`s. The dotfiles' PR merges first. The user's verdict is the approval: the agent merges once the change review reads HEAD and owes no recheck, and CI is green (`gh pr checks`; the dotfiles' CI runs the hook tests, `.github/workflows/hooks.yml`). In the dotfiles, review-gate lets that merge through as a bare `gh pr merge` from the batch's own checkout, when that holds and every commit after the first names an entry the branch's log adds with a `yes` or `edit` verdict (a PR of the log commit alone approves nothing later: each branch's approvals are read from its own first commit). Every other dotfiles PR, this layer's own included, the user merges.

### One gate for every route

The change reviewer checks every diff that touches guidance against this file and its principles, whoever wrote it: a batch, the user's own ask, any agent's PR (D30). A dictated settings change stays exempt (the `change` skill). Its hunt reads this file at `~/.dotfiles/docs/process.md`.

### The log

[process-log.md](process-log.md), committed: each decision, its verdict, its kind of call, and the counts that graduate a kind. The format is there.

### Earning autonomy

The user's judgement becomes the curator's, without one wrong call cascading (D19):

- **Reasons, not a score** (D19a): each override's reason becomes a principle, above, once the user approves its words.
- **Reach** limits it (Reach, above).
- **The bar** (D19d): a kind of call (per form and per reach) goes automatic after 8 verdicts in a row that matched the curator's recommendation, over at least 4 weeks. One override sends it back to asking and restarts its count. Rare kinds stay "ask".
- **Safety** (D19c): an automatic change gets the change reviewer's check against the principles first (a disagreement goes to the user), lands as one revertible commit with its reason, and shows under "done without asking". A veto reverts it and counts as an override.

### Repeated work

Agents should spend judgement, not rebuild the same deterministic work by hand each time (D43 to D45; the spec: `~/.claude/process/specs/repeated-work-2026-12-02.md`). The unit is a **job**: one goal pursued across steps ("take a branch to a ready PR"), not one command, as almost every command shape appears once.

- **The counter**, `hooks/repeats.mjs`, counts each job's episodes in agents' transcripts: steps, loops, turn-downs, cost, and hand-built against scripted. The jobs are data, `hooks/repeats-jobs.json`: each one's plain description and the rules that find its calls, over the facts the hooks' own matchers read (a `gh pr` verb, a commit, a test run, a CI check), a pattern only where none does. The weekly review runs it before the curator (token-review.md); `--save` keeps the table under `~/.claude/process/repeats/`, and a job whose scripted episodes loop more than its hand-built ones is a broken script, filed in the inbox. `--check` sets its counts beside usage.mjs's ledger.
- **The finder**, the `repeats-finder` agent on a cheaper model, reads `repeats.mjs --digest` (the mechanical runs no job holds, grouped by program) and proposes jobs, each with its description, steps, loops, cost and 3 quoted episodes, in `capture.mjs --report`'s shape: one signal per proposal, for the curator.
- **The proof** (D45): a job's counts are trusted once fresh `repeats-labeller` agents, given only its plain description, mark its episodes in a seeded sample of agents, and the rules catch 80% of them, with at most 5% extras and cost within 10% (`--score`). The rules are tuned on one set and scored on a held-out one; a rule changed after that is scored once more on a fresh set (the fixture's `confirm`). The kept labels and their calls, less the words no rule matches on, are `hooks/fixtures/repeats-labels.json`, which the hooks tests hold to the bar, as a whole and in its tune, held-out and confirm sets; a month's new labels are scored as their own set, then kept into it. Each month's first weekly review labels 5 new agents per job again, for drift.
- **Safe to commit** (D43): a call is reduced once, the same for the rules, the labellers and the fixture: its tool, kind, outcome, the matchers' facts, file shapes, and only words on a fixed list of programs and subcommands, with flags cut to their name; any other word is a placeholder. No text an agent typed leaves the machine.

### Measures

The main measure is learning (D2, D23): **repeats per week**, signals whose lesson the curator already logged, should fall. Health: signals captured, decided, the backlog, the oldest signal's age; zero captured is a failure, never quiet. After 8 weeks, if repeats aren't falling, the design is revisited. Size, tokens per PR and PR grades are guard rails.

**Churn** (D38) says how much work is redone: per workstream, the share of its cost spent after the first review of its code ended (round 1 and the passes run beside it), its late catches (found after the plan review) and its gate turn-downs, Claude Code's own refusals left out; the first review's own share is shown beside them, as what a first look costs, not churn (L232). They come from `usage.mjs --record`'s `churn`, and `--week` prints them per week: the shares as medians across workstreams, the rest as means. Its starting point is the week of 2026-11-26 to 12-02 (`--week --since 2026-11-26`), counted the L242 way, each PR's work in its own worktree: 33 workstreams, a median 23% of each one's cost after the first review (50% for the 4 at stakes) and 11% in it, with 5.2 late catches and 7.5 gate turn-downs each. The share after the first review should fall, as should a cause found again after its fix landed; after 8 weeks with no fall in it, the process review is revisited.

**Repeated work** (D44): the share of agent cost spent on named jobs done by hand should fall as their scripts land, against its baseline, 2026-11-18 to 12-02 (`~/.claude/process/repeats/2026-12-02.md`), with the share of cost in no job beside it: a large share means the finder is missing jobs. After 8 weeks without a fall, the design is revisited.

The whole layer's spend is measured and shown weekly, not capped (D47): `usage.mjs --week` gives the cost by agent type and each process review's cost, so one far over the others shows, and the weekly review reads them (token-review.md).

### The off switch

[process.json](process.json), beside this file: `"enabled": false` stops the background pass, the curator and the process review's listing; the inbox stays, and capture keeps writing to it (D28). A kind of call freezes to "ask" with one `freeze` line in the log.

### Build order

D26. **Step 1** (built): this policy and its decision record, the inbox and `capture.mjs`, the curator, the `lessons` skill cut to noticing, the reviewer's guidance check, the off switch, the log's format; the first curator run reads the last 30 days of main sessions (D21). Its signals came from a one-off pass, run while building step 1: a cheap model over the user's own messages in each top-level transcript (`type` user, not `isMeta`, `origin.kind` human, as lib's userMessages reads them), each with Claude's turn before it, agents' transcripts left out; step 2's pass replaces it. The curator reads signals, never transcripts (D8). **Step 2**: the background pass and the size measure. **Step 3**: the weekly review with its list, the verdict log's tracking, the learning and health numbers, the cost measure, graduation. **Step 4** (2026-12-02): the process review (D33 to D42; its trial and caps dropped by D47). **Step 5** (2026-12-02): repeated work's counter, finder and proof, with its baseline (D43 to D45); its job commands, where each is met, and the catching hook come next.
