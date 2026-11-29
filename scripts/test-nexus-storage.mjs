import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(resolve(root, 'nexus-storage.js'), 'utf8');
const backupUtilsSource = readFileSync(resolve(root, 'backup-restore-utils.js'), 'utf8');
const queueSource = readFileSync(resolve(root, 'offline-sync-queue.js'), 'utf8');

class MemoryStorage {
  constructor(entries = []) { this.values = new Map(entries.map(([key, value]) => [String(key), String(value)])); }
  get length() { return this.values.size; }
  key(index) { return [...this.values.keys()][Number(index)] ?? null; }
  getItem(key) { return this.values.has(String(key)) ? this.values.get(String(key)) : null; }
  setItem(key, value) { this.values.set(String(key), String(value)); }
  removeItem(key) { this.values.delete(String(key)); }
  clear() { this.values.clear(); }
}

const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

class FakeRequest {
  constructor() { this.result = undefined; this.error = null; this.onsuccess = null; this.onerror = null; }
}

class FakeObjectStore {
  constructor(tx, name) { this.tx = tx; this.name = name; }
  get(key) { return this.tx.enqueue(() => clone(this.tx.maps.get(this.name).get(key))); }
  getAll(range,count) {
    if((range||count!==undefined)&&this.tx.db.owner.rangeQueries)this.tx.db.owner.rangeQueries.push({
      store:this.name,lower:range&&range.lower||null,upper:range&&range.upper||null,
      count:Number.isInteger(count)?count:null
    });
    return this.tx.enqueue(() => {
      const map=this.tx.maps.get(this.name),cache=this.tx.db.owner.sortedKeys;
      let keys=cache&&cache.get(map);
      if(!keys){
        keys=[...map.keys()].sort((a,b)=>String(a)<String(b)?-1:String(a)>String(b)?1:0);
        if(cache)cache.set(map,keys);
      }
      const lowerBound=value=>{
        let low=0,high=keys.length;
        while(low<high){const mid=(low+high)>>1;if(String(keys[mid])<value)low=mid+1;else high=mid;}
        return low;
      };
      const upperBound=value=>{
        let low=0,high=keys.length;
        while(low<high){const mid=(low+high)>>1;if(String(keys[mid])<=value)low=mid+1;else high=mid;}
        return low;
      };
      const start=range?lowerBound(range.lower):0;
      const end=range?upperBound(range.upper):keys.length;
      const limit=Number.isInteger(count)&&count>=0?Math.min(end,start+count):end;
      const rows=[];
      for(let index=start;index<limit;index++)rows.push(clone(map.get(keys[index])));
      return rows;
    });
  }
  put(value) {
    const row = clone(value);
    return this.tx.enqueue(() => {
      const key = row && row.key;
      if (key === undefined) throw new Error('Fake IndexedDB requires keyPath "key".');
      const map=this.tx.maps.get(this.name);
      this.tx.db.owner.sortedKeys?.delete(map);
      map.set(key, row);
      return key;
    });
  }
  delete(key) { return this.tx.enqueue(() => { const map=this.tx.maps.get(this.name);this.tx.db.owner.sortedKeys?.delete(map);return map.delete(key); }); }
  clear() { return this.tx.enqueue(() => { const map=this.tx.maps.get(this.name);this.tx.db.owner.sortedKeys?.delete(map);return map.clear(); }); }
}

class FakeTransaction {
  constructor(db, stores, mode) {
    this.db = db;
    this.mode = mode;
    this.storeNames=stores.slice();
    this.maps = new Map();
    for (const name of stores) {
      const original = db.stores.get(name);
      if (!original) throw new Error('Unknown object store: ' + name);
      // Stored rows are immutable: get/getAll return detached clones and put
      // clones incoming values. A shallow map copy preserves rollback semantics
      // without cloning every historical entity on each bounded entity-write batch.
      this.maps.set(name, mode === 'readwrite' ? new Map(original) : original);
    }
    this.pending = 0;
    this.aborted = false;
    this.finished = false;
    this.error = null;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    this.failOnCommit = mode === 'readwrite' && db.owner.failNextWrite;
    if (this.failOnCommit) db.owner.failNextWrite = false;
  }
  objectStore(name) {
    if (!this.maps.has(name)) throw new Error('Store not in this transaction: ' + name);
    return new FakeObjectStore(this, name);
  }
  enqueue(work) {
    const request = new FakeRequest();
    this.pending++;
    queueMicrotask(() => {
      if (this.aborted || this.finished) { this.pending--; return; }
      try {
        request.result = work();
        if (typeof request.onsuccess === 'function') request.onsuccess({ target: request });
      } catch (error) {
        request.error = error;
        this.abort(error);
        if (typeof request.onerror === 'function') request.onerror({ target: request });
      }
      this.pending--;
      this.finishIfReady();
    });
    return request;
  }
  abort(error = new Error('Fake IndexedDB transaction aborted.')) {
    if (this.aborted || this.finished) return;
    this.aborted = true;
    this.error = error;
    queueMicrotask(() => {
      if (typeof this.onerror === 'function') this.onerror({ target: this });
      if (typeof this.onabort === 'function') this.onabort({ target: this });
    });
  }
  finishIfReady() {
    if (this.pending !== 0 || this.finished || this.aborted) return;
    queueMicrotask(() => {
      if (this.pending !== 0 || this.finished || this.aborted) return;
      if (this.failOnCommit) {
        this.abort(new Error('Synthetic IndexedDB quota/transaction failure.'));
        return;
      }
      if (this.mode === 'readwrite') {
        for (const [name, map] of this.maps) this.db.stores.set(name, map);
        if(typeof this.db.owner.onWriteTransactionComplete==='function'){
          this.db.owner.onWriteTransactionComplete(this.storeNames.slice(),this);
        }
      }
      this.finished = true;
      if (typeof this.oncomplete === 'function') this.oncomplete({ target: this });
    });
  }
}

class FakeDatabase {
  constructor(owner) {
    this.owner = owner;
    this.stores = new Map();
    this.objectStoreNames = { contains: name => this.stores.has(name) };
    this.onversionchange = null;
  }
  createObjectStore(name) {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    return {};
  }
  transaction(names, mode) { return new FakeTransaction(this, names, mode); }
  close() {}
}

class FakeIndexedDB {
  constructor() { this.databases = new Map(); this.failNextWrite = false; this.rangeQueries=[]; this.sortedKeys=new WeakMap(); this.onWriteTransactionComplete=null; }
  open(name, version) {
    const request = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
    queueMicrotask(() => {
      if (this.failOpen) {
        request.error = new Error('Synthetic IndexedDB open failure.');
        if (typeof request.onerror === 'function') request.onerror({ target: request });
        return;
      }
      let db = this.databases.get(name);
      const isNew = !db;
      if (!db) {
        db = new FakeDatabase(this);
        this.databases.set(name, db);
      }
      request.result = db;
      if (isNew && typeof request.onupgradeneeded === 'function') {
        request.onupgradeneeded({ oldVersion: 0, newVersion: version, target: request });
      }
      queueMicrotask(() => {
        if (typeof request.onsuccess === 'function') request.onsuccess({ target: request });
      });
    });
    return request;
  }
}

function makeWindow(nativeStorage, indexedDB) {
  return {
    localStorage: nativeStorage,
    indexedDB,
    document: { getElementById: () => null },
    navigator: { storage: { estimate: async () => ({ quota: 1000000, usage: 200000 }) } },
    console,
    setTimeout,
    crypto:webcrypto,
    TextEncoder,
    IDBKeyRange:{bound(lower,upper){return {lower,upper};}}
  };
}

let syncTestCallSequence=0;
function loadApi(win) {
  const context = { window: win, module: { exports: {} }, console, queueMicrotask, crypto:webcrypto, TextEncoder };
  vm.runInNewContext(source, context, { filename: 'nexus-storage.js' });
  const api=context.module.exports;
  if(typeof api.syncWorkspaceEntities==='function'){
    const originalSync=api.syncWorkspaceEntities;
    api.syncWorkspaceEntities=async function(...args){
      const sequence=++syncTestCallSequence;
      const caller=new Error().stack.split('\\n').slice(2,4).join(' <- ');
      const changeCount=Array.isArray(args[1])?args[1].length:(args[1]===null?'null':'other');
      console.log('NEXUS_TEST_SYNC_CALL',sequence,'owner='+String(args[0]||''),'changes='+changeCount,
        'replace='+String(args[2]?.replace===true),'caller='+caller);
      try{
        const result=await originalSync.apply(this,args);
        console.log('NEXUS_TEST_SYNC_RESULT',sequence,'mode='+String(result?.mode||'none'),
          'skipped='+String(result?.skipped===true));
        return result;
      }catch(error){
        console.log('NEXUS_TEST_SYNC_ERROR',sequence,'code='+String(error?.code||'none'),
          'reason='+String(error?.nexusEntityProjectionFailureReason||'none'));
        throw error;
      }
    };
  }
  return { api, context };
}

function loadQueueStack(context){
  context.module={exports:{}};
  vm.runInNewContext(backupUtilsSource,context,{filename:'backup-restore-utils.js'});
  const backupApi=context.module.exports;
  if(!context.window.NexusBackupRestoreUtils)context.window.NexusBackupRestoreUtils=backupApi;
  context.module={exports:{}};
  vm.runInNewContext(queueSource,context,{filename:'offline-sync-queue.js'});
  const queueApi=context.module.exports;
  if(!context.window.NexusOfflineSyncQueue)context.window.NexusOfflineSyncQueue=queueApi;
  return context.window.NexusOfflineSyncQueue;
}

const wait = () => new Promise(resolve => setTimeout(resolve, 0));

// An interrupted first migration must preserve every legacy browser value and retry cleanly.
{
  const native = new MemoryStorage([
    ['recall.study.tracker.v1', '{"topics":[{"id":"legacy-1"}]}'],
    ['recall.study.features.v1', '{"journal":[{"id":"journal-1"}]}'],
    ['nexus.cloud.last-user-id', 'account-a'],
    ['sb-testproject-auth-token', '{"access_token":"auth-session"}'],
    ['unrelated.preference', 'keep-me']
  ]);
  const idb = new FakeIndexedDB();
  idb.failNextWrite = true;
  const first = loadApi(makeWindow(native, idb));
  assert.equal(await first.api.bootstrap(), false, 'failed migration must use the safe browser-storage fallback');
  assert.equal(native.getItem('recall.study.tracker.v1'), '{"topics":[{"id":"legacy-1"}]}', 'failed migration must not rewrite legacy workspace data');
  assert.equal(native.getItem('sb-testproject-auth-token'), '{"access_token":"auth-session"}', 'auth session must remain in browser storage');

  const second = loadApi(makeWindow(native, idb));
  assert.equal(await second.api.bootstrap(), true, 'migration should be retryable after a transaction failure');
  assert.equal(second.api.isEnabled(), true);
  assert.equal(second.context.window.localStorage.getItem('recall.study.tracker.v1'), '{"topics":[{"id":"legacy-1"}]}');
  assert.equal(second.context.window.localStorage.getItem('recall.study.features.v1'), '{"journal":[{"id":"journal-1"}]}');
  assert.equal(native.getItem('sb-testproject-auth-token'), '{"access_token":"auth-session"}', 'Supabase auth keys must never be migrated into IndexedDB');
  assert.equal(native.getItem('unrelated.preference'), 'keep-me', 'unrelated browser keys must be preserved');
}

// IndexedDB writes are durable across a new adapter instance, including deletions and atomic batches.
{
  const native = new MemoryStorage([
    ['recall.study.tracker.v1', '{"revision":"before"}'],
    ['recall.study.features.v1', '{"journal":[]}'],
    ['nexus.cloud.last-user-id', 'account-b'],
    ['sb-testproject-auth-token', '{"access_token":"session"}'],
    ['unrelated.preference', 'keep-me']
  ]);
  const idb = new FakeIndexedDB();
  const first = loadApi(makeWindow(native, idb));
  assert.equal(await first.api.bootstrap(), true);
  const storage = first.context.window.localStorage;
  storage.setItem('recall.study.tracker.v1', '{"revision":"after"}');
  await first.api.flush();
  assert.equal(storage.getItem('recall.study.tracker.v1'), '{"revision":"after"}');
  assert.equal(native.getItem('recall.study.tracker.v1'), '{"revision":"after"}', 'committed content should update the compatibility mirror');
  assert.equal(idb.databases.get('nexus-workspace-v1').stores.get('records').get('recall.study.tracker.v1').value, '{"revision":"after"}');

  const second = loadApi(makeWindow(native, idb));
  assert.equal(await second.api.bootstrap(), true, 'a reload must read the IndexedDB workspace');
  assert.equal(second.context.window.localStorage.getItem('recall.study.tracker.v1'), '{"revision":"after"}');

  await second.api.commitLocalStorageEntries([
    { key: 'nexus.cloud.sync-base.v1', value: '{"base":1}' },
    { key: 'nexus.cloud.offline-outbox.v1', value: '{"pending":1}' }
  ]);
  const rows = idb.databases.get('nexus-workspace-v1').stores.get('records');
  assert.equal(rows.get('nexus.cloud.sync-base.v1').revision, rows.get('nexus.cloud.offline-outbox.v1').revision, 'atomic batches must share a committed revision');

  const cachedB = await second.api.getWorkspace('account-b');
  assert.equal(cachedB.ownerId, 'account-b', 'the current owner should have an owner-scoped IndexedDB workspace');
  assert.equal(cachedB.state.revision, 'after', 'the workspace projection should contain the durable tracker snapshot');
  assert.equal(cachedB.featureState.journal.length, 0, 'the workspace projection should include Study Hub state');

  await second.api.commitLocalStorageEntries([
    { key: 'nexus.cloud.last-user-id', value: 'account-a' },
    { key: 'recall.study.tracker.v1', value: '{"owner":"A"}' },
    { key: 'recall.study.features.v1', value: '{"owner":"A-hub"}' }
  ]);
  await second.api.flush();
  const cachedA = await second.api.getWorkspace('account-a');
  const stillCachedB = await second.api.getWorkspace('account-b');
  assert.equal(cachedA.state.owner, 'A', 'atomic account handoff should create account A workspace without overwriting B');
  assert.equal(cachedA.featureState.owner, 'A-hub', 'tracker and Study Hub data must be projected together');
  assert.equal(stillCachedB.state.revision, 'after', 'switching accounts must preserve the prior account workspace');
  assert.equal(await second.api.getWorkspace('account-c'), null, 'a workspace must never be returned for an account that has no cached record');

  second.context.window.localStorage.removeItem('recall.study.tracker.v1');
  await second.api.flush();
  assert.equal(second.context.window.localStorage.getItem('recall.study.tracker.v1'), null, 'deleted values must not reappear after reload');
  assert.equal(idb.databases.get('nexus-workspace-v1').stores.get('records').get('recall.study.tracker.v1').deleted, true, 'deletions must be stored as durable tombstones');
  second.context.window.localStorage.clear();
  await second.api.flush();
  assert.equal(native.getItem('sb-testproject-auth-token'), '{"access_token":"session"}', 'clearing Nexus workspace data must not clear the Supabase auth session');
  assert.equal(native.getItem('unrelated.preference'), 'keep-me', 'clear should preserve unrelated browser keys');
}

// Failed transactions must be reported, leave the pending change available, and support a later retry.
{
  const native = new MemoryStorage([['recall.study.tracker.v1', '{"safe":true}']]);
  const idb = new FakeIndexedDB();
  const loaded = loadApi(makeWindow(native, idb));
  assert.equal(await loaded.api.bootstrap(), true);
  idb.failNextWrite = true;
  await assert.rejects(
    loaded.api.commitLocalStorageEntries([{ key: 'recall.study.tracker.v1', value: '{"safe":false}' }]),
    /Synthetic IndexedDB quota\/transaction failure/
  );
  assert.equal(loaded.api.getStatus().pendingEntries, 1, 'a failed write must remain pending for recovery');
  await loaded.api.flush();
  assert.equal(loaded.api.getStatus().pendingEntries, 0, 'a retry should drain the pending write');
  assert.equal(idb.databases.get('nexus-workspace-v1').stores.get('records').get('recall.study.tracker.v1').value, '{"safe":false}');
}

// A later IndexedDB-open failure must not let a stale durable snapshot overwrite
// changes made safely in the journaled browser-storage fallback.
{
  const native = new MemoryStorage([
    ['recall.study.tracker.v1', '{"revision":"before"}'],
    ['recall.study.features.v1', '{"marker":"hub"}'],
    ['nexus.cloud.last-user-id', 'account-recovery'],
    ['sb-testproject-auth-token', '{"access_token":"session"}'],
    ['unrelated.preference', 'keep-me']
  ]);
  const idb = new FakeIndexedDB();
  const first = loadApi(makeWindow(native, idb));
  assert.equal(await first.api.bootstrap(), true);
  idb.failOpen = true;
  const fallback = loadApi(makeWindow(native, idb));
  assert.equal(await fallback.api.bootstrap(), false, 'an IndexedDB open failure should activate a visible browser-storage fallback');
  const fallbackStorage = fallback.context.window.localStorage;
  assert.throws(() => fallbackStorage.setItem('nexus.cloud.last-user-id', 'account-other'),
    /Changing the active account requires the tracker and Study Hub workspaces/,
    'the browser-storage fallback must also reject owner-only account switches');
  assert.equal(fallbackStorage.getItem('nexus.cloud.last-user-id'), 'account-recovery',
    'fallback mode must preserve the previously committed owner after a rejected switch');
  fallbackStorage.setItem('recall.study.tracker.v1', '{"revision":"fallback"}');
  fallbackStorage.removeItem('recall.study.features.v1');
  assert.equal(native.getItem('recall.study.tracker.v1'), '{"revision":"fallback"}',
    'fallback changes should remain usable in browser storage while IndexedDB is unavailable');
  assert.ok(native.getItem('nexus.storage.internal.fallback-journal.v1'),
    'the fallback should journal a checksum before changing the legacy value');
  assert.equal(native.getItem('sb-testproject-auth-token'), '{"access_token":"session"}',
    'fallback writes must preserve Supabase auth tokens');
  assert.equal(native.getItem('unrelated.preference'), 'keep-me', 'fallback operations must preserve unrelated browser settings');

  idb.failOpen = false;
  const recovered = loadApi(makeWindow(native, idb));
  assert.equal(await recovered.api.bootstrap(), true, 'IndexedDB should recover on a later page load');
  assert.equal(recovered.context.window.localStorage.getItem('recall.study.tracker.v1'), '{"revision":"fallback"}',
    'journaled fallback edits must supersede stale IndexedDB values');
  assert.equal(idb.databases.get('nexus-workspace-v1').stores.get('records').get('recall.study.tracker.v1').value, '{"revision":"fallback"}',
    'the recovered value must commit to the durable records store');
  assert.equal(native.getItem('nexus.storage.internal.fallback-journal.v1'), null,
    'the recovery journal should clear after migration and mirror reconciliation commit');
  assert.equal(idb.databases.get('nexus-workspace-v1').stores.get('records').get('recall.study.features.v1').deleted, true,
    'a fallback deletion must become a durable tombstone after recovery');
}

// A failed account-handoff write must never publish the new owner or leave the
// target workspace in the optimistic compatibility cache. Retrying must be explicit.
{
  const native = new MemoryStorage([
    ['recall.study.tracker.v1', '{"owner":"account-a"}'],
    ['recall.study.features.v1', '{"owner":"account-a-hub"}'],
    ['nexus.cloud.last-user-id', 'account-a']
  ]);
  const idb = new FakeIndexedDB();
  const loaded = loadApi(makeWindow(native, idb));
  assert.equal(await loaded.api.bootstrap(), true);
  const storage = loaded.context.window.localStorage;

  assert.throws(() => loaded.api.commitLocalStorageEntries([
    { key: 'nexus.cloud.last-user-id', value: 'account-b' }
  ]), /Changing the active account requires the tracker and Study Hub workspaces/,
    'an owner-only switch must be rejected before it can be combined with earlier pending saves');
  assert.equal(storage.getItem('nexus.cloud.last-user-id'), 'account-a',
    'an owner-only account switch must not expose a staged owner');
  assert.equal(loaded.api.getStatus().pendingEntries, 0,
    'the rejected owner-only switch must not be queued for a later retry');
  assert.equal(await loaded.api.getWorkspace('account-b'), null,
    'an owner-only switch must not create a second account projection');

  idb.failNextWrite = true;
  const handoff = loaded.api.commitLocalStorageEntries([
    { key: 'nexus.cloud.last-user-id', value: 'account-b' },
    { key: 'recall.study.tracker.v1', value: '{"owner":"account-b"}' },
    { key: 'recall.study.features.v1', value: '{"owner":"account-b-hub"}' }
  ]);
  assert.equal(storage.getItem('nexus.cloud.last-user-id'), 'account-a',
    'the isolation owner must remain account A while account B is only staged');
  await assert.rejects(handoff, /Synthetic IndexedDB quota\/transaction failure/);
  assert.equal(storage.getItem('nexus.cloud.last-user-id'), 'account-a',
    'a failed account handoff must not publish account B as the local owner');
  assert.equal(storage.getItem('recall.study.tracker.v1'), '{"owner":"account-a"}',
    'a failed handoff must roll the optimistic tracker cache back to account A');
  assert.equal(storage.getItem('recall.study.features.v1'), '{"owner":"account-a-hub"}',
    'a failed handoff must roll the optimistic Study Hub cache back to account A');
  assert.equal(loaded.api.getStatus().pendingEntries, 0,
    'the failed target-account batch must not be silently retried later');
  assert.equal(await loaded.api.getWorkspace('account-b'), null,
    'a failed handoff must not create a durable workspace for account B');

  await loaded.api.commitLocalStorageEntries([
    { key: 'nexus.cloud.last-user-id', value: 'account-b' },
    { key: 'recall.study.tracker.v1', value: '{"owner":"account-b"}' },
    { key: 'recall.study.features.v1', value: '{"owner":"account-b-hub"}' }
  ]);
  assert.equal(storage.getItem('nexus.cloud.last-user-id'), 'account-b',
    'the owner may change after the complete workspace transaction commits');
  const accountB = await loaded.api.getWorkspace('account-b');
  assert.equal(accountB.state.owner, 'account-b');
  assert.equal(accountB.featureState.owner, 'account-b-hub');
}

// The entity store is a staged migration foundation. It must remain owner-scoped,
// resumable without changing the existing snapshot source, and atomically journal deltas.
{
  const trackerState={
    schema:3,
    streams:[{id:'stream-1',name:'Commerce'}],
    subjects:[{id:'subject-1',name:'Accounting',streamId:'stream-1'}],
    topics:[
      {id:'topic-1',subjectId:'subject-1',name:'Cash book',reviewCount:2},
      {id:'topic-2',subjectId:'subject-1',name:'Bank reconciliation',reviewCount:1}
    ],
    history:[
      {id:'review-1',topicId:'topic-1',reviewedAt:'2026-11-10',rating:4},
      {id:'review-2',topicId:'topic-2',reviewedAt:'2026-11-10',rating:3}
    ],
    exams:[{id:'exam-1',name:'Term test',date:'2026-12-01'}],
    settings:{theme:'dark',dailyGoal:90}
  };
  const featureState={
    version:1,
    journal:[{id:'journal-1',text:'Revise ledgers'}],
    papers:[{id:'paper-1',name:'Past paper'}],
    goals:[{id:'goal-1',name:'Finish unit 1'}],
    studyLogs:[{id:'log-1',date:'2026-11-10',minutes:45}],
    selectedTopicIds:['topic-1']
  };
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(trackerState)],
    ['recall.study.features.v1',JSON.stringify(featureState)],
    ['nexus.cloud.last-user-id','entity-owner-a']
  ]);
  const idb=new FakeIndexedDB();
  const loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true);
  const migration=await loaded.api.migrateWorkspaceEntities('entity-owner-a',trackerState,featureState,
    {expectedRevision:loaded.api.getStatus().revision});
  assert.equal(migration.ownerId,'entity-owner-a');
  assert.equal(migration.counts.topics,2);
  assert.equal(migration.counts.history,2);
  assert.equal(migration.rowCount,13,'the migration must count both metadata roots and every record');
  const restored=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.equal(restored.state.topics.length,2);
  assert.equal(restored.state.topics[0].id,'topic-1');
  assert.equal(restored.state.topics[1].id,'topic-2');
  assert.deepEqual(restored.state.settings,{theme:'dark',dailyGoal:90});
  assert.deepEqual(restored.featureState.selectedTopicIds,['topic-1']);
  assert.equal(restored.generation,migration.generation);

  const op={
    operationId:'entity-op-review-001'
  };
  const changes=[
    {collection:'topics',id:'topic-2',operation:'put',position:1,
      value:{id:'topic-2',subjectId:'subject-1',name:'Bank reconciliation — updated',reviewCount:2}},
    {collection:'history',id:'review-1',operation:'delete'}
  ];
  idb.failNextWrite=true;
  await assert.rejects(loaded.api.writeWorkspaceEntityChanges('entity-owner-a',changes,
    {operationId:'entity-op-failed'}),/Synthetic IndexedDB quota\/transaction failure/,
    'an interrupted entity transaction must reject instead of reporting a partial commit');
  const beforeRetry=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.equal(beforeRetry.state.topics[1].name,'Bank reconciliation',
    'an aborted entity transaction must preserve the original topic record');
  assert.equal(beforeRetry.state.history.length,2,
    'an aborted entity transaction must preserve all original history records');
  assert.equal((await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10)).length,0,
    'an aborted entity transaction must not leave partial outbox events');

  const committed=await loaded.api.writeWorkspaceEntityChanges('entity-owner-a',changes,op);
  assert.equal(committed.replayed,false);
  assert.equal(committed.firstSequence,1);
  assert.equal(committed.lastSequence,2);
  const afterChanges=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.equal(afterChanges.state.topics[1].name,'Bank reconciliation — updated');
  assert.equal(afterChanges.state.history.length,1);
  assert.equal(afterChanges.state.history[0].id,'review-2');
  assert.equal(afterChanges.counts.topics,2,'updating an existing entity must not increase collection counts');
  assert.equal(afterChanges.counts.history,1,'deleting an entity must decrement its collection count');
  assert.equal(afterChanges.rowCount,migration.rowCount-1,'entity row counts must remain exact after incremental changes');

  const replay=await loaded.api.writeWorkspaceEntityChanges('entity-owner-a',changes,op);
  assert.equal(replay.replayed,true,'a repeated operation ID must be idempotent');
  const firstOutboxPage=await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,1);
  const secondOutboxPage=await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',1,1);
  assert.deepEqual(firstOutboxPage.map(item=>item.sequence),[1],
    'the first outbox page must return the oldest unacknowledged sequence');
  assert.deepEqual(secondOutboxPage.map(item=>item.sequence),[2],
    'the next outbox page must resume strictly after the supplied sequence cursor');
  const boundedOutboxQueries=idb.rangeQueries.filter(query=>
    query.store==='outbox'&&query.count===1&&String(query.lower||'').includes(':seq:'));
  assert.equal(boundedOutboxQueries.length,2,
    'both paged outbox reads must apply the row limit inside the IndexedDB request');
  assert.ok(boundedOutboxQueries[0].lower.endsWith(':seq:0000000000000001')&&
    boundedOutboxQueries[1].lower.endsWith(':seq:0000000000000002'),
    'paged outbox reads must use sequence-key ranges instead of scanning older owner records');
  assert.ok(idb.rangeQueries.some(query=>
    query.store==='outbox'&&query.count===1&&!String(query.lower||'').includes(':seq:')),
    'normal projection replacement must issue a separate owner-bounded pending-outbox preflight');
  const outboxRows=idb.databases.get('nexus-workspace-v1').stores.get('outbox');
  const operationMarkerKey='workspace-entity-change:'+encodeURIComponent('entity-owner-a')+
    ':op:'+encodeURIComponent('entity-op-review-001');
  const operationMarker=outboxRows.get(operationMarkerKey);
  assert.match(operationMarker.payloadFingerprint,/^[a-f0-9]{64}$/,
    'operation markers must store a SHA-256 fingerprint of their normalized payload');
  const mismatchedReplay=clone(changes);
  mismatchedReplay[0].value.name='A different same-count payload';
  await assert.rejects(loaded.api.writeWorkspaceEntityChanges('entity-owner-a',mismatchedReplay,op),
    'reusing an operation ID for a different same-count payload must fail closed');
  const afterRejectedReplay=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.equal(afterRejectedReplay.state.topics[1].name,'Bank reconciliation — updated',
    'a rejected idempotency-key collision must not overwrite entity records');
  assert.equal((await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10)).length,2,
    'a rejected idempotency-key collision must not append outbox events');
  assert.equal((await loaded.api.writeWorkspaceEntityChanges('entity-owner-a',changes,op)).replayed,true,
    'the original payload must remain a valid replay after a mismatched payload is rejected');
  // Simulate an existing client that wrote only the original idempotency marker,
  // before the sequence-indexed marker was introduced.
  for(const [key,row] of outboxRows.entries()){
    if(row&&row.ownerId==='entity-owner-a'&&row.kind==='operation-marker-sequence')outboxRows.delete(key);
  }
  const firstAcknowledgementQueryStart=idb.rangeQueries.length;
  assert.equal(await loaded.api.acknowledgeWorkspaceEntityOutbox('entity-owner-a',1),1,
    'a partial acknowledgement must remove only the first change in a multi-change operation');
  const firstAcknowledgementRanges=idb.rangeQueries.slice(firstAcknowledgementQueryStart)
    .filter(query=>query.store==='outbox'&&query.lower);
  assert.equal(firstAcknowledgementRanges.length,2,
    'partial acknowledgement must query the change and operation-marker sequence ranges separately');
  assert.ok(firstAcknowledgementRanges.every(query=>query.count===400),
    'acknowledgement must apply a bounded IndexedDB page limit to both change and marker cleanup');
  assert.ok(firstAcknowledgementRanges.some(query=>query.lower.endsWith(':seq:0000000000000001')&&
    query.upper.includes(':seq:0000000000000001')),
    'partial acknowledgement must limit change-row cleanup to the confirmed cursor');
  assert.ok(firstAcknowledgementRanges.some(query=>query.lower.endsWith(':opseq:0000000000000001')&&
    query.upper.includes(':opseq:0000000000000001')),
    'partial acknowledgement must limit indexed-marker cleanup to the confirmed cursor');
  const partiallyAcknowledgedRows=[...idb.databases.get('nexus-workspace-v1').stores.get('outbox').values()];
  assert.ok(partiallyAcknowledgedRows.some(row=>row&&row.kind==='operation-marker'&&
    row.operationId==='entity-op-review-001'&&row.lastSequence===2),
    'an older unindexed idempotency marker must remain while part of its operation is still pending');
  assert.deepEqual((await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',1,10)).map(row=>row.sequence),[2],
    'the unacknowledged remainder of a multi-change operation must remain available for retry');
  const finalAcknowledgementQueryStart=idb.rangeQueries.length;
  assert.equal(await loaded.api.acknowledgeWorkspaceEntityOutbox('entity-owner-a',2),1,
    'the final acknowledgement must remove the remaining change row');
  const finalAcknowledgementRanges=idb.rangeQueries.slice(finalAcknowledgementQueryStart)
    .filter(query=>query.store==='outbox'&&query.lower);
  assert.equal(finalAcknowledgementRanges.length,2,
    'final acknowledgement must remain sequence-bounded');
  assert.ok(finalAcknowledgementRanges.every(query=>query.count===400),
    'final acknowledgement must keep both IndexedDB cleanup queries bounded');
  const ownerOutboxRows=[...idb.databases.get('nexus-workspace-v1').stores.get('outbox').values()]
    .filter(row=>row&&row.ownerId==='entity-owner-a');
  assert.equal(ownerOutboxRows.length,0,
    'full acknowledgement must remove the change rows and legacy direct idempotency marker');
  assert.equal((await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10)).length,0,
    'acknowledging a verified sequence must remove its change events');

  const largeEntityChanges=Array.from({length:850},(_,index)=>({
    collection:'topics',id:'bulk-ack-topic-'+index,operation:'put',position:null,
    value:{id:'bulk-ack-topic-'+index,subjectId:'subject-1',name:'Bulk acknowledgement topic '+index}
  }));
  const largeOperation=await loaded.api.writeWorkspaceEntityChanges('entity-owner-a',largeEntityChanges,
    {operationId:'entity-op-large-ack'});
  const largeAcknowledgementQueryStart=idb.rangeQueries.length;
  assert.equal(await loaded.api.acknowledgeWorkspaceEntityOutbox('entity-owner-a',largeOperation.lastSequence),850,
    'large outbox acknowledgement must remove every confirmed change across multiple bounded pages');
  const largeAcknowledgementQueries=idb.rangeQueries.slice(largeAcknowledgementQueryStart)
    .filter(query=>query.store==='outbox'&&query.lower);
  assert.ok(largeAcknowledgementQueries.length>=4,
    'large acknowledgement must use multiple change pages and a separate marker cleanup page');
  assert.ok(largeAcknowledgementQueries.every(query=>query.count===400),
    'no large acknowledgement query may materialise more than one 400-row page');
  assert.equal([...idb.databases.get('nexus-workspace-v1').stores.get('outbox').values()]
    .filter(row=>row&&row.ownerId==='entity-owner-a').length,0,
    'large acknowledgement must also clear all completed operation markers');

  const staleGenerationOperation=await loaded.api.writeWorkspaceEntityChanges('entity-owner-a',[
    {collection:'topics',id:'topic-1',operation:'put',position:null,
      value:{...trackerState.topics[0],notes:'superseded by next full generation'}}
  ],{operationId:'entity-op-superseded-by-rebuild'});
  assert.equal((await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10)).length,1,
    'the prior generation should expose its own unacknowledged change before replacement');

  await assert.rejects(loaded.api.writeWorkspaceEntityChanges('entity-owner-a',[
    {collection:'topics',id:'topic-1',operation:'delete'},
    {collection:'topics',id:'topic-1',operation:'put',position:0,value:{id:'topic-1'}}
  ],{operationId:'duplicate-entity-change'}),/same record more than once/,
    'one atomic operation must not mutate the same entity twice');
  assert.equal(await loaded.api.readWorkspaceEntities('entity-owner-b'),null,
    'an entity workspace must never be visible under another account owner');
  await assert.rejects(loaded.api.writeWorkspaceEntityChanges('entity-owner-b',[
    {collection:'topics',id:'topic-1',operation:'delete'}
  ],{operationId:'wrong-entity-owner'}),/active account does not match/,
    'incremental entity writes must be rejected for any account other than the committed owner');
  await assert.rejects(loaded.api.migrateWorkspaceEntities('entity-owner-b',trackerState,featureState),
    /active account does not match/,
    'migration must reject a workspace owner different from the committed session');

  // A normal projection replacement must refuse to retire a pending Delta outbox.
