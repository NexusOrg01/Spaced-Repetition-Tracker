/* Nexus durable browser storage. IndexedDB is authoritative; localStorage remains a compatibility mirror. */
(function(root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.NexusStorage = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function(root) {
  'use strict';

  const DB_NAME = 'nexus-workspace-v1';
  const DB_VERSION = 1;
  const RECORDS = 'records';
  const META = 'meta';
  const WORKSPACES = 'workspaces';
  const TRACKER_KEY = 'recall.study.tracker.v1';
  const FEATURE_KEY = 'recall.study.features.v1';
  const OWNER_KEY = 'nexus.cloud.last-user-id';
  const OFFLINE_QUEUE_KEY = 'nexus.cloud.offline-outbox.v1';
  const MAX_PENDING_WORKSPACE_OPERATIONS = 100;
  const ENTITY_REVISION_PREFIX = 'nexus.workspace.entity-revision:';
  const FALLBACK_JOURNAL_KEY = 'nexus.storage.internal.fallback-journal.v1';
  const DIAGNOSTIC_KEY = 'nexus.syncdiag.session.v1';
  const APP_KEY = /^(?:recall\.|nexus\.|alSrsTrackerV2$|alTrackerData$|alHistoryLog$)/;
  const INTERNAL_KEY = /^nexus\.storage\.internal\./;
  // Session diagnostics are ephemeral telemetry, not workspace state. Keep them
  // in native localStorage so recording a recovery event cannot enqueue a managed
  // write that blocks the recovery operation currently trying to emit that event.
  const isManagedKey = key => typeof key === 'string' && APP_KEY.test(key) &&
    !INTERNAL_KEY.test(key) && key !== DIAGNOSTIC_KEY;
  const timestamp = () => new Date().toISOString();
  const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);

  let nativeStorage = null;
  let originalDescriptor = null;
  let facade = null;
  let facadeInstalled = false;
  let enabled = false;
  let database = null;
  let startupError = null;
  let lastError = null;
  let mirrorError = null;
  let entityHydrationMode = 'not-started';
  let entityHydrationError = null;
  let revision = 0;
  // The account owner exposed to the app must represent a completed IndexedDB commit,
  // not an optimistic value staged in the compatibility cache.
  let committedOwnerId = null;
  let writeSequence = 0;
  let serial = Promise.resolve();
  let bootPromise = null;
  const cache = new Map();
  const knownKeys = new Set();
  const pending = new Map();

  function safeError(error, fallback) {
    return error && typeof error.message === 'string' && error.message
      ? error.message.slice(0, 500)
      : fallback;
  }

  function nativeKeys() {
    const keys = [];
    if (!nativeStorage) return keys;
    try {
      for (let i = 0; i < nativeStorage.length; i++) {
        const key = nativeStorage.key(i);
        if (key !== null) keys.push(String(key));
      }
    } catch (_) {}
    return keys;
  }

  function nativeEntries() {
    const entries = [];
    for (const key of nativeKeys()) {
      if (!isManagedKey(key)) continue;
      try {
        const value = nativeStorage.getItem(key);
        if (value !== null) entries.push({ key, value: String(value) });
      } catch (_) {}
    }
    return entries;
  }

  function valueHash(value) {
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  function readFallbackJournal() {
    if (!nativeStorage) return { schemaVersion: 1, entries: {} };
    const raw = nativeStorage.getItem(FALLBACK_JOURNAL_KEY);
    if (raw === null) return { schemaVersion: 1, entries: {} };
    let parsed;
    try { parsed = JSON.parse(raw); } catch (_) {
      throw new Error('The browser-storage recovery journal is unreadable. Keep this device data intact and export a backup before continuing.');
    }
    if (!parsed || parsed.schemaVersion !== 1 || !parsed.entries ||
        typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
      throw new Error('The browser-storage recovery journal has an unsupported format. Keep this device data intact.');
    }
    for (const [key, entry] of Object.entries(parsed.entries)) {
      if (!isManagedKey(key) || !entry || typeof entry !== 'object' ||
          typeof entry.deleted !== 'boolean' ||
          (!entry.deleted && (typeof entry.hash !== 'string' || !/^[0-9a-f]{8}$/.test(entry.hash)))) {
        throw new Error('The browser-storage recovery journal contains an invalid entry. Keep this device data intact.');
      }
    }
    return parsed;
  }

  function writeFallbackJournal(journal) {
    if (!nativeStorage) throw new Error('Browser storage is unavailable.');
    const entries = journal && journal.entries ? journal.entries : {};
    if (!Object.keys(entries).length) {
      nativeStorage.removeItem(FALLBACK_JOURNAL_KEY);
      return;
    }
    nativeStorage.setItem(FALLBACK_JOURNAL_KEY, JSON.stringify({ schemaVersion: 1, entries }));
  }

  function fallbackAtomicWrite(entries) {
    if (!nativeStorage) throw new Error('Browser storage is unavailable.');
    const ownerEntry = entries.find(entry => entry && entry.key === OWNER_KEY);
    const currentOwner = nativeStorage.getItem(OWNER_KEY) || null;
    if (ownerEntry && ownerEntry.value !== null && ownerEntry.value !== currentOwner &&
        (!entries.some(entry => entry.key === TRACKER_KEY) ||
         !entries.some(entry => entry.key === FEATURE_KEY))) {
      throw new Error('Changing the active account requires the tracker and Study Hub workspaces in the same atomic transaction.');
    }
    if (!entries.every(entry => isManagedKey(entry.key))) return nativeAtomicWrite(entries);
    const previousJournal = nativeStorage.getItem(FALLBACK_JOURNAL_KEY);
    const journal = readFallbackJournal();
    for (const entry of entries) {
      journal.entries[entry.key] = entry.value === null
        ? { deleted: true, updatedAt: timestamp() }
        : { deleted: false, hash: valueHash(entry.value), updatedAt: timestamp() };
    }
    // Write the intent first. If the tab closes between the journal and the value
    // update, the checksum prevents a stale value from being mistaken for the new one.
    writeFallbackJournal(journal);
    try {
      return nativeAtomicWrite(entries);
    } catch (error) {
      // If rollback was complete, restore the old journal. If native rollback was
      // incomplete, retain it so the next successful IndexedDB open can reconcile
      // whichever values were actually committed to browser storage.
      if (error.rollbackSucceeded !== false) {
        try {
          if (previousJournal === null) nativeStorage.removeItem(FALLBACK_JOURNAL_KEY);
          else nativeStorage.setItem(FALLBACK_JOURNAL_KEY, previousJournal);
        } catch (_) {}
      }
      throw error;
    }
  }

  function nativeAtomicWrite(entries) {
    if (!nativeStorage) throw new Error('Browser storage is unavailable.');
    const seen = new Set();
    const normalized = entries.map(entry => {
      if (!entry || typeof entry.key !== 'string' ||
          !(typeof entry.value === 'string' || entry.value === null) || seen.has(entry.key)) {
        throw new Error('Invalid Nexus storage transaction.');
      }
      seen.add(entry.key);
      return { key: entry.key, value: entry.value };
    });
    const before = normalized.map(entry => ({ key: entry.key, value: nativeStorage.getItem(entry.key) }));
    let attempted = -1;
    try {
      for (let i = 0; i < normalized.length; i++) {
        attempted = i;
        const entry = normalized[i];
        if (entry.value === null) nativeStorage.removeItem(entry.key);
        else nativeStorage.setItem(entry.key, entry.value);
      }
      return true;
    } catch (cause) {
      const rollbackErrors = [];
      for (let i = attempted; i >= 0; i--) {
        try {
          if (before[i].value === null) nativeStorage.removeItem(before[i].key);
          else nativeStorage.setItem(before[i].key, before[i].value);
        } catch (error) {
          rollbackErrors.push(error);
        }
      }
      const error = new Error('Could not save the complete storage change. ' +
        (rollbackErrors.length
          ? 'Automatic rollback was incomplete. Keep Nexus open and export a backup.'
          : 'Previous browser values were restored.'));
      error.cause = cause;
      error.rollbackSucceeded = rollbackErrors.length === 0;
      throw error;
    }
  }

  function transaction(storeNames, mode, configure, onTiming, onFailure) {
    const startedAt=Date.now();
    let timingReported=false;
    const reportTiming=outcome=>{
      if(timingReported||typeof onTiming!=='function')return;
      timingReported=true;
      try{onTiming({durationMs:Math.max(0,Date.now()-startedAt),outcome});}catch(_){}
    };
    const reportFailure=(error,outcome)=>{
      if(typeof onFailure!=='function')return;
      const code=error&&error.code;
      const errorName=typeof(error&&error.name)==='string'&&
        /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)?error.name:'Error';
      const errorCodeString=typeof code==='string'&&
        /^[A-Z][A-Z0-9_]{0,63}$/.test(code)?code:null;
      const errorDomExceptionCode=Number.isSafeInteger(code)&&code>=0?code:null;
      try{onFailure({outcome,errorName,errorCodeString,errorDomExceptionCode});}catch(_){}
    };
    return new Promise((resolve, reject) => {
      if (!database) {
        const error=new Error('IndexedDB is not open.');
        reportTiming('error');
        reportFailure(error,'unavailable');
        reject(error);
        return;
      }
      let tx;
      try {
        tx = database.transaction(storeNames, mode);
      } catch (error) {
        reportTiming('error');
        reportFailure(error,'create');
        reject(error);
        return;
      }
      let value;
      let settled = false;
      const finishError = (error,outcome='error') => {
        if (settled) return;
        settled = true;
        const failure=error||new Error('IndexedDB transaction failed.');
        reportFailure(failure,outcome);
        reject(failure);
      };
      tx.oncomplete = () => {
        reportTiming('complete');
        if (settled) return;
        settled = true;
        resolve(value);
      };
      tx.onerror = () => {
        reportTiming('error');
        finishError(tx.error,'error');
      };
      tx.onabort = () => {
        reportTiming('abort');
        finishError(tx.error || new Error('IndexedDB transaction was aborted.'),'abort');
      };
      try {
        configure(tx, next => { value = next; });
      } catch (error) {
        try { tx.abort(); } catch (_) {}
        reportTiming('error');
        finishError(error,'configure-error');
      }
    });
  }

  function recordProjectionTransaction(metrics,event){
    if(!metrics||!event)return;
    const duration=Number(event.durationMs);
    if(Number.isSafeInteger(duration)&&duration>=0)
      metrics.transactionWaitDurationMs+=duration;
    metrics.transactionCount++;
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      let request;
      try {
        request = root.indexedDB.open(DB_NAME, DB_VERSION);
      } catch (error) {
        reject(error);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(RECORDS)) db.createObjectStore(RECORDS, { keyPath: 'key' });
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'key' });
        // Reserved stores keep the first database version ready for the planned
        // owner-scoped workspace/outbox migration without mixing it into this release.
        if (!db.objectStoreNames.contains('workspaces')) db.createObjectStore('workspaces', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('syncMeta')) db.createObjectStore('syncMeta', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('conflicts')) db.createObjectStore('conflicts', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('migrationMeta')) db.createObjectStore('migrationMeta', { keyPath: 'key' });
      };
      request.onerror = () => reject(request.error || new Error('Could not open IndexedDB.'));
      request.onblocked = () => reject(new Error('IndexedDB upgrade is blocked by another Nexus tab. Close the other Nexus tab and reload.'));
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          try { db.close(); } catch (_) {}
          if (database === db) {
            enabled = false;
            database = null;
            reportFailure(new Error('Nexus storage was upgraded in another tab. Reload this tab before continuing.'));
          }
        };
        resolve(db);
      };
    });
  }

  function readMeta(key) {
    return transaction([META], 'readonly', (tx, set) => {
      const request = tx.objectStore(META).get(key);
      request.onsuccess = () => set(request.result || null);
    });
  }

  async function migrateLegacyValues() {
    const marker = await readMeta('initialized');
    const alreadyInitialized = !!(marker && marker.value === true);
    const legacy = nativeEntries();
    const nativeByKey = new Map(legacy.map(entry => [entry.key, entry.value]));
    const journal = readFallbackJournal();
    const reconciledFallbackEntries = [];
    for (const [key, entry] of Object.entries(journal.entries)) {
      const currentNativeValue = nativeByKey.has(key) ? nativeByKey.get(key) : null;
      if (entry.deleted) {
        // The native delete must have completed before a tombstone can supersede
        // the old durable value. If rollback restored the value, ignore this intent.
        if (currentNativeValue === null) reconciledFallbackEntries.push({ key, value: null });
      } else if (currentNativeValue !== null && valueHash(currentNativeValue) === entry.hash) {
        // A checksum confirms the fallback value actually reached browser storage.
        reconciledFallbackEntries.push({ key, value: currentNativeValue });
      }
    }

    await transaction([RECORDS, META], 'readwrite', (tx, set) => {
      const records = tx.objectStore(RECORDS);
      const meta = tx.objectStore(META);
      const existingRequest = records.getAll();
      existingRequest.onsuccess = () => {
        const existing = new Set((existingRequest.result || []).map(row => row && row.key).filter(Boolean));
        if (!alreadyInitialized) {
          for (const entry of legacy) {
            // Never replace a record already written to IndexedDB during a
            // fresh/interrupted migration; only seed absent records from legacy.
            if (!existing.has(entry.key)) {
              records.put({ key: entry.key, value: entry.value, deleted: false, revision: 0, updatedAt: timestamp() });
            }
          }
        }
        // A journaled browser-storage fallback is newer than the durable record
        // only when its checksum/delete state agrees with the current native store.
        for (const entry of reconciledFallbackEntries) {
          records.put({
            key: entry.key,
            value: entry.value,
            deleted: entry.value === null,
            revision: 0,
            updatedAt: timestamp()
          });
        }
        if (!alreadyInitialized) meta.put({ key: 'initialized', value: true, updatedAt: timestamp() });
        const revRequest = meta.get('lastCommittedRevision');
        revRequest.onsuccess = () => {
          if (!revRequest.result) meta.put({ key: 'lastCommittedRevision', value: 0, updatedAt: timestamp() });
          set(true);
        };
      };
    });
  }

  function readSnapshot() {
    return transaction([RECORDS, META], 'readonly', (tx, set) => {
      const recordRequest = tx.objectStore(RECORDS).getAll();
      const revisionRequest = tx.objectStore(META).get('lastCommittedRevision');
      let rows = null;
      let rev = null;
      const complete = () => {
        if (rows === null || rev === null) return;
        set({ rows, revision: rev && Number.isSafeInteger(Number(rev.value)) ? Number(rev.value) : 0 });
      };
      recordRequest.onsuccess = () => { rows = recordRequest.result || []; complete(); };
      revisionRequest.onsuccess = () => { rev = revisionRequest.result || { value: 0 }; complete(); };
    });
  }

  function workspaceKey(ownerId) {
    return ownerId ? 'user:' + String(ownerId) : 'guest';
  }

  function getWorkspaceEntityRevisionKey(ownerId) {
    const owner=String(ownerId||'').trim();
    if(!owner||owner.length>512)return '';
    return ENTITY_REVISION_PREFIX+encodeURIComponent(owner);
  }

  function rowValue(row) {
    return row && row.deleted !== true && typeof row.value === 'string' ? row.value : null;
  }

  // Compare JSON values without treating object-key order as a data change.
  // Arrays remain order-sensitive; this is used only after parsing durable snapshots.
  function sameJsonValue(left,right) {
    const pending=[[left,right]];
    while(pending.length){
      const pair=pending.pop(),a=pair[0],b=pair[1];
      if(a===b)continue;
      if(a===null||b===null||typeof a!=='object'||typeof b!=='object')return false;
      const aArray=Array.isArray(a),bArray=Array.isArray(b);
      if(aArray!==bArray)return false;
      if(aArray){
        if(a.length!==b.length)return false;
        for(let index=0;index<a.length;index++)pending.push([a[index],b[index]]);
        continue;
      }
      const keys=Object.keys(a);
      if(keys.length!==Object.keys(b).length)return false;
      for(const key of keys){
        if(!Object.prototype.hasOwnProperty.call(b,key))return false;
        pending.push([a[key],b[key]]);
      }
    }
    return true;
  }
  function sameJsonText(text,value) {
    if(typeof text!=='string')return false;
    try{return sameJsonValue(JSON.parse(text),value);}
    catch(_){return false;}
  }

  function workspaceChecksum(tracker, featureState) {
    const text = tracker + '\n' + featureState;
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return 'fnv1a32:' + (hash >>> 0).toString(16).padStart(8, '0');
  }

  function makeWorkspaceRow(ownerId, tracker, featureState, savedRevision, workspaceRevision=savedRevision) {
    return {
      key: workspaceKey(ownerId),
      ownerId: ownerId || null,
      schemaVersion: 1,
      tracker,
      featureState,
      checksum: workspaceChecksum(tracker, featureState),
      revision: savedRevision,
      workspaceRevision,
      updatedAt: timestamp()
    };
  }

  function validWorkspaceRow(row, ownerId) {
    return !!row &&
      row.schemaVersion === 1 &&
      row.ownerId === (ownerId || null) &&
      typeof row.tracker === 'string' &&
      typeof row.featureState === 'string' &&
      row.checksum === workspaceChecksum(row.tracker, row.featureState);
  }

  async function seedWorkspaceProjection(rows, savedRevision) {
    const byKey = new Map((rows || []).filter(row => row && typeof row.key === 'string').map(row => [row.key, row]));
    const owner = rowValue(byKey.get(OWNER_KEY));
    const tracker = rowValue(byKey.get(TRACKER_KEY));
    const featureState = rowValue(byKey.get(FEATURE_KEY));
    if (tracker === null || featureState === null) return false;
    const key = workspaceKey(owner);
    return transaction([WORKSPACES], 'readwrite', (tx, set) => {
      const store = tx.objectStore(WORKSPACES);
      const request = store.get(key);
      request.onsuccess = () => {
        if (validWorkspaceRow(request.result, owner)) {
          set(false);
          return;
        }
        store.put(makeWorkspaceRow(owner, tracker, featureState, savedRevision));
        set(true);
      };
    });
  }

  function readWorkspace(ownerId, options={}) {
    if (!enabled || !database) return Promise.resolve(null);
    return transaction([WORKSPACES], 'readonly', (tx, set) => {
      const request = tx.objectStore(WORKSPACES).get(workspaceKey(ownerId));
      request.onsuccess = () => {
        const row = request.result;
        if (!validWorkspaceRow(row, ownerId)) {
          set(null);
          return;
        }
        try {
          const state = JSON.parse(row.tracker);
          const featureState = JSON.parse(row.featureState);
          if (!state || typeof state !== 'object' || Array.isArray(state) ||
              !featureState || typeof featureState !== 'object' || Array.isArray(featureState)) {
            set(null);
            return;
          }
          set({
            ownerId: row.ownerId,
            state,
            featureState,
            // Expose exact committed bytes only to the internal projection rebuild.
            // Preserve the public getWorkspace result shape for all other callers.
            ...(options.includeRawSnapshot===true
              ?{trackerJson:row.tracker,featureStateJson:row.featureState}
              :{}),
            revision: Number.isSafeInteger(Number(row.revision)) ? Number(row.revision) : 0,
            workspaceRevision: Number.isSafeInteger(Number(row.workspaceRevision))
              ? Number(row.workspaceRevision)
              : (Number.isSafeInteger(Number(row.revision)) ? Number(row.revision) : 0),
            updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null
          });
        } catch (_) {
          set(null);
        }
      };
    });
  }

  // Read the workspace-only version without parsing the potentially very large
  // compatibility snapshots. Unrelated queue/preferences writes must not make a
  // valid entity projection look stale.
  function readWorkspaceRevision(ownerId,metrics=null) {
    if (!enabled || !database) return Promise.resolve(null);
    return transaction([WORKSPACES], 'readonly', (tx, set) => {
      const request = tx.objectStore(WORKSPACES).get(workspaceKey(ownerId));
      request.onsuccess = () => {
        const row = request.result;
        if (!row || row.schemaVersion !== 1 || row.ownerId !== (ownerId || null)) {
          set(null);
          return;
        }
        const value = Number.isSafeInteger(Number(row.workspaceRevision))
          ? Number(row.workspaceRevision)
          : (Number.isSafeInteger(Number(row.revision)) ? Number(row.revision) : null);
        set(value);
      };
    },event=>recordProjectionTransaction(metrics,event));
  }

  // The workspace row revision advances for tracker/Study Hub snapshot writes only.
  // Unlike the database-wide revision, it is unaffected by offline-queue metadata.
  function readWorkspaceSnapshotRevision(ownerId,metrics=null) {
    if (!enabled || !database) return Promise.resolve(null);
    return transaction([WORKSPACES], 'readonly', (tx, set) => {
      const request = tx.objectStore(WORKSPACES).get(workspaceKey(ownerId));
      request.onsuccess = () => {
        const row = request.result;
        if (!validWorkspaceRow(row, ownerId)) {
          set(null);
          return;
        }
        const value = Number(row.revision);
        set(Number.isSafeInteger(value) && value >= 0 ? value : null);
      };
    },event=>recordProjectionTransaction(metrics,event));
  }

  // Staged per-entity persistence foundation. The JSON compatibility snapshots remain
  // authoritative until the app's mutation paths have migrated and passed recovery tests.
  const TRACKER_ENTITY_COLLECTIONS=['streams','subjects','topics','history','exams'];
  const FEATURE_ENTITY_COLLECTIONS=['journal','papers','goals','studyLogs'];
  const ENTITY_META_COLLECTIONS=['trackerMeta','featureMeta'];
  const ALL_ENTITY_COLLECTIONS=new Set([...TRACKER_ENTITY_COLLECTIONS,...FEATURE_ENTITY_COLLECTIONS,...ENTITY_META_COLLECTIONS]);
  const ENTITY_BATCH_SIZE=400;
  // Permit inbound work beside local changes only after verifying every pending
  // sequence row atomically and proving that the entity IDs are disjoint.
  const ENTITY_REMOTE_APPLY_MAX_PENDING_CHANGES=10000;
  // Snapshot backfill writes many immutable entity rows. Use a larger bounded
  // transaction page than ordinary outbox/cleanup scans to amortize IndexedDB
  // commit overhead, while yielding between pages so the UI remains responsive.
  const ENTITY_MIGRATION_BATCH_SIZE=8000;
  let entityGenerationSequence=0;
  let entitySyncSerial=Promise.resolve();
  // Prevent new entity writes from recreating rows while an account is being deleted.
  const entityRemovalOwners=new Set();
  const entityRecoveryLockedOwners=new Set();
  let entitySyncError=null;
  let entitySyncLastSuccessAt=null;

  function entityOwnerKey(ownerId){
    const owner=String(ownerId||'').trim();
    if(!owner||owner.length>512)throw new Error('A valid account owner is required for entity storage.');
    return owner;
  }
  function entityManifestKey(ownerId){return 'workspace-entities:'+encodeURIComponent(entityOwnerKey(ownerId));}
  function entitySequenceKey(ownerId){return 'workspace-entity-sequence:'+encodeURIComponent(entityOwnerKey(ownerId));}
  function entityDeltaCursorKey(ownerId){return 'workspace-entity-delta-cursor:'+encodeURIComponent(entityOwnerKey(ownerId));}
  function entityDeltaRecoveryKey(ownerId){return 'workspace-entity-delta-recovery:'+encodeURIComponent(entityOwnerKey(ownerId));}
  function entityDeltaRecoveryCompletedKey(ownerId){return 'workspace-entity-delta-recovery-completed:'+encodeURIComponent(entityOwnerKey(ownerId));}
  function entityCompatibilityHydrationKey(ownerId){return 'workspace-entity-compatibility-hydration:'+encodeURIComponent(entityOwnerKey(ownerId));}
  async function refreshWorkspaceHydrationPending(ownerId){
    const owner=String(ownerId||'').trim();
    let pending=false;
    if(owner&&enabled&&database){
      const marker=await transaction(['migrationMeta'],'readonly',(tx,set)=>{
        const request=tx.objectStore('migrationMeta').get(entityCompatibilityHydrationKey(owner));
        request.onsuccess=()=>set(request.result||null);
      });
      pending=!!(marker&&marker.ownerId===owner);
    }
    if(root){
      root.NexusWorkspaceHydrationPending=pending;
      if(typeof root.dispatchEvent==='function'&&typeof root.Event==='function'){
        try{root.dispatchEvent(new root.Event('nexus:workspace-hydration-resolved'));}catch(_){}
      }
    }
    return pending;
  }

  function entityOwnerRecordPrefix(ownerId){return 'workspace-entity:'+encodeURIComponent(entityOwnerKey(ownerId))+':';}
  function entityRecordPrefix(ownerId,generation){return entityOwnerRecordPrefix(ownerId)+encodeURIComponent(generation)+':';}
  function entityOutboxPrefix(ownerId){return 'workspace-entity-change:'+encodeURIComponent(entityOwnerKey(ownerId))+':';}
  function entityOperationKey(ownerId,operationId){return entityOutboxPrefix(ownerId)+'op:'+encodeURIComponent(operationId);}
  function entityRecordKey(ownerId,generation,collection,id){
    return entityRecordPrefix(ownerId,generation)+encodeURIComponent(collection)+':'+encodeURIComponent(id);
  }
  function entityOutboxKey(ownerId,sequence){
    return entityOutboxPrefix(ownerId)+'seq:'+String(sequence).padStart(16,'0');
  }
  function workspaceOperationOutboxPrefix(ownerId){
    return 'workspace-operation-outbox:'+encodeURIComponent(entityOwnerKey(ownerId))+':';
  }
  function workspaceOperationOutboxKey(ownerId,operationId){
    return workspaceOperationOutboxPrefix(ownerId)+encodeURIComponent(String(operationId||''));
  }
  function entityOperationSequenceKey(ownerId,sequence,operationId){
    return entityOutboxPrefix(ownerId)+'opseq:'+String(sequence).padStart(16,'0')+':'+encodeURIComponent(operationId);
  }
  function entityOutboxSequenceRange(ownerId,afterSequence,throughSequence){
    const factory=root&&root.IDBKeyRange;
    if(!factory||typeof factory.bound!=='function')return null;
    const after=Math.max(0,Math.floor(Number(afterSequence)||0));
    const upperSequence=Number(throughSequence);
    const hasUpper=Number.isSafeInteger(upperSequence)&&upperSequence>=0;
    if(hasUpper&&after>=upperSequence)return null;
    const prefix=entityOutboxPrefix(ownerId)+'seq:';
    const upper=hasUpper
      ?prefix+String(upperSequence).padStart(16,'0')
      :prefix+String.fromCharCode(65535);
    try{
      return factory.bound(prefix+String(after+1).padStart(16,'0'),upper);
    }catch(_){return null;}
  }
  function entityOutboxThroughRange(ownerId,kind,throughSequence,afterSequence=0){
    const factory=root&&root.IDBKeyRange;
    if(!factory||typeof factory.bound!=='function')return null;
    const after=Math.max(0,Math.floor(Number(afterSequence)||0));
    const through=Math.max(0,Math.floor(Number(throughSequence)||0));
    if(after>=through)return null;
    const prefix=entityOutboxPrefix(ownerId)+kind+':';
    try{
      return factory.bound(prefix+String(after+1).padStart(16,'0'),
        prefix+String(through).padStart(16,'0')+String.fromCharCode(65535));
    }catch(_){return null;}
  }
  function entityPrefixRange(prefix){
    const factory=root&&root.IDBKeyRange;
    if(!factory||typeof factory.bound!=='function')return undefined;
    try{return factory.bound(prefix,prefix+'\uffff');}catch(_){return undefined;}
  }
  function entityGeneration(){
    entityGenerationSequence++;
    const random=root&&root.crypto&&typeof root.crypto.randomUUID==='function'
      ?root.crypto.randomUUID().replace(/-/g,'')
      :Math.random().toString(36).slice(2);
    return Date.now().toString(36)+'-'+entityGenerationSequence.toString(36)+'-'+random;
  }
  function entityRootValue(snapshot,collections){
    const rootValue={};
    for(const key of Object.keys(snapshot||{}))if(!collections.includes(key))rootValue[key]=snapshot[key];
    return rootValue;
  }
  function entityProjectionFailure(error,stage,details={}){
    const source=error&&(typeof error==='object'||typeof error==='function')?error:null;
    const target=source||new Error('Local entity projection rebuild failed.');
    const defaults={
      'stage-manifest':'manifest-stage-write-failed',
      'write-row-batch':'indexeddb-write-failed',
      'publish-manifest':'manifest-publish-failed',
      'verify-publication':'manifest-verification-failed'
    };
    const assignDetails=destination=>{
      destination.nexusEntityProjectionFailureStage=stage;
      if(!destination.nexusEntityProjectionFailureReason){
        destination.nexusEntityProjectionFailureReason=
          source&&source.nexusEntityProjectionFailureReason||defaults[stage]||'other';
      }
      for(const [key,value] of Object.entries(details)){
        if(value!==undefined)destination[key]=value;
      }
      return destination;
    };
    try{
      return assignDetails(target);
    }catch(_){
      const wrapped=new Error(source&&typeof source.message==='string'
        ?source.message:'Local entity projection rebuild failed.');
      if(source&&typeof source.name==='string')wrapped.name=source.name;
      if(source&&source.code!==undefined)wrapped.code=source.code;
      wrapped.cause=source;
      return assignDetails(wrapped);
    }
  }
  async function readIndexedDbQuotaEstimate(){
    const manager=root&&root.navigator&&root.navigator.storage;
    if(!manager||typeof manager.estimate!=='function'){
      return {available:false,quotaBytes:null,usageBytes:null};
    }
    try{
      const estimate=await manager.estimate();
      const toBytes=value=>{
        const number=Number(value);
        return Number.isFinite(number)&&number>=0&&number<=Number.MAX_SAFE_INTEGER
          ?Math.floor(number):null;
      };
      const quotaBytes=toBytes(estimate&&estimate.quota);
      const usageBytes=toBytes(estimate&&estimate.usage);
      return {available:quotaBytes!==null||usageBytes!==null,quotaBytes,usageBytes};
    }catch(_){
      return {available:false,quotaBytes:null,usageBytes:null};
    }
  }

  function* generateWorkspaceEntityRows(ownerId,generation,state,featureState){
    const trackerRoot=entityRootValue(state,TRACKER_ENTITY_COLLECTIONS);
    const featureRoot=entityRootValue(featureState,FEATURE_ENTITY_COLLECTIONS);
    yield {key:entityRecordKey(ownerId,generation,'_meta','tracker'),ownerId,generation,entityRow:true,
      collection:'_meta',entityId:'tracker',position:0,value:trackerRoot};
    yield {key:entityRecordKey(ownerId,generation,'_meta','features'),ownerId,generation,entityRow:true,
      collection:'_meta',entityId:'features',position:1,value:featureRoot};
    for(const collection of TRACKER_ENTITY_COLLECTIONS.concat(FEATURE_ENTITY_COLLECTIONS)){
      const source=TRACKER_ENTITY_COLLECTIONS.includes(collection)?state:featureState;
      const records=Array.isArray(source&&source[collection])?source[collection]:[];
      const seen=new Set();
      for(let position=0;position<records.length;position++){
        const record=records[position];
        const id=record&&record.id!==undefined&&record.id!==null?String(record.id):'';
        if(!id){
          const error=new Error('Entity migration requires a stable record ID for '+collection+' at position '+position+'.');
          error.nexusEntityProjectionFailureReason='missing-stable-record-id';
          throw error;
        }
        if(seen.has(id)){
          const error=new Error('Entity migration found a duplicate stable record ID in '+collection+'.');
          error.nexusEntityProjectionFailureReason='duplicate-stable-record-id';
          throw error;
        }
        seen.add(id);
        yield {key:entityRecordKey(ownerId,generation,collection,id),ownerId,generation,
          entityRow:true,collection,entityId:id,position,value:record};
      }
    }
  }
  async function writeWorkspaceEntityBatch(rows,metrics=null,context={}){
    if(!rows.length)return 0;
    let transactionFailure=null;
    try{
      return await transaction([WORKSPACES],'readwrite',(tx,set)=>{
        const store=tx.objectStore(WORKSPACES);
        for(const row of rows)store.put(row);
        set(rows.length);
      },event=>recordProjectionTransaction(metrics,event),failure=>{transactionFailure=failure;});
    }catch(error){
      const wrapped=new Error(error&&typeof error.message==='string'
        ?error.message:'IndexedDB entity batch write failed.');
      wrapped.name=transactionFailure&&transactionFailure.errorName||
        (error&&typeof error.name==='string'?error.name:'Error');
      if(transactionFailure&&transactionFailure.errorCodeString)wrapped.code=transactionFailure.errorCodeString;
      else if(error&&error.code!==undefined)wrapped.code=error.code;
      wrapped.cause=error;
      wrapped.nexusEntityProjectionFailureStore='workspaces';
      wrapped.nexusEntityProjectionFailureTransactionMode='readwrite';
      wrapped.nexusEntityProjectionFailureTransactionOutcome=
        transactionFailure&&transactionFailure.outcome||'unknown';
      wrapped.nexusEntityProjectionFailureBatchIndex=
        Number.isSafeInteger(context.batchIndex)&&context.batchIndex>0?context.batchIndex:null;
      wrapped.nexusEntityProjectionFailureBatchRowCount=rows.length;
      wrapped.nexusEntityProjectionFailureName=wrapped.name;
      wrapped.nexusEntityProjectionFailureCode=
        typeof wrapped.code==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(wrapped.code)
          ?wrapped.code:null;
      wrapped.nexusEntityProjectionDomExceptionCode=
        transactionFailure&&Number.isSafeInteger(transactionFailure.errorDomExceptionCode)
          ?transactionFailure.errorDomExceptionCode
          :(Number.isSafeInteger(wrapped.code)?wrapped.code:null);
      throw wrapped;
    }
  }

  async function hasWorkspaceEntityOutboxRecords(ownerId,metrics=null){
    const owner=entityOwnerKey(ownerId);
    if(!owner||!enabled||!database)return false;
    const prefix=entityOutboxPrefix(owner),range=entityPrefixRange(prefix);
    // If an owner-bounded query cannot be constructed, fail closed. A projection
    // replacement must never assume that an unreadable outbox is empty.
    if(!range)return true;
    return transaction(['outbox'],'readonly',(tx,set)=>{
      const startedAt=Date.now();let recorded=false;
      const recordWait=()=>{
        if(recorded)return;
        recorded=true;
        if(metrics)metrics.keyRangeWaitDurationMs+=Math.max(0,Date.now()-startedAt);
      };
      const request=tx.objectStore('outbox').getAll(range,1);
      request.onsuccess=()=>{
        recordWait();
        const rows=request.result||[];
        // Any owner-prefixed row is retained until a receipt-bound acknowledgement
        // or a verified recovery commit removes it. Orphaned/unknown rows also block.
        set(rows.length>0);
      };
      request.onerror=recordWait;
    },event=>recordProjectionTransaction(metrics,event));
  }

  async function pruneWorkspaceEntityOutbox(ownerId,metrics=null){
    const owner=entityOwnerKey(ownerId);
    if(!enabled||!database||committedOwnerId!==owner)return 0;
    const prefix=entityOutboxPrefix(owner),range=entityPrefixRange(prefix);
    // Without an owner key range, a bounded getAll page could repeatedly return
    // another account's rows and never make progress. Leave stale metadata in place
    // rather than scan or delete outside the selected owner's prefix.
    if(!range)return 0;
    let removed=0;
    while(true){
      const count=await transaction(['outbox'],'readwrite',(tx,set)=>{
        const store=tx.objectStore('outbox');
        const requestStartedAt=Date.now();let requestWaitRecorded=false;
        const recordRequestWait=()=>{
          if(requestWaitRecorded)return;
          requestWaitRecorded=true;
          if(metrics)metrics.keyRangeWaitDurationMs+=Math.max(0,Date.now()-requestStartedAt);
        };
        const request=store.getAll(range,ENTITY_BATCH_SIZE);
        request.onsuccess=()=>{
          recordRequestWait();
          const rows=request.result||[];
          for(const row of rows){
            if(!row||row.ownerId!==owner||typeof row.key!=='string'||!row.key.startsWith(prefix)){
              try{tx.abort();}catch(_){}
              return;
            }
            store.delete(row.key);
          }
          set(rows.length);
        };
        request.onerror=recordRequestWait;
      },event=>recordProjectionTransaction(metrics,event));
      removed+=count;
      if(count<ENTITY_BATCH_SIZE)break;
      await new Promise(resolve=>root.setTimeout(resolve,0));
    }
    return removed;
  }
  async function pruneInactiveWorkspaceEntityGenerations(ownerId,activeGeneration,metrics=null){
    const owner=entityOwnerKey(ownerId);
    if(entityRemovalOwners.has(owner)||committedOwnerId!==owner||!enabled||!database)return {removed:0,scanned:0};
    const prefix=entityOwnerRecordPrefix(owner);
    const activePrefix=entityRecordPrefix(owner,activeGeneration);
    const keyRanges=root&&root.IDBKeyRange;
    // Entity cleanup is best-effort. If key ranges are unavailable, retain stale
    // generations instead of materialising an unbounded owner-wide row set.
    if(!keyRanges||typeof keyRanges.bound!=='function')return {removed:0,scanned:0};
    const upper=prefix+'\uffff';
    // Do not scan the generation just published. A full owner-prefix sweep reads
    // every new entity row only to discard it, turning first-time cold restore cleanup
    // into an O(active-workspace-size) pass. These two bounded ranges cover every
    // other generation on either side of the active generation's key prefix.
    const ranges=[
      {lower:prefix,upper:activePrefix},
      {lower:activePrefix+'\uffff',upper}
    ];
    let removed=0,scanned=0;
    for(const bounds of ranges){
      let afterKey=null;
      while(true){
        if(entityRemovalOwners.has(owner)||committedOwnerId!==owner||!enabled||!database)return {removed,scanned};
        const range=keyRanges.bound(afterKey?afterKey+'\u0000':bounds.lower,bounds.upper);
        if(!range)return {removed,scanned};
        const rows=await transaction([WORKSPACES],'readonly',(tx,set)=>{
          const requestStartedAt=Date.now();let requestWaitRecorded=false;
          const recordRequestWait=()=>{
            if(requestWaitRecorded)return;
            requestWaitRecorded=true;
            if(metrics)metrics.keyRangeWaitDurationMs+=Math.max(0,Date.now()-requestStartedAt);
          };
          const request=tx.objectStore(WORKSPACES).getAll(range,ENTITY_BATCH_SIZE);
          request.onsuccess=()=>{recordRequestWait();set(request.result||[]);};
          request.onerror=recordRequestWait;
        },event=>recordProjectionTransaction(metrics,event));
        scanned+=rows.length;
        if(!rows.length)break;
        const last=rows[rows.length-1];
        if(!last||typeof last.key!=='string'||!last.key.startsWith(prefix)){
          throw new Error('IndexedDB returned an invalid row while pruning inactive entity generations.');
        }
        const staleKeys=[];
        for(const row of rows){
          if(!row||row.ownerId!==owner||typeof row.key!=='string'||!row.key.startsWith(prefix)){
            throw new Error('Owner-scoped entity cleanup encountered a row outside the requested account prefix.');
          }
          if(row.entityRow===true&&row.generation!==activeGeneration)staleKeys.push(row.key);
        }
        if(staleKeys.length){
          const count=await transaction([WORKSPACES,'migrationMeta'],'readwrite',(tx,set)=>{
            const entities=tx.objectStore(WORKSPACES),meta=tx.objectStore('migrationMeta');
            const request=meta.get(entityManifestKey(owner));
            request.onsuccess=()=>{
              const manifest=request.result;
              // Never prune the pending generation or race a concurrent replacement.
              if(entityRemovalOwners.has(owner)||committedOwnerId!==owner||!manifest||manifest.status!=='ready'||
                 manifest.activeGeneration!==activeGeneration||manifest.pendingGeneration){
                set(0);return;
              }
              for(const key of staleKeys)entities.delete(key);
              set(staleKeys.length);
            };
          },event=>recordProjectionTransaction(metrics,event));
          removed+=count;
          if(count===0)return {removed,scanned};
        }
        if(rows.length<ENTITY_BATCH_SIZE)break;
        // Continue after the last key read, not the last key deleted. The next bounded
        // range therefore advances even when the entire page contained stale rows.
        afterKey=last.key;
        await new Promise(resolve=>root.setTimeout(resolve,0));
      }
    }
    return {removed,scanned};
  }
  async function migrateWorkspaceEntities(ownerId,stateSnapshot,featureSnapshot,options={}){
    const owner=entityOwnerKey(ownerId),signal=options.signal||null;
    const projectionMetrics={
      transactionWaitDurationMs:0,transactionCount:0,keyRangeWaitDurationMs:0,rowGenerationDurationMs:0
    };
    const throwIfAborted=()=>{
      if(!signal||!signal.aborted)return;
      const reason=signal.reason;
      const error=new Error(reason&&typeof reason.message==='string'
        ?reason.message:'The active account changed while rebuilding its entity projection.');
      if(reason)error.cause=reason;
      error.name='AbortError';error.code='NEXUS_SYNC_CANCELLED';throw error;
    };
    throwIfAborted();
    if(entityRemovalOwners.has(owner))throw new Error('This account workspace is being permanently deleted.');
    if(!enabled||!database)throw new Error('IndexedDB must be enabled before the per-entity migration can run.');
    if(committedOwnerId!==owner)throw new Error('The active account does not match the requested entity migration owner.');
    if(entityRecoveryLockedOwners.has(owner)&&options.deferActivation!==true)
      throw new Error('An entity-delta recovery is pending for this account; normal entity projection rebuilds are paused.');
    if(!stateSnapshot||typeof stateSnapshot!=='object'||Array.isArray(stateSnapshot)||
       !featureSnapshot||typeof featureSnapshot!=='object'||Array.isArray(featureSnapshot)){
      throw new Error('Complete tracker and Study Hub snapshots are required for entity migration.');
    }
    const sourceRevision=revision;
    const sourceWorkspaceRevision=Number.isSafeInteger(Number(options.sourceWorkspaceRevision))
      ?Number(options.sourceWorkspaceRevision)
      :await readWorkspaceRevision(owner,projectionMetrics);
    if(!Number.isSafeInteger(sourceWorkspaceRevision)){
      throw new Error('A valid durable workspace revision is required before entity migration.');
    }
    if(!Number.isSafeInteger(Number(options.expectedRevision))||
       Number(options.expectedRevision)!==sourceRevision){
      throw new Error('A matching expectedRevision is required. Read the active local revision and retry from a fresh workspace snapshot.');
    }
    const hasSourceSnapshotGuard=
      typeof options.trackerSnapshotJson==='string'&&
      typeof options.featureSnapshotJson==='string';
    const sourceWorkspaceSnapshotRevision=hasSourceSnapshotGuard
      ?(Number.isSafeInteger(Number(options.sourceWorkspaceSnapshotRevision))
        ?Number(options.sourceWorkspaceSnapshotRevision)
        :await readWorkspaceSnapshotRevision(owner,projectionMetrics))
      :null;
    if(hasSourceSnapshotGuard&&!Number.isSafeInteger(sourceWorkspaceSnapshotRevision)){
      const error=new Error('A valid durable workspace snapshot revision is required before entity migration.');
      error.nexusEntityProjectionFailureReason='snapshot-unavailable';
      throw entityProjectionFailure(error,'preflight');
    }
    const sourceWorkspaceIsCurrent=async()=>{
      if(!enabled||!database||committedOwnerId!==owner||entityRemovalOwners.has(owner))return false;
      if(!hasSourceSnapshotGuard)return revision===sourceRevision;
      if(cache.get(TRACKER_KEY)!==options.trackerSnapshotJson||
         cache.get(FEATURE_KEY)!==options.featureSnapshotJson)return false;
      const currentSnapshotRevision=await readWorkspaceSnapshotRevision(owner,projectionMetrics);
      return Number.isSafeInteger(currentSnapshotRevision)&&
        currentSnapshotRevision===sourceWorkspaceSnapshotRevision;
    };
    const deferActivation=options.deferActivation===true;
    const recoveryIntentId=String(options.recoveryIntentId||'');
    const recoveryRestage=options.recoveryRestage===true;
    const recoveryCandidateDigest=String(options.recoveryCandidateDigest||'');
    if(deferActivation&&!/^[a-f0-9]{64}$/i.test(recoveryCandidateDigest)){
      throw new Error('A matching recovery candidate digest is required before staging an entity recovery generation.');
    }
    const manifestKey=entityManifestKey(owner),generation=entityGeneration();
    const previous=await transaction(['migrationMeta'],'readonly',(tx,set)=>{
      const request=tx.objectStore('migrationMeta').get(manifestKey);
      request.onsuccess=()=>set(request.result||null);
    },event=>recordProjectionTransaction(projectionMetrics,event));
    throwIfAborted();
    if(options.deferActivation!==true&&await hasWorkspaceEntityOutboxRecords(owner,projectionMetrics)){
      const error=new Error('A normal entity projection replacement is blocked while owner-scoped Delta outbox records remain pending. Complete a receipt-bound acknowledgement or use the protected recovery path first.');
      error.code='NEXUS_PENDING_OUTBOX_REQUIRES_RECOVERY';
      error.nexusEntityProjectionFailureReason='pending-outbox-requires-recovery';
      throw error;
    }
    if(hasSourceSnapshotGuard&&!(await sourceWorkspaceIsCurrent())){
      const error=new Error('The compatibility workspace changed before its entity projection rebuild could start.');
      error.nexusEntityProjectionFailureReason='source-snapshot-changed';
      throw entityProjectionFailure(error,'preflight');
    }
    if(deferActivation&&(!recoveryIntentId||!previous||previous.status!=='ready'||!previous.activeGeneration||
       (previous.pendingGeneration&&previous.pendingRecoveryIntentId!==recoveryIntentId)||
       (!previous.pendingGeneration&&previous.pendingRecoveryIntentId&&previous.pendingRecoveryIntentId!==recoveryIntentId))){
      throw new Error('A verified active entity generation and recovery intent are required before staging snapshot recovery.');
    }
    const counts={},positionBounds={},batch=[];
    let rowCount=0,batchCount=0,writeDurationMs=0,
      failureStage='stage-manifest',publicationFailureReason=null;
    const writeBatch=async()=>{
      if(!batch.length)return;
      const rows=batch.splice(0,batch.length),startedAt=Date.now();
      await writeWorkspaceEntityBatch(rows,projectionMetrics,{batchIndex:batchCount+1});
      writeDurationMs+=Math.max(0,Date.now()-startedAt);
      batchCount++;
    };
    try{
    throwIfAborted();
    await transaction(['migrationMeta'],'readwrite',(tx,set)=>{
      tx.objectStore('migrationMeta').put({
        // Retain the prior generation's integrity metadata (rowCount, counts,
        // positionBounds, sourceRevision, and formatVersion) while staging a
        // replacement. A failed migration must not weaken validation of the active
        // generation or make subsequent deltas restart from an empty row count.
        ...(previous||{}),
        key:manifestKey,ownerId:owner,
        // Keep the previously published generation readable while a replacement is
        // assembled. "building" is reserved for a first migration with no active
        // generation; migrationStatus records background replacement progress.
        status:previous&&previous.activeGeneration?'ready':'building',
        activeGeneration:previous&&previous.activeGeneration?previous.activeGeneration:null,
        pendingGeneration:generation,pendingRecoveryIntentId:deferActivation?recoveryIntentId:null,
        pendingRowCount:null,pendingCounts:null,pendingPositionBounds:null,
        pendingSourceRevision:null,pendingSourceWorkspaceRevision:null,
        migrationStatus:deferActivation?'recovery-staging':'building',updatedAt:timestamp()
      });
      set(true);
    },event=>recordProjectionTransaction(projectionMetrics,event));
      failureStage='generate-rows';
      const rowIterator=generateWorkspaceEntityRows(owner,generation,stateSnapshot,featureSnapshot)[Symbol.iterator]();
      while(true){
        const generationStartedAt=Date.now();
        const nextRow=rowIterator.next();
        projectionMetrics.rowGenerationDurationMs+=Math.max(0,Date.now()-generationStartedAt);
        if(nextRow.done)break;
        const row=nextRow.value;
        throwIfAborted();
        batch.push(row);rowCount++;
        if(row.collection!=='_meta'){
          counts[row.collection]=(counts[row.collection]||0)+1;
          const bounds=positionBounds[row.collection]||(positionBounds[row.collection]={min:row.position,max:row.position});
          bounds.min=Math.min(bounds.min,row.position);
          bounds.max=Math.max(bounds.max,row.position);
        }
        if(batch.length>=ENTITY_MIGRATION_BATCH_SIZE){
          failureStage='write-row-batch';
          await writeBatch();
          throwIfAborted();
          failureStage='generate-rows';
          if(!(await sourceWorkspaceIsCurrent())){
            const error=new Error('The active workspace changed during entity migration. The previous entity generation remains active.');
            if(hasSourceSnapshotGuard)error.nexusEntityProjectionFailureReason='source-snapshot-changed';
            throw error;
          }
          await new Promise(resolve=>root.setTimeout(resolve,0));
          throwIfAborted();
        }
      }
      if(batch.length){
        failureStage='write-row-batch';
        await writeBatch();
        throwIfAborted();
      }
      failureStage='verify-publication';
      throwIfAborted();
      if(!(await sourceWorkspaceIsCurrent())){
        const error=new Error('The active workspace changed during entity migration. The previous entity generation remains active.');
        if(hasSourceSnapshotGuard)error.nexusEntityProjectionFailureReason='source-snapshot-changed';
        throw error;
      }
      failureStage='publish-manifest';
      publicationFailureReason=null;
      let publicationTransaction=null;
      const abortPublication=()=>{
        if(signal&&signal.aborted&&publicationTransaction){
          try{publicationTransaction.abort();}catch(_){}
        }
      };
      if(signal)signal.addEventListener('abort',abortPublication);
      try{
      await transaction(['migrationMeta',WORKSPACES],'readwrite',(tx,set)=>{
        publicationTransaction=tx;
        const store=tx.objectStore('migrationMeta'),workspaces=tx.objectStore(WORKSPACES);
        const manifestRequest=store.get(manifestKey);
        const workspaceRequest=hasSourceSnapshotGuard
          ?workspaces.get(workspaceKey(owner)):null;
        const values={manifest:null,workspace:null};let remaining=hasSourceSnapshotGuard?2:1;
        const publish=()=>{
          remaining--;if(remaining!==0)return;
          if(signal&&signal.aborted){
            publicationFailureReason='cancelled';
            try{tx.abort();}catch(_){}
            return;
          }
          const current=values.manifest,workspace=values.workspace;
          const snapshotRowIsCurrent=!hasSourceSnapshotGuard||(
            validWorkspaceRow(workspace,owner)&&
            workspace.tracker===options.trackerSnapshotJson&&
            workspace.featureState===options.featureSnapshotJson&&
            Number.isSafeInteger(Number(workspace.revision))&&
            Number(workspace.revision)===sourceWorkspaceSnapshotRevision&&
            Number.isSafeInteger(Number(workspace.workspaceRevision))&&
            Number(workspace.workspaceRevision)===sourceWorkspaceRevision
          );
          // Validate the exact workspace row inside the same IndexedDB transaction
          // that publishes the new manifest. This closes the cross-tab race between
          // the last preflight read and manifest publication.
          const sourceSnapshotChanged=hasSourceSnapshotGuard&&(
            !snapshotRowIsCurrent||
            cache.get(TRACKER_KEY)!==options.trackerSnapshotJson||
            cache.get(FEATURE_KEY)!==options.featureSnapshotJson
          );
          if(sourceSnapshotChanged)publicationFailureReason='source-snapshot-changed';
          if(!enabled||committedOwnerId!==owner||
             (hasSourceSnapshotGuard?sourceSnapshotChanged:revision!==sourceRevision)||
             !current||current.pendingGeneration!==generation){
            try{tx.abort();}catch(_){}
            return;
          }
          if(deferActivation){
            const intentRequest=store.get(entityDeltaRecoveryKey(owner));
            intentRequest.onsuccess=()=>{
              const intent=intentRequest.result;
              const validRecoveryPhase=!!intent&&(
                intent.phase==='prepared'||
                (recoveryRestage&&['staged','published'].includes(intent.phase))
              );
              if(!intent||intent.ownerId!==owner||intent.intentId!==recoveryIntentId||
                 !validRecoveryPhase||intent.candidateDigest!==recoveryCandidateDigest||
                 intent.activeGeneration!==current.activeGeneration||
                 current.pendingRecoveryIntentId!==recoveryIntentId){
                try{tx.abort();}catch(_){}
                return;
              }
              store.put({...current,status:'ready',formatVersion:1,
                activeGeneration:current.activeGeneration,pendingGeneration:generation,
                pendingRecoveryIntentId:recoveryIntentId,pendingRowCount:rowCount,
                pendingCounts:counts,pendingPositionBounds:positionBounds,
                pendingSourceRevision:revision,pendingSourceWorkspaceRevision:sourceWorkspaceRevision,
                pendingSourceWorkspaceSnapshotRevision:sourceWorkspaceSnapshotRevision,
                migrationStatus:'recovery-staged',updatedAt:timestamp()});
              store.put({...intent,phase:intent.phase==='prepared'?'staged':intent.phase,pendingGeneration:generation,
                sourceRevision:revision,sourceWorkspaceRevision,updatedAt:timestamp()});
              set({staged:true,generation,rowCount,counts,sourceRevision:revision,sourceWorkspaceRevision});
            };
            return;
          }
          store.put({
            key:manifestKey,ownerId:owner,status:'ready',formatVersion:1,migrationStatus:null,
            activeGeneration:generation,pendingGeneration:null,pendingRecoveryIntentId:null,
            rowCount,counts,positionBounds,sourceRevision:revision,
            sourceWorkspaceRevision,sourceWorkspaceSnapshotRevision,updatedAt:timestamp()
          });
          set({staged:false,generation,rowCount,counts,sourceRevision:revision,sourceWorkspaceRevision});
        };
        manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;publish();};
        if(workspaceRequest){
          workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;publish();};
        }
      },event=>recordProjectionTransaction(projectionMetrics,event));
      }finally{
        if(signal)signal.removeEventListener('abort',abortPublication);
        publicationTransaction=null;
      }
      throwIfAborted();
      failureStage='verify-publication';
      let prunedRows=0,prunedOutboxRows=0,pruneRowsScanned=0,
        pruneDurationMs=0,outboxPruneDurationMs=0;
      if(deferActivation){
        const intent=await transaction(['migrationMeta'],'readonly',(tx,set)=>{
          const request=tx.objectStore('migrationMeta').get(entityDeltaRecoveryKey(owner));
          request.onsuccess=()=>set(request.result||null);
        },event=>recordProjectionTransaction(projectionMetrics,event));
        if(!intent||intent.intentId!==recoveryIntentId||intent.phase!=='staged'||intent.pendingGeneration!==generation){
          throw new Error('The staged recovery generation could not be verified.');
        }
        return {ownerId:owner,generation,rowCount,counts,sourceRevision:revision,
          sourceWorkspaceRevision,staged:true,prunedRows:0,prunedOutboxRows:0,
          batchCount,writeDurationMs,pruneRowsScanned:0,pruneDurationMs:0,
          outboxPruneDurationMs:0,
          transactionWaitDurationMs:projectionMetrics.transactionWaitDurationMs,
          transactionCount:projectionMetrics.transactionCount,
          keyRangeWaitDurationMs:projectionMetrics.keyRangeWaitDurationMs,
          rowGenerationDurationMs:projectionMetrics.rowGenerationDurationMs,
          serializationDurationMs:null,
          serializationMode:'indexeddb-structured-clone-in-write-transaction'};
      }
      const pruneStartedAt=Date.now();
      try{
        const pruneResult=await pruneInactiveWorkspaceEntityGenerations(owner,generation,projectionMetrics);
        prunedRows=pruneResult.removed;
        pruneRowsScanned=pruneResult.scanned;
      }catch(error){
        console.warn('Inactive Nexus entity generations could not be fully pruned; the active generation remains safe.',error);
      }finally{
        pruneDurationMs=Math.max(0,Date.now()-pruneStartedAt);
      }
      // Outbox rows are not superseded by a local projection rebuild. The
      // preflight above blocks non-recovery replacement while any owner-scoped
      // operation remains; only verified acknowledgement/recovery may retire them.
      prunedOutboxRows=0;
      outboxPruneDurationMs=0;
      return {ownerId:owner,generation,rowCount,counts,sourceRevision:revision,
        sourceWorkspaceRevision,prunedRows,prunedOutboxRows,batchCount,writeDurationMs,
        pruneRowsScanned,pruneDurationMs,outboxPruneDurationMs,
        transactionWaitDurationMs:projectionMetrics.transactionWaitDurationMs,
        transactionCount:projectionMetrics.transactionCount,
        keyRangeWaitDurationMs:projectionMetrics.keyRangeWaitDurationMs,
        rowGenerationDurationMs:projectionMetrics.rowGenerationDurationMs,
        serializationDurationMs:null,
        serializationMode:'indexeddb-structured-clone-in-write-transaction'};
    }catch(error){
      if(signal&&signal.aborted){
        const reason=signal.reason;
        const cancelled=new Error(reason&&typeof reason.message==='string'
          ?reason.message:'The active account changed while rebuilding its entity projection.');
        cancelled.name='AbortError';cancelled.code='NEXUS_SYNC_CANCELLED';
        cancelled.cause=reason||error;error=cancelled;
      }
      if(publicationFailureReason&&error&&typeof error==='object'){
        error.nexusEntityProjectionFailureReason=publicationFailureReason;
      }
      const quotaEstimate=failureStage==='write-row-batch'&&!(signal&&signal.aborted)
        ?await readIndexedDbQuotaEstimate()
        :{available:false,quotaBytes:null,usageBytes:null};
      try{
        await transaction(['migrationMeta'],'readwrite',(tx,set)=>{
          const store=tx.objectStore('migrationMeta'),request=store.get(manifestKey);
          request.onsuccess=()=>{
            const current=request.result;
            if(current&&current.pendingGeneration===generation){
              // A failed replacement must not make the prior published generation
              // unreadable. It remains authoritative until a complete new generation
              // is committed. Only a first-time migration has no readable fallback.
              store.put({...current,
                status:current.activeGeneration?'ready':'interrupted',
                pendingGeneration:null,pendingRecoveryIntentId:null,
                pendingRowCount:null,pendingCounts:null,pendingPositionBounds:null,
                pendingSourceRevision:null,pendingSourceWorkspaceRevision:null,
                migrationStatus:'interrupted',
                updatedAt:timestamp()
              });
            }
            set(true);
          };
        });
      }catch(_){}
      let activeGenerationPreserved=false,pendingGenerationCleared=false;
      if(failureStage==='write-row-batch'&&previous&&previous.activeGeneration){
        try{
          const afterFailure=await transaction(['migrationMeta'],'readonly',(tx,set)=>{
            const request=tx.objectStore('migrationMeta').get(manifestKey);
            request.onsuccess=()=>set(request.result||null);
          });
          activeGenerationPreserved=!!afterFailure&&afterFailure.status==='ready'&&
            afterFailure.activeGeneration===previous.activeGeneration;
          pendingGenerationCleared=!!afterFailure&&!afterFailure.pendingGeneration&&
            !afterFailure.pendingRecoveryIntentId;
        }catch(_){}
      }
      const failureDetails={
        nexusEntityProjectionFailureStore:error&&error.nexusEntityProjectionFailureStore||null,
        nexusEntityProjectionFailureTransactionMode:error&&error.nexusEntityProjectionFailureTransactionMode||null,
        nexusEntityProjectionFailureTransactionOutcome:error&&error.nexusEntityProjectionFailureTransactionOutcome||null,
        nexusEntityProjectionFailureBatchIndex:error&&error.nexusEntityProjectionFailureBatchIndex,
        nexusEntityProjectionFailureBatchRowCount:error&&error.nexusEntityProjectionFailureBatchRowCount,
        nexusEntityProjectionFailureCommittedBatchCount:batchCount,
        nexusEntityProjectionFailureRowsGenerated:rowCount,
        nexusEntityProjectionFailureQuotaEstimateAvailable:quotaEstimate.available,
        nexusEntityProjectionFailureQuotaBytes:quotaEstimate.quotaBytes,
        nexusEntityProjectionFailureUsageBytes:quotaEstimate.usageBytes,
        nexusEntityProjectionFailureRemainingQuotaBytes:
          quotaEstimate.quotaBytes!==null&&quotaEstimate.usageBytes!==null
            ?Math.max(0,quotaEstimate.quotaBytes-quotaEstimate.usageBytes):null,
        nexusEntityProjectionFailureActiveGenerationPreserved:activeGenerationPreserved,
        nexusEntityProjectionFailurePendingGenerationCleared:pendingGenerationCleared,
        nexusEntityProjectionDomExceptionCode:error&&Number.isSafeInteger(error.nexusEntityProjectionDomExceptionCode)
          ?error.nexusEntityProjectionDomExceptionCode:null
      };
      throw entityProjectionFailure(error,failureStage,failureDetails);
    }
  }
  async function readWorkspaceEntities(ownerId,options={}){
    const owner=entityOwnerKey(ownerId),signal=options.signal||null,
      allowAuthenticatedOwner=options.authenticatedOwnerRecovery===true;
    const throwIfAborted=()=>{
      if(!signal||!signal.aborted)return;
      const error=signal.reason instanceof Error?signal.reason:new Error('The active account changed during local workspace recovery.');
      if(!error.code)error.code='NEXUS_SYNC_CANCELLED';
      throw error;
    };
    const ownerIsReadable=()=>allowAuthenticatedOwner||committedOwnerId===owner;
    throwIfAborted();
    if(entityRemovalOwners.has(owner)||!enabled||!database||!ownerIsReadable())return null;
    const manifest=await transaction(['migrationMeta'],'readonly',(tx,set)=>{
      const request=tx.objectStore('migrationMeta').get(entityManifestKey(owner));
      request.onsuccess=()=>set(request.result||null);
    });
    throwIfAborted();
    const pending=options.pending===true;
    const generation=pending?manifest&&manifest.pendingGeneration:manifest&&manifest.activeGeneration;
    const recoveryIntentId=pending?String(options.recoveryIntentId||''):'';
    const rowCount=pending?manifest&&manifest.pendingRowCount:manifest&&manifest.rowCount;
    const sourceWorkspaceRevision=pending?manifest&&manifest.pendingSourceWorkspaceRevision:manifest&&manifest.sourceWorkspaceRevision;
    if(!manifest||manifest.status!=='ready'||!generation||
       (pending&&(!recoveryIntentId||manifest.pendingRecoveryIntentId!==recoveryIntentId)))return null;
    const workspaceRevision=await readWorkspaceRevision(owner);
    throwIfAborted();
    if(!Number.isSafeInteger(workspaceRevision)||Number(sourceWorkspaceRevision)!==workspaceRevision)return null;
    const prefix=entityRecordPrefix(owner,generation),upper=prefix+'\uffff';
    const keyRangeFactory=root&&root.IDBKeyRange;
    if(!keyRangeFactory||typeof keyRangeFactory.bound!=='function')return null;
    const collections=TRACKER_ENTITY_COLLECTIONS.concat(FEATURE_ENTITY_COLLECTIONS);
    const grouped=new Map(collections.map(collection=>[collection,[]]));
    let rowCountRead=0,trackerRoot=null,featureRoot=null,afterKey=null;
    while(true){
      throwIfAborted();
      if(!enabled||!ownerIsReadable()||entityRemovalOwners.has(owner))return null;
      const range=keyRangeFactory.bound(afterKey?afterKey+'\u0000':prefix,upper);
      const page=await transaction([WORKSPACES],'readonly',(tx,set)=>{
        const request=tx.objectStore(WORKSPACES).getAll(range,ENTITY_BATCH_SIZE);
        request.onsuccess=()=>set(request.result||[]);
      });
      throwIfAborted();
      for(const row of page){
        if(!row||row.entityRow!==true||row.ownerId!==owner||row.generation!==generation)continue;
        rowCountRead++;
        if(row.collection==='_meta'){
          if(row.entityId==='tracker'){if(trackerRoot)return null;trackerRoot=row;}
          else if(row.entityId==='features'){if(featureRoot)return null;featureRoot=row;}
          continue;
        }
        const bucket=grouped.get(row.collection);if(bucket)bucket.push(row);
      }
      if(page.length<ENTITY_BATCH_SIZE)break;
      afterKey=page[page.length-1]&&page[page.length-1].key;
      if(typeof afterKey!=='string'||!afterKey.startsWith(prefix))return null;
      await new Promise(resolve=>root.setTimeout(resolve,0));
    }
    throwIfAborted();
    if(!enabled||!ownerIsReadable()||entityRemovalOwners.has(owner))return null;
    const finalManifest=await readEntityManifest(owner),finalWorkspaceRevision=await readWorkspaceRevision(owner);
    throwIfAborted();
    const stillSelected=pending
      ?finalManifest&&finalManifest.pendingGeneration===generation&&finalManifest.pendingRecoveryIntentId===recoveryIntentId
      :finalManifest&&finalManifest.activeGeneration===generation;
    const finalExpectedRows=pending?finalManifest&&finalManifest.pendingRowCount:finalManifest&&finalManifest.rowCount;
    if(!stillSelected||!Number.isSafeInteger(finalWorkspaceRevision)||finalWorkspaceRevision!==workspaceRevision||
       finalManifest.status!=='ready'||Number(finalExpectedRows)!==Number(rowCount))return null;
    if(Number.isSafeInteger(Number(rowCount))&&rowCountRead!==Number(rowCount))return null;
    if(!trackerRoot||!featureRoot||!trackerRoot.value||!featureRoot.value)return null;
    const stateSnapshot={...trackerRoot.value},featureSnapshot={...featureRoot.value};
    for(const collection of collections){
      const target=TRACKER_ENTITY_COLLECTIONS.includes(collection)?stateSnapshot:featureSnapshot;
      target[collection]=grouped.get(collection).sort((a,b)=>a.position-b.position).map(row=>row.value);
    }
    return {ownerId:owner,generation,state:stateSnapshot,featureState:featureSnapshot,
      revision:pending?manifest.pendingSourceRevision:manifest.sourceRevision,rowCount:rowCountRead,
      workspaceRevision,manifestUpdatedAt:finalManifest.updatedAt||null,
      counts:pending?manifest.pendingCounts:manifest.counts,pending};
  }

  async function recoverPendingWorkspaceCompatibility(ownerId,options={}){
    const owner=entityOwnerKey(ownerId),signal=options.signal||null;
    const throwIfAborted=()=>{
      if(!signal||!signal.aborted)return;
      const error=signal.reason instanceof Error?signal.reason:new Error('The active account changed during local workspace recovery.');
      if(!error.code)error.code='NEXUS_SYNC_CANCELLED';
      throw error;
    };
    const readRecoveryState=()=>transaction(['migrationMeta'],'readonly',(tx,set)=>{
      const store=tx.objectStore('migrationMeta'),values={marker:null,manifest:null,cursor:null};
      let remaining=3;
      const finish=()=>{remaining--;if(remaining===0)set(values);};
      for(const [name,key] of [
        ['marker',entityCompatibilityHydrationKey(owner)],
        ['manifest',entityManifestKey(owner)],
        ['cursor',entityDeltaCursorKey(owner)]
      ]){
        const request=store.get(key);
        request.onsuccess=()=>{values[name]=request.result||null;finish();};
        request.onerror=()=>{values[name]=null;finish();};
      }
    });
    throwIfAborted();
    if(entityRemovalOwners.has(owner)||!enabled||!database)return {ok:false,pending:false,reason:'workspace-storage-unavailable'};
    const before=await readRecoveryState();
    throwIfAborted();
    if(!before.marker)return {ok:true,pending:false,ownerId:owner};
    const marker=before.marker,cursor=before.cursor,manifest=before.manifest;
    const validMarker=marker.ownerId===owner&&typeof marker.generation==='string'&&!!marker.generation&&
      Number.isSafeInteger(Number(marker.workspaceRevision))&&Number.isSafeInteger(Number(marker.remoteRevision))&&
      Number(marker.remoteRevision)>=0&&cursor&&cursor.key===entityDeltaCursorKey(owner)&&
      cursor.ownerId===owner&&cursor.generation===marker.generation&&
      Number(cursor.publishRevision)===Number(marker.remoteRevision)&&
      manifest&&manifest.ownerId===owner&&manifest.status==='ready'&&
      manifest.activeGeneration===marker.generation&&
      Number(manifest.sourceWorkspaceRevision)===Number(marker.workspaceRevision);
    if(!validMarker)return {ok:false,pending:true,ownerId:owner,reason:'compatibility-hydration-marker-unverified'};
    const workspace=await readWorkspaceEntities(owner,{signal,authenticatedOwnerRecovery:true});
    throwIfAborted();
    if(!workspace||workspace.ownerId!==owner||workspace.generation!==marker.generation||
       Number(workspace.workspaceRevision)!==Number(marker.workspaceRevision)||
       (workspace.manifestUpdatedAt||null)!==(manifest.updatedAt||null)){
      return {ok:false,pending:true,ownerId:owner,reason:'compatibility-entity-generation-unavailable'};
    }
    const after=await readRecoveryState();
    throwIfAborted();
    const current=after.marker,currentCursor=after.cursor,currentManifest=after.manifest;
    if(!current||current.ownerId!==owner||current.generation!==marker.generation||
       Number(current.workspaceRevision)!==Number(marker.workspaceRevision)||
       Number(current.remoteRevision)!==Number(marker.remoteRevision)||
       current.operationId!==marker.operationId||
       !currentCursor||currentCursor.generation!==workspace.generation||
       Number(currentCursor.publishRevision)!==Number(marker.remoteRevision)||
       !currentManifest||currentManifest.activeGeneration!==workspace.generation||
       (currentManifest.updatedAt||null)!==(workspace.manifestUpdatedAt||null)){
      return {ok:false,pending:true,ownerId:owner,reason:'compatibility-hydration-state-changed-during-read'};
    }
    return {ok:true,pending:true,ownerId:owner,generation:workspace.generation,
      remoteRevision:Number(currentCursor.publishRevision),state:workspace.state,
      featureState:workspace.featureState,
      proof:{ownerId:owner,generation:workspace.generation,
        remoteRevision:Number(currentCursor.publishRevision)}};
  }

  async function clearWorkspaceEntityHydrationPending(proof){
    if(!proof||typeof proof.ownerId!=='string'||!proof.ownerId||
       typeof proof.generation!=='string'||!proof.generation||
       !Number.isSafeInteger(Number(proof.remoteRevision)))return false;
    const owner=entityOwnerKey(proof.ownerId);
    const cleared=await transaction(['migrationMeta'],'readwrite',(tx,set)=>{
      const store=tx.objectStore('migrationMeta'),key=entityCompatibilityHydrationKey(owner);
      const request=store.get(key);
      request.onsuccess=()=>{
        const marker=request.result||null;
        if(marker&&marker.ownerId===owner&&marker.generation===proof.generation&&
           Number(marker.remoteRevision)===Number(proof.remoteRevision))store.delete(key);
        set(!marker||(marker.ownerId===owner&&marker.generation===proof.generation&&
          Number(marker.remoteRevision)===Number(proof.remoteRevision)));
      };
    });
    await refreshWorkspaceHydrationPending(committedOwnerId);
    return cleared;
  }

  // Read both small metadata roots without scanning the record collection. The
  // entity generation is only current when its owner and generation markers match.
  function readWorkspaceEntityRoots(ownerId,generation){
    const owner=entityOwnerKey(ownerId);
    if(!enabled||!database||committedOwnerId!==owner)return Promise.resolve(null);
    return transaction([WORKSPACES],'readonly',(tx,set)=>{
      const store=tx.objectStore(WORKSPACES);
      const trackerRequest=store.get(entityRecordKey(owner,generation,'_meta','tracker'));
      const featureRequest=store.get(entityRecordKey(owner,generation,'_meta','features'));
      const values={tracker:null,features:null};let remaining=2,invalid=false;
      const complete=()=>{
        remaining--;
        if(remaining!==0)return;
        set(invalid?null:values);
      };
      trackerRequest.onsuccess=()=>{
        const row=trackerRequest.result;
        if(!row||row.entityRow!==true||row.ownerId!==owner||row.generation!==generation||
           row.collection!=='_meta'||row.entityId!=='tracker'||
           !row.value||typeof row.value!=='object'||Array.isArray(row.value))invalid=true;
        else values.tracker=row.value;
        complete();
      };
      featureRequest.onsuccess=()=>{
        const row=featureRequest.result;
        if(!row||row.entityRow!==true||row.ownerId!==owner||row.generation!==generation||
           row.collection!=='_meta'||row.entityId!=='features'||
           !row.value||typeof row.value!=='object'||Array.isArray(row.value))invalid=true;
        else values.features=row.value;
        complete();
      };
    });
  }

  function stableEntityOperationJson(value){
    if(Array.isArray(value))return '['+value.map(stableEntityOperationJson).join(',')+']';
    if(value&&typeof value==='object'){
      return '{'+Object.keys(value).sort().map(key=>
        JSON.stringify(key)+':'+stableEntityOperationJson(value[key])).join(',')+'}';
    }
    return JSON.stringify(value);
  }

  async function fingerprintEntityOperation(changes){
    const payload=changes.map(change=>({
      collection:change.collection,id:change.id,operation:change.operation,
      position:change.position,
      ...(change.operation==='put'?{value:change.value}:{})
    }));
    let normalizedJson;
    try{normalizedJson=JSON.parse(JSON.stringify(payload));}
    catch(_){throw new Error('Entity-delta changes must be JSON-compatible before an idempotency fingerprint can be created.');}
    const canonical=stableEntityOperationJson(normalizedJson);
    const cryptoApi=root&&root.crypto,Encoder=root&&root.TextEncoder;
    if(!cryptoApi||!cryptoApi.subtle||typeof cryptoApi.subtle.digest!=='function'||
       typeof Encoder!=='function'){
      throw new Error('Secure SHA-256 support is unavailable; entity-delta writes are paused.');
    }
    const digest=await cryptoApi.subtle.digest('SHA-256',new Encoder().encode(canonical));
    let fingerprint='';
    for(const byte of new Uint8Array(digest))fingerprint+=byte.toString(16).padStart(2,'0');
    return fingerprint;
  }

  async function fingerprintWorkspaceOperation(operation){
    const payload={ownerId:operation.ownerId,operationId:operation.operationId,
      operationType:operation.operationType,payloadVersion:operation.payloadVersion,
      generation:typeof operation.generation==='string'&&operation.generation?operation.generation:null,
      baseRevision:operation.baseRevision,sequence:operation.sequence,
      dependsOn:Array.isArray(operation.dependsOn)?operation.dependsOn:[],
      payload:operation.payload,changes:operation.changes||null,
      trackerRoot:operation.trackerRoot||null,featureRoot:operation.featureRoot||null,
      replaceEntities:operation.replaceEntities===true};
    let canonical;
    try{canonical=JSON.stringify(payload);if(typeof canonical!=='string')throw new Error('invalid');}
    catch(_){throw new Error('Workspace outbox operations must be JSON-compatible before a durable payload hash can be created.');}
    const cryptoApi=root&&root.crypto,Encoder=root&&root.TextEncoder;
    if(!cryptoApi||!cryptoApi.subtle||typeof cryptoApi.subtle.digest!=='function'||typeof Encoder!=='function')
      throw new Error('Secure SHA-256 support is unavailable; workspace outbox persistence is paused.');
    const digest=await cryptoApi.subtle.digest('SHA-256',new Encoder().encode(canonical));
    let fingerprint='';for(const byte of new Uint8Array(digest))fingerprint+=byte.toString(16).padStart(2,'0');
    return fingerprint;
  }

  async function fingerprintEntityOutboxGroups(groups){
    const normalized=(Array.isArray(groups)?groups:[]).map(group=>({
      operationId:String(group&&group.operationId||''),
      firstSequence:Number(group&&group.firstSequence),
      lastSequence:Number(group&&group.lastSequence),
      changeCount:Number(group&&group.changeCount),
      changes:(Array.isArray(group&&group.changes)?group.changes:[]).map(change=>({
        collection:change.collection,id:change.id,operation:change.operation,
        position:change.position,
        ...(change.operation==='put'?{value:change.value}:{})
      }))
    }));
    const canonical=stableEntityOperationJson(normalized);
    const cryptoApi=root&&root.crypto,Encoder=root&&root.TextEncoder;
    if(!cryptoApi||!cryptoApi.subtle||typeof cryptoApi.subtle.digest!=='function'||
       typeof Encoder!=='function'){
      throw new Error('Secure SHA-256 support is unavailable; recovery cannot prove the pending outbox.');
    }
    const digest=await cryptoApi.subtle.digest('SHA-256',new Encoder().encode(canonical));
    let fingerprint='';
    for(const byte of new Uint8Array(digest))fingerprint+=byte.toString(16).padStart(2,'0');
    return fingerprint;
  }

  async function writeWorkspaceEntityChanges(ownerId,changes,options={}){
    const owner=entityOwnerKey(ownerId);
    if(entityRemovalOwners.has(owner))throw new Error('This account workspace is being permanently deleted.');
    if(!enabled||!database)throw new Error('IndexedDB must be enabled before incremental entity writes can run.');
    if(committedOwnerId!==owner)throw new Error('The active account does not match the requested entity write owner.');
    if(entityRecoveryLockedOwners.has(owner))throw new Error('An entity-delta recovery is pending; new entity writes are paused.');
    if(!Array.isArray(changes)||!changes.length||changes.length>1000)throw new Error('Provide between 1 and 1,000 entity changes.');
    const changeIdentitySet=new Set();
    const normalized=changes.map(change=>{
      if(!change||!ALL_ENTITY_COLLECTIONS.has(change.collection)||
         typeof change.id!=='string'||!change.id||change.id.length>512||
         !['put','delete'].includes(change.operation)){
        throw new Error('An entity change contains an unsupported collection, ID, or operation.');
      }
      const isMeta=ENTITY_META_COLLECTIONS.includes(change.collection);
      if(isMeta&&change.operation!=='put')throw new Error('Workspace metadata roots cannot be deleted by an entity delta.');
      if(change.operation==='put'&&(!Object.prototype.hasOwnProperty.call(change,'value')||
         change.value===undefined))throw new Error('A put operation requires a record value.');
      if(change.operation==='put'&&!isMeta&&change.position!==null&&change.position!==undefined&&
         change.position!=='prepend'&&(!Number.isSafeInteger(change.position)||change.position<0)){
        throw new Error('A record put requires a valid append, prepend, or stable position.');
      }
      const identity=change.collection+'\u0000'+change.id;
      if(changeIdentitySet.has(identity))throw new Error('An entity operation cannot change the same record more than once.');
      changeIdentitySet.add(identity);
      const storageCollection=change.collection==='trackerMeta'||change.collection==='featureMeta'?'_meta':change.collection;
      const storageId=change.collection==='trackerMeta'?'tracker':change.collection==='featureMeta'?'features':change.id;
      return {collection:change.collection,id:change.id,storageCollection,storageId,operation:change.operation,
        value:change.value,position:isMeta?0:(change.operation==='put'?(change.position==='prepend'?'prepend':(change.position??null)):null),
        positionMode:isMeta?'meta':(change.operation==='put'?
          (change.position===null||change.position===undefined?'append':
            (change.position==='prepend'?'prepend':'absolute')):'none')};
    });
    const operationId=String(options.operationId||(
      root&&root.crypto&&typeof root.crypto.randomUUID==='function'?root.crypto.randomUUID():
      Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)
    ));
    if(!operationId||operationId.length>160)throw new Error('A valid idempotency operation ID is required.');
    const payloadFingerprint=await fingerprintEntityOperation(normalized);
    const manifestKey=entityManifestKey(owner),sequenceKey=entitySequenceKey(owner);
    const markerKey=entityOperationKey(owner,operationId);
    return transaction([WORKSPACES,'migrationMeta','outbox'],'readwrite',(tx,set)=>{
      const entities=tx.objectStore(WORKSPACES),meta=tx.objectStore('migrationMeta'),outbox=tx.objectStore('outbox');
      const manifestRequest=meta.get(manifestKey),sequenceRequest=meta.get(sequenceKey),
        markerRequest=outbox.get(markerKey),workspaceRequest=entities.get(workspaceKey(owner));
      const values={manifest:null,sequence:null,marker:null,workspace:null};let coreRemaining=4,started=false;
      const applyChanges=existingRows=>{
        const manifest=values.manifest,sequence=Math.max(0,Number(values.sequence&&values.sequence.value)||0);
        let next=sequence,rowDelta=0;
        const countDeltas={},positionBounds={...(manifest.positionBounds||{})};
        const firstSequence=sequence+1;
        for(let index=0;index<normalized.length;index++){
          const change=normalized[index],existing=existingRows[index];
          const key=entityRecordKey(owner,manifest.activeGeneration,change.storageCollection,change.storageId);
          let position=change.position;
          if(change.operation==='put'){
            if(position===null)position=existing&&Number.isSafeInteger(existing.position)
              ?existing.position:(Number(positionBounds[change.collection]?.max??-1)+1);
            else if(position==='prepend')position=Number(positionBounds[change.collection]?.min??0)-1;
            if(!existing){
              rowDelta++;
              if(!ENTITY_META_COLLECTIONS.includes(change.collection)){
                countDeltas[change.collection]=(countDeltas[change.collection]||0)+1;
                const bounds=positionBounds[change.collection]||(positionBounds[change.collection]={min:position,max:position});
                bounds.min=Math.min(bounds.min,position);
                bounds.max=Math.max(bounds.max,position);
              }
            }
            entities.put({key,ownerId:owner,generation:manifest.activeGeneration,entityRow:true,
              collection:change.storageCollection,entityId:change.storageId,position,value:change.value});
          }else if(existing){
            entities.delete(key);rowDelta--;
            countDeltas[change.collection]=(countDeltas[change.collection]||0)-1;
          }
          next++;
          outbox.put({key:entityOutboxKey(owner,next),ownerId:owner,generation:manifest.activeGeneration,
            kind:'change',sequence:next,operationId,collection:change.collection,
            entityId:change.id,operation:change.operation,
            value:change.operation==='put'?change.value:undefined,position,
            positionMode:change.positionMode,createdAt:timestamp()});
        }
        const counts={...(manifest.counts||{})};
        for(const [collection,delta] of Object.entries(countDeltas)){
          counts[collection]=Math.max(0,(Number(counts[collection])||0)+delta);
        }
        meta.put({...manifest,rowCount:Math.max(2,(Number(manifest.rowCount)||2)+rowDelta),
          counts,positionBounds,updatedAt:timestamp()});
        meta.put({key:sequenceKey,ownerId:owner,value:next,updatedAt:timestamp()});
        outbox.put({key:markerKey,ownerId:owner,generation:manifest.activeGeneration,
          kind:'operation-marker',operationId,firstSequence,lastSequence:next,
          count:normalized.length,payloadFingerprint,createdAt:timestamp()});
        // Index the idempotency marker by its final sequence so acknowledgement
        // can remove only markers covered by the confirmed page.
        outbox.put({key:entityOperationSequenceKey(owner,next,operationId),ownerId,
          generation:manifest.activeGeneration,kind:'operation-marker-sequence',
          operationId,lastSequence:next,createdAt:timestamp()});
        set({ownerId,operationId,replayed:false,firstSequence,lastSequence:next,count:normalized.length});
      };
      const startChanges=()=>{
        if(started||coreRemaining!==0)return;
        started=true;
        const manifest=values.manifest,row=values.workspace;
        const workspaceRevision=row&&Number.isSafeInteger(Number(row.workspaceRevision))
          ?Number(row.workspaceRevision):(row&&Number.isSafeInteger(Number(row.revision))?Number(row.revision):null);
        const manifestWorkspaceRevision=Number(manifest&&manifest.sourceWorkspaceRevision);
        const expectedWorkspaceRevision=Number(options.expectedWorkspaceRevision);
        const expectedManifestWorkspaceRevision=Number(options.expectedManifestWorkspaceRevision);
        const sequence=Math.max(0,Number(values.sequence&&values.sequence.value)||0);
        const revisionMatches=Number.isSafeInteger(manifestWorkspaceRevision)&&(
          manifestWorkspaceRevision===workspaceRevision||
          (Number.isSafeInteger(expectedWorkspaceRevision)&&expectedWorkspaceRevision===workspaceRevision&&
           Number.isSafeInteger(expectedManifestWorkspaceRevision)&&
           expectedManifestWorkspaceRevision===manifestWorkspaceRevision&&
           workspaceRevision===manifestWorkspaceRevision+1));
        if(!manifest||manifest.ownerId!==owner||!['ready','updating'].includes(manifest.status)||
           !manifest.activeGeneration||!validWorkspaceRow(row,owner)||
           !Number.isSafeInteger(workspaceRevision)||!revisionMatches||
           (values.sequence&&values.sequence.ownerId!==owner)){
          // A snapshot replacement and an entity write share the WORKSPACES store.
          // Reject a stale projection inside this transaction so a late direct/outbox
          // writer cannot append changes that no longer belong to the active snapshot.
          try{tx.abort();}catch(_){}
          return;
        }
        if(values.marker){
          const marker=values.marker;
          const first=Number(marker.firstSequence),last=Number(marker.lastSequence),count=Number(marker.count);
          if(marker.ownerId!==owner||marker.kind!=='operation-marker'||marker.operationId!==operationId||
             typeof marker.generation!=='string'||!marker.generation||
             !Number.isSafeInteger(first)||first<1||!Number.isSafeInteger(last)||last<first||
             !Number.isSafeInteger(count)||count<1||last-first+1!==count||last>sequence){
            try{tx.abort();}catch(_){}
            return;
          }
          if(marker.generation===manifest.activeGeneration){
            if(count!==normalized.length||typeof marker.payloadFingerprint!=='string'||
               !/^[a-f0-9]{64}$/.test(marker.payloadFingerprint)||
               marker.payloadFingerprint!==payloadFingerprint){
              // An operation ID is an idempotency key for the entire normalized
              // payload, not merely its change count. Older markers without a digest
              // fail closed so they cannot authorize a different same-sized replay.
              try{tx.abort();}catch(_){}
              return;
            }
            set({ownerId,operationId,replayed:true,firstSequence:first,lastSequence:last,count});
            return;
          }
          // Best-effort generation pruning can be interrupted. A marker from an old
          // generation must not suppress a new operation that reuses the same ID.
          outbox.delete(markerKey);
          outbox.delete(entityOperationSequenceKey(owner,last,operationId));
        }
        const existingRows=new Array(normalized.length);let remaining=normalized.length;
        normalized.forEach((change,index)=>{
          const key=entityRecordKey(owner,manifest.activeGeneration,change.storageCollection,change.storageId);
          const request=entities.get(key);
          request.onsuccess=()=>{
            existingRows[index]=request.result||null;
            remaining--;
            if(remaining===0)applyChanges(existingRows);
          };
        });
      };
      manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;coreRemaining--;startChanges();};
      sequenceRequest.onsuccess=()=>{values.sequence=sequenceRequest.result||null;coreRemaining--;startChanges();};
      markerRequest.onsuccess=()=>{values.marker=markerRequest.result||null;coreRemaining--;startChanges();};
      workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;coreRemaining--;startChanges();};
    });
  }
  async function readWorkspaceEntityOutbox(ownerId,afterSequence=0,limit=100){
    const owner=entityOwnerKey(ownerId),after=Math.max(0,Number(afterSequence)||0),size=Math.max(1,Math.min(1000,Number(limit)||100));
    if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner)return [];
    const manifest=await readEntityManifest(owner);
    if(!manifest||manifest.status!=='ready'||!manifest.activeGeneration)return [];
    const workspaceRevision=await readWorkspaceRevision(owner);
    // A compatibility snapshot may have committed while its entity projection task
    // is still queued. Its old outbox must not be published against the newer snapshot.
    if(!Number.isSafeInteger(workspaceRevision)||
       Number(manifest.sourceWorkspaceRevision)!==workspaceRevision)return [];
    const sequenceRange=entityOutboxSequenceRange(owner,after);
    // Do not fall back to an unbounded prefix read on browsers without IDBKeyRange.
    if(!sequenceRange)return [];
    const rows=await transaction(['outbox'],'readonly',(tx,set)=>{
      const request=tx.objectStore('outbox').getAll(sequenceRange,size);
      request.onsuccess=()=>set(request.result||[]);
    });
    if(!enabled||committedOwnerId!==owner)return [];
    // Account handoff, snapshot replacement, or generation rebuild may have raced
    // the page read. Revalidate before exposing queued changes to a cloud writer.
    const finalManifest=await readEntityManifest(owner);
    const finalWorkspaceRevision=await readWorkspaceRevision(owner);
    if(!finalManifest||finalManifest.status!=='ready'||
       finalManifest.activeGeneration!==manifest.activeGeneration||
       Number(finalManifest.sourceWorkspaceRevision)!==workspaceRevision||
       finalWorkspaceRevision!==workspaceRevision)return [];
    return rows.filter(row=>row&&row.ownerId===owner&&
      row.generation===manifest.activeGeneration&&row.kind==='change'&&Number(row.sequence)>after);
  }
  async function readWorkspacePendingOperations(ownerId,limit=100,options={}){
    const owner=entityOwnerKey(ownerId),size=Math.max(1,Math.min(MAX_PENDING_WORKSPACE_OPERATIONS,Math.floor(Number(limit)||100)));
    if(!owner||!enabled||!database||entityRemovalOwners.has(owner))return {ok:false,reason:'workspace_outbox_owner_unavailable'};
    const range=entityPrefixRange(workspaceOperationOutboxPrefix(owner));
    if(!range)return {ok:false,reason:'workspace_outbox_key_range_unavailable'};
    const snapshot=await transaction(['migrationMeta',WORKSPACES,'outbox'],'readonly',(tx,set)=>{
      const meta=tx.objectStore('migrationMeta'),workspaces=tx.objectStore(WORKSPACES),outbox=tx.objectStore('outbox');
      const manifestRequest=meta.get(entityManifestKey(owner));
      const cursorRequest=meta.get(entityDeltaCursorKey(owner));
      const workspaceRequest=workspaces.get(workspaceKey(owner));
      const rowsRequest=outbox.getAll(range,MAX_PENDING_WORKSPACE_OPERATIONS+1);
      const values={manifest:null,cursor:null,workspace:null,rows:null};let remaining=4;
      const finish=()=>{remaining--;if(remaining===0)set(values);};
      manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;finish();};
      cursorRequest.onsuccess=()=>{values.cursor=cursorRequest.result||null;finish();};
      workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;finish();};
      rowsRequest.onsuccess=()=>{values.rows=rowsRequest.result||[];finish();};
      for(const request of [manifestRequest,cursorRequest,workspaceRequest,rowsRequest]){
        request.onerror=()=>{try{tx.abort();}catch(_){}};
      }
    });
    if(!enabled||committedOwnerId!==owner||entityRemovalOwners.has(owner))return {ok:false,reason:'workspace_outbox_owner_changed'};
    const rawRows=snapshot.rows||[];
    if(rawRows.some(row=>!row||row.kind!=='workspace-operation'||row.ownerId!==owner)){
      return {ok:false,ownerId:owner,reason:'workspace_outbox_invalid_owner_record',operations:rawRows};
    }
    const rows=rawRows;
    const unresolved=rows.filter(row=>row.deliveryState!=='acknowledged');
    if(!unresolved.length)return {ok:true,ownerId:owner,operations:[],hasMore:false};
    const failRead=(reason)=>({ok:false,ownerId:owner,reason,operations:unresolved});
    if(rows.length>MAX_PENDING_WORKSPACE_OPERATIONS)return failRead('workspace_outbox_limit_exceeded');
    const manifest=snapshot.manifest,workspace=snapshot.workspace,cursor=snapshot.cursor;
    const allowSnapshotRead=options&&options.allowStaleProjection===true&&options.mode==='snapshot';
    if(!manifest||manifest.ownerId!==owner||manifest.status!=='ready'||
       typeof manifest.activeGeneration!=='string'||!manifest.activeGeneration){
      return failRead('workspace_outbox_generation_unavailable');
    }
    if(!validWorkspaceRow(workspace,owner))return failRead('workspace_outbox_workspace_unavailable');
    const workspaceRevision=workspace.workspaceRevision!==null&&workspace.workspaceRevision!==undefined&&
      Number.isSafeInteger(Number(workspace.workspaceRevision))
      ?Number(workspace.workspaceRevision)
      :(workspace.revision!==null&&workspace.revision!==undefined&&
        Number.isSafeInteger(Number(workspace.revision))?Number(workspace.revision):null);
    const projectionRevision=Number(manifest.sourceWorkspaceRevision);
    const projectionSnapshotRevision=manifest.sourceWorkspaceSnapshotRevision===undefined||
      manifest.sourceWorkspaceSnapshotRevision===null?null:Number(manifest.sourceWorkspaceSnapshotRevision);
    const projectionStale=!Number.isSafeInteger(workspaceRevision)||
      !Number.isSafeInteger(projectionRevision)||projectionRevision>workspaceRevision||
      unresolved.some(row=>!Number.isSafeInteger(Number(row.workspaceRevision))||
        Number(row.workspaceRevision)>(Number.isSafeInteger(projectionRevision)?projectionRevision:-1));
    // Compatibility-only snapshot changes can advance the durable workspace
    // revision without changing entity records. Keep the outbox readable in that
    // interval; waitForWorkspaceEntitySync fences Delta delivery until the
    // manifest's sourceWorkspaceSnapshotRevision catches up, and acknowledgement
    // rechecks the exact storage revision atomically.
    if(projectionStale&&!allowSnapshotRead){
      return failRead('workspace_outbox_projection_stale');
    }
    if(allowSnapshotRead&&(!Number.isSafeInteger(workspaceRevision)||
       unresolved.some(row=>!Number.isSafeInteger(Number(row.workspaceRevision))||
         Number(row.workspaceRevision)>workspaceRevision))){
      return failRead('workspace_outbox_workspace_revision_mismatch');
    }
    if(cursor&&!allowSnapshotRead){
      const publishRevision=Number(cursor.publishRevision),remoteHeadRevision=Number(cursor.remoteHeadRevision),
        acknowledgedSequence=Number(cursor.acknowledgedSequence);
      const cursorWorkspaceRevision=cursor.workspaceRevision!==null&&cursor.workspaceRevision!==undefined
        ?Number(cursor.workspaceRevision):NaN;
      if(cursor.key!==entityDeltaCursorKey(owner)||cursor.ownerId!==owner||cursor.protocolVersion!==1||
         cursor.generation!==manifest.activeGeneration||
         !Number.isSafeInteger(cursorWorkspaceRevision)||cursorWorkspaceRevision<0||
         cursorWorkspaceRevision>workspaceRevision||
         typeof cursor.snapshotUpdatedAt!=='string'||!cursor.snapshotUpdatedAt||
         !Number.isSafeInteger(publishRevision)||publishRevision<0||
         !Number.isSafeInteger(remoteHeadRevision)||remoteHeadRevision<publishRevision||
         !Number.isSafeInteger(acknowledgedSequence)||acknowledgedSequence<0||
         typeof cursor.requiresPull!=='boolean'||
         cursor.requiresPull!==(remoteHeadRevision>publishRevision)){
        return failRead('workspace_outbox_cursor_mismatch');
      }
      if(cursor.requiresPull)return failRead('workspace_outbox_cursor_requires_pull');
    }
    const allowedStates=new Set(['pending','in_flight','awaiting_receipt','conflict','recovery_required','acknowledged']);
    const operations=unresolved.slice().sort((a,b)=>Number(a.sequence)-Number(b.sequence));
    let previousSequence=0;
    for(const row of operations){
      if(row.recordVersion!==1||row.protocolVersion!==1)return failRead('workspace_outbox_unsupported_version');
      if(row.generation!==manifest.activeGeneration)return failRead('workspace_outbox_generation_mismatch');
      if(row.workspaceRevision===null||row.workspaceRevision===undefined||
         !Number.isSafeInteger(Number(row.workspaceRevision))||
         !Number.isSafeInteger(Number(row.sequence))||Number(row.sequence)<=previousSequence||
         typeof row.operationId!=='string'||!row.operationId||
         typeof row.requestHash!=='string'||!/^[a-f0-9]{64}$/.test(row.requestHash)||
         !Array.isArray(row.dependsOn)||!allowedStates.has(row.deliveryState)){
        return failRead('workspace_outbox_invalid_record');
      }
      previousSequence=Number(row.sequence);
      if(row.deliveryState==='recovery_required'||row.deliveryState==='conflict'){
        return failRead('workspace_outbox_recovery_required');
      }
    }
    return {ok:true,ownerId:owner,generation:manifest.activeGeneration,workspaceRevision,
      cursor:cursor||null,operations:operations.slice(0,size),hasMore:operations.length>size};
  }


  async function acknowledgeWorkspacePendingOperations(ownerId,proof={}){
    const owner=entityOwnerKey(ownerId),mode=String(proof&&proof.mode||''),
      expectedWorkspaceRevision=Number(proof&&proof.workspaceRevision),
      expectedStorageRevision=Number(proof&&proof.storageRevision);
    if(!owner||!['delta','snapshot'].includes(mode)||
       !Number.isSafeInteger(expectedWorkspaceRevision)||expectedWorkspaceRevision<0||
       !Number.isSafeInteger(expectedStorageRevision)||expectedStorageRevision<0){
      return {ok:false,reason:'workspace_outbox_acknowledgement_proof_invalid',acknowledgedCount:0};
    }
    if(!enabled||!database||committedOwnerId!==owner||entityRemovalOwners.has(owner)){
      return {ok:false,reason:'workspace_outbox_owner_unavailable',acknowledgedCount:0};
    }
    const range=entityPrefixRange(workspaceOperationOutboxPrefix(owner));
    if(!range)return {ok:false,reason:'workspace_outbox_key_range_unavailable',acknowledgedCount:0};
    if(proof.remoteReadbackVerified!==true||
       (mode==='snapshot'&&(proof.localWorkspaceMatched!==true||
         typeof proof.snapshotUpdatedAt!=='string'||!proof.snapshotUpdatedAt))||
       (mode==='delta'&&(proof.deltaOutboxEmpty!==true||
         typeof proof.snapshotUpdatedAt!=='string'||!proof.snapshotUpdatedAt||
         !Number.isSafeInteger(Number(proof.serverRevision))||
         !Number.isSafeInteger(Number(proof.serverHeadRevision))||
         Number(proof.serverRevision)<0||
         Number(proof.serverHeadRevision)!==Number(proof.serverRevision)))){
      return {ok:false,reason:'workspace_outbox_remote_delivery_unverified',acknowledgedCount:0};
    }
    return transaction(['migrationMeta',WORKSPACES,'outbox'],'readwrite',(tx,set)=>{
      const meta=tx.objectStore('migrationMeta'),workspaces=tx.objectStore(WORKSPACES),
        outbox=tx.objectStore('outbox');
      const values={manifest:null,cursor:null,workspace:null,rows:null};
      let remaining=mode==='delta'?4:3,finished=false;
      const finish=()=>{
        remaining--;
        if(remaining!==0||finished)return;
        finished=true;
        if(!enabled||committedOwnerId!==owner||entityRemovalOwners.has(owner)){
          set({ok:false,reason:'workspace_outbox_owner_changed',acknowledgedCount:0});return;
        }
        const manifest=values.manifest,workspace=values.workspace,rows=values.rows||[];
        if(rows.length>MAX_PENDING_WORKSPACE_OPERATIONS||
           rows.some(row=>!row||row.kind!=='workspace-operation'||row.ownerId!==owner||
             typeof row.key!=='string'||!row.key.startsWith(workspaceOperationOutboxPrefix(owner)))){
          set({ok:false,reason:'workspace_outbox_invalid_owner_record',acknowledgedCount:0});return;
        }
        const unresolved=rows.filter(row=>row.deliveryState!=='acknowledged');
        if(!unresolved.length){
          set({ok:true,ownerId:owner,mode,acknowledgedCount:0,
            workspaceRevision:expectedWorkspaceRevision,storageRevision:expectedStorageRevision});
          return;
        }
        if(!manifest||manifest.ownerId!==owner||manifest.status!=='ready'||
           typeof manifest.activeGeneration!=='string'||!manifest.activeGeneration||
           !validWorkspaceRow(workspace,owner)){
          set({ok:false,reason:'workspace_outbox_projection_unavailable',acknowledgedCount:0});return;
        }
        const currentWorkspaceRevision=workspace.workspaceRevision!==null&&
          workspace.workspaceRevision!==undefined&&
          Number.isSafeInteger(Number(workspace.workspaceRevision))
          ?Number(workspace.workspaceRevision)
          :(Number.isSafeInteger(Number(workspace.revision))?Number(workspace.revision):null);
        const currentStorageRevision=Number(workspace.revision);
        if(currentWorkspaceRevision!==expectedWorkspaceRevision||
           currentStorageRevision!==expectedStorageRevision){
          set({ok:false,reason:'workspace_outbox_workspace_changed',acknowledgedCount:0});return;
        }
        if(mode==='delta'){
          const projectionSnapshotRevision=Number(manifest.sourceWorkspaceSnapshotRevision);
          if(Number(manifest.sourceWorkspaceRevision)!==currentWorkspaceRevision||
             (manifest.sourceWorkspaceSnapshotRevision===undefined
               ?proof.legacyStorageRevisionVerified!==true
               :(!Number.isSafeInteger(projectionSnapshotRevision)||projectionSnapshotRevision!==currentStorageRevision))){
            set({ok:false,reason:'workspace_outbox_projection_not_current',acknowledgedCount:0});return;
          }
          const cursor=values.cursor,publishRevision=Number(proof.serverRevision),
            headRevision=Number(proof.serverHeadRevision);
          if(!cursor||cursor.key!==entityDeltaCursorKey(owner)||cursor.ownerId!==owner||
             cursor.protocolVersion!==1||cursor.generation!==manifest.activeGeneration||
             Number(cursor.workspaceRevision)!==currentWorkspaceRevision||
             cursor.snapshotUpdatedAt!==proof.snapshotUpdatedAt||
             Number(cursor.publishRevision)!==publishRevision||
             Number(cursor.remoteHeadRevision)!==headRevision||
             cursor.requiresPull!==false){
            set({ok:false,reason:'workspace_outbox_delta_cursor_not_current',acknowledgedCount:0});return;
          }
        }
        const sorted=unresolved.slice().sort((a,b)=>Number(a.sequence)-Number(b.sequence));
        let previousSequence=0;
        const allIds=new Set(rows.filter(row=>typeof row.operationId==='string').map(row=>row.operationId));
        for(const row of sorted){
          if(row.recordVersion!==1||row.protocolVersion!==1||
             row.generation!==manifest.activeGeneration||
             !Number.isSafeInteger(Number(row.workspaceRevision))||
             Number(row.workspaceRevision)>currentWorkspaceRevision||
             !Number.isSafeInteger(Number(row.sequence))||Number(row.sequence)<=previousSequence||
             typeof row.operationId!=='string'||!row.operationId||
             typeof row.requestHash!=='string'||!/^[a-f0-9]{64}$/.test(row.requestHash)||
             !Array.isArray(row.dependsOn)||
             !['pending','in_flight','awaiting_receipt'].includes(row.deliveryState)||
             (row.storageRevision!==undefined&&
              (!Number.isSafeInteger(Number(row.storageRevision))||
               Number(row.storageRevision)>currentStorageRevision))||
             row.dependsOn.some(id=>typeof id!=='string'||!allIds.has(id))){
            set({ok:false,reason:'workspace_outbox_operation_not_acknowledgeable',acknowledgedCount:0});return;
          }
          previousSequence=Number(row.sequence);
        }
        const latest=sorted[sorted.length-1];
        const latestStorageRevisionMatches=latest&&latest.storageRevision!==undefined&&latest.storageRevision!==null
          ?Number(latest.storageRevision)===currentStorageRevision
          :proof.legacyStorageRevisionVerified===true;
        if(!latest||latest.operationId!==proof.latestOperationId||
           latest.requestHash!==proof.latestRequestHash||
           Number(latest.sequence)!==Number(proof.latestSequence)||!latestStorageRevisionMatches){
          set({ok:false,reason:'workspace_outbox_latest_operation_changed',acknowledgedCount:0});return;
        }
        const acknowledgedAt=timestamp(),targetRevision=mode==='delta'
          ?Number(proof.serverRevision)
          :(Number.isSafeInteger(Number(proof.targetRevision))?Number(proof.targetRevision):null);
        for(const row of sorted){
          outbox.put({...row,deliveryState:'acknowledged',targetRevision,
            acknowledgement:{
              ownerId:owner,mode,operationId:row.operationId,requestHash:row.requestHash,
              workspaceRevision:currentWorkspaceRevision,storageRevision:currentStorageRevision,
              snapshotUpdatedAt:proof.snapshotUpdatedAt,
              serverRevision:mode==='delta'?Number(proof.serverRevision):null,
              serverHeadRevision:mode==='delta'?Number(proof.serverHeadRevision):null,
              latestOperationId:latest.operationId,acknowledgedAt
            },updatedAt:acknowledgedAt});
        }
        set({ok:true,ownerId:owner,mode,acknowledgedCount:sorted.length,
          throughSequence:Number(latest.sequence),latestOperationId:latest.operationId,
          workspaceRevision:currentWorkspaceRevision,storageRevision:currentStorageRevision,
          targetRevision});
      };
      const manifestRequest=meta.get(entityManifestKey(owner)),
        workspaceRequest=workspaces.get(workspaceKey(owner)),
        rowsRequest=outbox.getAll(range,MAX_PENDING_WORKSPACE_OPERATIONS+1);
      manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;finish();};
      workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;finish();};
      rowsRequest.onsuccess=()=>{values.rows=rowsRequest.result||[];finish();};
      for(const request of [manifestRequest,workspaceRequest,rowsRequest]){
        request.onerror=()=>{try{tx.abort();}catch(_){}};
      }
      if(mode==='delta'){
        const cursorRequest=meta.get(entityDeltaCursorKey(owner));
        cursorRequest.onsuccess=()=>{values.cursor=cursorRequest.result||null;finish();};
        cursorRequest.onerror=()=>{try{tx.abort();}catch(_){}};
      }
    });
  }

  async function bindWorkspacePendingOperations(ownerId){
    const owner=entityOwnerKey(ownerId);
    if(!enabled||!database||committedOwnerId!==owner||entityRemovalOwners.has(owner)){
      return {ok:false,reason:'workspace_outbox_owner_unavailable'};
    }
    const manifest=await readEntityManifest(owner),workspaceRevision=await readWorkspaceRevision(owner),
      workspaceSnapshotRevision=await readWorkspaceSnapshotRevision(owner);
    if(!manifest||manifest.ownerId!==owner||manifest.status!=='ready'||
       typeof manifest.activeGeneration!=='string'||!manifest.activeGeneration||
       !Number.isSafeInteger(workspaceRevision)||
       Number(manifest.sourceWorkspaceRevision)!==workspaceRevision||
       (manifest.sourceWorkspaceSnapshotRevision!==undefined&&
        Number(manifest.sourceWorkspaceSnapshotRevision)!==workspaceSnapshotRevision)){
      return {ok:false,reason:'workspace_outbox_projection_not_current',boundCount:0};
    }
    const cursor=await transaction(['migrationMeta'],'readonly',(tx,set)=>{
      const request=tx.objectStore('migrationMeta').get(entityDeltaCursorKey(owner));
      request.onsuccess=()=>set(request.result||null);
      request.onerror=()=>{try{tx.abort();}catch(_){}};
    });
    if(cursor&&(cursor.key!==entityDeltaCursorKey(owner)||cursor.ownerId!==owner||
       cursor.protocolVersion!==1||cursor.generation!==manifest.activeGeneration||
       cursor.workspaceRevision===null||cursor.workspaceRevision===undefined||
       !Number.isSafeInteger(Number(cursor.workspaceRevision))||
       Number(cursor.workspaceRevision)>workspaceRevision)){
      return {ok:false,reason:'workspace_outbox_cursor_mismatch',boundCount:0};
    }
    const range=entityPrefixRange(workspaceOperationOutboxPrefix(owner));
    if(!range)return {ok:false,reason:'workspace_outbox_key_range_unavailable',boundCount:0};
    const rows=await transaction(['outbox'],'readonly',(tx,set)=>{
      const request=tx.objectStore('outbox').getAll(range,MAX_PENDING_WORKSPACE_OPERATIONS+1);
      request.onsuccess=()=>set(request.result||[]);
      request.onerror=()=>{try{tx.abort();}catch(_){}};
    });
    if(rows.length>MAX_PENDING_WORKSPACE_OPERATIONS){
      return {ok:false,reason:'workspace_outbox_limit_exceeded',boundCount:0};
    }
    const byId=new Map(rows.filter(row=>row&&row.kind==='workspace-operation'&&row.ownerId===owner&&
      typeof row.operationId==='string').map(row=>[row.operationId,row]));
    const pool=rows.filter(row=>row&&row.kind==='workspace-operation'&&row.ownerId===owner&&
      row.recordVersion===1&&row.protocolVersion===1&&
      (row.deliveryState==='pending'||row.deliveryState==='recovery_required')&&
      Number(row.attemptCount)===0&&row.targetRevision===null&&row.acknowledgement===null&&
      row.generation!==manifest.activeGeneration&&
      row.workspaceRevision!==null&&row.workspaceRevision!==undefined&&
      Number.isSafeInteger(Number(row.workspaceRevision))&&Number(row.workspaceRevision)<=workspaceRevision&&
      Array.isArray(row.dependsOn));
    const candidateIds=new Set(pool.map(row=>row.operationId));
    // Rebind only an entirely unattempted dependency chain. If any dependency is
    // missing or belongs to a different generation, keep the whole dependent chain
    // parked for explicit reconciliation instead of silently changing its lineage.
    let changed=true;
    while(changed){
      changed=false;
      for(const row of pool){
        if(!candidateIds.has(row.operationId))continue;
        const safeDependencies=row.dependsOn.every(dependencyId=>{
          const dependency=byId.get(dependencyId);
          return !!dependency&&(
            dependency.generation===manifest.activeGeneration||
            candidateIds.has(dependencyId)
          );
        });
        if(!safeDependencies){candidateIds.delete(row.operationId);changed=true;}
      }
    }
    const candidates=pool.filter(row=>candidateIds.has(row.operationId));
    if(!candidates.length)return {ok:true,boundCount:0,generation:manifest.activeGeneration};
    const prepared=[];
    for(const row of candidates){
      const operation={ownerId:owner,operationId:row.operationId,generation:manifest.activeGeneration,
        operationType:row.operationType,payloadVersion:row.payloadVersion,
        baseRevision:row.baseRevision,sequence:row.sequence,
        dependsOn:row.dependsOn,payload:row.payload,
        changes:Array.isArray(row.changes)?row.changes:null,
        trackerRoot:isRecord(row.trackerRoot)?row.trackerRoot:null,
        featureRoot:isRecord(row.featureRoot)?row.featureRoot:null,
        replaceEntities:row.replaceEntities===true};
      prepared.push({key:row.key,operationId:row.operationId,priorHash:row.requestHash,
        priorGeneration:row.generation,
        requestHash:await fingerprintWorkspaceOperation(operation)});
    }
    return transaction(['migrationMeta',WORKSPACES,'outbox'],'readwrite',(tx,set)=>{
      const meta=tx.objectStore('migrationMeta'),workspaces=tx.objectStore(WORKSPACES),
        outbox=tx.objectStore('outbox');
      const manifestRequest=meta.get(entityManifestKey(owner)),
        cursorRequest=meta.get(entityDeltaCursorKey(owner)),
        workspaceRequest=workspaces.get(workspaceKey(owner)),
        rowsRequest=outbox.getAll(range,MAX_PENDING_WORKSPACE_OPERATIONS+1);
      const values={manifest:null,cursor:null,workspace:null,rows:null};let remaining=4;
      const finish=()=>{
        remaining--;if(remaining!==0)return;
        const currentManifest=values.manifest,currentWorkspace=values.workspace,currentCursor=values.cursor;
        const currentRevision=currentWorkspace&&validWorkspaceRow(currentWorkspace,owner)
          ?(currentWorkspace.workspaceRevision!==null&&currentWorkspace.workspaceRevision!==undefined&&
              Number.isSafeInteger(Number(currentWorkspace.workspaceRevision))
            ?Number(currentWorkspace.workspaceRevision)
            :(currentWorkspace.revision!==null&&currentWorkspace.revision!==undefined&&
              Number.isSafeInteger(Number(currentWorkspace.revision))?Number(currentWorkspace.revision):null))
          :null;
        const cursorStillValid=!currentCursor||
          (currentCursor.key===entityDeltaCursorKey(owner)&&currentCursor.ownerId===owner&&
           currentCursor.protocolVersion===1&&currentCursor.generation===manifest.activeGeneration&&
           currentCursor.workspaceRevision!==null&&currentCursor.workspaceRevision!==undefined&&
           Number.isSafeInteger(Number(currentCursor.workspaceRevision))&&
           Number(currentCursor.workspaceRevision)<=workspaceRevision);
        if(!currentManifest||currentManifest.ownerId!==owner||currentManifest.status!=='ready'||
           currentManifest.activeGeneration!==manifest.activeGeneration||
           Number(currentManifest.sourceWorkspaceRevision)!==workspaceRevision||
           currentRevision!==workspaceRevision||!cursorStillValid||
           values.rows.length>MAX_PENDING_WORKSPACE_OPERATIONS){
          try{tx.abort();}catch(_){}return;
        }
        const currentByKey=new Map(values.rows.map(row=>[row&&row.key,row]));
        for(const item of prepared){
          const row=currentByKey.get(item.key);
          if(!row||row.ownerId!==owner||row.operationId!==item.operationId||
             row.recordVersion!==1||row.protocolVersion!==1||row.generation!==item.priorGeneration||
             (row.deliveryState!=='pending'&&row.deliveryState!=='recovery_required')||
             Number(row.attemptCount)!==0||row.targetRevision!==null||
             row.acknowledgement!==null||row.requestHash!==item.priorHash){
            try{tx.abort();}catch(_){}return;
          }
          outbox.put({...row,generation:manifest.activeGeneration,requestHash:item.requestHash,
            deliveryState:'pending',updatedAt:timestamp()});
        }
        set({ok:true,boundCount:prepared.length,generation:manifest.activeGeneration});
      };
      manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;finish();};
      cursorRequest.onsuccess=()=>{values.cursor=cursorRequest.result||null;finish();};
      workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;finish();};
      rowsRequest.onsuccess=()=>{values.rows=rowsRequest.result||[];finish();};
      for(const request of [manifestRequest,cursorRequest,workspaceRequest,rowsRequest]){
        request.onerror=()=>{try{tx.abort();}catch(_){}};
      }
    });
  }
  function entityOutboxUtf8ByteLength(value){
    const text=String(value),length=text.length;
    let bytes=0;
    for(let index=0;index<length;index++){
      const code=text.charCodeAt(index);
      if(code<0x80)bytes++;
      else if(code<0x800)bytes+=2;
      else if(code>=0xd800&&code<=0xdbff&&index+1<length){
        const next=text.charCodeAt(index+1);
        if(next>=0xdc00&&next<=0xdfff){bytes+=4;index++;}
        else bytes+=3;
      }else bytes+=3;
    }
    return bytes;
  }
  async function readWorkspaceEntityOutboxGroups(ownerId,afterSequence=0,maxChanges=1000,maxBytes=921600){
    const owner=entityOwnerKey(ownerId),rawAfter=afterSequence===undefined?0:Number(afterSequence),
      after=Number.isSafeInteger(rawAfter)&&rawAfter>=0?rawAfter:0,
      changeLimit=Math.max(1,Math.min(1000,Math.floor(Number(maxChanges)||1000))),
      byteLimit=Math.max(1024,Math.min(1048576,Math.floor(Number(maxBytes)||921600)));
    const empty={ownerId:owner,generation:null,workspaceRevision:null,groups:[],
      throughSequence:after,changeCount:0,bytes:0,hasMore:false,snapshotRequired:false};
    if(!Number.isSafeInteger(rawAfter)||rawAfter<0){
      return {...empty,snapshotRequired:true,reason:'invalid_local_cursor'};
    }
    if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner){
      return {...empty,unavailable:true};
    }
    const manifest=await readEntityManifest(owner);
    if(!manifest||manifest.status!=='ready'||!manifest.activeGeneration){
      return {...empty,snapshotRequired:true,reason:'entity_projection_unavailable'};
    }
    const workspaceRevision=await readWorkspaceRevision(owner);
    if(!Number.isSafeInteger(workspaceRevision)||
       Number(manifest.sourceWorkspaceRevision)!==workspaceRevision){
      return {...empty,snapshotRequired:true,reason:'stale_entity_projection'};
    }
    const sequenceRange=entityOutboxSequenceRange(owner,after);
    if(!sequenceRange)return {...empty,generation:manifest.activeGeneration,workspaceRevision};
    const pageLimit=Math.min(1000,changeLimit+1);
    const page=await transaction(['outbox'],'readonly',(tx,set)=>{
      const store=tx.objectStore('outbox'),request=store.getAll(sequenceRange,pageLimit);
      request.onsuccess=()=>{
        const rows=request.result||[],ids=[],seen=new Set();
        for(const row of rows){
          if(!row||typeof row.operationId!=='string'||!row.operationId||seen.has(row.operationId))continue;
          seen.add(row.operationId);ids.push(row.operationId);
        }
        const markers=new Map();
        let remaining=ids.length;
        const finish=()=>{if(remaining===0)set({rows,markers});};
        if(!remaining){finish();return;}
        for(const operationId of ids){
          const markerRequest=store.get(entityOperationKey(owner,operationId));
          markerRequest.onsuccess=()=>{
            markers.set(operationId,markerRequest.result||null);
            remaining--;finish();
          };
        }
      };
    });
    if(!enabled||committedOwnerId!==owner||entityRemovalOwners.has(owner)){
      return {...empty,unavailable:true};
    }
    const rows=page.rows||[];
    for(const row of rows){
      if(!row||row.ownerId!==owner||row.generation!==manifest.activeGeneration||
         row.kind!=='change'||!Number.isSafeInteger(Number(row.sequence))||
         Number(row.sequence)<=after||typeof row.operationId!=='string'||!row.operationId){
        return {...empty,generation:manifest.activeGeneration,workspaceRevision,
          snapshotRequired:true,reason:'invalid_local_outbox_row'};
      }
    }
    const groups=[];
    let through=after,totalChanges=0,totalBytes=0,hasMore=false,index=0;
    while(index<rows.length){
      const operationId=rows[index].operationId;
      let end=index+1;
      while(end<rows.length&&rows[end].operationId===operationId)end++;
      const groupRows=rows.slice(index,end),marker=page.markers.get(operationId);
      if(!marker){
        if(!groups.length)return {...empty,generation:manifest.activeGeneration,workspaceRevision,
          snapshotRequired:true,reason:'missing_local_operation_marker'};
        hasMore=true;break;
      }
      const first=Number(marker.firstSequence),last=Number(marker.lastSequence),count=Number(marker.count);
      if(marker.ownerId!==owner||marker.generation!==manifest.activeGeneration||
         marker.kind!=='operation-marker'||marker.operationId!==operationId||
         !Number.isSafeInteger(first)||first<1||!Number.isSafeInteger(last)||last<first||
         !Number.isSafeInteger(count)||count<1||count>1000||last-first+1!==count){
        if(!groups.length)return {...empty,generation:manifest.activeGeneration,workspaceRevision,
          snapshotRequired:true,reason:'invalid_local_operation_marker'};
        hasMore=true;break;
      }
      if(first!==through+1){
        if(!groups.length)return {...empty,generation:manifest.activeGeneration,workspaceRevision,
          snapshotRequired:true,reason:'local_outbox_sequence_gap'};
        hasMore=true;break;
      }
      if(count>changeLimit){
        if(!groups.length)return {...empty,generation:manifest.activeGeneration,workspaceRevision,
          snapshotRequired:true,reason:'operation_group_exceeds_batch'};
        hasMore=true;break;
      }
      if(groupRows.length!==count){
        const pageEnded=end===rows.length&&rows.length===pageLimit&&
          Number(groupRows[groupRows.length-1]?.sequence)<last;
        if(pageEnded&&groups.length){hasMore=true;break;}
        if(pageEnded&&!groups.length){
          return {...empty,generation:manifest.activeGeneration,workspaceRevision,
            snapshotRequired:true,reason:'operation_group_exceeds_batch'};
        }
        if(!groups.length)return {...empty,generation:manifest.activeGeneration,workspaceRevision,
          snapshotRequired:true,reason:'incomplete_local_operation_group'};
        hasMore=true;break;
      }
      if(Number(groupRows[0].sequence)!==first||
         Number(groupRows[groupRows.length-1].sequence)!==last||
         groupRows.some((row,offset)=>Number(row.sequence)!==first+offset)){
        if(!groups.length)return {...empty,generation:manifest.activeGeneration,workspaceRevision,
          snapshotRequired:true,reason:'local_operation_sequence_gap'};
        hasMore=true;break;
      }
      if(totalChanges+count>changeLimit){hasMore=true;break;}
      const changes=[],identities=new Set();
      for(const row of groupRows){
        const identity=String(row.collection)+'\u0000'+String(row.entityId||'');
        if(!ALL_ENTITY_COLLECTIONS.has(row.collection)||
           typeof row.entityId!=='string'||!row.entityId||row.entityId.length>512||
           !['put','delete'].includes(row.operation)||identities.has(identity)){
          if(!groups.length)return {...empty,generation:manifest.activeGeneration,workspaceRevision,
            snapshotRequired:true,reason:'invalid_local_operation_change'};
          hasMore=true;break;
        }
        identities.add(identity);
        if(row.operation==='put'){
          if(!row.value||typeof row.value!=='object'||Array.isArray(row.value)||
             !Number.isSafeInteger(row.position)||row.position < -1000000000||row.position > 1000000000){
            if(!groups.length)return {...empty,generation:manifest.activeGeneration,workspaceRevision,
              snapshotRequired:true,reason:'invalid_local_put_change'};
            hasMore=true;break;
          }
          changes.push({collection:row.collection,id:row.entityId,operation:'put',
            position:row.position,value:row.value});
        }else{
          if(row.value!==undefined&&row.value!==null){
            if(!groups.length)return {...empty,generation:manifest.activeGeneration,workspaceRevision,
              snapshotRequired:true,reason:'invalid_local_delete_change'};
            hasMore=true;break;
          }
          changes.push({collection:row.collection,id:row.entityId,operation:'delete'});
        }
      }
      if(changes.length!==count)break;
      const groupBytes=entityOutboxUtf8ByteLength(JSON.stringify(changes));
      if(groupBytes>byteLimit){
        if(!groups.length)return {...empty,generation:manifest.activeGeneration,workspaceRevision,
          snapshotRequired:true,reason:'operation_group_exceeds_byte_limit'};
        hasMore=true;break;
      }
      if(totalBytes+groupBytes>byteLimit){hasMore=true;break;}
      groups.push({operationId,firstSequence:first,lastSequence:last,changeCount:count,
        bytes:groupBytes,changes});
      through=last;totalChanges+=count;totalBytes+=groupBytes;index=end;
    }
    if(rows.length===pageLimit||index<rows.length)hasMore=true;
    const finalManifest=await readEntityManifest(owner);
    const finalWorkspaceRevision=await readWorkspaceRevision(owner);
    if(!enabled||committedOwnerId!==owner||entityRemovalOwners.has(owner)||
       !finalManifest||finalManifest.status!=='ready'||
       finalManifest.activeGeneration!==manifest.activeGeneration||
       Number(finalManifest.sourceWorkspaceRevision)!==workspaceRevision||
       finalWorkspaceRevision!==workspaceRevision){
      return {...empty,snapshotRequired:true,reason:'entity_generation_changed_during_outbox_read'};
    }
    return {ownerId:owner,generation:manifest.activeGeneration,workspaceRevision,
      groups,throughSequence:through,changeCount:totalChanges,bytes:totalBytes,
      hasMore,snapshotRequired:false};
  }

  async function acknowledgeWorkspaceEntityOutbox(ownerId,throughSequence){
    const owner=entityOwnerKey(ownerId),
      through=Math.min(Number.MAX_SAFE_INTEGER,Math.max(0,Math.floor(Number(throughSequence)||0)));
    if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner||through===0)return 0;
    if(entityRecoveryLockedOwners.has(owner))return 0;
    let removed=0,afterSequence=0;
    // Acknowledgement is a destructive queue operation, so every bounded page
    // revalidates the owner, active generation and compatibility workspace revision
    // in the same transaction that removes its rows.
    while(afterSequence<through){
      if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner)return removed;
      const sequenceRange=entityOutboxSequenceRange(owner,afterSequence,through);
      if(!sequenceRange)break;
      const page=await transaction(['outbox',WORKSPACES,'migrationMeta'],'readwrite',(tx,set)=>{
        const store=tx.objectStore('outbox'),entities=tx.objectStore(WORKSPACES),
          meta=tx.objectStore('migrationMeta');
        const manifestRequest=meta.get(entityManifestKey(owner));
        const workspaceRequest=entities.get(workspaceKey(owner));
        const sequenceRequest=store.getAll(sequenceRange,ENTITY_BATCH_SIZE);
        const values={manifest:null,workspace:null,rows:null};
        let remaining=3,started=false;
        const begin=()=>{
          if(started||remaining!==0)return;
          started=true;
          const manifest=values.manifest,row=values.workspace;
          const workspaceRevision=row&&Number.isSafeInteger(Number(row.workspaceRevision))
            ?Number(row.workspaceRevision):(row&&Number.isSafeInteger(Number(row.revision))?Number(row.revision):null);
          if(entityRemovalOwners.has(owner)||!enabled||committedOwnerId!==owner||
             !manifest||manifest.status!=='ready'||!manifest.activeGeneration||
             !validWorkspaceRow(row,owner)||!Number.isSafeInteger(workspaceRevision)||
             Number(manifest.sourceWorkspaceRevision)!==workspaceRevision){
            set({invalid:true,read:0,removed:0,lastSequence:afterSequence});return;
          }
          const rows=values.rows||[];
          for(const item of rows){
            const sequence=Number(item&&item.sequence);
            if(!item||item.ownerId!==owner||item.generation!==manifest.activeGeneration||
               item.kind!=='change'||typeof item.operationId!=='string'||!item.operationId||
               !Number.isSafeInteger(sequence)||sequence<=afterSequence||sequence>through||
               typeof item.key!=='string'||!item.key.startsWith(entityOutboxPrefix(owner)+'seq:')){
              try{tx.abort();}catch(_){}
              return;
            }
          }
          if(!rows.length){set({invalid:false,read:0,removed:0,lastSequence:afterSequence});return;}
          for(const item of rows)store.delete(item.key);
          const operationIds=[...new Set(rows.map(item=>item.operationId))];
          let markerRemaining=operationIds.length;
          const finish=()=>{
            if(markerRemaining===0)set({invalid:false,read:rows.length,removed:rows.length,
              lastSequence:Number(rows[rows.length-1].sequence)});
          };
          if(!markerRemaining){finish();return;}
          for(const operationId of operationIds){
            const request=store.get(entityOperationKey(owner,operationId));
            request.onsuccess=()=>{
              const marker=request.result;
              if(marker){
                if(marker.ownerId!==owner||marker.generation!==manifest.activeGeneration||
                   marker.kind!=='operation-marker'||marker.operationId!==operationId||
                   !Number.isSafeInteger(Number(marker.lastSequence))){
                  try{tx.abort();}catch(_){}
                  return;
                }
                if(Number(marker.lastSequence)<=through){
                  store.delete(marker.key);
                  store.delete(entityOperationSequenceKey(owner,Number(marker.lastSequence),operationId));
                }
              }
              markerRemaining--;finish();
            };
          }
        };
        manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;remaining--;begin();};
        workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;remaining--;begin();};
        sequenceRequest.onsuccess=()=>{values.rows=sequenceRequest.result||[];remaining--;begin();};
      });
      if(page.invalid)return removed;
      removed+=page.removed;
      if(page.read<ENTITY_BATCH_SIZE||page.lastSequence<=afterSequence)break;
      afterSequence=page.lastSequence;
      await new Promise(resolve=>root.setTimeout(resolve,0));
    }

    // Sweep the sequence-indexed idempotency markers separately. This is also
    // paginated: a long-lived offline device can accumulate many operation markers.
    let afterMarkerSequence=0;
    while(afterMarkerSequence<through){
      if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner)return removed;
      const markerRange=entityOutboxThroughRange(owner,'opseq',through,afterMarkerSequence);
      if(!markerRange)break;
      const page=await transaction(['outbox',WORKSPACES,'migrationMeta'],'readwrite',(tx,set)=>{
        const store=tx.objectStore('outbox'),entities=tx.objectStore(WORKSPACES),
          meta=tx.objectStore('migrationMeta');
        const manifestRequest=meta.get(entityManifestKey(owner));
        const workspaceRequest=entities.get(workspaceKey(owner));
        const markerRequest=store.getAll(markerRange,ENTITY_BATCH_SIZE);
        const values={manifest:null,workspace:null,rows:null};
        let remaining=3,started=false;
        const begin=()=>{
          if(started||remaining!==0)return;
          started=true;
          const manifest=values.manifest,row=values.workspace;
          const workspaceRevision=row&&Number.isSafeInteger(Number(row.workspaceRevision))
            ?Number(row.workspaceRevision):(row&&Number.isSafeInteger(Number(row.revision))?Number(row.revision):null);
          if(entityRemovalOwners.has(owner)||!enabled||committedOwnerId!==owner||
             !manifest||manifest.status!=='ready'||!manifest.activeGeneration||
             !validWorkspaceRow(row,owner)||!Number.isSafeInteger(workspaceRevision)||
             Number(manifest.sourceWorkspaceRevision)!==workspaceRevision){
            set({invalid:true,read:0,lastSequence:afterMarkerSequence});return;
          }
          const rows=values.rows||[];
          for(const item of rows){
            const sequence=Number(item&&item.lastSequence);
            if(!item||item.ownerId!==owner||item.generation!==manifest.activeGeneration||
               item.kind!=='operation-marker-sequence'||typeof item.operationId!=='string'||
               !item.operationId||!Number.isSafeInteger(sequence)||
               sequence<=afterMarkerSequence||sequence>through||
               typeof item.key!=='string'||!item.key.startsWith(entityOutboxPrefix(owner)+'opseq:')){
              try{tx.abort();}catch(_){}
              return;
            }
          }
          if(!rows.length){set({invalid:false,read:0,lastSequence:afterMarkerSequence});return;}
          let markerRemaining=rows.length;
          const finish=()=>{
            if(markerRemaining===0)set({invalid:false,read:rows.length,
              lastSequence:Number(rows[rows.length-1].lastSequence)});
          };
          for(const item of rows){
            const request=store.get(entityOperationKey(owner,item.operationId));
            request.onsuccess=()=>{
              const marker=request.result;
              if(marker){
                if(marker.ownerId!==owner||marker.generation!==manifest.activeGeneration||
                   marker.kind!=='operation-marker'||marker.operationId!==item.operationId||
                   Number(marker.lastSequence)!==Number(item.lastSequence)){
                  try{tx.abort();}catch(_){}
                  return;
                }
                store.delete(marker.key);
              }
              store.delete(item.key);
              markerRemaining--;finish();
            };
          }
        };
        manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;remaining--;begin();};
        workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;remaining--;begin();};
        markerRequest.onsuccess=()=>{values.rows=markerRequest.result||[];remaining--;begin();};
      });
      if(page.invalid)return removed;
      if(page.read<ENTITY_BATCH_SIZE||page.lastSequence<=afterMarkerSequence)break;
      afterMarkerSequence=page.lastSequence;
      await new Promise(resolve=>root.setTimeout(resolve,0));
    }
    return removed;
  }

  // The outbound cursor and outbox acknowledgement share one IndexedDB commit.
  // This preserves the server's expected revision across ambiguous network results:
  // a retry reuses the same operation ID and expected revision, allowing the server
  // receipt to prove whether the original request committed.
  async function readWorkspaceEntityDeltaCursor(ownerId){
    const owner=entityOwnerKey(ownerId),key=entityDeltaCursorKey(owner);
    if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner){
      return {ok:false,unavailable:true};
    }
    return transaction([WORKSPACES,'migrationMeta'],'readonly',(tx,set)=>{
      const entities=tx.objectStore(WORKSPACES),meta=tx.objectStore('migrationMeta');
      const values={manifest:null,workspace:null,cursor:null};let remaining=3;
      const finish=()=>{
        remaining--;
        if(remaining!==0)return;
        const manifest=values.manifest,row=values.workspace,cursor=values.cursor;
        const workspaceRevision=row&&Number.isSafeInteger(Number(row.workspaceRevision))
          ?Number(row.workspaceRevision):(row&&Number.isSafeInteger(Number(row.revision))?Number(row.revision):null);
        if(entityRemovalOwners.has(owner)||!enabled||committedOwnerId!==owner||
           !manifest||manifest.ownerId!==owner||manifest.status!=='ready'||
           !manifest.activeGeneration||!validWorkspaceRow(row,owner)||
           !Number.isSafeInteger(workspaceRevision)||
           Number(manifest.sourceWorkspaceRevision)!==workspaceRevision){
          set({ok:false,snapshotRequired:true,reason:'entity_projection_unavailable'});
          return;
        }
        if(!cursor){
          set({ok:true,exists:false,ownerId:owner,generation:manifest.activeGeneration,
            workspaceRevision});
          return;
        }
        const valid=cursor.key===key&&cursor.ownerId===owner&&cursor.protocolVersion===1&&
          cursor.generation===manifest.activeGeneration&&
          Number.isSafeInteger(Number(cursor.workspaceRevision))&&
          Number(cursor.workspaceRevision)<=workspaceRevision&&
          Number.isSafeInteger(Number(cursor.publishRevision))&&Number(cursor.publishRevision)>=0&&
          Number.isSafeInteger(Number(cursor.acknowledgedSequence))&&Number(cursor.acknowledgedSequence)>=0&&
          Number.isSafeInteger(Number(cursor.remoteHeadRevision))&&Number(cursor.remoteHeadRevision)>=0&&
          Number(cursor.remoteHeadRevision)>=Number(cursor.publishRevision)&&
          typeof cursor.snapshotUpdatedAt==='string'&&cursor.snapshotUpdatedAt.length>0&&
          typeof cursor.requiresPull==='boolean'&&
          cursor.requiresPull===(Number(cursor.remoteHeadRevision)>Number(cursor.publishRevision));
        if(!valid){
          set({ok:false,snapshotRequired:true,reason:'local_delta_cursor_mismatch'});
          return;
        }
        set({ok:true,exists:true,cursor:{...cursor},generation:manifest.activeGeneration,
          workspaceRevision});
      };
      const manifestRequest=meta.get(entityManifestKey(owner));
      const workspaceRequest=entities.get(workspaceKey(owner));
      const cursorRequest=meta.get(key);
      manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;finish();};
      workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;finish();};
      cursorRequest.onsuccess=()=>{values.cursor=cursorRequest.result||null;finish();};
    });
  }

  // Read-only recovery view for a cursor whose generation metadata is stale.
  // It does not rebind or trust that cursor for writes: it independently verifies
  // the active owner, ready manifest, durable workspace revision and every outbox
  // row against the active generation before exposing parked local operations.
  async function readWorkspaceEntityDeltaRecoveryState(ownerId){
    const owner=entityOwnerKey(ownerId),key=entityDeltaCursorKey(owner);
    const fail=reason=>({ok:false,snapshotRequired:true,reason});
    const unavailable=reason=>({ok:false,unavailable:true,reason});
    if(!owner||entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner){
      return unavailable('recovery_owner_unavailable');
    }
    if(pending.size)return fail('recovery_local_writes_pending');
    const readCore=()=>transaction([WORKSPACES,'migrationMeta'],'readonly',(tx,set)=>{
      const entities=tx.objectStore(WORKSPACES),meta=tx.objectStore('migrationMeta');
      const values={manifest:null,workspace:null,cursor:null,sequence:null};let remaining=4;
      const finish=()=>{remaining--;if(remaining===0)set(values);};
      const manifestRequest=meta.get(entityManifestKey(owner));
      const workspaceRequest=entities.get(workspaceKey(owner));
      const cursorRequest=meta.get(key);
      const sequenceRequest=meta.get(entitySequenceKey(owner));
      manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;finish();};
      workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;finish();};
      cursorRequest.onsuccess=()=>{values.cursor=cursorRequest.result||null;finish();};
      sequenceRequest.onsuccess=()=>{values.sequence=sequenceRequest.result||null;finish();};
    });
    try{
      const initial=await readCore();
      const manifest=initial&&initial.manifest,row=initial&&initial.workspace,cursor=initial&&initial.cursor,
        sequence=initial&&initial.sequence;
      const workspaceRevision=row&&Number.isSafeInteger(Number(row.workspaceRevision))
        ?Number(row.workspaceRevision):(row&&Number.isSafeInteger(Number(row.revision))?Number(row.revision):null);
      const sequenceHighWatermark=sequence&&Number.isSafeInteger(Number(sequence.value))
        ?Number(sequence.value):0;
      if(entityRemovalOwners.has(owner)||!enabled||committedOwnerId!==owner||
         !manifest||manifest.ownerId!==owner||manifest.status!=='ready'||
         !manifest.activeGeneration||!validWorkspaceRow(row,owner)||
         !Number.isSafeInteger(workspaceRevision)||
         Number(manifest.sourceWorkspaceRevision)!==workspaceRevision){
        return fail('recovery_projection_not_ready');
      }
      const cursorValid=!!(cursor&&cursor.key===key&&cursor.ownerId===owner&&
        cursor.protocolVersion===1&&typeof cursor.generation==='string'&&cursor.generation.length>0&&
        Number.isSafeInteger(Number(cursor.workspaceRevision))&&
        Number(cursor.workspaceRevision)<=workspaceRevision&&
        Number.isSafeInteger(Number(cursor.publishRevision))&&Number(cursor.publishRevision)>=0&&
        Number.isSafeInteger(Number(cursor.acknowledgedSequence))&&Number(cursor.acknowledgedSequence)>=0&&
        Number.isSafeInteger(Number(cursor.remoteHeadRevision))&&
        Number(cursor.remoteHeadRevision)>=Number(cursor.publishRevision)&&
        typeof cursor.snapshotUpdatedAt==='string'&&cursor.snapshotUpdatedAt.length>0&&
        typeof cursor.requiresPull==='boolean'&&
        cursor.requiresPull===(Number(cursor.remoteHeadRevision)>Number(cursor.publishRevision)));
      if(!cursorValid)return fail('recovery_cursor_invalid');
      if(!Number.isSafeInteger(sequenceHighWatermark)||
         sequenceHighWatermark<Number(cursor.acknowledgedSequence)){
        return fail('recovery_outbox_high_watermark_invalid');
      }
      const groups=[];
      let after=Number(cursor.acknowledgedSequence),totalChanges=0,totalBytes=0,pages=0,complete=false;
      const maxPages=256,maxChanges=250000,maxBytes=64*1024*1024;
      while(pages<maxPages){
        const page=await readWorkspaceEntityOutboxGroups(owner,after,1000,1024*1024);
        if(!page||page.unavailable)return unavailable(page&&page.reason||'recovery_outbox_unavailable');
        if(page.snapshotRequired||page.ownerId!==owner||
           page.generation!==manifest.activeGeneration||
           Number(page.workspaceRevision)!==workspaceRevision||
           !Array.isArray(page.groups)||typeof page.hasMore!=='boolean'){
          return fail(page&&page.reason||'recovery_outbox_integrity_mismatch');
        }
        let expectedSequence=after+1;
        for(const group of page.groups){
          const first=Number(group&&group.firstSequence),last=Number(group&&group.lastSequence),
            count=Number(group&&group.changeCount);
          if(!group||typeof group.operationId!=='string'||!group.operationId||
             !Number.isSafeInteger(first)||!Number.isSafeInteger(last)||
             !Number.isSafeInteger(count)||count<1||first!==expectedSequence||
             last-first+1!==count||!Array.isArray(group.changes)||group.changes.length!==count){
            return fail('recovery_outbox_sequence_or_group_invalid');
          }
          expectedSequence=last+1;
          totalChanges+=count;
          if(totalChanges>maxChanges)return fail('recovery_outbox_change_limit');
        }
        const through=Number(page.throughSequence);
        const expectedThrough=page.groups.length?expectedSequence-1:after;
        if(!Number.isSafeInteger(through)||through!==expectedThrough){
          return fail('recovery_outbox_through_sequence_mismatch');
        }
        const pageBytes=Number.isSafeInteger(Number(page.bytes))
          ?Number(page.bytes):utf8ByteLength(JSON.stringify(page.groups));
        if(pageBytes<0)return fail('recovery_outbox_byte_count_invalid');
        totalBytes+=pageBytes;
        if(totalBytes>maxBytes)return fail('recovery_outbox_byte_limit');
        if(page.hasMore&&(!page.groups.length||through<=after)){
          return fail('recovery_outbox_pagination_made_no_progress');
        }
        groups.push(...page.groups);
        after=through;
        pages++;
        if(!page.hasMore){complete=true;break;}
      }
      if(!complete)return fail('recovery_outbox_page_limit');
      if(groups.length===0&&Number(cursor.workspaceRevision)!==workspaceRevision){
        return fail('recovery_outbox_missing_for_workspace_revision');
      }
      if(Number(cursor.workspaceRevision)>workspaceRevision)return fail('recovery_cursor_revision_ahead');
      const latest=await readCore();
      if(after!==sequenceHighWatermark)return fail('recovery_outbox_high_watermark_mismatch');
      const digest=await fingerprintEntityOutboxGroups(groups);
      const latestManifest=latest&&latest.manifest,latestRow=latest&&latest.workspace,
        latestCursor=latest&&latest.cursor,latestSequence=latest&&latest.sequence;
      const latestWorkspaceRevision=latestRow&&Number.isSafeInteger(Number(latestRow.workspaceRevision))
        ?Number(latestRow.workspaceRevision):(latestRow&&Number.isSafeInteger(Number(latestRow.revision))
          ?Number(latestRow.revision):null);
      if(pending.size||!latestManifest||latestManifest.ownerId!==owner||
         latestManifest.status!=='ready'||latestManifest.activeGeneration!==manifest.activeGeneration||
         !validWorkspaceRow(latestRow,owner)||latestWorkspaceRevision!==workspaceRevision||
         JSON.stringify(latestCursor)!==JSON.stringify(cursor)||
         JSON.stringify(latestSequence)!==JSON.stringify(sequence)){
        return fail('recovery_state_changed_during_outbox_read');
      }
      return {
        ok:true,ownerId:owner,activeGeneration:manifest.activeGeneration,
        generationMismatch:cursor.generation!==manifest.activeGeneration,
        workspaceRevision,cursor:{...cursor},
        outbox:{groups,throughSequence:after,highWatermark:sequenceHighWatermark,
          groupCount:groups.length,changeCount:totalChanges,bytes:totalBytes,hasMore:false,digest}
      };
    }catch(error){
      return unavailable('recovery_outbox_read_failed');
    }
  }

  // Rebind a stale cursor generation only when the active projection, remote
  // snapshot baseline, and every currently queued local operation are independently
  // verified. This repairs generation metadata without discarding or rebuilding rows.
  async function repairWorkspaceEntityDeltaCursorGeneration(ownerId,expectedRemoteState={}){
    const owner=entityOwnerKey(ownerId),key=entityDeltaCursorKey(owner),
      snapshotUpdatedAt=String(expectedRemoteState&&expectedRemoteState.snapshotUpdatedAt||''),
      head=Number(expectedRemoteState&&expectedRemoteState.headRevision),
      floor=Number(expectedRemoteState&&expectedRemoteState.compactedThroughRevision);
    const fail=reason=>({ok:false,snapshotRequired:true,reason});
    if(!owner||!snapshotUpdatedAt||!Number.isSafeInteger(head)||head<0||
       !Number.isSafeInteger(floor)||floor<0||floor>head){
      return fail('invalid_cursor_repair_state');
    }
    if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner||
       entityRecoveryLockedOwners.has(owner)){
      return fail('cursor_repair_owner_unavailable');
    }
    // This repair can be invoked from inside the sync coordinator. Do not wait on
    // entitySyncSerial/serial here: that can deadlock the very sync operation invoking it.
    // A non-empty in-memory queue is not safe to rebind; let the caller use full recovery.
    if(!enabled||committedOwnerId!==owner||entityRemovalOwners.has(owner)||
       entityRecoveryLockedOwners.has(owner)||pending.size){
      return fail('cursor_repair_local_writes_pending');
    }
    const initial=await transaction([WORKSPACES,'migrationMeta'],'readonly',(tx,set)=>{
      const entities=tx.objectStore(WORKSPACES),meta=tx.objectStore('migrationMeta');
      const values={manifest:null,workspace:null,cursor:null,intent:null};let remaining=4;
      const finish=()=>{remaining--;if(remaining===0)set(values);};
      const manifestRequest=meta.get(entityManifestKey(owner));
      const workspaceRequest=entities.get(workspaceKey(owner));
      const cursorRequest=meta.get(key);
      const intentRequest=meta.get(entityDeltaRecoveryKey(owner));
      manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;finish();};
      workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;finish();};
      cursorRequest.onsuccess=()=>{values.cursor=cursorRequest.result||null;finish();};
      intentRequest.onsuccess=()=>{values.intent=intentRequest.result||null;finish();};
    });
    const manifest=initial&&initial.manifest,workspace=initial&&initial.workspace,
      cursor=initial&&initial.cursor,intent=initial&&initial.intent;
    const workspaceRevision=workspace&&Number.isSafeInteger(Number(workspace.workspaceRevision))
      ?Number(workspace.workspaceRevision)
      :(workspace&&Number.isSafeInteger(Number(workspace.revision))?Number(workspace.revision):null);
    const activeGeneration=manifest&&manifest.activeGeneration;
    if(!manifest||manifest.ownerId!==owner||manifest.status!=='ready'||manifest.formatVersion!==1||
       typeof activeGeneration!=='string'||!activeGeneration||manifest.pendingGeneration||
       manifest.pendingRecoveryIntentId||intent||!validWorkspaceRow(workspace,owner)||
       !Number.isSafeInteger(workspaceRevision)||
       Number(manifest.sourceWorkspaceRevision)!==workspaceRevision){
      return fail('cursor_repair_projection_not_ready');
    }
    const cursorValid=!!(cursor&&cursor.key===key&&cursor.ownerId===owner&&
      cursor.protocolVersion===1&&typeof cursor.generation==='string'&&cursor.generation.length>0&&
      Number.isSafeInteger(Number(cursor.workspaceRevision))&&
      Number(cursor.workspaceRevision)<=workspaceRevision&&
      Number.isSafeInteger(Number(cursor.publishRevision))&&
      Number(cursor.publishRevision)>=floor&&Number(cursor.publishRevision)<=head&&
      Number.isSafeInteger(Number(cursor.acknowledgedSequence))&&
      Number(cursor.acknowledgedSequence)>=0&&
      Number.isSafeInteger(Number(cursor.remoteHeadRevision))&&
      Number(cursor.remoteHeadRevision)>=Number(cursor.publishRevision)&&
      Number(cursor.remoteHeadRevision)<=head&&
      cursor.snapshotUpdatedAt===snapshotUpdatedAt&&
      typeof cursor.requiresPull==='boolean'&&
      cursor.requiresPull===(Number(cursor.remoteHeadRevision)>Number(cursor.publishRevision)));
    if(!cursorValid)return fail('cursor_repair_cursor_not_compatible');
    const readiness=await getWorkspaceEntityProjectionReadiness(owner);
    if(!readiness||readiness.ready!==true||readiness.generation!==activeGeneration||
       Number(readiness.workspaceRevision)!==workspaceRevision){
      return fail('cursor_repair_projection_not_verified');
    }
    const outbox=await readWorkspaceEntityOutboxGroups(
      owner,Number(cursor.acknowledgedSequence),1000,1048576);
    if(!outbox||outbox.unavailable||outbox.snapshotRequired||outbox.ownerId!==owner||
       outbox.generation!==activeGeneration||Number(outbox.workspaceRevision)!==workspaceRevision||
       !Array.isArray(outbox.groups)||outbox.hasMore===true){
      return fail(outbox&&outbox.reason||'cursor_repair_outbox_not_verified');
    }
    // Never rebind a cursor while an unacknowledged local operation exists.
    // The caller must use full owner/revision/manifest-fenced recovery so the
    // operation is merged and remotely read back before any local acknowledgement.
    if(outbox.groups.length>0)return fail('cursor_repair_outbox_pending');
    if(outbox.groups.length===0&&Number(cursor.workspaceRevision)!==workspaceRevision){
      return fail('cursor_repair_workspace_revision_mismatch');
    }
    if(cursor.generation===activeGeneration){
      return {ok:true,repaired:false,cursor:{...cursor},generation:activeGeneration,workspaceRevision};
    }
    const cursorWithoutGeneration=value=>JSON.stringify({...value,generation:''});
    const expectedCursor=cursorWithoutGeneration(cursor);
    const committed=await transaction([WORKSPACES,'migrationMeta'],'readwrite',(tx,set)=>{
      const entities=tx.objectStore(WORKSPACES),meta=tx.objectStore('migrationMeta');
      const values={manifest:null,workspace:null,cursor:null,intent:null};
      let remaining=4,finished=false;
      const finish=()=>{
        remaining--;if(remaining!==0||finished)return;finished=true;
        const currentManifest=values.manifest,currentWorkspace=values.workspace,
          currentCursor=values.cursor;
        const currentWorkspaceRevision=currentWorkspace&&Number.isSafeInteger(Number(currentWorkspace.workspaceRevision))
          ?Number(currentWorkspace.workspaceRevision)
          :(currentWorkspace&&Number.isSafeInteger(Number(currentWorkspace.revision))
            ?Number(currentWorkspace.revision):null);
        const currentReady=!!(enabled&&committedOwnerId===owner&&!entityRemovalOwners.has(owner)&&
          !entityRecoveryLockedOwners.has(owner)&&pending.size===0&&
          currentManifest&&currentManifest.ownerId===owner&&currentManifest.status==='ready'&&
          currentManifest.formatVersion===1&&currentManifest.activeGeneration===activeGeneration&&
          !currentManifest.pendingGeneration&&!currentManifest.pendingRecoveryIntentId&&
          !values.intent&&validWorkspaceRow(currentWorkspace,owner)&&
          currentWorkspaceRevision===workspaceRevision&&
          Number(currentManifest.sourceWorkspaceRevision)===workspaceRevision&&
          currentCursor&&cursorWithoutGeneration(currentCursor)===expectedCursor);
        if(!currentReady){set(fail('cursor_generation_changed_during_repair'));return;}
        if(currentCursor.generation===activeGeneration){
          set({ok:true,repaired:false,cursor:{...currentCursor},generation:activeGeneration,
            workspaceRevision:currentWorkspaceRevision});
          return;
        }
        if(currentCursor.generation!==cursor.generation){
          set(fail('cursor_generation_changed_during_repair'));return;
        }
        const next={...currentCursor,generation:activeGeneration};
        meta.put(next);
        set({ok:true,repaired:true,cursor:next,generation:activeGeneration,
          workspaceRevision:currentWorkspaceRevision});
      };
      const manifestRequest=meta.get(entityManifestKey(owner));
      const workspaceRequest=entities.get(workspaceKey(owner));
      const cursorRequest=meta.get(key);
      const intentRequest=meta.get(entityDeltaRecoveryKey(owner));
      manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;finish();};
      workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;finish();};
      cursorRequest.onsuccess=()=>{values.cursor=cursorRequest.result||null;finish();};
      intentRequest.onsuccess=()=>{values.intent=intentRequest.result||null;finish();};
    });
    return committed||fail('cursor_generation_changed_during_repair');
  }

  async function initializeWorkspaceEntityDeltaCursor(ownerId,expectedServerRevision,snapshotUpdatedAt,baselineVerified){
    const owner=entityOwnerKey(ownerId),key=entityDeltaCursorKey(owner),
      expected=Number(expectedServerRevision);
    if(baselineVerified!==true)return {ok:false,snapshotRequired:true,reason:'snapshot_baseline_not_verified'};
    if(!Number.isSafeInteger(expected)||expected<0||
       typeof snapshotUpdatedAt!=='string'||!snapshotUpdatedAt){
      return {ok:false,snapshotRequired:true,reason:'invalid_snapshot_baseline'};
    }
    if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner){
      return {ok:false,unavailable:true};
    }
    return transaction([WORKSPACES,'migrationMeta'],'readwrite',(tx,set)=>{
      const entities=tx.objectStore(WORKSPACES),meta=tx.objectStore('migrationMeta');
      const values={manifest:null,workspace:null,cursor:null,sequence:null};let remaining=4;
      const finish=()=>{
        remaining--;
        if(remaining!==0)return;
        const manifest=values.manifest,row=values.workspace,cursor=values.cursor,
          sequence=values.sequence;
        const workspaceRevision=row&&Number.isSafeInteger(Number(row.workspaceRevision))
          ?Number(row.workspaceRevision):(row&&Number.isSafeInteger(Number(row.revision))?Number(row.revision):null);
        if(entityRemovalOwners.has(owner)||!enabled||committedOwnerId!==owner||
           !manifest||manifest.ownerId!==owner||manifest.status!=='ready'||
           !manifest.activeGeneration||!validWorkspaceRow(row,owner)||
           !Number.isSafeInteger(workspaceRevision)||
           Number(manifest.sourceWorkspaceRevision)!==workspaceRevision||
           (sequence&&sequence.ownerId!==owner)){
          set({ok:false,snapshotRequired:true,reason:'entity_projection_unavailable'});
          return;
        }
        if(cursor){
          const valid=cursor.key===key&&cursor.ownerId===owner&&cursor.protocolVersion===1&&
            cursor.generation===manifest.activeGeneration&&
            Number.isSafeInteger(Number(cursor.workspaceRevision))&&
            Number(cursor.workspaceRevision)<=workspaceRevision&&
            Number.isSafeInteger(Number(cursor.publishRevision))&&Number(cursor.publishRevision)>=0&&
            Number.isSafeInteger(Number(cursor.acknowledgedSequence))&&Number(cursor.acknowledgedSequence)>=0&&
            Number.isSafeInteger(Number(cursor.remoteHeadRevision))&&Number(cursor.remoteHeadRevision)>=0&&
            Number(cursor.remoteHeadRevision)>=Number(cursor.publishRevision)&&
            typeof cursor.snapshotUpdatedAt==='string'&&cursor.snapshotUpdatedAt===snapshotUpdatedAt&&
            typeof cursor.requiresPull==='boolean'&&
            cursor.requiresPull===(Number(cursor.remoteHeadRevision)>Number(cursor.publishRevision));
          if(!valid){
            set({ok:false,snapshotRequired:true,reason:'local_delta_cursor_mismatch'});
            return;
          }
          set({ok:true,created:false,cursor:{...cursor},generation:manifest.activeGeneration,
            workspaceRevision});
          return;
        }
        const highWatermark=sequence?Number(sequence.value):0;
        if(!Number.isSafeInteger(highWatermark)||highWatermark<0){
          set({ok:false,snapshotRequired:true,reason:'invalid_local_outbox_high_watermark'});
          return;
        }
        const cursorRecord={
          key,ownerId:owner,protocolVersion:1,generation:manifest.activeGeneration,
          workspaceRevision,publishRevision:expected,acknowledgedSequence:highWatermark,
          remoteHeadRevision:expected,snapshotUpdatedAt,requiresPull:false,
          createdAt:timestamp(),updatedAt:timestamp()
        };
        meta.put(cursorRecord);
        set({ok:true,created:true,cursor:cursorRecord,generation:manifest.activeGeneration,
          workspaceRevision});
      };
      const manifestRequest=meta.get(entityManifestKey(owner));
      const workspaceRequest=entities.get(workspaceKey(owner));
      const cursorRequest=meta.get(key);
      const sequenceRequest=meta.get(entitySequenceKey(owner));
      manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;finish();};
      workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;finish();};
      cursorRequest.onsuccess=()=>{values.cursor=cursorRequest.result||null;finish();};
      sequenceRequest.onsuccess=()=>{values.sequence=sequenceRequest.result||null;finish();};
    });
  }

  async function acknowledgeWorkspaceEntityOutboxGroup(ownerId,batch,group,expectedServerRevision,receipt){
    const owner=entityOwnerKey(ownerId),expected=Number(expectedServerRevision);
    if(entityRecoveryLockedOwners.has(owner))return {ok:false,unavailable:true,reason:'recovery_commit_pending'};
    if(!batch||batch.ownerId!==owner||!group||typeof group.operationId!=='string'||
       !group.operationId||!Number.isSafeInteger(Number(group.firstSequence))||
       !Number.isSafeInteger(Number(group.lastSequence))||
       !Number.isSafeInteger(Number(group.changeCount))||
       !Array.isArray(group.changes)||group.changes.length!==Number(group.changeCount)||
       Number(group.firstSequence)<1||Number(group.lastSequence)<Number(group.firstSequence)||
       Number(group.lastSequence)-Number(group.firstSequence)+1!==Number(group.changeCount)||
       !Number.isSafeInteger(expected)||expected<0){
      return {ok:false,snapshotRequired:true,reason:'invalid_local_acknowledgement'};
    }
    const revision=Number(receipt&&receipt.revision),head=Number(receipt&&receipt.head_revision),
      changeCount=Number(receipt&&receipt.change_count);
    if(!receipt||receipt.ok!==true||receipt.operation_id!==group.operationId||
       !Number.isSafeInteger(revision)||revision!==expected+1||
       !Number.isSafeInteger(head)||head<revision||changeCount!==Number(group.changeCount)){
      return {ok:false,snapshotRequired:true,reason:'invalid_server_receipt'};
    }
    if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner){
      return {ok:false,unavailable:true};
    }
    const first=Number(group.firstSequence),last=Number(group.lastSequence),count=Number(group.changeCount),
      range=entityOutboxSequenceRange(owner,first-1,last);
    if(!range)return {ok:false,snapshotRequired:true,reason:'key_range_unavailable'};
    const cursorKey=entityDeltaCursorKey(owner),markerKey=entityOperationKey(owner,group.operationId),
      sequenceMarkerKey=entityOperationSequenceKey(owner,last,group.operationId);
    return transaction(['outbox',WORKSPACES,'migrationMeta'],'readwrite',(tx,set)=>{
      const outbox=tx.objectStore('outbox'),entities=tx.objectStore(WORKSPACES),
        meta=tx.objectStore('migrationMeta');
      const values={manifest:null,workspace:null,cursor:null,marker:null,sequenceMarker:null,rows:null};
      let remaining=6,finished=false;
      const complete=()=>{
        remaining--;
        if(remaining!==0||finished)return;
        finished=true;
        const manifest=values.manifest,row=values.workspace,cursor=values.cursor,
          marker=values.marker,sequenceMarker=values.sequenceMarker,rows=values.rows||[];
        const workspaceRevision=row&&Number.isSafeInteger(Number(row.workspaceRevision))
          ?Number(row.workspaceRevision):(row&&Number.isSafeInteger(Number(row.revision))?Number(row.revision):null);
        const validCursor=cursor&&cursor.key===cursorKey&&cursor.ownerId===owner&&
          cursor.protocolVersion===1&&cursor.generation===manifest?.activeGeneration&&
          Number(cursor.publishRevision)===expected&&
          Number(cursor.acknowledgedSequence)===first-1&&
          Number.isSafeInteger(Number(cursor.workspaceRevision))&&
          Number(cursor.workspaceRevision)<=Number(batch.workspaceRevision)&&
          Number(cursor.remoteHeadRevision)===expected&&cursor.requiresPull===false&&
          typeof cursor.snapshotUpdatedAt==='string'&&cursor.snapshotUpdatedAt;
        if(entityRemovalOwners.has(owner)||!enabled||committedOwnerId!==owner||
           !manifest||manifest.ownerId!==owner||manifest.status!=='ready'||
           manifest.activeGeneration!==batch.generation||
           !validWorkspaceRow(row,owner)||!Number.isSafeInteger(workspaceRevision)||
           workspaceRevision!==Number(batch.workspaceRevision)||
           Number(manifest.sourceWorkspaceRevision)!==workspaceRevision||
           !Number.isSafeInteger(Number(batch.workspaceRevision))||
           !validCursor||!marker||marker.key!==markerKey||marker.ownerId!==owner||
           marker.generation!==manifest.activeGeneration||marker.kind!=='operation-marker'||
           marker.operationId!==group.operationId||Number(marker.firstSequence)!==first||
           Number(marker.lastSequence)!==last||Number(marker.count)!==count||
           !sequenceMarker||sequenceMarker.key!==sequenceMarkerKey||
           sequenceMarker.ownerId!==owner||sequenceMarker.generation!==manifest.activeGeneration||
           sequenceMarker.kind!=='operation-marker-sequence'||
           sequenceMarker.operationId!==group.operationId||
           Number(sequenceMarker.lastSequence)!==last||rows.length!==count){
          set({ok:false,snapshotRequired:true,reason:'local_outbox_changed_before_acknowledgement'});
          return;
        }
        for(let index=0;index<rows.length;index++){
          const rowChange=rows[index],change=group.changes[index],sequence=first+index;
          if(!rowChange||rowChange.ownerId!==owner||rowChange.generation!==manifest.activeGeneration||
             rowChange.kind!=='change'||rowChange.operationId!==group.operationId||
             Number(rowChange.sequence)!==sequence||rowChange.key!==entityOutboxKey(owner,sequence)||
             !change||change.collection!==rowChange.collection||change.id!==rowChange.entityId||
             change.operation!==rowChange.operation){
            set({ok:false,snapshotRequired:true,reason:'local_outbox_group_mismatch'});
            return;
          }
          if(rowChange.operation==='put'){
            if(change.position!==rowChange.position||
               JSON.stringify(change.value)!==JSON.stringify(rowChange.value)){
              set({ok:false,snapshotRequired:true,reason:'local_outbox_group_mismatch'});
              return;
            }
          }else if(change.value!==undefined&&change.value!==null){
            set({ok:false,snapshotRequired:true,reason:'local_outbox_group_mismatch'});
            return;
          }
        }
        const nextCursor={
          ...cursor,workspaceRevision,publishRevision:revision,acknowledgedSequence:last,
          remoteHeadRevision:head,requiresPull:head>revision,updatedAt:timestamp()
        };
        for(const rowChange of rows)outbox.delete(rowChange.key);
        outbox.delete(markerKey);
        outbox.delete(sequenceMarkerKey);
        meta.put(nextCursor);
        set({ok:true,removed:rows.length,cursor:nextCursor});
      };
      const requests=[
        ['manifest',meta.get(entityManifestKey(owner))],
        ['workspace',entities.get(workspaceKey(owner))],
        ['cursor',meta.get(cursorKey)],
        ['marker',outbox.get(markerKey)],
        ['sequenceMarker',outbox.get(sequenceMarkerKey)],
        ['rows',outbox.getAll(range,count+1)]
      ];
      for(const [name,request] of requests){
        request.onsuccess=()=>{values[name]=request.result||null;complete();};
      }
    });
  }

  async function applyWorkspaceEntityDeltaGroup(ownerId,group,expectedServerRevision,remoteHeadRevision,options={}){
    const owner=entityOwnerKey(ownerId),signal=options.signal||null,expected=Number(expectedServerRevision),
      remoteHead=Number(remoteHeadRevision),revisionValue=Number(group&&group.revision),
      operationId=String(group&&group.operation_id||'');
    const throwIfAborted=()=>{
      if(!signal||!signal.aborted)return;
      const error=signal.reason instanceof Error?signal.reason:new Error('The active account changed during remote entity application.');
      if(!error.code)error.code='NEXUS_SYNC_CANCELLED';
      throw error;
    };
    throwIfAborted();
    if(entityRecoveryLockedOwners.has(owner))return {ok:false,snapshotRequired:true,reason:'recovery_commit_pending'};
    if(!Number.isSafeInteger(expected)||expected<0||
       !Number.isSafeInteger(remoteHead)||remoteHead<1||
       !Number.isSafeInteger(revisionValue)||revisionValue!==expected+1||
       remoteHead<revisionValue||!operationId||operationId.length>160||
       !Array.isArray(group&&group.changes)||!group.changes.length||group.changes.length>1000){
      return {ok:false,snapshotRequired:true,reason:'invalid_remote_operation_group'};
    }
    const identities=new Set();
    let normalized;
    try{
      normalized=group.changes.map(change=>{
        if(!change||typeof change!=='object'||Array.isArray(change)||
           !ALL_ENTITY_COLLECTIONS.has(change.collection)||
           typeof change.id!=='string'||!change.id||change.id.length>512||
           !['put','delete'].includes(change.operation)){
          throw new Error('invalid_remote_change');
        }
        const isMeta=ENTITY_META_COLLECTIONS.includes(change.collection);
        if(isMeta&&(change.operation!=='put'||
           (change.collection==='trackerMeta'&&change.id!=='tracker')||
           (change.collection==='featureMeta'&&change.id!=='features'))){
          throw new Error('invalid_remote_metadata_change');
        }
        const identity=change.collection+'\u0000'+change.id;
        if(identities.has(identity))throw new Error('duplicate_remote_entity_identity');
        identities.add(identity);
        const storageCollection=isMeta?'_meta':change.collection;
        const storageId=change.collection==='trackerMeta'?'tracker':
          change.collection==='featureMeta'?'features':change.id;
        if(change.operation==='put'){
          if(!change.value||typeof change.value!=='object'||Array.isArray(change.value)||
             !Number.isSafeInteger(change.position)||change.position < -1000000000||
             change.position > 1000000000||
             (!isMeta&&String(change.value.id||'')!==change.id)||
             (isMeta&&change.position!==0)){
            throw new Error('invalid_remote_put');
          }
          return {collection:change.collection,id:change.id,storageCollection,storageId,
            operation:'put',position:change.position,value:JSON.parse(JSON.stringify(change.value))};
        }
        if(change.value!==undefined&&change.value!==null||
           change.position!==undefined&&change.position!==null){
          throw new Error('invalid_remote_delete');
        }
        return {collection:change.collection,id:change.id,storageCollection,storageId,
          operation:'delete',position:null,value:null};
      });
    }catch(error){
      return {ok:false,snapshotRequired:true,reason:String(error&&error.message||'invalid_remote_changes')};
    }
    if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner){
      return {ok:false,unavailable:true,reason:'active_entity_owner_unavailable'};
    }
    const task=entitySyncSerial.catch(()=>undefined).then(async()=>{
      if(entityRemovalOwners.has(owner)||!enabled||committedOwnerId!==owner){
        return {ok:false,unavailable:true,reason:'active_entity_owner_changed'};
      }
      const cursorKey=entityDeltaCursorKey(owner);
      const committed=await transaction([WORKSPACES,'migrationMeta','outbox'],'readwrite',(tx,set)=>{
        const entities=tx.objectStore(WORKSPACES),meta=tx.objectStore('migrationMeta'),
          outbox=tx.objectStore('outbox');
        const values={manifest:null,workspace:null,cursor:null,sequence:null};
        let coreRemaining=4,started=false;
        const fail=(reason)=>set({ok:false,snapshotRequired:true,reason});
        const applyRows=(existingRows,pendingRows)=>{
          const manifest=values.manifest,row=values.workspace,cursor=values.cursor;
          const workspaceRevision=row&&Number.isSafeInteger(Number(row.workspaceRevision))
            ?Number(row.workspaceRevision):(row&&Number.isSafeInteger(Number(row.revision))?Number(row.revision):null);
          const cursorWorkspaceRevision=Number(cursor&&cursor.workspaceRevision);
          const pendingCount=Array.isArray(pendingRows)?pendingRows.length:0;
          if(entityRemovalOwners.has(owner)||!enabled||committedOwnerId!==owner){
            fail('active_entity_owner_changed');return;
          }
          if(!manifest||manifest.ownerId!==owner||manifest.status!=='ready'||
             !manifest.activeGeneration||!validWorkspaceRow(row,owner)||
             !Number.isSafeInteger(workspaceRevision)||
             Number(manifest.sourceWorkspaceRevision)!==workspaceRevision){
            fail('entity_projection_unavailable');return;
          }
          if(!cursor||cursor.key!==cursorKey||cursor.ownerId!==owner||
             cursor.protocolVersion!==1||cursor.generation!==manifest.activeGeneration||
             !Number.isSafeInteger(cursorWorkspaceRevision)||cursorWorkspaceRevision>workspaceRevision||
             (pendingCount===0&&cursorWorkspaceRevision!==workspaceRevision)||
             !Number.isSafeInteger(Number(cursor.publishRevision))||
             !Number.isSafeInteger(Number(cursor.acknowledgedSequence))||
             !Number.isSafeInteger(Number(cursor.remoteHeadRevision))||
             Number(cursor.remoteHeadRevision)<Number(cursor.publishRevision)||
             typeof cursor.snapshotUpdatedAt!=='string'||!cursor.snapshotUpdatedAt||
             typeof cursor.requiresPull!=='boolean'||
             cursor.requiresPull!==(Number(cursor.remoteHeadRevision)>Number(cursor.publishRevision))){
            fail('local_delta_cursor_mismatch');return;
          }
          if(Number(cursor.publishRevision)===revisionValue&&
             cursor.lastAppliedOperationId===operationId){
            set({ok:true,alreadyApplied:true,applied:0,generation:manifest.activeGeneration,
              workspaceRevision,cursor:{...cursor}});
            return;
          }
          if(Number(cursor.publishRevision)!==expected||
             Number(cursor.remoteHeadRevision)>remoteHead||
             Number(cursor.acknowledgedSequence)<0){
            fail('local_delta_cursor_changed');return;
          }
          if(!Array.isArray(existingRows)||existingRows.length!==normalized.length){
            fail('remote_entity_rows_unavailable');return;
          }
          // A lagging cursor is safe only while every intervening local change is
          // represented by the verified outbox above. For collections with pending
          // local positions, only in-place updates are safe: inserts, deletes, and
          // moves would invalidate the queued absolute positions and require recovery.
          const pendingByCollection=new Map();
          for(const pending of pendingRows||[]){
            if(!pendingByCollection.has(pending.collection))pendingByCollection.set(pending.collection,[]);
            pendingByCollection.get(pending.collection).push(pending);
          }
          for(let index=0;index<normalized.length;index++){
            const change=normalized[index],existing=existingRows[index];
            if(ENTITY_META_COLLECTIONS.includes(change.collection))continue;
            const pendingInCollection=pendingByCollection.get(change.collection)||[];
            if(!pendingInCollection.length)continue;
            // A local append (position:null) is order-independent: it remains at
            // the end after a remote insert/delete. Other pending positions are
            // absolute, so same-collection inserts/deletes/moves require recovery.
            const appendOnly=pendingInCollection.every(item=>
              item.operation==='put'&&item.positionMode==='append'
            );
            if(appendOnly)continue;
            if(change.operation==='delete'||!existing||Number(existing.position)!==change.position){
              fail('local_outbox_position_rebase_required');return;
            }
          }
          const rowCount=Number(manifest.rowCount);
          if(!Number.isSafeInteger(rowCount)||rowCount<2){
            fail('invalid_entity_manifest_count');return;
          }
          const counts={...(manifest.counts||{})};
          const positionBounds={...(manifest.positionBounds||{})};
          let rowDelta=0;
          const countDeltas={};
          for(let index=0;index<normalized.length;index++){
            const change=normalized[index],existing=existingRows[index];
            if(existing&&(!existing.entityRow||existing.ownerId!==owner||
               existing.generation!==manifest.activeGeneration||
               existing.collection!==change.storageCollection||
               existing.entityId!==change.storageId)){
              fail('remote_entity_row_owner_or_generation_mismatch');return;
            }
            if(ENTITY_META_COLLECTIONS.includes(change.collection)&&!existing){
              fail('required_entity_metadata_root_missing');return;
            }
            const key=entityRecordKey(owner,manifest.activeGeneration,
              change.storageCollection,change.storageId);
            if(change.operation==='put'){
              const position=change.position;
              if(!existing){
                rowDelta++;
                if(!ENTITY_META_COLLECTIONS.includes(change.collection)){
                  countDeltas[change.collection]=(countDeltas[change.collection]||0)+1;
                }
              }
              if(!ENTITY_META_COLLECTIONS.includes(change.collection)){
                const bounds=positionBounds[change.collection]||
                  (positionBounds[change.collection]={min:position,max:position});
                const oldMin=Number(bounds.min),oldMax=Number(bounds.max);
                bounds.min=Number.isSafeInteger(oldMin)?Math.min(oldMin,position):position;
                bounds.max=Number.isSafeInteger(oldMax)?Math.max(oldMax,position):position;
              }
              entities.put({key,ownerId:owner,generation:manifest.activeGeneration,entityRow:true,
                collection:change.storageCollection,entityId:change.storageId,position,value:change.value});
            }else if(existing){
              entities.delete(key);rowDelta--;
              countDeltas[change.collection]=(countDeltas[change.collection]||0)-1;
            }
          }
          for(const [collection,delta] of Object.entries(countDeltas)){
            const current=Number(counts[collection]||0);
            if(!Number.isSafeInteger(current)||current+delta<0){
              fail('invalid_entity_collection_count');return;
            }
            counts[collection]=current+delta;
          }
          const nextCursor={
            ...cursor,workspaceRevision,publishRevision:revisionValue,
            remoteHeadRevision:Math.max(Number(cursor.remoteHeadRevision),remoteHead),
            requiresPull:Math.max(Number(cursor.remoteHeadRevision),remoteHead)>revisionValue,
            lastAppliedOperationId:operationId,updatedAt:timestamp()
          };
          meta.put({key:entityCompatibilityHydrationKey(owner),ownerId:owner,
            generation:manifest.activeGeneration,workspaceRevision,remoteRevision:revisionValue,
            operationId,updatedAt:timestamp()});
          meta.put({...manifest,status:'ready',rowCount:Math.max(2,rowCount+rowDelta),
            counts,positionBounds,lastRemoteDeltaAt:timestamp(),updatedAt:timestamp()});
          meta.put(nextCursor);
          set({ok:true,alreadyApplied:false,applied:normalized.length,
            generation:manifest.activeGeneration,workspaceRevision,cursor:nextCursor});
        };
        const start=()=>{
          if(started||coreRemaining!==0)return;
          started=true;
          const manifest=values.manifest,row=values.workspace,cursor=values.cursor;
          const workspaceRevision=row&&Number.isSafeInteger(Number(row.workspaceRevision))
            ?Number(row.workspaceRevision):(row&&Number.isSafeInteger(Number(row.revision))?Number(row.revision):null);
          if(entityRemovalOwners.has(owner)||!enabled||committedOwnerId!==owner||
             !manifest||manifest.ownerId!==owner||manifest.status!=='ready'||
             !manifest.activeGeneration||!validWorkspaceRow(row,owner)||
             !Number.isSafeInteger(workspaceRevision)||
             Number(manifest.sourceWorkspaceRevision)!==workspaceRevision||
             !cursor||cursor.key!==cursorKey||cursor.ownerId!==owner||
             cursor.protocolVersion!==1||cursor.generation!==manifest.activeGeneration||
             !Number.isSafeInteger(Number(cursor.workspaceRevision))||
             Number(cursor.workspaceRevision)>workspaceRevision||
             !Number.isSafeInteger(Number(cursor.acknowledgedSequence))||
             Number(cursor.acknowledgedSequence)<0){
            fail('entity_projection_or_cursor_unavailable');return;
          }
          const acknowledgedSequence=Number(cursor.acknowledgedSequence);
          const highWatermark=values.sequence?Number(values.sequence.value):acknowledgedSequence;
          if((values.sequence&&values.sequence.ownerId!==owner)||
             (!values.sequence&&acknowledgedSequence!==0)||
             !Number.isSafeInteger(highWatermark)||highWatermark<acknowledgedSequence){
            fail('local_outbox_cursor_unavailable');return;
          }
          const expectedPendingCount=highWatermark-acknowledgedSequence;
          if(expectedPendingCount>ENTITY_REMOTE_APPLY_MAX_PENDING_CHANGES){
            fail('local_outbox_pending_limit');return;
          }
          const pendingRange=entityOutboxSequenceRange(owner,acknowledgedSequence);
          if(!pendingRange&&expectedPendingCount>0){fail('local_outbox_cursor_unavailable');return;}
          const pendingRequest=pendingRange?outbox.getAll(
            pendingRange,ENTITY_REMOTE_APPLY_MAX_PENDING_CHANGES+1
          ):null;
          const continueWithPendingRows=pendingRows=>{
            if(!Array.isArray(pendingRows)||pendingRows.length!==expectedPendingCount||
               pendingRows.length>ENTITY_REMOTE_APPLY_MAX_PENDING_CHANGES){
              fail('local_outbox_unverified');return;
            }
            const pendingIdentities=new Set();
            for(let index=0;index<pendingRows.length;index++){
              const pending=pendingRows[index],sequence=acknowledgedSequence+index+1;
              if(!pending||pending.ownerId!==owner||
                 pending.generation!==manifest.activeGeneration||pending.kind!=='change'||
                 Number(pending.sequence)!==sequence||
                 pending.key!==entityOutboxKey(owner,sequence)||
                 !ALL_ENTITY_COLLECTIONS.has(pending.collection)||
                 typeof pending.entityId!=='string'||!pending.entityId||
                 !['put','delete'].includes(pending.operation)){
                fail('local_outbox_unverified');return;
              }
              pendingIdentities.add(pending.collection+'\u0000'+pending.entityId);
            }
            // Applying over a locally edited entity would discard its local value.
            // True identity overlaps still stop for three-way conflict recovery.
            if(normalized.some(change=>pendingIdentities.has(change.collection+'\u0000'+change.id))){
              fail('local_outbox_pending');return;
            }
            const existingRows=new Array(normalized.length);let remaining=normalized.length;
            normalized.forEach((change,index)=>{
              const key=entityRecordKey(owner,manifest.activeGeneration,
                change.storageCollection,change.storageId);
              const request=entities.get(key);
              request.onsuccess=()=>{
                existingRows[index]=request.result||null;
                remaining--;
                if(remaining===0)applyRows(existingRows,pendingRows);
              };
            });
          };
          if(pendingRequest){
            pendingRequest.onsuccess=()=>continueWithPendingRows(pendingRequest.result||[]);
          }else{
            continueWithPendingRows([]);
          }
        };
        const manifestRequest=meta.get(entityManifestKey(owner));
        const workspaceRequest=entities.get(workspaceKey(owner));
        const cursorRequest=meta.get(cursorKey);
        const sequenceRequest=meta.get(entitySequenceKey(owner));
        manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;coreRemaining--;start();};
        workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;coreRemaining--;start();};
        cursorRequest.onsuccess=()=>{values.cursor=cursorRequest.result||null;coreRemaining--;start();};
        sequenceRequest.onsuccess=()=>{values.sequence=sequenceRequest.result||null;coreRemaining--;start();};
      });
      if(!committed||committed.ok!==true)return committed||{ok:false,snapshotRequired:true,reason:'remote_apply_commit_failed'};
      if(entityRemovalOwners.has(owner)||!enabled||committedOwnerId!==owner){
        return {...committed,ok:false,snapshotRequired:true,applied:committed.applied>0,
          reason:'active_entity_owner_changed_after_commit'};
      }
      try{await refreshWorkspaceHydrationPending(committedOwnerId);}
      catch(_){if(root)root.NexusWorkspaceHydrationPending=true;}
      throwIfAborted();
      const hydrated=await hydrateWorkspaceCacheFromEntities({signal});
      if(!hydrated){
        return {...committed,ok:false,snapshotRequired:true,applied:committed.applied>0,
          reason:'compatibility_snapshot_refresh_failed'};
      }
      const workspace=await readWorkspaceEntities(owner);
      const cursorResult=await readWorkspaceEntityDeltaCursor(owner);
      if(!workspace||!cursorResult||cursorResult.ok!==true){
        return {...committed,ok:false,snapshotRequired:true,applied:committed.applied>0,
          reason:'remote_apply_post_commit_verification_failed'};
      }
      return {...committed,ok:true,workspace,cursor:cursorResult.cursor};
    });
    entitySyncSerial=task;
    task.catch(()=>undefined);
    return task;
  }

  async function readEntityManifest(ownerId){
    const owner=entityOwnerKey(ownerId),key=entityManifestKey(owner);
    return transaction(['migrationMeta'],'readonly',(tx,set)=>{
      const request=tx.objectStore('migrationMeta').get(key);
      request.onsuccess=()=>set(request.result||null);
    });
  }
  // Compare exact durable snapshot bytes without parsing or cloning a large workspace.
  // This lets an account return preserve its current workspace revision and projection.
  async function isWorkspaceSnapshotCurrent(ownerId,trackerJson,featureJson){
    const owner=entityOwnerKey(ownerId);
    if(!enabled||!database||typeof trackerJson!=='string'||typeof featureJson!=='string')return false;
    const row=await transaction([WORKSPACES],'readonly',(tx,set)=>{
      const request=tx.objectStore(WORKSPACES).get(workspaceKey(owner));
      request.onsuccess=()=>set(request.result||null);
    });
    return validWorkspaceRow(row,owner)&&row.tracker===trackerJson&&row.featureState===featureJson&&
      Number.isSafeInteger(Number(row.workspaceRevision))&&Number(row.workspaceRevision)>=0;
  }
  // Cheap, owner/revision-aware readiness probe for snapshot handoff. It reads only
  // the manifest and two generation roots; it never scans or materializes the large
  // entity collection merely to decide whether a full rebuild can be skipped.
  async function getWorkspaceEntityProjectionReadiness(ownerId){
    const owner=entityOwnerKey(ownerId);
    const unavailable=reason=>({ready:false,ownerId:owner,reason});
    if(entityRemovalOwners.has(owner))return unavailable('workspace-removal-locked');
    if(!enabled||!database)return unavailable('indexeddb-unavailable');
    if(committedOwnerId!==owner)return unavailable('owner-mismatch');
    if(entityRecoveryLockedOwners.has(owner))return unavailable('recovery-locked');
    const manifest=await readEntityManifest(owner);
    if(!manifest||manifest.ownerId!==owner||manifest.status!=='ready'||
       manifest.formatVersion!==1||typeof manifest.activeGeneration!=='string'||!manifest.activeGeneration||
       !Number.isSafeInteger(Number(manifest.rowCount))||Number(manifest.rowCount)<2||
       !manifest.counts||typeof manifest.counts!=='object'||Array.isArray(manifest.counts)||
       manifest.pendingRecoveryIntentId||manifest.pendingGeneration){
      return unavailable('manifest-not-ready');
    }
    const workspaceRevision=await readWorkspaceRevision(owner);
    if(!Number.isSafeInteger(workspaceRevision)||
       !Number.isSafeInteger(Number(manifest.sourceWorkspaceRevision))||
       Number(manifest.sourceWorkspaceRevision)!==workspaceRevision){
      return unavailable('stale-workspace-revision');
    }
    const roots=await readWorkspaceEntityRoots(owner,manifest.activeGeneration);
    if(!roots||!roots.tracker||!roots.features)return unavailable('active-generation-roots-invalid');
    // Close races with account rotation, a new manifest, or a workspace commit.
    const [latestManifest,latestWorkspaceRevision]=await Promise.all([
      readEntityManifest(owner),readWorkspaceRevision(owner)
    ]);
    if(!enabled||committedOwnerId!==owner||entityRemovalOwners.has(owner)||
       entityRecoveryLockedOwners.has(owner)||!latestManifest||latestManifest.ownerId!==owner||
       latestManifest.status!=='ready'||latestManifest.activeGeneration!==manifest.activeGeneration||
       latestManifest.pendingGeneration||latestManifest.pendingRecoveryIntentId||
       latestWorkspaceRevision!==workspaceRevision||
       Number(latestManifest.sourceWorkspaceRevision)!==workspaceRevision){
      return unavailable('projection-changed-during-readiness-check');
    }
    return {ready:true,ownerId:owner,generation:manifest.activeGeneration,
      workspaceRevision,rowCount:Number(manifest.rowCount)};
  }
  async function waitForWorkspaceEntitySync(ownerId){
    const owner=entityOwnerKey(ownerId);
    if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner){
      return {ok:false,snapshotRequired:true,reason:'entity_projection_owner_unavailable'};
    }
    // A save can enqueue another entity task while this wait is suspended. Drain
    // until the serial tail is stable, then read the manifest/revision and confirm
    // that no newer task was appended during those asynchronous reads. Otherwise
    // the cloud coordinator can mistake an in-flight incremental update for a
    // missing projection and start a destructive full-generation rebuild.
    while(true){
      const queued=entitySyncSerial;
      await queued.catch(()=>undefined);
      if(queued!==entitySyncSerial)continue;
      if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner){
        return {ok:false,snapshotRequired:true,reason:'entity_projection_owner_unavailable'};
      }
      const manifest=await readEntityManifest(owner);
      const workspaceRevision=await readWorkspaceRevision(owner);
      const workspaceSnapshotRevision=await readWorkspaceSnapshotRevision(owner);
      if(queued!==entitySyncSerial)continue;
      const projectionWorkspaceRevision=manifest&&Number.isSafeInteger(Number(manifest.sourceWorkspaceRevision))
        ?Number(manifest.sourceWorkspaceRevision):null;
      if(!manifest||manifest.status!=='ready'||!manifest.activeGeneration){
        return {ok:false,snapshotRequired:true,reason:'entity_projection_unavailable',
          workspaceRevision:Number.isSafeInteger(workspaceRevision)?workspaceRevision:null,
          projectionWorkspaceRevision};
      }
      const projectionWorkspaceSnapshotRevision=manifest&&
        manifest.sourceWorkspaceSnapshotRevision!==undefined&&
        Number.isSafeInteger(Number(manifest.sourceWorkspaceSnapshotRevision))
        ?Number(manifest.sourceWorkspaceSnapshotRevision):null;
      if(!Number.isSafeInteger(workspaceRevision)||projectionWorkspaceRevision!==workspaceRevision){
        return {ok:false,snapshotRequired:true,reason:'stale_entity_projection',
          workspaceRevision:Number.isSafeInteger(workspaceRevision)?workspaceRevision:null,
          projectionWorkspaceRevision};
      }
      if(projectionWorkspaceSnapshotRevision!==null&&
         (!Number.isSafeInteger(workspaceSnapshotRevision)||
          projectionWorkspaceSnapshotRevision!==workspaceSnapshotRevision)){
        return {ok:false,snapshotRequired:true,reason:'stale_entity_snapshot_projection',
          workspaceSnapshotRevision:Number.isSafeInteger(workspaceSnapshotRevision)?workspaceSnapshotRevision:null,
          projectionWorkspaceSnapshotRevision};
      }
      return {ok:true,workspaceRevision,projectionWorkspaceRevision,
        workspaceSnapshotRevision:Number.isSafeInteger(workspaceSnapshotRevision)?workspaceSnapshotRevision:null,
        projectionWorkspaceSnapshotRevision};
    }
  }
  async function updateEntityManifest(ownerId,expectedGeneration,update){
    const owner=entityOwnerKey(ownerId),key=entityManifestKey(owner);
    return transaction(['migrationMeta'],'readwrite',(tx,set)=>{
      const store=tx.objectStore('migrationMeta'),request=store.get(key);
      request.onsuccess=()=>{
        const current=request.result;
        if(!enabled||committedOwnerId!==owner||!current||
           current.activeGeneration!==expectedGeneration){
          try{tx.abort();}catch(_){}
          return;
        }
        store.put(update(current));
        set(true);
      };
    });
  }
  function entityOperationId(){
    return root&&root.crypto&&typeof root.crypto.randomUUID==='function'
      ?'nexus-entity-'+root.crypto.randomUUID()
      :'nexus-entity-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2);
  }
  function cloneEntityChanges(changes){
    if(!Array.isArray(changes))return null;
    return changes.map(change=>{
      if(!change||typeof change!=='object')throw new Error('An entity change must be an object.');
      const copy={collection:change.collection,id:change.id,operation:change.operation};
      if(change.position!==undefined)copy.position=change.position;
      if(change.operation==='put')copy.value=JSON.parse(JSON.stringify(change.value));
      return copy;
    });
  }
  async function syncWorkspaceEntities(ownerId,changes,options={}){
    const owner=String(ownerId||'').trim();
    if(!owner)return {skipped:true,reason:'unassigned-workspace'};
    if(entityRemovalOwners.has(owner))throw new Error('This account workspace is being permanently deleted.');
    if(!enabled||!database)return {skipped:true,reason:'indexeddb-unavailable'};
    if(committedOwnerId!==owner)throw new Error('The active account does not match the requested entity synchronization owner.');
    if(entityRecoveryLockedOwners.has(owner))throw new Error('An entity-delta recovery is pending; entity projection synchronization is paused.');
    const capturedChanges=cloneEntityChanges(changes);
    const trackerRoot=options.trackerRoot?JSON.parse(JSON.stringify(options.trackerRoot)):null;
    const featureRoot=options.featureRoot?JSON.parse(JSON.stringify(options.featureRoot)):null;
    const trackerSnapshotJson=typeof options.trackerSnapshotJson==='string'?options.trackerSnapshotJson:null;
    const featureSnapshotJson=typeof options.featureSnapshotJson==='string'?options.featureSnapshotJson:null;
    const replace=options.replace===true||capturedChanges===null;
    const task=entitySyncSerial.catch(()=>undefined).then(async()=>{
      const throwIfAborted=()=>{
        const signal=options.signal;
        if(!signal||!signal.aborted)return;
        const reason=signal.reason;
        const error=new Error(reason&&typeof reason.message==='string'
          ?reason.message:'The active account changed before entity synchronization could begin.');
        if(reason)error.cause=reason;
        error.name='AbortError';error.code='NEXUS_SYNC_CANCELLED';throw error;
      };
      throwIfAborted();
      if(entityRemovalOwners.has(owner))throw new Error('This account workspace is being permanently deleted.');
      if(options.durablePromise&&typeof options.durablePromise.then==='function')await options.durablePromise;
      throwIfAborted();
      if(!enabled||committedOwnerId!==owner)throw new Error('The active account changed before entity synchronization could begin.');
      // A later compatibility save can be committed before an earlier entity task
      // starts (both use the same serialized IndexedDB queue). Never publish an
      // older delta/root against that newer snapshot. Mark the projection stale so
      // the next queued sync rebuilds it from the newest compatibility workspace.
      const snapshotWasSuperseded=
        (trackerSnapshotJson!==null&&cache.get(TRACKER_KEY)!==trackerSnapshotJson)||
        (featureSnapshotJson!==null&&cache.get(FEATURE_KEY)!==featureSnapshotJson);
      if(snapshotWasSuperseded){
        const currentManifest=await readEntityManifest(owner);
        if(currentManifest&&currentManifest.activeGeneration){
          await updateEntityManifest(owner,currentManifest.activeGeneration,current=>({
            ...current,status:'stale',
            syncError:'A newer compatibility snapshot superseded this entity update.',
            updatedAt:timestamp()
          }));
        }
        return {ownerId:owner,mode:'superseded',skipped:true,reason:'newer-compatibility-snapshot'};
      }
      const sourceRevision=revision;
      const sourceWorkspaceRevision=await readWorkspaceRevision(owner);
      if(!Number.isSafeInteger(sourceWorkspaceRevision)){
        throw new Error('The active compatibility workspace is not durably available for entity synchronization.');
      }
      const sourceWorkspaceSnapshotRevision=await readWorkspaceSnapshotRevision(owner);
      if(!Number.isSafeInteger(sourceWorkspaceSnapshotRevision)){
        throw new Error('The active compatibility workspace snapshot revision is unavailable.');
      }
      const guardedTrackerSnapshotJson=trackerSnapshotJson!==null
        ?trackerSnapshotJson:cache.get(TRACKER_KEY);
      const guardedFeatureSnapshotJson=featureSnapshotJson!==null
        ?featureSnapshotJson:cache.get(FEATURE_KEY);
      let manifest=await readEntityManifest(owner);
      if(manifest&&manifest.pendingRecoveryIntentId){
        throw new Error('An entity-delta snapshot recovery is being committed. Record-level synchronization is paused to protect the staged generation.');
      }
      const manifestWorkspaceRevision=manifest?Number(manifest.sourceWorkspaceRevision):NaN;
      const entityRevisionChanged=!Number.isSafeInteger(manifestWorkspaceRevision)||
        manifestWorkspaceRevision!==sourceWorkspaceRevision;
      const workspaceRevisionDelta=Number.isSafeInteger(manifestWorkspaceRevision)
        ?sourceWorkspaceRevision-manifestWorkspaceRevision:null;
      // A delta is complete only when it describes the single durable workspace
      // revision immediately after the entity generation. If multiple snapshot
      // commits were missed, or a caller supplied changes without advancing the
      // mutation marker, rebuild from the latest compatibility snapshot.
      // null means "replace from the complete compatibility snapshot", not an empty
      // change list. Never read .length from the null replacement sentinel.
      const canApplyIncrementally=entityRevisionChanged&&
        Array.isArray(capturedChanges)&&capturedChanges.length>0&&workspaceRevisionDelta===1;
      const needsReplacement=replace||!manifest||manifest.status!=='ready'||!manifest.activeGeneration||
        (entityRevisionChanged&&!canApplyIncrementally)||
        (!entityRevisionChanged&&Array.isArray(capturedChanges)&&capturedChanges.length>0);
      if(needsReplacement){
        let stateSnapshot=null,featureSnapshot=null;
        let sourceTrackerSnapshotJson=guardedTrackerSnapshotJson;
        let sourceFeatureSnapshotJson=guardedFeatureSnapshotJson;
        if(trackerSnapshotJson!==null&&featureSnapshotJson!==null){
          stateSnapshot=JSON.parse(trackerSnapshotJson);
          featureSnapshot=JSON.parse(featureSnapshotJson);
        }else{
          const compatibility=await readWorkspace(owner,{includeRawSnapshot:true});
          if(!compatibility||!compatibility.state||!compatibility.featureState){
            throw new Error('A complete compatibility workspace is required to initialize the entity projection.');
          }
          stateSnapshot=compatibility.state;
          featureSnapshot=compatibility.featureState;
          sourceTrackerSnapshotJson=compatibility.trackerJson||sourceTrackerSnapshotJson;
          sourceFeatureSnapshotJson=compatibility.featureStateJson||sourceFeatureSnapshotJson;
        }
        if(typeof sourceTrackerSnapshotJson!=='string'||typeof sourceFeatureSnapshotJson!=='string'){
          throw new Error('The exact committed compatibility snapshot is unavailable for projection verification.');
        }
        const result=await migrateWorkspaceEntities(owner,stateSnapshot,featureSnapshot,{
          // Re-read the database-wide revision immediately before entering migration.
          // Queue-only writes may advance it while the workspace revision stays stable.
          expectedRevision:revision,sourceWorkspaceRevision,sourceWorkspaceSnapshotRevision,
          trackerSnapshotJson:sourceTrackerSnapshotJson,featureSnapshotJson:sourceFeatureSnapshotJson,
          signal:options.signal
        });
        entitySyncError=null;entitySyncLastSuccessAt=timestamp();
        return {...result,mode:'snapshot-backfill'};
      }

      const delta=Array.isArray(capturedChanges)?capturedChanges.slice():[];
      if(trackerRoot||featureRoot){
        const currentRoots=await readWorkspaceEntityRoots(owner,manifest.activeGeneration);
        if(!currentRoots)throw new Error('The active entity metadata roots are unavailable; snapshot recovery is required.');
        // Metadata-only edits (preferences, planner settings, curriculum markers)
        // must update the entity roots without generating duplicate outbox records
        // when an ordinary record mutation already carried unchanged metadata.
        if(trackerRoot&&JSON.stringify(currentRoots.tracker)!==JSON.stringify(trackerRoot)){
          delta.push({collection:'trackerMeta',id:'tracker',operation:'put',position:0,value:trackerRoot});
        }
        if(featureRoot&&JSON.stringify(currentRoots.features)!==JSON.stringify(featureRoot)){
          delta.push({collection:'featureMeta',id:'features',operation:'put',position:0,value:featureRoot});
        }
      }
      if(!delta.length){
        const currentWorkspaceSnapshotRevision=await readWorkspaceSnapshotRevision(owner);
        const snapshotsStillCurrent=typeof guardedTrackerSnapshotJson==='string'&&
          typeof guardedFeatureSnapshotJson==='string'&&
          cache.get(TRACKER_KEY)===guardedTrackerSnapshotJson&&
          cache.get(FEATURE_KEY)===guardedFeatureSnapshotJson&&
          currentWorkspaceSnapshotRevision===sourceWorkspaceSnapshotRevision;
        if(!snapshotsStillCurrent){
          throw new Error('The local workspace changed while its unchanged entity projection was being verified.');
        }
        if(Number(manifest.sourceWorkspaceSnapshotRevision)!==sourceWorkspaceSnapshotRevision){
          await updateEntityManifest(owner,manifest.activeGeneration,current=>({
            ...current,status:'ready',sourceRevision:sourceRevision,sourceWorkspaceRevision,
            sourceWorkspaceSnapshotRevision,updatedAt:timestamp()
          }));
        }
        entitySyncError=null;entitySyncLastSuccessAt=timestamp();
        return {ownerId:owner,mode:'unchanged',applied:0,batches:0,sourceRevision:manifest.sourceRevision,
          sourceWorkspaceRevision,sourceWorkspaceSnapshotRevision};
      }

      const activeGeneration=manifest.activeGeneration;
      await updateEntityManifest(owner,activeGeneration,current=>({...current,status:'updating',updatedAt:timestamp()}));
      const operationId=entityOperationId();
      let applied=0,batches=0;
      try{
        for(let offset=0;offset<delta.length;offset+=1000){
          if(!enabled||committedOwnerId!==owner)throw new Error('The active account changed during entity synchronization.');
          const batch=delta.slice(offset,offset+1000);
          const result=await writeWorkspaceEntityChanges(owner,batch,{
            operationId:operationId+'-'+String(batches+1),
            expectedWorkspaceRevision:sourceWorkspaceRevision,
            expectedManifestWorkspaceRevision:manifestWorkspaceRevision
          });
          if(!result||result.ownerId!==owner)throw new Error('An entity-change batch could not be committed.');
          applied+=batch.length;batches++;
        }
        const sourceSnapshotsStillCurrent=
          typeof guardedTrackerSnapshotJson==='string'&&
          typeof guardedFeatureSnapshotJson==='string'&&
          cache.get(TRACKER_KEY)===guardedTrackerSnapshotJson&&
          cache.get(FEATURE_KEY)===guardedFeatureSnapshotJson;
        const currentWorkspaceSnapshotRevision=await readWorkspaceSnapshotRevision(owner);
        if(!enabled||committedOwnerId!==owner||!sourceSnapshotsStillCurrent||
           currentWorkspaceSnapshotRevision!==sourceWorkspaceSnapshotRevision){
          throw new Error('The local workspace changed while its entity projection was being updated.');
        }
        await updateEntityManifest(owner,activeGeneration,current=>({
          ...current,status:'ready',sourceRevision:sourceRevision,sourceWorkspaceRevision,
          sourceWorkspaceSnapshotRevision,lastEntitySyncAt:timestamp(),updatedAt:timestamp()
        }));
        entitySyncError=null;entitySyncLastSuccessAt=timestamp();
        return {ownerId:owner,mode:'incremental',applied,batches,sourceRevision};
      }catch(error){
        try{
          await updateEntityManifest(owner,activeGeneration,current=>({
            ...current,status:'stale',syncError:String(error&&error.message||error).slice(0,240),updatedAt:timestamp()
          }));
        }catch(_){}
        entitySyncError=String(error&&error.message||error).slice(0,240);
        throw error;
      }
    });
    const completedTask=task.then(async result=>{
      if(result&&result.ownerId===owner&&result.skipped!==true){
        try{await bindWorkspacePendingOperations(owner);}
        catch(error){console.warn('Nexus workspace operation generation binding was deferred.',error);}
      }
      return result;
    });
    entitySyncSerial=completedTask;
    completedTask.catch(()=>undefined);
    return completedTask;
  }

  async function beginWorkspaceEntityRecovery(ownerId,input){
    const owner=entityOwnerKey(ownerId),intentId=String(input&&input.intentId||'').trim(),
      candidateDigest=String(input&&input.candidateDigest||''),baseUpdatedAt=String(input&&input.baseUpdatedAt||''),
      expectedHeadRevision=Number(input&&input.expectedHeadRevision),snapshotRevision=Number(input&&input.snapshotRevision),
      pendingSnapshotProof=input&&input.pendingSnapshotProof,
      pendingOutboxProof=input&&input.pendingOutboxProof;
    if(!input||typeof input!=='object'||entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner)
      throw new Error('The active account is not available for local recovery staging.');
    const validPendingProof=pendingSnapshotProof===undefined||pendingSnapshotProof===null||
      (!!pendingSnapshotProof&&typeof pendingSnapshotProof==='object'&&!Array.isArray(pendingSnapshotProof)&&
       pendingSnapshotProof.ownerId===owner&&typeof pendingSnapshotProof.operationId==='string'&&
       !!pendingSnapshotProof.operationId&&Number.isSafeInteger(Number(pendingSnapshotProof.localSequence))&&
       typeof pendingSnapshotProof.baseServerVersion==='string'&&!!pendingSnapshotProof.baseServerVersion&&
       typeof pendingSnapshotProof.payloadDigest==='string'&&/^[a-f0-9]{64}$/i.test(pendingSnapshotProof.payloadDigest));
    const validPendingOutboxProof=pendingOutboxProof===undefined||pendingOutboxProof===null||
      (!!pendingOutboxProof&&typeof pendingOutboxProof==='object'&&!Array.isArray(pendingOutboxProof)&&
       pendingOutboxProof.ownerId===owner&&typeof pendingOutboxProof.activeGeneration==='string'&&
       !!pendingOutboxProof.activeGeneration&&Number.isSafeInteger(Number(pendingOutboxProof.workspaceRevision))&&
       Number.isSafeInteger(Number(pendingOutboxProof.throughSequence))&&
       Number.isSafeInteger(Number(pendingOutboxProof.groupCount))&&Number(pendingOutboxProof.groupCount)>=0&&
       Number.isSafeInteger(Number(pendingOutboxProof.changeCount))&&Number(pendingOutboxProof.changeCount)>=0&&
       typeof pendingOutboxProof.digest==='string'&&/^[a-f0-9]{64}$/i.test(pendingOutboxProof.digest)&&
        typeof pendingOutboxProof.localPayloadDigest==='string'&&/^[a-f0-9]{64}$/i.test(pendingOutboxProof.localPayloadDigest)&&
       pendingOutboxProof.cursor&&typeof pendingOutboxProof.cursor==='object'&&
       typeof pendingOutboxProof.cursor.generation==='string'&&
       Number.isSafeInteger(Number(pendingOutboxProof.cursor.publishRevision))&&
       Number.isSafeInteger(Number(pendingOutboxProof.cursor.acknowledgedSequence))&&
       Number.isSafeInteger(Number(pendingOutboxProof.cursor.remoteHeadRevision))&&
        Number(pendingOutboxProof.cursor.remoteHeadRevision)>=Number(pendingOutboxProof.cursor.publishRevision)&&
       typeof pendingOutboxProof.cursor.snapshotUpdatedAt==='string'&&!!pendingOutboxProof.cursor.snapshotUpdatedAt&&
       typeof pendingOutboxProof.cursor.requiresPull==='boolean'&&
        pendingOutboxProof.cursor.requiresPull===
          (Number(pendingOutboxProof.cursor.remoteHeadRevision)>Number(pendingOutboxProof.cursor.publishRevision)));
    if(!validPendingProof||!validPendingOutboxProof||!intentId||intentId.length>160||!/^[a-f0-9]{64}$/i.test(candidateDigest)||!baseUpdatedAt||
       !Number.isSafeInteger(expectedHeadRevision)||expectedHeadRevision<0||
       !Number.isSafeInteger(snapshotRevision)||snapshotRevision<0||snapshotRevision>expectedHeadRevision||
       !Array.isArray(input.conflicts)||input.conflicts.length>10000||
       (input.payloadMetadata!==undefined&&(!input.payloadMetadata||typeof input.payloadMetadata!=='object'||Array.isArray(input.payloadMetadata))))
      throw new Error('The entity-delta recovery intent is invalid. The pending snapshot proof must remain owner- and revision-bound.');
    const conflictsJson=JSON.stringify(input.conflicts),payloadMetadata=JSON.stringify(input.payloadMetadata||{}),
      pendingSnapshotProofJson=JSON.stringify(pendingSnapshotProof||null),
      pendingOutboxProofJson=JSON.stringify(pendingOutboxProof||null);
    if(conflictsJson.length>5*1024*1024||payloadMetadata.length>64*1024||
       pendingSnapshotProofJson.length>8192||pendingOutboxProofJson.length>8192)
      throw new Error('The recovery intent metadata exceeds the safe size limit.');
    // Acquire the account write lock before yielding. Existing serialized
    // entity tasks are drained below; all new compatibility/entity mutations
    // are rejected until the staged generation is atomically committed.
    entityRecoveryLockedOwners.add(owner);
    await entitySyncSerial.catch(()=>undefined);
    await serial.catch(()=>undefined);
    await persistPending();
    const manifestKey=entityManifestKey(owner),intentKey=entityDeltaRecoveryKey(owner);
    const result=await transaction(['migrationMeta'],'readwrite',(tx,set)=>{
      const store=tx.objectStore('migrationMeta'),values={manifest:null,intent:null};let remaining=2;
      const finish=()=>{
        remaining--;if(remaining!==0)return;
        const manifest=values.manifest,current=values.intent;
        if(current){
          set(current.ownerId===owner&&current.intentId===intentId&&current.candidateDigest===candidateDigest&&
            current.expectedHeadRevision===expectedHeadRevision&&current.baseUpdatedAt===baseUpdatedAt
            ?{ok:true,created:false,intent:{...current}}:{ok:false,reason:'another_entity_recovery_is_pending'});
          return;
        }
        if(!manifest||manifest.ownerId!==owner||manifest.status!=='ready'||!manifest.activeGeneration||
           manifest.pendingGeneration||manifest.pendingRecoveryIntentId){
          set({ok:false,reason:'active_entity_generation_unavailable'});return;
        }
        const intent={key:intentKey,ownerId:owner,intentId,phase:'prepared',activeGeneration:manifest.activeGeneration,
          baseUpdatedAt,expectedHeadRevision,snapshotRevision,candidateDigest,
          conflicts:JSON.parse(conflictsJson),payloadMetadata:JSON.parse(payloadMetadata),
          pendingSnapshotProof:JSON.parse(pendingSnapshotProofJson),
          pendingOutboxProof:JSON.parse(pendingOutboxProofJson),
          createdAt:timestamp(),updatedAt:timestamp()};
        store.put(intent);set({ok:true,created:true,intent});
      };
      const m=store.get(manifestKey),i=store.get(intentKey);
      m.onsuccess=()=>{values.manifest=m.result||null;finish();};
      i.onsuccess=()=>{values.intent=i.result||null;finish();};
    });
    if(!result||result.ok!==true){
      const persisted=await transaction(['migrationMeta'],'readonly',(tx,set)=>{
        const request=tx.objectStore('migrationMeta').get(intentKey);
        request.onsuccess=()=>set(request.result||null);
      }).catch(()=>null);
      if(!persisted||persisted.ownerId!==owner)entityRecoveryLockedOwners.delete(owner);
    }
    return result;
  }

  // A recovery candidate that is semantically identical to the durable workspace may reuse
  // its already-published owner/revision-bound generation. This avoids writing a
  // second 100k+ row generation merely to reset a verified Delta cursor.
  async function stageWorkspaceEntityRecoveryFromActive(ownerId,intentId,candidateDigest,
      trackerSnapshotJson,featureSnapshotJson){
    const owner=entityOwnerKey(ownerId),id=String(intentId||''),
      digest=String(candidateDigest||'');
    if(!id||id.length>160||!/^[a-f0-9]{64}$/i.test(digest)||
       typeof trackerSnapshotJson!=='string'||typeof featureSnapshotJson!=='string'){
      return {ok:false,reason:'active_projection_reuse_preconditions_failed'};
    }
    let tracker,features;
    try{tracker=JSON.parse(trackerSnapshotJson);features=JSON.parse(featureSnapshotJson);}
    catch(_){return {ok:false,reason:'active_projection_reuse_preconditions_failed'};}
    if(!tracker||typeof tracker!=='object'||Array.isArray(tracker)||
       !features||typeof features!=='object'||Array.isArray(features)){
      return {ok:false,reason:'active_projection_reuse_preconditions_failed'};
    }
    if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner||
       !entityRecoveryLockedOwners.has(owner)){
      return {ok:false,reason:'active_projection_reuse_preconditions_failed'};
    }
    await entitySyncSerial.catch(()=>undefined);
    await serial.catch(()=>undefined);
    await persistPending();
    if(!enabled||committedOwnerId!==owner||entityRemovalOwners.has(owner)||pending.size){
      return {ok:false,reason:'active_projection_reuse_preconditions_failed'};
    }
    return transaction(['migrationMeta',WORKSPACES],'readwrite',(tx,set)=>{
      const migration=tx.objectStore('migrationMeta'),workspaces=tx.objectStore(WORKSPACES);
      const values={manifest:null,intent:null,workspace:null,trackerRoot:null,featureRoot:null};
      let remaining=3,finished=false;
      const finish=()=>{
        remaining--;
        if(remaining!==0||finished)return;
        finished=true;
        const manifest=values.manifest,intent=values.intent,workspace=values.workspace;
        const workspaceRevision=workspace&&Number(workspace.workspaceRevision);
        const rowCount=manifest&&Number(manifest.rowCount);
        const counts=manifest&&manifest.counts;
        const collections=TRACKER_ENTITY_COLLECTIONS.concat(FEATURE_ENTITY_COLLECTIONS);
        const expectedRowCount=collections.reduce((sum,key)=>{
          const source=TRACKER_ENTITY_COLLECTIONS.includes(key)?tracker:features;
          return sum+(Array.isArray(source[key])?source[key].length:0);
        },2);
        const countsMatch=!!(counts&&typeof counts==='object'&&!Array.isArray(counts)&&
          collections.every(key=>{
            const source=TRACKER_ENTITY_COLLECTIONS.includes(key)?tracker:features;
            const expected=Array.isArray(source[key])?source[key].length:0;
            const recorded=counts[key];
            return expected===0
              ?(recorded===undefined||recorded===0)
              :(Number.isSafeInteger(Number(recorded))&&Number(recorded)===expected);
          }));
        const rootsMatch=!!(values.trackerRoot&&values.featureRoot&&
          values.trackerRoot.ownerId===owner&&values.featureRoot.ownerId===owner&&
          values.trackerRoot.generation===manifest?.activeGeneration&&
          values.featureRoot.generation===manifest?.activeGeneration&&
          values.trackerRoot.collection==='_meta'&&values.trackerRoot.entityId==='tracker'&&
          values.featureRoot.collection==='_meta'&&values.featureRoot.entityId==='features'&&
          sameJsonValue(values.trackerRoot.value,entityRootValue(tracker,TRACKER_ENTITY_COLLECTIONS))&&
          sameJsonValue(values.featureRoot.value,entityRootValue(features,FEATURE_ENTITY_COLLECTIONS)));
        const valid=enabled&&committedOwnerId===owner&&!entityRemovalOwners.has(owner)&&
          entityRecoveryLockedOwners.has(owner)&&pending.size===0&&
          manifest&&manifest.ownerId===owner&&manifest.status==='ready'&&
          manifest.formatVersion===1&&typeof manifest.activeGeneration==='string'&&manifest.activeGeneration&&
          !manifest.pendingGeneration&&!manifest.pendingRecoveryIntentId&&
          Number.isSafeInteger(rowCount)&&rowCount===expectedRowCount&&countsMatch&&
          validWorkspaceRow(workspace,owner)&&
          sameJsonText(workspace.tracker,tracker)&&sameJsonText(workspace.featureState,features)&&
          Number.isSafeInteger(workspaceRevision)&&workspaceRevision>=0&&
          Number.isSafeInteger(Number(manifest.sourceWorkspaceRevision))&&
          Number(manifest.sourceWorkspaceRevision)===workspaceRevision&&
          Number.isSafeInteger(Number(manifest.sourceRevision))&&rootsMatch&&
          intent&&intent.ownerId===owner&&intent.intentId===id&&intent.phase==='prepared'&&
          intent.candidateDigest===digest&&intent.activeGeneration===manifest.activeGeneration;
        if(!valid){
          set({ok:false,reason:'active_projection_reuse_preconditions_failed'});
          return;
        }
        const generation=manifest.activeGeneration;
        migration.put({...manifest,pendingGeneration:generation,pendingRecoveryIntentId:id,
          pendingRowCount:rowCount,pendingCounts:manifest.counts||{},
          pendingPositionBounds:manifest.positionBounds||{},
          pendingSourceRevision:manifest.sourceRevision,
          pendingSourceWorkspaceRevision:workspaceRevision,
          migrationStatus:'recovery-staged',updatedAt:timestamp()});
        migration.put({...intent,phase:'staged',pendingGeneration:generation,
          reusedActiveGeneration:true,updatedAt:timestamp()});
        set({ok:true,reusedActiveGeneration:true,generation,rowCount,
          counts:manifest.counts||{},sourceRevision:manifest.sourceRevision,
          sourceWorkspaceRevision:workspaceRevision});
      };
      const manifestRequest=migration.get(entityManifestKey(owner));
      const intentRequest=migration.get(entityDeltaRecoveryKey(owner));
      const workspaceRequest=workspaces.get(workspaceKey(owner));
      manifestRequest.onsuccess=()=>{
        values.manifest=manifestRequest.result||null;
        const generation=values.manifest&&values.manifest.activeGeneration;
        if(!generation){finish();return;}
        remaining+=2;
        const trackerRequest=workspaces.get(entityRecordKey(owner,generation,'_meta','tracker'));
        const featureRequest=workspaces.get(entityRecordKey(owner,generation,'_meta','features'));
        trackerRequest.onsuccess=()=>{values.trackerRoot=trackerRequest.result||null;finish();};
        featureRequest.onsuccess=()=>{values.featureRoot=featureRequest.result||null;finish();};
        finish();
      };
      intentRequest.onsuccess=()=>{values.intent=intentRequest.result||null;finish();};
      workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;finish();};
    });
  }

  async function readWorkspaceEntityRecovery(ownerId){
    const owner=entityOwnerKey(ownerId);
    if(!enabled||!database||committedOwnerId!==owner||entityRemovalOwners.has(owner))return null;
    const recovery=await transaction(['migrationMeta'],'readonly',(tx,set)=>{
      const store=tx.objectStore('migrationMeta'),values={intent:null,manifest:null};let remaining=2;
      const finish=()=>{remaining--;if(remaining===0)set(values.intent?{intent:{...values.intent},manifest:values.manifest}:null);};
      const i=store.get(entityDeltaRecoveryKey(owner)),m=store.get(entityManifestKey(owner));
      i.onsuccess=()=>{values.intent=i.result||null;finish();};
      m.onsuccess=()=>{values.manifest=m.result||null;finish();};
    });
    // Recovery locks are in-memory, while the journal is durable. Account handoff
    // can make a previously inactive owner current in a page that never bootstrapped
    // under that owner, so every owner-scoped journal read must rehydrate its lock.
    if(recovery&&recovery.intent&&['prepared','staged','published'].includes(recovery.intent.phase)){
      entityRecoveryLockedOwners.add(owner);
    }else{
      entityRecoveryLockedOwners.delete(owner);
    }
    return recovery;
  }

  function validRecoveryRemoteReadbackProof(owner,intent,publication){
    if(!intent||(!intent.pendingSnapshotProof&&!intent.pendingOutboxProof))return true;
    const proof=publication&&publication.remoteReadbackProof;
    const exactOutboxRequired=!!(intent.pendingOutboxProof&&
      Number(intent.pendingOutboxProof.groupCount)>0);
    return !!(proof&&proof.proofVersion===1&&proof.remoteReadbackVerified===true&&
      proof.pendingLocalChangesPreserved===true&&
      (!exactOutboxRequired||(proof.pendingOutboxOverlayApplied===true&&
        Number(proof.pendingLocalChangeCount)>0))&&proof.ownerId===owner&&
      proof.candidateDigest===intent.candidateDigest&&
      proof.remotePayloadDigest===intent.candidateDigest&&
      typeof proof.snapshotUpdatedAt==='string'&&proof.snapshotUpdatedAt===publication.updated_at&&
      Number.isSafeInteger(Number(proof.snapshotRevision))&&
      Number(proof.snapshotRevision)===Number(publication.snapshotRevision)&&
      Number.isSafeInteger(Number(proof.headRevision))&&
      Number(proof.headRevision)===Number(publication.headRevision)&&
      Number.isSafeInteger(Number(proof.compactedThroughRevision))&&
      Number(proof.compactedThroughRevision)===Number(publication.compactedThroughRevision)&&
      Number.isSafeInteger(Number(proof.pendingLocalChangeCount))&&
      Number(proof.pendingLocalChangeCount)>=0&&
      stableEntityOperationJson(proof.pendingSnapshotProof||null)===
        stableEntityOperationJson(intent.pendingSnapshotProof||null)&&
      stableEntityOperationJson(proof.pendingOutboxProof||null)===
        stableEntityOperationJson(intent.pendingOutboxProof||null));
  }


  function workspaceContainsPendingOutboxChanges(tracker,features,groups){
    if(!isRecord(tracker)||!isRecord(features)||!Array.isArray(groups))return false;
    const touchedRows=new Map(),metadataFields={trackerMeta:new Map(),featureMeta:new Map()};
    for(const group of groups){
      if(!group||!Array.isArray(group.changes)||!group.changes.length)return false;
      for(const change of group.changes){
        if(!change||typeof change.collection!=='string'||typeof change.id!=='string'||!change.id)
          return false;
        if(change.collection==='trackerMeta'||change.collection==='featureMeta'){
          if(change.operation!=='put'||!isRecord(change.value))return false;
          for(const [field,value] of Object.entries(change.value))
            metadataFields[change.collection].set(field,value);
          continue;
        }
        const trackerCollection=TRACKER_ENTITY_COLLECTIONS.includes(change.collection);
        const featureCollection=FEATURE_ENTITY_COLLECTIONS.includes(change.collection);
        if((!trackerCollection&&!featureCollection)||
           !['put','delete'].includes(change.operation))return false;
        if(change.operation==='put'&&
           (!isRecord(change.value)||String(change.value.id)!==change.id))return false;
        touchedRows.set(change.collection+'\u0000'+change.id,change);
      }
    }
    for(const change of touchedRows.values()){
      const root=TRACKER_ENTITY_COLLECTIONS.includes(change.collection)?tracker:features;
      const rows=Array.isArray(root[change.collection])?root[change.collection]:[];
      const row=rows.find(item=>isRecord(item)&&String(item.id)===change.id)||null;
      if(change.operation==='delete'){
        if(row)return false;
      }else if(!row||!sameJsonValue(row,change.value)){
        return false;
      }
    }
    for(const collection of ['trackerMeta','featureMeta']){
      const root=collection==='trackerMeta'?tracker:features;
      for(const [field,value] of metadataFields[collection]){
        if(!Object.prototype.hasOwnProperty.call(root,field)||!sameJsonValue(root[field],value))
          return false;
      }
    }
    return true;
  }

  async function markWorkspaceEntityRecoveryPublished(ownerId,intentId,publication){
    const owner=entityOwnerKey(ownerId),id=String(intentId||''),
      stamp=String(publication&&publication.updated_at||''),snapshot=Number(publication&&publication.snapshotRevision),
      head=Number(publication&&publication.headRevision),compacted=Number(publication&&publication.compactedThroughRevision);
    if(!publication||publication.verified!==true||!stamp||!Number.isSafeInteger(snapshot)||
       !Number.isSafeInteger(head)||!Number.isSafeInteger(compacted)||snapshot<0||head<snapshot||compacted<snapshot)
      throw new Error('A verified, revision-matched server snapshot is required to advance local recovery.');
    return transaction(['migrationMeta'],'readwrite',(tx,set)=>{
      const store=tx.objectStore('migrationMeta'),values={intent:null,manifest:null};let remaining=2;
      const finish=()=>{
        remaining--;if(remaining!==0)return;
        const intent=values.intent,manifest=values.manifest;
        if(!intent||intent.ownerId!==owner||intent.intentId!==id||!manifest||manifest.ownerId!==owner||
           manifest.pendingRecoveryIntentId!==id||manifest.pendingGeneration!==intent.pendingGeneration||
           snapshot!==intent.expectedHeadRevision){
          set({ok:false,reason:'recovery_publication_does_not_match_staged_generation'});return;
        }
        if(!validRecoveryRemoteReadbackProof(owner,intent,publication)){
          set({ok:false,reason:'recovery_remote_readback_proof_required'});return;
        }
        if(intent.phase==='published'){
          const prior=intent.publication||{};
          if(prior.updated_at!==stamp||Number(prior.snapshotRevision)!==snapshot){
            set({ok:false,reason:'recovery_publication_mismatch'});return;
          }
          // The candidate snapshot may remain unchanged while later server
          // operations arrive. Preserve the furthest verified head for the
          // cursor created by the final local commit.
          const refreshed={...intent,publication:{...prior,
            headRevision:Math.max(Number(prior.headRevision)||snapshot,head),
            compactedThroughRevision:Math.max(Number(prior.compactedThroughRevision)||snapshot,compacted),
            remoteReadbackProof:publication.remoteReadbackProof||prior.remoteReadbackProof||null},
            updatedAt:timestamp()};
          store.put(refreshed);
          set({ok:true,alreadyPublished:true,intent:refreshed});
          return;
        }
        if(intent.phase!=='staged'){set({ok:false,reason:'recovery_generation_not_staged'});return;}
        const next={...intent,phase:'published',
          publication:{updated_at:stamp,snapshotRevision:snapshot,headRevision:head,
            compactedThroughRevision:compacted,storageMode:String(publication.storageMode||'unknown'),
            remoteReadbackProof:publication.remoteReadbackProof||null},
          publishedAt:timestamp(),updatedAt:timestamp()};
        store.put(next);set({ok:true,alreadyPublished:false,intent:next});
      };
      const i=store.get(entityDeltaRecoveryKey(owner)),m=store.get(entityManifestKey(owner));
      i.onsuccess=()=>{values.intent=i.result||null;finish();};
      m.onsuccess=()=>{values.manifest=m.result||null;finish();};
    });
  }

  async function commitWorkspaceEntityRecovery(ownerId,intentId,entries,candidateDigest){
    const owner=entityOwnerKey(ownerId),id=String(intentId||''),completedKey=entityDeltaRecoveryCompletedKey(owner);
    if(!Array.isArray(entries)||entries.length<4)throw new Error('A complete local recovery transaction is required.');
    const seen=new Set(),normalized=entries.map(entry=>{
      if(!entry||typeof entry.key!=='string'||!(typeof entry.value==='string'||entry.value===null)||
         !isManagedKey(entry.key)||seen.has(entry.key))throw new Error('The local recovery transaction contains invalid or duplicate storage entries.');
      seen.add(entry.key);return {key:entry.key,value:entry.value};
    });
    const trackerEntry=normalized.find(entry=>entry.key===TRACKER_KEY),featureEntry=normalized.find(entry=>entry.key===FEATURE_KEY);
    if(!trackerEntry||!featureEntry||typeof trackerEntry.value!=='string'||typeof featureEntry.value!=='string'||
       normalized.some(entry=>entry.key===OWNER_KEY))
      throw new Error('A recovery commit must include both workspace snapshots without changing account ownership.');
    let tracker,features;
    try{tracker=JSON.parse(trackerEntry.value);features=JSON.parse(featureEntry.value);}
    catch(_){throw new Error('The candidate workspace snapshots are not valid JSON.');}
    if(!tracker||typeof tracker!=='object'||Array.isArray(tracker)||!features||typeof features!=='object'||Array.isArray(features))
      throw new Error('The candidate workspace snapshots are invalid.');
    if(entityRemovalOwners.has(owner)||!enabled||!database||committedOwnerId!==owner)
      throw new Error('The active account is not available for local recovery commit.');
    await entitySyncSerial.catch(()=>undefined);
    const task=serial.catch(()=>undefined).then(async()=>{
      await persistPending();
      if(!enabled||committedOwnerId!==owner||pending.size)
        throw new Error('Local workspace writes could not be quiesced for recovery commit.');
      // A completed recovery removes its live intent. Check the durable completion
      // receipt first so a retry after a successful atomic commit is idempotent
      // instead of being mistaken for an unowned/missing intent.
      const completedReceipt=await transaction(['migrationMeta'],'readonly',(tx,set)=>{
        const request=tx.objectStore('migrationMeta').get(completedKey);
        request.onsuccess=()=>set(request.result||null);
      });
      if(completedReceipt&&completedReceipt.ownerId===owner&&completedReceipt.intentId===id){
        const receiptCursor=completedReceipt.cursor,receiptPublication=completedReceipt.publication||{};
        if(completedReceipt.candidateDigest!==candidateDigest)
          throw new Error('recovery_intent_id_reused');
        if(!completedReceipt.generation||!receiptCursor||receiptCursor.key!==entityDeltaCursorKey(owner)||
           receiptCursor.ownerId!==owner||receiptCursor.generation!==completedReceipt.generation||
           receiptPublication.updated_at!==receiptCursor.snapshotUpdatedAt||
           Number(receiptPublication.snapshotRevision)!==Number(receiptCursor.publishRevision)||
           Number(receiptPublication.headRevision)!==Number(receiptCursor.remoteHeadRevision)||
           receiptCursor.requiresPull!==(Number(receiptCursor.remoteHeadRevision)>Number(receiptCursor.publishRevision))){
          throw new Error('recovery_completion_receipt_invalid');
        }
        return {ok:true,alreadyCommitted:true,revision,generation:completedReceipt.generation,
          cursor:{...receiptCursor}};
      }
      const recoveryBeforeCommit=await readWorkspaceEntityRecovery(owner);
      if(!recoveryBeforeCommit||!recoveryBeforeCommit.intent||
         recoveryBeforeCommit.intent.intentId!==id){
        throw new Error('The owner-bound recovery intent could not be verified before local commit.');
      }
      if(!validRecoveryRemoteReadbackProof(owner,recoveryBeforeCommit.intent,
          recoveryBeforeCommit.intent.publication)){
        throw new Error('The owner-bound exact remote snapshot read-back proof is missing or invalid; pending local changes remain preserved.');
      }
      const outboxBeforeCommit=await readWorkspaceEntityDeltaRecoveryState(owner);
      if(!outboxBeforeCommit||outboxBeforeCommit.ok!==true){
        throw new Error('The local Delta outbox could not be verified before recovery commit; pending changes remain preserved.');
      }
      const pendingOutboxProof=recoveryBeforeCommit.intent.pendingOutboxProof||null,
        proofCursor=pendingOutboxProof&&pendingOutboxProof.cursor||null;
      if(pendingOutboxProof){
        const cursor=outboxBeforeCommit.cursor,outbox=outboxBeforeCommit.outbox;
        if(pendingOutboxProof.ownerId!==owner||
           outboxBeforeCommit.activeGeneration!==pendingOutboxProof.activeGeneration||
           outboxBeforeCommit.workspaceRevision!==Number(pendingOutboxProof.workspaceRevision)||
           outbox.highWatermark!==Number(pendingOutboxProof.throughSequence)||
           outbox.throughSequence!==Number(pendingOutboxProof.throughSequence)||
           outbox.groupCount!==Number(pendingOutboxProof.groupCount)||
           outbox.changeCount!==Number(pendingOutboxProof.changeCount)||
           outbox.groups.length!==Number(pendingOutboxProof.groupCount)||outbox.hasMore===true||
           outbox.digest!==pendingOutboxProof.digest||
           !proofCursor||cursor.generation!==proofCursor.generation||
           Number(cursor.publishRevision)!==Number(proofCursor.publishRevision)||
           Number(cursor.acknowledgedSequence)!==Number(proofCursor.acknowledgedSequence)||
           Number(cursor.remoteHeadRevision)!==Number(proofCursor.remoteHeadRevision)||
           cursor.snapshotUpdatedAt!==proofCursor.snapshotUpdatedAt||
           cursor.requiresPull!==proofCursor.requiresPull){
          throw new Error('The pending Delta outbox changed after verified recovery preparation; local changes remain preserved.');
        }
        if(Number(pendingOutboxProof.groupCount)>0&&
           !workspaceContainsPendingOutboxChanges(tracker,features,outbox.groups)){
          throw new Error('The exact pending Delta outbox values are not present in the recovery candidate; local changes remain preserved.');
        }
      }else if(outboxBeforeCommit.outbox.groups.length||outboxBeforeCommit.outbox.hasMore===true){
        throw new Error('Pending local Delta outbox entries have no exact verified recovery proof; local recovery commit was blocked.');
      }
      const expectedOutboxHighWatermark=outboxBeforeCommit.outbox.highWatermark,
        pendingOutboxGroups=pendingOutboxProof?outboxBeforeCommit.outbox.groups:[],
        pendingOutboxChangeCount=pendingOutboxProof?Number(pendingOutboxProof.changeCount):0,
        pendingOutboxRange=pendingOutboxProof&&pendingOutboxChangeCount>0
          ?entityOutboxSequenceRange(owner,Number(proofCursor.acknowledgedSequence),
            Number(pendingOutboxProof.throughSequence)):null,
        capturedWriteSequence=writeSequence,manifestKey=entityManifestKey(owner),
        intentKey=entityDeltaRecoveryKey(owner),cursorKey=entityDeltaCursorKey(owner),
        sequenceKey=entitySequenceKey(owner);
      if(pendingOutboxProof&&(!Array.isArray(pendingOutboxGroups)||
         pendingOutboxGroups.length!==Number(pendingOutboxProof.groupCount)||
         pendingOutboxGroups.reduce((sum,group)=>sum+(Array.isArray(group&&group.changes)?group.changes.length:0),0)!==pendingOutboxChangeCount||
         (pendingOutboxChangeCount>0&&!pendingOutboxRange))){
        throw new Error('The proof-bound Delta outbox cannot be reconciled for an atomic recovery commit.');
      }
      const result=await transaction([RECORDS,META,WORKSPACES,'migrationMeta','outbox'],'readwrite',(tx,set)=>{
        const records=tx.objectStore(RECORDS),meta=tx.objectStore(META),workspaces=tx.objectStore(WORKSPACES),
          migration=tx.objectStore('migrationMeta'),outbox=tx.objectStore('outbox');
        const values={owner:null,workspace:null,manifest:null,intent:null,sequence:null,
          lastRevision:null,trackerRoot:null,featureRoot:null,completed:null,
          outboxRows:null,outboxMarkers:new Map()};
        let remaining=9+(pendingOutboxRange?1+pendingOutboxGroups.length*2:0),finished=false;
        const finish=()=>{
          remaining--;if(remaining!==0||finished)return;finished=true;
          const completed=values.completed;
          if(completed&&completed.ownerId===owner&&completed.intentId===id){
            set(typeof candidateDigest==='string'&&completed.candidateDigest===candidateDigest
              ?{ok:true,alreadyCommitted:true,revision:Number(values.lastRevision&&values.lastRevision.value)||revision,
                generation:completed.generation,cursor:completed.cursor}
              :{ok:false,reason:'recovery_intent_id_reused'});return;
          }
          const manifest=values.manifest,intent=values.intent,workspace=values.workspace,
            workspaceRevision=workspace&&Number.isSafeInteger(Number(workspace.workspaceRevision))
              ?Number(workspace.workspaceRevision):(workspace&&Number.isSafeInteger(Number(workspace.revision))?Number(workspace.revision):null),
            publication=intent&&intent.publication;
          if(!validRecoveryRemoteReadbackProof(owner,intent,publication)){
            set({ok:false,reason:'recovery_remote_readback_proof_invalid'});return;
          }
          if(writeSequence!==capturedWriteSequence||!enabled||committedOwnerId!==owner||entityRemovalOwners.has(owner)||
             rowValue(values.owner)!==owner||!manifest||manifest.ownerId!==owner||manifest.status!=='ready'||
             manifest.activeGeneration!==intent?.activeGeneration||manifest.pendingRecoveryIntentId!==id||
             manifest.pendingGeneration!==intent?.pendingGeneration||!intent||intent.ownerId!==owner||
             intent.intentId!==id||intent.phase!=='published'||intent.candidateDigest!==candidateDigest||
             !publication||publication.snapshotRevision!==intent.expectedHeadRevision||
             !validWorkspaceRow(workspace,owner)||!Number.isSafeInteger(workspaceRevision)||
             workspaceRevision!==Number(manifest.pendingSourceWorkspaceRevision)||
             !values.trackerRoot||!values.featureRoot||values.trackerRoot.ownerId!==owner||
             values.featureRoot.ownerId!==owner||values.trackerRoot.generation!==manifest.pendingGeneration||
             values.featureRoot.generation!==manifest.pendingGeneration||values.trackerRoot.collection!=='_meta'||
             values.trackerRoot.entityId!=='tracker'||values.featureRoot.collection!=='_meta'||
             values.featureRoot.entityId!=='features'||
             JSON.stringify(values.trackerRoot.value)!==JSON.stringify(entityRootValue(tracker,TRACKER_ENTITY_COLLECTIONS))||
             JSON.stringify(values.featureRoot.value)!==JSON.stringify(entityRootValue(features,FEATURE_ENTITY_COLLECTIONS))||
             !Number.isSafeInteger(Number(manifest.pendingRowCount))||Number(manifest.pendingRowCount)<2){
            set({ok:false,reason:'local_recovery_commit_precondition_failed'});return;
          }
          const nextRevision=Math.max(0,Number(values.lastRevision&&values.lastRevision.value)||0)+1,
            highWatermark=values.sequence?Number(values.sequence.value):0;
          if(!Number.isSafeInteger(highWatermark)||highWatermark<0){
            set({ok:false,reason:'invalid_local_outbox_high_watermark'});return;
          }
          if(highWatermark!==expectedOutboxHighWatermark||
             stableEntityOperationJson(intent.pendingOutboxProof||null)!==
               stableEntityOperationJson(pendingOutboxProof||null)||
             (pendingOutboxProof&&(manifest.activeGeneration!==pendingOutboxProof.activeGeneration||
               workspaceRevision!==Number(pendingOutboxProof.workspaceRevision)||
               highWatermark!==Number(pendingOutboxProof.throughSequence)))){
            set({ok:false,reason:'pending_outbox_changed_before_recovery_commit'});return;
          }
          if(pendingOutboxRange){
            const rows=values.outboxRows||[];
            let rowIndex=0,proofMatches=rows.length===pendingOutboxChangeCount;
            for(const group of pendingOutboxGroups){
              const first=Number(group.firstSequence),last=Number(group.lastSequence),
                count=Number(group.changeCount),markers=values.outboxMarkers.get(group.operationId)||{},
                marker=markers.marker,sequenceMarker=markers.sequenceMarker;
              if(!Array.isArray(group.changes)||!Number.isSafeInteger(first)||first<1||
                 !Number.isSafeInteger(last)||last<first||last-first+1!==count||
                 count!==group.changes.length||!marker||marker.ownerId!==owner||
                 marker.generation!==pendingOutboxProof.activeGeneration||
                 marker.kind!=='operation-marker'||marker.operationId!==group.operationId||
                 Number(marker.firstSequence)!==first||Number(marker.lastSequence)!==last||
                 Number(marker.count)!==count||typeof marker.payloadFingerprint!=='string'||
                 !/^[a-f0-9]{64}$/.test(marker.payloadFingerprint)||
                 !sequenceMarker||sequenceMarker.ownerId!==owner||
                 sequenceMarker.generation!==pendingOutboxProof.activeGeneration||
                 sequenceMarker.kind!=='operation-marker-sequence'||
                 sequenceMarker.operationId!==group.operationId||
                 Number(sequenceMarker.lastSequence)!==last){
                proofMatches=false;break;
              }
              for(let offset=0;offset<group.changes.length;offset++){
                const row=rows[rowIndex++],change=group.changes[offset],sequence=first+offset;
                if(!row||row.key!==entityOutboxKey(owner,sequence)||row.ownerId!==owner||
                   row.generation!==pendingOutboxProof.activeGeneration||row.kind!=='change'||
                   Number(row.sequence)!==sequence||row.operationId!==group.operationId||
                   row.collection!==change.collection||row.entityId!==change.id||
                   row.operation!==change.operation||
                   (change.operation==='put'&&
                     (row.position!==change.position||
                      stableEntityOperationJson(row.value)!==stableEntityOperationJson(change.value)))||
                   (change.operation==='delete'&&row.value!==undefined&&row.value!==null)){
                  proofMatches=false;break;
                }
              }
              if(!proofMatches)break;
            }
            if(!proofMatches||rowIndex!==rows.length){
              set({ok:false,reason:'pending_outbox_changed_before_recovery_commit'});return;
            }
          }
          for(const entry of normalized)records.put({key:entry.key,value:entry.value,
            deleted:entry.value===null,revision:nextRevision,updatedAt:timestamp()});
          workspaces.put(makeWorkspaceRow(owner,trackerEntry.value,featureEntry.value,nextRevision,workspaceRevision));
          meta.put({key:'lastCommittedRevision',value:nextRevision,updatedAt:timestamp()});
          const generation=manifest.pendingGeneration,snapshotRevision=Number(publication.snapshotRevision),
            headRevision=Number(publication.headRevision);
          migration.put({...manifest,status:'ready',formatVersion:1,migrationStatus:null,
            activeGeneration:generation,pendingGeneration:null,pendingRecoveryIntentId:null,
            rowCount:manifest.pendingRowCount,counts:manifest.pendingCounts||{},
            positionBounds:manifest.pendingPositionBounds||{},sourceRevision:nextRevision,
            sourceWorkspaceRevision:workspaceRevision,pendingRowCount:null,pendingCounts:null,
            pendingPositionBounds:null,pendingSourceRevision:null,pendingSourceWorkspaceRevision:null,
            sourceWorkspaceSnapshotRevision:nextRevision,pendingSourceWorkspaceSnapshotRevision:null,
            updatedAt:timestamp()});
          const cursor={key:cursorKey,ownerId:owner,protocolVersion:1,generation,workspaceRevision,
            publishRevision:snapshotRevision,acknowledgedSequence:highWatermark,
            remoteHeadRevision:headRevision,snapshotUpdatedAt:publication.updated_at,
            requiresPull:headRevision>snapshotRevision,createdAt:timestamp(),updatedAt:timestamp()};
          migration.put(cursor);
          migration.put({key:completedKey,ownerId:owner,intentId:id,candidateDigest:intent.candidateDigest,
            generation,publication:{...publication},cursor:{...cursor},completedAt:timestamp()});
          migration.delete(intentKey);
          // The exact proof-bound Delta rows and both idempotency markers are
          // retired in this same transaction as the generation/cursor switch.
          // A later owner write must never be caught by an owner-wide cleanup.
          if(pendingOutboxRange){
            for(const row of values.outboxRows||[])outbox.delete(row.key);
            for(const group of pendingOutboxGroups){
              outbox.delete(entityOperationKey(owner,group.operationId));
              outbox.delete(entityOperationSequenceKey(owner,Number(group.lastSequence),group.operationId));
            }
          }
          set({ok:true,alreadyCommitted:false,revision:nextRevision,generation,cursor});
        };
        const ownerRequest=records.get(OWNER_KEY),workspaceRequest=workspaces.get(workspaceKey(owner)),
          manifestRequest=migration.get(manifestKey),intentRequest=migration.get(intentKey),
          sequenceRequest=migration.get(sequenceKey),revisionRequest=meta.get('lastCommittedRevision'),
          completedRequest=migration.get(completedKey);
        const readRoots=()=>{
          const generation=values.manifest&&values.manifest.pendingGeneration;
          if(!generation){values.trackerRoot=null;values.featureRoot=null;finish();finish();return;}
          const tr=workspaces.get(entityRecordKey(owner,generation,'_meta','tracker')),
            fr=workspaces.get(entityRecordKey(owner,generation,'_meta','features'));
          tr.onsuccess=()=>{values.trackerRoot=tr.result||null;finish();};
          fr.onsuccess=()=>{values.featureRoot=fr.result||null;finish();};
        };
        ownerRequest.onsuccess=()=>{values.owner=ownerRequest.result||null;finish();};
        workspaceRequest.onsuccess=()=>{values.workspace=workspaceRequest.result||null;finish();};
        manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;readRoots();finish();};
        intentRequest.onsuccess=()=>{values.intent=intentRequest.result||null;finish();};
        sequenceRequest.onsuccess=()=>{values.sequence=sequenceRequest.result||null;finish();};
        revisionRequest.onsuccess=()=>{values.lastRevision=revisionRequest.result||null;finish();};
        completedRequest.onsuccess=()=>{values.completed=completedRequest.result||null;finish();};
        if(pendingOutboxRange){
          const rowsRequest=outbox.getAll(pendingOutboxRange,pendingOutboxChangeCount+1);
          rowsRequest.onsuccess=()=>{values.outboxRows=rowsRequest.result||[];finish();};
          rowsRequest.onerror=()=>{try{tx.abort();}catch(_){}};
          for(const group of pendingOutboxGroups){
            const markers={marker:null,sequenceMarker:null};
            values.outboxMarkers.set(group.operationId,markers);
            const markerRequest=outbox.get(entityOperationKey(owner,group.operationId));
            markerRequest.onsuccess=()=>{markers.marker=markerRequest.result||null;finish();};
            markerRequest.onerror=()=>{try{tx.abort();}catch(_){}};
            const sequenceMarkerRequest=outbox.get(
              entityOperationSequenceKey(owner,Number(group.lastSequence),group.operationId));
            sequenceMarkerRequest.onsuccess=()=>{markers.sequenceMarker=sequenceMarkerRequest.result||null;finish();};
            sequenceMarkerRequest.onerror=()=>{try{tx.abort();}catch(_){}};
          }
        }
      });
      if(!result||result.ok!==true)throw new Error(result&&result.reason||'The local entity-delta recovery commit was not completed.');
      if(!result.alreadyCommitted){
        revision=result.revision;
        if(writeSequence===capturedWriteSequence){
          for(const entry of normalized){if(entry.value===null)cache.delete(entry.key);else cache.set(entry.key,entry.value);knownKeys.add(entry.key);}
          mirrorBatch(normalized);
        }
        // The proof-bound Delta outbox rows and markers were deleted atomically
        // with the active-generation/cursor switch above. Do not run an owner-wide
        // post-commit sweep: another tab may append a new-generation operation as
        // soon as this transaction releases its IndexedDB locks.
        // The manifest/cursor/snapshot switch and completion receipt are already
        // committed atomically. Removing the previous entity generation is only
        // storage hygiene, but can require hundreds of IndexedDB batches for a
        // large workspace. Do not hold initial cloud verification open for it.
        const scheduleInactiveGenerationPrune=()=>{
          const prune=()=>pruneInactiveWorkspaceEntityGenerations(owner,result.generation)
            .catch(error=>{
              console.warn('Old Nexus entity recovery generations could not be pruned; the active generation remains verified.',error);
              return {removed:0,scanned:0,error:true};
            });
          try{
            if(root&&typeof root.setTimeout==='function')root.setTimeout(prune,1500);
            else Promise.resolve().then(prune);
          }catch(error){
            console.warn('Old Nexus entity recovery generation cleanup could not be scheduled; the active generation remains verified.',error);
          }
        };
        scheduleInactiveGenerationPrune();
      }
      entityRecoveryLockedOwners.delete(owner);
      return result;
    });
    serial=task.then(()=>revision);
    // Keep a failed task observable to its caller while marking the serial tail
    // handled; the next queued operation already recovers from this rejection.
    serial.catch(()=>undefined);
    task.catch(reportFailure);return task;
  }

  async function deleteWorkspaceEntities(ownerId){
    const owner=entityOwnerKey(ownerId);
    if(!enabled||!database)throw new Error('IndexedDB must be enabled before account entity cleanup can run.');
    if(committedOwnerId!==owner)throw new Error('The active account does not match the requested entity cleanup owner.');
    // Block new migrations/deltas before waiting for already-queued entity work.
    entityRemovalOwners.add(owner);
    await entitySyncSerial.catch(()=>undefined);
    if(!enabled||!database||committedOwnerId!==owner){
      throw new Error('The active account changed before entity cleanup could begin.');
    }

    const manifestKey=entityManifestKey(owner),sequenceKey=entitySequenceKey(owner),
      cursorKey=entityDeltaCursorKey(owner),recoveryKey=entityDeltaRecoveryKey(owner),
      completedKey=entityDeltaRecoveryCompletedKey(owner);
    const removedMetadata=await transaction(['migrationMeta'],'readwrite',(tx,set)=>{
      const store=tx.objectStore('migrationMeta');
      const manifestRequest=store.get(manifestKey),sequenceRequest=store.get(sequenceKey),
        cursorRequest=store.get(cursorKey),recoveryRequest=store.get(recoveryKey),
        completedRequest=store.get(completedKey);
      const values={manifest:null,sequence:null,cursor:null,recovery:null,completed:null};let remaining=5;
      const finish=()=>{
        remaining--;
        if(remaining!==0)return;
        if((values.manifest&&values.manifest.ownerId!==owner)||
           (values.sequence&&values.sequence.ownerId!==owner)||
           (values.cursor&&values.cursor.ownerId!==owner)||
           (values.recovery&&values.recovery.ownerId!==owner)||
           (values.completed&&values.completed.ownerId!==owner)){
          try{tx.abort();}catch(_){}
          return;
        }
        store.delete(manifestKey);
        store.delete(sequenceKey);
        store.delete(cursorKey);
        store.delete(recoveryKey);
        store.delete(completedKey);
        set({manifestRemoved:!!values.manifest,sequenceRemoved:!!values.sequence,
          cursorRemoved:!!values.cursor,recoveryRemoved:!!values.recovery});
      };
      manifestRequest.onsuccess=()=>{values.manifest=manifestRequest.result||null;finish();};
      sequenceRequest.onsuccess=()=>{values.sequence=sequenceRequest.result||null;finish();};
      cursorRequest.onsuccess=()=>{values.cursor=cursorRequest.result||null;finish();};
      recoveryRequest.onsuccess=()=>{values.recovery=recoveryRequest.result||null;finish();};
      completedRequest.onsuccess=()=>{values.completed=completedRequest.result||null;finish();};
    });

    const removeOwnerPrefix=async(storeName,prefix)=>{
      const range=entityPrefixRange(prefix);
      if(!range)throw new Error('IndexedDB key-range support is required for safe owner-scoped entity cleanup.');
      let removed=0;
      while(true){
        if(!enabled||committedOwnerId!==owner){
          throw new Error('The active account changed during owner-scoped entity cleanup.');
        }
        const page=await transaction([storeName],'readwrite',(tx,set)=>{
          const store=tx.objectStore(storeName),request=store.getAll(range,ENTITY_BATCH_SIZE);
          request.onsuccess=()=>{
            const rows=request.result||[];
            let count=0;
            for(const row of rows){
              // The key range narrows the request to the selected owner. Verify
              // every row again before deletion so malformed data fails closed.
              if(!row||row.ownerId!==owner||typeof row.key!=='string'||!row.key.startsWith(prefix)){
                try{tx.abort();}catch(_){}
                return;
              }
              store.delete(row.key);
              count++;
            }
            set({read:rows.length,removed:count});
          };
        });
        removed+=page.removed;
        if(page.read<ENTITY_BATCH_SIZE)break;
        await new Promise(resolve=>root.setTimeout(resolve,0));
      }
      return removed;
    };

    const entityRowsRemoved=await removeOwnerPrefix('workspaces',entityOwnerRecordPrefix(owner));
    const entityOutboxRowsRemoved=await removeOwnerPrefix('outbox',entityOutboxPrefix(owner));
    const workspaceOutboxRowsRemoved=await removeOwnerPrefix('outbox',workspaceOperationOutboxPrefix(owner));
    const outboxRowsRemoved=entityOutboxRowsRemoved+workspaceOutboxRowsRemoved;
    entityRecoveryLockedOwners.delete(owner);
    return {ownerId:owner,entityRowsRemoved,outboxRowsRemoved,entityOutboxRowsRemoved,workspaceOutboxRowsRemoved,
      manifestRemoved:removedMetadata.manifestRemoved,sequenceRemoved:removedMetadata.sequenceRemoved,
      cursorRemoved:removedMetadata.cursorRemoved,recoveryRemoved:removedMetadata.recoveryRemoved};
  }

  function restoreNativeProperty() {
    if (!root || !facadeInstalled) return;
    try {
      if (originalDescriptor) Object.defineProperty(root, 'localStorage', originalDescriptor);
      else delete root.localStorage;
    } catch (_) {
      try { root.localStorage = nativeStorage; } catch (_) {}
    }
    facadeInstalled = false;
  }

  function allVisibleKeys() {
    const keys = [];
    const seen = new Set();
    if (enabled) {
      for (const key of cache.keys()) {
        if (!seen.has(key)) { seen.add(key); keys.push(key); }
      }
    }
    for (const key of nativeKeys()) {
      if (enabled && isManagedKey(key)) continue;
      if (!seen.has(key)) { seen.add(key); keys.push(key); }
    }
    return keys;
  }

  function reportFailure(error) {
    lastError = safeError(error, 'IndexedDB save failed.');
    try { console.error('Nexus durable storage could not save the latest change:', lastError); } catch (_) {}
    if (!root || !root.document) return;
    const status = root.document.getElementById('saveStatus');
    if (status) {
      status.textContent = 'Save failed — keep Nexus open and export backup';
      status.style.color = 'var(--red)';
    }
    const help = root.document.getElementById('cloudHelpText');
    if (help) help.textContent = 'A durable local save failed. Your current screen remains open, but do not close or clear site data until saving works or you have exported a backup.';
    const toast = root.document.getElementById('toast');
    const text = root.document.getElementById('toastText');
    if (toast && text && !toast.classList.contains('show')) {
      text.textContent = 'Nexus could not finish saving to IndexedDB. Keep the app open and export a backup.';
      toast.classList.add('show');
    }
  }

  function mirrorBatch(batch) {
    try {
      nativeAtomicWrite(batch.map(item => ({ key: item.key, value: item.value })));
      mirrorError = null;
    } catch (error) {
      // IndexedDB has already committed. A full localStorage quota must not turn
      // a successful durable write into a failed save.
      mirrorError = safeError(error, 'The compatibility mirror could not be updated.');
    }
  }

  function mirrorAll(rows) {
    const byKey = new Map((rows || []).filter(row => row && typeof row.key === 'string').map(row => [row.key, row]));
    const entries = [];
    for (const key of nativeKeys()) {
      if (!isManagedKey(key)) continue;
      const record = byKey.get(key);
      if (record && record.deleted) entries.push({ key, value: null });
    }
    for (const row of byKey.values()) {
      if (!isManagedKey(row.key)) continue;
      if (row.deleted) entries.push({ key: row.key, value: null });
      else if (typeof row.value === 'string') entries.push({ key: row.key, value: row.value });
    }
    // A large historical localStorage footprint may exceed its quota. Sync its
    // individual values best-effort, leaving IndexedDB untouched if one cannot fit.
    for (const entry of entries) {
      try {
        if (entry.value === null) nativeStorage.removeItem(entry.key);
        else nativeStorage.setItem(entry.key, entry.value);
      } catch (error) {
        mirrorError = safeError(error, 'The compatibility mirror could not be updated.');
      }
    }
  }

  async function persistBatch(batch, workspaceOperations = null, workspaceHydrationRecovery = null) {
    const preparedWorkspaceOperations=[];
    if(Array.isArray(workspaceOperations)){
      const seenOwners=new Set();
      for(const item of workspaceOperations){
        if(!isRecord(item)||typeof item.ownerUserId!=='string'||!item.ownerUserId||
           typeof item.operationId!=='string'||!item.operationId||
           !Number.isSafeInteger(Number(item.localSequence))||Number(item.localSequence)<1||
           !isRecord(item.payload)||!isRecord(item.payload.state)||!isRecord(item.payload.featureState))
          throw new Error('A workspace outbox operation is missing its owner, stable ID, sequence, or complete snapshot.');
        if(seenOwners.has(item.ownerUserId))throw new Error('A local workspace transaction contains duplicate owner outbox operations.');
        seenOwners.add(item.ownerUserId);
        const manifest=await readEntityManifest(item.ownerUserId);
        const generation=manifest&&manifest.ownerId===item.ownerUserId&&manifest.status==='ready'&&
          typeof manifest.activeGeneration==='string'&&manifest.activeGeneration
          ?manifest.activeGeneration:null;
        const operation={ownerId:item.ownerUserId,operationId:item.operationId,generation,
          operationType:String(item.operationType||'snapshot'),payloadVersion:Number(item.schemaVersion)||1,
          baseRevision:typeof item.baseServerVersion==='string'?item.baseServerVersion:null,
          sequence:Number(item.localSequence),payload:item.payload,
          changes:Array.isArray(item.entityChanges)?item.entityChanges:null,
          trackerRoot:isRecord(item.trackerRoot)?item.trackerRoot:null,
          featureRoot:isRecord(item.featureRoot)?item.featureRoot:null,
          replaceEntities:item.replaceEntities===true,createdAt:String(item.createdAt||timestamp()),
          updatedAt:String(item.updatedAt||timestamp())};
        operation.requestHash=await fingerprintWorkspaceOperation(operation);
        preparedWorkspaceOperations.push(operation);
      }
    }
    return transaction([RECORDS, META, WORKSPACES, 'outbox', 'migrationMeta'], 'readwrite', (tx, set) => {
      const records = tx.objectStore(RECORDS);
      const meta = tx.objectStore(META);
      const workspaces = tx.objectStore(WORKSPACES);
      const outbox = tx.objectStore('outbox');
      const migrationMeta = tx.objectStore('migrationMeta');
      const persistWorkspaceOperations = (storageRevision,workspaceCommit,onComplete) => {
        if(!preparedWorkspaceOperations.length){
          const owner=workspaceCommit&&typeof workspaceCommit.ownerId==='string'
            ?workspaceCommit.ownerId:'';
          const range=owner?entityPrefixRange(workspaceOperationOutboxPrefix(owner)):null;
          if(!range||!Number.isSafeInteger(Number(storageRevision))||
             !Number.isSafeInteger(Number(workspaceCommit&&workspaceCommit.workspaceRevision))||
             typeof workspaceCommit.tracker!=='string'||typeof workspaceCommit.featureState!=='string'||
             !workspaceCommit.generation){
            onComplete();return;
          }
          let currentPayload=null;
          try{
            currentPayload={state:JSON.parse(workspaceCommit.tracker),
              featureState:JSON.parse(workspaceCommit.featureState)};
          }catch(_){onComplete();return;}
          const manifestRequest=migrationMeta.get(entityManifestKey(owner));
          const workspaceRequest=workspaces.get(workspaceKey(owner));
          let manifestReady=false,workspaceReady=false,manifest=null,workspace=null;
          const rebindWhenReady=()=>{
            if(!manifestReady||!workspaceReady)return;
            const generation=manifest&&manifest.ownerId===owner&&manifest.status==='ready'&&
              typeof manifest.activeGeneration==='string'&&manifest.activeGeneration
              ?manifest.activeGeneration:null;
            if(!generation||!validWorkspaceRow(workspace,owner)||
               workspace.tracker!==workspaceCommit.tracker||
               workspace.featureState!==workspaceCommit.featureState||
               Number(workspace.revision)!==Number(storageRevision)||
               Number(workspace.workspaceRevision)!==Number(workspaceCommit.workspaceRevision)){
              onComplete();return;
            }
            const request=outbox.getAll(range,MAX_PENDING_WORKSPACE_OPERATIONS+1);
            request.onsuccess=()=>{
              const rows=request.result||[];
              if(rows.length<=MAX_PENDING_WORKSPACE_OPERATIONS){
                const latest=rows.filter(row=>row&&row.kind==='workspace-operation'&&
                  row.ownerId===owner&&row.deliveryState!=='acknowledged')
                  .sort((a,b)=>Number(a.sequence)-Number(b.sequence)).pop();
                const safeState=latest&&['pending','in_flight','awaiting_receipt'].includes(latest.deliveryState);
                if(safeState&&latest.generation===generation&&
                   Number(latest.workspaceRevision)===Number(workspaceCommit.workspaceRevision)&&
                   sameJsonValue(latest.payload,currentPayload)){
                  // Owner re-selection and metadata-only commits can rewrite the
                  // compatibility row without changing the logical pending operation.
                  // Rebind only its storage fence when the exact owner, active
                  // generation, entity revision and complete snapshot still match.
                  outbox.put({...latest,storageRevision:Number(storageRevision),updatedAt:timestamp()});
                }
              }
              onComplete();
            };
            request.onerror=()=>{try{tx.abort();}catch(_){}};
          };
          manifestRequest.onsuccess=()=>{manifest=manifestRequest.result||null;manifestReady=true;rebindWhenReady();};
          workspaceRequest.onsuccess=()=>{workspace=workspaceRequest.result||null;workspaceReady=true;rebindWhenReady();};
          manifestRequest.onerror=()=>{try{tx.abort();}catch(_){}};
          workspaceRequest.onerror=()=>{try{tx.abort();}catch(_){}};
          return;
        }
        let remaining=preparedWorkspaceOperations.length,failed=false;
        const complete=()=>{remaining--;if(remaining===0&&!failed)onComplete();};
        for(const operation of preparedWorkspaceOperations){
          const range=entityPrefixRange(workspaceOperationOutboxPrefix(operation.ownerId));
          if(!range){failed=true;try{tx.abort();}catch(_){}return;}
          const manifestRequest=migrationMeta.get(entityManifestKey(operation.ownerId));
          const workspaceRequest=workspaces.get(workspaceKey(operation.ownerId));
          let manifestReady=false,workspaceReady=false,manifestRow=null,workspaceRow=null;
          const persistWhenReady=()=>{
            if(failed||!manifestReady||!workspaceReady)return;
            const currentGeneration=manifestRow&&manifestRow.ownerId===operation.ownerId&&
              manifestRow.status==='ready'&&typeof manifestRow.activeGeneration==='string'&&
              manifestRow.activeGeneration?manifestRow.activeGeneration:null;
            // The generation is captured before hashing, then rechecked inside the
            // snapshot/outbox transaction. A concurrent recovery or generation swap
            // aborts this save instead of binding the operation to a stale projection.
            if(currentGeneration!==operation.generation){
              if(operation.ownerId!==committedOwnerId){complete();return;}
              failed=true;try{tx.abort();}catch(_){}return;
            }
            const rawWorkspaceRevision=workspaceRow&&validWorkspaceRow(workspaceRow,operation.ownerId)
              ?(workspaceRow.workspaceRevision!==null&&workspaceRow.workspaceRevision!==undefined&&
                  Number.isSafeInteger(Number(workspaceRow.workspaceRevision))
                ?Number(workspaceRow.workspaceRevision)
                :(workspaceRow.revision!==null&&workspaceRow.revision!==undefined&&
                  Number.isSafeInteger(Number(workspaceRow.revision))?Number(workspaceRow.revision):null))
              :null;
            const workspaceRevision=Number.isSafeInteger(rawWorkspaceRevision)?rawWorkspaceRevision:null;
            const request=outbox.getAll(range,MAX_PENDING_WORKSPACE_OPERATIONS+1);
            request.onsuccess=()=>{
              if(failed)return;
              const rows=(request.result||[]).filter(row=>row&&row.kind==='workspace-operation'&&row.ownerId===operation.ownerId);
              for(const row of rows)if(row.deliveryState==='acknowledged')outbox.delete(row.key);
              const unresolved=rows.filter(row=>row.deliveryState!=='acknowledged');
              if(unresolved.length>MAX_PENDING_WORKSPACE_OPERATIONS){failed=true;try{tx.abort();}catch(_){}return;}
              const key=workspaceOperationOutboxKey(operation.ownerId,operation.operationId);
              const same=rows.find(row=>row.operationId===operation.operationId);
              if(same){
                if(same.requestHash!==operation.requestHash){
                  if(operation.ownerId!==committedOwnerId){complete();return;}
                  failed=true;try{tx.abort();}catch(_){}return;
                }
                complete();return;
              }
              // Preserve every operation that has been attempted or has a non-pending
              // terminal/recovery state, plus the full dependency closure of those rows.
              // Only never-attempted pending snapshots are eligible for supersession.
              const byId=new Map(unresolved.filter(row=>typeof row.operationId==='string').map(row=>[row.operationId,row]));
              const protectedIds=new Set();
              const stack=unresolved.filter(row=>row.deliveryState!=='pending'||Number(row.attemptCount)>0);
              while(stack.length){
                const row=stack.pop();
                if(!row||typeof row.operationId!=='string'||protectedIds.has(row.operationId))continue;
                protectedIds.add(row.operationId);
                for(const dependencyId of Array.isArray(row.dependsOn)?row.dependsOn:[]){
                  const dependency=byId.get(dependencyId);
                  if(dependency&&!protectedIds.has(dependencyId))stack.push(dependency);
                }
              }
              const dependencies=unresolved.filter(row=>protectedIds.has(row.operationId));
              if(dependencies.length+1>MAX_PENDING_WORKSPACE_OPERATIONS){failed=true;try{tx.abort();}catch(_){}return;}
              const superseded=unresolved.filter(row=>!protectedIds.has(row.operationId));
              for(const row of superseded)outbox.delete(row.key);
              const supersededIds=[];
              let supersededCount=0;
              for(const row of superseded){
                supersededIds.push(row.operationId);
                for(const priorId of Array.isArray(row.supersededOperationIds)?row.supersededOperationIds:[])supersededIds.push(priorId);
                supersededCount+=1+Math.max(0,Number(row.supersededOperationCount)||0);
              }
              const envelope={key,kind:'workspace-operation',recordVersion:1,protocolVersion:1,
                ownerId:operation.ownerId,operationId:operation.operationId,storageRevision,
                operationType:operation.operationType,payloadVersion:operation.payloadVersion,
                generation:operation.generation,workspaceRevision,
                baseRevision:operation.baseRevision,targetRevision:null,sequence:operation.sequence,
                dependsOn:dependencies.map(row=>row.operationId),
                supersededOperationIds:Array.from(new Set(supersededIds)).slice(-64),
                supersededOperationCount:supersededCount,
                requestHash:operation.requestHash,payload:operation.payload,changes:operation.changes,
                trackerRoot:operation.trackerRoot,featureRoot:operation.featureRoot,
                replaceEntities:operation.replaceEntities,createdAt:operation.createdAt,
                updatedAt:operation.updatedAt,attemptCount:0,lastAttemptAt:null,nextAttemptAt:null,
                lastErrorCode:null,deliveryState:operation.generation&&workspaceRevision!==null?'pending':'recovery_required',
                acknowledgement:null};
              outbox.put(envelope);complete();
            };
            request.onerror=()=>{failed=true;try{tx.abort();}catch(_){}};
          };
          manifestRequest.onsuccess=()=>{manifestRow=manifestRequest.result||null;manifestReady=true;persistWhenReady();};
          workspaceRequest.onsuccess=()=>{workspaceRow=workspaceRequest.result||null;workspaceReady=true;persistWhenReady();};
          manifestRequest.onerror=()=>{failed=true;try{tx.abort();}catch(_){}};
          workspaceRequest.onerror=()=>{failed=true;try{tx.abort();}catch(_){}};
        }
      };
      const request = meta.get('lastCommittedRevision');
      request.onsuccess = () => {
        const nextRevision = Math.max(0, Number(request.result && request.result.value) || 0) + 1;
        const touchesWorkspace = batch.some(item =>
          item.key === TRACKER_KEY || item.key === FEATURE_KEY || item.key === OWNER_KEY ||
          (typeof item.key==='string'&&item.key.startsWith(ENTITY_REVISION_PREFIX)));
        const previousOwnerRequest = touchesWorkspace ? records.get(OWNER_KEY) : null;
        const writeRecords = previousOwner => {
          for (const item of batch) {
            records.put({
              key: item.key,
              value: item.value === null ? null : item.value,
              deleted: item.value === null,
              revision: nextRevision,
              updatedAt: timestamp()
            });
          }
          meta.put({ key: 'lastCommittedRevision', value: nextRevision, updatedAt: timestamp() });
          if (!touchesWorkspace) {
            set(nextRevision);
            return;
          }

          // Read the post-write keys in the same transaction. This projection is
          // committed atomically with the compatibility records that generated it.
          const ownerRequest = records.get(OWNER_KEY);
          const trackerRequest = records.get(TRACKER_KEY);
          const featureRequest = records.get(FEATURE_KEY);
          const values = {};
          let remaining = 3;
          const done = () => {
            remaining--;
            if (remaining !== 0) return;
            const owner = rowValue(values.owner);
            const tracker = rowValue(values.tracker);
            const featureState = rowValue(values.featureState);
            const ownerChanged = rowValue(previousOwner) !== owner;
            const writesBothWorkspaceKeys =
              batch.some(item => item.key === TRACKER_KEY) &&
              batch.some(item => item.key === FEATURE_KEY);

            // Never attribute account A's records to account B just because the
            // owner marker changed by itself. Account handoff must write both
            // workspace components in the same atomic operation.
            if (ownerChanged && owner !== null && !writesBothWorkspaceKeys) {
              // A non-empty owner change without both workspace components would
              // re-label the previous account's records. Abort the entire transaction;
              // the facade will roll its staged owner marker back to the committed value.
              try { tx.abort(); } catch (_) {}
              return;
            }
            if (ownerChanged && !writesBothWorkspaceKeys) {
              // Clearing an owner marker is safe only as an unassigned/guest state.
              // Account deletion clears the owner-scoped projection in its preceding
              // tracker + feature transaction.
              set(nextRevision);
              return;
            }
            const key = workspaceKey(owner);
            if (tracker === null || featureState === null) {
              workspaces.delete(key);
              set(nextRevision);
              return;
            }
            const previousWorkspaceRequest = workspaces.get(key);
            previousWorkspaceRequest.onsuccess = () => {
              const previousWorkspace = previousWorkspaceRequest.result || null;
              const previousWorkspaceRevision = previousWorkspace
                ? (Number.isSafeInteger(Number(previousWorkspace.workspaceRevision))
                  ? Number(previousWorkspace.workspaceRevision)
                  : (Number.isSafeInteger(Number(previousWorkspace.revision))
                    ? Number(previousWorkspace.revision) : 0))
                : 0;
              // Only record-level mutations advance this revision. Settings and
              // other metadata-only saves still update the snapshot roots, but must
              // not trigger a full entity rebuild. The mutation marker is committed
              // atomically with the compatibility snapshots by app-core / Study Hub.
              const hasEntityMutationMarker = batch.some(item =>
                item.key === getWorkspaceEntityRevisionKey(owner));
              const nextWorkspaceRevision = hasEntityMutationMarker
                ? previousWorkspaceRevision + 1
                : previousWorkspaceRevision;
              const writeWorkspaceRow=()=>{
                workspaces.put(makeWorkspaceRow(
                  owner, tracker, featureState, nextRevision, nextWorkspaceRevision
                ));
                persistWorkspaceOperations(nextRevision,{
                  ownerId:owner,workspaceRevision:nextWorkspaceRevision,tracker,featureState
                },()=>set(nextRevision));
              };
              const proof=workspaceHydrationRecovery;
              if(!proof||proof.ownerId!==owner||
                 proof.trackerSnapshotJson!==tracker||proof.featureSnapshotJson!==featureState){
                writeWorkspaceRow();
                return;
              }
              const markerKey=entityCompatibilityHydrationKey(owner);
              const markerRequest=migrationMeta.get(markerKey);
              markerRequest.onsuccess=()=>{
                const marker=markerRequest.result||null;
                const clearAnyMarker=proof.clearAnyPendingMarker===true&&proof.ownerId===owner;
                if(clearAnyMarker){
                  if(marker)migrationMeta.delete(markerKey);
                  writeWorkspaceRow();
                  return;
                }
                const exactMarker=!!(marker&&marker.ownerId===owner&&
                  marker.generation===proof.generation&&
                  Number(marker.remoteRevision)===Number(proof.remoteRevision));
                if(marker&&!exactMarker){try{tx.abort();}catch(_){}return;}
                const manifestRequest=migrationMeta.get(entityManifestKey(owner));
                const cursorRequest=migrationMeta.get(entityDeltaCursorKey(owner));
                let remaining=2,validManifest=false,validCursor=false;
                const finishProofCheck=()=>{
                  remaining--;
                  if(remaining!==0)return;
                  if(!validManifest||!validCursor){try{tx.abort();}catch(_){}return;}
                  if(marker)migrationMeta.delete(markerKey);
                  writeWorkspaceRow();
                };
                manifestRequest.onsuccess=()=>{
                  const manifest=manifestRequest.result||null;
                  validManifest=!!(manifest&&manifest.ownerId===owner&&manifest.status==='ready'&&
                    manifest.activeGeneration===proof.generation);
                  finishProofCheck();
                };
                cursorRequest.onsuccess=()=>{
                  const cursor=cursorRequest.result||null;
                  validCursor=!!(cursor&&cursor.ownerId===owner&&
                    cursor.generation===proof.generation&&
                    Number(cursor.publishRevision)===Number(proof.remoteRevision));
                  finishProofCheck();
                };
                manifestRequest.onerror=()=>{try{tx.abort();}catch(_){}};
                cursorRequest.onerror=()=>{try{tx.abort();}catch(_){}};
              };
              markerRequest.onerror=()=>{try{tx.abort();}catch(_){}};
            };
          };
          ownerRequest.onsuccess = () => { values.owner = ownerRequest.result || null; done(); };
          trackerRequest.onsuccess = () => { values.tracker = trackerRequest.result || null; done(); };
          featureRequest.onsuccess = () => { values.featureState = featureRequest.result || null; done(); };
        };
        if (previousOwnerRequest) {
          previousOwnerRequest.onsuccess = () => writeRecords(previousOwnerRequest.result || null);
        } else {
          writeRecords(null);
        }
      };
    });
  }

  async function persistPending() {
    while (enabled && pending.size) {
      const batch = Array.from(pending.values());
      const operationItem=batch.find(item=>Array.isArray(item.workspaceOperations));
      const hydrationItem=batch.find(item=>item&&item.workspaceHydrationRecovery);
      const nextRevision = await persistBatch(batch,operationItem?operationItem.workspaceOperations:null,
        hydrationItem?hydrationItem.workspaceHydrationRecovery:null);
      revision = nextRevision;
      for (const item of batch) {
        if (item.key === OWNER_KEY) committedOwnerId = item.value;
      }
      for (const item of batch) {
        if (pending.get(item.key) === item) pending.delete(item.key);
      }
      const hydrationRefreshNeeded=batch.some(item=>item.key===OWNER_KEY)||
        batch.some(item=>item&&item.workspaceHydrationRecovery);
      if(hydrationRefreshNeeded){
        try{await refreshWorkspaceHydrationPending(committedOwnerId);}
        catch(error){if(root)root.NexusWorkspaceHydrationPending=true;}
      }
      mirrorBatch(batch);
      lastError = null;
      if (root && root.document) {
        const status = root.document.getElementById('saveStatus');
        if (status && !pending.size && (String(status.textContent || '').startsWith('Save failed') || String(status.textContent || '').startsWith('Saving to this device'))) {
          status.textContent = 'Saved on this device';
          status.style.color = '';
        }
      }
    }
    return { durable: enabled && pending.size === 0, revision };
  }

  function enqueuePersist() {
    const task = serial.catch(() => undefined).then(() => persistPending());
    serial = task;
    // All direct localStorage-compatible writes schedule durable work, so attach
    // a rejection handler even when the legacy caller cannot await the promise.
    task.catch(reportFailure);
    return task;
  }

  function commitLocalStorageEntries(entries) {
    const transactionOptions=arguments.length>1&&isRecord(arguments[1])?arguments[1]:{};
    if (!Array.isArray(entries) || entries.length === 0) throw new Error('Invalid Nexus storage transaction.');
    const seen = new Set();
    const normalized = entries.map(entry => {
      if (!entry || typeof entry.key !== 'string' ||
          !(typeof entry.value === 'string' || entry.value === null) || seen.has(entry.key)) {
        throw new Error('Invalid Nexus storage transaction entries.');
      }
      seen.add(entry.key);
      return { key: entry.key, value: entry.value };
    });
    const ownerEntry = normalized.find(entry => entry.key === OWNER_KEY);
    const currentOwner = enabled
      ? committedOwnerId
      : (nativeStorage && nativeStorage.getItem(OWNER_KEY)) || null;
    if (ownerEntry && ownerEntry.value !== null && ownerEntry.value !== currentOwner &&
        (!normalized.some(entry => entry.key === TRACKER_KEY) ||
         !normalized.some(entry => entry.key === FEATURE_KEY))) {
      throw new Error('Changing the active account requires the tracker and Study Hub workspaces in the same atomic transaction.');
    }
    const recoveryAccountSwitch=!!(ownerEntry&&ownerEntry.value!==currentOwner&&
      normalized.some(entry=>entry.key===TRACKER_KEY)&&
      normalized.some(entry=>entry.key===FEATURE_KEY));
    if(enabled&&committedOwnerId&&entityRecoveryLockedOwners.has(committedOwnerId)&&
       normalized.some(entry=>isManagedKey(entry.key))&&!recoveryAccountSwitch){
      throw new Error('Nexus is completing a verified cloud recovery. Workspace edits are temporarily paused so they cannot be lost while the recovery snapshot and local entity generation are committed. An atomic account switch with both workspace snapshots remains allowed.');
    }
    if (!enabled) {
      const managedCount = normalized.filter(entry => isManagedKey(entry.key)).length;
      if (managedCount && managedCount !== normalized.length) throw new Error('This atomic operation mixed Nexus data with browser/auth storage; no values were written.');
      return managedCount ? fallbackAtomicWrite(normalized) : nativeAtomicWrite(normalized);
    }
    if (normalized.some(entry => !isManagedKey(entry.key))) {
      throw new Error('This atomic operation included a key outside Nexus durable storage.');
    }
    const isOwnerMutation = normalized.some(entry => entry.key === OWNER_KEY);
    const previous = isOwnerMutation ? normalized.map(entry => ({
      key: entry.key,
      cacheHad: cache.has(entry.key),
      cacheValue: cache.get(entry.key),
      known: knownKeys.has(entry.key),
      pendingHad: pending.has(entry.key),
      pendingValue: pending.get(entry.key)
    })) : null;
    const staged = [];
    for (const entry of normalized) {
      if (entry.value === null) cache.delete(entry.key);
      else cache.set(entry.key, entry.value);
      knownKeys.add(entry.key);
      const item = { ...entry, sequence: ++writeSequence };
      if(entry.key===OFFLINE_QUEUE_KEY&&Array.isArray(transactionOptions.workspaceOperations))
        item.workspaceOperations=transactionOptions.workspaceOperations;
      if(staged.length===0&&transactionOptions.workspaceHydrationRecovery&&
         isRecord(transactionOptions.workspaceHydrationRecovery))
        item.workspaceHydrationRecovery=transactionOptions.workspaceHydrationRecovery;
      staged.push(item);
      pending.set(entry.key, item);
    }
    const task = enqueuePersist();
    if (!isOwnerMutation) return task;

    // If any owner-marker transaction fails, do not leave its optimistic value visible.
    // Keep earlier pending values intact so a later ordinary save can still retry them safely.
    return task.catch(error => {
      for (let i = 0; i < staged.length; i++) {
        const entry = normalized[i];
        if (pending.get(entry.key) !== staged[i]) continue;
        const before = previous[i];
        if (before.pendingHad) pending.set(entry.key, before.pendingValue);
        else pending.delete(entry.key);
        if (before.cacheHad) cache.set(entry.key, before.cacheValue);
        else cache.delete(entry.key);
        if (before.known) knownKeys.add(entry.key);
        else knownKeys.delete(entry.key);
      }
      throw error;
    });
  }

  function makeFacade() {
    const storage = {
      getItem(key) {
        const name = String(key);
        // Workspace isolation reads this marker synchronously. Do not expose a staged
        // account switch until IndexedDB has committed the matching workspace batch.
        if (enabled && name === OWNER_KEY) return committedOwnerId;
        if (enabled && isManagedKey(name)) {
          if (cache.has(name)) return cache.get(name);
          if (knownKeys.has(name)) return null;
        }
        try { return nativeStorage ? nativeStorage.getItem(name) : null; } catch (_) { return null; }
      },
      setItem(key, value) {
        const name = String(key), text = String(value);
        if (isManagedKey(name)) {
          if (enabled) commitLocalStorageEntries([{ key: name, value: text }]);
          else fallbackAtomicWrite([{ key: name, value: text }]);
          return;
        }
        if (!nativeStorage) throw new Error('Browser storage is unavailable.');
        nativeStorage.setItem(name, text);
      },
      removeItem(key) {
        const name = String(key);
        if (isManagedKey(name)) {
          if (enabled) commitLocalStorageEntries([{ key: name, value: null }]);
          else fallbackAtomicWrite([{ key: name, value: null }]);
          return;
        }
        if (nativeStorage) nativeStorage.removeItem(name);
      },
      clear() {
        const entries = enabled
          ? Array.from(cache.keys()).map(key => ({ key, value: null }))
          : nativeKeys().filter(isManagedKey).map(key => ({ key, value: null }));
        if (entries.length) {
          if (enabled) commitLocalStorageEntries(entries);
          else fallbackAtomicWrite(entries);
        }
      },
      key(index) {
        const i = Number(index);
        if (!Number.isInteger(i) || i < 0) return null;
        return allVisibleKeys()[i] || null;
      }
    };
    Object.defineProperty(storage, 'length', { enumerable: true, get: () => allVisibleKeys().length });
    try { Object.defineProperty(storage, Symbol.toStringTag, { value: 'Storage' }); } catch (_) {}
    return storage;
  }

  // Entity data is the primary local workspace read path after Phase 3.3.
  // Compatibility snapshots are retained and atomically refreshed for backup,
  // offline-queue recovery, and the still snapshot-based cloud protocol.
  async function hydrateWorkspaceCacheFromEntities(options={}){
    entityHydrationMode='compatibility-snapshot';
    entityHydrationError=null;
    const owner=committedOwnerId,signal=options.signal||null;
    const throwIfAborted=()=>{
      if(!signal||!signal.aborted)return;
      const error=signal.reason instanceof Error?signal.reason:new Error('The active account changed during compatibility-snapshot hydration.');
      if(!error.code)error.code='NEXUS_SYNC_CANCELLED';
      throw error;
    };
    if(!owner){entityHydrationMode='unassigned-workspace';return false;}
    const keyRangeFactory=root&&root.IDBKeyRange;
    if(!keyRangeFactory||typeof keyRangeFactory.bound!=='function'){
      entityHydrationMode='compatibility-snapshot-no-range-support';
      return false;
    }
    try{
      throwIfAborted();
      const pendingRecovery=await recoverPendingWorkspaceCompatibility(owner,{signal});
      throwIfAborted();
      if(pendingRecovery&&pendingRecovery.pending&&pendingRecovery.ok!==true){
        throw new Error('The pending owner-bound entity generation could not be verified before snapshot recovery.');
      }
      let workspace=null,hydrationProof=null;
      if(pendingRecovery&&pendingRecovery.pending===true){
        workspace=pendingRecovery;
        hydrationProof=pendingRecovery.proof;
      }else{
        workspace=await readWorkspaceEntities(owner,{signal});
      }
      if(!workspace){
        const compatibility=await readWorkspace(owner);
        if(!compatibility||!compatibility.state||!compatibility.featureState){
          entityHydrationMode='compatibility-snapshot-missing';
          return false;
        }
        const workspaceRevision=await readWorkspaceRevision(owner);
        if(!Number.isSafeInteger(workspaceRevision)){
          throw new Error('The compatibility workspace revision is unavailable for safe entity migration.');
        }
        await migrateWorkspaceEntities(owner,compatibility.state,compatibility.featureState,{
          expectedRevision:revision,sourceWorkspaceRevision:workspaceRevision,signal
        });
        throwIfAborted();
        workspace=await readWorkspaceEntities(owner,{signal});
      }
      if(!workspace||workspace.ownerId!==owner||!workspace.state||!workspace.featureState){
        throw new Error('The active owner-bound entity generation could not be verified after hydration.');
      }
      throwIfAborted();
      if(committedOwnerId!==owner)throw new Error('The active account changed before the compatibility snapshot could be committed.');
      const trackerJson=JSON.stringify(workspace.state);
      const featureJson=JSON.stringify(workspace.featureState);
      const snapshotEntries=[];
      if(cache.get(TRACKER_KEY)!==trackerJson)snapshotEntries.push({key:TRACKER_KEY,value:trackerJson});
      if(cache.get(FEATURE_KEY)!==featureJson)snapshotEntries.push({key:FEATURE_KEY,value:featureJson});
      if(snapshotEntries.length){
        await commitLocalStorageEntries(snapshotEntries,hydrationProof
          ?{workspaceHydrationRecovery:{...hydrationProof,trackerSnapshotJson:trackerJson,featureSnapshotJson:featureJson}}
          :{});
      }else if(hydrationProof){
        const cleared=await clearWorkspaceEntityHydrationPending(hydrationProof);
        if(!cleared)throw new Error('The compatibility hydration marker changed before it could be cleared.');
      }
      throwIfAborted();
      if(committedOwnerId!==owner)throw new Error('The active account changed during compatibility snapshot commit.');
      entityHydrationMode='entity-store';
      return true;
    }catch(error){
      if(signal&&signal.aborted)throw error;
      entityHydrationError=safeError(error,'The entity workspace could not be hydrated safely.');
      entityHydrationMode='compatibility-snapshot-fallback';
      console.warn('Nexus entity hydration did not complete; the verified compatibility workspace remains available.',error);
      return false;
    }
  }

  async function runBootstrap(options={}) {
    if (!root) {
      startupError = 'Browser window is unavailable.';
      return false;
    }
    try { nativeStorage = root.localStorage; } catch (error) {
      startupError = safeError(error, 'Browser storage is not available.');
      return false;
    }
    if (!nativeStorage || typeof nativeStorage.getItem !== 'function') {
      startupError = 'Browser storage is not available.';
      nativeStorage = null;
      return false;
    }
    try {
      originalDescriptor = Object.getOwnPropertyDescriptor(root, 'localStorage') || null;
      facade = makeFacade();
      Object.defineProperty(root, 'localStorage', {
        configurable: true,
        enumerable: true,
        writable: false,
        value: facade
      });
      facadeInstalled = true;
    } catch (error) {
      startupError = safeError(error, 'This browser does not allow Nexus to enable durable storage.');
      facade = null;
      return false;
    }

    if (!root.indexedDB) {
      startupError = 'This browser does not provide IndexedDB. Nexus will use the journaled browser-storage fallback.';
      return false;
    }

    try {
      database = await openDatabase();
      await migrateLegacyValues();
      const snapshot = await readSnapshot();
      cache.clear();
      knownKeys.clear();
      for (const row of snapshot.rows) {
        if (!row || typeof row.key !== 'string') continue;
        knownKeys.add(row.key);
        if (row.deleted !== true && typeof row.value === 'string') cache.set(row.key, row.value);
      }
      committedOwnerId = cache.has(OWNER_KEY) ? cache.get(OWNER_KEY) : null;
      revision = snapshot.revision;
      enabled = true;
      const recoveryIntent=committedOwnerId?await transaction(['migrationMeta'],'readonly',(tx,set)=>{
        const request=tx.objectStore('migrationMeta').get(entityDeltaRecoveryKey(committedOwnerId));
        request.onsuccess=()=>set(request.result||null);
      }):null;
      if(recoveryIntent&&recoveryIntent.ownerId===committedOwnerId&&
         ['prepared','staged','published'].includes(recoveryIntent.phase)){
        entityRecoveryLockedOwners.add(committedOwnerId);
      }else if(committedOwnerId){entityRecoveryLockedOwners.delete(committedOwnerId);}
      await seedWorkspaceProjection(snapshot.rows, snapshot.revision);
      try{await refreshWorkspaceHydrationPending(committedOwnerId);}
      catch(_){if(root)root.NexusWorkspaceHydrationPending=!!committedOwnerId;}
      if(options&&options.hydrateEntities===true)await hydrateWorkspaceCacheFromEntities();
      // Reflect a verified entity-first cache in the native compatibility mirror,
      // including a workspace key absent from an older snapshot.
      for(const key of [TRACKER_KEY,FEATURE_KEY]){
        if(!cache.has(key))continue;
        const row=snapshot.rows.find(item=>item&&item.key===key);
        if(row){row.value=cache.get(key);row.deleted=false;}
        else snapshot.rows.push({key,value:cache.get(key),deleted:false});
      }
      for(const row of snapshot.rows){
        if(row&&row.key&&cache.has(row.key))row.value=cache.get(row.key);
      }
      mirrorAll(snapshot.rows);
      try { nativeStorage.removeItem(FALLBACK_JOURNAL_KEY); } catch (error) {
        mirrorError = safeError(error, 'The fallback recovery journal could not be cleared.');
      }
      return true;
    } catch (error) {
      startupError = safeError(error, 'IndexedDB could not be initialized.');
      enabled = false;
      cache.clear();
      knownKeys.clear();
      pending.clear();
      try { if (database) database.close(); } catch (_) {}
      database = null;
      // Keep the compatibility facade installed. In fallback mode it writes only
      // managed keys and records checksummed intent so a later successful boot can
      // reconcile these values over an older IndexedDB copy. It also prevents a
      // workspace clear from removing Supabase auth tokens or unrelated settings.
      return false;
    }
  }

  function bootstrap(options={}) {
    if (!bootPromise) bootPromise = runBootstrap(options);
    return bootPromise;
  }

  function flush() {
    if (!enabled) return Promise.resolve({ durable: false, mode: 'browser-storage-fallback' });
    return enqueuePersist().then(result => {
      if (pending.size) throw new Error('Nexus still has uncommitted local changes.');
      return { ...result, durable: true, mode: 'indexeddb' };
    });
  }

  return {
    bootstrap,
    flush,
    isEnabled: () => enabled,
    isFacade: storage => storage === facade,
    commitLocalStorageEntries,
    getWorkspace: readWorkspace,
    getWorkspaceEntityRevisionKey,
    migrateWorkspaceEntities,
    readWorkspaceEntities,
    recoverPendingWorkspaceCompatibility,
    clearWorkspaceEntityHydrationPending,
    isWorkspaceSnapshotCurrent,
    getWorkspaceEntityProjectionReadiness,
    beginWorkspaceEntityRecovery,
    stageWorkspaceEntityRecoveryFromActive,
    readWorkspaceEntityRecovery,
    markWorkspaceEntityRecoveryPublished,
    commitWorkspaceEntityRecovery,
    deleteWorkspaceEntities,
    writeWorkspaceEntityChanges,
    syncWorkspaceEntities,
    waitForWorkspaceEntitySync,
    readWorkspaceEntityOutbox,
    readWorkspacePendingOperations,
    acknowledgeWorkspacePendingOperations,
    bindWorkspacePendingOperations,
    readWorkspaceEntityOutboxGroups,
    acknowledgeWorkspaceEntityOutbox,
    readWorkspaceEntityDeltaCursor,
    readWorkspaceEntityDeltaRecoveryState,
    repairWorkspaceEntityDeltaCursorGeneration,
    initializeWorkspaceEntityDeltaCursor,
    acknowledgeWorkspaceEntityOutboxGroup,
    applyWorkspaceEntityDeltaGroup,
    getStatus: () => ({
      enabled,
      database: DB_NAME,
      revision,
      pendingEntries: pending.size,
      startupError,
      lastError,
      compatibilityMirrorWarning: mirrorError,
      entitySyncError,
      entitySyncLastSuccessAt,
      entityHydrationMode,
      entityHydrationError,
      workspaceHydrationPending:!!(root&&root.NexusWorkspaceHydrationPending),
      entityRecoveryLocked:!!(committedOwnerId&&entityRecoveryLockedOwners.has(committedOwnerId))
    })
  };
});
