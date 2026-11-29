# DLA-10C — Cooperative background delivery audit

**Date:** 2026-11-29  
**PR:** [#147 — sync account handoff reliability](https://github.com/NexusOrg01/Spaced-Repetition-Tracker/pull/147)  
**Branch:** `fix/sync-account-handoff-reliability`  
**Preview:** https://deploy-preview-147--nexussrt.netlify.app  
**Status:** Implementation committed to the PR branch; automated CI verification pending. No merge or production changes.

## Scope

DLA-10C integrates the DLA-10B durable workspace-operation outbox with the existing owner-scoped snapshot/Delta sync coordinator. It reuses the existing startup/save/reconnect scheduler, exponential retry/backoff, abort scopes, session epochs, and same-epoch upload promise coalescing. It does not add a second sync worker or claim that JavaScript executes after the app/browser is closed.

## Implementation

1. **Durable acknowledgement.** Added an atomic IndexedDB acknowledgement transaction for the DLA-10B outbox. It checks the active owner, generation, dependency lineage, current workspace revision, latest operation ID/hash/sequence, and verified delivery proof before marking rows acknowledged. Delta acknowledgement additionally requires the current cursor and a drained Delta outbox; snapshot acknowledgement requires exact remote read-back.
2. **Revision fencing.** Each new workspace-operation envelope records its storage revision. Entity manifests record the source compatibility-snapshot revision. This covers metadata-only saves that do not advance the entity-record revision and prevents an older acknowledgement from clearing a later save.
3. **Cooperative reconstruction.** Added a bounded-group asynchronous reconstruction path that yields between groups and checks cancellation. The existing synchronous helper remains available. Delta catch-up rounds also yield between batches.
4. **Compatibility handling.** The snapshot path can inspect pending operation envelopes even when the entity projection is stale, but acknowledgement still requires exact remote/local snapshot equality and the latest storage revision. The legacy offline snapshot queue remains intact.
5. **Foreground priority.** Delayed local-save sync now dispatches through `requestIdleCallback` with a bounded timeout when supported, otherwise a zero-delay timer. Each dispatch revalidates owner and session epoch. Exponential retry returns through the same idle scheduler.
6. **Failure behavior.** Unverified, stale, conflicting, or owner-mismatched work remains pending and uses the existing retry path. Local saves and view navigation do not await the background upload promise.

## Validation added

- A durable operation cannot be acknowledged without verified remote-delivery proof.
- A stale workspace storage revision cannot acknowledge a newer operation.
- A verified snapshot atomically acknowledges the latest matching operation and removes it from the pending read path.
- Cooperative reconstruction is checked against the original deterministic reconstruction and verifies yields between one-group batches.
- Cloud runtime source assertions cover idle scheduling, bounded timeout, epoch/owner fencing, projection barriers, and durable-outbox acknowledgement.
- Existing coalescing, account-isolation, snapshot-compatibility, Delta read-back, recovery, and large-workspace regression suites remain in the CI matrix.

## Operational boundary

The PR branch and its preview are the only targets. No merge, production deployment, production Supabase migration, or physical-device verification is included. A fully closed app/browser cannot run JavaScript; persisted operations resume on the next supported app start or connectivity event.