// This preflight is tested separately from the synthetic quota failure below: once
// the operation is explicitly acknowledged, the generic batch-failure test can
// exercise its intended IndexedDB write failure rather than being stopped earlier.
const pendingBeforeBlockedReplacement=await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10);
assert.equal(pendingBeforeBlockedReplacement.length,1);
assert.equal(pendingBeforeBlockedReplacement[0].operationId,'entity-op-superseded-by-rebuild');
await assert.rejects(loaded.api.migrateWorkspaceEntities('entity-owner-a',afterChanges.state,afterChanges.featureState,
  {expectedRevision:loaded.api.getStatus().revision}),error=>{
    assert.equal(error.code,'NEXUS_PENDING_OUTBOX_REQUIRES_RECOVERY',
      'a non-recovery projection replacement must fail closed while owner-scoped Delta outbox rows remain pending');
    assert.equal(error.nexusEntityProjectionFailureReason,'pending-outbox-requires-recovery');
    return true;
  },'a pending Delta outbox must not be silently discarded by a new projection generation');
assert.deepEqual(await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10),pendingBeforeBlockedReplacement,
  'a blocked replacement must retain the exact pending outbox rows');
assert.equal(await loaded.api.acknowledgeWorkspaceEntityOutbox('entity-owner-a',staleGenerationOperation.lastSequence),
  staleGenerationOperation.count,
  'the fixture must explicitly acknowledge its synthetic operation before testing a normal projection rebuild');

// A failed replacement generation must never displace the currently readable
  // generation. The first 8,000 rows commit, then the next batch is interrupted.
  const expandedState={
    ...afterChanges.state,
    topics:afterChanges.state.topics.concat(Array.from({length:8200},(_,index)=>({
      id:'expanded-topic-'+index,subjectId:'subject-1',name:'Expanded topic '+index,reviewCount:0
    })))
  };
  const outboxBeforeFailedMigration=await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10);
  const originalScheduler=loaded.context.window.setTimeout;
  let migrationYieldCount=0;
  let readableGenerationDuringBuild=null;
  loaded.context.window.setTimeout=(callback,delay)=>originalScheduler(async()=>{
    migrationYieldCount++;
    if(migrationYieldCount===1){
      // The old generation must remain readable while replacement rows are staged.
      readableGenerationDuringBuild=await loaded.api.readWorkspaceEntities('entity-owner-a');
      idb.failNextWrite=true;
    }
    callback();
  },delay);
  await assert.rejects(loaded.api.migrateWorkspaceEntities('entity-owner-a',expandedState,afterChanges.featureState,
    {expectedRevision:loaded.api.getStatus().revision}),error=>{
      assert.match(error.message,/Synthetic IndexedDB quota\/transaction failure/);
      assert.equal(error.nexusEntityProjectionFailureStage,'write-row-batch',
        'a later IndexedDB batch failure must identify the bounded row-write stage');
      assert.equal(error.nexusEntityProjectionFailureReason,'indexeddb-write-failed',
        'row-write failures must expose a safe category, not raw IndexedDB details');
      assert.equal(error.nexusEntityProjectionFailureStore,'workspaces',
        'row-write failures must identify the affected IndexedDB object store');
      assert.equal(error.nexusEntityProjectionFailureTransactionMode,'readwrite',
        'row-write failures must identify the transaction mode');
      assert.ok(['abort','error'].includes(error.nexusEntityProjectionFailureTransactionOutcome),
        'row-write failures must identify the transaction outcome');
      assert.equal(error.nexusEntityProjectionFailureBatchIndex,2,
        'row-write failures must identify the failed bounded batch');
      assert.ok(error.nexusEntityProjectionFailureBatchRowCount>0&&
        error.nexusEntityProjectionFailureBatchRowCount<=8000,
        'row-write failures must report only the bounded batch size');
      assert.equal(error.nexusEntityProjectionFailureCommittedBatchCount,1);
      assert.ok(error.nexusEntityProjectionFailureRowsGenerated>8000);
      assert.equal(error.nexusEntityProjectionFailureQuotaEstimateAvailable,true);
      assert.equal(error.nexusEntityProjectionFailureQuotaBytes,1000000);
      assert.equal(error.nexusEntityProjectionFailureUsageBytes,200000);
      assert.equal(error.nexusEntityProjectionFailureRemainingQuotaBytes,800000);
      assert.equal(error.nexusEntityProjectionFailureActiveGenerationPreserved,true);
      assert.equal(error.nexusEntityProjectionFailurePendingGenerationCleared,true);
      return true;
    },'a failed later batch must leave the previous entity generation active');
  loaded.context.window.setTimeout=originalScheduler;
  assert.ok(migrationYieldCount>=1,'the interrupted migration must yield after its first committed batch');
  assert.equal(readableGenerationDuringBuild.generation,afterChanges.generation,
    'the previous generation must remain readable while a replacement is being built');
  assert.equal(readableGenerationDuringBuild.state.topics[1].name,'Bank reconciliation — updated',
    'the previous generation must not expose partially staged replacement rows');
  const preservedGeneration=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.equal(preservedGeneration.generation,afterChanges.generation,
    'an interrupted migration must keep the previous generation active');
  assert.equal(preservedGeneration.state.topics[1].name,'Bank reconciliation — updated',
    'the previous generation must retain its committed entity changes');
  assert.equal(preservedGeneration.state.history.length,1);
  assert.equal(preservedGeneration.state.history[0].id,'review-2',
    'the previous generation must retain committed deletions after failed backfill');
  const outboxAfterFailedMigration=await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10);
  assert.equal(JSON.stringify(outboxAfterFailedMigration),JSON.stringify(outboxBeforeFailedMigration),
    'a failed replacement must leave the prior generation outbox unchanged');

  const pruneQueryStart=idb.rangeQueries.length;
  const resumedMigration=await loaded.api.migrateWorkspaceEntities('entity-owner-a',expandedState,afterChanges.featureState,
    {expectedRevision:loaded.api.getStatus().revision,pruneDelayMs:0});
  assert.equal(resumedMigration.pruneScheduled,true,
    'publishing a replacement generation must schedule stale-generation cleanup outside the sync critical path');
  const resumedPrune=await loaded.api.waitForWorkspaceEntityPrune('entity-owner-a',resumedMigration.generation);
  assert.notEqual(resumedPrune.failed,true,
    'background inactive-generation cleanup must finish without deleting the active generation');
  const pruneQueries=idb.rangeQueries.slice(pruneQueryStart).filter(query=>
    query.store==='workspaces'&&query.lower&&query.lower.startsWith('workspace-entity:entity-owner-a:'));
  assert.ok(pruneQueries.length>=2,
    'inactive entity-generation cleanup must continue through multiple bounded pages');
  assert.ok(pruneQueries.every(query=>query.count===4000),
    'every inactive-generation cleanup page must cap materialized IndexedDB rows at 4,000');
  const resumedActivePrefix='workspace-entity:entity-owner-a:'+encodeURIComponent(resumedMigration.generation)+':';
  assert.ok(pruneQueries.every(query=>query.upper<=resumedActivePrefix||
    query.lower>=resumedActivePrefix+'\uffff'),
    'inactive-generation cleanup must never scan the newly published active generation');
  assert.ok(resumedPrune.scanned>=resumedPrune.removed,
    'background cleanup must count at least every row that was removed');
  assert.ok(resumedPrune.durationMs>=0&&resumedMigration.writeDurationMs>=0,
    'projection write and background cleanup timings must be finite non-negative durations');
  assert.ok(resumedMigration.batchCount>=2,
    'the migration report must count its bounded 8,000-row write batches');
  assert.ok(resumedPrune.removed>=400,
    'a successful replacement must prune the interrupted hidden generation in bounded background batches');
  assert.equal(resumedMigration.prunedOutboxRows,0,
    'a projection replacement must never retire outbox rows; completed operations are removed only by explicit acknowledgement');
  assert.equal((await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10)).length,0,
    'a new active entity generation must never expose old-generation outbox changes');
  assert.notEqual(resumedMigration.generation,afterChanges.generation,
    'retrying an interrupted migration must publish a new generation only after all batches commit');
  const resumedWorkspace=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.equal(resumedWorkspace.state.topics.length,8202,'the resumed generation must contain the complete topic collection');
  assert.equal(resumedWorkspace.counts.topics,8202,'the resumed manifest must contain exact collection counts');
  assert.equal(resumedWorkspace.rowCount,8212,'the resumed manifest must publish an exact total entity row count');

  const duplicateIdState={
    ...resumedWorkspace.state,
    topics:resumedWorkspace.state.topics.concat([{...resumedWorkspace.state.topics[0]}])
  };
  await assert.rejects(loaded.api.migrateWorkspaceEntities('entity-owner-a',duplicateIdState,resumedWorkspace.featureState,
    {expectedRevision:loaded.api.getStatus().revision}),error=>{
      assert.match(error.message,/duplicate stable record ID/);
      assert.equal(error.nexusEntityProjectionFailureReason,'duplicate-stable-record-id');
      assert.equal(error.nexusEntityProjectionFailureStage,'generate-rows');
      return true;
    },'entity migration must reject duplicate IDs rather than create records that later updates cannot address');
  const afterDuplicateIdFailure=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.equal(afterDuplicateIdFailure.generation,resumedMigration.generation,
    'a duplicate-ID migration must leave the previous complete generation active');
  assert.equal(afterDuplicateIdFailure.rowCount,8212,
    'a failed replacement must preserve the prior generation row-count integrity metadata');
  const missingIdState={
    ...resumedWorkspace.state,
    topics:resumedWorkspace.state.topics.map((topic,index)=>index===0?{...topic,id:''}:topic)
  };
  await assert.rejects(loaded.api.migrateWorkspaceEntities('entity-owner-a',missingIdState,resumedWorkspace.featureState,
    {expectedRevision:loaded.api.getStatus().revision}),error=>{
      assert.match(error.message,/stable record ID/);
      assert.equal(error.nexusEntityProjectionFailureReason,'missing-stable-record-id');
      assert.equal(error.nexusEntityProjectionFailureStage,'generate-rows');
      return true;
    },'entity migration must reject records without stable IDs');
  const afterMissingIdFailure=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.equal(afterMissingIdFailure.generation,resumedMigration.generation,
    'a missing-ID migration must leave the previous complete generation active');
  assert.equal(afterMissingIdFailure.rowCount,8212,
    'a failed migration with a missing ID must preserve the previous generation row count');

  // Existing entity rows/outbox entries remain physically stored but must be
  // inaccessible while another account is the committed local owner.
  await loaded.api.commitLocalStorageEntries([
    {key:'nexus.cloud.last-user-id',value:'entity-owner-b'},
    {key:'recall.study.tracker.v1',value:JSON.stringify(trackerState)},
    {key:'recall.study.features.v1',value:JSON.stringify(featureState)}
  ]);
  assert.equal(await loaded.api.readWorkspaceEntities('entity-owner-a'),null,
    'account B must not read account A entity records while B is active');
  assert.deepEqual(Array.from(await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10)),[],
    'account B must not read account A outbox changes while B is active');
  assert.equal(await loaded.api.acknowledgeWorkspaceEntityOutbox('entity-owner-a',100),0,
    'account B must not acknowledge or delete account A outbox changes');
  const migrationB=await loaded.api.migrateWorkspaceEntities('entity-owner-b',trackerState,featureState,
    {expectedRevision:loaded.api.getStatus().revision});
  await loaded.api.writeWorkspaceEntityChanges('entity-owner-b',[
    {collection:'topics',id:'topic-1',operation:'delete'}
  ],{operationId:'entity-owner-b-op-001'});
  assert.equal((await loaded.api.readWorkspaceEntityOutbox('entity-owner-b',0,10)).length,1,
    'account B must be able to read only its own queued entity change');

  await loaded.api.commitLocalStorageEntries([
    {key:'nexus.cloud.last-user-id',value:'entity-owner-a'},
    {key:'recall.study.tracker.v1',value:JSON.stringify(expandedState)},
    {key:'recall.study.features.v1',value:JSON.stringify(afterChanges.featureState)}
  ]);
  assert.equal(await loaded.api.readWorkspaceEntities('entity-owner-b'),null,
    'account A must not read account B entity records after switching back');
  assert.deepEqual(Array.from(await loaded.api.readWorkspaceEntityOutbox('entity-owner-b',0,10)),[],
    'account A must not read account B outbox changes after switching back');
  assert.equal(await loaded.api.acknowledgeWorkspaceEntityOutbox('entity-owner-b',100),0,
    'account A must not acknowledge or delete account B outbox changes');
  assert.equal((await loaded.api.readWorkspaceEntities('entity-owner-a')).generation,resumedMigration.generation,
    'switching back must preserve the original account A entity generation');

  // The application integration commits its compatibility snapshot first, then
  // mirrors only changed rows and both metadata roots into the entity generation.
  const currentA=await loaded.api.readWorkspaceEntities('entity-owner-a');
  const appendedTopic={id:'topic-incremental-append',subjectId:'subject-1',name:'Incrementally appended topic',reviewCount:0};
  const prependedReview={id:'review-incremental-prepend',topicId:'topic-1',reviewedAt:'2026-11-11',rating:5};
  const appendedPaper={id:'paper-incremental-append',name:'Incrementally saved paper'};
  const nextTracker={
    ...currentA.state,
    topics:currentA.state.topics.concat([appendedTopic]),
    history:[prependedReview,...currentA.state.history],
    settings:{...currentA.state.settings,theme:'light'}
  };
  const nextFeatures={
    ...currentA.featureState,
    papers:currentA.featureState.papers.concat([appendedPaper]),
    settings:{...(currentA.featureState.settings||{}),dailyMinutes:120}
  };
  const ownerEntityRevisionKey=loaded.api.getWorkspaceEntityRevisionKey('entity-owner-a');
  assert.ok(ownerEntityRevisionKey,'the storage facade must provide an owner-scoped entity mutation marker key');
  await loaded.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(nextTracker)},
    {key:'recall.study.features.v1',value:JSON.stringify(nextFeatures)},
    {key:ownerEntityRevisionKey,value:'incremental-fixture'}
  ]);
  const incremental=await loaded.api.syncWorkspaceEntities('entity-owner-a',[
    {collection:'topics',id:appendedTopic.id,operation:'put',position:null,value:appendedTopic},
    {collection:'history',id:prependedReview.id,operation:'put',position:'prepend',value:prependedReview},
    {collection:'papers',id:appendedPaper.id,operation:'put',position:null,value:appendedPaper}
  ],{
    trackerRoot:{schema:3,settings:nextTracker.settings},
    featureRoot:{version:1,settings:nextFeatures.settings,selectedTopicIds:nextFeatures.selectedTopicIds},
    trackerSnapshotJson:JSON.stringify(nextTracker),featureSnapshotJson:JSON.stringify(nextFeatures)
  });
  assert.equal(incremental.mode,'incremental',
    'a ready entity generation must accept a delta rather than replacing the full generation');
  assert.equal(incremental.applied,5,'a delta must include changed records and both metadata roots');
  const incrementallyRestored=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.ok(incrementallyRestored,
    'incremental updates must preserve the complete entity generation and its integrity metadata');
  assert.equal(incrementallyRestored.state.topics.at(-1).id,appendedTopic.id,
    'append positions must keep new tracker records at the end without rewriting existing rows');
  assert.equal(incrementallyRestored.state.history[0].id,prependedReview.id,
    'prepend positions must put new review records before existing history');
  assert.equal(incrementallyRestored.featureState.papers.at(-1).id,appendedPaper.id,
    'Study Hub appends must preserve the original paper order');
  assert.equal(incrementallyRestored.state.settings.theme,'light',
    'tracker metadata-root updates must be applied with the delta');
  assert.equal(incrementallyRestored.featureState.settings.dailyMinutes,120,
    'Study Hub metadata-root updates must be applied with the delta');
  assert.equal(incrementallyRestored.counts.topics,8203,
    'incremental appends must maintain exact collection counts');
  assert.equal(incrementallyRestored.counts.history,2,
    'incremental history inserts must maintain exact collection counts');
  assert.equal(incrementallyRestored.counts.papers,2,
    'incremental Study Hub inserts must maintain exact collection counts');

  // This fixture has completed its assertions for the initial incremental
  // operation. Clear only these synthetic local-only rows before testing the
  // separate rapid-save snapshot-backfill race; pending-outbox preservation and
  // recovery are covered by the dedicated guard and DLA-09 regressions above.
  const initialIncrementalOutbox=await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10000);
  const initialIncrementalThrough=initialIncrementalOutbox.reduce((maximum,row)=>
    Math.max(maximum,Number(row&&row.sequence)||0),0);
  if(initialIncrementalThrough>0){
    assert.equal(await loaded.api.acknowledgeWorkspaceEntityOutbox('entity-owner-a',initialIncrementalThrough),
      initialIncrementalOutbox.length,
      'the rapid-save fixture must explicitly clear its completed synthetic incremental operation');
  }
  assert.equal((await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10000)).length,0,
    'the rapid-save backfill race must begin without pending local operations');

  // A later compatibility snapshot can commit while an earlier entity task is
  // waiting on durability. Reject the older delta and rebuild from the latest
  // snapshot so closing the page cannot leave a ready-but-incomplete projection.
  const supersededTopic={id:'topic-superseded-save',subjectId:'subject-1',name:'Earlier rapid save'};
  const latestTopic={id:'topic-latest-save',subjectId:'subject-1',name:'Later rapid save'};
  const supersededJournal={id:'journal-superseded-save',text:'Earlier rapid Study Hub save'};
  const latestJournal={id:'journal-latest-save',text:'Later rapid Study Hub save'};
  const supersededTracker={...incrementallyRestored.state,
    topics:[...incrementallyRestored.state.topics,supersededTopic]};
  const latestTracker={...supersededTracker,
    topics:[...supersededTracker.topics,latestTopic]};
  const supersededFeatures={...incrementallyRestored.featureState,
    journal:[...incrementallyRestored.featureState.journal,supersededJournal]};
  const latestFeatures={...supersededFeatures,
    journal:[...supersededFeatures.journal,latestJournal]};
  const trackerRootFor=workspace=>{
    const root={...workspace};
    for(const collection of ['streams','subjects','topics','history','exams'])delete root[collection];
    return root;
  };
  const featureRootFor=workspace=>{
    const root={...workspace};
    for(const collection of ['journal','papers','goals','studyLogs'])delete root[collection];
    return root;
  };
  await loaded.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(supersededTracker)},
    {key:'recall.study.features.v1',value:JSON.stringify(supersededFeatures)},
    {key:ownerEntityRevisionKey,value:'superseded-fixture'}
  ]);
  let releaseEarlierDurability;
  const earlierDurability=new Promise(resolve=>{releaseEarlierDurability=resolve;});
  const supersededSync=loaded.api.syncWorkspaceEntities('entity-owner-a',[
    {collection:'topics',id:supersededTopic.id,operation:'put',position:null,value:supersededTopic},
    {collection:'journal',id:supersededJournal.id,operation:'put',position:null,value:supersededJournal}
  ],{
    trackerRoot:trackerRootFor(supersededTracker),featureRoot:featureRootFor(supersededFeatures),
    trackerSnapshotJson:JSON.stringify(supersededTracker),featureSnapshotJson:JSON.stringify(supersededFeatures),
    durablePromise:earlierDurability
  });
  // Let the serialized entity task begin and pause at its explicit durability gate.
  await new Promise(resolve=>setImmediate(resolve));
  await loaded.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(latestTracker)},
    {key:'recall.study.features.v1',value:JSON.stringify(latestFeatures)},
    {key:ownerEntityRevisionKey,value:'latest-fixture'}
  ]);
  const latestDurability=loaded.api.flush();
  const latestSync=loaded.api.syncWorkspaceEntities('entity-owner-a',[
    {collection:'topics',id:latestTopic.id,operation:'put',position:null,value:latestTopic},
    {collection:'journal',id:latestJournal.id,operation:'put',position:null,value:latestJournal}
  ],{
    trackerRoot:trackerRootFor(latestTracker),featureRoot:featureRootFor(latestFeatures),
    trackerSnapshotJson:JSON.stringify(latestTracker),featureSnapshotJson:JSON.stringify(latestFeatures),
    durablePromise:latestDurability
  });
  releaseEarlierDurability();
  const [supersededResult,latestResult]=await Promise.all([supersededSync,latestSync]);
  assert.equal(supersededResult.mode,'superseded',
    'an older entity delta must be rejected when either compatibility snapshot has advanced');
  assert.equal(latestResult.mode,'snapshot-backfill',
    'the next queued task must rebuild a stale projection from the latest complete snapshot');
  const afterRapidSaves=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.ok(afterRapidSaves.state.topics.some(row=>row.id===supersededTopic.id)&&
    afterRapidSaves.state.topics.some(row=>row.id===latestTopic.id),
    'the rebuilt projection must include both records from the latest compatibility snapshot');
  assert.ok(afterRapidSaves.featureState.journal.some(row=>row.id===supersededJournal.id)&&
    afterRapidSaves.featureState.journal.some(row=>row.id===latestJournal.id),
    'the rebuilt projection must include both Study Hub changes after overlapping saves');

  // Unrelated durable writes must not advance the workspace-specific version or
  // force a large entity replacement on the next ordinary startup save.
  const workspaceBeforeUnrelated=await loaded.api.getWorkspace('entity-owner-a');
  assert.ok(Number.isSafeInteger(workspaceBeforeUnrelated.workspaceRevision),
    'durable compatibility snapshots must expose a workspace-only revision');
  await loaded.api.commitLocalStorageEntries([
    {key:'nexus.test.unrelated-preference',value:'changed'}
  ]);
  await loaded.api.flush();
  const workspaceAfterUnrelated=await loaded.api.getWorkspace('entity-owner-a');
  assert.equal(workspaceAfterUnrelated.workspaceRevision,workspaceBeforeUnrelated.workspaceRevision,
    'queue or preference writes must not advance the tracker/Study Hub workspace revision');
  const unchangedAfterUnrelated=await loaded.api.syncWorkspaceEntities('entity-owner-a',[],{
    trackerSnapshotJson:JSON.stringify(latestTracker),featureSnapshotJson:JSON.stringify(latestFeatures)
  });
  assert.equal(unchangedAfterUnrelated.mode,'unchanged',
    'unrelated IndexedDB writes must not make a current entity projection look stale');

  // A metadata-only save must update the two entity roots incrementally without
  // advancing the record-mutation marker or rebuilding every entity row.
  const metadataOnlyTracker={...latestTracker,
    settings:{...latestTracker.settings,theme:'dark'}};
  await loaded.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(metadataOnlyTracker)},
    {key:'recall.study.features.v1',value:JSON.stringify(latestFeatures)}
  ]);
  await loaded.api.flush();
  const workspaceAfterMetadata=await loaded.api.getWorkspace('entity-owner-a');
  assert.equal(workspaceAfterMetadata.workspaceRevision,workspaceAfterUnrelated.workspaceRevision,
    'metadata-only saves must not advance the record-mutation revision');
  const metadataOnlySync=await loaded.api.syncWorkspaceEntities('entity-owner-a',[],{
    trackerRoot:trackerRootFor(metadataOnlyTracker),featureRoot:featureRootFor(latestFeatures),
    trackerSnapshotJson:JSON.stringify(metadataOnlyTracker),featureSnapshotJson:JSON.stringify(latestFeatures)
  });
  assert.equal(metadataOnlySync.mode,'incremental',
    'metadata-only startup saves must update roots without triggering a full generation replacement');
  const metadataOnlyRead=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.equal(metadataOnlyRead.state.settings.theme,'dark',
    'metadata-only tracker settings must be reflected in the entity metadata root');

  // Metadata-root updates are also real Delta operations. Their assertions
  // are complete here; explicitly acknowledge this synthetic fixture group before
  // exercising a separate full-snapshot revision-gap rebuild.
  const metadataFixtureOutbox=await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10000);
  const metadataFixtureThrough=metadataFixtureOutbox.reduce((maximum,row)=>
    Math.max(maximum,Number(row&&row.sequence)||0),0);
  if(metadataFixtureThrough>0){
    assert.equal(await loaded.api.acknowledgeWorkspaceEntityOutbox('entity-owner-a',metadataFixtureThrough),
      metadataFixtureOutbox.length,
      'the metadata-only fixture must explicitly clear its tested synthetic operation');
  }
  assert.equal((await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10000)).length,0,
    'the revision-gap backfill fixture must begin without pending metadata operations');

  // If multiple compatibility commits occur before the entity sync runs, the
  // latest delta alone is not a complete change set. Rebuild from the latest
  // snapshot instead of trying to append it to an older generation.
  const gapBase=metadataOnlyRead;
  const gapTopicFirst={id:'topic-revision-gap-first',subjectId:'subject-1',name:'First missed revision'};
  const gapTopicSecond={id:'topic-revision-gap-second',subjectId:'subject-1',name:'Second missed revision'};
  const gapJournal={id:'journal-revision-gap',text:'Study Hub change in first missed revision'};
  const gapPaper={id:'paper-revision-gap',name:'Study Hub change in second missed revision'};
  const gapTrackerFirst={...gapBase.state,topics:[...gapBase.state.topics,gapTopicFirst]};
  const gapFeaturesFirst={...gapBase.featureState,journal:[...gapBase.featureState.journal,gapJournal]};
  const gapTrackerSecond={...gapTrackerFirst,topics:[...gapTrackerFirst.topics,gapTopicSecond]};
  const gapFeaturesSecond={...gapFeaturesFirst,papers:[...gapFeaturesFirst.papers,gapPaper]};
  await loaded.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(gapTrackerFirst)},
    {key:'recall.study.features.v1',value:JSON.stringify(gapFeaturesFirst)},
    {key:ownerEntityRevisionKey,value:'revision-gap-first'}
  ]);
  await loaded.api.flush();
  await loaded.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(gapTrackerSecond)},
    {key:'recall.study.features.v1',value:JSON.stringify(gapFeaturesSecond)},
    {key:ownerEntityRevisionKey,value:'revision-gap-second'}
  ]);
  await loaded.api.flush();
  const revisionGapSync=await loaded.api.syncWorkspaceEntities('entity-owner-a',[
    {collection:'topics',id:gapTopicSecond.id,operation:'put',position:null,value:gapTopicSecond}
  ],{
    trackerRoot:trackerRootFor(gapTrackerSecond),featureRoot:featureRootFor(gapFeaturesSecond),
    trackerSnapshotJson:JSON.stringify(gapTrackerSecond),featureSnapshotJson:JSON.stringify(gapFeaturesSecond)
  });
  assert.equal(revisionGapSync.mode,'snapshot-backfill',
    'a non-empty latest delta must not conceal multiple missed workspace revisions');
  const revisionGapRead=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.ok(revisionGapRead.state.topics.some(row=>row.id===gapTopicFirst.id)&&
    revisionGapRead.state.topics.some(row=>row.id===gapTopicSecond.id),
    'snapshot backfill must retain tracker records from every missed revision');
  assert.ok(revisionGapRead.featureState.journal.some(row=>row.id===gapJournal.id)&&
    revisionGapRead.featureState.papers.some(row=>row.id===gapPaper.id),
    'snapshot backfill must retain Study Hub records from every missed revision');

  // The next page-close fixture isolates a missed entity sync with no pending
  // operation group. The pending-outbox replacement guard is exercised above,
  // where the exact owner-bound group is retained and checked after rejection.

  // The earlier incremental tests deliberately created local-only operations.
