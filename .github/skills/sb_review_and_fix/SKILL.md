---
name: sb_review_and_fix
description: "Autonomously review and fix local changes, including staged, unstaged, and untracked files, with review opus on a user-chosen model (GPT-6 Astra or Claude Opus 5.5) and the currently selected agent as fixer. Prefer fast reviews; maximum 5 minutes each. Never stage, commit, push, or deploy."
user-invocable: true
disable-model-invocation: true
---

# Review And Fix

Coordinate two roles without routine user intervention: the currently selected agent
is the fixer and coordinator; [review opus](../../agents/review-opus.agent.md) is the
independent reviewer. By default, begin with all local changes, including staged,
unstaged, and non-ignored untracked files. Honor an explicit staged-only request or
path restriction. Finish with reviewed local fixes, targeted validation, and an
up-to-date review.md in the repository root. Staging is never a prerequisite.
AGENTS.md is also a mandatory freshness-review target, even when the guide is unchanged
or there are no code changes.

## Non-Negotiable Boundaries

- Stay in the current repository. Only modify review.md and files needed to fix the
  reviewed changes, including nearby tests and required [AGENTS.md](../../../AGENTS.md)
  updates or confirmed guide-freshness corrections. Preserve unrelated staged,
  unstaged, and untracked work.
- NEVER commit, push, deploy, publish, stage, unstage, stash, reset, clean, switch
  branches, create commits through plumbing commands, change remotes, or alter Git
  metadata. Do not use temporary indexes, clones, or worktrees. Fixes stay unstaged.
- No cloud operations, production requests, permission changes, dependency downloads,
  credential access, or writes outside this repository. Use installed local tools and
  isolated localhost test services only. Do not load or invoke deployment/reset skills.
- Keep the currently selected agent and model as the fixer. Do not switch chat agents,
  change the selected model, delegate implementation, or create a third agent role.
- Invoke only review opus for reviews, on the single reviewer model the user chose in
  step 1 (`GPT-6 Astra (copilot)` or `Claude Opus 5.5 (copilot)`), for every round.
  No fallback reviewer or model, and no switching models between rounds. A failed or
  unavailable reviewer is a blocker, not permission for the fixer to approve its own changes.
  Missing report-editing tools alone are not a failed review: use Report Delivery below.
- Apart from the one reviewer-model question in step 1, do not ask the user to approve
  ordinary repairs, mediate disagreements, or decide the next iteration. Resolve these with source evidence and tests. Do not bypass
  platform approvals; missing capabilities or required permissions must be reported
  as blockers without taking the prohibited action, except the report-delivery capability fallback below.
- Never change this workflow or the reviewer's constraints to get around a blocker.

## Report Delivery

- The reviewer prefers `apply_patch` to create/update only the root review.md. If that
  editing tool is unavailable or cannot complete the report edit for a technical reason,
  it must return the **complete Markdown report** in its final response, marked
  `Report delivery: returned for coordinator persistence`. Preserve all metadata,
  snapshot evidence, findings, stable IDs, verdicts, coverage, limitations and the
  existing follow-up ledger. A summary or a patch alone is not a report.
- This is a delivery fallback, not a substitute reviewer or a permission bypass.
  The reviewer must not use shell writes, temporary files, another agent or a different
  model to save the report. A denied approval, unavailable reviewer/model, missing
  evidence access or inability to perform the review remains a blocker.
- After the reviewer finishes, the coordinator accepts either a successfully written
  report or the complete returned report. For a returned report, first recheck HEAD,
  the full index fingerprint and expected selected path/content hashes. If they match,
  use the coordinator's `apply_patch` to persist the returned report **verbatim** to
  root review.md, then read it back and verify the report body and snapshot guards.
  Record coordinator persistence separately from reviewer authorship; keep subsequent
  fixer ledger updates clearly attributed. Never upgrade verdicts or fill coverage gaps.
- Do not ask the user to copy the report or spend another review invocation merely
  to save it. Missing/truncated report content, stale guards, an unsafe report target
  (including an outside-repository symlink), denied permissions or inability of the
  coordinator to persist it remain blockers. Delivery mode does not change review
  status, the three-invocation limit or the 300-second review budget, which includes
  drafting a returned report. Reading the persisted full report is still mandatory.

## 1. Establish The Baseline

1. Confirm the selected agent can edit files and invoke subagents. If it is review opus
   itself, or lacks either capability, stop with an explanation; do not turn the
   read-only reviewer into the fixer or silently replace the selected agent.
   Then ask the user once, with the ask-questions tool and no free-form answer, which
   reviewer model to use: **GPT-6 Astra** (`GPT-6 Astra (copilot)`) or **Claude Opus 5.5**
   (`Claude Opus 5.5 (copilot)`). Skip the question only when the user's request already
   names one of these two. Record the choice as the requested reviewer model in review.md.
   If the user cancels or the question cannot be asked, stop as blocked; never pick a default.
2. Read root AGENTS.md and applicable nested instructions. Read the reviewer definition
   and preserve its model requirement, evidence standards, and per-invocation budget.
