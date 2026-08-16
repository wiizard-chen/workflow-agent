# CLAUDE

Short orientation for `v2-lite-dsh`.

- Run the doctor before coding: `bash scripts/v2lite-dsh-requirements.sh`.
- DSH deterministic tests: `npm run test:dsh`.
- Shell build: `npm run shell:build`.
- Profile sync: `npm run sync:profiles`.
- Do not edit files under `~/.dsh/profiles` directly; edit `profile/` in this repo and re-sync.
- Beads state is authoritative; do not bypass `wf_bd_query`/`wf_bd_task` inside lane sessions.
- Keep V2-lite-DSH clean: do not reintroduce V1 `extensions/`/`skills/`, pi-line E17/E31/E40/E41 assets, or full-V2 `workflowd`/`v2-*` packages.
