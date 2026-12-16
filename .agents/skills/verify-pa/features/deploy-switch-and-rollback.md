# Deploy switch and rollback

When deploying a new PA release to the Linux host, `deploy-release.mjs` waits on `/var/lib/pa/qq-service/status.json` readiness rather than log strings like `"QQ Gateway READY"`, refuses to mask missing staged directories (`exit 3` without rolling back), and automatically invokes `runRollback` when post-switch readiness times out or `sync-and-check` fails.

## Sub-features

- `deploy-switch-status-json`: `buildRemoteSwitchScript` polls `qq-service/status.json` for valid ready states (`ready_waiting_for_mention`, etc.) and excludes `"QQ Gateway READY"`.
- `deploy-missing-stage-guard`: Missing `/opt/pa/releases/<sha>` or `dist/qq-cli.js` fails with `staged_release_missing` (`exit 3`) and does not trigger `runRollback`.
- `deploy-ready-timeout-rollback`: Switch failure with `pa_service_did_not_become_ready` triggers `runRollback` and skips `runCheck`.
- `deploy-post-check-rollback`: Non-zero exit from `sync-and-check` triggers `runRollback`.

## How to get to it (user POV)

- Operators run `node scripts/ops/deploy-release.mjs --dry-run` to inspect generated switch/rollback scripts or `node scripts/ops/deploy-release.mjs --sha <40-hex>` to deploy a CI release over SSH.

## Driving it with verify-pa

Preconditions: `RUN_DIR` is allocated outside the repository and `doctor --run-dir "$RUN_DIR"` reports `"ok": true`.

- **Drive the deploy switch and rollback scenario**: Run `node .agents/skills/verify-pa/scripts/verify-pa.mjs drive deploy-switch-and-rollback --run-dir "$RUN_DIR"` — imports `buildRemoteSwitchScript` and `executeSwitchAndVerify` from `scripts/ops/deploy-release.mjs`, verifies script contents (excluding `"QQ Gateway READY"`, containing `exit 3` and `pa_service_did_not_become_ready`), executes 4 controlled callback scenarios (missing stage dir, ready wait timeout, `sync-and-check` failure, clean success), and writes `$RUN_DIR/artifacts/deploy-switch-and-rollback.json` with exit code `0`.

## Gotchas

- Offline verification uses controlled JS callbacks for `runSwitch`, `runCheck`, and `runRollback`; never invoke `executeLiveDeploy` or real `ssh` / `gh` commands in `verify-pa`.
- Live Linux `systemd` permissions (such as reading `0o600` `status.json` or running `sudo systemctl`) are not exercised by this local callback harness and require separate authorized server inspection.
