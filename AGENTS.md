# AGENTS

Repo: `v2-lite-dsh` — V2-lite 的 DSH 运行线 monorepo。

## Hard rules

- Branch of record: `v2-lite-DSH`. Do not mix full-V2 governance into this repo.
- `bd` is the task/status authority. DSH lane tools must mutate it only through `wf_bd_query` / `wf_bd_task`.
- The lane runner (`scripts/dsh-lane.mjs`) and controlled tools are deterministic. Do not advance revision phases with raw `git`/`bd` from bash.
- Do not auto merge/push/close/release. Human approval is explicit.
- Profile changes are not active until `npm run sync:profiles`.

## Quick verification

```bash
npm run doctor
npm run test:dsh
npm run shell:build
```

## Layout

- `apps/bead-me-up-scotty/`: 3002 shell fork.
- `packages/dsh-workflow-tools/`: DSH wf_* tools + revision kernel.
- `packages/dsh-lane-web/`: 3080 deep-link/lane-launch plugin.
- `profile/`: web/workflow profile manifests and `wf-lane` preset.
- `scripts/dsh-lane.mjs`: deterministic runner.
- `docs/v2/DSH_*.md`: receipts and design notes.