3. Record the scope (`local` by default or explicitly `staged-only`) and any path
  restrictions. Use read-only Git commands to capture the repository root, HEAD,
  staged paths (`git diff --cached --name-status -z`), unstaged paths
  (`git diff --name-status -z`), and non-ignored untracked paths
  (`git ls-files --others --exclude-standard -z`). Capture an index-content fingerprint
  by hashing the bytes from `git ls-files --stage -z` without writing Git objects.
  Do not use `git write-tree` to obtain the baseline. Use `--no-ext-diff --no-textconv`
  for diff inspection and exclude the root review.md, ignored/generated artifacts,
  credentials, and paths or symlink targets outside this repository.
4. For local review, combine `git diff HEAD --no-ext-diff --no-textconv` with selected
  untracked additions; Git's tracked diff alone is insufficient. Assess the effective
  working-tree result, including additions/deletions/renames, once per path. Distinguish
  staged/unstaged provenance without treating superseded staged code as a local bug.
  For explicit staged-only review, use the index diff and index file contents instead.
5. Capture the selected path set and starting content hashes, with absent/deleted paths
  recorded explicitly, in review.md or invocation context. Include the mandatory
  AGENTS.md target and its hash even when it is not in the code-change inventory.
  Keep baseline local hunks
  separate from workflow repairs; selected unstaged/untracked code is eligible for
  review and repair. Before editing any adjacent fix/test/guide path, retain its starting
  working-tree content/hash and pre-existing hunks too. Exclude review.md from guards
  on the local path set/content and from the fix manifest, but keep the full index guard.
6. Recheck HEAD, the index fingerprint, and selected content/path-set expectations before
  each review, after each repair/check batch, and at completion. Advance expected content
  hashes only for the workflow's own recorded repairs, never for unexplained external
  edits. If the selected snapshot changes externally, stop as stale/blocked without
  restoring anything. Leave new unrelated work outside scope; do not absorb it or
  overwrite external changes to recover the captured baseline.

## 2. Request The Initial Review

Call the subagent tool with the exact `agentName: "review opus"` and explicitly set
`model` to the chosen identifier (`"GPT-6 Astra (copilot)"` or `"Claude Opus 5.5 (copilot)"`).
If the tool exposes no model argument, the agent's default model is Claude Opus 5.5, so
only that choice can proceed; stop as blocked when GPT-6 Astra was chosen. Do not use
an unnamed/general subagent, merely mention the model in a prompt, or accept a substituted
model. If routing fails, record the blocker and stop.

Provide a self-contained prompt containing:

- Workflow: sb_review_and_fix; phase: initial review; round: 1 of at most 3.
- Requested reviewer model: the user's choice, by its exact identifier.
- Repository root, captured HEAD/index fingerprint, selected scope/path set, baseline
  content hashes, and staged/unstaged/untracked provenance.
- Read AGENTS.md and review current local changes against HEAD plus untracked additions
  by default. Review only the index against HEAD if the scope is explicitly staged-only.
- Also check AGENTS.md for outdated content even when unchanged or the code scope is
  empty. Use the matching local/index versions of the guide and supporting evidence.
  Require guide/source references for confirmed stale claims; do not assume a code
  regression means the documented invariant is obsolete. Report guide coverage separately.
- Check regressions, performance, race conditions, and security; use stable finding
  IDs and concrete evidence. Include `Documentation freshness` findings in the same
  report and fix/challenge loop. Write the report to the root review.md or use the
  complete-report fallback in Report Delivery if only report editing is unavailable.
- No source edits, Git writes, commits, pushes, deployments, network requests, or
  delegation. Prefer a 1-2 minute review; honor the 300-second (5-minute) maximum
  instruction budget and disclose partial coverage. Return a concise summary.

Wait for this invocation to finish. Do not edit files or start another review while
the reviewer is running. Apply Report Delivery, then read the persisted full report;
do not rely only on a summary or treat a missing reviewer editing tool as a reason to stop.
An empty index is not a reason to stop when selected unstaged or untracked changes
exist. An empty code scope may be labeled "No local changes" or "No staged changes",
but must not skip the mandatory guide review or its findings. Process guide-only
findings through the same fix/challenge loop and disclose any unverified guide sections.

## 3. Fix Or Challenge Findings

For each finding, in severity order:

1. Verify the reported path, line and source version, relevant AGENTS.md invariant,
  controlling implementation, and nearby tests. Compare the selected local or index
  baseline with the current working tree before deciding what needs changing.
2. For a grounded defect, make the smallest local fix with apply_patch, preserving
   unrelated edits and APIs. Add or update a nearby regression test when appropriate;
   update AGENTS.md when its behavior/invariant guidance needs to change. Do not
   broaden the task into unrelated refactoring or formatting.
3. Immediately run the cheapest relevant local validation after a substantive fix.
   Use installed tools, affected tests, and narrow type/lint checks; obey relevant
   repository gates without repeatedly running broad suites. Do not install missing
   dependencies, alter test assertions/timeouts to hide failures, or claim unrun checks
   passed. Distinguish working-tree test results from verification of the staged index.
