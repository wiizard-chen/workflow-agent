# E17 Public Project-Pane Runtime Receipt

Status: **PASSED — version-sensitive**
Date: 2026-08-10

## Bound versions

| Component | Validated value |
|---|---|
| Pi | `0.84.1` |
| Herdr | `0.8.0` |
| pi-subagents fork | `wiizard-chen/pi-subagents` |
| pi-subagents exact commit | `70a141cb32279659c2ea2682f6f0063b085cfa2d` |
| Public API | `pi-subagents/project-panes`, `PROJECT_PANES_API_VERSION = 1` |
| Upstream PR | <https://github.com/nicobailon/pi-subagents/pull/949> |
| workflow implementation branch | `wf/e17-visible-project-panes` (through `2e442c3ac034f76e512809de469264e93ddd5c4d`) |

Any Pi, Herdr, fork commit, or public API version change invalidates this receipt and requires SPIKE-3-style revalidation before `/wf build`, `/wf status`, or `/wf close` may proceed. Production commands enforce these versions fail-closed.

## Public API delivery

The fork exposes the supported TypeScript entrypoint `pi-subagents/project-panes` with structured open/status/close/binding DTOs. The model-facing management actions and the TypeScript API share the same lifecycle core. `workflow-agent` imports only the public API file from an exact Git checkout after checking its full commit SHA; it does not import inspector internals, call the private Herdr socket protocol, prompt an LLM to invoke a management action, or patch `node_modules`.

The project and user installations were migrated from floating `npm:pi-subagents` to:

```text
git:github.com/wiizard-chen/pi-subagents@70a141cb32279659c2ea2682f6f0063b085cfa2d
```

`scripts/wfpi` uses Pi package autoload when target/user settings declare that source, explicitly loads a source checkout only when no settings scope declares it, and fails closed if any declared checkout is missing, stale, or non-exact. `scripts/setup.sh` also refreshes an existing managed `WF_AGENT_HOME` block instead of silently leaving `wfpi` pointed at an older checkout.

## Reproducible runtime smoke

Run from a visible Herdr-owned session:

```bash
npm run smoke:e17-runtime
```

The smoke driver uses the production `cmdPaneBuild`, `cmdPaneStatus`, and `cmdPaneClose` code paths. It creates a disposable Git repository and Beads epic/task, uses canonical `bd --dolt-auto-commit on -C <repo>` access, and cleans every pane, worktree, branch, and temporary repository in `finally`.

Observed successful receipt:

```json
{
  "ok": true,
  "versions": {
    "pi": "0.84.1",
    "herdr": "herdr 0.8.0",
    "piSubagentsCommit": "70a141cb32279659c2ea2682f6f0063b085cfa2d",
    "projectPanesApi": 1
  },
  "trustPromptObserved": true,
  "roleLaunchObserved": false,
  "readyTaskVisible": true,
  "statusBeforeClose": {
    "state": "open",
    "agentStatus": "idle",
    "trust": "human-verification-required"
  },
  "close": {
    "requireIdle": true,
    "bindingRemoved": true,
    "worktreePreserved": true,
    "paneRemoved": true
  }
}
```

The disposable sample IDs from the final replay were `repo-2le` / `repo-2le.1`; the pane was `w2:pA`. They were deleted after the assertions and are evidence labels only, not durable runtime state.

## Assertions proved

1. `/wf build <epic>` validated the Beads issue as an open epic before Git/Herdr effects.
2. The canonical external path was `<temp>/.wf/repo/<epicId>` and the branch was exactly `epic/<epicId>`.
3. `git rev-parse --show-toplevel` matched the binding `projectRoot`; the linked worktree's common dir matched the disposable main repository `.git`.
4. The public binding contained the expected pane ID and `herdr 0.8.0`.
5. The pane visibly displayed Pi's `Trust project folder?` prompt. API output remained `trust: human-verification-required`; no code inferred that the human had accepted Trust.
6. The binding had no `startupMessage`, no role was launched, and the Beads task stayed `open` with canonical assignee `pi-workflow.dev`.
7. `/wf status <epic>` reported ownership `verified`, runtime `idle`, `safeToClose=true`, the Trust gate, and the exact ready child task.
8. `/wf close <epic>` called the public API with `requireIdle: true`; close succeeded only after Herdr explicitly reported the owning Pi pane idle.
9. Close removed the binding and pane but preserved the worktree and branch until deterministic test cleanup.
10. Final cleanup removed the disposable worktree, `epic/<epicId>` branch, repository, and pane.

## Validation gates

Workflow repository:

```bash
npm test
npm run test:e17-api
npm run test:e17-worktrees
npm run test:e17-commands
npm run test:e17-provenance
npm run typecheck:v1
node scripts/test-v2-package-compat.mjs --mode local-source --candidate "$PWD"
bash -n scripts/wfpi scripts/setup.sh
```

All passed. The compatibility diagnostic verified the exact Git source without changing the real user Pi configuration. The separate project-provenance diagnostic created a second physical exact checkout in an isolated user scope while the repository-local checkout was also configured; Pi registered exactly one `subagent` tool from the project checkout, and `WF_PI_SUBAGENTS_ROOT` pointed to that same checkout. The ignored `.pi/npm` cache is not a configured or loaded pi-subagents source.

pi-subagents fork at the exact commit:

```bash
env -u PI_SUBAGENT_EXTRA_AGENT_DIRS -u PI_SUBAGENT_PARENT_SESSION npm run typecheck
env -u PI_SUBAGENT_EXTRA_AGENT_DIRS -u PI_SUBAGENT_PARENT_SESSION npm run test:all
```

All unit and integration tests passed; the existing real-Pi E2E suite reported its normal environment-dependent skip (`pi runtime packages not available`) and the command exited successfully. The two `PI_SUBAGENT_*` variables must be cleared because the parent workflow session otherwise injects project agents into upstream's hermetic builtin-agent tests.

## Scope retained

- E17 opens/reuses visible epic panes and reports ready work only.
- It does not dispatch `pi-workflow.dev`, `pi-workflow.reviewer`, or `pi-workflow.final-reviewer`.
- It does not call `workflowScript`, `worktree:true`, or managed task-worktree fanout.
- SPIKE-4 therefore remains pending and disabled.
- Worktree/branch removal is not part of `/wf close`; the human retains them for inspection and later integration.
