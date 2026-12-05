# 1. Survey

Before the first edit: the survey gate turns edits down until it exists and names a file by its path from the top of the checkout (`home/.claude/hooks/lib.mjs`, not `lib.mjs`), and its turn-down names the survey's path. (The survey lives in the git dir, one per branch. On `main` in a checkout whose origin is on GitHub the gate turns down every edit of a file git doesn't ignore: branch first, a worktree off origin's `main`, and a PR. An ignored file there (`.claude/settings.local.json`, in every checkout, by the global git ignore home.nix sets), and `main` with no GitHub origin, keep the session's survey.)

```
Change: <one line>
Stakes: none | money | sign-in | security: <what of it the code touches>
Seen by: none | <who reads what it changes, and where> | printed: <who reads a script's output, and where>
Cause: <what's wrong>, shown by <evidence> | <what's wrong>, to show: <how> | none: no bug
Design:                       (at stakes)
  1. <the approach, a step a line>
Patterns touched:
  - <name>: <n> copies — <path>, <path>, … — fits | fights the change
Simplest shape: <what> (~<n> files)
Plan: refactor first | extend — <the reason, when extend>
Commits:
  - refactor: <what>; unchanged: <the test that pins it>
  - change | cleanup: <what>
Expected files: <n>
Seen nearby:
  - <problem> — <path>
```

A bug (wrong behaviour, a failing or flaky test, a run that's too slow) has a cause, and the cause is a claim until evidence shows it: a reproduction, a trace, numbers before and after, a test red on the old code, each taken as the code runs (the same handler, PATH, shell, data). Evidence that takes an edit (a red test, a trace needing instrumentation) is `to show:`, and the branch shows it before round 1. Count copies by searching the repo for each pattern, by its shape and by its values and words (a key's value, a sentence's phrase), not from memory: a copy can go by another name. Done when a bug's Cause is shown or says how it will be, every pattern the change touches is listed with every copy's path, and the simplest shape has a file count. `Seen nearby:` grows while you build; each item becomes a cleanup commit.

**Seen by** says who sees what the change makes: a screen's reader, or the user reading a script's output, as .dotfiles#80's churn rows were, built with no design read. One a person sees gets the design review ([review.md](review.md)); `none` skips it. Output a script prints says `printed:`, and gets one UX loop: its design review, then a later pass of that same file on what the build prints (L248).

**Stakes** says whether the code the change touches moves money (a charge, a refund, a price, a bill), knows who someone is (sign-in, a session, a reset), or decides who may reach what (permissions, secrets, and input from outside where it reaches one of these: a webhook, a redirect URL, an id in a request that picks whose record). A mistake there hurts a real person before anyone sees it, so a change at stakes gets the `critical-reviewer` on its plan and its diff: "our best eyes on the critical stuff we cant afford to mess up … hopefully invoked only when critical stuff is being touched" (the user, 2026-11-23), after a client could be charged twice for one Bill in merged code, found as an aside (empire-cleaning#533), which set off an audit of every money path (#534). Judge it by what the code touches, not the change's size. At stakes, `Design:` is the approach step by step, what the critical reviewer reads as the plan.