// They are synthetic fixture data, so acknowledge them explicitly after their
// preservation/merge assertions and before this independent missed-startup-sync
// scenario. This avoids asking a normal projection rebuild to discard live outbox.
const fixtureOutboxRows=await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10000);
const fixtureOutboxThrough=fixtureOutboxRows.reduce((maximum,row)=>
  Math.max(maximum,Number(row&&row.sequence)||0),0);
if(fixtureOutboxThrough>0){
  assert.equal(await loaded.api.acknowledgeWorkspaceEntityOutbox('entity-owner-a',fixtureOutboxThrough),
    fixtureOutboxRows.length,
    'the isolated fixture must explicitly clear its synthetic operations after their assertions');
}
assert.equal((await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10000)).length,0,
  'the independent missed-sync fixture must begin without pending outbox operations');

// Simulate closing the page after its durable compatibility snapshots commit,
  // but before syncWorkspaceEntities is called. On the next launch, an empty
  // startup delta must detect the version gap and rebuild from the snapshots.
  const missedSyncTopic={id:'topic-missed-entity-sync',subjectId:'subject-1',name:'Committed before page close'};
  const missedSyncTracker={...latestTracker,topics:[...latestTracker.topics,missedSyncTopic]};
  const missedSyncFeatures={...latestFeatures};
  await loaded.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(missedSyncTracker)},
    {key:'recall.study.features.v1',value:JSON.stringify(missedSyncFeatures)},
    {key:ownerEntityRevisionKey,value:'missed-sync-fixture'}
  ]);
  await loaded.api.flush();
  const durableAfterMissedSync=await loaded.api.getWorkspace('entity-owner-a');
  assert.ok(durableAfterMissedSync.workspaceRevision>workspaceAfterUnrelated.workspaceRevision,
    'a changed tracker/Study Hub snapshot must advance the workspace-only revision');
  assert.equal((await loaded.api.readWorkspaceEntityOutbox('entity-owner-a',0,10)).length,0,
    'stale entity outbox rows must not be exposed after a newer compatibility snapshot commits');
  assert.equal(await loaded.api.acknowledgeWorkspaceEntityOutbox('entity-owner-a',100),0,
    'stale entity outbox rows must not be acknowledged against a newer compatibility snapshot');
  assert.equal(await loaded.api.readWorkspaceEntities('entity-owner-a'),null,
    'entity hydration must reject the prior generation while a newer compatibility snapshot is waiting for projection backfill');
  const outboxRowsBeforeStaleWrite=[...idb.databases.get('nexus-workspace-v1').stores.get('outbox').values()]
    .filter(row=>row&&row.ownerId==='entity-owner-a').length;
  await assert.rejects(loaded.api.writeWorkspaceEntityChanges('entity-owner-a',[
    {collection:'topics',id:'topic-stale-after-snapshot',operation:'put',position:null,
      value:{id:'topic-stale-after-snapshot',subjectId:'subject-1',name:'Must not enter stale generation'}}
  ],{operationId:'stale-write-after-snapshot-replacement'}),/aborted/i,
    'direct entity writers must reject changes after the compatibility snapshot revision has advanced');
  const outboxRowsAfterStaleWrite=[...idb.databases.get('nexus-workspace-v1').stores.get('outbox').values()]
    .filter(row=>row&&row.ownerId==='entity-owner-a').length;
  assert.equal(outboxRowsAfterStaleWrite,outboxRowsBeforeStaleWrite,
    'a stale direct entity write must not append any outbox rows');
  const recoveredMissedSync=await loaded.api.syncWorkspaceEntities('entity-owner-a',[],{
    trackerRoot:trackerRootFor(missedSyncTracker),featureRoot:featureRootFor(missedSyncFeatures),
    trackerSnapshotJson:JSON.stringify(missedSyncTracker),featureSnapshotJson:JSON.stringify(missedSyncFeatures)
  });
  assert.equal(recoveredMissedSync.mode,'snapshot-backfill',
    'startup must replace a stale projection when the prior page closed before its entity delta');
  const recoveredAfterClose=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.ok(recoveredAfterClose.state.topics.some(row=>row.id===missedSyncTopic.id),
    'the entity projection must recover records committed before a page close even when startup delta is empty');

  // A best-effort cleanup interruption can leave an old generation's marker behind.
  // Reusing that operation ID after snapshot backfill must apply the new change.
  const reusedOperationId='entity-op-superseded-by-rebuild';
  const ownerOutboxPrefix='workspace-entity-change:'+encodeURIComponent('entity-owner-a')+':';
  const staleMarkerKey=ownerOutboxPrefix+'op:'+encodeURIComponent(reusedOperationId);
  const staleMarkerSequenceKey=ownerOutboxPrefix+'opseq:'+
    String(staleGenerationOperation.lastSequence).padStart(16,'0')+':'+encodeURIComponent(reusedOperationId);
  const outboxStoreBeforeReuse=idb.databases.get('nexus-workspace-v1').stores.get('outbox');
  outboxStoreBeforeReuse.set(staleMarkerKey,{
    key:staleMarkerKey,ownerId:'entity-owner-a',generation:afterChanges.generation,
    kind:'operation-marker',operationId:reusedOperationId,
    firstSequence:staleGenerationOperation.firstSequence,lastSequence:staleGenerationOperation.lastSequence,
    count:1,createdAt:new Date().toISOString()
  });
  outboxStoreBeforeReuse.set(staleMarkerSequenceKey,{
    key:staleMarkerSequenceKey,ownerId:'entity-owner-a',generation:afterChanges.generation,
    kind:'operation-marker-sequence',operationId:reusedOperationId,
    lastSequence:staleGenerationOperation.lastSequence,createdAt:new Date().toISOString()
  });
  const reusedOperation=await loaded.api.writeWorkspaceEntityChanges('entity-owner-a',[
    {collection:'topics',id:'topic-reused-after-generation',operation:'put',position:null,
      value:{id:'topic-reused-after-generation',subjectId:'subject-1',name:'New generation operation'}}
  ],{operationId:reusedOperationId});
  assert.equal(reusedOperation.replayed,false,
    'an old-generation marker must not suppress a new operation that reuses its ID');
  const afterReusedOperation=await loaded.api.readWorkspaceEntities('entity-owner-a');
  assert.equal(afterReusedOperation.generation,recoveredAfterClose.generation,
    'the reused operation must update only the active entity generation');
  assert.ok(afterReusedOperation.state.topics.some(row=>row.id==='topic-reused-after-generation'),
    'the new generation must contain the newly submitted record');
  const outboxStoreAfterReuse=idb.databases.get('nexus-workspace-v1').stores.get('outbox');
  const currentReusedMarker=outboxStoreAfterReuse.get(staleMarkerKey);
  assert.equal(currentReusedMarker.generation,recoveredAfterClose.generation,
    'the idempotency marker must be replaced with the active generation');
  assert.equal(currentReusedMarker.lastSequence,reusedOperation.lastSequence,
    'the replacement marker must point at the newly committed sequence');
  assert.equal(outboxStoreAfterReuse.has(staleMarkerSequenceKey),false,
    'the old generation sequence index must be removed when its marker is replaced');

  assert.ok(idb.rangeQueries.some(query=>query.store==='workspaces'&&
    query.lower.startsWith('workspace-entity:entity-owner-a:')),
    'entity hydration and generation cleanup must use owner/generation key ranges');
  assert.ok(idb.rangeQueries.some(query=>query.store==='outbox'&&
    query.lower.startsWith('workspace-entity-change:entity-owner-a:')),
    'outbox reads and acknowledgements must use a bounded per-owner key range');

  assert.equal(loaded.api.getStatus().enabled,true,
    'entity operations must not replace or disable the existing snapshot-backed storage path');
}

// Snapshot replacement is used by hosted Delta recovery with a null change list.
// It must backfill successfully, and unrelated queue writes during a large rebuild
// must not invalidate the workspace-specific source revision.
{
  const owner='entity-projection-rebuild-owner';
  const trackerState={
    schema:3,
    streams:[{id:'projection-stream',name:'Commerce'}],
    subjects:[{id:'projection-subject',streamId:'projection-stream',name:'Accounting'}],
    topics:Array.from({length:8200},(_,index)=>({
      id:'projection-topic-'+index,subjectId:'projection-subject',name:'Projection topic '+index
    })),
    history:[],exams:[],settings:{theme:'dark'}
  };
  const featureState={
    version:1,journal:[{id:'projection-journal',text:'Projection backfill regression'}],
    papers:[],goals:[],studyLogs:[],selectedTopicIds:[]
  };
  const trackerJson=JSON.stringify(trackerState),featureJson=JSON.stringify(featureState);
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',trackerJson],
    ['recall.study.features.v1',featureJson],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB();
  const loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true,
    'the hosted projection-rebuild fixture must initialize durable IndexedDB');

  // This is the exact call shape used by cloud-sync.js for an absent or stale
  // projection. The null argument requests a complete replacement, not a delta.
  const firstBackfill=await loaded.api.syncWorkspaceEntities(owner,null,{replace:true});
  assert.equal(firstBackfill.mode,'snapshot-backfill',
    'a null change list with replace:true must perform a complete entity backfill');
  const firstWorkspace=await loaded.api.readWorkspaceEntities(owner);
  assert.ok(firstWorkspace,'the null-triggered backfill must publish a readable generation');
  assert.equal(firstWorkspace.state.topics.length,8200);
  assert.equal(firstWorkspace.featureState.journal.length,1);
  assert.equal((await loaded.api.readWorkspaceEntityOutbox(owner,0,20)).length,0,
    'a snapshot projection rebuild must not manufacture incremental outbox operations');

  // The database-wide revision also advances for unrelated managed preferences.
  // Such a write must not abort a projection whose workspace snapshot is unchanged.
  let unrelatedWriteCommitted=false;
  const originalScheduler=loaded.context.window.setTimeout;
  loaded.context.window.setTimeout=(callback,delay)=>{
    return originalScheduler(async()=>{
      if(!unrelatedWriteCommitted){
        unrelatedWriteCommitted=true;
        await loaded.api.commitLocalStorageEntries([{
          key:'nexus.test.unrelated-during-projection-rebuild',value:'committed'
        }]);
        await loaded.api.flush();
      }
      callback();
    },delay);
  };
  let replacement;
  try{
    replacement=await loaded.api.syncWorkspaceEntities(owner,null,{replace:true});
  }finally{
    loaded.context.window.setTimeout=originalScheduler;
  }
  assert.equal(unrelatedWriteCommitted,true,
    'the test must commit an unrelated IndexedDB write while replacement rows are being staged');
  assert.equal(replacement.mode,'snapshot-backfill',
    'unrelated queue/preferences writes must not invalidate a complete workspace projection rebuild');
  const rebuiltWorkspace=await loaded.api.readWorkspaceEntities(owner);
  assert.ok(rebuiltWorkspace,'the replacement generation must remain readable after the unrelated write');
  assert.notEqual(rebuiltWorkspace.generation,firstWorkspace.generation,
    'replace:true must publish a new complete generation rather than silently keeping the old one');
  assert.equal(rebuiltWorkspace.state.topics.length,8200);
  assert.equal(rebuiltWorkspace.featureState.journal[0].id,'projection-journal');
  assert.equal((await loaded.api.readWorkspaceEntityOutbox(owner,0,20)).length,0);

  // A real workspace edit during a rebuild must abort publication of that stale
  // candidate, retain the prior active generation in the manifest, and allow a
  // later retry to build from the newer committed compatibility snapshot.
  const manifestKey='workspace-entities:'+encodeURIComponent(owner);
  const metaStore=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta');
  const markerKey=loaded.api.getWorkspaceEntityRevisionKey(owner);
  const raceBaseTracker={
    ...trackerState,
    topics:trackerState.topics.concat(Array.from({length:1800},(_,index)=>({
      id:'projection-race-base-topic-'+index,subjectId:'projection-subject',
      name:'Projection race base topic '+index
    })))
  };
  await loaded.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(raceBaseTracker)},
    {key:'recall.study.features.v1',value:featureJson},
    {key:markerKey,value:'projection-race-base'}
  ]);
  await loaded.api.flush();
  const raceBaseBuild=await loaded.api.syncWorkspaceEntities(owner,null,{replace:true});
  assert.equal(raceBaseBuild.mode,'snapshot-backfill',
    'the multi-batch race fixture must start from a valid active projection');
  const activeBeforeRace=metaStore.get(manifestKey);
  const changedTopic={id:'projection-topic-added-during-rebuild',
    subjectId:'projection-subject',name:'Committed during projection rebuild'};
  const changedTracker={...raceBaseTracker,topics:[...raceBaseTracker.topics,changedTopic]};
  let workspaceChangeCommitted=false;
  const schedulerBeforeWorkspaceRace=loaded.context.window.setTimeout;
  loaded.context.window.setTimeout=(callback,delay)=>{
    return schedulerBeforeWorkspaceRace(async()=>{
      if(!workspaceChangeCommitted){
        workspaceChangeCommitted=true;
        await loaded.api.commitLocalStorageEntries([
          {key:'recall.study.tracker.v1',value:JSON.stringify(changedTracker)},
          {key:'recall.study.features.v1',value:featureJson},
          {key:markerKey,value:'workspace-change-during-projection-rebuild'}
        ]);
        await loaded.api.flush();
      }
      callback();
    },delay);
  };
  let interruptedRebuildError=null;
  try{
    await loaded.api.syncWorkspaceEntities(owner,null,{replace:true});
  }catch(error){
    interruptedRebuildError=error;
  }finally{
    loaded.context.window.setTimeout=schedulerBeforeWorkspaceRace;
  }
  assert.equal(workspaceChangeCommitted,true,
    'the test must commit a real workspace update while replacement rows are being written');
  assert.ok(interruptedRebuildError,
    'a replacement built from a superseded compatibility snapshot must not be published');
  assert.equal(interruptedRebuildError.nexusEntityProjectionFailureReason,'source-snapshot-changed',
    'a superseded rebuild must retain its safe source-change failure classification');
  const manifestAfterRace=metaStore.get(manifestKey);
  assert.equal(manifestAfterRace.status,'ready',
    'the prior manifest must remain ready after a superseded replacement is aborted');
  assert.equal(manifestAfterRace.activeGeneration,activeBeforeRace.activeGeneration,
    'a superseded replacement must not replace the previously active generation');
  assert.equal(manifestAfterRace.pendingGeneration,null,
    'an interrupted replacement must clear only its own pending generation');
  assert.equal(await loaded.api.readWorkspaceEntities(owner),null,
    'a stale projection must remain unavailable until a fresh generation matches the new workspace revision');

  const retryAfterWorkspaceChange=await loaded.api.syncWorkspaceEntities(owner,null,{replace:true});
  assert.equal(retryAfterWorkspaceChange.mode,'snapshot-backfill',
    'a retry must rebuild from the latest committed compatibility snapshot');
  const finalWorkspace=await loaded.api.readWorkspaceEntities(owner);
  assert.ok(finalWorkspace,'the retry must publish a verified entity generation');
  assert.equal(finalWorkspace.state.topics.length,10001);
  assert.equal(finalWorkspace.state.topics.at(-1).id,changedTopic.id);
}

// Permanent account deletion must remove only the selected owner's entity rows,
// outbox operations and publication metadata. It must not touch another account.
{
  const ownerA='entity-delete-owner-a',ownerB='entity-delete-owner-b';
  const workspaceFor=(suffix)=>({
    state:{
      schema:3,
      streams:[{id:'stream-'+suffix,name:'Stream '+suffix}],
      subjects:[{id:'subject-'+suffix,streamId:'stream-'+suffix,name:'Subject '+suffix}],
      topics:[{id:'topic-'+suffix,subjectId:'subject-'+suffix,name:'Topic '+suffix}],
      history:[],exams:[],settings:{}
    },
    features:{version:1,journal:[{id:'journal-'+suffix,subjectId:'subject-'+suffix,text:suffix}],
      papers:[],goals:[],studyLogs:[],selectedTopicIds:[]}
  });
  const dataA=workspaceFor('A'),dataB=workspaceFor('B');
  // Force cleanup across multiple 400-row pages rather than exercising only a small fixture.
  dataA.state.topics=Array.from({length:1002},(_,index)=>({
    id:'topic-A-'+index,subjectId:'subject-A',name:'Topic A '+index
  }));
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(dataA.state)],
    ['recall.study.features.v1',JSON.stringify(dataA.features)],
    ['nexus.cloud.last-user-id',ownerA]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true,'entity deletion fixture must initialize IndexedDB');
  const db=idb.databases.get('nexus-workspace-v1');
  const maps=()=>({
    workspaces:db.stores.get('workspaces'),
    outbox:db.stores.get('outbox'),
    migrationMeta:db.stores.get('migrationMeta')
  });
  const keysFor=(map,prefix)=>[...map.keys()].filter(key=>String(key).startsWith(prefix));
  const entityPrefix=owner=>'workspace-entity:'+encodeURIComponent(owner)+':';
  const outboxPrefix=owner=>'workspace-entity-change:'+encodeURIComponent(owner)+':';
  const manifestKey=owner=>'workspace-entities:'+encodeURIComponent(owner);
  const sequenceKey=owner=>'workspace-entity-sequence:'+encodeURIComponent(owner);
  const buildOwner=async(owner,data,extraId)=>{
    await loaded.api.migrateWorkspaceEntities(owner,data.state,data.features,
      {expectedRevision:loaded.api.getStatus().revision});
    await loaded.api.writeWorkspaceEntityChanges(owner,[{
      collection:'topics',id:extraId,operation:'put',position:null,
      value:{id:extraId,subjectId:data.state.subjects[0].id,name:'Outbox topic '+owner}
    }],{operationId:'delete-fixture-'+owner});
  };

  await buildOwner(ownerA,dataA,'outbox-topic-A');
  const ownerAInitial={
    entities:keysFor(maps().workspaces,entityPrefix(ownerA)).length,
    outbox:keysFor(maps().outbox,outboxPrefix(ownerA)).length
  };
  assert.ok(ownerAInitial.entities>0,'account A must have entity rows before deletion');
  assert.ok(ownerAInitial.outbox>=3,'account A must have queued delta and idempotency metadata before deletion');

  await loaded.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(dataB.state)},
    {key:'recall.study.features.v1',value:JSON.stringify(dataB.features)},
    {key:'nexus.cloud.last-user-id',value:ownerB}
  ]);
  await loaded.api.flush();
  await buildOwner(ownerB,dataB,'outbox-topic-B');
  const ownerBInitial={
    entities:keysFor(maps().workspaces,entityPrefix(ownerB)).length,
    outbox:keysFor(maps().outbox,outboxPrefix(ownerB)).length
  };
  assert.ok(ownerBInitial.entities>0&&ownerBInitial.outbox>=3,
    'account B must have independent entity rows and outbox operations');

  await assert.rejects(
    loaded.api.deleteWorkspaceEntities(ownerA),
    /active account does not match/,
    'a signed-in account B must not be able to purge account A entity storage'
  );
  assert.equal(keysFor(maps().workspaces,entityPrefix(ownerA)).length,ownerAInitial.entities,
    'wrong-owner cleanup must leave account A entity rows untouched');
  assert.equal(keysFor(maps().outbox,outboxPrefix(ownerA)).length,ownerAInitial.outbox,
    'wrong-owner cleanup must leave account A outbox operations untouched');
  assert.equal((await loaded.api.readWorkspaceEntities(ownerB)).state.topics[0].id,'topic-B',
    'wrong-owner cleanup must leave account B hydration intact');

  await loaded.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(dataA.state)},
    {key:'recall.study.features.v1',value:JSON.stringify(dataA.features)},
    {key:'nexus.cloud.last-user-id',value:ownerA}
  ]);
  await loaded.api.flush();
  const cleanupQueryStart=idb.rangeQueries.length;
  const purged=await loaded.api.deleteWorkspaceEntities(ownerA);
  const cleanupQueries=idb.rangeQueries.slice(cleanupQueryStart).filter(query=>
    query.lower&&(query.lower.startsWith(entityPrefix(ownerA))||query.lower.startsWith(outboxPrefix(ownerA))));
  assert.ok(cleanupQueries.filter(query=>query.store==='workspaces').length>=3,
    'large owner cleanup must traverse the workspace entity prefix through multiple bounded pages');
  assert.ok(cleanupQueries.every(query=>query.count===400),
    'every account-deletion cleanup page must cap materialized IndexedDB rows at 400');
  assert.equal(purged.ownerId,ownerA);
  assert.equal(purged.entityRowsRemoved,ownerAInitial.entities,
    'the selected account entity rows must be removed in full');
  assert.equal(purged.outboxRowsRemoved,ownerAInitial.outbox,
    'the selected account change and idempotency rows must be removed in full');
  assert.equal(keysFor(maps().workspaces,entityPrefix(ownerA)).length,0);
  assert.equal(keysFor(maps().outbox,outboxPrefix(ownerA)).length,0);
  assert.equal(maps().migrationMeta.has(manifestKey(ownerA)),false,
    'the deleted owner manifest must be removed');
  assert.equal(maps().migrationMeta.has(sequenceKey(ownerA)),false,
    'the deleted owner sequence must be removed');
  assert.equal(maps().workspaces.has('user:'+ownerA),true,
    'entity purge must not broaden into compatibility snapshot deletion; the queue cleanup owns that step');
  await assert.rejects(
    loaded.api.writeWorkspaceEntityChanges(ownerA,[{
      collection:'topics',id:'late-write',operation:'put',position:null,value:{id:'late-write'}
    }]),
    /permanently deleted/,
    'the deleted owner must not be able to recreate entity rows in the same app session'
  );

  await loaded.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(dataB.state)},
    {key:'recall.study.features.v1',value:JSON.stringify(dataB.features)},
    {key:'nexus.cloud.last-user-id',value:ownerB}
  ]);
  await loaded.api.flush();
  const survivingB=await loaded.api.readWorkspaceEntities(ownerB);
  assert.equal(survivingB.state.topics[0].id,'topic-B',
    'deleting account A must preserve account B entity records');
  assert.equal(keysFor(maps().workspaces,entityPrefix(ownerB)).length,ownerBInitial.entities,
    'account B entity row count must remain unchanged after account A deletion');
  assert.equal(keysFor(maps().outbox,outboxPrefix(ownerB)).length,ownerBInitial.outbox,
    'account B outbox row count must remain unchanged after account A deletion');
}

// The app opts into entity-first hydration. Existing workspace snapshots are
// backfilled once, subsequent entity changes survive restart, and metadata-only
// preferences are persisted into the entity roots without advancing record revision.
{
  const owner='entity-hydration-owner';
  const trackerState={
    schema:3,
    streams:[{id:'hydrate-stream',name:'Commerce'}],
    subjects:[{id:'hydrate-subject',name:'Accounting',streamId:'hydrate-stream'}],
    topics:[{id:'hydrate-topic',subjectId:'hydrate-subject',name:'Original title'}],
    history:[{id:'hydrate-review',topicId:'hydrate-topic',rating:4}],
    exams:[],
    settings:{theme:'dark',dailyGoal:90}
  };
  const featureState={
    version:1,
    settings:{dailyMinutes:90,sessionMinutes:25},
    journal:[{id:'hydrate-journal',text:'Original note'}],
    papers:[],goals:[],studyLogs:[],selectedTopicIds:[]
  };
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(trackerState)],
    ['recall.study.features.v1',JSON.stringify(featureState)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB();
  const first=loadApi(makeWindow(native,idb));
  assert.equal(await first.api.bootstrap({hydrateEntities:true}),true,
    'entity-first app bootstrap must preserve the normal durable-storage startup');
  assert.equal(first.api.getStatus().entityHydrationMode,'entity-store',
    'first account startup must backfill and then hydrate a verified entity generation');
  const initial=await first.api.readWorkspaceEntities(owner);
  assert.ok(initial&&initial.generation,'the first startup must publish a complete owner-bound entity generation');
  assert.equal(initial.state.topics[0].name,'Original title');
  const originalWorkspace=await first.api.getWorkspace(owner);
  const workspaceRevision=originalWorkspace.workspaceRevision;
  assert.equal(await first.api.isWorkspaceSnapshotCurrent(owner,
    JSON.stringify(originalWorkspace.state),JSON.stringify(originalWorkspace.featureState)),true,
    'an exact target-owner compatibility snapshot must be recognized without parsing it');
  assert.equal(await first.api.isWorkspaceSnapshotCurrent(owner,
    JSON.stringify({...originalWorkspace.state,settings:{theme:'changed'}}),
    JSON.stringify(originalWorkspace.featureState)),false,
    'a changed target-owner snapshot must not suppress its workspace revision marker');
  const initialReadiness=await first.api.getWorkspaceEntityProjectionReadiness(owner);
  assert.equal(initialReadiness.ready,true,
    'a complete owner-matched projection at the durable workspace revision must be reusable');
  assert.equal(initialReadiness.ownerId,owner);
  assert.equal(initialReadiness.generation,initial.generation,
    'readiness must identify the already-published generation without rebuilding it');
  assert.equal(initialReadiness.workspaceRevision,workspaceRevision);

  // A stale manifest must fail closed, and restoring its exact revision must make
  // the same active generation reusable again without scanning/materializing rows.
  const manifestStore=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta');
  const manifestKey='workspace-entities:'+encodeURIComponent(owner);
  const savedManifest=clone(manifestStore.get(manifestKey));
  manifestStore.set(manifestKey,{...savedManifest,sourceWorkspaceRevision:workspaceRevision+1});
  const staleReadiness=await first.api.getWorkspaceEntityProjectionReadiness(owner);
  assert.equal(staleReadiness.ready,false,
    'a projection whose source revision differs from the durable workspace must never be reused');
  assert.equal(staleReadiness.reason,'stale-workspace-revision');
  manifestStore.set(manifestKey,savedManifest);
  assert.equal((await first.api.getWorkspaceEntityProjectionReadiness(owner)).ready,true,
    'the unchanged active generation must remain reusable after its valid manifest is restored');

  await first.api.writeWorkspaceEntityChanges(owner,[{
    collection:'topics',id:'hydrate-topic',operation:'put',position:0,
    value:{...initial.state.topics[0],name:'Entity-authoritative title'}
  }],{operationId:'entity-hydration-topic-edit'});
  const trackerRoot={...initial.state};
  for(const key of ['streams','subjects','topics','history','exams'])delete trackerRoot[key];
  trackerRoot.settings={...trackerRoot.settings,theme:'light'};
  const featureRoot={...initial.featureState};
  for(const key of ['journal','papers','goals','studyLogs'])delete featureRoot[key];
  featureRoot.settings={...featureRoot.settings,dailyMinutes:120};
  const syncResult=await first.api.syncWorkspaceEntities(owner,[],{
    trackerRoot,featureRoot,
    trackerSnapshotJson:JSON.stringify(originalWorkspace.state),
    featureSnapshotJson:JSON.stringify(originalWorkspace.featureState)
  });
  assert.equal(syncResult.mode,'incremental',
    'metadata-only changes must update the entity roots without rebuilding the generation');
  const afterFirst=await first.api.readWorkspaceEntities(owner);
  assert.equal(afterFirst.state.settings.theme,'light',
    'metadata-only tracker preferences must be reflected in the entity root');
  assert.equal(afterFirst.featureState.settings.dailyMinutes,120,
    'metadata-only Study Hub preferences must be reflected in the entity root');
  assert.equal(afterFirst.state.topics[0].name,'Entity-authoritative title');
  assert.equal((await first.api.getWorkspace(owner)).workspaceRevision,workspaceRevision,
    'metadata and entity projection writes must not fake a compatibility record revision');

  // The entity-authoritative topic and metadata edits above are synthetic
  // fixture operations. Their projection assertions are complete; acknowledge
  // them explicitly before testing an unrelated cancelled full-generation rebuild.
  const hydrationFixtureOutbox=await first.api.readWorkspaceEntityOutbox(owner,0,10000);
  assert.ok(hydrationFixtureOutbox.length>0,
    'the hydration fixture must have exercised a real pending outbox before cleanup');
  const hydrationFixtureThrough=hydrationFixtureOutbox.reduce((maximum,row)=>
    Math.max(maximum,Number(row&&row.sequence)||0),0);
  assert.ok(hydrationFixtureThrough>0);
  assert.equal(await first.api.acknowledgeWorkspaceEntityOutbox(owner,hydrationFixtureThrough),
    hydrationFixtureOutbox.length,
    'the completed hydration fixture operations must be explicitly acknowledged before replacement testing');
  assert.equal((await first.api.readWorkspaceEntityOutbox(owner,0,10000)).length,0,
    'the cancelled-rebuild fixture must begin without unrelated pending operations');

  // Aborting a large replacement after its first IndexedDB batch must leave the
  // previously published generation selected and usable.
  const generationBeforeAbort=afterFirst.generation;
  const replacementState={...afterFirst.state,topics:Array.from({length:8200},(_,index)=>({
    id:'cancel-rebuild-'+index,name:'Cancelled rebuild '+index,subjectId:'hydrate-subject'
  }))};
  const controller=new AbortController(),nativeYield=first.context.window.setTimeout;
  let projectionYields=0;
  first.context.window.setTimeout=(callback,...args)=>nativeYield(()=>{
    projectionYields++;
    if(projectionYields===1)controller.abort(new Error('projection rebuild cancelled'));
    callback();
  },...args);
  try{
    await assert.rejects(
      first.api.migrateWorkspaceEntities(owner,replacementState,afterFirst.featureState,{
        expectedRevision:first.api.getStatus().revision,signal:controller.signal
      }),
      /projection rebuild cancelled/,
      'an aborted projection replacement must report cancellation'
    );
  }finally{
    first.context.window.setTimeout=nativeYield;
  }
  assert.ok(projectionYields>=1,'the replacement must reach a cooperative batch yield before cancellation');
  const afterAbort=await first.api.readWorkspaceEntities(owner);
  assert.equal(afterAbort.generation,generationBeforeAbort,
    'an interrupted projection candidate must never replace the previously active generation');
  assert.equal(afterAbort.state.topics[0].name,'Entity-authoritative title',
    'the previously published generation must remain readable after cancellation');
  assert.equal((await first.api.getWorkspaceEntityProjectionReadiness(owner)).ready,true,
    'a cancelled replacement must leave the old current projection reusable');

  // Reproduce the precise race from the cold-restore failure: IndexedDB completes
  // a row batch, then the session is cancelled before migrateWorkspaceEntities
  // resumes after await. This must be reported as cancellation, never IDB failure.
  const postCommitController=new AbortController();
  let postCommitAbortObserved=false;
  const previousWriteCommitHook=idb.onWriteTransactionComplete;
  idb.onWriteTransactionComplete=storeNames=>{
    if(!postCommitAbortObserved&&Array.isArray(storeNames)&&
       storeNames.length===1&&storeNames[0]==='workspaces'){
      postCommitAbortObserved=true;
      postCommitController.abort(new Error('projection rebuild cancelled after committed batch'));
    }
  };
  try{
    await assert.rejects(
      first.api.migrateWorkspaceEntities(owner,replacementState,afterFirst.featureState,{
        expectedRevision:first.api.getStatus().revision,signal:postCommitController.signal
      }),
      error=>{
        assert.equal(error.code,'NEXUS_SYNC_CANCELLED',
          'an abort after a committed IndexedDB batch must retain its cancellation code');
        assert.equal(error.nexusEntityProjectionFailureStage,'generate-rows',
          'a committed batch followed by cancellation must advance beyond the row-write stage');
        assert.equal(error.nexusEntityProjectionFailureReason,'cancelled',
          'post-commit cancellation must not be classified as an IndexedDB write failure');
        assert.notEqual(error.nexusEntityProjectionFailureReason,'indexeddb-write-failed');
        assert.equal(error.nexusEntityProjectionFailureStore,null,
          'cancellation must not carry a synthetic failed-transaction store attribution');
        return true;
      },
      'post-commit cancellation must remain distinguishable from a failed IndexedDB transaction'
    );
  }finally{
    idb.onWriteTransactionComplete=previousWriteCommitHook;
  }
  assert.equal(postCommitAbortObserved,true,
    'the regression must cancel from the successful IndexedDB transaction-complete callback');
  const afterPostCommitAbort=await first.api.readWorkspaceEntities(owner);
  assert.equal(afterPostCommitAbort.generation,generationBeforeAbort,
    'post-commit cancellation must retain the previously active complete generation');
  assert.equal(afterPostCommitAbort.state.topics[0].name,'Entity-authoritative title',
    'the previous generation must remain readable after post-commit cancellation');
  assert.equal((await first.api.getWorkspaceEntityProjectionReadiness(owner)).ready,true,
    'post-commit cancellation must leave the previous projection ready');

  // Simulate a fresh page context. Its first IndexedDB snapshot is older than the
  // entity projection; startup must hydrate the newer entity state before modules read it.
  const second=loadApi(makeWindow(native,idb));
  assert.equal(await second.api.bootstrap({hydrateEntities:true}),true);
  assert.equal(second.api.getStatus().entityHydrationMode,'entity-store');
  const visibleTracker=JSON.parse(second.context.window.localStorage.getItem('recall.study.tracker.v1'));
  const visibleFeatures=JSON.parse(second.context.window.localStorage.getItem('recall.study.features.v1'));
  assert.equal(visibleTracker.topics[0].name,'Entity-authoritative title',
    'the application storage facade must expose entity data rather than the older compatibility snapshot');
  assert.equal(visibleTracker.settings.theme,'light');
  assert.equal(visibleFeatures.settings.dailyMinutes,120);
  const compatibility=await second.api.getWorkspace(owner);
  assert.equal(compatibility.state.topics[0].name,'Entity-authoritative title',
    'the portable/offline compatibility snapshot must be refreshed atomically from the verified entity generation');
  assert.equal(compatibility.featureState.settings.dailyMinutes,120);
  assert.equal(compatibility.workspaceRevision,workspaceRevision,
    'hydration and snapshot mirror refresh must preserve the entity source revision');
}

