import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(resolve(root, 'index.html'), 'utf8');
const bootstrap = readFileSync(resolve(root, 'nexus-app-bootstrap.js'), 'utf8');
const appCore = readFileSync(resolve(root, 'app-core.js'), 'utf8');
const studyHub = readFileSync(resolve(root, 'study-hub.js'), 'utf8');
const cloudSync = readFileSync(resolve(root, 'cloud-sync.js'), 'utf8');
const offlineQueue = readFileSync(resolve(root, 'offline-sync-queue.js'), 'utf8');
const durableStorage = readFileSync(resolve(root, 'nexus-storage.js'), 'utf8');
const staticBuild = readFileSync(resolve(root, 'scripts/build.mjs'), 'utf8');
const androidAssetBuild = readFileSync(resolve(root, 'scripts/build-android-assets.mjs'), 'utf8');
const appSource = html + '\n' + appCore + '\n' + studyHub;
const bundle = readFileSync(resolve(root, 'fsrs-bundle.js'), 'utf8');
const backupUtils = readFileSync(resolve(root, 'backup-restore-utils.js'), 'utf8');
const serviceWorker = readFileSync(resolve(root, 'sw.js'), 'utf8');
const inlineHelpers = readFileSync(resolve(root, 'nexus-app-inline.js'), 'utf8');
const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.webmanifest'), 'utf8'));

assert.ok(appCore.includes('window.NexusTrackerEntityPutChange=trackerEntityPutChange') &&
  appCore.includes('window.NexusTrackerEntityDeleteChange=trackerEntityDeleteChange'),
  'Study Hub must use the same tracker entity-change helpers as the core app');
assert.ok(appCore.includes("state=loadState();save({entityChanges:[]})") &&
  appCore.includes("state.settings.theme=$('themeSelect').value;save({entityChanges:[]})"),
  'ordinary startup and theme saves must not rebuild the full entity generation');

const revisionHelperStart=appCore.indexOf('function workspaceEntityRevisionEntry(ownerId){');
const revisionHelperEnd=appCore.indexOf('window.NexusWorkspaceEntityRevisionEntry=workspaceEntityRevisionEntry;',revisionHelperStart);
assert.ok(revisionHelperStart>=0&&revisionHelperEnd>revisionHelperStart,
  'the shared workspace revision-entry helper must be available before snapshot replacement flows');
const revisionHelperSandbox={
  window:{NexusStorage:{getWorkspaceEntityRevisionKey:owner=>'nexus.workspace.entity-revision:'+encodeURIComponent(owner)}},
  localStorage:{getItem:()=> 'account-a'},Date,Math
};
vm.createContext(revisionHelperSandbox);
vm.runInContext(appCore.slice(revisionHelperStart,revisionHelperEnd)+String.fromCharCode(10)+
  'globalThis.createRevisionEntry=workspaceEntityRevisionEntry;',revisionHelperSandbox);
const currentRevisionEntry=revisionHelperSandbox.createRevisionEntry();
assert.equal(currentRevisionEntry.key,'nexus.workspace.entity-revision:account-a',
  'the revision helper must bind the marker to the active account');
assert.match(currentRevisionEntry.value,/^[a-z0-9]+-[a-z0-9]+$/,
  'each snapshot replacement must receive a unique revision marker');
assert.equal(revisionHelperSandbox.createRevisionEntry('account-b').key,
  'nexus.workspace.entity-revision:account-b',
  'account handoff must bind the revision marker to the target owner');
assert.equal(revisionHelperSandbox.createRevisionEntry(null),null,
  'unassigned guest workspaces must not receive an owner-bound revision marker');

const topicSaveStart=appCore.indexOf('function saveTopic(e){');
const topicSaveEnd=appCore.indexOf('  function deleteTopic(id){',topicSaveStart);
assert.ok(topicSaveStart>=0&&topicSaveEnd>topicSaveStart,
  'the primary topic save handler must remain available for entity-sync regression checks');
const topicSaveSource=appCore.slice(topicSaveStart,topicSaveEnd);
assert.ok(topicSaveSource.includes("save({entityChanges:[trackerEntityPutChange('topics',editTopicId?getTopic(editTopicId):state.topics[state.topics.length-1],editTopicId?'keep':'append')]})"),
  'adding or editing a topic must submit an explicit topics entity change to the durable projection');
assert.ok(appCore.includes('window.NexusCloudSync?.noteEntitySyncResult?.(result,null)')&&
  appCore.includes('window.NexusCloudSync?.noteEntitySyncResult?.(null,error)'),
  'successful and failed entity projection saves must be represented in privacy-safe diagnostics');
assert.ok(cloudSync.includes('noteEntitySyncResult:(result,error)=>')&&
  cloudSync.includes("'entity-sync-result'"),
  'the cloud sync diagnostics API must expose the privacy-safe entity projection outcome reporter');

assert.ok(appCore.includes('const revisionEntry=workspaceEntityRevisionEntry();')&&
  appCore.includes('if(revisionEntry)entries.push(revisionEntry);')&&
  appCore.includes('queue.commitWorkspace(localStorage,entries,{state:data,featureState}'),
  'startup curriculum repair must atomically invalidate any prior entity projection');
assert.equal(cloudSync.split('window.NexusWorkspaceEntityRevisionEntry?.(ownerId)').length-1,2,
  'cloud snapshot application and previous-account checkpoints must both advance the owner revision');
assert.equal(studyHub.split('window.NexusWorkspaceEntityRevisionEntry?.()').length-1,2,
  'CSV import and JSON backup restore must atomically invalidate the prior entity generation');
assert.ok(studyHub.includes('window.NexusWorkspaceEntityRevisionEntry?.(owner)'),
  'manual workspace reset must invalidate the prior entity generation for the active account');

for(const asset of ['app-core.js','study-hub.js','cloud-sync.js']){
  assert.ok(bootstrap.includes("'" + asset + "'"),
    'the shared runtime bootstrap must include ' + asset + ' for browser and Android execution');
}
assert.ok(staticBuild.includes("const output = resolve(root, 'dist')")&&
  staticBuild.includes("await cp(join(root, entry.name), join(output, entry.name), { recursive: true });"),
  'the static source build must copy shared application modules into the common dist tree');
assert.ok(androidAssetBuild.includes("const dist = join(root, 'dist')")&&
  androidAssetBuild.includes("patchFile('index.html'")&&
  androidAssetBuild.includes('nexus-app-bootstrap.js'),
  'Android asset preparation must consume the same dist tree and storage-gated shared bootstrap without a separate app-logic fork');
