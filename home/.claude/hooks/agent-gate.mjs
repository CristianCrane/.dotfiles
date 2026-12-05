// An agent isn't spawned into a harness-isolated worktree (`isolation:
// "worktree"`). There the Write tool refuses the git dir, where the
// `change` skill's files live, and every powershell.exe command is refused
// as one that might run git; each isolated agent kept its own list of
// workarounds (CristianCrane/.dotfiles#11, #12, #13). An agent that makes
// its own git worktree meets neither refusal.
//
// A reviewer comes back only when its pass is worth paying for, the rule
// the user set on 2026-11-26 ("ensure our reviews are actually worth
// doing"; the `change` skill's Review). The first look runs in full: the
// plan review once (again only for a redone survey, whose Expected files
// differ from the count it recorded), the change review's round 1, the UX
// review's first pass, the critical review's plan pass (again for each
// Design changed since: L210; its prompt gets the Design's hash put in
// when it lacks it, L243) and one diff pass.
// After it, a reviewer's pass goes through only while its own review owes
// a fix a recheck (a header's `<r> to recheck` above 0), or for the
// critical-reviewer any review of the change, as a fix at stakes is its to
// read whoever found it (OWED_BY; round 1 F32), and HEAD has moved past
// what this reviewer last read, so there are fixes to read. The
// change-reviewer also reads a commit since its last pass whose subject
// names no finding it fixes, or the branch rebased past it (lib's
// unreadSince): new work, a first look's (round 1 F29). The UX review
// likewise sees a commit since its shots that changes what a person sees
// and whose subject names no `U<n>` (lib's unseenScreens): a new screen state, a first look's
// (signal 656c8229: empire-cleaning #561, #508). A process batch's change review
// rechecks any commit after it, as its merge needs a review of HEAD
// (review-gate's batchUnapproved). A design's UX review passes again while
// its own count is above 0: a design is fixed in place, with no commit.
// The counts are the review files' own headers (lib's passOf), beside the
// output path the prompt names, as an Agent call's cwd is the spawning
// session's folder, not the change's checkout.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { branchOf, checkoutOf, deny, designOf, expectedOf, hook, passOf, processBatch, REVIEW_KINDS, reviewFiles, step, stillHead, unreadSince, unseenScreens } from "./lib.mjs";

// the reviews whose counts open each later pass: a reviewer's own, and
// every review's for the critical-reviewer. A plan review's findings ride
// round 1, and a design's pass is its own
const OWED_BY = {
  review: ["review"],
  "ux-review": ["ux-review"],
  "critical-review": ["review", "ux-review", "critical-review"],
};
const RULE = `after the first look a reviewer comes back only to read fixes its own review marks \`[recheck]\`, the critical-reviewer any review's (${step("Review")}, 2026-11-26)`;

