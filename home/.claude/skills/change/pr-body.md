# 6. PR body

A PR body says what a reader needs to check the change, and nothing else, written as the global CLAUDE.md's "Writing for me" says. Write it to `pr-body-…` beside the review (the gate names it) and open the PR with `gh pr create --body-file <that path>`. This shape replaces any other PR template, such as `mattpocock-skills:pr`'s. In this order:

```
**Problem:** <one sentence>

**Fix:** <one sentence>

**Check these:**
- [<path>:<lines>](https://github.com/<owner>/<repo>/blob/<sha>/<path>#L<a>-L<b>): <a few words on why>

**Before / after:**
<the screenshots, side by side>

**Tests:**
- [<test>](<permalink>): <what it shows>; red on the old code

<details><summary>Change</summary>

## Change
- Extended | Retired | New: <pattern> — <paths>
- Simpler shape considered: <a real shape>; <why not, or "done in <sha>">
- Review | UX review | Critical review: F<n> | U<n> | C<n> <finding> → fixed in <sha> | listed | filed in #<n> (a later pass's `[polish]`) | ruled by the user: "<their words>" | fixed in the survey | fixed elsewhere: <where> (on the body's word alone for a finding owing no recheck; one owing one takes its review's own word, which only a pass a later commit brings can give, or else the user's ruling) | conceded: <why> | turned down: <reason> (its review's own word)
- Seen nearby: <problem> → fixed in <sha>
- Harder to change: <what, or nothing>

</details>

<the attribution footer>
```

- **Problem** and **Fix**: one sentence each, in the repo's own words.
- **Check these**: up to 5 links to the lines that matter most (one or two for a small change), each a permalink at HEAD's full sha as the body is written, with a few words on why.
- **Before / after**: only for a change a person sees, and then always, a bug fix's too: screenshots of each screen it changes, before (on the default branch) and after side by side, made as the repo's CLAUDE.md says; for printed text, the output printed before and after. The PR can't leave draft without it while the survey's `Seen by:` names a reader (L245).
- **Tests**: only for a change to the server or other code a person doesn't see: permalinks to the most relevant tests, at HEAD's full sha too, saying which one was red on the old code.
- **Change**, collapsed: the blank line after `</summary>` lets GitHub draw the heading. One line per pattern, per review finding and per `Seen nearby:` item; the findings' lines are `node ~/.claude/hooks/review-gate.mjs --closings`'s output, pasted, as the gate knows each closing it takes (an open one it names, to fix first). When the PR has refactor commits, Change names what they retired and says how behaviour was shown unchanged.
- **A ruling** (the user's, on a finding put to them, in a survey's line or Change's): `ruled by the user: "<their words>"`, as they typed them in this session, 8 characters or more; or, for a short answer, `ruled by the user: "<their words>" to "<the question they answered>"`, the question copied from what the main session wrote just before their answer, so a "Yep" settles the precise call it answered and no other (L250). The gates read the transcript for both.

No other headings or labels (a line led by bold is a label): no summary of runs, no list of commits. The gate keeps the PR from leaving draft until the body is in this shape, its permalinks at commits on the branch, and Change closes every finding of each review by id in a closing the template gives (`answered:` closes nothing); a body with Before / after also waits for the UX review.