// Full programme-scale backfill: mirror the established stress baseline while
// verifying bounded yielding and owner/generation key-range reads.
{
  const totalTopics=77144,totalHistory=48000,totalStudyLogs=24000;
  const largeState={
    schema:3,
    streams:[{id:'large-stream',name:'Commerce'}],
    subjects:[{id:'large-subject',name:'Accounting',streamId:'large-stream'}],
    topics:Array.from({length:totalTopics},(_,index)=>({
      id:'large-topic-'+index,subjectId:'large-subject',name:'Topic '+index,
      reviewCount:index%5,intervalDays:index%30,lastRating:index%5+1,dueDate:'2026-11-12'
    })),
    history:Array.from({length:totalHistory},(_,index)=>({
      id:'large-review-'+index,topicId:'large-topic-'+(index%totalTopics),
      reviewedAt:index%2?'2026-11-09':'2026-11-10',rating:index%5+1
    })),
    exams:[],
    settings:{dailyMinutes:90}
  };
  const largeFeatures={
    version:1,journal:[],papers:[],goals:[],
    studyLogs:Array.from({length:totalStudyLogs},(_,index)=>({
      id:'large-log-'+index,date:'2026-11-10',minutes:index%120
    })),
    selectedTopicIds:[]
  };
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(largeState)],
    ['recall.study.features.v1',JSON.stringify(largeFeatures)],
    ['nexus.cloud.last-user-id','large-workspace-owner']
  ]);
  const idb=new FakeIndexedDB(),large=loadApi(makeWindow(native,idb));
  assert.equal(await large.api.bootstrap(),true,'large workspace backfill must start from durable IndexedDB');
  let cooperativeBatches=0;
  const originalScheduler=large.context.window.setTimeout;
  large.context.window.setTimeout=(callback,delay)=>originalScheduler(()=>{
    cooperativeBatches++;callback();
  },delay);
  const largePruneQueryStart=idb.rangeQueries.length;
  const migration=await large.api.migrateWorkspaceEntities('large-workspace-owner',largeState,largeFeatures,
    {expectedRevision:large.api.getStatus().revision,pruneDelayMs:0});
  assert.equal(migration.pruneScheduled,true,
    'large projection publication must defer inactive-generation cleanup from the sync critical path');
  const largePruneResult=await large.api.waitForWorkspaceEntityPrune('large-workspace-owner',migration.generation);
  assert.notEqual(largePruneResult.failed,true,
    'first-time background cleanup must finish without touching the published generation');
  const largeActivePrefix='workspace-entity:large-workspace-owner:'+encodeURIComponent(migration.generation)+':';
  const largePruneQueries=idb.rangeQueries.slice(largePruneQueryStart).filter(query=>
    query.store==='workspaces'&&query.lower&&query.lower.startsWith('workspace-entity:large-workspace-owner:'));
  assert.ok(largePruneQueries.length>=2,
    'first-time cleanup must inspect both bounded stale-generation key ranges');
  assert.ok(largePruneQueries.every(query=>query.upper<=largeActivePrefix||
    query.lower>=largeActivePrefix+'\uffff'),
    'first-time cleanup ranges must exclude every row in the active generation');
  large.context.window.setTimeout=originalScheduler;
  assert.equal(migration.counts.topics,totalTopics,'large migration must preserve every topic');
  assert.equal(migration.counts.history,totalHistory,'large migration must preserve every review-history row');
  assert.equal(migration.counts.studyLogs,totalStudyLogs,'large migration must preserve every study log');
  assert.equal(migration.rowCount,149148,'large manifest must publish exact metadata-plus-record row count');
  assert.ok(Number.isSafeInteger(migration.transactionWaitDurationMs)&&migration.transactionWaitDurationMs>=0,
    'large projection rebuild must expose cumulative IndexedDB transaction wait time');
  assert.ok(Number.isSafeInteger(migration.transactionCount)&&migration.transactionCount>0,
    'large projection rebuild must expose the number of measured IndexedDB transactions');
  assert.ok(Number.isSafeInteger(migration.keyRangeWaitDurationMs)&&migration.keyRangeWaitDurationMs>=0,
    'large projection cleanup must expose bounded key-range request wait time');
  assert.ok(Number.isSafeInteger(migration.rowGenerationDurationMs)&&migration.rowGenerationDurationMs>=0,
    'large projection rebuild must expose attributable row-generation time');
  assert.equal(migration.serializationDurationMs,null,
    'the browser-managed IndexedDB structured-clone serialization cost must not be misreported as an explicit JSON serialization phase');
  assert.equal(migration.serializationMode,'indexeddb-structured-clone-in-write-transaction',
    'projection diagnostics must state that structured-clone cost is included in IndexedDB write transactions');
  assert.ok(cooperativeBatches>=Math.ceil(migration.rowCount/8000)-1,
    'large migration must yield after each bounded 8,000-row write batch');
  assert.equal(migration.pruneRowsScanned,0,
    'first-time projection cleanup must not scan the generation it just published');
  assert.equal(migration.prunedRows,0,
    'first-time projection cleanup must leave its complete active generation untouched');
  const hydrationQueryStart=idb.rangeQueries.length;
  const restored=await large.api.readWorkspaceEntities('large-workspace-owner');
  const hydrationQueries=idb.rangeQueries.slice(hydrationQueryStart)
    .filter(query=>query.store==='workspaces'&&query.lower);
  assert.ok(hydrationQueries.length>=Math.ceil(migration.rowCount/400),
    'large entity hydration must read multiple bounded pages instead of one unbounded getAll');
  assert.ok(hydrationQueries.every(query=>query.count===400),
    'every large entity hydration request must cap materialized IndexedDB rows at 400');
  assert.ok(hydrationQueries.every(query=>query.lower.startsWith(
    'workspace-entity:large-workspace-owner:'+migration.generation+':')),
    'every hydration page must stay within the active owner/generation key range');
  assert.equal(restored.state.topics.length,totalTopics);
  assert.equal(restored.state.history.length,totalHistory);
  assert.equal(restored.featureState.studyLogs.length,totalStudyLogs);
  assert.equal(restored.state.topics[totalTopics-1].id,'large-topic-77143',
    'large hydration must preserve the final topic record');
  assert.equal(restored.state.history[totalHistory-1].id,'large-review-47999',
    'large hydration must preserve the final review-history record');
  assert.equal(restored.featureState.studyLogs[totalStudyLogs-1].id,'large-log-23999',
    'large hydration must preserve the final study-log record');
  assert.ok(idb.rangeQueries.some(query=>query.store==='workspaces'&&
    query.lower==='workspace-entity:large-workspace-owner:'+migration.generation+':'),
    'large entity hydration must query only the active owner/generation key range');

  // Apply one complete, maximum-size remote operation page to the same 77,144-topic
  // workspace. The active entity generation, manifest counts, compatibility mirror
  // and inbound cursor must commit together, without creating a local outbound group.
  const largeBaseline=await large.api.initializeWorkspaceEntityDeltaCursor(
    'large-workspace-owner',0,'large-workspace-verified-snapshot',true
  );
  assert.equal(largeBaseline.ok,true,
    'the large workspace should accept a cursor bound to its verified snapshot baseline');
  const largeRemoteDeleteChanges=Array.from({length:1000},(_,index)=>({
    ordinal:index,collection:'topics',id:'large-topic-'+index,operation:'delete'
  }));
  const largeRemoteApply=await large.api.applyWorkspaceEntityDeltaGroup(
    'large-workspace-owner',{
      revision:1,operation_id:'large-workspace-remote-delete-page',
      changes:largeRemoteDeleteChanges
    },0,1
  );
  assert.equal(largeRemoteApply.ok,true,
    'a complete 1,000-change remote page should apply to the large active generation');
  assert.equal(largeRemoteApply.applied,1000);
  assert.equal(largeRemoteApply.workspace.state.topics.length,totalTopics-1000);
  assert.equal(largeRemoteApply.workspace.state.history.length,totalHistory,
    'remote topic deletion must not remove unrelated review-history records');
  assert.equal(largeRemoteApply.workspace.featureState.studyLogs.length,totalStudyLogs,
    'remote topic deletion must not remove Study Hub study-log records');
  assert.equal(largeRemoteApply.workspace.state.topics[0].id,'large-topic-1000');
  assert.equal(largeRemoteApply.workspace.state.topics.at(-1).id,'large-topic-77143');
  assert.equal(largeRemoteApply.cursor.publishRevision,1);
  assert.equal(largeRemoteApply.cursor.remoteHeadRevision,1);
  assert.equal(largeRemoteApply.cursor.requiresPull,false);
  assert.equal(largeRemoteApply.cursor.acknowledgedSequence,0,
    'inbound remote application must not advance the outbound acknowledgement sequence');
  const largeManifest=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta')
    .get('workspace-entities:'+encodeURIComponent('large-workspace-owner'));
  assert.equal(largeManifest.rowCount,149148-1000,
    'the entity manifest row count must reflect the remote deletion transaction');
  assert.equal(largeManifest.counts.topics,totalTopics-1000,
    'the entity manifest topic count must match the committed remote generation');
  assert.equal(
    JSON.parse(large.context.window.localStorage.getItem('recall.study.tracker.v1')).topics.length,
    totalTopics-1000,
    'the tracker compatibility mirror must refresh only after the remote entity commit verifies'
  );
  const largePendingOutbox=await large.api.readWorkspaceEntityOutboxGroups(
    'large-workspace-owner',0,1000,4096
  );
  assert.equal(largePendingOutbox.snapshotRequired,false);
  assert.equal(largePendingOutbox.groups.length,0,
    'remote apply must not echo received operations into the local outbound queue');

}

// The remote-delta publisher must consume only complete, bounded local operation groups.
// Reading a group never acknowledges it; acknowledgement remains a separate post-receipt step.
{
  const owner='entity-outbox-group-owner';
  const state={
    schema:3,
    streams:[{id:'group-stream',name:'Commerce'}],
    subjects:[{id:'group-subject',streamId:'group-stream',name:'Accounting'}],
    topics:[{id:'group-topic-existing',subjectId:'group-subject',name:'Existing topic'}],
    history:[],exams:[],settings:{}
  };
  const features={version:1,journal:[],papers:[],goals:[],studyLogs:[],selectedTopicIds:[]};
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(state)],
    ['recall.study.features.v1',JSON.stringify(features)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true,'outbox-group fixture must initialize durable storage');
  await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});
  const first=await loaded.api.writeWorkspaceEntityChanges(owner,[
    {collection:'topics',id:'group-topic-new',operation:'put',position:null,
      value:{id:'group-topic-new',subjectId:'group-subject',name:'New topic'}},
    {collection:'journal',id:'group-journal-new',operation:'put',position:null,
      value:{id:'group-journal-new',subjectId:'group-subject',text:'Study note'}}
  ],{operationId:'group-operation-one'});
  const second=await loaded.api.writeWorkspaceEntityChanges(owner,[
    {collection:'history',id:'group-history-new',operation:'put',position:null,
      value:{id:'group-history-new',topicId:'group-topic-existing',rating:4,reviewedAt:'2026-11-13'}}
  ],{operationId:'group-operation-two'});
  assert.equal(first.count,2);
  assert.equal(second.count,1);

  const firstPage=await loaded.api.readWorkspaceEntityOutboxGroups(owner,0,2,4096);
  assert.equal(firstPage.snapshotRequired,false);
  assert.equal(firstPage.groups.length,1,
    'the reader must not split or partially include the next logical operation group');
  assert.equal(firstPage.groups[0].operationId,'group-operation-one');
  assert.equal(firstPage.groups[0].changeCount,2);
  assert.equal(firstPage.groups[0].changes.length,2);
  assert.ok(firstPage.groups[0].changes.every(change=>
    Number.isSafeInteger(change.position)&&change.operation==='put'),
    'every published put must carry the stable numeric ordering position stored in IndexedDB');
  assert.equal(firstPage.throughSequence,first.lastSequence,
    'the returned cursor must stop at the end of the last complete operation group');
  assert.equal(firstPage.hasMore,true,
    'the reader must signal that another complete group remains after the bounded page');
  assert.ok(firstPage.bytes>0&&firstPage.bytes<=4096);

  const secondPage=await loaded.api.readWorkspaceEntityOutboxGroups(
    owner,firstPage.throughSequence,2,4096);
  assert.equal(secondPage.snapshotRequired,false);
  assert.equal(secondPage.groups.length,1);
  assert.equal(secondPage.groups[0].operationId,'group-operation-two');
  assert.equal(secondPage.groups[0].changes[0].collection,'history');
  assert.equal(secondPage.throughSequence,second.lastSequence);

  const db=idb.databases.get('nexus-workspace-v1');
  const markerKey='workspace-entity-change:'+encodeURIComponent(owner)+':op:'+encodeURIComponent('group-operation-two');
  const outbox=db.stores.get('outbox');
  const pendingBefore=[...outbox.values()].filter(row=>row&&row.kind==='change'&&row.ownerId===owner).length;
  const marker=outbox.get(markerKey);
  outbox.set(markerKey,{...marker,count:2});
  const corrupt=await loaded.api.readWorkspaceEntityOutboxGroups(
    owner,firstPage.throughSequence,2,4096);
  assert.equal(corrupt.snapshotRequired,true,
    'a missing/mismatched operation receipt marker must fail closed before publication');
  assert.equal(corrupt.groups.length,0);
  assert.equal(corrupt.throughSequence,firstPage.throughSequence,
    'a malformed local group must not advance the local publisher cursor');
  assert.equal([...outbox.values()].filter(row=>row&&row.kind==='change'&&row.ownerId===owner).length,pendingBefore,
    'reading or rejecting an outbox group must never acknowledge or delete local changes');

  const invalidCursor=await loaded.api.readWorkspaceEntityOutboxGroups(owner,1.5,2,4096);
  assert.equal(invalidCursor.snapshotRequired,true,'fractional local cursors must fail closed');
  assert.equal(invalidCursor.throughSequence,0,'an invalid cursor must not advance local publication state');

  const smallLimit=await loaded.api.readWorkspaceEntityOutboxGroups(owner,0,1,4096);
  assert.equal(smallLimit.snapshotRequired,true,
    'a logical group larger than the requested bounded batch must require safe snapshot recovery');
  assert.equal(smallLimit.groups.length,0);

  assert.equal(loaded.api.getStatus().enabled,true,
    'outbox grouping must not change the snapshot-backed authoritative storage path');
}


// The delta publisher cursor is bound to the active entity generation. A durable
// receipt and its local outbox deletion/cursor advance must commit atomically.
{
  const owner='entity-delta-cursor-owner';
  const state={
    schema:3,streams:[{id:'delta-stream',name:'Commerce'}],
    subjects:[{id:'delta-subject',streamId:'delta-stream',name:'Accounting'}],
    topics:[{id:'delta-topic-existing',subjectId:'delta-subject',name:'Existing topic'}],
    history:[],exams:[],settings:{}
  };
  const features={version:1,journal:[],papers:[],goals:[],studyLogs:[],selectedTopicIds:[]};
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(state)],
    ['recall.study.features.v1',JSON.stringify(features)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true,'delta cursor fixture must initialize durable storage');
  await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});
  const denied=await loaded.api.initializeWorkspaceEntityDeltaCursor(
    owner,0,'snapshot-baseline-2026-11-14',false);
  assert.equal(denied.snapshotRequired,true,
    'a publisher cursor must not be initialized without a verified matching snapshot baseline');
  const initialized=await loaded.api.initializeWorkspaceEntityDeltaCursor(
    owner,0,'snapshot-baseline-2026-11-14',true);
  assert.equal(initialized.ok,true);
  assert.equal(initialized.created,true);
  assert.equal(initialized.cursor.acknowledgedSequence,0);
  assert.equal(initialized.cursor.publishRevision,0);

  const first=await loaded.api.writeWorkspaceEntityChanges(owner,[
    {collection:'topics',id:'delta-topic-new',operation:'put',position:null,
      value:{id:'delta-topic-new',subjectId:'delta-subject',name:'New topic'}},
    {collection:'journal',id:'delta-journal-new',operation:'put',position:null,
      value:{id:'delta-journal-new',subjectId:'delta-subject',text:'Delta note'}}
  ],{operationId:'delta-operation-one'});
  const second=await loaded.api.writeWorkspaceEntityChanges(owner,[
    {collection:'history',id:'delta-history-new',operation:'put',position:null,
      value:{id:'delta-history-new',topicId:'delta-topic-existing',rating:4,reviewedAt:'2026-11-14'}}
  ],{operationId:'delta-operation-two'});
  assert.equal(first.count,2);
  assert.equal(second.count,1);
  const page=await loaded.api.readWorkspaceEntityOutboxGroups(owner,0,1000,4096);
  assert.equal(page.snapshotRequired,false);
  assert.equal(page.groups.length,2);
  const pendingCount=()=>[...idb.databases.get('nexus-workspace-v1').stores.get('outbox').values()]
    .filter(row=>row&&row.ownerId===owner&&row.kind==='change').length;
  const invalidReceipt=await loaded.api.acknowledgeWorkspaceEntityOutboxGroup(owner,page,page.groups[0],0,{
    ok:true,operation_id:'delta-operation-one',revision:1,head_revision:1,change_count:1
  });
  assert.equal(invalidReceipt.ok,false,
    'a receipt with a mismatched change count must not acknowledge local rows');
  assert.equal(pendingCount(),3,'invalid receipts must leave every local outbox row intact');

  const firstAck=await loaded.api.acknowledgeWorkspaceEntityOutboxGroup(owner,page,page.groups[0],0,{
    ok:true,replayed:false,operation_id:'delta-operation-one',revision:1,head_revision:1,change_count:2
  });
  assert.equal(firstAck.ok,true);
  assert.equal(firstAck.removed,2);
  assert.equal(firstAck.cursor.publishRevision,1);
  assert.equal(firstAck.cursor.acknowledgedSequence,first.lastSequence);
  assert.equal(firstAck.cursor.requiresPull,false);
  assert.equal(pendingCount(),1,'only the server-receipted first operation group should be removed');

  const secondPage=await loaded.api.readWorkspaceEntityOutboxGroups(
    owner,firstAck.cursor.acknowledgedSequence,1000,4096);
  assert.equal(secondPage.groups.length,1);
  assert.equal(secondPage.groups[0].operationId,'delta-operation-two');
  const secondAck=await loaded.api.acknowledgeWorkspaceEntityOutboxGroup(
    owner,secondPage,secondPage.groups[0],1,{
      ok:true,replayed:false,operation_id:'delta-operation-two',revision:2,head_revision:2,change_count:1
    });
  assert.equal(secondAck.ok,true);
  assert.equal(secondAck.cursor.publishRevision,2);
  assert.equal(secondAck.cursor.acknowledgedSequence,second.lastSequence);
  assert.equal(pendingCount(),0);

  const changedHead=await loaded.api.acknowledgeWorkspaceEntityOutboxGroup(
    owner,secondPage,secondPage.groups[0],2,{
      ok:true,replayed:true,operation_id:'delta-operation-two',revision:3,head_revision:3,change_count:1
    });
  assert.equal(changedHead.ok,false,
    'a repeated or stale local acknowledgement must not advance the cursor twice');

  await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});
  const staleCursor=await loaded.api.readWorkspaceEntityDeltaCursor(owner);
  assert.equal(staleCursor.snapshotRequired,true,
    'a replacement entity generation must invalidate the old outbound cursor');
  const cursorKey='workspace-entity-delta-cursor:'+encodeURIComponent(owner);
  await loaded.api.deleteWorkspaceEntities(owner);
  assert.equal(idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta').has(cursorKey),false,
    'permanent account cleanup must remove the owner-bound delta cursor');
}

// Remote entity groups and their inbound cursor advance in one owner/generation-bound transaction.
{
  const owner='entity-delta-apply-owner';
  const state={
    schema:3,streams:[{id:'apply-stream',name:'Commerce'}],
    subjects:[{id:'apply-subject',streamId:'apply-stream',name:'Accounting'}],
    topics:[{id:'apply-topic-old',subjectId:'apply-subject',name:'Old topic'}],
    history:[],exams:[],settings:{theme:'light'}
  };
  const features={version:1,journal:[],papers:[],goals:[],studyLogs:[],selectedTopicIds:[]};
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(state)],
    ['recall.study.features.v1',JSON.stringify(features)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true,'remote apply fixture must initialize durable storage');
  await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});
  const baseline=await loaded.api.initializeWorkspaceEntityDeltaCursor(
    owner,0,'verified-remote-snapshot-2026-11-14',true);
  assert.equal(baseline.ok,true);

  const first=await loaded.api.applyWorkspaceEntityDeltaGroup(owner,{
    revision:1,operation_id:'remote-operation-one',
    changes:[
      {collection:'topics',id:'apply-topic-old',operation:'delete'},
      {collection:'topics',id:'apply-topic-new',operation:'put',position:1,
        value:{id:'apply-topic-new',subjectId:'apply-subject',name:'Remote topic'}},
      {collection:'journal',id:'apply-journal-new',operation:'put',position:0,
        value:{id:'apply-journal-new',subjectId:'apply-subject',text:'Remote note'}},
      {collection:'trackerMeta',id:'tracker',operation:'put',position:0,
        value:{schema:3,settings:{theme:'dark'}}}
    ]
  },0,2);
  assert.equal(first.ok,true,'a valid complete remote group must apply');
  assert.equal(first.applied,4);
  assert.equal(first.cursor.publishRevision,1);
  assert.equal(first.cursor.remoteHeadRevision,2);
  assert.equal(first.cursor.requiresPull,true);
  assert.equal(first.cursor.acknowledgedSequence,0,
    'remote application must not move the independent local outbox acknowledgement sequence');
  assert.equal(JSON.stringify(first.workspace.state.topics.map(row=>row.id)),JSON.stringify(['apply-topic-new']));
  assert.equal(first.workspace.state.settings.theme,'dark');
  assert.equal(JSON.stringify(first.workspace.featureState.journal.map(row=>row.id)),JSON.stringify(['apply-journal-new']));
  assert.equal(loaded.context.window.localStorage.getItem('recall.study.tracker.v1'),
    JSON.stringify(first.workspace.state),'the compatibility tracker snapshot must refresh from the committed entity generation');
  assert.equal(loaded.context.window.localStorage.getItem('recall.study.features.v1'),
    JSON.stringify(first.workspace.featureState),'the compatibility Study Hub snapshot must refresh from the committed entity generation');
  const outbox=await loaded.api.readWorkspaceEntityOutboxGroups(owner,0,1000,4096);
  assert.equal(outbox.groups.length,0,'remote changes must not be re-enqueued as local outbound changes');

  const second=await loaded.api.applyWorkspaceEntityDeltaGroup(owner,{
    revision:2,operation_id:'remote-operation-two',
    changes:[{collection:'topics',id:'apply-topic-new',operation:'delete'}]
  },1,2);
  assert.equal(second.ok,true);
  assert.equal(second.cursor.publishRevision,2);
  assert.equal(second.cursor.requiresPull,false);
  assert.equal(JSON.stringify(second.workspace.state.topics),'[]');

  const local=await loaded.api.writeWorkspaceEntityChanges(owner,[
    {collection:'topics',id:'apply-local-pending',operation:'put',position:null,
      value:{id:'apply-local-pending',subjectId:'apply-subject',name:'Local pending'}}
  ],{operationId:'local-operation-pending'});
  assert.equal(local.count,1);
  const disjoint=await loaded.api.applyWorkspaceEntityDeltaGroup(owner,{
    revision:3,operation_id:'remote-operation-three',
    changes:[{collection:'topics',id:'apply-topic-late',operation:'put',position:0,
      value:{id:'apply-topic-late',subjectId:'apply-subject',name:'Late remote topic'}}]
  },2,3);
  assert.equal(disjoint.ok,true,
    'a verified remote change to a different entity must merge without forcing full snapshot recovery');
  assert.equal(disjoint.cursor.publishRevision,3);
  assert.equal(disjoint.cursor.acknowledgedSequence,0,
    'applying a disjoint remote edit must not acknowledge the independent local outbox');
  assert.ok(disjoint.workspace.state.topics.some(row=>row.id==='apply-local-pending'),
    'the local pending entity value must remain present after disjoint remote application');
  assert.ok(disjoint.workspace.state.topics.some(row=>row.id==='apply-topic-late'),
    'the non-overlapping remote entity must be applied in the same projection');
  const remainingLocalOutbox=await loaded.api.readWorkspaceEntityOutboxGroups(owner,0,1000,4096);
  assert.equal(remainingLocalOutbox.groups.length,1,
    'the original local outbox operation must remain durable for publication after remote apply');
  assert.equal(remainingLocalOutbox.groups[0].operationId,'local-operation-pending');

  // A stale generation with a pending local outbox must be routed through the
  // full owner/revision/manifest-fenced recovery path. Metadata-only repair would
  // bypass the remote read-back proof required before acknowledging local work.
  const deltaCursorKey='workspace-entity-delta-cursor:'+encodeURIComponent(owner);
  const migrationMeta=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta');
  const originalCursor=clone(migrationMeta.get(deltaCursorKey));
  assert.ok(originalCursor,'the cursor-generation recovery fixture must have a durable cursor');
  loaded.context.window.localStorage.setItem('nexus.syncdiag.session.v1','[]');
  assert.equal(loaded.context.window.localStorage.getItem('nexus.syncdiag.session.v1'),'[]',
    'session diagnostics must remain readable without entering the workspace persistence queue');
  migrationMeta.set(deltaCursorKey,{...originalCursor,generation:'dla09-stale-generation'});
  const staleGenerationRead=await loaded.api.readWorkspaceEntityDeltaCursor(owner);
  assert.equal(staleGenerationRead.ok,false);
  assert.equal(staleGenerationRead.reason,'local_delta_cursor_mismatch',
    'a stale generation must be reported rather than silently accepted');
  const recoveryState=await loaded.api.readWorkspaceEntityDeltaRecoveryState(owner);
  assert.equal(recoveryState.ok,true,
    'read-only recovery may inspect pending outbox rows only after active owner, manifest, generation and revision integrity are verified');
  assert.equal(recoveryState.generationMismatch,true,
    'the recovery reader must report, not silently accept, the stale cursor generation');
  assert.equal(recoveryState.cursor.generation,'dla09-stale-generation');
  assert.ok(recoveryState.activeGeneration);
  assert.equal(recoveryState.outbox.groups.length,1,
    'the recovery reader must preserve the exact unacknowledged operation while the cursor generation is stale');
  assert.equal(recoveryState.outbox.groups[0].operationId,'local-operation-pending');
  assert.equal(recoveryState.outbox.hasMore,false);
  const generationRepair=await loaded.api.repairWorkspaceEntityDeltaCursorGeneration(owner,{
    snapshotUpdatedAt:'verified-remote-snapshot-2026-11-14',
    headRevision:3,
    compactedThroughRevision:0
  });
  assert.equal(generationRepair.ok,false,
    'a generation mismatch with a pending local outbox must not be repaired without full remote snapshot reconciliation');
  assert.equal(generationRepair.reason,'cursor_repair_outbox_pending');
  const cursorAfterRefusedRepair=await loaded.api.readWorkspaceEntityDeltaCursor(owner);
  assert.equal(cursorAfterRefusedRepair.ok,false,
    'refusing metadata-only repair must leave the stale cursor visible to the recovery coordinator');
  assert.equal(cursorAfterRefusedRepair.reason,'local_delta_cursor_mismatch');
  const outboxAfterRefusedRepair=await loaded.api.readWorkspaceEntityOutboxGroups(
    owner,Number(originalCursor.acknowledgedSequence),1000,4096);
  assert.equal(outboxAfterRefusedRepair.groups.length,1,
    'refusing cursor repair must preserve the exact unacknowledged local operation');
  assert.equal(outboxAfterRefusedRepair.groups[0].operationId,'local-operation-pending');
  const wrongBaselineRepair=await loaded.api.repairWorkspaceEntityDeltaCursorGeneration(owner,{
    snapshotUpdatedAt:'wrong-snapshot-baseline',
    headRevision:3,
    compactedThroughRevision:0
  });
  assert.equal(wrongBaselineRepair.ok,false,
    'a cursor repair must reject a remote snapshot baseline mismatch');
  // Fake IndexedDB commits replace the store Map, so reacquire it after the
  // repair attempts before injecting a second, structurally invalid cursor.
  const migrationMetaAfterRepair=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta');
  const staleStoredCursor=clone(migrationMetaAfterRepair.get(deltaCursorKey));
  migrationMetaAfterRepair.set(deltaCursorKey,{...staleStoredCursor,protocolVersion:2});
  const invalidCursorRepair=await loaded.api.repairWorkspaceEntityDeltaCursorGeneration(owner,{
    snapshotUpdatedAt:'verified-remote-snapshot-2026-11-14',
    headRevision:3,
    compactedThroughRevision:0
  });
  assert.equal(invalidCursorRepair.ok,false,
    'a cursor with structural corruption beyond its generation must not be repaired');
  const migrationMetaAfterInvalidRepair=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta');
  migrationMetaAfterInvalidRepair.set(deltaCursorKey,originalCursor);

  const blocked=await loaded.api.applyWorkspaceEntityDeltaGroup(owner,{
    revision:4,operation_id:'remote-operation-four',
    changes:[{collection:'topics',id:'apply-local-pending',operation:'put',position:0,
      value:{id:'apply-local-pending',subjectId:'apply-subject',name:'Conflicting remote value'}}]
  },3,4);
  assert.equal(blocked.ok,false);
  assert.equal(blocked.reason,'local_outbox_pending',
    'a remote update to the exact locally edited entity must still stop for three-way recovery');
  const unchanged=await loaded.api.readWorkspaceEntityDeltaCursor(owner);
  assert.equal(unchanged.cursor.publishRevision,3,
    'an overlapping remote group must not advance the durable inbound cursor');
  const preserved=await loaded.api.readWorkspaceEntities(owner);
  assert.equal(preserved.state.topics.find(row=>row.id==='apply-local-pending').name,'Local pending',
    'an overlapping remote edit must never overwrite the local pending entity value');
}
{
  const owner='entity-delta-generation-repair-empty-owner';
  const state={schema:3,streams:[],subjects:[],topics:[],history:[],exams:[],settings:{}};
  const features={version:1,journal:[],papers:[],goals:[],studyLogs:[]};
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(state)],
    ['recall.study.features.v1',JSON.stringify(features)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true);
  await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});
  await loaded.api.initializeWorkspaceEntityDeltaCursor(owner,0,'empty-repair-baseline',true);
  const key='workspace-entity-delta-cursor:'+encodeURIComponent(owner);
  const meta=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta');
  const cursor=clone(meta.get(key));
  meta.set(key,{...cursor,generation:'dla09-empty-stale-generation'});
  const repair=await loaded.api.repairWorkspaceEntityDeltaCursorGeneration(owner,{
    snapshotUpdatedAt:'empty-repair-baseline',headRevision:0,compactedThroughRevision:0
  });
  assert.equal(repair.ok,true,
    'a generation-only mismatch may be repaired when the verified active projection has no pending outbox');
  assert.equal(repair.repaired,true);
  assert.equal(repair.cursor.generation,repair.generation);
  const outbox=await loaded.api.readWorkspaceEntityOutboxGroups(owner,0,1000,4096);
  assert.equal(outbox.groups.length,0);
}
{
  const owner='entity-delta-apply-rollback-owner';
  const state={schema:3,streams:[],subjects:[],topics:[],history:[],exams:[],settings:{}};
  const features={version:1,journal:[],papers:[],goals:[],studyLogs:[]};
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(state)],
    ['recall.study.features.v1',JSON.stringify(features)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true);
  await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});
  await loaded.api.initializeWorkspaceEntityDeltaCursor(owner,0,'rollback-baseline',true);
  idb.failNextWrite=true;
  await assert.rejects(()=>loaded.api.applyWorkspaceEntityDeltaGroup(owner,{
    revision:1,operation_id:'remote-operation-rollback',
    changes:[{collection:'streams',id:'rollback-stream',operation:'put',position:0,
      value:{id:'rollback-stream',name:'Rollback stream'}}]
  },0,1),'an IndexedDB transaction failure must not be reported as an applied remote group');
  const cursor=await loaded.api.readWorkspaceEntityDeltaCursor(owner);
  assert.equal(cursor.cursor.publishRevision,0,
    'a failed remote transaction must leave the inbound cursor unchanged');
  const workspace=await loaded.api.readWorkspaceEntities(owner);
  assert.equal(JSON.stringify(workspace.state.streams),'[]',
    'a failed remote transaction must leave the active entity generation unchanged');
}

