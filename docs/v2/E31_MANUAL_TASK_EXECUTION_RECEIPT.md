# E31 Manual Task Execution Receipt

Status: **PASS**
Epic: `workflow-agent-c2b.33`
Branch: `wf/e31-manual-task-execution`
Validated runtime tuple:

- Pi `0.84.1`
- Herdr `0.8.0`
- pi-subagents exact commit `70a141cb32279659c2ea2682f6f0063b085cfa2d`
- `pi-subagents/project-panes` API v1
- public structured delegation event contract from `pi-subagents/delegation`

## Delivered behavior

E31 extends the E17 visible pane lifecycle with explicit, single-task execution:

```text
/wf build <epicId...>
/wf verify <safe test/lint/build command>
/wf next <taskId>
/wf review <taskId>
/wf status [epicId...]
/wf close <epicId...>
```

The execution rules are:

1. `build` opens/reuses one visible project-owned epic pane and never launches a role.
2. The human accepts Pi's Trust prompt and configures a safe per-epic verification command in the pane.
3. `next` accepts exactly one ready child assigned to `pi-workflow.dev`, acquires the external single-run CAS, transitions the pre-assigned Beads role in one update, and emits exactly one public structured foreground delegation request.
4. The V2 dev contract proves canonical cwd/HEAD before its first write and forbids staging, committing, reset, clean, checkout, restore, stash, merge, rebase, cherry-pick, `git am`, and equivalent Git mutations. Legacy V1 `/execute` retains its existing self-commit contract when the V2 marker is absent.
5. A successful dev response is captured using an isolated `GIT_INDEX_FILE`. The capture includes tracked, untracked, deletion, and binary changes while excluding controller-owned `.pi-subagents` artifacts. The real index must still match the baseline tree.
6. Only after the full-index binary patch and hashes are durable does workflow restore the baseline, remove only the captured untracked paths, and execute:

   ```bash
   git apply --check <patch>
   git apply --index <patch>
   git diff --cached --check
   git commit -m "wf task <taskId> (run=<runId>)"
   ```

7. If capture itself fails, workflow does not reset or clean the dev workspace and records `partial-cleanup`. Once capture is durable, any apply/check/commit failure records `integration-failed` while preserving the patch/capture manifest **and the exact current real index/worktree state** for human inspection; it never performs a second failure-path reset/clean or automatic retry.
8. The integration manifest binds epic, task, dev run, baseline, patch path/hash, changed paths, dev result path/hash, commit, and commit message. The task is then reopened as ready for `pi-workflow.reviewer`.
9. `review` emits one structured foreground reviewer request bound to that exact manifest and commit. A post-review integrity gate rechecks HEAD, index/worktree, manifest, patch, and dev-result hashes before any Beads close. Only `verdict=pass` closes the task; fail reassigns it to dev without automatically starting another run.
10. No command automatically starts the next task, resumes a run, retries a role, fans out, or uses managed task worktrees.
11. `status` exposes the latest external run state and response receipt. `close` checks the run registry before the public pane idle gate; `running`, `paused`, `awaiting-integration`, `partial-cleanup`, and `integration-failed` all block close.

## Durable artifact layout

Artifacts live outside the epic worktree:

```text
<wf-base>/.pi-workflow-runtime/<epicId>/
  config.json
  active.json
  runs/<runId>/
    request.json
    started.json
    updates.json
    response.json
    usage.json
    result.json
    capture.json
    task.patch
    integration.json
```

State writes use an exclusive lock, owner token, immutable run provenance, monotonic revision CAS, atomic temp-file rename, and symlink/canonical-layout checks. Interrupted or uncertain runs remain visible as blocking receipts instead of being silently reset.

## Real disposable runtime smoke

Command:

```bash
cd /Users/wiizardchen/ghq/github.com/wiizard-chen/workflow-agent-e17-visible-panes
env -u PI_SUBAGENT_EXTRA_AGENT_DIRS -u PI_SUBAGENT_PARENT_SESSION npm run smoke:e31-runtime
```

Observed receipt:

- disposable Git + Beads repository created;
- epic and two ready dev tasks created;
- deterministic external `epic/<epicId>` worktree created;
- visible project pane opened with no startup role/message;
- `Trust project folder?` observed and explicitly accepted;
- `/wf verify npm test` persisted in the external epic runtime;
- `/wf next <task>` started one visible foreground `pi-workflow.dev` run;
- an attempted `/wf close <epic>` during the run was rejected by the external run guard **before** public idle close;
- dev returned a structured no-commit result;
- tracked and untracked changes were captured, restored, staged through `git apply --index`, checked, and committed;
- integration commit parent equaled the recorded baseline and message equaled the task/run-bound format;
- `npm test` passed after integration and the pane root was clean except controller-owned `.pi-subagents`;
- task became `open` and assigned to `pi-workflow.reviewer`;
- sentinel ready task remained untouched, proving no automatic next;
- `/wf review <task>` started one foreground reviewer and returned pass;
- reviewed task closed; sentinel task remained open;
- `/wf status` reported the terminal review run plus child run/model/turn receipt;
- public `requireIdle:true` pane close succeeded;
- pane binding and Herdr pane were removed while the epic worktree remained until explicit smoke cleanup;
- disposable pane, worktree, branch, repository, and external runtime artifacts were all removed.

Runtime sample:

```text
dev run:     ad4dccf1-e846-40f7-8105-9815aea49b01
child run:   aed59567
base:        3779852a085f699176e5d8fad48994d42ca148b5
commit:      705aaa869b11a8e68f647345a6557328b5d2864a
review run:  1fa579ca-c8fa-48da-97ee-894bde466c48
review child:35bd2d30
```

These identifiers belonged to a disposed test repository and are evidence only.

## Deterministic validation

The E31 suites cover:

- package autoload/provenance and duplicate source forms;
- owned pane context and symlink-safe external run state;
- V2 dev/reviewer marker contracts while preserving V1 behavior;
- public delegation exact loader, one-request transport, strict request/owner/node correlation, cancellation, timeout, and listener cleanup;
- wrong pane/task/status/assignee/readiness and duplicate run rejection;
- completed, interrupted, invalid, and Beads-failure receipts;
- tracked, untracked, deletion/binary patch capture;
- inherited `GIT_*` sanitization and real-index protection;
- HEAD drift, staged-index drift, unsafe paths, capture failure, apply failure, and cleanup behavior;
- integration manifest and post-review integrity binding;
- active/partial close guards and terminal close allowance;
- latest run/response visibility in `/wf status`;
- E17 and V1 regression compatibility.

## Deliberately not enabled

- `workflowScript`
- `worktree:true` task execution
- fanout or parallel writers
- automatic next/resume/retry
- scheduler/daemon/background queue
- automatic main/protected-branch merge or push

SPIKE-4 remains pending. E31 continues to execute one foreground role in the owned epic pane root.
