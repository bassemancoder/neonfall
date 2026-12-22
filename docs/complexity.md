# TypeScript Complexity

Run `npm run analyze:complexity` from the repository root. Use `-- --top 20` for
a longer ranking, or `node scripts/complexity.mjs --json` for all metrics as JSON.
Optional positional paths/globs restrict the source files being analyzed.

The [analyzer](../scripts/complexity.mjs) reuses the installed ESLint **classic
cyclomatic complexity** rule and TypeScript's AST for names and locations. There
is no new dependency or change to lint thresholds. It scans
`packages/*/src/**/*.{ts,tsx}`, excluding `.test.ts`, `.test.tsx`, `.d.ts`, and
`__tests__`. This includes the opt-in server benchmark.

- Function/method CC starts at one and counts branches, including logical
  operators, default parameters, optional chaining, and non-default switch cases.
  Nested callbacks/functions have their own scores.
- Lines are physical source spans, including comments and nested functions.
- Class CC sums declared callable members, including constructors, accessors,
  static methods, and function-valued fields. Nested callbacks and implicit
  field-initializer/static-block scopes are excluded from that sum. Maximum
  member complexity and member count are shown alongside the total.
- These measure maintainability, not speed, correctness, or test coverage.
  Extracting methods can increase a class total because each method starts at
  one. Compare responsibilities and per-function complexity, not just sums.

## Original Top 10

Baseline: commit `8fca0f3`, measured on 2026-09-16 using the same rule and source
scope. Targets were fixed before editing; the table does not substitute easier
functions from the later ranking. Existing test code and test configuration
were left unchanged.

| Target | Before CC | After CC | Before Lines | After Lines |
| --- | ---: | ---: | ---: | ---: |
| [validate](../packages/server/src/net/Connection.ts#L142) | 60 | 11 | 84 | 19 |
| [GameRound](../packages/web/src/app/screens/local/GameScreen.tsx) | 57 | 19 | 187 | 159 |
| [MatchOverOverlay](../packages/web/src/app/hud/Overlay.tsx) | 49 | 15 | 114 | 90 |
| [resolveGesture](../packages/web/src/input/touch/gestureLogic.ts) | 49 | 15 | 172 | 47 |
| [postAccountScore](../packages/web/src/net/leaderboard.ts) | 49 | 13 | 92 | 23 |
| [isScoreSubmission](../packages/core/src/net/leaderboard.ts) | 45 | 12 | 51 | 9 |
| [runCapacityScenario](../packages/server/src/benchmark.ts) | 44 | 8 | 79 | 47 |
| [App](../packages/web/src/app/App.tsx) | 41 | 9 | 192 | 101 |
| [createRouter request callback](../packages/server/src/http/router.ts) | 40 | 10 | 117 | 24 |
| [GamepadInput.poll](../packages/web/src/input/gamepad/GamepadInput.ts) | 38 | 17 | 54 | 26 |

The ten entry points total **472 -> 129**. Their branches were largely moved
into cohesive validators, render components, transport methods, and input
stages, not removed from the program. The request callback is now named
`routeRequest`. At this snapshot, the highest remaining function CC is **35**;
rerun the command for the current ranking and class totals.

Refactoring preserves session ownership, input ordering, wire contracts, retry
limits, account isolation, and cleanup. Verification uses the unchanged
behavior-scoped tests during editing and `npm run verify` for the combined
cross-layer change. The analyzer's naming and class aggregation were also
checked in memory against known TypeScript examples without adding test files.