{
  const owner='entity-delta-recovery-atomic-owner';
  const state={schema:3,streams:[{id:'recovery-stream',name:'Commerce'}],
    subjects:[{id:'recovery-subject',streamId:'recovery-stream',name:'Accounting'}],
    topics:[{id:'recovery-topic',subjectId:'recovery-subject',name:'Local baseline'}],
    history:[],exams:[],settings:{theme:'light'}};
  const features={version:1,journal:[],papers:[],goals:[],studyLogs:[]};
  const candidateState={...state,topics:[{id:'recovery-topic',subjectId:'recovery-subject',name:'Merged recovery'}]};
  const candidateFeatures={...features,journal:[{id:'recovery-journal',text:'Recovered note'}]};
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(state)],
    ['recall.study.features.v1',JSON.stringify(features)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true,'recovery fixture must initialize durable storage');
  await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});
  await loaded.api.initializeWorkspaceEntityDeltaCursor(owner,0,'delta-baseline-stamp',true);
  const intentId='nexus-recovery-storage-test';
  const digest='a'.repeat(64);
  const begun=await loaded.api.beginWorkspaceEntityRecovery(owner,{
    intentId,candidateDigest:digest,baseUpdatedAt:'delta-baseline-stamp',
    expectedHeadRevision:2,snapshotRevision:0,
    conflicts:[{path:'state.topics[recovery-topic].name',local:'Merged recovery',remote:'Remote value'}],
    payloadMetadata:{app:'Nexus Spaced Repetition Tracker',schema:4,exportedAt:'recovery-export'}
  });
  assert.equal(begun.ok,true,'the recovery intent should be durably recorded');
  assert.equal(begun.intent.phase,'prepared');
  const preparedRestarted=loadApi(makeWindow(native,idb));
  assert.equal(await preparedRestarted.api.bootstrap(),true,
    'a restart after writing the prepared intent must restore storage safely');
  assert.equal(preparedRestarted.api.getStatus().entityRecoveryLocked,true,
    'a prepared recovery intent must restore the account write lock after restart');
  await assert.rejects(preparedRestarted.api.syncWorkspaceEntities(owner,[]),/recovery is pending/,
    'normal entity writes must remain blocked after restarting from the prepared phase');
  assert.throws(()=>preparedRestarted.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(state)}
  ]),/verified cloud recovery/,
    'backup/restore-style managed writes must remain blocked while recovery is prepared');
  const stagedResult=await preparedRestarted.api.migrateWorkspaceEntities(owner,candidateState,candidateFeatures,{
    expectedRevision:preparedRestarted.api.getStatus().revision,
    deferActivation:true,recoveryIntentId:intentId,recoveryCandidateDigest:digest
  });
  assert.equal(stagedResult.staged,true,'the replacement generation should be staged without activation');
  const activeBefore=await loaded.api.readWorkspaceEntities(owner);
  assert.equal(activeBefore.state.topics[0].name,'Local baseline',
    'the previous generation must remain active while the recovery candidate is staged');
  const staged=await loaded.api.readWorkspaceEntities(owner,{pending:true,recoveryIntentId:intentId});
  assert.equal(staged.pending,true);
  assert.equal(staged.state.topics[0].name,'Merged recovery');

  // Reproduce the failure mode seen on A1: the durable journal remains staged,
  // but the manifest no longer points at its pending generation.
  const migrationStore=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta');
  const manifestKey='workspace-entities:'+encodeURIComponent(owner);
  const lostManifest=clone(migrationStore.get(manifestKey));
  migrationStore.set(manifestKey,{
    ...lostManifest,pendingGeneration:null,pendingRecoveryIntentId:null,
    pendingRowCount:null,pendingCounts:null,pendingPositionBounds:null,
    pendingSourceRevision:null,pendingSourceWorkspaceRevision:null
  });
  const repairedStage=await preparedRestarted.api.migrateWorkspaceEntities(owner,candidateState,candidateFeatures,{
    expectedRevision:preparedRestarted.api.getStatus().revision,
    deferActivation:true,recoveryIntentId:intentId,recoveryRestage:true,
    recoveryCandidateDigest:digest
  });
  assert.equal(repairedStage.staged,true,
    'a staged journal whose manifest pointer was lost must accept a digest-matched replacement generation');
  const restoredStage=await preparedRestarted.api.readWorkspaceEntities(owner,{pending:true,recoveryIntentId:intentId});
  assert.ok(restoredStage&&restoredStage.pending,
    'the replacement generation must be readable under the original recovery intent');
  assert.equal(restoredStage.state.topics[0].name,'Merged recovery',
    'restaging must preserve the exact previously authorized recovery candidate');

  const journal=await loaded.api.readWorkspaceEntityRecovery(owner);
  assert.equal(journal.intent.phase,'staged');
  assert.equal(loaded.api.getStatus().entityRecoveryLocked,true,
    'the account write lock must remain active while recovery is staged');
  await assert.rejects(loaded.api.syncWorkspaceEntities(owner,[]),/recovery is pending/,
    'normal entity projection changes must be blocked while the candidate is staged');

  // A fresh page can first hydrate under B, then switch back to A. Reading A's
  // journal after that handoff must restore A's in-memory lock before any edit.
  const accountB='storage-test-account-b';
  const accountBState={schema:3,streams:[],subjects:[],topics:[],history:[],exams:[],settings:{}};
  const accountBFeatures={version:1,journal:[],papers:[],goals:[],studyLogs:[]};
  await loaded.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(accountBState)},
    {key:'recall.study.features.v1',value:JSON.stringify(accountBFeatures)},
    {key:'nexus.cloud.last-user-id',value:accountB}
  ]);
  const accountBPage=loadApi(makeWindow(native,idb));
  assert.equal(await accountBPage.api.bootstrap(),true);
  assert.equal(accountBPage.api.getStatus().entityRecoveryLocked,false,
    'an account-B page must not inherit account A’s recovery lock');
  await accountBPage.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(candidateState)},
    {key:'recall.study.features.v1',value:JSON.stringify(candidateFeatures)},
    {key:'nexus.cloud.last-user-id',value:owner}
  ]);
  assert.equal(accountBPage.api.getStatus().entityRecoveryLocked,false,
    'the inactive A lock is not restored merely by changing the owner marker');
  const ownerARecovery=await accountBPage.api.readWorkspaceEntityRecovery(owner);
  assert.equal(ownerARecovery.intent.phase,'staged',
    'the original staged journal must still be available after B-to-A account handoff');
  assert.equal(accountBPage.api.getStatus().entityRecoveryLocked,true,
    'reading the returned owner A journal must rehydrate its durable in-memory lock');
  await assert.rejects(accountBPage.api.syncWorkspaceEntities(owner,[]),/recovery is pending/,
    'the restored owner A lock must block normal projection writes after account handoff');

  const restarted=loadApi(makeWindow(native,idb));
  assert.equal(await restarted.api.bootstrap(),true,'a new page context should restore the staged recovery lock');
  assert.equal(restarted.api.getStatus().entityRecoveryLocked,true,
    'the recovery lock must be reconstructed from the durable staged journal after restart');
  await assert.rejects(restarted.api.syncWorkspaceEntities(owner,[]),/recovery is pending/,
    'the staged recovery lock must continue blocking entity writes after restart');
  const publication={verified:true,updated_at:'recovered-snapshot-stamp',
    snapshotRevision:2,headRevision:3,compactedThroughRevision:2,storageMode:'jsonb'};
  const marked=await restarted.api.markWorkspaceEntityRecoveryPublished(owner,intentId,publication);
  assert.equal(marked.ok,true);
  const publishedRestarted=loadApi(makeWindow(native,idb));
  assert.equal(await publishedRestarted.api.bootstrap(),true,
    'a restart after verified publication must restore storage safely');
  assert.equal(publishedRestarted.api.getStatus().entityRecoveryLocked,true,
    'a published recovery journal must keep the account locked until the atomic local commit');
  await assert.rejects(publishedRestarted.api.syncWorkspaceEntities(owner,[]),/recovery is pending/,
    'published-but-uncommitted recovery must continue blocking ordinary entity writes');
  const entries=[
    {key:'recall.study.tracker.v1',value:JSON.stringify(candidateState)},
    {key:'recall.study.features.v1',value:JSON.stringify(candidateFeatures)},
    {key:'nexus.test.recovery.queue',value:JSON.stringify({pending:{},recoveryCommits:[{intentId,candidateDigest:digest}]})},
    {key:'nexus.test.recovery.base',value:JSON.stringify({[owner]:{state:candidateState,featureState:candidateFeatures,serverVersion:publication.updated_at}})},
    {key:'nexus.test.recovery.stamp',value:JSON.stringify({[owner]:publication.updated_at})},
    {key:'nexus.test.recovery.conflicts',value:JSON.stringify({[owner]:[{conflicts:[{path:'topic'}]}]})}
  ];
  const committed=await publishedRestarted.api.commitWorkspaceEntityRecovery(owner,intentId,entries,digest);
  assert.equal(committed.ok,true,'the durable recovery commit should succeed after the published-phase restart');
  assert.equal(committed.alreadyCommitted,false);
  assert.equal(publishedRestarted.api.getStatus().entityRecoveryLocked,false,
    'the local recovery lock must only release after the atomic commit');
  const activeAfter=await publishedRestarted.api.readWorkspaceEntities(owner);
  assert.equal(activeAfter.generation,repairedStage.generation,'the replacement staged entity generation should become active atomically');
  assert.equal(activeAfter.state.topics[0].name,'Merged recovery');
  assert.equal(JSON.parse(publishedRestarted.context.window.localStorage.getItem('recall.study.features.v1')).journal[0].id,
    'recovery-journal','the compatibility Study Hub snapshot must be part of the same commit');
  const cursor=await publishedRestarted.api.readWorkspaceEntityDeltaCursor(owner);
  assert.equal(cursor.ok,true);
  assert.equal(cursor.cursor.generation,repairedStage.generation);
  assert.equal(cursor.cursor.publishRevision,2);
  assert.equal(cursor.cursor.remoteHeadRevision,3);
  assert.equal(cursor.cursor.snapshotUpdatedAt,'recovered-snapshot-stamp');
  assert.equal(cursor.cursor.requiresPull,true,
    'the cursor must retain the later remote head for the next bounded pull');
  assert.equal(await publishedRestarted.api.readWorkspaceEntityRecovery(owner),null,
    'the pending recovery intent must be removed only after the atomic local commit');
  const replay=await publishedRestarted.api.commitWorkspaceEntityRecovery(owner,intentId,entries,digest);
  assert.equal(replay.ok,true);
  assert.equal(replay.alreadyCommitted,true,
    'a retry after local commit must confirm the completion receipt without applying a second transaction');
  await assert.rejects(
    ()=>publishedRestarted.api.commitWorkspaceEntityRecovery(owner,intentId,entries,'d'.repeat(64)),
    /recovery_intent_id_reused/,
    'a completion receipt must not authorize the same intent ID with a different candidate digest'
  );

  const secondIntent=await publishedRestarted.api.beginWorkspaceEntityRecovery(owner,{
    intentId:'nexus-recovery-delete-pending-test',candidateDigest:'b'.repeat(64),
    baseUpdatedAt:publication.updated_at,expectedHeadRevision:3,snapshotRevision:2,
    conflicts:[],payloadMetadata:{schema:4}
  });
  assert.equal(secondIntent.ok,true,
    'the account-deletion fixture must be able to create a pending recovery journal');
  assert.equal(publishedRestarted.api.getStatus().entityRecoveryLocked,true,
    'a pending recovery journal must hold the account write lock before deletion');
  const purged=await publishedRestarted.api.deleteWorkspaceEntities(owner);
  assert.equal(purged.ownerId,owner);
  assert.equal(purged.cursorRemoved,true,
    'account cleanup must remove the delta cursor after recovery has been used');
  assert.equal(purged.recoveryRemoved,true,
    'account cleanup must remove a pending recovery intent');
  const meta=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta');
  const workspaceRows=idb.databases.get('nexus-workspace-v1').stores.get('workspaces');
  const outboxRows=idb.databases.get('nexus-workspace-v1').stores.get('outbox');
  const encodedOwner=encodeURIComponent(owner);
  assert.equal(meta.has('workspace-entities:'+encodedOwner),false,
    'account cleanup must remove the active entity manifest');
  assert.equal(meta.has('workspace-entity-sequence:'+encodedOwner),false,
    'account cleanup must remove the entity outbox sequence');
  assert.equal(meta.has('workspace-entity-delta-cursor:'+encodedOwner),false,
    'account cleanup must remove the inbound/outbound delta cursor');
  assert.equal(meta.has('workspace-entity-delta-recovery:'+encodedOwner),false,
    'account cleanup must remove the pending recovery journal');
  assert.equal(meta.has('workspace-entity-delta-recovery-completed:'+encodedOwner),false,
    'account cleanup must remove the recovery completion receipt');
  assert.equal([...workspaceRows.keys()].some(key=>
    String(key).startsWith('workspace-entity:'+encodedOwner+':')),false,
    'account cleanup must remove every active or staged entity generation row');
  assert.equal([...outboxRows.keys()].some(key=>
    String(key).startsWith('workspace-entity-change:'+encodedOwner+':')),false,
    'account cleanup must remove the selected account operation outbox');
  assert.equal(publishedRestarted.api.getStatus().entityRecoveryLocked,false,
    'successful owner cleanup must release the in-memory recovery lock');
}

// A recovery candidate identical to the durable workspace must reuse its
// already-verified active entity generation instead of staging a duplicate
// 149k-row replacement generation.
{
  const owner='entity-recovery-active-generation-reuse-owner';
  const state={
    schema:3,
    streams:[{id:'reuse-stream',name:'Commerce'}],
    subjects:[{id:'reuse-subject',streamId:'reuse-stream',name:'Accounting'}],
    topics:[{id:'reuse-topic',subjectId:'reuse-subject',name:'Verified topic'}],
    history:[{id:'reuse-review',topicId:'reuse-topic',rating:4}],
    exams:[],settings:{theme:'dark'}
  };
  const features={version:1,journal:[{id:'reuse-journal',text:'Verified note'}],
    papers:[],goals:[],studyLogs:[],selectedTopicIds:[]};
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(state)],
    ['recall.study.features.v1',JSON.stringify(features)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true);
  const migration=await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});
  const originalGeneration=migration.generation;
  await loaded.api.initializeWorkspaceEntityDeltaCursor(owner,0,'reuse-baseline-stamp',true);
  const intentId='nexus-recovery-active-generation-reuse';
  const digest='c'.repeat(64);
  const begun=await loaded.api.beginWorkspaceEntityRecovery(owner,{
    intentId,candidateDigest:digest,baseUpdatedAt:'reuse-baseline-stamp',
    expectedHeadRevision:2,snapshotRevision:2,conflicts:[],payloadMetadata:{schema:4}
  });
  assert.equal(begun.ok,true);

  const changedState={...state,topics:[{...state.topics[0],name:'Not the durable candidate'}]};
  const rejected=await loaded.api.stageWorkspaceEntityRecoveryFromActive(
    owner,intentId,digest,JSON.stringify(changedState),JSON.stringify(features)
  );
  assert.equal(rejected.ok,false,
    'active-generation reuse must reject a candidate that differs from the exact durable compatibility snapshot');
  assert.equal((await loaded.api.readWorkspaceEntityRecovery(owner)).intent.phase,'prepared',
    'a rejected reuse attempt must leave the recovery intent prepared and retryable');

  const workspaceRows=idb.databases.get('nexus-workspace-v1').stores.get('workspaces');
  const rowCountBefore=workspaceRows.size;
  const reorderedState={
    schema:3,
    settings:{theme:'dark'},
    history:[{rating:4,id:'reuse-review',topicId:'reuse-topic'}],
    topics:[{name:'Verified topic',subjectId:'reuse-subject',id:'reuse-topic'}],
    subjects:[{name:'Accounting',id:'reuse-subject',streamId:'reuse-stream'}],
    streams:[{name:'Commerce',id:'reuse-stream'}],
    exams:[]
  };
  const reorderedFeatures={
    selectedTopicIds:[],studyLogs:[],goals:[],papers:[],
    journal:[{text:'Verified note',id:'reuse-journal'}],version:1
  };
  const reused=await loaded.api.stageWorkspaceEntityRecoveryFromActive(
    owner,intentId,digest,JSON.stringify(reorderedState),JSON.stringify(reorderedFeatures)
  );
  assert.equal(reused.ok,true,
    'an exact owner/revision/root-matched active generation should be staged for recovery reuse');
  assert.equal(reused.reusedActiveGeneration,true);
  assert.equal(reused.generation,originalGeneration,
    'recovery reuse must keep the previously published generation ID');
  assert.equal(workspaceRows.size,rowCountBefore,
    'recovery reuse must not write a duplicate set of entity rows');
  const manifest=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta')
    .get('workspace-entities:'+encodeURIComponent(owner));
  assert.equal(manifest.activeGeneration,originalGeneration);
  assert.equal(manifest.pendingGeneration,originalGeneration,
    'the pending recovery pointer may reference the active generation only after exact snapshot and root checks');
  const pending=await loaded.api.readWorkspaceEntities(owner,{pending:true,recoveryIntentId:intentId});
  assert.equal(pending.pending,true);
  assert.equal(pending.generation,originalGeneration);
  assert.equal(pending.state.topics[0].name,'Verified topic');

  const publication={verified:true,updated_at:'reuse-verified-snapshot',
    snapshotRevision:2,headRevision:2,compactedThroughRevision:2,storageMode:'jsonb'};
  const marked=await loaded.api.markWorkspaceEntityRecoveryPublished(owner,intentId,publication);
  assert.equal(marked.ok,true);
  const entries=[
    {key:'recall.study.tracker.v1',value:JSON.stringify(state)},
    {key:'recall.study.features.v1',value:JSON.stringify(features)},
    {key:'nexus.test.recovery.queue',value:JSON.stringify({pending:{}})},
    {key:'nexus.test.recovery.base',value:JSON.stringify({[owner]:{state,featureState:features,serverVersion:publication.updated_at}})},
    {key:'nexus.test.recovery.stamp',value:JSON.stringify({[owner]:publication.updated_at})},
    {key:'nexus.test.recovery.conflicts',value:JSON.stringify({[owner]:[]})}
  ];
  const committed=await loaded.api.commitWorkspaceEntityRecovery(owner,intentId,entries,digest);
  assert.equal(committed.ok,true,
    'a verified recovery may atomically commit against the reused active generation');
  assert.equal(committed.generation,originalGeneration);
  const active=await loaded.api.readWorkspaceEntities(owner);
  assert.equal(active.generation,originalGeneration);
  assert.equal(active.state.topics[0].name,'Verified topic');
  const cursor=await loaded.api.readWorkspaceEntityDeltaCursor(owner);
  assert.equal(cursor.ok,true);
  assert.equal(cursor.cursor.generation,originalGeneration);
  assert.equal(cursor.cursor.publishRevision,2);
  assert.equal(cursor.cursor.requiresPull,false);
  assert.equal(await loaded.api.readWorkspaceEntityRecovery(owner),null);
}

// A published snapshot must not clear an unacknowledged Delta outbox unless the
// exact local outbox content was included in and proven by that remote snapshot.
{
  const owner='entity-delta-recovery-pending-outbox-owner';
  const state={schema:3,streams:[{id:'outbox-recovery-stream',name:'Commerce'}],
    subjects:[{id:'outbox-recovery-subject',streamId:'outbox-recovery-stream',name:'Accounting'}],
    topics:[{id:'outbox-recovery-topic',subjectId:'outbox-recovery-subject',name:'Remote baseline'}],
    history:[],exams:[],settings:{}};
  const features={version:1,journal:[],papers:[],goals:[],studyLogs:[]};
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(state)],
    ['recall.study.features.v1',JSON.stringify(features)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true);
  await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});
  const cursor=await loaded.api.initializeWorkspaceEntityDeltaCursor(owner,0,'outbox-recovery-baseline',true);
  assert.equal(cursor.ok,true);
  const pending=await loaded.api.writeWorkspaceEntityChanges(owner,[
    {collection:'topics',id:'outbox-recovery-topic',operation:'put',position:0,
      value:{id:'outbox-recovery-topic',subjectId:'outbox-recovery-subject',name:'PARKED LOCAL EDIT'}}
  ],{operationId:'parked-edit-operation'});
  assert.equal(pending.count,1);
  const active=await loaded.api.readWorkspaceEntities(owner);
  assert.equal(active.state.topics[0].name,'PARKED LOCAL EDIT');
  const intentId='nexus-recovery-pending-outbox-guard';
  const digest='e'.repeat(64);
  const begun=await loaded.api.beginWorkspaceEntityRecovery(owner,{
    intentId,candidateDigest:digest,baseUpdatedAt:'outbox-recovery-baseline',
    expectedHeadRevision:0,snapshotRevision:0,conflicts:[],payloadMetadata:{schema:4}
  });
  assert.equal(begun.ok,true);
  const staged=await loaded.api.migrateWorkspaceEntities(owner,active.state,active.featureState,{
    expectedRevision:loaded.api.getStatus().revision,
    deferActivation:true,recoveryIntentId:intentId,recoveryCandidateDigest:digest
  });
  assert.equal(staged.staged,true);
  const publication={verified:true,updated_at:'outbox-recovery-published',
    snapshotRevision:0,headRevision:0,compactedThroughRevision:0,storageMode:'jsonb'};
  const marked=await loaded.api.markWorkspaceEntityRecoveryPublished(owner,intentId,publication);
  assert.equal(marked.ok,true);
  const entries=[
    {key:'recall.study.tracker.v1',value:JSON.stringify(active.state)},
    {key:'recall.study.features.v1',value:JSON.stringify(active.featureState)},
    {key:'nexus.test.recovery.queue',value:JSON.stringify({pending:{}})},
    {key:'nexus.test.recovery.base',value:JSON.stringify({[owner]:{
      state:active.state,featureState:active.featureState,serverVersion:publication.updated_at}})},
    {key:'nexus.test.recovery.stamp',value:JSON.stringify({[owner]:publication.updated_at})},
    {key:'nexus.test.recovery.conflicts',value:JSON.stringify({[owner]:[]})}
  ];
  await assert.rejects(()=>loaded.api.commitWorkspaceEntityRecovery(owner,intentId,entries,digest),
    /Pending local Delta outbox entries have no exact verified recovery proof/,
    'a recovery commit must stop rather than acknowledge outbox rows that were not proven in the published candidate');
  const remaining=await loaded.api.readWorkspaceEntityOutboxGroups(owner,0,1000,4096);
  assert.equal(remaining.groups.length,1,
    'a blocked recovery commit must retain the parked local operation in IndexedDB');
  assert.equal(remaining.groups[0].operationId,'parked-edit-operation');
  const afterBlockedCommit=await loaded.api.readWorkspaceEntities(owner);
  assert.equal(afterBlockedCommit.state.topics[0].name,'PARKED LOCAL EDIT',
    'a blocked recovery commit must leave the active projection unchanged');
  assert.equal(loaded.api.getStatus().entityRecoveryLocked,true,
    'the recovery lock must remain held while pending outbox content is unresolved');
  await loaded.api.deleteWorkspaceEntities(owner);
}