// why this reviewer's pass isn't worth running, if it isn't
const pastCap = (type, prompt) => {
  const outputs = reviewFiles(prompt).filter((one) => REVIEW_KINDS[type].includes(one.kind));
  // the change-reviewer's prompt names the plan review too, in a round
  const out = outputs.find((one) => one.kind === "review") ?? outputs[0];
  if (!out) return `The ${type}'s prompt names no output path (${REVIEW_KINDS[type].map((kind) => `${kind}-…`).join(" or ")} beside the survey, absolute): name it, as the \`change\` skill says, so this gate can read its passes.`;
  // a design review reads the change's whole path map, so a mapped state
  // no shot shows is its finding (L213; empire-cleaning #601 and #599, a
  // design review briefed on one screen of the change's two)
  const map = out.kind === "ux-review-design" && out.path.replace("/ux-review-design-", "/paths-");
  if (map && existsSync(map) && !String(prompt).includes(map))
    return `The change has a path map, ${map}: name it in the design review's prompt, so the review reads every state it maps, and one no shot shows is a finding (${step("Design review")}).`;
  const pass = passOf(out.path);
  // a critical plan pass reads the survey's Design as it is now, named in
  // its prompt for its header (L210), and runs again only on a Design
  // changed since its last. This gate names it: a prompt without it, or
  // with another, gets the Design's hash put in (`{ prompt }`; L243, as
  // turning it down cost a retry each time)
  const mode = String(prompt).match(/\bmode\W{0,3}(plan|diff)\b|\b(plan|diff)\W{0,3}mode\b/i);
  if (out.kind === "critical-review" && (mode?.[1] ?? mode?.[2])?.toLowerCase() !== "diff" && (!pass || pass.plan)) {
    const survey = out.path.replace("/critical-review-", "/survey-");
    const design = existsSync(survey) ? designOf(readFileSync(survey, "utf8")) : null;
    if (pass && (!design || pass.design === design))
      return `${out.path} holds the plan pass of ${design ? `this Design (design ${design})` : "the survey's Design"}, and a plan pass runs again only on a Design changed since; the critical review's next is its diff pass, which names \`mode: diff\` in its prompt.`;
    const text = String(prompt);
    if (!design || new RegExp(`\\bdesign ${design}\\b`).test(text)) return;
    const named = /\bdesign [0-9a-f]{7,40}\b/g;
    return { prompt: named.test(text) ? text.replace(named, `design ${design}`) : `${text}\n\nThe survey's Design as it is now: design ${design}, for your header to record.` };
  }
  if (!pass) return;
  if (out.kind === "plan-review") {
    const survey = out.path.replace("/plan-review-", "/survey-");
    const files = existsSync(survey) && expectedOf(readFileSync(survey, "utf8"));
    if (pass.files && files && files !== pass.files) return;
    return `${out.path} is written, and the plan review runs once: revise the survey for its findings, or give round 1 your case against one. A survey redone with a new Expected files (the 1.5x size cap) gets a plan pass of its own.`;
  }
  if (out.kind === "ux-review-design")
    return pass.toRecheck ? undefined : `${out.path} leaves nothing to recheck (its header's \`<r> to recheck\` is ${pass.toRecheck ?? "missing"}), and ${RULE}: fix what's left on the design, or put your case against a finding to the user.`;
  // the critical review's one diff pass, after its plan pass
  if (out.kind === "critical-review" && pass.plan) return;
  // a later pass: a review it reads for owes a recheck, and there are fixes
  // to read
  const key = basename(out.path).slice(out.kind.length + 1);
  const owers = OWED_BY[out.kind].map((kind) => join(dirname(out.path), `${kind}-${key}`));
  const owed = owers.reduce((sum, path) => sum + (passOf(path)?.toRecheck ?? 0), 0);
  const checkout = checkoutOf(out.path);
  let batch = false;
  try {
    batch = out.kind === "review" && processBatch(branchOf(checkout));
    if (out.kind === "review" && pass.sha && unreadSince(checkout, pass.sha).length) return;
    if (out.kind === "ux-review" && pass.sha && unseenScreens(checkout, pass.sha).length) return;
  } catch {}
  if (!owed && !batch)
    return `No fix the ${type} reads is owed a recheck (${owers.join(", ")}: each header reads 0 to recheck, or there's no file)${out.kind === "ux-review" ? ", and no commit since its shots changes what a person sees (a screen's file or its words, its subject naming no `U<n>`)" : ""}, and ${RULE}. Fix what's left with no pass: each commit's subject names the finding it fixes, and the PR body closes it; a case against one goes to the user, whose ruling closes it.`;
  if (pass.sha && stillHead(checkout, pass.sha))
    return `${out.path} already reads HEAD (${pass.sha}, or only comment lines since), and ${RULE}: commit the fixes first. A case against a finding with no fix to read goes to the user, whose ruling closes it (\`ruled by the user:\`).`;
};

hook((input) => {
  const { subagent_type: type, prompt, isolation } = input.tool_input ?? {};
  const why = REVIEW_KINDS[type] ? pastCap(type, prompt) : undefined;
  if (typeof why === "string") return deny(why);
  if (isolation !== "worktree")
    // the prompt with what this gate puts in, which the agent starts from
    // (a probe of an Agent call's updatedInput, 2026-12-05)
    return why ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { ...input.tool_input, prompt: why.prompt } } } : undefined;
  return deny(
    "An agent in a harness-isolated worktree can't write the `change` skill's files (the harness refuses the git dir, where they live), nor run PowerShell. Spawn it without `isolation`, and have its first step make its own worktree from the repo it works on: `git worktree add ../<repo>-<branch> -b <branch> origin/main`. Its shell starts in this session's folder on every call, so tell it to begin each command with `cd <its worktree> &&` and to name files there by absolute path.",
  );
});
