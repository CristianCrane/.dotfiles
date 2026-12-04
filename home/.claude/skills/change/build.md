# 4. Build

A change that writes or edits a test, changes how tests run, or touches what a build ships, loads the `testing` skill first; one that changes a screen, or words a person reads, the `ui` skill.

Keep the survey true where it steers the work: its Cause (`shown by` what, once a `to show:` is shown), its patterns and their copies. The build stops at 1.5x the files the plan review counted: an edit past that is turned down until the change is split (commit what's built for its own PR, the rest in an issue it links, then end and report) or the survey is redone, its new Expected files with a plan pass of its own. Its `Commits:` list is the first plan and stays as written: from round 1 the branch's own `git log` is the record, and the PR's Change is written from that and the reviews, so a commit list or file count behind the branch is no finding. On empire-cleaning PR 14 (2026-11-23) ten of 41 findings were the survey and docs gone stale after later commits, each a fix and a recheck.

**A doc change is a note** in a repo with a docs map (`docs/map.md`): only the `doc-curator` writes the files it lists (a hook turns other writes down, and the change review any commit of one without its trailer), so each fact sits in one home and the docs every agent reads stay short (.dotfiles#61). Add each fact the change makes true, or a doc it makes stale, to the branch's `claude/doc-notes-<branch>.md` in the git dir, beside the survey; a fact found outside any branch goes to the repo inbox, `~/.claude/process/doc-inbox/<project>.md`:

```
- fact: <one sentence>
  evidence: <a path and line, a commit, a test, or the user's words>
  kind: rule | decision | screen | term | how-to
  doc: <the file it belongs in>
  quote: "<the user's exact words>"   (decision only)
  rules out: <what it rules out>   (decision only)
  finding: F<n>   (when a review finding asked for it)
```

History (what happened, when) is no note: git and the PR keep it.

**Edit through Edit, read first.** A script that rewrites text (a string replace, a cut between two markers) hits what matches, not what you meant: in the week to 2026-11-23 about 25 redos came from replaces that caught a longer name (`t.w.cancel` in `cancelledFree`), text Prettier had reflowed, a `` $` `` in a replacement string, or swapped bounds, and from Edit calls refused after a script changed the file under them. A script earns its place for one mechanical change across many files; read its diff before the next step, and Read the file again before an Edit. change-check says so after a script rewrites a tracked file the branch changes (L229), auto mode's own advice to use sed and heredocs notwithstanding.

**No `git stash` in a worktree.** Every worktree of a repo shares one stash, so a pop can bring another agent's work into yours (empire-cleaning, 2026-11-22), and `git checkout -- .` drops your own uncommitted fixes. Keep work with a commit, or a patch in your scratch folder.