// A recovery journal with a matching owner/generation/cursor/outbox fingerprint
// may acknowledge the exact pending sequence after the caller has verified the
// published snapshot read-back.
{
  const owner='entity-delta-recovery-proven-outbox-owner';
  const state={schema:3,streams:[{id:'proven-outbox-stream',name:'Commerce'}],
    subjects:[{id:'proven-outbox-subject',streamId:'proven-outbox-stream',name:'Accounting'}],
    topics:[{id:'proven-outbox-topic',subjectId:'proven-outbox-subject',name:'Remote baseline'}],
    history:[],exams:[],settings:{}};
  const features={version:1,journal:[],papers:[],goals:[],studyLogs:[]};
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(state)],
    ['recall.study.features.v1',JSON.stringify(features)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true);
  await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});
  const cursor=await loaded.api.initializeWorkspaceEntityDeltaCursor(owner,0,'proven-outbox-baseline',true);
  assert.equal(cursor.ok,true);
  const pending=await loaded.api.writeWorkspaceEntityChanges(owner,[
    {collection:'topics',id:'proven-outbox-topic',operation:'put',position:0,
      value:{id:'proven-outbox-topic',subjectId:'proven-outbox-subject',name:'PARKED LOCAL EDIT'}}
  ],{operationId:'proven-outbox-operation'});
  assert.equal(pending.count,1);
  // DLA-10B's durable operation envelope shares the IndexedDB outbox store but
  // has its own owner-scoped namespace. DLA-09 recovery must not erase it as a
  // side effect of retiring the exact proof-bound Delta operation.
  const sharedOutboxRows=idb.databases.get('nexus-workspace-v1').stores.get('outbox');
  const workspaceEnvelope={
    key:'workspace-operation-outbox:'+encodeURIComponent(owner)+':dla09-envelope-operation',
    kind:'workspace-operation',recordVersion:1,protocolVersion:1,
    ownerId:owner,operationId:'dla09-envelope-operation',
    operationType:'workspace-change',payloadVersion:1,
    generation:cursor.generation,workspaceRevision:cursor.workspaceRevision,
    baseRevision:1,targetRevision:null,sequence:1,dependsOn:[],
    supersededOperationIds:[],supersededOperationCount:0,
    requestHash:'a'.repeat(64),payload:{schema:3},changes:[],
    trackerRoot:{},featureRoot:{},replaceEntities:false,
    createdAt:'dla09-envelope-created',updatedAt:'dla09-envelope-created',
    attemptCount:0,lastAttemptAt:null,nextAttemptAt:null,lastErrorCode:null,
    deliveryState:'pending',acknowledgement:null
  };
  sharedOutboxRows.set(workspaceEnvelope.key,workspaceEnvelope);
  idb.sortedKeys.delete(sharedOutboxRows);
  const recoveryState=await loaded.api.readWorkspaceEntityDeltaRecoveryState(owner);
  assert.equal(recoveryState.ok,true);
  assert.equal(recoveryState.outbox.groupCount,1);
  assert.equal(recoveryState.outbox.highWatermark,recoveryState.outbox.throughSequence);
  assert.match(recoveryState.outbox.digest,/^[a-f0-9]{64}$/i);
  const proof={
    ownerId:owner,activeGeneration:recoveryState.activeGeneration,
    workspaceRevision:recoveryState.workspaceRevision,
    throughSequence:recoveryState.outbox.throughSequence,
    groupCount:recoveryState.outbox.groupCount,
    changeCount:recoveryState.outbox.changeCount,
    digest:recoveryState.outbox.digest,localPayloadDigest:'f'.repeat(64),
    cursor:{
      generation:recoveryState.cursor.generation,
      publishRevision:recoveryState.cursor.publishRevision,
      acknowledgedSequence:recoveryState.cursor.acknowledgedSequence,
      remoteHeadRevision:recoveryState.cursor.remoteHeadRevision,
      snapshotUpdatedAt:recoveryState.cursor.snapshotUpdatedAt,
      requiresPull:recoveryState.cursor.requiresPull
    }
  };
  const active=await loaded.api.readWorkspaceEntities(owner);
  assert.equal(active.state.topics[0].name,'PARKED LOCAL EDIT');
  const intentId='nexus-recovery-proven-outbox';
  const digest='c'.repeat(64);
  const begun=await loaded.api.beginWorkspaceEntityRecovery(owner,{
    intentId,candidateDigest:digest,baseUpdatedAt:'proven-outbox-baseline',
    expectedHeadRevision:0,snapshotRevision:0,conflicts:[],
    payloadMetadata:{schema:4},pendingOutboxProof:proof
  });
  assert.equal(begun.ok,true);
  const staged=await loaded.api.migrateWorkspaceEntities(owner,active.state,active.featureState,{
    expectedRevision:loaded.api.getStatus().revision,
    deferActivation:true,recoveryIntentId:intentId,recoveryCandidateDigest:digest
  });
  assert.equal(staged.staged,true);
  // A realistic old-generation cleanup backlog must not hold the successful
  // recovery commit open after its new generation and cursor are already durable.
  const staleGeneration='000000000000-stale-recovery-generation';
  const staleGenerationPrefix='workspace-entity:'+encodeURIComponent(owner)+
    ':'+encodeURIComponent(staleGeneration)+':';
  const workspaceRows=idb.databases.get('nexus-workspace-v1').stores.get('workspaces');
  for(let index=0;index<2000;index++){
    const key=staleGenerationPrefix+'topics:'+String(index).padStart(5,'0');
    workspaceRows.set(key,{key,ownerId:owner,generation:staleGeneration,entityRow:true,
      collection:'topics',entityId:'stale-recovery-'+index});
  }
  // Direct fixture writes bypass FakeObjectStore.put(), which normally invalidates
  // the cached key order used by bounded getAll() range queries.
  idb.sortedKeys.delete(workspaceRows);
  const staleRowsRemain=()=>[
    ...idb.databases.get('nexus-workspace-v1').stores.get('workspaces').keys()
  ].some(key=>key.startsWith(staleGenerationPrefix));
  const publication={verified:true,updated_at:'proven-outbox-published',
    snapshotRevision:0,headRevision:0,compactedThroughRevision:0,storageMode:'jsonb'};
  const entries=[
    {key:'recall.study.tracker.v1',value:JSON.stringify(active.state)},
    {key:'recall.study.features.v1',value:JSON.stringify(active.featureState)},
    {key:'nexus.test.recovery.queue',value:JSON.stringify({pending:{}})},
    {key:'nexus.test.recovery.base',value:JSON.stringify({[owner]:{
      state:active.state,featureState:active.featureState,serverVersion:publication.updated_at}})},
    {key:'nexus.test.recovery.stamp',value:JSON.stringify({[owner]:publication.updated_at})},
    {key:'nexus.test.recovery.conflicts',value:JSON.stringify({[owner]:[]})}
  ];
  const missingReadback=await loaded.api.markWorkspaceEntityRecoveryPublished(owner,intentId,publication);
  assert.equal(missingReadback.ok,false,
    'a pending outbox must not advance its recovery journal on publication/RPC success alone');
  assert.equal(missingReadback.reason,'recovery_remote_readback_proof_required');
  const stagedIntent=await loaded.api.readWorkspaceEntityRecovery(owner);
  assert.ok(stagedIntent&&stagedIntent.intent&&stagedIntent.intent.key);
  const migrationMetaForProof=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta');
  migrationMetaForProof.set(stagedIntent.intent.key,{...stagedIntent.intent,phase:'published',publication});
  await assert.rejects(()=>loaded.api.commitWorkspaceEntityRecovery(owner,intentId,entries,digest),
    /exact remote snapshot read-back proof is missing or invalid/,
    'the atomic commit must independently reject a journal advanced without exact read-back proof');
  migrationMetaForProof.set(stagedIntent.intent.key,stagedIntent.intent);
  const falsePreservationPublication={...publication,remoteReadbackProof:{
    proofVersion:1,remoteReadbackVerified:true,pendingLocalChangesPreserved:false,
    pendingLocalChangeCount:0,ownerId:owner,candidateDigest:digest,remotePayloadDigest:digest,
    snapshotUpdatedAt:publication.updated_at,snapshotRevision:0,headRevision:0,
    compactedThroughRevision:0,pendingSnapshotProof:null,pendingOutboxProof:proof
  }};
  const falsePreservation=await loaded.api.markWorkspaceEntityRecoveryPublished(
    owner,intentId,falsePreservationPublication
  );
  assert.equal(falsePreservation.ok,false,
    'a remote read-back without exact pending-change preservation must not advance the journal');
  // Capture the deferred browser task so the test can run and await it
  // deterministically, without relying on a 1.5-second wall-clock timer.
  const deferredPruneCallbacks=[];
  const originalWindowSetTimeout=loaded.context.window.setTimeout;
  loaded.context.window.setTimeout=(callback,delay,...args)=>{
    if(delay===1500){
      deferredPruneCallbacks.push(()=>callback(...args));
      return 0;
    }
    return originalWindowSetTimeout(callback,delay,...args);
  };
  const verifiedPublication={...publication,remoteReadbackProof:{
    proofVersion:1,remoteReadbackVerified:true,pendingLocalChangesPreserved:true,
    pendingLocalChangeCount:1,pendingOutboxOverlayApplied:true,
    ownerId:owner,candidateDigest:digest,remotePayloadDigest:digest,
    snapshotUpdatedAt:publication.updated_at,snapshotRevision:0,headRevision:0,
    compactedThroughRevision:0,pendingSnapshotProof:null,pendingOutboxProof:proof
  }};
  const marked=await loaded.api.markWorkspaceEntityRecoveryPublished(owner,intentId,verifiedPublication);
  assert.equal(marked.ok,true);
  const committed=await loaded.api.commitWorkspaceEntityRecovery(owner,intentId,entries,digest);
  assert.equal(committed.ok,true,'a matching exact outbox proof should permit atomic recovery commit');
  assert.equal(staleRowsRemain(),true,
    'the recovery commit must return before a large inactive-generation cleanup finishes');
  assert.equal(deferredPruneCallbacks.length,1,
    'the committed recovery must schedule exactly one inactive-generation cleanup task');
  const cleanupResult=await deferredPruneCallbacks[0]();
  assert.ok(cleanupResult&&cleanupResult.removed>=2000,
    'the deferred task must remove the synthetic stale generation in bounded batches');
  assert.equal(staleRowsRemain(),false,
    'the inactive generation must be removed after the atomic recovery commit returns');
  const remaining=await loaded.api.readWorkspaceEntityOutboxGroups(owner,0,1000,4096);
  assert.equal(remaining.groups.length,0,
    'only the proof-bound outbox sequence may be acknowledged after the verified recovery commit');
  const committedOutboxRows=idb.databases.get('nexus-workspace-v1').stores.get('outbox');
  const deltaPrefix='workspace-entity-change:'+encodeURIComponent(owner)+':';
  assert.equal([...committedOutboxRows.keys()].some(key=>String(key).startsWith(deltaPrefix)),false,
    'the exact proof-bound Delta changes and markers must be retired in the recovery transaction');
  assert.deepEqual(committedOutboxRows.get(workspaceEnvelope.key),workspaceEnvelope,
    'DLA-09 recovery must preserve the separate DLA-10B operation envelope until its own receipt');
  const finalProjection=await loaded.api.readWorkspaceEntities(owner);
  assert.equal(finalProjection.state.topics[0].name,'PARKED LOCAL EDIT');
  const finalCursor=await loaded.api.readWorkspaceEntityDeltaCursor(owner);
  assert.equal(finalCursor.ok,true);
  assert.equal(finalCursor.cursor.generation,finalProjection.generation,
    'the replacement cursor must point to the atomically activated generation');
  assert.equal(finalCursor.cursor.acknowledgedSequence,proof.throughSequence,
    'the cursor may acknowledge the parked group only after the exact read-back proof');
  const finalRecoveryState=await loaded.api.readWorkspaceEntityDeltaRecoveryState(owner);
  assert.equal(finalRecoveryState.ok,true);
  assert.equal(finalRecoveryState.generationMismatch,false);
  assert.equal(finalRecoveryState.outbox.groupCount,0);
  const postRecovery=await loaded.api.writeWorkspaceEntityChanges(owner,[{
    collection:'topics',id:'proven-outbox-topic',operation:'put',position:0,
    value:{id:'proven-outbox-topic',subjectId:'proven-outbox-subject',name:'POST-RECOVERY EDIT'}
  }],{operationId:'post-recovery-operation'});
  assert.equal(postRecovery.count,1,
    'a new operation must be accepted after the recovery lock is released');
  const postRecoveryGroups=await loaded.api.readWorkspaceEntityOutboxGroups(
    owner,proof.throughSequence,1000,4096);
  assert.equal(postRecoveryGroups.groups.length,1,
    'a new-generation operation appended after recovery must remain visible and must not be swept by old cleanup');
  assert.equal(postRecoveryGroups.groups[0].operationId,'post-recovery-operation');
  assert.equal(postRecoveryGroups.generation,finalProjection.generation);
  const afterPostRecoveryOutboxRows=idb.databases.get('nexus-workspace-v1').stores.get('outbox');
  assert.deepEqual(afterPostRecoveryOutboxRows.get(workspaceEnvelope.key),workspaceEnvelope,
    'the DLA-10B envelope remains intact alongside the new Delta generation');
  await loaded.api.deleteWorkspaceEntities(owner);
}



// DLA-09 isolated proof: a cancelled recovery-generation stage must preserve
// the exact parked outbox group, its owner/generation binding, and the cursor's
// acknowledged sequence across restart and an A→B→A account handoff.
{
  const owner='dla09-cancelled-recovery-outbox-owner';
  const ownerB='dla09-cancelled-recovery-outbox-owner-b';
  const state={schema:3,streams:[{id:'dla09-stream',name:'Commerce'}],
    subjects:[{id:'dla09-subject',streamId:'dla09-stream',name:'Accounting'}],
    topics:[{id:'dla09-topic',subjectId:'dla09-subject',name:'Remote baseline'}],
    history:[],exams:[],settings:{}};
  const features={version:1,journal:[],papers:[],goals:[],studyLogs:[]};
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(state)],
    ['recall.study.features.v1',JSON.stringify(features)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true,'DLA-09 cancellation fixture must initialize durable storage');
  await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});
  const cursor=await loaded.api.initializeWorkspaceEntityDeltaCursor(owner,0,'dla09-cancelled-stage-baseline',true);
  assert.equal(cursor.ok,true);
  const parkedValue={id:'dla09-topic',subjectId:'dla09-subject',name:'PARKED LOCAL EDIT',
    notes:'Exact parked edit must survive interrupted generation staging'};
  const pending=await loaded.api.writeWorkspaceEntityChanges(owner,[{
    collection:'topics',id:'dla09-topic',operation:'put',position:0,value:parkedValue
  }],{operationId:'dla09-parked-operation'});
  assert.equal(pending.count,1);
  const migrationMetaStore=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta');
  const cursorKey=[...migrationMetaStore.keys()].find(key=>
    String(key).includes(encodeURIComponent(owner))&&String(key).includes('cursor'));
  assert.ok(cursorKey,'the owner-bound Delta cursor record must exist');
  const staleCursor={...migrationMetaStore.get(cursorKey),generation:'stale-generation-before-recovery'};
  migrationMetaStore.set(cursorKey,staleCursor);
  const fastCursor=await loaded.api.readWorkspaceEntityDeltaCursor(owner);
  assert.equal(fastCursor.ok,false,'the normal cursor reader must fail closed on a generation mismatch');
  assert.equal(fastCursor.reason,'local_delta_cursor_mismatch');
  const before=await loaded.api.readWorkspaceEntityDeltaRecoveryState(owner);
  assert.equal(before.ok,true,'the recovery reader must still expose the parked outbox on cursor mismatch');
  assert.equal(before.generationMismatch,true);
  assert.equal(before.ownerId,owner);
  assert.equal(before.outbox.groupCount,1);
  assert.equal(before.outbox.groups[0].operationId,'dla09-parked-operation');
  assert.equal(before.cursor.generation,'stale-generation-before-recovery');
  assert.equal(before.cursor.acknowledgedSequence,0);
  const proof={
    ownerId:owner,activeGeneration:before.activeGeneration,
    workspaceRevision:before.workspaceRevision,
    throughSequence:before.outbox.throughSequence,
    groupCount:before.outbox.groupCount,changeCount:before.outbox.changeCount,
    digest:before.outbox.digest,localPayloadDigest:'f'.repeat(64),
    cursor:{
      generation:before.cursor.generation,publishRevision:before.cursor.publishRevision,
      acknowledgedSequence:before.cursor.acknowledgedSequence,
      remoteHeadRevision:before.cursor.remoteHeadRevision,
      snapshotUpdatedAt:before.cursor.snapshotUpdatedAt,
      requiresPull:before.cursor.requiresPull
    }
  };
  const intentId='dla09-cancelled-recovery-intent',candidateDigest='d'.repeat(64);
  const begun=await loaded.api.beginWorkspaceEntityRecovery(owner,{
    intentId,candidateDigest,baseUpdatedAt:'dla09-cancelled-stage-baseline',
    expectedHeadRevision:0,snapshotRevision:0,conflicts:[],
    payloadMetadata:{schema:4},pendingOutboxProof:proof
  });
  assert.equal(begun.ok,true,'the recovery intent must bind the parked outbox proof');
  const activeBefore=await loaded.api.readWorkspaceEntities(owner);
  assert.equal(activeBefore.state.topics[0].name,'PARKED LOCAL EDIT');
  const candidateState={
    ...activeBefore.state,
    // ENTITY_MIGRATION_BATCH_SIZE is 8,000. Exceed it so the first
    // committed batch yields, the injected abort fires, and the next batch is
    // deterministically prevented from starting.
    topics:[parkedValue,...Array.from({length:8200},(_,index)=>({
      id:'dla09-staged-topic-'+index,subjectId:'dla09-subject',
      name:'Staged candidate topic '+index
    }))]
  };
  const controller=new AbortController();
  let rowBatchCommitted=false;
  // Abort from the fake IndexedDB commit hook, after the first 8,000-row batch
  // is durably committed but before migrateWorkspaceEntities resumes after
  // writeBatch(). The diagnostic stage must therefore already have advanced
  // beyond the completed row write, without relying on wall-clock scheduler timing.
  idb.onWriteTransactionComplete=stores=>{
    if(!rowBatchCommitted&&stores.includes('workspaces')){
      rowBatchCommitted=true;
      controller.abort(new Error('Synthetic account handoff during recovery staging.'));
    }
  };
  await assert.rejects(loaded.api.migrateWorkspaceEntities(owner,candidateState,activeBefore.featureState,{
    expectedRevision:loaded.api.getStatus().revision,
    deferActivation:true,recoveryIntentId:intentId,
    recoveryCandidateDigest:candidateDigest,signal:controller.signal
  }),error=>{
    assert.equal(error.name,'AbortError');
    assert.equal(error.code,'NEXUS_SYNC_CANCELLED');
    assert.equal(error.nexusEntityProjectionFailureStage,'generate-rows');
    return true;
  },'the recovery stage must stop immediately after the first committed row batch');
  idb.onWriteTransactionComplete=null;
  assert.equal(rowBatchCommitted,true,
    'the test must inject cancellation only after a real IndexedDB row batch commits');

  const manifestStore=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta');
  const manifest=manifestStore.get('workspace-entities:'+encodeURIComponent(owner));
  assert.ok(manifest,'the active owner manifest must remain present after interrupted staging');
  assert.equal(manifest.status,'ready');
  assert.equal(manifest.activeGeneration,before.activeGeneration);
  assert.equal(manifest.pendingGeneration,null);
  assert.equal(manifest.pendingRecoveryIntentId,null);

  const interruptedIntent=await loaded.api.readWorkspaceEntityRecovery(owner);
  assert.ok(interruptedIntent&&interruptedIntent.intent,
    'the prepared recovery journal must remain durable for a safe retry');
  assert.equal(interruptedIntent.intent.phase,'prepared');
  assert.equal(loaded.api.getStatus().entityRecoveryLocked,true,
    'the owner write lock must remain held while the recovery journal is pending');
  const after=await loaded.api.readWorkspaceEntityDeltaRecoveryState(owner);
  assert.equal(after.ok,true,'the recovery reader must still expose the preserved outbox after staging abort');
  assert.equal(after.ownerId,owner);
  assert.equal(after.activeGeneration,before.activeGeneration);
  assert.equal(after.generationMismatch,true);
  assert.equal(after.cursor.generation,'stale-generation-before-recovery');
  assert.equal(after.outbox.groupCount,1);
  assert.equal(after.outbox.digest,before.outbox.digest);
  assert.equal(after.cursor.acknowledgedSequence,before.cursor.acknowledgedSequence,
    'an interrupted stage must not advance the acknowledged cursor sequence');
  assert.equal(after.outbox.groups[0].operationId,'dla09-parked-operation');
  assert.deepEqual(after.outbox.groups[0].changes[0].value,parkedValue);
  const outboxStore=idb.databases.get('nexus-workspace-v1').stores.get('outbox');
  const markerKey='workspace-entity-change:'+encodeURIComponent(owner)+
    ':op:'+encodeURIComponent('dla09-parked-operation');
  const marker=outboxStore.get(markerKey);
  assert.ok(marker,'the exact operation marker must remain physically durable after cancellation');
  assert.equal(marker.ownerId,owner);
  assert.equal(marker.generation,before.activeGeneration);
  const activeAfter=await loaded.api.readWorkspaceEntities(owner);
  assert.equal(activeAfter.generation,before.activeGeneration);
  assert.equal(activeAfter.state.topics[0].name,'PARKED LOCAL EDIT',
    'the active generation must continue to expose the exact parked edit');

  // A new adapter instance represents a page reload. The journal and outbox
  // must remain recoverable without clearing the pending group or cursor.
  const restarted=loadApi(makeWindow(native,idb));
  assert.equal(await restarted.api.bootstrap(),true);
  const restartedIntent=await restarted.api.readWorkspaceEntityRecovery(owner);
  assert.ok(restartedIntent&&restartedIntent.intent);
  assert.equal(restartedIntent.intent.phase,'prepared');
  const afterRestart=await restarted.api.readWorkspaceEntityDeltaRecoveryState(owner);
  assert.equal(afterRestart.ok,true);
  assert.equal(afterRestart.generationMismatch,true);
  assert.equal(afterRestart.outbox.digest,before.outbox.digest);
  assert.equal(afterRestart.cursor.generation,'stale-generation-before-recovery');
  assert.equal(afterRestart.cursor.acknowledgedSequence,before.cursor.acknowledgedSequence);
  assert.equal(afterRestart.outbox.groups[0].changes[0].value.notes,parkedValue.notes);

  // Switch to an unrelated owner and back. The parked group must remain isolated
  // under Account A's owner/generation prefix and never appear in Account B's view.
  const bState={schema:3,streams:[{id:'dla09-b-stream',name:'B only'}],
    subjects:[],topics:[{id:'dla09-b-topic',name:'ACCOUNT B ONLY'}],history:[],exams:[],settings:{}};
  await restarted.api.commitLocalStorageEntries([
    {key:'nexus.cloud.last-user-id',value:ownerB},
    {key:'recall.study.tracker.v1',value:JSON.stringify(bState)},
    {key:'recall.study.features.v1',value:JSON.stringify(features)}
  ]);
  assert.equal(restarted.context.window.localStorage.getItem('nexus.cloud.last-user-id'),ownerB);
  assert.equal(JSON.parse(restarted.context.window.localStorage.getItem('recall.study.tracker.v1')).topics[0].name,
    'ACCOUNT B ONLY');
  assert.equal(await restarted.api.readWorkspaceEntities(ownerB),null,
    'Account B must not inherit Account A entity projection rows');
  await restarted.api.commitLocalStorageEntries([
    {key:'nexus.cloud.last-user-id',value:owner},
    {key:'recall.study.tracker.v1',value:JSON.stringify(activeBefore.state)},
    {key:'recall.study.features.v1',value:JSON.stringify(activeBefore.featureState)}
  ]);
  const afterReturn=await restarted.api.readWorkspaceEntityDeltaRecoveryState(owner);
  assert.equal(afterReturn.ok,true);
  assert.equal(afterReturn.ownerId,owner);
  assert.equal(afterReturn.activeGeneration,before.activeGeneration);
  assert.equal(afterReturn.generationMismatch,true);
  assert.equal(afterReturn.outbox.digest,before.outbox.digest);
  assert.equal(afterReturn.cursor.generation,'stale-generation-before-recovery');
  assert.equal(afterReturn.cursor.acknowledgedSequence,before.cursor.acknowledgedSequence);
  assert.deepEqual(afterReturn.outbox.groups[0].changes[0].value,parkedValue);
  const finalActive=await restarted.api.readWorkspaceEntities(owner);
  assert.equal(finalActive.generation,before.activeGeneration);
  assert.equal(finalActive.state.topics[0].name,'PARKED LOCAL EDIT');
}

// The storage layer independently checks the staged candidate against the exact
// pending outbox values. A caller-supplied read-back flag/digest cannot clear the
// outbox if the candidate row itself contains a different value.
{
  const owner='entity-delta-recovery-wrong-outbox-candidate-owner';
  const state={schema:3,streams:[{id:'wrong-outbox-stream',name:'Commerce'}],
    subjects:[{id:'wrong-outbox-subject',streamId:'wrong-outbox-stream',name:'Accounting'}],
    topics:[{id:'wrong-outbox-topic',subjectId:'wrong-outbox-subject',name:'Remote baseline'}],
    history:[],exams:[],settings:{}};
  const features={version:1,journal:[],papers:[],goals:[],studyLogs:[]};
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(state)],
    ['recall.study.features.v1',JSON.stringify(features)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true);
  await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});
  const cursor=await loaded.api.initializeWorkspaceEntityDeltaCursor(owner,0,'wrong-outbox-baseline',true);
  assert.equal(cursor.ok,true);
  const parkedValue={id:'wrong-outbox-topic',subjectId:'wrong-outbox-subject',name:'PARKED LOCAL EDIT'};
  const pending=await loaded.api.writeWorkspaceEntityChanges(owner,[
    {collection:'topics',id:'wrong-outbox-topic',operation:'put',position:0,value:parkedValue}
  ],{operationId:'wrong-outbox-operation'});
  assert.equal(pending.count,1);
  const recoveryState=await loaded.api.readWorkspaceEntityDeltaRecoveryState(owner);
  const proof={
    ownerId:owner,activeGeneration:recoveryState.activeGeneration,
    workspaceRevision:recoveryState.workspaceRevision,
    throughSequence:recoveryState.outbox.throughSequence,
    groupCount:recoveryState.outbox.groupCount,
    changeCount:recoveryState.outbox.changeCount,
    digest:recoveryState.outbox.digest,localPayloadDigest:'f'.repeat(64),
    cursor:{
      generation:recoveryState.cursor.generation,
      publishRevision:recoveryState.cursor.publishRevision,
      acknowledgedSequence:recoveryState.cursor.acknowledgedSequence,
      remoteHeadRevision:recoveryState.cursor.remoteHeadRevision,
      snapshotUpdatedAt:recoveryState.cursor.snapshotUpdatedAt,
      requiresPull:recoveryState.cursor.requiresPull
    }
  };
  const active=await loaded.api.readWorkspaceEntities(owner);
  const wrongCandidateState={...active.state,topics:[{
    ...parkedValue,name:'WRONG REMOTE VALUE'
  }]};
  const intentId='nexus-recovery-wrong-outbox-candidate';
  const digest='b'.repeat(64);
  const begun=await loaded.api.beginWorkspaceEntityRecovery(owner,{
    intentId,candidateDigest:digest,baseUpdatedAt:'wrong-outbox-baseline',
    expectedHeadRevision:0,snapshotRevision:0,conflicts:[],
    payloadMetadata:{schema:4},pendingOutboxProof:proof
  });
  assert.equal(begun.ok,true);
  const staged=await loaded.api.migrateWorkspaceEntities(owner,wrongCandidateState,active.featureState,{
    expectedRevision:loaded.api.getStatus().revision,
    deferActivation:true,recoveryIntentId:intentId,recoveryCandidateDigest:digest
  });
  assert.equal(staged.staged,true);
  const publication={verified:true,updated_at:'wrong-outbox-published',
    snapshotRevision:0,headRevision:0,compactedThroughRevision:0,storageMode:'jsonb',
    remoteReadbackProof:{
      proofVersion:1,remoteReadbackVerified:true,pendingLocalChangesPreserved:true,
      pendingLocalChangeCount:1,pendingOutboxOverlayApplied:true,ownerId:owner,
      candidateDigest:digest,remotePayloadDigest:digest,
      snapshotUpdatedAt:'wrong-outbox-published',snapshotRevision:0,headRevision:0,
      compactedThroughRevision:0,pendingSnapshotProof:null,pendingOutboxProof:proof
    }};
  const marked=await loaded.api.markWorkspaceEntityRecoveryPublished(owner,intentId,publication);
  assert.equal(marked.ok,true,
    'the proof envelope may advance only to the published phase; the commit still independently checks exact row content');
  const entries=[
    {key:'recall.study.tracker.v1',value:JSON.stringify(wrongCandidateState)},
    {key:'recall.study.features.v1',value:JSON.stringify(active.featureState)},
    {key:'nexus.test.recovery.queue',value:JSON.stringify({pending:{}})},
    {key:'nexus.test.recovery.base',value:JSON.stringify({[owner]:{
      state:wrongCandidateState,featureState:active.featureState,serverVersion:publication.updated_at}})},
    {key:'nexus.test.recovery.stamp',value:JSON.stringify({[owner]:publication.updated_at})},
    {key:'nexus.test.recovery.conflicts',value:JSON.stringify({[owner]:[]})}
  ];
  await assert.rejects(()=>loaded.api.commitWorkspaceEntityRecovery(owner,intentId,entries,digest),
    /exact pending Delta outbox values are not present in the recovery candidate/,
    'a wrong record value must block the atomic acknowledgement even when the proof digest/flags are present');
  const remaining=await loaded.api.readWorkspaceEntityOutboxGroups(owner,0,1000,4096);
  assert.equal(remaining.groups.length,1,
    'the wrong candidate must not clear the pending outbox group');
  const afterBlockedCommit=await loaded.api.readWorkspaceEntities(owner);
  assert.equal(afterBlockedCommit.state.topics[0].name,'PARKED LOCAL EDIT',
    'the active projection must remain the exact parked value when the candidate proof is false');
  assert.equal(loaded.api.getStatus().entityRecoveryLocked,true,
    'the recovery lock must remain held until exact pending content is proven');
  await loaded.api.deleteWorkspaceEntities(owner);
}

// Waiting for entity synchronization must drain tasks appended while the
// caller is suspended on an earlier task. Otherwise Delta startup can observe a
// transient projection state and incorrectly rebuild it before the incremental
// outbox write has completed.
{
  const owner='entity-sync-wait-race-owner';
  const state={
    schema:3,streams:[{id:'wait-stream',name:'Commerce'}],
    subjects:[{id:'wait-subject',streamId:'wait-stream',name:'Accounting'}],
    topics:[{id:'wait-topic',subjectId:'wait-subject',name:'Baseline topic'}],
    history:[],exams:[],settings:{}
  };
  const features={version:1,journal:[],papers:[],goals:[],studyLogs:[]};
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(state)],
    ['recall.study.features.v1',JSON.stringify(features)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true,'entity-sync wait fixture must initialize durable storage');
  await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});

  let releaseFirst,releaseSecond,waitResolved=false;
  const firstGate=new Promise(resolve=>{releaseFirst=resolve;});
  const secondGate=new Promise(resolve=>{releaseSecond=resolve;});
  const first=loaded.api.syncWorkspaceEntities(owner,[],{durablePromise:firstGate});
  const waiting=loaded.api.waitForWorkspaceEntitySync(owner).then(result=>{
    waitResolved=true;return result;
  });
  const second=loaded.api.syncWorkspaceEntities(owner,[],{durablePromise:secondGate});

  releaseFirst();
  await first;
  await Promise.resolve();
  assert.equal(waitResolved,false,
    'the projection wait must notice and drain a second entity task queued while it awaited the first');
  releaseSecond();
  await second;
  const settled=await waiting;
  assert.equal(settled.ok,true,'the stable queue drain must return the verified active projection');
}

console.log('Nexus IndexedDB storage tests passed: safe migration/retry, auth isolation, durable reload, atomic batches, delete tombstones, delta cursor receipt atomicity, recovery journal restart at prepared/staged/published phases, recovery write locks, failed-write recovery, and account-handoff isolation.');


// DLA-08D: cancellation during projection-readiness preflight must propagate
// immediately instead of falling through to full-workspace serialization.
{
  const appCoreSource=readFileSync(resolve(root,'app-core.js'),'utf8');
  const projectionStart=appCoreSource.indexOf('  window.NexusRebuildEntityProjection=async(options={})=>{');
  const projectionEnd=appCoreSource.indexOf('\n  function notify(',projectionStart);
  assert.ok(projectionStart>=0&&projectionEnd>projectionStart,
    'the projection rebuild entrypoint must be available for isolated cancellation testing');
  const projectionSource=appCoreSource.slice(projectionStart,projectionEnd).trim();
  const controller=new AbortController();
  let serializedValues=0,projectionWrites=0;
  const context={
    window:{
      NexusStorage:{
        isEnabled:()=>true,
        getWorkspaceEntityProjectionReadiness:async()=>{
          controller.abort(new Error('projection readiness cancelled'));
          return {ready:true,generation:'obsolete-generation',workspaceRevision:1,rowCount:1};
        },
        syncWorkspaceEntities:async()=>{projectionWrites++;return {ok:true};}
      }
    },
    localStorage:{getItem:()=> 'projection-cancel-owner'},
    state:{topics:[{id:'large-workspace-record'}]},
    Error,
    JSON:{
      parse:JSON.parse,
      stringify(value){serializedValues++;return JSON.stringify(value);}
    },
    console:{warn(){}}
  };
  vm.runInNewContext(projectionSource,context,{filename:'app-core-projection-cancellation-test.js'});
  await assert.rejects(
    context.window.NexusRebuildEntityProjection({signal:controller.signal}),
    /projection readiness cancelled/,
    'readiness cancellation must propagate rather than fall through to a guarded rebuild'
  );
  assert.equal(serializedValues,0,
    'a cancelled readiness probe must not serialize the large compatibility workspace');
  assert.equal(projectionWrites,0,
    'a cancelled readiness probe must not schedule an IndexedDB projection write');
  console.log('DLA-08D projection-readiness cancellation regression passed.');
}