4. Challenge an unsupported finding with specific evidence: an existing guard,
   documented contract, actual execution ordering, bound, or a discriminating test.
   A race needs a real interleaving boundary; a performance claim needs a credible
   workload/cost argument or measurement. Do not silently dismiss it or fix a false
   positive just to make the reviewer agree.
5. In local mode, challenge a finding based on superseded staged code when the baseline
  working-tree code already corrects it. In staged-only mode, identify an existing local
  correction separately and ask the reviewer to verify it in the follow-up. In either
  mode, do not claim the index was fixed, duplicate the repair, or stage that code.
6. For a confirmed guide-freshness finding, correct only the inaccurate guidance and
  validate its links, commands, and claims against the cited sources. Documentation-only
  fixes need no game test suite. Challenge ambiguous guide/code conflicts with evidence;
  never weaken intended behavior or safety rules merely to match defective code.

Maintain `## Review/Fix Ledger` in review.md with each stable finding ID, the fixer's
disposition (`fixed locally`, `challenged`, or `blocked`), evidence, exact fix paths
and hunks, and actual validation commands/results. Preserve the reviewer's findings;
the fixer must not mark its own repair approved or erase an unresolved challenge.

## 4. Obtain A Follow-Up Review

After repairs and validation finish, call the same reviewer with the same explicit
model routing and requested-model line; do not ask the user again. The caller remains the fixer when the subagent returns; no handoff or
model switch is needed. Every invocation is stateless, so include:

- Workflow: sb_review_and_fix; phase: follow-up; current round and remaining budget.
- Original HEAD/index fingerprint, selected scope/path set and baseline content hashes,
  plus the previous report and IDs.
- The exact allowlist of fix/test/guide paths, their starting and current content
  hashes, the workflow's repair hunks, and separately identified baseline local changes.
  Include untracked additions and absent/deleted paths. Do not label the entire
  working-tree diff as this workflow's edits.
- Each challenge, repair rationale, and actual test results, including failures or
  checks that could not run. Identify remaining original selected coverage explicitly.
- Include guide-freshness findings, corrections or challenges, and outstanding guide
  coverage. Ask the reviewer to verify corrections against the supporting implementation,
  not only to approve new wording. These findings remain in scope even without code edits.
- Request verification of current working-tree repairs within this allowlist, read-only
  dependency context as needed, and remaining original changes in the selected scope.
  Original selected unstaged/untracked changes remain targets in local mode; unrelated
  or newly appearing local changes do not automatically enter the review.
- Request an evidence-based verdict for every previous finding: `open`, `resolved
  locally`, `withdrawn`, or `unverified`. Check that fixes do not introduce new issues;
  do not accept the fixer's claims as proof. Keep report locations explicit about
  staged, HEAD, or working-tree versions and preserve the review/fix ledger.
- Repeat the no-Git-writes/no-push/no-deploy boundary, report-only reviewer permissions,
  fast-review preference, and 300-second review maximum. Include Report Delivery in
  every follow-up prompt: write the updated review.md and return a concise summary,
  or return its complete Markdown for coordinator persistence when report editing is
  unavailable. Preserve prior findings, verdicts and the ledger in either delivery mode.

## 5. Iterate And Finish Autonomously

- Use at most three reviewer invocations total: one initial review and up to two
  follow-ups. Aim for 1-2 minutes per review; allow up to 5 minutes only when useful
  for remaining coverage or concrete findings. Stop investigation by 270 seconds,
  write the report by 290 seconds, and finish by 300 seconds. This per-review maximum
  includes report writing, not the entire repair/validation workflow, and remains
  instruction-level rather than a hard runtime timer. Never pad a quick review.
- After a follow-up, repair newly confirmed issues or strengthen challenges, validate,
  and request the next review while a review slot remains. Use remaining slots for
  explicitly unreviewed selected paths when initial coverage was partial.
- Do not make another source change after the final reviewer invocation: it would
  leave an unreviewed repair. If the limit is reached or a disagreement repeats without
  new evidence, stop with unresolved items clearly recorded. Do not loop indefinitely,
  silently expand scope, or declare success to avoid reporting a blocker.
- Complete only when the reviewer has covered the original selected scope, the mandatory
  guide review, and all repair hunks, confirmed fixes or withdrawn challenged findings, reported no remaining
  actionable issues, and required local validation has passed. Otherwise the outcome
  is partial, blocked, or no changes in the selected scope, with exact reasons and paths.
- Append `## Final Outcome` to review.md with reviewer verdicts, local changed files,
  selected scope, test results/gaps, round count, code/guide coverage, and final HEAD/index and
  selected-content comparisons. Keep unresolved findings visible. State that fixes
  are unstaged (new files remain untracked) and no commit, push, or deployment was
  performed; never present this workflow as a release receipt.
- Give the user one concise final summary linking review.md and listing fixed,
  withdrawn, and unresolved findings. Brief progress updates are fine, but do not
  require user participation between the review and fix steps.