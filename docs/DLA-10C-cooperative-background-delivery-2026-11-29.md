# DLA-10C — Cooperative background delivery

**Date completed:** 2026-11-29  
**PR:** [#147 — sync account handoff reliability](https://github.com/NexusOrg01/Spaced-Repetition-Tracker/pull/147)  
**Branch:** `fix/sync-account-handoff-reliability`  
**Preview:** https://deploy-preview-147--nexussrt.netlify.app  
**Implementation validation commit:** `9392877117426d3c4de7a9c57ad81e7e399fd0eb`  
**Status:** **DLA-10C implementation and core automated validation complete.** PR remains open/draft/unmerged. No production changes.

## Scope

Integrate the DLA-10B durable workspace-operation outbox into the existing account-scoped snapshot/Delta sync lifecycle and make scheduled delivery cooperative with foreground work. Reuse existing startup/save/reconnect scheduling, bounded retry/backoff, abort scopes, session epochs and same-epoch upload coalescing. No separate sync worker is introduced.

## Delivered

1. **Proof-bound durable acknowledgement.** Added an atomic IndexedDB acknowledgement transaction for DLA-10B operation envelopes. It validates the active owner and entity generation, operation/dependency lineage, immutable operation revision, current workspace storage revision, latest operation ID/hash/sequence and delivery proof. Snapshot acknowledgement requires exact local/remote snapshot equality. Delta acknowledgement requires a current cursor, matching generation/revisions and a drained Delta outbox. Newer edits, owner changes and stale remote state leave operations pending.
2. **Snapshot/Delta integration.** The compatibility snapshot and baseline paths acknowledge only after successful cloud read-back. Normal Delta and post-recovery Delta paths acknowledge only after projection readiness, cursor and outbox verification. The legacy snapshot queue remains supported.
3. **Revision and migration fencing.** Durable operation envelopes retain their original save revision. Entity manifests record the compatibility snapshot revision. Delta delivery waits for entity projection work to settle; acknowledgement rechecks the current workspace row atomically. Legacy records are accepted only through explicit verified compatibility proof.
4. **Cooperative work.** Added bounded asynchronous Delta reconstruction that yields between operation groups, enforces group/change/byte budgets and checks cancellation. Existing synchronous reconstruction remains available. Delta catch-up also yields between bounded rounds.
5. **Idle-time scheduling.** Delayed background uploads use `requestIdleCallback` with an 1.8-second timeout when supported, otherwise a zero-delay timer. The callback revalidates online status, readiness, owner and session epoch before upload. Retry dispatch returns through the same scheduler; same-epoch upload coalescing remains in place.
6. **Lifecycle resumption.** Startup/save, online, focus, pageshow and returning to a visible tab reuse the existing sync coordinator. Local save commits and navigation do not await remote delivery.
7. **Safe observability.** Registered the bounded `workspace-operations-acknowledged` diagnostic event. Only delivery mode and counters/revision numbers are allowed; owner identifiers, operation identifiers, hashes and email are excluded.

## Validation evidence

**GitHub Actions — Validate curriculum catalogue: PASS**  
Run: [46238196994](https://github.com/NexusOrg01/Spaced-Repetition-Tracker/actions/runs/46238196994)

All 16 validation steps passed, including the final backup/restore/account-switch/data-safety step. Relevant passing evidence from the final job:

- Phase 3.5 diagnostics allowlist, privacy and operational-summary tests.
- DLA-10A architecture contract, migration guards, catalogue and inline JavaScript validation.
- Nexus IndexedDB storage tests: durable reload, atomic batches, recovery restart/locking, cursor receipt atomicity and account-handoff isolation.
- DLA-10B durable-save matrix: topic edits, review/history, Study Hub, imports, Undo, reset, bulk updates/deletes and snapshot/outbox binding.
- Cloud sync runtime: offline recovery, account isolation, auto-merge, ambiguous-write repair, revision races, network-drop recovery, account handoff and large-workspace recovery.
- 77,144-topic merge/equality/planner/analytics tests, cooperative yields and cancellation.
- Cloud chunk-storage tests including 27 MB chunking, interrupted-upload recovery, owner isolation and legacy compatibility.
- Workspace account-isolation, data-safety wiring and Undo durable-save notification lifecycle tests.

**Preview checks:** Cloudflare Pages and Vercel Preview checks passed on the implementation-validation commit. The PR preview remains isolated from production.

**Extended authenticated lifecycle — still running on the latest PR head**  
Run: [46238196859](https://github.com/NexusOrg01/Spaced-Repetition-Tracker/actions/runs/46238196859)

The DLA-09 outbox-preservation gate, disposable local Supabase preparation and local migrations have passed. DLA-02/DLA-03 authenticated RPC and snapshot integrity checks were in progress at the time of this audit update; later A1/A2/B browser and 26.9 MB two-client lifecycle/cleanup steps are not recorded as passed here. This extended Phase 3.4 integration run is tracked separately from the completed DLA-10C core validation.

## Operational boundary and remaining verification

- No production deployment, production Supabase migration or production data mutation was performed.
- No PR merge was performed; PR #147 remains open and draft.
- F-Droid APK build was skipped by workflow conditions; no APK was built as part of DLA-10C.
- Physical-device/background-resume checks remain separate. JavaScript cannot execute after the app/browser has fully closed; durable operations resume at the next supported startup or connectivity event.
- Extended authenticated two-client lifecycle CI is still running as noted above.

