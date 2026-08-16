# V2-lite-DSH Pure Project Receipt

> **Epic:** `workflow-agent-c2b-40`
> **Status:** cleanup execution complete; Beads epic `in_progress` and eligible for close, awaiting explicit Human close.
> **Branch:** `v2-lite-DSH`
> **Cleanup baseline:** `e13dba9`
> **Final code HEAD before this receipt:** `297c37f`

## 1. Result

The `v2-lite-DSH` branch now contains only the V2-lite-DSH runtime surface:

- `apps/bead-me-up-scotty/` — 3002 shell fork
- `packages/dsh-workflow-tools/` + `packages/dsh-lane-web/`
- `profile/web/` + `profile/workflow/`
- DSH lane/runner/session/profile scripts
- 8 DSH deterministic test files
- 13 `docs/v2/DSH_*.md` receipts/design docs
- `.workflow/workflow-agent-c2b.36/`, `.38.5/`, `.40/`
- `.beads/`, `lane-config.json`, root monorepo manifest

The V1 `pi-workflow` extension surface, pi/Herdr line E17/E31/E40/E41 assets, and full-V2 `workflowd`/`workflow-worker`/`v2-*` platform assets are removed from this branch only. They remain recoverable from git history and other branches/worktrees.

## 2. Deletion evidence

Frozen manifest: `docs/v2/V2LITE_DSH_CLEANUP_MANIFEST.md`

| Batch | Commit | Files removed |
|---|---|---|
| task 2 V1/pi-line assets | `4ca5c95` | 110 |
| task 3 full-V2 platform assets | `66d2c07` | 225 |
| task 4 pi-line V2-Lite E17/E31/E40/E41 assets | `ceb06d4` | 29 |
| lockfile prune | `297c37f` | 64 lock lines |

Manifest total at baseline `e13dba9`: 601 tracked files, KEEP 237, DELETE 364.
Tracked files after cleanup (before this receipt): 238 = 237 manifest KEEP + `V2LITE_DSH_CLEANUP_MANIFEST.md`.

## 3. Gate evidence

### doctor

```text
bash scripts/v2lite-dsh-requirements.sh
exit=0
```

- 3002 listening: PID 20958
- 3080 listening: PID 63385
- dsh `0.1.0-rc.6`, bd `1.1.0`, node `24.15.0`, npm `11.12.1`
- 1 warning only: node below Next devEngines recommendation `>=26.4` (non-blocking, onFail=warn)

### DSH deterministic tests

```text
npm run test:dsh
tests 26
pass 26
fail 0
```

### Profile sync + dump-config

```text
npm run sync:profiles
workflow profile: synced
web profile: synced
wf-lane preset: synced
plugin load checks: PASS
dsh --profile web --dump-config: PASS
```

### 3002 shell build

```text
npm run shell:build
exit=0
```

Next.js production build completed. Two non-blocking warnings recorded:

1. `EBADDEVENGINES`: node 24.15 < devEngines recommendation 26.4 (`onFail: warn`).
2. Next inferred monorepo root from multiple lockfiles and emitted an NFT trace warning from `next.config.ts` → `lib/showcase/generate.ts` → publish route. Build output is valid; this is an existing shell-internal tracing warning, not a cleanup regression.

## 4. Close guard

- Working tree clean before receipt commit.
- Branch remains `v2-lite-DSH`.
- No merge into any other branch.
- No Beads database purge; all cleanup is forward-only delete commits.
- Push to `origin/v2-lite-DSH` is explicitly requested by Human Governor and is performed after this receipt commit.
- Beads epic `workflow-agent-c2b-40` remains `in_progress` with 6/6 children closed and is eligible for close; final close is an explicit Human action.