assert.ok(appCore.includes("save({entityChanges:[trackerEntityDeleteChange('history',id)]})") &&
  appCore.includes("const entityChangeCount=1+topicIds.length+historyIds.length+journalIds.length+paperIds.length") &&
  appCore.includes("const entityChangeCount=1+subjectIds.length+topicIds.length+historyIds.length+journalIds.length+paperIds.length"),
  'deleting one history entry must publish only that history entity deletion');
assert.ok(appCore.includes("const persisted=save({replaceEntities:true})") &&
  appCore.includes("state=restored;save({replaceEntities:true})") &&
  appCore.includes("state.history=[];save({replaceEntities:true})") &&
  appCore.includes("state=baseState();save({replaceEntities:true})"),
  'undo, full backup import, full history clear and workspace reset must explicitly rebuild the entity projection');

assert.ok(studyHub.includes('function saveTopicEntityChanges(topics)') &&
  studyHub.includes('if(rows.length>1000)return save({replaceEntities:true})') &&
  studyHub.includes("rows.map(topic=>window.NexusTrackerEntityPutChange('topics',topic,'keep'))"),
  'backlog scheduling, workload balancing and bulk topic edits must publish bounded topic deltas and avoid allocating oversized change sets');
assert.ok(studyHub.includes("window.NexusTrackerEntityDeleteChange('topics',t.id)") &&
  studyHub.includes("window.NexusTrackerEntityDeleteChange('history',h.id)") &&
  studyHub.includes("entityChangeCount<=1000?save({entityChanges:[...chosen.map(t=>window.NexusTrackerEntityDeleteChange('topics',t.id)),...deletedHistory.map(h=>window.NexusTrackerEntityDeleteChange('history',h.id))]}):save({replaceEntities:true})"),
  'bulk deletion must publish topic/history deltas for bounded batches and use replacement for oversized batches');

const coreSaveStart=appCore.indexOf('function save(options={}){');
const coreSaveEnd=appCore.indexOf('window.NexusRebuildEntityProjection=',coreSaveStart);
const coreSaveBody=coreSaveStart>=0&&coreSaveEnd>coreSaveStart?appCore.slice(coreSaveStart,coreSaveEnd):'';
assert.ok(coreSaveBody.includes('window.NexusOfflineSyncQueue.commitWorkspace')&&
  coreSaveBody.includes('window.NexusTrackDurableSave(storage.flush())')&&
  coreSaveBody.includes('durablePromise:durableFlush'),
  'topic edits, review/history pairs, tracker CRUD, and Undo must share the atomic workspace queue and await its durable IndexedDB boundary before reporting Saved');

const hubSaveStart=studyHub.indexOf('function saveFs(entityChanges=[]){');
const hubSaveEnd=studyHub.indexOf('window.NexusFeatureStorageKey=',hubSaveStart);
const hubSaveBody=hubSaveStart>=0&&hubSaveEnd>hubSaveStart?studyHub.slice(hubSaveStart,hubSaveEnd):'';
assert.ok(hubSaveBody.includes('window.NexusOfflineSyncQueue.commitWorkspace')&&
  hubSaveBody.includes('window.NexusTrackDurableSave(storage.flush())')&&
  hubSaveBody.includes('durablePromise:durableFlush'),
  'all ordinary Study Hub changes must use the same durable workspace transaction rather than a second local-only write');

const csvImportStart=studyHub.indexOf('async function importTopicCsv(file){');
const csvImportEnd=studyHub.indexOf('function backupPayload()',csvImportStart);
const csvImportBody=csvImportStart>=0&&csvImportEnd>csvImportStart?studyHub.slice(csvImportStart,csvImportEnd):'';
assert.ok(csvImportBody.includes('commitWorkspace')&&csvImportBody.includes('replaceEntities:true')&&
  csvImportBody.includes('await (window.NexusTrackDurableSave?window.NexusTrackDurableSave(storage.flush()):storage.flush());')&&
  csvImportBody.includes('state=nextState;'),
  'CSV import must commit its owner snapshot, revision, legacy queue and replacement envelope before swapping the in-memory workspace or reporting completion');

const restoreStart=studyHub.indexOf('async function restoreOrMerge(file){');
const restoreEnd=studyHub.indexOf('function formatElapsed(ms)',restoreStart);
const restoreBody=restoreStart>=0&&restoreEnd>restoreStart?studyHub.slice(restoreStart,restoreEnd):'';
assert.ok(restoreBody.includes('commitWorkspace')&&restoreBody.includes("archivePending:mode==='REPLACE'")&&
  restoreBody.includes('await (window.NexusTrackDurableSave?window.NexusTrackDurableSave(storage.flush()):storage.flush());')&&
  restoreBody.includes('committed=true;')&&restoreBody.includes('state=nextState;')&&restoreBody.includes('fsState=nextFeatures;'),
  'JSON MERGE/REPLACE restore must use the shared queue, preserve archived pending state when replacing, and wait for durable commit before applying the restored state');

const resetStart=studyHub.indexOf('resetAll=async function(){');
const resetEnd=studyHub.indexOf('// Gentle reminder check',resetStart);
const resetBody=resetStart>=0&&resetEnd>resetStart?studyHub.slice(resetStart,resetEnd):'';
assert.ok(resetBody.includes('commitWorkspace')&&resetBody.includes('archivePending:true')&&
  resetBody.includes("reason:'manual-reset'")&&
  resetBody.includes('await (window.NexusTrackDurableSave?window.NexusTrackDurableSave(storage.flush()):storage.flush());')&&
  resetBody.includes('state=resetState;fsState=resetFeatures;'),
  'full workspace reset must archive pending work and durably commit the owner-scoped empty replacement before changing the active state');

const appImportStart=appCore.indexOf('async function importBackup(file){');
const appImportEnd=appCore.indexOf('function clearHistory()',appImportStart);
const appImportBody=appImportStart>=0&&appImportEnd>appImportStart?appCore.slice(appImportStart,appImportEnd):'';
assert.ok(appImportBody.includes('save({replaceEntities:true})')&&appImportBody.includes("notify('Backup restored.',true)"),
  'the core JSON backup import must use the same replacement commit and durable-save notification gate');

const undoStartForSave=appCore.indexOf('function undo(){');
const undoEndForSave=appCore.indexOf('function subjectFor',undoStartForSave);
const undoSaveBody=undoStartForSave>=0&&undoEndForSave>undoStartForSave?appCore.slice(undoStartForSave,undoEndForSave):'';
assert.ok(undoSaveBody.includes('const persisted=save({replaceEntities:true});'),
  'Undo must rebuild the owner projection through the same durable workspace commit path');