// DLA-08E: a verified remote update may be applied over a newer local workspace
// revision only when every local mutation is represented by a valid, non-overlapping
// outbox. Position-changing remote mutations in a locally edited collection fail closed.
{
  const owner='delta-remote-apply-with-pending-local-outbox-owner';
  const state={
    schema:3,
    streams:[{id:'delta-stream',name:'Commerce'}],
    subjects:[{id:'delta-subject',streamId:'delta-stream',name:'Accounting'}],
    topics:[
      {id:'topic-local',subjectId:'delta-subject',name:'Original local topic'},
      {id:'topic-remote',subjectId:'delta-subject',name:'Original remote topic'}
    ],
    history:[],exams:[],settings:{theme:'dark'}
  };
  const features={version:1,journal:[],papers:[],goals:[],studyLogs:[],selectedTopicIds:[]};
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(state)],
    ['recall.study.features.v1',JSON.stringify(features)],
    ['nexus.cloud.last-user-id',owner]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true);
  await loaded.api.migrateWorkspaceEntities(owner,state,features,
    {expectedRevision:loaded.api.getStatus().revision});
  const initialCursor=await loaded.api.initializeWorkspaceEntityDeltaCursor(
    owner,0,'delta-local-snapshot-stamp',true);
  assert.equal(initialCursor.ok,true);

  const localState=clone(state);
  localState.topics[0].name='Local edit that must remain queued';
  const markerKey=loaded.api.getWorkspaceEntityRevisionKey(owner);
  await loaded.api.commitLocalStorageEntries([
    {key:'recall.study.tracker.v1',value:JSON.stringify(localState)},
    {key:'recall.study.features.v1',value:JSON.stringify(features)},
    {key:markerKey,value:'1'}
  ]);
  const localProjection=await loaded.api.syncWorkspaceEntities(owner,[
    {collection:'topics',id:'topic-local',operation:'put',position:0,value:localState.topics[0]}
  ],{
    trackerSnapshotJson:JSON.stringify(localState),
    featureSnapshotJson:JSON.stringify(features)
  });
  assert.equal(localProjection.mode,'incremental',
    'a single durable local workspace revision must create an incremental outbox rather than rebuild the projection');

  const beforeApply=await loaded.api.readWorkspaceEntityDeltaCursor(owner);
  assert.equal(beforeApply.ok,true);
  assert.ok(beforeApply.cursor.workspaceRevision<beforeApply.workspaceRevision,
    'the local edit must advance the durable workspace revision while leaving the remote cursor behind');
  const outboxBefore=await loaded.api.readWorkspaceEntityOutboxGroups(
    owner,beforeApply.cursor.acknowledgedSequence,1000,1048576);
  assert.equal(outboxBefore.snapshotRequired,false);
  assert.equal(outboxBefore.groups.length,1);
  assert.equal(outboxBefore.groups[0].changeCount,1);

  const remoteUpdate={
    revision:1,operation_id:'remote-topic-in-place-update',
    changes:[{collection:'topics',id:'topic-remote',operation:'put',position:1,
      value:{...state.topics[1],name:'Remote update at stable position'}}]
  };
  const applied=await loaded.api.applyWorkspaceEntityDeltaGroup(owner,remoteUpdate,0,1);
  assert.equal(applied.ok,true,
    'a remote in-place update to a different entity must apply over a fully verified pending local outbox: '+JSON.stringify(applied));
  assert.equal(applied.applied,1);
  const afterApply=await loaded.api.readWorkspaceEntities(owner);
  assert.equal(afterApply.state.topics.find(topic=>topic.id==='topic-local').name,
    'Local edit that must remain queued');
  assert.equal(afterApply.state.topics.find(topic=>topic.id==='topic-remote').name,
    'Remote update at stable position');
  const afterCursor=await loaded.api.readWorkspaceEntityDeltaCursor(owner);
  assert.equal(afterCursor.ok,true);
  assert.equal(afterCursor.cursor.workspaceRevision,afterCursor.workspaceRevision,
    'successful remote application must align the cursor to the current durable workspace revision');
  assert.equal(afterCursor.cursor.publishRevision,1);
  assert.equal(afterCursor.cursor.acknowledgedSequence,0,
    'applying a remote group must not acknowledge the pending local outbox');
  const outboxAfter=await loaded.api.readWorkspaceEntityOutboxGroups(
    owner,afterCursor.cursor.acknowledgedSequence,1000,1048576);
  assert.equal(outboxAfter.groups.length,1,
    'the independent local edit must remain queued for the outbound publisher');
  assert.equal(outboxAfter.groups[0].changes[0].id,'topic-local');

  const unsafeDelete=await loaded.api.applyWorkspaceEntityDeltaGroup(owner,{
    revision:2,operation_id:'remote-topic-delete-requires-rebase',
    changes:[{collection:'topics',id:'topic-remote',operation:'delete'}]
  },1,2);
  assert.equal(unsafeDelete.ok,false);
  assert.equal(unsafeDelete.snapshotRequired,true);
  assert.equal(unsafeDelete.reason,'local_outbox_position_rebase_required',
    'a delete in a collection with pending local positions must use recovery rather than silently shift queued positions');
  const afterRejectedDelete=await loaded.api.readWorkspaceEntities(owner);
  assert.equal(afterRejectedDelete.state.topics.some(topic=>topic.id==='topic-remote'),true,
    'a rejected position-changing remote mutation must not partially alter the active generation');
  const cursorAfterRejectedDelete=await loaded.api.readWorkspaceEntityDeltaCursor(owner);
  assert.equal(cursorAfterRejectedDelete.cursor.publishRevision,1);
  assert.equal((await loaded.api.readWorkspaceEntityOutboxGroups(
    owner,cursorAfterRejectedDelete.cursor.acknowledgedSequence,1000,1048576)).groups.length,1,
    'the local outbox must remain intact after a rejected remote position change');
  console.log('DLA-08E pending-local-outbox remote-apply regression passed.');
}

{
  const ownerA='account-A',ownerB='account-B',ownerC='account-cap',ownerD='account-save-paths';
  const makeState=(topicId,name)=>({
    schema:3,streams:[{id:'stream-'+topicId,name:'Commerce'}],
    subjects:[{id:'subject-'+topicId,streamId:'stream-'+topicId,name:'Accounting'}],
    topics:[{id:topicId,subjectId:'subject-'+topicId,name,notes:'',reviewCount:0,streak:0,lapses:0}],
    history:[],exams:[],settings:{theme:'dark'}
  });
  const makeFeatures=()=>({version:1,journal:[],papers:[],goals:[],studyLogs:[],
    fsrsSettings:{request_retention:0.9,maximum_interval:120,enable_fuzz:false,w:null}});
  const rootsFor=(state,features)=>({
    trackerRoot:{schema:state.schema,settings:state.settings||{}},
    featureRoot:{version:features.version||1,fsrsSettings:features.fsrsSettings||{}}
  });
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(makeState('topic-A','Initial A'))],
    ['recall.study.features.v1',JSON.stringify(makeFeatures())],
    ['nexus.cloud.last-user-id',ownerA]
  ]);
  const idb=new FakeIndexedDB(),loaded=loadApi(makeWindow(native,idb));
  assert.equal(await loaded.api.bootstrap(),true,'DLA-10B integrated save fixture must initialize durable storage');
  const queue=loadQueueStack(loaded.context),localStorage=loaded.context.window.localStorage;
  const stateA=makeState('topic-A','Initial A'),featuresA=makeFeatures();
  await loaded.api.migrateWorkspaceEntities(ownerA,stateA,featuresA,
    {expectedRevision:loaded.api.getStatus().revision});
  const initialProjection=await loaded.api.readWorkspaceEntities(ownerA);
  assert.ok(initialProjection&&initialProjection.generation,'the initial owner projection must have a verified generation');
  let saveSequence=0;
  const stageWorkspaceCommit=(api,queueApi,storage,owner,state,features,changes,replace=false,extraOptions={})=>{
    const roots=rootsFor(state,features),cards=Object.fromEntries((state.topics||[])
      .filter(topic=>topic&&topic.fsrs).map(topic=>[String(topic.id),topic.fsrs])),entries=[
      {key:'recall.study.tracker.v1',value:JSON.stringify(state)},
      {key:'recall.study.features.v1',value:JSON.stringify(features)},
      {key:'nexus.fsrs.cards.v1',value:JSON.stringify(cards)},
      {key:'nexus.fsrs.settings.v1',value:JSON.stringify(features.fsrsSettings||{})}
    ];
    const revisionKey=api.getWorkspaceEntityRevisionKey(owner);
    if(revisionKey)entries.push({key:revisionKey,value:'dla10b-'+(++saveSequence)});
    const result=queueApi.commitWorkspace(storage,entries,{state,featureState:features},{
      returnOperationPayload:false,entityChanges:changes,trackerRoot:roots.trackerRoot,
      featureRoot:roots.featureRoot,replaceEntities:replace,...extraOptions
    });
    assert.equal(result.queued,true,'signed-in workspace edits must enter the owner-scoped durable queue');
    assert.ok(result.durablePromise&&typeof result.durablePromise.then==='function',
      'commitWorkspace must expose the exact durable transaction promise');
    return {result,roots,state,features,changes,replace};
  };
  const commitAndSync=async(api,queueApi,storage,owner,state,features,changes,replace=false,extraOptions={})=>{
    const staged=stageWorkspaceCommit(api,queueApi,storage,owner,state,features,changes,replace,extraOptions);
    await staged.result.durablePromise;
    let sync=null,syncError=null;
    try{
      sync=await api.syncWorkspaceEntities(owner,changes,{
        trackerRoot:staged.roots.trackerRoot,featureRoot:staged.roots.featureRoot,
        trackerSnapshotJson:JSON.stringify(state),featureSnapshotJson:JSON.stringify(features),
        replace,durablePromise:staged.result.durablePromise
      });
    }catch(error){
      // A full replacement must not bypass DLA-09's receipt-bound recovery
      // boundary when older entity-change groups are still parked. The local
      // snapshot/legacy queue/workspace envelope already committed atomically;
      // projection replay stays blocked until protected recovery reconciles it.
      if(!error||error.code!=='NEXUS_PENDING_OUTBOX_REQUIRES_RECOVERY')throw error;
      syncError=error;
    }
    return {...staged,sync,syncError,projectionSyncBlocked:!!syncError};
  };
  const switchOwner=async(api,storage,owner,state,features)=>{
    const cards=Object.fromEntries((state.topics||[]).filter(topic=>topic&&topic.fsrs)
      .map(topic=>[String(topic.id),topic.fsrs]));
    const durable=api.commitLocalStorageEntries([
      {key:'nexus.cloud.last-user-id',value:owner},
      {key:'recall.study.tracker.v1',value:JSON.stringify(state)},
      {key:'recall.study.features.v1',value:JSON.stringify(features)},
      {key:'nexus.fsrs.cards.v1',value:JSON.stringify(cards)},
      {key:'nexus.fsrs.settings.v1',value:JSON.stringify(features.fsrsSettings||{})}
    ],{workspaceOperations:[]});
    await durable;
    let projection=await api.readWorkspaceEntities(owner);
    if(!projection){
      await api.migrateWorkspaceEntities(owner,state,features,{expectedRevision:api.getStatus().revision});
      projection=await api.readWorkspaceEntities(owner);
    }
    return {ownerId:owner,projection};
  };

  // Import/undo/reset-style replacement is valid before a Delta outbox exists.
  // It must publish a new generation and rebind the unattempted durable envelope.
  const replacementState=clone(stateA);
  replacementState.topics[0].name='Restored topic A';
  const replacementFeatures=clone(featuresA);
  replacementFeatures.papers.push({id:'paper-A1',title:'Imported paper'});
  const replacementCommit=await commitAndSync(loaded.api,queue,localStorage,ownerA,
    replacementState,replacementFeatures,null,true);
  const replacementOutbox=await loaded.api.readWorkspacePendingOperations(ownerA);
  assert.equal(replacementOutbox.ok,true);
  assert.equal(replacementOutbox.operations.length,1);
  assert.equal(replacementOutbox.operations[0].operationId,replacementCommit.result.operation.operationId);
  assert.equal(replacementOutbox.operations[0].replaceEntities,true);
  assert.notEqual(replacementOutbox.operations[0].generation,initialProjection.generation,
    'a replacement save must be rebound to the newly verified entity generation');
  assert.equal(replacementOutbox.operations[0].payload.state.topics[0].name,'Restored topic A');

  // Real app-core review semantics: topic schedule and history row enter one
  // commitWorkspace call, atomically persisting both snapshots and one envelope.
  const reviewedState=clone(replacementState);
  reviewedState.topics[0].name='Reviewed topic A';
  reviewedState.topics[0].reviewCount=1;
  reviewedState.topics[0].fsrs={stability:12,difficulty:5,reps:1,lapses:0,
    lastReview:'2026-11-29',due:'2026-12-06',intervalDays:7};
  const reviewEntry={id:'review-A1',topicId:'topic-A',rating:4,reviewedAt:'2026-11-29',
    intervalDays:7,dueDate:'2026-12-06',note:'Integrated durable review'};
  reviewedState.history.unshift(reviewEntry);
  const reviewChanges=[
    {collection:'topics',id:'topic-A',operation:'put',position:0,value:reviewedState.topics[0]},
    {collection:'history',id:'review-A1',operation:'put',position:0,value:reviewEntry}
  ];
  const reviewCommit=await commitAndSync(loaded.api,queue,localStorage,ownerA,reviewedState,replacementFeatures,reviewChanges,false);
  const reviewSnapshot=await loaded.api.getWorkspace(ownerA);
  assert.equal(reviewSnapshot.state.topics[0].name,'Reviewed topic A');
  assert.equal(reviewSnapshot.state.history[0].id,'review-A1');
  const legacyReview=queue.getPending(localStorage,ownerA);
  assert.equal(legacyReview.operationId,reviewCommit.result.operation.operationId,
    'the legacy snapshot queue must remain readable and point at the same accepted save');
  const reviewOutbox=await loaded.api.readWorkspacePendingOperations(ownerA);
  assert.equal(reviewOutbox.ok,true,'the integrated review envelope must be replayable after projection verification');
  assert.equal(reviewOutbox.operations.length,1);
  assert.equal(reviewOutbox.operations[0].operationId,reviewCommit.result.operation.operationId);
  assert.equal(reviewOutbox.operations[0].ownerId,ownerA);
  assert.equal(reviewOutbox.operations[0].recordVersion,1);
  assert.equal(reviewOutbox.operations[0].protocolVersion,1);
  assert.equal(reviewOutbox.operations[0].generation,replacementOutbox.operations[0].generation);
  assert.equal(reviewOutbox.operations[0].workspaceRevision,reviewSnapshot.workspaceRevision);
  assert.deepEqual(reviewOutbox.operations[0].changes.map(change=>change.collection),['topics','history']);
  assert.deepEqual(reviewOutbox.operations[0].payload.state.topics[0].fsrs,reviewedState.topics[0].fsrs,
    'the review operation payload must include its FSRS memory update in the same logical commit');
  assert.match(reviewOutbox.operations[0].requestHash,/^[a-f0-9]{64}$/);
  assert.deepEqual(reviewOutbox.operations[0].supersededOperationIds,[replacementCommit.result.operation.operationId]);

  // Study Hub uses the same atomic save path; a newer unattempted snapshot may
  // supersede the review snapshot while preserving its exact predecessor ID.
  const hubFeatures=clone(replacementFeatures);
  const journalEntry={id:'journal-A1',title:'Study Hub journal',date:'2026-11-29',content:'Durable entry'};
  hubFeatures.journal.push(journalEntry);
  const hubChanges=[{collection:'journal',id:'journal-A1',operation:'put',position:0,value:journalEntry}];
  const hubCommit=await commitAndSync(loaded.api,queue,localStorage,ownerA,reviewedState,hubFeatures,hubChanges,false);
  const hubOutbox=await loaded.api.readWorkspacePendingOperations(ownerA);
  assert.equal(hubOutbox.ok,true);
  assert.deepEqual(hubOutbox.operations.map(item=>item.operationId),[hubCommit.result.operation.operationId],
    'the latest unattempted Study Hub save should safely supersede the earlier review snapshot');
  assert.deepEqual(hubOutbox.operations[0].supersededOperationIds.slice().sort(),
    [reviewCommit.result.operation.operationId,replacementCommit.result.operation.operationId].sort(),
    'supersession lineage must retain both the direct predecessor and its earlier unattempted predecessor');
  assert.equal(hubOutbox.operations[0].supersededOperationCount,2);
  assert.equal(queue.getPending(localStorage,ownerA).operationId,hubCommit.result.operation.operationId,
    'the legacy snapshot queue and versioned envelope must identify the same latest Study Hub save');
  assert.equal(hubOutbox.operations[0].payload.featureState.journal[0].id,'journal-A1');

  // Inject a transaction failure through the actual queue API. Snapshot,
  // legacy queue and operation envelope must all roll back together.
  const beforeFailure=await loaded.api.getWorkspace(ownerA);
  const beforeFailureRevision=loaded.api.getStatus().revision;
  const beforeFailureOutbox=await loaded.api.readWorkspacePendingOperations(ownerA);
  const durableLegacyQueueBefore=native.getItem(queue.KEY);
  const durableCardsBefore=native.getItem('nexus.fsrs.cards.v1');
  const durableFsrsSettingsBefore=native.getItem('nexus.fsrs.settings.v1');
  const failedState=clone(reviewedState);
  failedState.topics[0].name='This write must roll back';
  const failedChanges=[{collection:'topics',id:'topic-A',operation:'put',position:0,value:failedState.topics[0]}];
  const failedStage=stageWorkspaceCommit(loaded.api,queue,localStorage,ownerA,
    failedState,hubFeatures,failedChanges,false);
  idb.failNextWrite=true;
  await assert.rejects(failedStage.result.durablePromise,/Synthetic IndexedDB quota\/transaction failure/,
    'the integrated queue commit must expose the failed atomic IndexedDB transaction');
  const afterFailure=await loaded.api.getWorkspace(ownerA);
  assert.deepEqual(afterFailure.state,beforeFailure.state,
    'a failed integrated transaction must not publish a new owner-scoped snapshot');
  assert.equal(afterFailure.workspaceRevision,beforeFailure.workspaceRevision,
    'a failed integrated transaction must not advance the durable workspace revision');
  assert.equal(loaded.api.getStatus().revision,beforeFailureRevision,
    'a failed integrated transaction must not advance the IndexedDB commit revision');
  const afterFailureOutbox=await loaded.api.readWorkspacePendingOperations(ownerA);
  assert.deepEqual(afterFailureOutbox.operations.map(item=>item.operationId),
    beforeFailureOutbox.operations.map(item=>item.operationId),
    'a failed integrated transaction must not create an orphan workspace-operation envelope');
  assert.equal(native.getItem(queue.KEY),durableLegacyQueueBefore,
    'a failed integrated transaction must not persist an orphan legacy snapshot queue update');
  assert.equal(native.getItem('nexus.fsrs.cards.v1'),durableCardsBefore,
    'a failed integrated transaction must not persist an orphan FSRS card-cache update');
  assert.equal(native.getItem('nexus.fsrs.settings.v1'),durableFsrsSettingsBefore,
    'a failed integrated transaction must not persist an orphan FSRS settings-cache update');
  assert.equal(queue.getPending(localStorage,ownerA).payload.state.topics[0].name,'This write must roll back',
    'the in-memory legacy queue may retain the retry candidate without claiming it was durable');
  const retryResult=await loaded.api.flush();
  assert.equal(retryResult.durable,true,'a failed local transaction must remain retryable');
  const retrySync=await loaded.api.syncWorkspaceEntities(ownerA,failedChanges,{
    trackerRoot:rootsFor(failedState,hubFeatures).trackerRoot,
    featureRoot:rootsFor(failedState,hubFeatures).featureRoot,
    trackerSnapshotJson:JSON.stringify(failedState),featureSnapshotJson:JSON.stringify(hubFeatures),
    replace:false,durablePromise:Promise.resolve(retryResult)
  });
  assert.equal(retrySync.ownerId,ownerA);
  const retryOutbox=await loaded.api.readWorkspacePendingOperations(ownerA);
  assert.equal(retryOutbox.ok,true);
  assert.equal(retryOutbox.operations.length,1);
  assert.equal(retryOutbox.operations[0].payload.state.topics[0].name,'This write must roll back');
  assert.deepEqual(JSON.parse(native.getItem('nexus.fsrs.cards.v1')),
    Object.fromEntries(failedState.topics.filter(topic=>topic&&topic.fsrs).map(topic=>[String(topic.id),topic.fsrs])),
    'the retry must commit the derived FSRS card cache with the tracker snapshot');
  assert.deepEqual(JSON.parse(native.getItem('nexus.fsrs.settings.v1')),hubFeatures.fsrsSettings,
    'the retry must commit FSRS settings with the Study Hub snapshot');
  assert.deepEqual(retryOutbox.operations[0].supersededOperationIds.slice().sort(),
    [hubCommit.result.operation.operationId,reviewCommit.result.operation.operationId,
      replacementCommit.result.operation.operationId].sort(),
    'a retry must preserve the full transitive supersession lineage');
  assert.equal(retryOutbox.operations[0].supersededOperationCount,3);
  const retryWorkspace=await loaded.api.getWorkspace(ownerA);
  const retryProjection=await loaded.api.readWorkspaceEntities(ownerA);
  assert.equal(retryOutbox.operations[0].workspaceRevision,retryWorkspace.workspaceRevision,
    'the retried envelope must bind to the exact committed workspace revision');
  assert.equal(retryOutbox.operations[0].generation,retryProjection.generation,
    'the retried envelope must bind to the active owner generation');
  assert.equal(queue.getPending(localStorage,ownerA).operationId,retryOutbox.operations[0].operationId,
    'the legacy queue and retried versioned envelope must remain operation-identical');

  // A→B→A account switching must reuse each owner's own projection and never
  // force a normal replacement over a pending Delta outbox.
  const stateB=makeState('topic-B','Initial B'),featuresB=makeFeatures();
  const switchB=await switchOwner(loaded.api,localStorage,ownerB,stateB,featuresB);
  assert.ok(switchB.projection&&switchB.projection.generation,'first-time B must establish its own projection');
  const bState=clone(stateB);
  bState.topics[0].name='B durable edit';
  const bChanges=[{collection:'topics',id:'topic-B',operation:'put',position:0,value:bState.topics[0]}];
  const bCommit=await commitAndSync(loaded.api,queue,localStorage,ownerB,bState,featuresB,bChanges,false);
  const bRead=await loaded.api.readWorkspacePendingOperations(ownerB);
  assert.equal(bRead.ok,true);
  assert.deepEqual(bRead.operations.map(item=>item.operationId),[bCommit.result.operation.operationId],
    'account B must read only its own integrated durable operation');

  const returnA=await switchOwner(loaded.api,localStorage,ownerA,failedState,hubFeatures);
  assert.ok(returnA.projection&&returnA.projection.generation,'B→A must reuse A’s owner-scoped projection');
  const crossAccountRead=await loaded.api.readWorkspacePendingOperations(ownerB);
  assert.equal(crossAccountRead.ok,false,'an inactive account must not read another session’s workspace outbox');
  const aReturn=await loaded.api.readWorkspacePendingOperations(ownerA);
  assert.equal(aReturn.ok,true);
  const aReturnWorkspace=await loaded.api.getWorkspace(ownerA);
  assert.ok(Number.isSafeInteger(Number(aReturn.operations[0].storageRevision))&&
    Number(aReturn.operations[0].storageRevision)<=Number(aReturnWorkspace.revision),
    'the operation must retain its original commit revision while the current owner row may be rewritten');
  assert.deepEqual(aReturn.operations.map(item=>item.operationId),[retryOutbox.operations[0].operationId],
    'returning to A must recover A’s own durable operation without B data');
  const returnB=await switchOwner(loaded.api,localStorage,ownerB,bState,featuresB);
  assert.ok(returnB.projection&&returnB.projection.generation,'A→B must reuse B’s separate projection');
  const bReturn=await loaded.api.readWorkspacePendingOperations(ownerB);
  assert.equal(bReturn.ok,true);
  assert.deepEqual(bReturn.operations.map(item=>item.operationId),[bCommit.result.operation.operationId],
    'returning to B must recover B’s separate owner-scoped operation');

  // Account deletion must clear both the legacy owner queue and the separate
  // workspace-operation namespace, while leaving account A's records intact.
  queue.forgetAccount(localStorage,ownerB,[
    {key:'recall.study.tracker.v1',value:null},
    {key:'recall.study.features.v1',value:null},
    {key:'nexus.fsrs.cards.v1',value:null},
    {key:'nexus.fsrs.settings.v1',value:null}
  ]);
  await loaded.api.flush();
  const deletedB=await loaded.api.deleteWorkspaceEntities(ownerB);
  assert.equal(deletedB.workspaceOutboxRowsRemoved,1,
    'account deletion must remove the separate workspace-operation outbox namespace');
  assert.equal(queue.getPending(localStorage,ownerB),null,
    'account deletion must remove the legacy pending snapshot queue for the deleted owner');
  assert.equal(native.getItem('nexus.fsrs.cards.v1'),null,
    'account deletion must remove the active account FSRS card cache');
  assert.equal(native.getItem('nexus.fsrs.settings.v1'),null,
    'account deletion must remove the active account FSRS settings cache');
  const remainingBEnvelopes=Array.from(idb.databases.get('nexus-workspace-v1').stores.get('outbox').values())
    .filter(item=>item&&item.kind==='workspace-operation'&&item.ownerId===ownerB);
  assert.equal(remainingBEnvelopes.length,0,'deleted-account operation envelopes must be physically removed');
  assert.equal(await loaded.api.getWorkspace(ownerB),null,'deleted account workspace snapshots must be removed');
  const afterDeleteB=await loaded.api.readWorkspacePendingOperations(ownerB);
  assert.equal(afterDeleteB.ok,false,'a deleted owner must remain fenced from workspace-outbox reads');
  await switchOwner(loaded.api,localStorage,ownerA,failedState,hubFeatures);
  const afterDeleteA=await loaded.api.readWorkspacePendingOperations(ownerA);
  assert.equal(afterDeleteA.ok,true,'deleting B must not remove A’s durable operation');
  assert.deepEqual(afterDeleteA.operations.map(item=>item.operationId),[retryOutbox.operations[0].operationId]);

  // Cursor and generation checks are owner-bound. A stale cursor or stale
  // envelope generation must block reads rather than being silently replayed.
  const initializedCursor=await loaded.api.initializeWorkspaceEntityDeltaCursor(
    ownerA,0,'dla10b-integrated-baseline',true);
  assert.equal(initializedCursor.ok,true);
  const cursorBoundRead=await loaded.api.readWorkspacePendingOperations(ownerA);
  assert.equal(cursorBoundRead.ok,true);
  assert.equal(cursorBoundRead.cursor.generation,afterDeleteA.operations[0].generation);
  const migrationMeta=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta');
  // A verified recovery commit atomically advances this snapshot fence together
  // with the new generation/cursor. Model that committed state before testing the
  // separate safe rebind of an unattempted workspace-operation envelope.
  const durableWorkspaceA=await loaded.api.getWorkspace(ownerA);
  const manifestEntry=Array.from(migrationMeta.entries()).find(([,value])=>
    value&&value.ownerId===ownerA&&value.status==='ready');
  assert.ok(manifestEntry,'the active owner manifest must exist for the recovery fence setup');
  migrationMeta.set(manifestEntry[0],{...manifestEntry[1],
    sourceWorkspaceSnapshotRevision:Number(durableWorkspaceA.revision)});
  const cursorRecord=initializedCursor.cursor;
  migrationMeta.set(cursorRecord.key,{...cursorRecord,generation:'stale-dla10b-generation'});
  const staleCursorRead=await loaded.api.readWorkspacePendingOperations(ownerA);
  assert.equal(staleCursorRead.ok,false);
  assert.equal(staleCursorRead.reason,'workspace_outbox_cursor_mismatch');
  migrationMeta.set(cursorRecord.key,cursorRecord);
  const outboxRows=idb.databases.get('nexus-workspace-v1').stores.get('outbox');
  const aEnvelope=afterDeleteA.operations[0];
  const aEnvelopeKey='workspace-operation-outbox:'+encodeURIComponent(ownerA)+':'+aEnvelope.operationId;
  outboxRows.set(aEnvelopeKey,{...outboxRows.get(aEnvelopeKey),generation:'stale-dla10b-generation'});
  idb.sortedKeys.delete(outboxRows);
  const staleGenerationRead=await loaded.api.readWorkspacePendingOperations(ownerA);
  assert.equal(staleGenerationRead.ok,false);
  assert.equal(staleGenerationRead.reason,'workspace_outbox_generation_mismatch');
  const projectionBeforeRebind=await loaded.api.waitForWorkspaceEntitySync(ownerA);
  assert.equal(projectionBeforeRebind.ok,true,
    'the projection must be current before testing pending-operation generation rebinding: '+JSON.stringify(projectionBeforeRebind));
  const reboundOperations=await loaded.api.bindWorkspacePendingOperations(ownerA);
  assert.equal(reboundOperations.ok,true,
    'an unattempted, dependency-safe workspace operation must be re-bound after a verified generation replacement: '+JSON.stringify(reboundOperations));
  assert.equal(reboundOperations.boundCount,1,
    'generation recovery must rebind the one safe pending workspace operation');
  const reboundRead=await loaded.api.readWorkspacePendingOperations(ownerA);
  assert.equal(reboundRead.ok,true,
    'the rebound workspace operation must become readable against the verified active generation');
  assert.equal(reboundRead.operations[0].generation,initializedCursor.cursor.generation,
    'the rebound operation must reference the active generation');
  retryOutbox.operations[0].generation=reboundRead.operations[0].generation;
  retryOutbox.operations[0].requestHash=reboundRead.operations[0].requestHash;
  idb.sortedKeys.delete(outboxRows);

  // Reload must reconstruct both the legacy queue and the versioned envelope
  // from durable storage; neither may depend on the old page's in-memory state.
  const reloaded=loadApi(makeWindow(native,idb));
  assert.equal(await reloaded.api.bootstrap(),true,'the integrated workspace and outbox must survive browser reload');
  const reloadedQueue=loadQueueStack(reloaded.context);
  const reloadedStorage=reloaded.context.window.localStorage;
  const getReloadedOutboxRows=()=>idb.databases.get('nexus-workspace-v1').stores.get('outbox');
  const afterReload=await reloaded.api.readWorkspacePendingOperations(ownerA);
  assert.equal(afterReload.ok,true);
  assert.deepEqual(afterReload.operations.map(item=>item.operationId),[retryOutbox.operations[0].operationId]);
  assert.equal(reloadedQueue.getPending(reloaded.context.window.localStorage,ownerA).operationId,
    retryOutbox.operations[0].operationId,'legacy snapshot compatibility must survive reload');
  const beforeOperationAcknowledgement=await reloaded.api.getWorkspace(ownerA);
  assert.ok(Number.isSafeInteger(Number(afterReload.operations[0].storageRevision))&&
    Number(afterReload.operations[0].storageRevision)<=Number(beforeOperationAcknowledgement.revision),
    'the original operation commit revision must remain valid after a later identical workspace-row commit');
  const refusedAcknowledgement=await reloaded.api.acknowledgeWorkspacePendingOperations(ownerA,{
    mode:'snapshot',workspaceRevision:beforeOperationAcknowledgement.workspaceRevision,
    storageRevision:beforeOperationAcknowledgement.revision,
    latestOperationId:retryOutbox.operations[0].operationId,
    latestRequestHash:retryOutbox.operations[0].requestHash,
    latestSequence:retryOutbox.operations[0].sequence,
    snapshotUpdatedAt:'unverified-snapshot'
  });
  assert.equal(refusedAcknowledgement.ok,false,
    'a durable workspace operation must never be acknowledged without verified remote read-back');
  assert.equal(refusedAcknowledgement.reason,'workspace_outbox_remote_delivery_unverified');
  const staleRevisionAcknowledgement=await reloaded.api.acknowledgeWorkspacePendingOperations(ownerA,{
    mode:'snapshot',workspaceRevision:beforeOperationAcknowledgement.workspaceRevision,
    storageRevision:beforeOperationAcknowledgement.revision+1,
    latestOperationId:retryOutbox.operations[0].operationId,
    latestRequestHash:retryOutbox.operations[0].requestHash,
    latestSequence:retryOutbox.operations[0].sequence,
    snapshotUpdatedAt:'verified-snapshot',remoteReadbackVerified:true,localWorkspaceMatched:true
  });
  assert.equal(staleRevisionAcknowledgement.ok,false,
    'a concurrent workspace commit must fence an older snapshot delivery acknowledgement');
  assert.equal(staleRevisionAcknowledgement.reason,'workspace_outbox_workspace_changed');
  const verifiedAcknowledgement=await reloaded.api.acknowledgeWorkspacePendingOperations(ownerA,{
    mode:'snapshot',workspaceRevision:beforeOperationAcknowledgement.workspaceRevision,
    storageRevision:beforeOperationAcknowledgement.revision,
    latestOperationId:retryOutbox.operations[0].operationId,
    latestRequestHash:retryOutbox.operations[0].requestHash,
    latestSequence:retryOutbox.operations[0].sequence,
    snapshotUpdatedAt:'verified-snapshot-readback',remoteReadbackVerified:true,localWorkspaceMatched:true
  });
  assert.equal(verifiedAcknowledgement.ok,true,
    'a verified snapshot should atomically acknowledge the exact latest workspace operation');
  assert.equal(verifiedAcknowledgement.acknowledgedCount,1);
  const acknowledgedOperations=await reloaded.api.readWorkspacePendingOperations(ownerA);
  assert.equal(acknowledgedOperations.ok,true);
  assert.equal(acknowledgedOperations.operations.length,0,
    'acknowledged operations must leave the pending read path after durable commit');
  const acknowledgedRow=getReloadedOutboxRows().get('workspace-operation-outbox:'+encodeURIComponent(ownerA)+':'+retryOutbox.operations[0].operationId);
  assert.equal(acknowledgedRow.deliveryState,'acknowledged');
  assert.equal(acknowledgedRow.acknowledgement.mode,'snapshot');
  assert.equal(acknowledgedRow.acknowledgement.requestHash,retryOutbox.operations[0].requestHash);

  // Run the supported-save matrix before the intentional queue-overflow rejection.
  // The overflow test is the final write in this Fake IndexedDB fixture because its
  // fail-closed 101st operation deliberately leaves a retry candidate in memory.
  // DLA-10B save-path matrix: the UI's topic edits, Study Hub writes, imports,
  // Undo/reset replacements and supported bulk deltas must all resolve to the same
  // owner-scoped snapshot + legacy queue + versioned envelope transaction.
  const pathState=makeState('topic-D','Save-path baseline'),pathFeatures=makeFeatures();
  await switchOwner(reloaded.api,reloadedStorage,ownerD,pathState,pathFeatures);
  const assertSavePath=async(label,staged,state,features,expectedChanges,replace)=>{
    const pending=reloadedQueue.getPending(reloadedStorage,ownerD);
    const outbox=await reloaded.api.readWorkspacePendingOperations(ownerD);
    const workspace=await reloaded.api.getWorkspace(ownerD);
    const projection=await reloaded.api.readWorkspaceEntities(ownerD);
    // Read the persisted manifest directly: a deliberately blocked replacement
    // must not expose a stale projection through readWorkspaceEntities(), but its
    // operation envelope must still be bound to the last committed owner generation.
    const manifest=idb.databases.get('nexus-workspace-v1').stores.get('migrationMeta')
      .get('workspace-entities:'+encodeURIComponent(ownerD));
    assert.ok(manifest&&manifest.ownerId===ownerD&&typeof manifest.activeGeneration==='string'&&manifest.activeGeneration,
      label+' must retain the owner-bound durable projection manifest');
    const rawOperations=Array.from(getReloadedOutboxRows().values())
      .filter(row=>row&&row.kind==='workspace-operation'&&row.ownerId===ownerD&&row.deliveryState!=='acknowledged');
    assert.equal(rawOperations.length,1,label+' must retain exactly one unresolved latest durable operation envelope');
    const operation=rawOperations[0];
    if(staged.projectionSyncBlocked){
      assert.equal(staged.syncError.code,'NEXUS_PENDING_OUTBOX_REQUIRES_RECOVERY',
        label+' may defer only the explicit DLA-09 pending-outbox recovery guard');
      assert.equal(outbox.ok,false,label+' must not expose a stale projection as replayable');
      assert.equal(outbox.reason,'workspace_outbox_projection_stale',
        label+' must remain fenced until the protected recovery path makes the projection current');
      assert.equal(outbox.operations.length,1,label+' must retain the blocked operation for later recovery');
      assert.equal(outbox.operations[0].operationId,operation.operationId,
        label+' fail-closed read must identify the exact retained envelope');
    }else{
      assert.equal(outbox.ok,true,label+' must expose its durable owner-scoped operation outbox');
      assert.equal(outbox.operations.length,1,label+' must leave one unresolved latest operation');
      assert.equal(outbox.operations[0].operationId,operation.operationId,
        label+' readable outbox must identify the exact retained envelope');
    }
    assert.equal(operation.operationId,staged.result.operation.operationId,label+' operation ID must be stable across the commit result and outbox');
    assert.equal(pending?.operationId,operation.operationId,label+' legacy snapshot queue must identify the same accepted save');
    assert.equal(pending?.ownerUserId,ownerD,label+' legacy snapshot queue must remain owner-scoped');
    assert.equal(operation.ownerId,ownerD,label+' versioned envelope must remain owner-scoped');
    assert.equal(Boolean(operation.replaceEntities),replace,label+' must preserve the expected delta/replacement mode');
    assert.equal(operation.recordVersion,1,label+' must retain the versioned envelope record schema');
    assert.equal(operation.protocolVersion,1,label+' must retain the versioned operation protocol');
    assert.match(operation.requestHash||'',/^[a-f0-9]{64}$/,label+' must retain a stable request hash');
    assert.equal(operation.workspaceRevision,workspace.workspaceRevision,label+' envelope must bind to the committed workspace revision');
    assert.equal(operation.generation,manifest.activeGeneration,label+' envelope must bind to the last committed owner projection generation');
    if(staged.projectionSyncBlocked){
      assert.equal(projection,null,label+' must not expose a stale projection while protected outbox recovery is pending');
    }else{
      assert.ok(projection&&projection.generation,label+' must expose a readable verified projection');
      assert.equal(projection.generation,manifest.activeGeneration,label+' readable projection must match the durable manifest generation');
    }
    assert.equal(operation.deliveryState,'pending',label+' must remain pending rather than being falsely acknowledged while projection recovery is blocked');
    const normalizeJson=value=>JSON.parse(JSON.stringify(value));
    assert.deepEqual(normalizeJson(workspace.state),normalizeJson(operation.payload.state),label+' workspace snapshot and operation envelope must commit the same normalized tracker state');
    assert.deepEqual(normalizeJson(workspace.featureState),normalizeJson(operation.payload.featureState),label+' workspace snapshot and operation envelope must commit the same normalized Study Hub state');
    assert.deepEqual(normalizeJson(pending.payload.state),normalizeJson(operation.payload.state),label+' legacy snapshot queue and versioned envelope must carry the exact same tracker snapshot');
    assert.deepEqual(normalizeJson(pending.payload.featureState),normalizeJson(operation.payload.featureState),label+' legacy snapshot queue and versioned envelope must carry the exact same Study Hub snapshot');
    for(const expectedTopic of state.topics||[]){
      const savedTopic=operation.payload.state.topics.find(topic=>topic.id===expectedTopic.id);
      assert.ok(savedTopic,label+' must retain topic '+expectedTopic.id);
      assert.equal(savedTopic.name,expectedTopic.name,label+' must retain the topic name for '+expectedTopic.id);
      if(Object.prototype.hasOwnProperty.call(expectedTopic,'notes'))assert.equal(savedTopic.notes||'',expectedTopic.notes||'',label+' must retain topic notes for '+expectedTopic.id);
    }
    for(const collection of ['papers','journal','studyLogs','goals'])for(const expectedItem of features[collection]||[]){
      assert.ok((operation.payload.featureState[collection]||[]).some(item=>item.id===expectedItem.id),
        label+' must retain Study Hub '+collection+' item '+expectedItem.id);
    }
    if(expectedChanges)assert.deepEqual(normalizeJson(operation.changes.map(change=>change.collection+':'+change.id+':'+change.operation)),expectedChanges,
      label+' must publish the exact bounded entity-change set in its one operation envelope');
    return operation;
  };

  const topicEditState=clone(pathState);
  topicEditState.topics[0].notes='DLA-10B durable topic edit';
  const topicEdit=await commitAndSync(reloaded.api,reloadedQueue,reloadedStorage,ownerD,topicEditState,pathFeatures,[
    {collection:'topics',id:'topic-D',operation:'put',position:0,value:topicEditState.topics[0]}
  ],false);
  await assertSavePath('topic edit',topicEdit,topicEditState,pathFeatures,['topics:topic-D:put'],false);

  const savePathHubFeatures=clone(pathFeatures);
  const savePathHubPaper={id:'paper-D1',name:'Study Hub durable paper',subjectId:'subject-topic-D',kind:'practice',
    date:'2026-11-29',score:80,maxScore:100,duration:45,errorCount:2,weakAreas:'valuation',notes:'Atomic Study Hub save'};
  savePathHubFeatures.papers.push(savePathHubPaper);
  const savePathHubSave=await commitAndSync(reloaded.api,reloadedQueue,reloadedStorage,ownerD,topicEditState,savePathHubFeatures,[
    {collection:'papers',id:'paper-D1',operation:'put',position:0,value:savePathHubPaper}
  ],false);
  await assertSavePath('Study Hub paper',savePathHubSave,topicEditState,savePathHubFeatures,['papers:paper-D1:put'],false);

  const csvImportedState=clone(topicEditState);
  csvImportedState.topics.push({id:'topic-D-csv',subjectId:'subject-topic-D',name:'CSV imported topic',notes:'Imported row',
    custom:true,createdAt:'2026-11-29',lastReviewed:'',lastRating:null,dueDate:'',intervalDays:0,reviewCount:0,
    streak:0,lapses:0,archived:false});
  const csvImport=await commitAndSync(reloaded.api,reloadedQueue,reloadedStorage,ownerD,csvImportedState,savePathHubFeatures,null,true);
  await assertSavePath('CSV import replacement',csvImport,csvImportedState,savePathHubFeatures,null,true);

  const jsonRestoredState=clone(csvImportedState);
  jsonRestoredState.topics[0].name='JSON restored topic';
  const jsonRestoredFeatures=clone(savePathHubFeatures);
  jsonRestoredFeatures.journal.push({id:'journal-D-restore',title:'Restored journal',date:'2026-11-29',content:'Backup restore'});
  const jsonRestore=await commitAndSync(reloaded.api,reloadedQueue,reloadedStorage,ownerD,jsonRestoredState,jsonRestoredFeatures,null,true,
    {archivePending:true,reason:'manual-restore-replace'});
  await assertSavePath('JSON backup restore',jsonRestore,jsonRestoredState,jsonRestoredFeatures,null,true);

  const undoState=clone(csvImportedState);
  const undoSave=await commitAndSync(reloaded.api,reloadedQueue,reloadedStorage,ownerD,undoState,savePathHubFeatures,null,true);
  await assertSavePath('Undo replacement',undoSave,undoState,savePathHubFeatures,null,true);

  const resetState=makeState('topic-D-reset','Reset placeholder');
  resetState.topics=[];resetState.history=[];resetState.exams=[];
  const resetFeatures=makeFeatures();
  const resetSave=await commitAndSync(reloaded.api,reloadedQueue,reloadedStorage,ownerD,resetState,resetFeatures,null,true,
    {archivePending:true,reason:'manual-reset'});
  const resetOperation=await assertSavePath('workspace reset',resetSave,resetState,resetFeatures,null,true);
  assert.equal(resetOperation.payload.state.topics.length,0,'reset must commit the empty topic workspace');
  assert.equal(resetOperation.payload.state.history.length,0,'reset must commit empty review history');

  const bulkState=makeState('topic-D-bulk','Bulk topic A');
  bulkState.topics.push({id:'topic-D-bulk-2',subjectId:'subject-topic-D-bulk',name:'Bulk topic B',notes:'',
    reviewCount:0,streak:0,lapses:0,dueDate:'',archived:false});
  bulkState.history.push({id:'history-D-bulk',topicId:'topic-D-bulk-2',rating:4,reviewedAt:'2026-11-29',
    intervalDays:7,dueDate:'2026-12-06',note:'Bulk deletion dependency'});
  const bulkSeed=await commitAndSync(reloaded.api,reloadedQueue,reloadedStorage,ownerD,bulkState,resetFeatures,null,true);
  await assertSavePath('bulk baseline',bulkSeed,bulkState,resetFeatures,null,true);

  const bulkUpdatedState=clone(bulkState);
  bulkUpdatedState.topics[0].dueDate='2026-11-30';
  bulkUpdatedState.topics[1].dueDate='2026-12-01';
  const bulkUpdate=await commitAndSync(reloaded.api,reloadedQueue,reloadedStorage,ownerD,bulkUpdatedState,resetFeatures,[
    {collection:'topics',id:'topic-D-bulk',operation:'put',position:0,value:bulkUpdatedState.topics[0]},
    {collection:'topics',id:'topic-D-bulk-2',operation:'put',position:1,value:bulkUpdatedState.topics[1]}
  ],false);
  await assertSavePath('bulk topic update',bulkUpdate,bulkUpdatedState,resetFeatures,
    ['topics:topic-D-bulk:put','topics:topic-D-bulk-2:put'],false);

  const bulkDeletedState=clone(bulkUpdatedState);
  bulkDeletedState.topics=bulkDeletedState.topics.filter(topic=>topic.id!=='topic-D-bulk-2');
  bulkDeletedState.history=bulkDeletedState.history.filter(entry=>entry.id!=='history-D-bulk');
  const bulkDelete=await commitAndSync(reloaded.api,reloadedQueue,reloadedStorage,ownerD,bulkDeletedState,resetFeatures,[
    {collection:'topics',id:'topic-D-bulk-2',operation:'delete'},
    {collection:'history',id:'history-D-bulk',operation:'delete'}
  ],false);
  await assertSavePath('bulk topic/history delete',bulkDelete,bulkDeletedState,resetFeatures,
    ['topics:topic-D-bulk-2:delete','history:history-D-bulk:delete'],false);
  console.log('DLA-10B save-path matrix passed: topic edit, review/history pair, Study Hub, CSV/JSON imports, Undo, reset, bulk update/delete, and exact snapshot/queue/envelope binding.');

  // Exercise the hard 100-operation bound and dependency closure. A pending
  // predecessor referenced by an attempted operation must not be discarded.
  const stateC=makeState('topic-C','C0'),featuresC=makeFeatures();
  const switchC=await switchOwner(reloaded.api,reloadedStorage,ownerC,stateC,featuresC);
  assert.ok(switchC.projection&&switchC.projection.generation);
  const c1State=clone(stateC);c1State.topics[0].name='C1';
  const c1=await commitAndSync(reloaded.api,reloadedQueue,reloadedStorage,ownerC,c1State,featuresC,[
    {collection:'topics',id:'topic-C',operation:'put',position:0,value:c1State.topics[0]}
  ],false);
  const c1Key='workspace-operation-outbox:'+encodeURIComponent(ownerC)+':'+c1.result.operation.operationId;
  const c1Envelope=clone(getReloadedOutboxRows().get(c1Key));
  assert.ok(c1Envelope,'the first bounded-queue operation must be durable');
  getReloadedOutboxRows().set(c1Envelope.key,{...c1Envelope,deliveryState:'in_flight',attemptCount:1});
  idb.sortedKeys.delete(getReloadedOutboxRows());
  const c2State=clone(c1State);c2State.topics[0].name='C2';
  const c2=await commitAndSync(reloaded.api,reloadedQueue,reloadedStorage,ownerC,c2State,featuresC,[
    {collection:'topics',id:'topic-C',operation:'put',position:0,value:c2State.topics[0]}
  ],false);
  const c2Key='workspace-operation-outbox:'+encodeURIComponent(ownerC)+':'+c2.result.operation.operationId;
  const c2Envelope=clone(getReloadedOutboxRows().get(c2Key));
  assert.ok(c2Envelope,'the second bounded-queue operation must be durable');
  assert.deepEqual(c2Envelope.dependsOn,[c1.result.operation.operationId],
    'a new operation must depend on the earlier attempted operation rather than superseding it');
  getReloadedOutboxRows().set(c2Envelope.key,{...c2Envelope,deliveryState:'in_flight',attemptCount:1});
  idb.sortedKeys.delete(getReloadedOutboxRows());
  let previousState=c2State;
  const commitCWithoutProjectionSync=async state=>{
    const staged=stageWorkspaceCommit(reloaded.api,reloadedQueue,reloadedStorage,ownerC,state,featuresC,[
      {collection:'topics',id:'topic-C',operation:'put',position:0,value:state.topics[0]}
    ],false);
    await staged.result.durablePromise;
    return staged.result;
  };
  const c3State=clone(previousState);c3State.topics[0].name='C3';
  const c3=await commitCWithoutProjectionSync(c3State);
  const c3Envelope=getReloadedOutboxRows().get('workspace-operation-outbox:'+encodeURIComponent(ownerC)+':'+c3.operation.operationId);
  assert.ok(c3Envelope);
  assert.deepEqual(c3Envelope.dependsOn.slice().sort(),
    [c1.result.operation.operationId,c2.result.operation.operationId].sort(),
    'the full dependency closure, including a pending predecessor of an attempted operation, must be retained');
  getReloadedOutboxRows().set(c3Envelope.key,{...c3Envelope,deliveryState:'in_flight',attemptCount:1});
  idb.sortedKeys.delete(getReloadedOutboxRows());
  previousState=c3State;
  for(let sequence=4;sequence<=100;sequence++){
    const next=clone(previousState);next.topics[0].name='C'+sequence;
    const result=await commitCWithoutProjectionSync(next);
    const key='workspace-operation-outbox:'+encodeURIComponent(ownerC)+':'+result.operation.operationId;
    const row=getReloadedOutboxRows().get(key);
    assert.ok(row,'every operation up to the hard queue bound must be persisted');
    getReloadedOutboxRows().set(key,{...row,deliveryState:'in_flight',attemptCount:1});
    idb.sortedKeys.delete(getReloadedOutboxRows());
    previousState=next;
  }
  const capRows=Array.from(getReloadedOutboxRows().values()).filter(item=>item&&item.kind==='workspace-operation'&&item.ownerId===ownerC);
  assert.equal(capRows.length,100,'the workspace operation queue must never exceed 100 unresolved operations');
  const overflowState=clone(previousState);overflowState.topics[0].name='C101 must not commit';
  const overflow=stageWorkspaceCommit(reloaded.api,reloadedQueue,reloadedStorage,ownerC,overflowState,featuresC,[
    {collection:'topics',id:'topic-C',operation:'put',position:0,value:overflowState.topics[0]}
  ],false);
  await assert.rejects(overflow.result.durablePromise,/transaction|abort/i,
    'a save that would exceed the protected dependency bound must fail closed');
  const afterOverflow=await reloaded.api.getWorkspace(ownerC);
  assert.equal(afterOverflow.state.topics[0].name,previousState.topics[0].name,
    'queue-bound failure must roll back the new workspace snapshot');
  const afterOverflowRows=Array.from(getReloadedOutboxRows().values()).filter(item=>item&&item.kind==='workspace-operation'&&item.ownerId===ownerC);
  assert.equal(afterOverflowRows.length,100,'queue-bound failure must preserve every existing operation');
  assert.ok(afterOverflowRows.some(item=>item.operationId===c1.result.operation.operationId),
    'an unattempted dependency must not be discarded');
  assert.ok(afterOverflowRows.some(item=>item.operationId===c2.result.operation.operationId),
    'an attempted operation must not be discarded');

  console.log('DLA-10B integrated durable saves, all supported app save paths, generation/cursor fencing, rollback, reload, A-B-A, deletion, dependency closure, and queue-bound regressions passed.');
}


