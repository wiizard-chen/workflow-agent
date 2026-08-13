# E41 Supervised Autopilot Runtime Receipt

Status: **implementation receipt pending live Herdr pass**

This receipt is the durable structure for E41.6. It must only be marked PASS after a real visible Herdr run and an independent final review. E41 is additive to the permanent E40 manual recovery/debug proof; E40 continues to prove explicit next/review, no-auto-next, and idle close.

## Runtime contract

- Flow: `/wf build <epicId>` → human Trust → `/wf verify node --test <explicit tracked test>` → `/wf split` → exactly one `/wf go` → serial dev/integration/review → delivery-bound final verify/final reviewer → `complete-awaiting-close` → explicit close.
- The fixture may directly create only its epic. Tasks and dependencies must come from the production pane-side splitter; the smoke must not call `materializeProductionSplit` or `prepareDelivery` directly.
- Main remains unchanged; one writer is active at a time; no automatic close, merge, push, release, retry, resume, or background queue.
- The final-review request is explicitly ephemeral: the exact public structured delegation envelope binds both `artifacts:false` and `mission:false`, so the pinned runtime cannot auto-create `.pi-subagents/missions/**`; the unchanged full metadata snapshot remains the postflight authority.
- The pane-open snapshot must be captured before cleanup and cleanup must be explicit.

## Immutable runtime sample (populate after live pass)

```json
{
  "status": "pending-live-pass",
  "implementationCommit": "<commit>",
  "finalReview": { "id": "<independent-review-id>", "verdict": "pending" },
  "runtimeTuple": {
    "pi": "<actual>",
    "herdr": "<actual>",
    "piSubagentsPackage": "<actual>",
    "piSubagentsCommit": "3f5e27b513add6b3f6d70ca435d908531ed6dcdc",
    "projectPanesApi": "<actual>"
  },
  "fixture": { "epicId": "<id>", "branch": "<branch>", "prdSha256": "<sha256>" },
  "commandsSent": [
    "/wf verify node --test test/e41-runtime.test.js",
    "/wf split",
    "/wf go"
  ],
  "goCount": 1,
  "tasks": [
    { "taskId": "<task-01>", "devRun": "<run>", "childRun": "<child>", "commit": "<sha>", "reviewRun": "<run>", "review": "pass" },
    { "taskId": "<task-02>", "devRun": "<run>", "childRun": "<child>", "commit": "<sha>", "reviewRun": "<run>", "review": "pass" }
  ],
  "finalEvidence": { "verifyPath": "<path>", "verifySha256": "<sha256>", "reviewPath": "<path>", "reviewSha256": "<sha256>" },
  "main": { "before": "<sha>", "after": "<sha>", "unchanged": true },
  "paneOpenBeforeCleanup": true,
  "cleanup": { "pane": true, "worktree": true, "branch": true, "runtime": true, "processes": true }
}
```

## Static and deterministic gates

Required deterministic commands include `npm run test:e41-static`, `npm run test:e40-static`, `npm run typecheck`, `npm run validate:v2-boundaries`, the E17/E31 focused gates, `git diff --check`, and the pinned pi-subagents provenance/typecheck/test suite. The live command is `npm run smoke:e41-runtime` from a visible Herdr pane with inherited `PI_SUBAGENT_*` child markers removed; an awaiting-human result is evidence, not a pass.

## Residual constraints

macOS `sandbox-exec` is required for final verification; the receipt is tied to Pi `0.84.1`, Herdr `0.8.0`, and fork commit `3f5e27b513add6b3f6d70ca435d908531ed6dcdc`. That fork commit is a direct descendant of the historical project-pane pin and adds only the public structured-delegation `mission:false` contract plus its tests. The product remains local single-user `maxParallelTasks=1`. E41 remains foreground and visible, never a daemon/background scheduler. It does not alter target V2 authority, migration, GitHub, release, or workflowd design, and does not include E42 PRD revision.