const bulkStart=studyHub.indexOf('function bulkAction(action){');
const bulkEnd=studyHub.indexOf('function savePaper(e){',bulkStart);
const bulkBody=bulkStart>=0&&bulkEnd>bulkStart?studyHub.slice(bulkStart,bulkEnd):'';
assert.ok(bulkBody.includes('save({entityChanges:')&&bulkBody.includes('save({replaceEntities:true})')&&
  bulkBody.includes('saveTopicEntityChanges(chosen)')&&bulkBody.includes('saveFs();'),
  'supported bulk delete, update and Study Hub scheduling actions must route their tracker and feature changes through the durable save helpers');


const integrationAt = bundle.indexOf('nexus-fsrs.js — glue between Nexus topics');
const coreEnd = integrationAt > 0 ? bundle.lastIndexOf('/*!', integrationAt) : -1;
assert.ok(coreEnd > 0, 'FSRS core and Nexus integration must remain separable for isolated scheduler tests');
const sandbox = { self: {}, Date, Math };
vm.createContext(sandbox);
vm.runInContext(bundle.slice(0, coreEnd), sandbox, { filename: 'fsrs-core.js' });
const Scheduler = sandbox.self.FSRS?.Scheduler;
assert.equal(typeof Scheduler, 'function', 'the FSRS-6 scheduler core must expose Scheduler');

const now = new Date(2026, 9, 19, 12, 0, 0);
const scheduler = new Scheduler({ request_retention: 0.9, maximum_interval: 120, enable_fuzz: false });
const empty = scheduler.emptyCard();
const preview = scheduler.preview(empty, now);
for (const grade of [1, 2, 3, 4]) {
  assert.ok(Number.isInteger(preview[grade]) && preview[grade] >= 1 && preview[grade] <= 120,
    'FSRS preview intervals must be bounded positive whole days');
}
assert.equal(preview[1], 1, 'Again must schedule a one-day retry');
assert.ok(preview[2] <= preview[3] && preview[3] < preview[4],
  'Hard, Good, and Easy intervals must be monotonic');

const firstGood = scheduler.review(empty, 3, now);
assert.ok(firstGood.card.stability > 0 && firstGood.card.difficulty >= 1 && firstGood.card.difficulty <= 10,
  'a saved FSRS review must produce valid memory stability and difficulty');
assert.equal(firstGood.card.reps, 1);
const expectedDue = sandbox.self.FSRS.util.isoDay(sandbox.self.FSRS.util.addDays(now, firstGood.intervalDays));
assert.equal(firstGood.due, expectedDue, 'due date must match the scheduled interval');
assert.ok(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(firstGood.due), 'due date must use YYYY-MM-DD format');

const secondReview = scheduler.review(firstGood.card, 1, new Date(2026, 9, 25, 12, 0, 0));
assert.equal(secondReview.intervalDays, 1, 'Again must reset the next interval to one day');
assert.equal(secondReview.card.reps, 2);
assert.equal(secondReview.card.lapses, 1, 'Again after a prior review must count a lapse');
assert.ok(secondReview.retrievabilityBefore >= 0 && secondReview.retrievabilityBefore <= 1,
  'retrievability must remain a probability');

const strictRetention = new Scheduler({ request_retention: 0.97, maximum_interval: 120, enable_fuzz: false });
const relaxedRetention = new Scheduler({ request_retention: 0.7, maximum_interval: 120, enable_fuzz: false });
assert.ok(strictRetention.preview(empty, now)[3] <= relaxedRetention.preview(empty, now)[3],
  'higher desired retention should not produce a longer interval for the same fresh card');

const capped = new Scheduler({ request_retention: 0.9, maximum_interval: 30, enable_fuzz: false });
const cappedPreview = capped.preview(empty, now);
assert.ok(Object.values(cappedPreview).every(days => days <= 30), 'the configured maximum interval must cap every rating');

const replayed = scheduler.replay([
  { grade: 3, date: '2026-10-21' },
  { grade: 2, date: '2026-10-20' }
]);
assert.equal(replayed.lastReview, '2026-10-21', 'history replay must sort reviews chronologically');

const fsrsRuntimeStart = bootstrap.indexOf('const RUNTIME_ASSETS = [');
const fsrsRuntimeEnd = bootstrap.indexOf('];', fsrsRuntimeStart);
const fsrsRuntimeBody = fsrsRuntimeStart >= 0 && fsrsRuntimeEnd > fsrsRuntimeStart ? bootstrap.slice(fsrsRuntimeStart, fsrsRuntimeEnd) : '';
const fsrsRuntimeAssets = [...fsrsRuntimeBody.matchAll(/'([^']+)'/g)].map(match => match[1]);
assert.ok(!html.includes('<script defer src="./fsrs-bundle.js"></script>') &&
  fsrsRuntimeAssets.indexOf('app-core.js') >= 0 &&
  fsrsRuntimeAssets.indexOf('fsrs-bundle.js') > fsrsRuntimeAssets.indexOf('app-core.js') &&
  fsrsRuntimeAssets.indexOf('fsrs-bundle.js') < fsrsRuntimeAssets.indexOf('study-hub.js'),
  'the FSRS integration must load after tracker core initialization and before Study Hub');
assert.ok(bundle.includes('window.NexusGetFSRSCardsSnapshot = () => JSON.stringify(cardsSnapshot());') &&
  appSource.includes('const fsrsCardsSnapshot=window.NexusGetFSRSCardsSnapshot?.();') &&
  appSource.includes("workspaceEntries.push({key:'nexus.fsrs.cards.v1',value:fsrsCardsSnapshot});"),
  'FSRS memory cache must be staged inside the same durable tracker workspace transaction, not written by a second save hook');
assert.ok(appSource.includes("const fsrsReview=window.NexusFSRS&&typeof window.NexusFSRS.review==='function'") &&
  appSource.includes('if(fsrsReview)t.fsrs=fsrsReview.fsrs;') &&
  appSource.includes("trackerEntityPutChange('topics',t,'keep')") &&
  appSource.includes("trackerEntityPutChange('history',reviewEntry,'prepend')"),
  'a successful review must persist its FSRS memory update, topic schedule, and history row in one durable workspace operation');
assert.ok(appSource.includes('if(fsrsReview&&customDueInput)fsrsReview.fsrs.due=customDueInput;'),
  'a user-selected due date must override the FSRS due date without discarding the memory update before the durable review commit');
assert.ok(bundle.includes('function ensureMigrated()') && bundle.includes('N.migrateTopic(t, hs)'),
  'existing review history must be available for FSRS state migration');