// DLA-10D: startup must not scan every entity row before auth resolution. A Delta
// transaction marks a possibly stale compatibility snapshot atomically; only the
// authenticated target owner can recover that generation, and the isolation guard
// remains locked until the exact snapshot commit clears its marker.
{
  const ownerA='dla10d-active-owner-a',ownerB='dla10d-returning-owner-b';
  const stateFor=(owner,name)=>({
    schema:3,streams:[{id:'stream-'+owner,name:'Commerce'}],
    subjects:[{id:'subject-'+owner,streamId:'stream-'+owner,name:'Accounting'}],
    topics:[{id:'topic-'+owner,subjectId:'subject-'+owner,name}],
    history:[],exams:[],settings:{}
  });
  const featuresFor=()=>({version:1,journal:[],papers:[],goals:[],studyLogs:[]});
  const stateA=stateFor(ownerA,'Account A topic'),featuresA=featuresFor();
  const stateB=stateFor(ownerB,'Account B original topic'),featuresB=featuresFor();
  const native=new MemoryStorage([
    ['recall.study.tracker.v1',JSON.stringify(stateA)],
    ['recall.study.features.v1',JSON.stringify(featuresA)],
    ['nexus.cloud.last-user-id',ownerA]
  ]);
  const idb=new FakeIndexedDB();
  const first=loadApi(makeWindow(native,idb));
  assert.equal(await first.api.bootstrap(),true,'DLA-10D storage fixture should bootstrap');
  await first.api.migrateWorkspaceEntities(ownerA,stateA,featuresA,
    {expectedRevision:first.api.getStatus().revision});
  await first.api.commitLocalStorageEntries([
    {key:'nexus.cloud.last-user-id',value:ownerB},
    {key:'recall.study.tracker.v1',value:JSON.stringify(stateB)},
    {key:'recall.study.features.v1',value:JSON.stringify(featuresB)}
  ],{workspaceOperations:[]});
  await first.api.migrateWorkspaceEntities(ownerB,stateB,featuresB,
    {expectedRevision:first.api.getStatus().revision});
  const cursorReady=await first.api.initializeWorkspaceEntityDeltaCursor(
    ownerB,0,'dla10d-account-b-snapshot',true);
  assert.equal(cursorReady.ok,true,'the target account should have a verified Delta cursor');

  let failAfterDeltaCommit=false;
  idb.onWriteTransactionComplete=storeNames=>{
    if(!failAfterDeltaCommit&&storeNames.includes('workspaces')&&
       storeNames.includes('migrationMeta')&&storeNames.includes('outbox')){
      failAfterDeltaCommit=true;
      idb.failNextWrite=true;
    }
  };
  const deltaResult=await first.api.applyWorkspaceEntityDeltaGroup(ownerB,{
    revision:1,operation_id:'dla10d-remote-topic-update',
    changes:[{collection:'topics',id:'topic-'+ownerB,operation:'put',position:0,
      value:{id:'topic-'+ownerB,subjectId:'subject-'+ownerB,name:'Account B recovered topic'}}]
  },0,1);
  idb.onWriteTransactionComplete=null;
  assert.equal(failAfterDeltaCommit,true,'the crash fixture must fail after the Delta transaction commits');
  assert.equal(deltaResult.ok,false,'compatibility refresh failure must not be reported as a completed Delta apply');
  assert.equal(deltaResult.reason,'compatibility_snapshot_refresh_failed');
  const db=idb.databases.get('nexus-workspace-v1');
  const markerKey='workspace-entity-compatibility-hydration:'+encodeURIComponent(ownerB);
  const marker=db.stores.get('migrationMeta').get(markerKey);
  assert.ok(marker&&marker.ownerId===ownerB&&marker.generation,
    'the atomic Delta commit must leave an owner/generation recovery marker');
  assert.equal(first.context.window.NexusWorkspaceHydrationPending,true,
    'a failed compatibility refresh must lock the stale current account');
  assert.equal((await first.api.getWorkspace(ownerB)).state.topics[0].name,'Account B original topic',
    'a failed compatibility write must leave the old compatibility snapshot detectable');

  const cachedA=await first.api.getWorkspace(ownerA);
  await first.api.commitLocalStorageEntries([
    {key:'nexus.cloud.last-user-id',value:ownerA},
    {key:'recall.study.tracker.v1',value:JSON.stringify(cachedA.state)},
    {key:'recall.study.features.v1',value:JSON.stringify(cachedA.featureState)}
  ],{workspaceOperations:[]});
  assert.equal(first.context.window.NexusWorkspaceHydrationPending,false,
    'switching to an account without a pending marker must release the owner-specific startup lock');
  assert.equal(await first.api.readWorkspaceEntities(ownerB),null,
    'the inactive account projection must remain inaccessible through the ordinary reader');

  idb.rangeQueries=[];
  const reloaded=loadApi(makeWindow(native,idb));
  assert.equal(await reloaded.api.bootstrap(),true,'reload should initialize from the local owner snapshot');
  assert.equal(reloaded.context.window.NexusWorkspaceHydrationPending,false,
    'an inactive account marker must not lock the active account workspace');
  assert.equal(idb.rangeQueries.filter(query=>query.store==='workspaces').length,0,
    'ordinary durable-storage bootstrap must not scan paged entity records before auth resolves the target owner');

  const recovery=await reloaded.api.recoverPendingWorkspaceCompatibility(ownerB);
  assert.equal(recovery.ok,true,'authenticated recovery should verify the pending target generation');
  assert.equal(recovery.pending,true);
  assert.equal(recovery.state.topics[0].name,'Account B recovered topic',
    'recovery must return the Delta-committed target account rather than its stale JSON snapshot');
  assert.equal(await reloaded.api.readWorkspaceEntities(ownerB),null,
    'the regular entity reader must still hide the other account while A is active');

  // Selecting B with its old snapshot must retain the isolation lock until the exact
  // generation proof replaces it, even though the authenticated account now matches.
  await reloaded.api.commitLocalStorageEntries([
    {key:'nexus.cloud.last-user-id',value:ownerB},
    {key:'recall.study.tracker.v1',value:JSON.stringify(stateB)},
    {key:'recall.study.features.v1',value:JSON.stringify(featuresB)}
  ],{workspaceOperations:[]});
  assert.equal(reloaded.context.window.NexusWorkspaceHydrationPending,true,
    'the same-account stale snapshot must remain hidden while its entity generation is recovered');
  assert.equal((await reloaded.api.readWorkspaceEntities(ownerB)).state.topics[0].name,
    'Account B recovered topic',
    'the active account may read its own verified projection during recovery');
  const trackerJson=JSON.stringify(recovery.state),featureJson=JSON.stringify(recovery.featureState);
  await reloaded.api.commitLocalStorageEntries([
    {key:'nexus.cloud.last-user-id',value:ownerB},
    {key:'recall.study.tracker.v1',value:trackerJson},
    {key:'recall.study.features.v1',value:featureJson}
  ],{workspaceHydrationRecovery:{
    ...recovery.proof,trackerSnapshotJson:trackerJson,featureSnapshotJson:featureJson
  }});
  assert.equal(db.stores.get('migrationMeta').get(markerKey),undefined,
    'the exact recovery proof must clear the pending marker in the snapshot transaction');
  assert.equal(reloaded.context.window.NexusWorkspaceHydrationPending,false,
    'the isolation lock may clear only after the durable snapshot transaction succeeds');
  const restoredB=await reloaded.api.getWorkspace(ownerB);
  assert.equal(restoredB.ownerId,ownerB);
  assert.equal(restoredB.state.topics[0].name,'Account B recovered topic');
  const projectionReady=await reloaded.api.getWorkspaceEntityProjectionReadiness(ownerB);
  assert.equal(projectionReady.ready,true,
    'snapshot recovery must preserve the workspace revision and keep the entity generation current');
  const bootstrapSource=readFileSync(resolve(root,'nexus-app-bootstrap.js'),'utf8');
  assert.match(bootstrapSource,/NexusStorage\.bootstrap\(\)/);
  assert.doesNotMatch(bootstrapSource,/hydrateEntities:\s*true/);
  const cloudSource=readFileSync(resolve(root,'cloud-sync.js'),'utf8');
  assert.match(cloudSource,/recoverPendingWorkspaceCompatibility/);
  assert.match(cloudSource,/workspaceHydrationRecovery/);
  const guardSource=readFileSync(resolve(root,'workspace-isolation-guard.js'),'utf8');
  assert.match(guardSource,/NexusWorkspaceHydrationPending/);
  assert.match(guardSource,/nexus:workspace-hydration-resolved/);
  console.log('DLA-10D instant startup, crash recovery, and A-B account-isolation regressions passed.');
}