assert.ok(appSource.includes('focus=window.NexusBackupRestoreUtils.sanitizeFocusState(x)'), 'saved focus timestamps must be sanitized before initializing the timer');
assert.ok(appSource.includes('durationSeconds:elapsedSeconds') && appSource.includes('mins=Math.floor(elapsedSeconds/60)'), 'focus history must store exact elapsed seconds and must never round a short session up to one minute');
assert.ok(appSource.includes('function studyLogMinutes(entry)') && appSource.includes('function formatStudyDuration(seconds)'), 'study-time totals and histories must account for saved seconds and format durations precisely');
assert.ok(appSource.includes("rows=[['Date','Whole Minutes','Total Seconds','Type','Note']") && appSource.includes("'Duration: '+formatStudyDuration(studyLogMinutes(l)*60)"), 'study logs and analytics history must expose precise durations');
assert.ok(appSource.includes('function renderStudyLogHistory()') && appSource.includes('max-height:300px;overflow-y:auto') && appSource.includes('data-hub-action="study-history-toggle"'), 'study-time history must live in its own bounded scrolling box with a collapse/expand control');
assert.ok(appSource.includes('body :not(dialog):not(.standalone-screen):not(.menu-pop){overscroll-behavior-y:auto;-webkit-overflow-scrolling:touch}') && appSource.includes('overscroll-behavior-y:auto;touch-action:pan-y;-webkit-overflow-scrolling:touch;border:1px solid var(--border)'), 'all inner vertical lists must hand scroll back to the parent at their top and bottom edges, while the history box opts into native vertical panning');
const studyHubDeleteSectionStart=studyHub.indexOf('function deleteStudyHubRecord(collection,id,options={}){');
const studyHubDeleteSectionEnd=studyHub.indexOf('function renderPlanner(){',studyHubDeleteSectionStart);
const studyHubDelete=studyHubDeleteSectionStart>=0&&studyHubDeleteSectionEnd>studyHubDeleteSectionStart
  ?studyHub.slice(studyHubDeleteSectionStart,studyHubDeleteSectionEnd):'';
assert.ok(appSource.includes('function deleteStudyLog(id)') &&
  appSource.includes('data-hub-action="delete-study-log"') &&
  appSource.includes("deleteStudyHubRecord('studyLogs',id") &&
  studyHubDelete.includes('window.NexusStartUndoFeatureArrayDelete') &&
  studyHubDelete.includes('saveFs([featureEntityDeleteChange(collection,id)])') &&
  studyHubDelete.includes('fsState[collection]=previous;window.NexusCancelUndoAction?.();renderHub();') &&
  appSource.includes('Undo is available for 15 seconds after deletion.'),
  'individual history entries must be confirmed, use the shared Undo snapshot, persist an entity-delete delta, and restore in memory if saving fails');
assert.ok(appSource.includes('function discardFocusSession()') && appSource.includes('data-focus-action="discard"') && appSource.includes('No study time was logged.'), 'an accidental active timer can be discarded without creating a history entry');
assert.ok(appSource.includes('startedAt:new Date(wallStart).toISOString()') && appSource.includes('endedAt:new Date(stoppedAt).toISOString()'), 'new focus logs must retain actual wall-clock start and stop times as well as active duration');
assert.ok(backupUtils.includes('focusActualStartedAt: actualStarted || started') && backupUtils.includes('focusActualStartedAt: cleanTimestamp('), 'actual focus start time must survive local state normalization and backup/restore');
assert.ok(appSource.includes('if(focusStart&&!focusTimer)focusTimer=setInterval(refreshLiveFocusUi,1000);'), 'an active focus timer must restart its refresh interval after a normal page reload');
assert.ok(appSource.includes("const restoreFocusUi=()=>{if(focusStart)openFocusMode();else refreshLiveFocusUi();};") && appSource.includes("document.addEventListener('DOMContentLoaded',restoreFocusUi,{once:true})"), 'an active focus session must reopen the focus clock after the dialog is present in the DOM');
assert.ok(appSource.includes('focusStart=Date.now();focusPausedAt=null;fsState.focusStartedAt=new Date(focusStart).toISOString();fsState.focusActualStartedAt=new Date(focusStart).toISOString();fsState.focusPausedAt=null;saveFs();'), 'starting a new focus session must clear stale pause state and initialize the original wall-clock start before persisting');
assert.ok(serviceWorker.includes("'./nexus-storage.js'") && serviceWorker.includes("'./nexus-app-bootstrap.js'") && serviceWorker.includes("'./nexus-app-inline.js'") && serviceWorker.includes("'./fsrs-bundle.js'") && serviceWorker.includes("'./explore-curriculum.js'") && serviceWorker.includes("'./backup-restore-utils.js'") && serviceWorker.includes("'./offline-sync-queue.js'") && serviceWorker.includes("'./workspace-isolation-guard.js'") && serviceWorker.includes("'./nexus-build-config.js'") && serviceWorker.includes("'./cloud-sync-recovery.js'") && serviceWorker.includes("'./workspace-sync-merge.js'") && serviceWorker.includes("'./entity-delta-sync.js'") && serviceWorker.includes("'./cloud-sync.js'"),
  'offline app shell must cache the storage bootstrap, scheduler, and backup safety helpers');
assert.ok(serviceWorker.includes("const CACHE_PREFIX='nexus-rating-analytics-';") && serviceWorker.includes("const CACHE_NAME=CACHE_PREFIX+'v33';"), 'the service-worker cache must be versioned and scoped to Nexus-owned caches');
const networkFirstSources = serviceWorker.split('const networkFirst=')[1]?.split(';')[0] || '';
assert.ok(networkFirstSources.includes("url.pathname.endsWith('/nexus-storage.js')") && networkFirstSources.includes("url.pathname.endsWith('/nexus-app-bootstrap.js')") && networkFirstSources.includes("url.pathname.endsWith('/nexus-app-inline.js')") && networkFirstSources.includes("url.pathname.endsWith('/explore-curriculum.js')") && networkFirstSources.includes("url.pathname.endsWith('/backup-restore-utils.js')") && networkFirstSources.includes("url.pathname.endsWith('/offline-sync-queue.js')") && networkFirstSources.includes("url.pathname.endsWith('/workspace-isolation-guard.js')") && networkFirstSources.includes("url.pathname.endsWith('/fsrs-bundle.js')") && networkFirstSources.includes("url.pathname.endsWith('/nexus-build-config.js')") && networkFirstSources.includes("url.pathname.endsWith('/cloud-sync-recovery.js')") && networkFirstSources.includes("url.pathname.endsWith('/workspace-sync-merge.js')") && networkFirstSources.includes("url.pathname.endsWith('/entity-delta-sync.js')") && networkFirstSources.includes("url.pathname.endsWith('/cloud-sync.js')"), 'online loads must refresh the durable storage/bootstrap and coupled FSRS/sync helpers while preserving offline cache fallback');
assert.equal(manifest.theme_color, manifest.background_color, 'installed app chrome should blend with the PWA launch surface');
assert.equal(manifest.display, 'standalone', 'the PWA must remain installable in standalone mode');
assert.ok(serviceWorker.includes('if(url.search||!response||response.status!==200||response.type!==\'basic\')return Promise.resolve(response)'), 'OAuth callback and other query-bearing URLs must not be cached');
assert.ok(serviceWorker.includes('event.waitUntil(network.then(()=>undefined,()=>undefined))'), 'background cache refreshes must keep the service worker alive until writes finish');
assert.ok(serviceWorker.includes('return caches.open(CACHE_NAME).then(cache=>cache.put(req,copy)).then(()=>response).catch(()=>response)'), 'cache writes must be awaited and must not discard a successful network response if storage fails');
assert.ok(serviceWorker.includes("url.pathname.startsWith('/api/')"), 'same-origin API responses must bypass the service-worker cache');
assert.ok(serviceWorker.includes('const CORE_APP_SHELL=') && serviceWorker.includes('const OPTIONAL_APP_SHELL=') && serviceWorker.includes('cache.add(new Request(u,{cache:\'reload\'})).catch(()=>{})'), 'optional icons and catalogue failures must not block offline shell installation');

const offlineQueueSource = readFileSync(resolve(root, 'offline-sync-queue.js'), 'utf8');
assert.ok(offlineQueueSource.includes('wordCode*256+next') && offlineQueueSource.includes('returnOperationPayload===false'),
  'large snapshot compression must avoid per-byte phrase strings and callers must be able to skip unused full-payload clones');
assert.ok(appCore.includes('function getHistoryMetrics()') &&
  appCore.includes('window.NexusGetHistoryActivityIndex=()=>getHistoryMetrics()') &&
  appCore.includes('window.NexusGetCachedHistoryActivityIndex=()=>') &&
  appCore.includes('reviewedToday=window.NexusGetCachedHistoryActivityIndex?.()?.byDate.get(todayKey)||0;') &&
  appCore.includes('window.NexusGetOverviewTopicMetrics?.()') &&
  studyHub.includes('window.NexusGetOverviewTopicMetrics=()=>'),
  'Overview history and topic totals must share revision-aware caches while keeping cold reads cache-only until cooperative preparation completes');
assert.ok(appCore.includes('selectTopKCooperative(source,topicVisibleLimit') && appCore.includes('selectTopKCooperative(source,historyVisibleLimit') &&
  appCore.includes('await new Promise(resolve=>setTimeout(resolve,0))') &&
  appCore.includes("const activeView=document.querySelector('.view.active')?.id||'view-overview';"),
  'topic and history screens must retain only the visible top-ranked page, yield during large scans, and refresh only the active view');
assert.ok(appCore.includes('window.NexusCreateTopKCollector=createTopKCollector;') &&
  studyHub.includes('NexusCreateTopKCollector(studyLogHistoryLimit') && studyHub.includes('NexusCreateTopKCollector(40'),
  'Study Hub mastery and study-log history must use the same bounded top-K collector');
assert.ok(studyHub.includes('studyTopicOptionsMarkup(fsState.studyTopicQuery,focusTopicId,150)') &&
  studyHub.includes('if(ts.length<80)ts.push(topic)'),
  'Study Hub topic selectors and global search must cap generated options and rows');
assert.ok(studyHub.includes('for(const record of history){') && studyHub.includes('for(const record of studyLogs){') &&
  !studyHub.includes('const reviews=history.map(') && !studyHub.includes('const sessions=studyLogs.map('),
  'activity analytics must aggregate source records directly instead of allocating full-size wrapper arrays');
const ordinarySaveStart=appCore.indexOf('function save(options={}){');
const ordinarySaveEnd=appCore.indexOf('window.NexusRebuildEntityProjection=',ordinarySaveStart);
const ordinarySaveBody=ordinarySaveStart>=0&&ordinarySaveEnd>ordinarySaveStart
  ?appCore.slice(ordinarySaveStart,ordinarySaveEnd):'';
const catalogueRepairStart=appCore.indexOf('onCatalogLoaded:()=>{');
const catalogueRepairEnd=appCore.indexOf('onCatalogError:',catalogueRepairStart);
const catalogueRepairBody=catalogueRepairStart>=0&&catalogueRepairEnd>catalogueRepairStart
  ?appCore.slice(catalogueRepairStart,catalogueRepairEnd):'';
assert.ok(ordinarySaveBody.length>0 &&
  !ordinarySaveBody.includes('repairCurriculumState(') &&
  !ordinarySaveBody.includes('repairCurriculumStateResult(') &&
  catalogueRepairBody.includes('const result=repairCurriculumStateResult(state);') &&
  catalogueRepairBody.includes('if(result.changed)save({replaceEntities:true});'),
  'curriculum repair must run at data lifecycle boundaries rather than on every routine review save');
assert.ok(appCore.includes('topicIdSet.has(h.topicId)') && appCore.includes('subjectIdSet.has(h.subjectId)'),
  'subject and stream deletion must use constant-time Set membership when removing large topic and history groups');
assert.ok(appCore.includes('function startUndoReview(text,topic,reviewId)') &&
  appCore.includes("startUndoReview('Review recorded.',t,reviewEntry.id)") &&
  appCore.includes("undoState={kind:'state-reference',value:state,streams:state.streams,subjects:state.subjects,topics:state.topics,history:state.history,settings:clone(state.settings)}") && appCore.includes('state.topics=pending.topics;state.history=pending.history;'),
  'single-review and bulk-delete Undo must not deep-clone the full workspace');
assert.ok(appCore.includes('function startUndoTopicEdit(text,topic)') && appCore.includes('function startUndoTopicAdd(text,topicId)') &&
  appCore.includes('function startUndoHistoryChange(text,options={})') && appCore.includes('function startUndoWorkspaceReplace(text)') &&
  appCore.includes("startUndoBulkDelete('Topic deleted.',{silent:true})") &&
  appCore.includes("startUndoTopicEdit('Topic updated.',topic)") &&
  appCore.includes("startUndoTopicAdd('Topic added.',newTopic.id)") &&
  appCore.includes("startUndoHistoryChange('History entry deleted.',{silent:true})") &&
  appCore.includes("startUndoHistoryChange('History cleared.')") &&
  appCore.includes("startUndoWorkspaceReplace('Backup imported.')") &&
  appCore.includes("startUndoWorkspaceReplace('Tracker reset.')"),
  'topic edits/additions/deletions, history clearing/deletion, imports and resets must use lightweight undo records or old-state references');
assert.ok(appCore.includes('function startUndoEntityEdit(text,collection,item,fields)') &&
  appCore.includes('function startUndoEntityAdd(text,collection,itemId)') &&
  appCore.includes('function startUndoArrayReplacement(text,collection,options={})') &&
  appCore.includes('function startUndoArrayItemReplacement(text,collection,index)') &&
  appCore.includes("startUndoEntityEdit('Stream saved.','streams',stream,['name'])") &&
  appCore.includes("startUndoEntityEdit('Subject saved.','subjects',subject,['name','streamId'])") &&
  appCore.includes("startUndoArrayItemReplacement('Exam saved.','exams',index)") &&
  appCore.includes("startUndoArrayReplacement('Exam deleted.','exams',{silent:true})") &&
  !appCore.includes("undoState={kind:'snapshot',value:clone(state)}") &&
  !appCore.includes('function startUndo(text)'),
  'all common CRUD and Undo paths must avoid deep-cloning the complete workspace');
assert.ok(appCore.includes('function deleteTopic(id){') &&
  appCore.includes('function deleteSubject(id){') &&
  appCore.includes('function deleteStream(id){') &&
  appCore.includes('function deleteExam(id){') &&
  !appCore.includes('window.deleteTopic = id => deleteTopic(id)') &&
  !appCore.includes('window.deleteSubject = id => deleteSubject(id)') &&
  !appCore.includes('window.deleteStream = id => deleteStream(id)') &&
  !appCore.includes('window.deleteExam = id => deleteExam(id)') &&
  appCore.includes("startUndoHistoryChange('All history cleared.')") &&
  appCore.includes("startUndoWorkspaceReplace('All data reset.')") &&
  !appCore.includes('This will also remove its history.'),
  'legacy/global controls must route through the current handlers instead of bypassing topic-history retention and lightweight undo');
assert.ok(studyHub.includes('function captureCascadeUndo()') && !studyHub.includes('cascadeUndoState=clone(fsState)') &&
  studyHub.includes('Object.assign(fsState,cascadeUndoState)'),
  'Study Hub cascade undo must retain only changed arrays and the small syllabus-target map');
assert.ok(appCore.includes('window.NexusStartUndoBulkDelete=startUndoBulkDelete;') &&
  appCore.includes('window.NexusStartUndoTopicBatch=startUndoTopicBatch;') &&
  studyHub.includes("window.NexusStartUndoTopicBatch('Overdue backlog rescheduled',over,['dueDate'])") &&
  studyHub.includes("window.NexusStartUndoTopicBatch('Study workload balanced',candidates,['dueDate'])") &&
  studyHub.includes("window.NexusStartUndoTopicBatch('Bulk topic update',chosen"),
  'Study Hub bulk scheduling and metadata updates must retain only the topic fields they mutate');
assert.ok(studyHub.includes("window.NexusStartUndoBulkDelete('Bulk topic deletion')") &&
  studyHub.includes("markDeletedTopics(state,window.NexusCurriculumPacks||[],chosen)") &&
  studyHub.includes('const selectedIds=new Set(fsState.selectedTopicIds)') &&
  !studyHub.includes('startUndo('),
  'Study Hub bulk deletion must use Set-based selection, batched curriculum tombstones and reference-based Undo');
assert.ok(studyHub.includes('const visibleDates=new Set(dates.map') && studyHub.includes('selectedTopics.length<calendarTopicLimit') &&
  !studyHub.includes('activeTopics().filter(t=>t.dueDate===iso'),
  'the review calendar must index its 42-day window in one topic pass and bound selected-day DOM rows');
assert.ok(studyHub.includes('function getTopicHistoryStats()') && studyHub.includes('const stats=getTopicHistoryStats().get(String(t.id))'),
  'Study Hub mastery and planning must reuse a per-topic history index instead of filtering all history for each topic');
assert.ok(studyHub.includes('for(const record of state.history){const date=record&&record.reviewedAt;') && !studyHub.includes('state.history.filter(h=>h.reviewedAt===d)'),
  'the Overview heatmap must count history in one pass rather than rescanning the full history for each day');
assert.ok(bundle.includes('const candidates = state.topics.filter((t) => !t.fsrs && t.reviewCount > 0);') && bundle.includes('if (!candidates.length) return;'),
  'normal render/save cycles must skip FSRS migration history scans after every reviewed topic has a scheduler card');
assert.ok(appSource.includes('id="nexus-mobile-render-performance"') && appSource.includes('@media (hover: none) and (pointer: coarse)') && appSource.includes('backdrop-filter: none !important') && appSource.includes('animation: none !important'),
  'touch-first layouts must reduce sticky-tab blur and per-item entrance animations without changing native scrolling behavior');

const smoothnessStart = html.indexOf('<style id="nexus-touch-scroll-performance">');
const smoothnessEnd = html.indexOf('</style>', smoothnessStart);
const smoothnessStyle = smoothnessStart >= 0 && smoothnessEnd > smoothnessStart
  ? html.slice(smoothnessStart, smoothnessEnd)
  : '';
assert.ok(smoothnessStyle.includes('background-attachment: scroll !important') &&
  smoothnessStyle.includes('backdrop-filter: none !important') &&
  smoothnessStyle.includes('content-visibility: auto') &&
  smoothnessStyle.includes('contain-intrinsic-size: auto 220px') &&
  smoothnessStyle.includes('.topic-grid > .topic-card') &&
  smoothnessStyle.includes('.history-list > .history-entry') &&
  !smoothnessStyle.includes('overflow-y: visible') &&
  !smoothnessStyle.includes('max-height: none'),
  'touch optimizations must reduce repaint/off-screen rendering work without changing existing list geometry or nested scroll areas');
assert.ok(inlineHelpers.includes('let positionFrame = 0;') &&
  inlineHelpers.includes('const startPositionTracking = () => {') &&
  inlineHelpers.includes('const stopPositionTracking = () => {') &&
  inlineHelpers.includes('if (!isOpen() || positionFrame) return;'),
  'the floating menu must attach scroll tracking only while open and coalesce placement to one animation frame');
assert.ok(inlineHelpers.includes("document.addEventListener('touchstart', event => {") &&
  inlineHelpers.includes("{ capture: true, passive: true });") &&
  inlineHelpers.includes("document.addEventListener('touchmove', handleTwoFingerMove, { capture: true, passive: false });") &&
  inlineHelpers.includes("document.removeEventListener('touchmove', handleTwoFingerMove, true);"),
  'one-finger scrolling must not keep a document-wide non-passive touchmove listener; preserve custom two-finger parent scrolling');

assert.ok(studyHub.includes('function ratingAnalyticsSvgMarkup(selection,level,entityId,timelineResult)') &&
  studyHub.includes('function ratingAnalyticsTimelineTableMarkup(selection,level,entityId,timelineResult)') &&
  studyHub.includes('ratingAnalyticsSvgMarkup(selection,level,entityId,timeline)') &&
  studyHub.includes('ratingAnalyticsTimelineTableMarkup(selection,level,entityId,timeline)'),
  'the analytics chart, SVG and count table must reuse one computed timeline rather than filtering a large review history repeatedly');
assert.ok(studyHub.includes('function getRatingAnalyticsEntityId(level,options)'),
  'analytics entity selection must reuse its already-built entity options');
assert.ok(studyHub.includes("ratingOptions=analyticsSection==='presses'?getRatingAnalyticsEntityOptions(ratingLevel,analyticsEntityQuery,150,String(fsState.analyticsRatingEntity||'ALL')):[]"),
  'paper and activity analytics must not build the full review-history entity selector unnecessarily');

assert.ok(durableStorage.includes('const ownerEntry = normalized.find(entry => entry.key === OWNER_KEY);') &&
  durableStorage.includes('ownerEntry.value !== null && ownerEntry.value !== currentOwner') &&
  durableStorage.includes('tx.abort();') &&
  durableStorage.includes('const isOwnerMutation = normalized.some(entry => entry.key === OWNER_KEY);'),
  'account-owner changes must be rejected unless both workspace components are part of the same transaction, with rollback on failure');
assert.ok(offlineQueue.includes('if(value.length>MAX_COMPACT_DECODE_BYTES)return value;') &&
  offlineQueue.includes("oversized.code='NEXUS_OFFLINE_QUEUE_TOO_LARGE'"),
  'the offline queue must never write a compact stream that its decoder will later refuse');
const offlineRecoveryStart = cloudSync.indexOf('async function recoverCachedWorkspaceForOfflineAccount(userId,parentSignal)');
const offlineRecoveryEnd = cloudSync.indexOf('async function initializeSession(s)', offlineRecoveryStart);
const offlineRecovery = offlineRecoveryStart >= 0 && offlineRecoveryEnd > offlineRecoveryStart
  ? cloudSync.slice(offlineRecoveryStart, offlineRecoveryEnd)
  : '';
assert.ok(offlineRecovery.includes("if(currentOwner===userId){") &&
  offlineRecovery.includes("error.code!=='NEXUS_OFFLINE_QUEUE_TOO_LARGE'") &&
  offlineRecovery.includes("rebuildOversizedOfflineQueue(queue,userId,snapshot()") &&
  offlineRecovery.includes("if(oversizedQueueDetected){") &&
  offlineRecovery.includes("durableReadScope.race(accountStorage.getWorkspace(userId)") &&
  offlineRecovery.includes("const pending=queue&&queue.getPending(localStorage,userId);") &&
  offlineRecovery.includes("const base=queue&&queue.getBase(localStorage,userId);") &&
  offlineRecovery.includes("await flushDurableLocalWrites(parentSignal);"),
  'queue recovery must remain owner-scoped for active, IndexedDB, pending-queue, and verified-base restoration paths and flush the restored workspace durably');

assert.ok(studyHub.includes('function openAnalyticsPdfDialog()') &&
  studyHub.includes('function resolvePdfExportSelection(dialog)') &&
  studyHub.includes('function estimatePdfExport(options,dialog)') &&
  studyHub.includes('dialog._pdfDatasetCache') &&
  studyHub.includes('dialog._pdfRangeSelectionCache') &&
  studyHub.includes('function pdfExportLimits()'),
  'PDF export must provide shared web/Android configuration, common timeframes and a device-aware safety estimate');
assert.ok(studyHub.includes("['reviews','sessions','papers','journal']") &&
  studyHub.includes('option value="all">All records') &&
  studyHub.includes('option value="custom">Custom count') &&
  studyHub.includes('tableDescription=(key,allCount)'),
  'PDF detail tables must support independent inclusion and record limits while clearly disclosing any reduced row count');
assert.ok(studyHub.includes('PDF_EXPORT_GRAPH_OPTIONS') &&
  studyHub.includes("dialog.querySelectorAll('[data-pdf-graph]').forEach(input=>{input.checked=true;})") &&
  studyHub.includes("if(graphs.paperTrends)addPdfSection") &&
  studyHub.includes("if(graphs.ratingTimeline)addPdfSection"),
  'all existing report graphs must be selected by default and remain individually selectable');

assert.ok(studyHub.includes("if(isNative){") &&
  studyHub.includes("window.NexusAndroidBridge.printHtml('Nexus Study and Review Difficulty Report',nativeReport)") &&
  studyHub.includes("reportWindow.document.write(report)"),
  'the shared PDF exporter must retain both the browser print flow and Android native print bridge');
assert.ok(studyHub.includes("dialog.addEventListener('change',event=>{if(event.target?.id!=='nexusPdfConfirmLarge')") &&
  !studyHub.includes("dialog.addEventListener('input',()=>updatePdfExportEstimate(dialog));"),
  'export estimates must update on committed control changes without repeatedly rescanning large datasets on each keystroke');

assert.ok(studyHub.includes('async function buildPdfTableRows(') &&
  studyHub.includes('if((index+1)%200===0)') &&
  studyHub.includes('thead{display:table-header-group}') &&
  studyHub.includes('page-break-inside:avoid'),
  'large detailed tables must be built in yielding chunks and paginated with repeating headers and unbroken rows');
assert.ok(studyHub.includes('const activeLimits=pdfExportLimits();') &&
  studyHub.includes('report.length>activeLimits.maxChars') &&
  studyHub.includes('estimatedPages>limits.maxPages||estimatedChars>limits.maxChars') &&
  studyHub.includes('if(preflight.blocked)throw new Error') &&
  studyHub.includes('text.length*6') &&
  studyHub.includes('maxPages:80,maxChars:1500000') &&
  studyHub.includes('maxPages:120,maxChars:2500000') &&
  studyHub.includes('maxPages:240,maxChars:5000000'),
  'PDF generation must be blocked before native or browser rendering when estimated or final output exceeds device safety limits');


assert.ok(studyHub.includes('function pdfScopeOptionsMarkup()') &&
  studyHub.includes('data-pdf-stream=') &&
  studyHub.includes('data-pdf-subject=') &&
  studyHub.includes('dialog.querySelectorAll(\'[data-pdf-stream],[data-pdf-subject]\').forEach(input=>{input.checked=true;})'),
  'PDF export must expose stream and subject checkboxes and select the complete workspace by default');
assert.ok(studyHub.includes('function getPdfExportScope(dialog)') &&
  studyHub.includes('function pdfRecordMatchesScope(record,scope)') &&
  studyHub.includes('scope.streamIds.includes(String(subject.streamId||\'\'))') &&
  studyHub.includes('scope.subjectIds.includes(String(subject.id))'),
  'PDF stream and subject filters must be applied together, with unmatched records excluded in restricted reports');
assert.ok(studyHub.includes('getPdfExportDatasets(selection,scope)') &&
  studyHub.includes('pdfRecordMatchesScope(x,scope)') &&
  studyHub.includes('selection.records.filter(record=>pdfRecordMatchesScope(record,scope))'),
  'review, session, paper and journal datasets must all respect the selected stream/subject scope');
assert.ok(studyHub.includes('renderActivityAnalytics({...selection,pdfScope:scope,pdfDatasets:datasets})') &&
  studyHub.includes('function renderActivityAnalytics(selection)') &&
  studyHub.includes('const pdfScope=selection?.pdfScope||null;') &&
  studyHub.includes('const history=Array.isArray(selection?.pdfDatasets?.reviews)?selection.pdfDatasets.reviews:') &&
  studyHub.includes('const studyLogs=Array.isArray(selection?.pdfDatasets?.sessions)?selection.pdfDatasets.sessions:') &&
  studyHub.includes('if(!record||!date||date<from||date>to||(pdfScope&&!pdfRecordMatchesScope(record,pdfScope)))continue;'),
  'activity graphs must consume the exact scoped PDF datasets and stream them without wrapper-array allocations');
assert.ok(studyHub.includes('const entityOptions=getRatingAnalyticsEntityOptions(level),entityId=\'ALL\';') &&
  studyHub.includes('Streams: \'+(options.scope?.all?\'All\''),
  'the PDF rating graph and report header must describe the full selected scope rather than an unrelated Analytics entity filter');
assert.ok(studyHub.includes('const scopeKey=options.scope?options.scope.streamIds.join(\',\')+\'|\'+options.scope.subjectIds.join(\',\'):\'all\';'),
  'PDF estimate dataset caching must be invalidated when stream or subject selections change');


assert.ok(studyHub.includes('const initialSelection=options.selection||getRatingAnalyticsSelection();') &&
  studyHub.includes('records:(initialSelection.records||[]).filter(record=>pdfRecordMatchesScope(record,scope))') &&
  studyHub.includes('estimatePdfExport({selection,graphs,tables,scope})'),
  'PDF generation must apply the selected stream/subject intersection before estimating or rendering any report content');
assert.ok(studyHub.includes('reviews:selection.records.filter(x=>pdfRecordMatchesScope(x,scope))') &&
  studyHub.includes('getRatingAnalyticsGroups(records,level)') &&
  studyHub.includes('const studyLogs=datasets.sessions;') &&
  studyHub.includes('const paperList=datasets.papers;') &&
  studyHub.includes('const journals=datasets.journal;'),
  'all PDF summaries, graphs and detailed tables must derive from the same four scoped datasets');

// Exercise the actual PDF scope matcher and central dataset collector with records
// that belong to different subjects, including another subject in the same stream.
const pdfScopeStart=studyHub.indexOf('function pdfRecordMatchesScope(record,scope){');
const pdfScopeEnd=studyHub.indexOf('  function collectPdfExportOptions',pdfScopeStart);
const pdfDatasetsStart=studyHub.indexOf('function getPdfExportDatasets(selection,scope){');
const pdfDatasetsEnd=studyHub.indexOf('  function pdfLimitedRecords',pdfDatasetsStart);
assert.ok(pdfScopeStart>=0&&pdfScopeEnd>pdfScopeStart&&pdfDatasetsStart>=0&&pdfDatasetsEnd>pdfDatasetsStart,
  'PDF scope and data collection helpers must remain independently testable');
const pdfScopeSandbox={
  state:{
    streams:[{id:'stream-a',name:'Stream A'},{id:'stream-b',name:'Stream B'}],
    subjects:[
      {id:'subject-a',name:'Subject A',streamId:'stream-a'},
      {id:'subject-a2',name:'Subject A2',streamId:'stream-a'},
      {id:'subject-b',name:'Subject B',streamId:'stream-b'}
    ]
  },
  fsState:{
    studyLogs:[
      {id:'session-a',date:'2026-05-01',subjectId:'subject-a'},
      {id:'session-a2',date:'2026-05-02',subjectId:'subject-a2'},
      {id:'session-b',date:'2026-05-03',subjectId:'subject-b'}
    ],
    papers:[
      {id:'paper-a',date:'2026-05-01',subjectId:'subject-a'},
      {id:'paper-a2',date:'2026-05-02',subjectId:'subject-a2'},
      {id:'paper-b',date:'2026-05-03',subjectId:'subject-b'}
    ],
    journal:[
      {id:'journal-a',date:'2026-05-01',subjectId:'subject-a'},
      {id:'journal-a2',date:'2026-05-02',subjectId:'subject-a2'},
      {id:'journal-b',date:'2026-05-03',subjectId:'subject-b'}
    ]
  },
  safeDate:value=>/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(value||'')),
  getTopic:()=>null,
  streamFor:subject=>pdfScopeSandbox.state.streams.find(stream=>stream.id===subject?.streamId)||null
};
vm.createContext(pdfScopeSandbox);
vm.runInContext(
  studyHub.slice(pdfScopeStart,pdfScopeEnd)+String.fromCharCode(10)+
  studyHub.slice(pdfDatasetsStart,pdfDatasetsEnd)+String.fromCharCode(10)+
  'this.collectScopedPdfDatasets=getPdfExportDatasets;',
  pdfScopeSandbox
);
const scopeFixture={
  streamIds:['stream-a'],
  subjectIds:['subject-a'],
  all:false
};
const scopedFixture=pdfScopeSandbox.collectScopedPdfDatasets({
  from:'2026-01-01',to:'2026-12-31',
  records:[
    {id:'review-a',reviewedAt:'2026-05-01',subjectId:'subject-a'},
    {id:'review-a2',reviewedAt:'2026-05-02',subjectId:'subject-a2'},
    {id:'review-b',reviewedAt:'2026-05-03',subjectId:'subject-b'}
  ]
},scopeFixture);
for(const [kind,expectedId] of [
  ['reviews','review-a'],['sessions','session-a'],['papers','paper-a'],['journal','journal-a']
]){
  assert.deepEqual(Array.from(scopedFixture[kind],record=>record.id),[expectedId],
    'PDF '+kind+' must include only the selected subject within the selected stream');
}


assert.ok(appCore.includes('topicVisibleLimit=100') &&
  appCore.includes('async function renderTopics()') &&
  appCore.includes('selectTopKCooperative(source,topicVisibleLimit') &&
  appCore.includes('data-action="show-more-topics"') &&
  appCore.includes('topicVisibleLimit+=100'),
  'the Topics view must retain only a bounded top-ranked page and yield while scanning large catalogues');
assert.ok(appCore.includes('topicCountsBySubject.set(topic.subjectId') &&
  appCore.includes('renderStructureList(topicCountsBySubject)') &&
  appCore.includes('for(const subject of state.subjects){'),
  'topic counts in the Library structure tree must reuse the cooperative Topics scan rather than starting another full topic pass');

console.log('FSRS and core feature regression tests passed.');
