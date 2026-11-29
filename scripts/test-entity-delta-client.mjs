import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const source=readFileSync(resolve(root,'entity-delta-sync.js'),'utf8');
const mergeSource=readFileSync(resolve(root,'workspace-sync-merge.js'),'utf8');
const cloudSyncSource=readFileSync(resolve(root,'cloud-sync.js'),'utf8');
const window={crypto:webcrypto,TextEncoder};
const sandbox={window,Promise,Number,Object,Array,String,JSON,Error,Set,Math,setTimeout,TextEncoder,crypto:webcrypto};
vm.createContext(sandbox);
vm.runInContext(mergeSource,sandbox,{filename:'workspace-sync-merge.js'});
vm.runInContext(source,sandbox,{filename:'entity-delta-sync.js'});
const factory=window.NexusEntityDeltaSync.createClient;
const payload={state:{streams:[],subjects:[],topics:[],history:[],exams:[]},featureState:{journal:[],papers:[],goals:[],studyLogs:[]}};
const base={...payload,serverVersion:'snapshot-stamp'};
const makeGroup=(operationId,firstSequence,changes)=>({
  operationId,firstSequence,lastSequence:firstSequence+changes.length-1,
  changeCount:changes.length,changes
});
const putChange=(collection,id)=>({
  collection,id,operation:'put',position:0,value:{id,name:id}
});

{
  const verify=window.NexusEntityDeltaSync.verifyPendingLocalChangesPreserved;
  const merge=window.NexusWorkspaceSyncMerge;
  const basePayload={
    state:{streams:[],subjects:[],topics:[],history:[],exams:[],settings:{}},
    featureState:{journal:[],papers:[],goals:[],studyLogs:[],selectedTopicIds:[]}
  };
  const localDefault={
    ...basePayload,
    state:{...basePayload.state,settings:{theme:'system'}}
  };
  const remoteNonDefault={
    ...basePayload,
    state:{...basePayload.state,settings:{theme:'dark'}}
  };
  const defaultMerge=merge.merge(basePayload,localDefault,remoteNonDefault).payload;
  const defaultProof=verify(basePayload,localDefault,defaultMerge,[],[],remoteNonDefault);
  assert.equal(defaultMerge.state.settings.theme,'dark',
    'a client-added preference default must not overwrite a non-default cloud value when the old baseline omitted the field');
  assert.equal(defaultProof.ok,true,
    'the preservation proof must not misclassify an application default as a pending user edit');

  const nestedBase={
    ...basePayload,
    state:{...basePayload.state,settings:{theme:'dark',intervalCap:120}}
  };
  const nestedLocal={
    ...nestedBase,
    state:{...nestedBase.state,settings:{theme:'light',intervalCap:120}}
  };
  const nestedRemote={
    ...nestedBase,
    state:{...nestedBase.state,settings:{theme:'dark',intervalCap:150}}
  };
  const nestedMerge=merge.merge(nestedBase,nestedLocal,nestedRemote).payload;
  const nestedProof=verify(nestedBase,nestedLocal,nestedMerge,[],[],nestedRemote);
  assert.equal(nestedMerge.state.settings.theme,'light',
    'a locally edited nested preference must survive a separate remote preference edit');
  assert.equal(nestedMerge.state.settings.intervalCap,150,
    'the independent remote preference must also survive');
  assert.equal(nestedProof.ok,true,
    'a combined settings object must pass when every local leaf edit is preserved');

  const recordBase={
    ...basePayload,
    state:{...basePayload.state,topics:[{
      id:'nested-record',metadata:{localNote:'base',remoteNote:'base'}
    }]}
  };
  const recordLocal={
    ...recordBase,
    state:{...recordBase.state,topics:[{
      id:'nested-record',metadata:{localNote:'offline edit',remoteNote:'base'}
    }]}
  };
  const recordRemote={
    ...recordBase,
    state:{...recordBase.state,topics:[{
      id:'nested-record',metadata:{localNote:'base',remoteNote:'cloud edit'}
    }]}
  };
  const recordMerge=merge.merge(recordBase,recordLocal,recordRemote).payload;
  const recordProof=verify(recordBase,recordLocal,recordMerge,[],[],recordRemote);
  assert.equal(recordMerge.state.topics[0].metadata.localNote,'offline edit');
  assert.equal(recordMerge.state.topics[0].metadata.remoteNote,'cloud edit');
  assert.equal(recordProof.ok,true,
    'nested record objects must pass when non-overlapping local and remote leaves are combined');

  const setBase={
    ...basePayload,
    featureState:{...basePayload.featureState,selectedTopicIds:['topic-a']}
  };
  const setLocal={
    ...setBase,
    featureState:{...setBase.featureState,selectedTopicIds:['topic-a','topic-local']}
  };
  const setRemote={
    ...setBase,
    featureState:{...setBase.featureState,selectedTopicIds:['topic-a','topic-remote']}
  };
  const setMerge=merge.merge(setBase,setLocal,setRemote).payload;
  const setProof=verify(setBase,setLocal,setMerge,[],[],setRemote);
  assert.equal(setMerge.featureState.selectedTopicIds.slice().sort().join(','),
    'topic-a,topic-local,topic-remote');
  assert.equal(setProof.ok,true,
    'set-style metadata merges must prove local membership changes without requiring the complete merged set to equal the local set');
}

{
  const baseTopic={id:'topic-cursor-mismatch',name:'Cursor mismatch topic',notes:'n'.repeat(100)};
  const localTopic={...baseTopic,notes:'x'+'n'.repeat(99)};
  const basePayload={
    __nexusDeltaSync:'entity-delta-v1',
    state:{streams:[],subjects:[],topics:[baseTopic],history:[],exams:[]},
    featureState:{journal:[],papers:[],goals:[],studyLogs:[]}
  };
  const localPayload={...basePayload,state:{...basePayload.state,topics:[localTopic]}};
  const pendingSnapshot={
    status:'pending',ownerUserId:'account-A',operationId:'parked-local-edit',
    localSequence:1,baseServerVersion:'snapshot-stamp',payload:localPayload
  };
  const outboxGroup={
    operationId:'parked-local-edit',firstSequence:1,lastSequence:1,changeCount:1,
    changes:[{collection:'topics',id:localTopic.id,operation:'put',position:0,value:localTopic}]
  };
  const recoveryState={
    ok:true,ownerId:'account-A',activeGeneration:'active-generation',
    generationMismatch:true,workspaceRevision:1,
    cursor:{
      generation:'stale-generation',workspaceRevision:1,publishRevision:1,
      acknowledgedSequence:0,remoteHeadRevision:2,snapshotUpdatedAt:'snapshot-stamp',
      requiresPull:true
    },
    outbox:{
      throughSequence:1,highWatermark:1,groupCount:1,changeCount:1,
      digest:'parked-outbox-digest',groups:[outboxGroup]
    }
  };
  const projection={
    ownerId:'account-A',generation:'active-generation',pending:false,
    state:localPayload.state,featureState:localPayload.featureState
  };
  const stableJsonForFixture=value=>{
    if(Array.isArray(value))return '['+value.map(stableJsonForFixture).join(',')+']';
    if(value&&typeof value==='object')return '{'+Object.keys(value).sort()
      .map(key=>JSON.stringify(key)+':'+stableJsonForFixture(value[key])).join(',')+'}';
    return JSON.stringify(value);
  };
  const digestBytes=await webcrypto.subtle.digest('SHA-256',
    new TextEncoder().encode(stableJsonForFixture({
      state:projection.state,featureState:projection.featureState,
      __nexusDeltaSync:'entity-delta-v1'
    })));
  const localPayloadDigest=Array.from(new Uint8Array(digestBytes),
    byte=>byte.toString(16).padStart(2,'0')).join('');
  const remoteState={
    mode:'delta',protocol_version:1,head_revision:2,snapshot_revision:0,
    compacted_through_revision:0,snapshot_updated_at:'snapshot-stamp'
  };
  const remoteGroups=[
    {revision:1,operation_id:'parked-local-edit',changes:[{
      ordinal:0,collection:'topics',id:localTopic.id,operation:'put',position:0,value:localTopic
    }]},
    {revision:2,operation_id:'remote-overwrite-after-park',changes:[{
      ordinal:0,collection:'topics',id:baseTopic.id,operation:'put',position:0,value:baseTopic
    }]}
  ];
  const storage={
    async readWorkspaceEntityDeltaCursor(){return {ok:false,reason:'local_delta_cursor_mismatch'};},
    async readWorkspaceEntityDeltaRecoveryState(){return recoveryState;},
    async readWorkspaceEntities(){return projection;}
  };
  const client={
    auth:{async getUser(){return {data:{user:{id:'account-A'}},error:null};}},
    async rpc(name,args){
      if(name==='nexus_get_entity_sync_state')return {data:remoteState,error:null};
      if(name==='nexus_read_entity_operations'){
        const after=Number(args&&args.p_after_revision)||0;
        const groups=remoteGroups.filter(group=>group.revision>after);
        const nextRevision=groups.length?groups[groups.length-1].revision:after;
        const bytes=new TextEncoder().encode(JSON.stringify(groups)).length;
        return {data:{
          mode:'delta',snapshot_required:false,head_revision:2,snapshot_revision:0,
          compacted_through_revision:0,next_revision:nextRevision,bytes,groups
        },error:null};
      }
      return {data:null,error:{code:'unexpected_cursor_recovery_rpc'}};
    }
  };
  const recoveryClient=factory({
    enabled:true,client,storage,
    getActiveOwner:()=> 'account-A',getLocalOwner:()=> 'account-A',
    getLocalBase:async()=>({...basePayload,serverVersion:'snapshot-stamp'}),
    getLocalWorkspace:async()=>localPayload,
    getPendingSnapshot:async()=>pendingSnapshot,
    readRemoteSnapshot:async()=>({payload:basePayload,updated_at:'snapshot-stamp'}),
    sameWorkspace:async(left,right)=>JSON.stringify(left.state)===JSON.stringify(right.state)&&
      JSON.stringify(left.featureState)===JSON.stringify(right.featureState),
    mergeWorkspace:window.NexusWorkspaceSyncMerge.mergeAsync
  });
  const prepared=await recoveryClient.prepareConflictRecovery('account-A',{maxGroups:100,maxBytes:8*1024*1024});
  assert.equal(prepared.ok,true,
    'cursor-mismatch recovery must prepare a candidate from the parked snapshot base: '+JSON.stringify(prepared));
  assert.equal(prepared.pendingLocalChangesPreserved,true,
    'the candidate must carry a content-level proof that parked local changes survived the merge');
  assert.equal(prepared.pendingLocalChangeCount,1);
  assert.equal(prepared.payload.state.topics[0].notes,localTopic.notes,
    'the exact parked topic note must survive even when its operation is already in the cursor history and a later remote operation overwrites it');
  assert.equal(prepared.remotePayload.state.topics[0].notes,baseTopic.notes,
    'the test must prove the remote tail independently overwrote the parked edit before reconciliation');
}

function harness(options={}){
  let activeOwner='account-A',localOwner='account-A';
  const state={mode:'delta',protocol_version:1,head_revision:0,snapshot_revision:0,
    compacted_through_revision:0,snapshot_updated_at:'snapshot-stamp',...(options.state||{})};
  const groups=(options.groups||[makeGroup('op-one',11,[putChange('topics','topic-one')])]).map(group=>({...group,changes:group.changes.map(change=>({...change}))}));
  let cursor=options.initialCursor?{...options.initialCursor}:null,
    cursorGeneration=options.initialCursor?.generation||'generation-A',
    ambiguousOnce=!!options.ambiguousOnce,changeOwnerOnPublish=!!options.changeOwnerOnPublish;
  const receipts=new Map(),calls=[],acknowledgements=[],publishedGroups=[];
  const storage={
    async readWorkspaceEntityDeltaCursor(){
      return cursor?{ok:true,exists:true,cursor:{...cursor},generation:cursor.generation,workspaceRevision:cursor.workspaceRevision}:
        {ok:true,exists:false,generation:cursorGeneration,workspaceRevision:1};
    },
    async initializeWorkspaceEntityDeltaCursor(owner,revision,stamp,verified){
      if(!verified)return {ok:false,snapshotRequired:true,reason:'baseline'};
      cursorGeneration=options.generationAfterInitialization||cursorGeneration;
      cursor={ownerId:owner,generation:cursorGeneration,workspaceRevision:1,
        publishRevision:revision,acknowledgedSequence:10,remoteHeadRevision:revision,
        snapshotUpdatedAt:stamp,requiresPull:false};
      return {ok:true,created:true,cursor:{...cursor}};
    },
    async readWorkspaceEntityOutboxGroups(owner,afterSequence){
      if(options.batchSnapshotRequired)return {ownerId:owner,snapshotRequired:true,reason:'fixture_snapshot_required'};
      const pending=groups.filter(group=>group.lastSequence>afterSequence);
      return {ownerId:owner,generation:cursor?cursor.generation:cursorGeneration,workspaceRevision:2,
        groups:pending,throughSequence:pending.length?pending[pending.length-1].lastSequence:afterSequence,
        hasMore:false,snapshotRequired:false};
    },
    async applyWorkspaceEntityDeltaGroup(owner,group,afterRevision,headRevision){
      cursor={...cursor,publishRevision:group.revision,remoteHeadRevision:headRevision,
        requiresPull:headRevision>group.revision};
      return {ok:true,applied:group.changes.length,cursor:{...cursor},workspace:payload};
    },
    async applyWorkspaceEntityDeltaGroup(owner,group,expectedRevision,remoteHead){
      if(owner!==activeOwner||!cursor||cursor.publishRevision!==expectedRevision||
         group.revision!==expectedRevision+1){
        return {ok:false,snapshotRequired:true,reason:'fixture_remote_apply_cursor_mismatch'};
      }
      cursor={...cursor,publishRevision:group.revision,remoteHeadRevision:remoteHead,
        requiresPull:remoteHead>group.revision};
      return {ok:true,cursor:{...cursor}};
    },
    async acknowledgeWorkspaceEntityOutboxGroup(owner,batch,group,expectedRevision,receipt){
      acknowledgements.push({owner,operationId:group.operationId,expectedRevision,receipt:{...receipt}});
      if(options.failAcknowledgement)return {ok:false,snapshotRequired:true,reason:'fixture_ack_failed'};
      if(!cursor||cursor.publishRevision!==expectedRevision||
         cursor.acknowledgedSequence!==group.firstSequence-1)return {ok:false,snapshotRequired:true,reason:'cursor_mismatch'};
      groups.splice(groups.findIndex(item=>item.operationId===group.operationId),1);
      cursor={...cursor,workspaceRevision:batch.workspaceRevision,
        publishRevision:receipt.revision,acknowledgedSequence:group.lastSequence,
        remoteHeadRevision:receipt.head_revision,requiresPull:receipt.head_revision>receipt.revision};
      return {ok:true,removed:group.changeCount,cursor:{...cursor}};
    }
  };
  const client={
    auth:{async getUser(){return {data:{user:{id:activeOwner}},error:null};}},
    async rpc(name,args){
      calls.push({name,args:args?JSON.parse(JSON.stringify(args)):null});
      if(name==='nexus_get_entity_sync_state')return {data:{...state},error:null};
      if(name==='nexus_read_entity_operations'){
        if(options.changeOwnerOnReadback)activeOwner='account-B';
        if(options.readPage)return {data:options.readPage,error:null};
        if(publishedGroups.length){
          const afterRevision=Number(args&&args.p_after_revision)||0;
          const readGroups=publishedGroups.filter(group=>group.revision>afterRevision);
          const nextRevision=readGroups.length?readGroups[readGroups.length-1].revision:afterRevision;
          const bytes=new TextEncoder().encode(JSON.stringify(readGroups)).length;
          return {data:{mode:'delta',snapshot_required:false,head_revision:state.head_revision,
            snapshot_revision:0,compacted_through_revision:0,next_revision:nextRevision,bytes,groups:readGroups},error:null};
        }
        return {data:{
          mode:'delta',snapshot_required:false,head_revision:2,snapshot_revision:0,
          compacted_through_revision:0,next_revision:1,bytes:100,
          groups:[{revision:1,operation_id:'remote-op-one',changes:[
            {ordinal:0,collection:'topics',id:'topic-remote',operation:'put',position:0,
              value:{id:'topic-remote',name:'Remote topic'}}
          ]}]
        },error:null};
      }
      if(name!=='nexus_publish_entity_operation')return {data:null,error:{code:'unknown_rpc'}};
      const operationId=args.p_operation_id;
      const hash=JSON.stringify({expected_revision:args.p_expected_revision,changes:args.p_changes});
      const prior=receipts.get(operationId);
      if(prior){
        if(prior.hash!==hash)return {data:{ok:false,code:'idempotency_conflict',head_revision:state.head_revision},error:null};
        return {data:{...prior.receipt,replayed:true,head_revision:state.head_revision},error:null};
      }
      if(state.head_revision!==args.p_expected_revision){
        return {data:{ok:false,code:'revision_conflict',head_revision:state.head_revision},error:null};
      }
      const revision=state.head_revision+1;
      const receipt={ok:true,replayed:false,operation_id:operationId,revision,
        change_count:args.p_changes.length,head_revision:revision};
      receipts.set(operationId,{hash,receipt});
      state.head_revision=revision;
      publishedGroups.push({revision,operation_id:operationId,changes:args.p_changes.map((change,index)=>({...change,ordinal:index}))});
      if(changeOwnerOnPublish)activeOwner='account-B';
      if(ambiguousOnce){ambiguousOnce=false;return {data:null,error:{code:'network_lost_after_commit'}};}
      return {data:receipt,error:null};
    }
  };
  const pendingSnapshot=options.pendingSnapshot&&typeof options.pendingSnapshot==='object'
    ?options.pendingSnapshot:(options.pendingSnapshot?{status:'pending'}:null);
  const shadowAcknowledgements=[];
  const clientFactory=overrides=>factory({
    enabled:options.enabled!==false,client,storage,
    getActiveOwner:()=>activeOwner,getLocalOwner:()=>localOwner,
    getLocalBase:async()=>base,getLocalWorkspace:async()=>payload,
    getPendingSnapshot:async()=>pendingSnapshot,
    acknowledgePendingSnapshot:async(owner,pending,serverVersion)=>{
      shadowAcknowledgements.push({owner,pending,serverVersion});
      return options.acknowledgePendingSnapshot===false?false:true;
    },
    sameWorkspace:async(a,b)=>JSON.stringify(a.state)===JSON.stringify(b.state)&&
      JSON.stringify(a.featureState)===JSON.stringify(b.featureState),
    ...overrides
  });
  return {state,groups,cursor:()=>cursor,client:clientFactory(),createClient:clientFactory,calls,acknowledgements,
    shadowAcknowledgements,setActiveOwner:value=>{activeOwner=value;},setLocalOwner:value=>{localOwner=value;},
    receipts};
}

{
  const h=harness({enabled:false});
  const result=await h.client.publishPending('account-A');
  assert.equal(result.skipped,true);
  assert.equal(h.calls.length,0,'the client must make no RPC calls while disabled');
}
{
  const h=harness({generationAfterInitialization:'generation-B'});
  const result=await h.client.publishPending('account-A');
  assert.equal(result.ok,true,
    'cursor initialization must refresh the active projection generation before validation instead of forcing snapshot recovery: '+JSON.stringify(result));
  assert.equal(h.cursor().generation,'generation-B');
  assert.equal(h.acknowledgements.length,1);
}
{
  const h=harness({generationAfterInitialization:'generation-B',groups:[],
    readPage:{mode:'delta',snapshot_required:false,head_revision:0,snapshot_revision:0,
      compacted_through_revision:0,next_revision:0,bytes:0,groups:[]}});
  const result=await h.client.applyRemotePage('account-A');
  assert.equal(result.ok,true,
    'remote pull must refresh a cursor initialized during a concurrent projection-generation change: '+JSON.stringify(result));
  assert.equal(result.appliedCount,0);
  assert.equal(h.cursor().generation,'generation-B');
}
{
  const h=harness({state:{mode:'snapshot'}});
  const result=await h.client.publishPending('account-A');
  assert.equal(result.mode,'snapshot');
  assert.equal(h.calls.some(call=>call.name==='nexus_publish_entity_operation'),false);
}
{
  const h=harness({pendingSnapshot:true});
  const result=await h.client.publishPending('account-A');
  assert.equal(result.snapshotRequired,true);
  assert.equal(h.cursor(),null,'an invalid or unverifiable compatibility snapshot must still fail closed');
}
{
  const pending={status:'pending',ownerUserId:'account-A',baseServerVersion:'snapshot-stamp',payload};
  const h=harness({pendingSnapshot:pending});
  const result=await h.client.publishPending('account-A');
  assert.equal(result.ok,true,
    'a compatibility queue snapshot that exactly matches the verified owner and current local projection must not block Delta operation publication');
  assert.equal(result.publishedCount,1);
  assert.equal(h.acknowledgements.length,1);
}
{
  const h=harness({initialCursor:{ownerId:'account-A',generation:'generation-A',workspaceRevision:1,
    publishRevision:0,acknowledgedSequence:10,remoteHeadRevision:0,
    snapshotUpdatedAt:'old-cursor-snapshot-stamp',requiresPull:false}});
  const result=await h.client.publishPending('account-A');
  assert.equal(result.reason,'local_delta_cursor_snapshot_baseline_mismatch',
    'a cursor pinned to an older remote snapshot must report a baseline mismatch, not a generation mismatch');
  assert.equal(h.acknowledgements.length,0);
}
{
  const pending={status:'pending',ownerUserId:'account-A',baseServerVersion:'stale-stamp',payload};
  const h=harness({pendingSnapshot:pending});
  const result=await h.client.publishPending('account-A');
  assert.equal(result.snapshotRequired,true,
    'a compatibility queue item based on a different snapshot revision must not be treated as a harmless shadow');
  assert.equal(h.acknowledgements.length,0);
}
{
  const pending={status:'pending',ownerUserId:'account-A',baseServerVersion:'snapshot-stamp',
    payload:{...payload,state:{...payload.state,topics:[{id:'unprojected-local-edit'}]}}};
  const h=harness({pendingSnapshot:pending});
  const result=await h.client.publishPending('account-A');
  assert.equal(result.snapshotRequired,true,
    'a compatibility queue item that differs from the current projection must be preserved for recovery');
  assert.equal(h.acknowledgements.length,0);
}
{
  const h=harness({groups:[
    makeGroup('op-one',11,[putChange('topics','topic-one')]),
    makeGroup('op-two',12,[putChange('history','history-one')])
  ]});
  const result=await h.client.publishPending('account-A');
  assert.equal(result.ok,true);
  assert.equal(result.publishedCount,2);
  assert.deepEqual(h.calls.filter(call=>call.name==='nexus_publish_entity_operation')
    .map(call=>call.args.p_expected_revision),[0,1]);
  assert.deepEqual(h.acknowledgements.map(item=>item.operationId),['op-one','op-two']);
  assert.equal(h.cursor().publishRevision,2);
  assert.equal(h.cursor().acknowledgedSequence,12);
}
{
  const h=harness({ambiguousOnce:true});
  const first=await h.client.publishPending('account-A');
  assert.equal(first.ok,false);
  assert.equal(first.receiptMayHaveCommitted,true);
  assert.equal(h.acknowledgements.length,0,'an ambiguous network result must not acknowledge local data');
  assert.equal(h.cursor().publishRevision,0,'an ambiguous result must leave the durable expected server revision unchanged');
  assert.equal(h.cursor().acknowledgedSequence,10,'an ambiguous result must leave the durable local outbox cursor unchanged');
  const second=await h.client.publishPending('account-A');
  assert.equal(second.ok,true);
  assert.equal(second.publishedCount,1);
  const publishCalls=h.calls.filter(call=>call.name==='nexus_publish_entity_operation');
  assert.deepEqual(publishCalls.map(call=>call.args.p_expected_revision),[0,0],
    'retry must reuse the original expected server revision so the server receipt hash remains stable');
  assert.equal(h.acknowledgements[0].receipt.replayed,true);
}
{
  const h=harness({state:{head_revision:1},initialCursor:{ownerId:'account-A',generation:'generation-A',workspaceRevision:1,publishRevision:0,acknowledgedSequence:10,remoteHeadRevision:0,snapshotUpdatedAt:'snapshot-stamp',requiresPull:false}});
  const result=await h.client.publishPending('account-A');
  assert.equal(result.conflict,true);
  assert.equal(h.acknowledgements.length,0,'a revision race must leave the local outbox untouched');
}
{
  const h=harness({changeOwnerOnPublish:true});
  const first=await h.client.publishPending('account-A');
  assert.equal(first.ok,false);
  assert.equal(first.receiptMayHaveCommitted,true);
  assert.equal(h.acknowledgements.length,0,'an account switch during publication must prevent local acknowledgement');
  h.setActiveOwner('account-A');
  const retry=await h.client.publishPending('account-A');
  assert.equal(retry.ok,true,'the same operation ID must recover through its durable server receipt');
  assert.equal(h.acknowledgements.length,1);
}
{
  const h=harness({batchSnapshotRequired:true});
  const result=await h.client.publishPending('account-A');
  assert.equal(result.snapshotRequired,true);
  assert.equal(h.acknowledgements.length,0);
}
{
  const h=harness({failAcknowledgement:true});
  const result=await h.client.publishPending('account-A');
  assert.equal(result.ok,false);
  assert.equal(result.receiptMayHaveCommitted,true);
  assert.equal(h.acknowledgements.length,1);
}
{
  const validPage={mode:'delta',snapshot_required:false,head_revision:2,snapshot_revision:0,
    compacted_through_revision:0,next_revision:1,bytes:100,
    groups:[{revision:1,operation_id:'remote-op-one',changes:[
      {ordinal:0,collection:'topics',id:'topic-remote',operation:'put',position:0,
        value:{id:'topic-remote',name:'Remote topic'}}
    ]}]};
  const h=harness({readPage:validPage});
  const result=await h.client.readRemotePage('account-A',0);
  assert.equal(result.ok,true);
  assert.equal(result.nextRevision,1);
  assert.equal(result.groups.length,1);
}
{
  const gapPage={mode:'delta',snapshot_required:false,head_revision:3,snapshot_revision:0,
    compacted_through_revision:0,next_revision:3,
    groups:[{revision:2,operation_id:'remote-op-two',changes:[
      {ordinal:0,collection:'topics',id:'topic-remote',operation:'delete',position:null,value:null}
    ]}]};
  const h=harness({readPage:gapPage});
  const result=await h.client.readRemotePage('account-A',0);
  assert.equal(result.snapshotRequired,true,'a missing remote revision must fail closed before local application');
}
{
  const h=harness({initialCursor:{ownerId:'account-A',generation:'generation-A',workspaceRevision:1,
    publishRevision:0,acknowledgedSequence:10,remoteHeadRevision:0,
    snapshotUpdatedAt:'old-cursor-snapshot-stamp',requiresPull:false}});
  const result=await h.client.synchronize('account-A');
  assert.equal(result.reason,'local_delta_cursor_snapshot_baseline_mismatch',
    'inbound sync must distinguish a stale snapshot timestamp from a generation mismatch');
}
{
  const h=harness({state:{head_revision:1},groups:[],initialCursor:{ownerId:'account-A',generation:'generation-A',workspaceRevision:1,publishRevision:0,acknowledgedSequence:10,remoteHeadRevision:0,snapshotUpdatedAt:'snapshot-stamp',requiresPull:false}});
  const result=await h.client.publishPending('account-A');
  assert.equal(result.requiresPull,true,'remote changes with no local retry group must block outbound publication');
}
{
  const calls=[],applied=[];
  let activeOwner='account-A';
  const payload={state:{streams:[],subjects:[],topics:[],history:[],exams:[]},
    featureState:{journal:[],papers:[],goals:[],studyLogs:[]}};
  let cursor={ownerId:'account-A',generation:'generation-A',workspaceRevision:1,publishRevision:0,
    acknowledgedSequence:0,remoteHeadRevision:0,snapshotUpdatedAt:'snapshot-stamp',requiresPull:false};
  const storage={
    async readWorkspaceEntityDeltaCursor(){
      return {ok:true,exists:true,cursor:{...cursor},generation:'generation-A',workspaceRevision:1};
    },
    async initializeWorkspaceEntityDeltaCursor(owner,revision,stamp,verified){
      assert.equal(verified,true);
      cursor={ownerId:owner,generation:'generation-A',workspaceRevision:1,publishRevision:revision,
        acknowledgedSequence:0,remoteHeadRevision:revision,snapshotUpdatedAt:stamp,requiresPull:false};
      return {ok:true,created:true,cursor:{...cursor}};
    },
    async applyWorkspaceEntityDeltaGroup(owner,group,expected,head){
      assert.equal(owner,'account-A');
      assert.equal(expected,cursor.publishRevision);
      assert.equal(group.revision,expected+1);
      cursor={...cursor,publishRevision:group.revision,remoteHeadRevision:head,
        requiresPull:head>group.revision};
      const workspace={ownerId:owner,state:{...payload.state,topics:[{id:'remote-topic'}]},
        featureState:payload.featureState};
      applied.push({group,expected,head});
      return {ok:true,cursor:{...cursor},workspace};
    }
  };
  const client={
    auth:{async getUser(){return {data:{user:{id:activeOwner}},error:null};}},
    async rpc(name,args){
      calls.push({name,args});
      if(name==='nexus_get_entity_sync_state')return {data:{mode:'delta',protocol_version:1,
        head_revision:2,snapshot_revision:0,compacted_through_revision:0,
        snapshot_updated_at:'snapshot-stamp'},error:null};
      if(name==='nexus_read_entity_operations')return {data:{
        mode:'delta',snapshot_required:false,head_revision:2,snapshot_revision:0,
        compacted_through_revision:0,next_revision:1,bytes:100,
        groups:[{revision:1,operation_id:'remote-op-one',changes:[
          {ordinal:0,collection:'topics',id:'remote-topic',operation:'put',position:0,
            value:{id:'remote-topic',name:'Remote topic'}}
        ]}]
      },error:null};
      return {data:null,error:{code:'unexpected_rpc'}};
    }
  };
  const api=factory({
    enabled:true,client,storage,
    getActiveOwner:()=>activeOwner,getLocalOwner:()=>activeOwner,
    getLocalBase:async()=>({serverVersion:'snapshot-stamp',...payload}),
    getLocalWorkspace:async()=>payload,getPendingSnapshot:async()=>null,
    sameWorkspace:async()=>true,
    applyWorkspace:async workspace=>{applied.push({uiApplied:workspace.state.topics.length});}
  });
  const result=await api.applyRemotePage('account-A');
  assert.equal(result.ok,true);
  assert.equal(result.appliedCount,1);
  assert.equal(result.cursor.publishRevision,1);
  assert.equal(result.requiresPull,true);
  assert.equal(result.workspace.state.topics[0].id,'remote-topic');
  assert.ok(calls.some(call=>call.name==='nexus_read_entity_operations'&&call.args.p_limit_groups===1),
    'the first client apply path must use one bounded operation group until larger-page apply is benchmarked');
  assert.ok(applied.some(item=>item.uiApplied===1),'the optional in-memory workspace callback must run after durable application');
}
{
  const events=[];
  let activeOwner='account-A';
  const localPayload={state:{streams:[],subjects:[],topics:[{id:'topic-to-delete',name:'Old topic'}],history:[],exams:[]},
    featureState:{journal:[],papers:[],goals:[],studyLogs:[]}};
  let cursor={ownerId:'account-A',generation:'generation-A',workspaceRevision:1,publishRevision:0,
    acknowledgedSequence:0,remoteHeadRevision:0,snapshotUpdatedAt:'snapshot-stamp',requiresPull:false};
  const storage={
    async readWorkspaceEntityDeltaCursor(){
      return {ok:true,exists:true,cursor:{...cursor},generation:cursor.generation,workspaceRevision:cursor.workspaceRevision};
    },
    async initializeWorkspaceEntityDeltaCursor(){throw new Error('the deletion fixture has an existing verified cursor');},
    async readWorkspaceEntityOutboxGroups(owner,afterSequence){
      events.push('read-local-outbox');
      return {ownerId:owner,generation:cursor.generation,workspaceRevision:cursor.workspaceRevision,
        groups:[],throughSequence:afterSequence,hasMore:false,snapshotRequired:false};
    },
    async applyWorkspaceEntityDeltaGroup(owner,group,expected,head){
      events.push('apply-remote-delete');
      assert.equal(owner,'account-A');
      assert.equal(group.changes[0].operation,'delete');
      cursor={...cursor,publishRevision:group.revision,remoteHeadRevision:head,requiresPull:false};
      return {ok:true,cursor:{...cursor},workspace:{ownerId:owner,
        state:{...localPayload.state,topics:[]},featureState:localPayload.featureState}};
    }
  };
  const client={
    auth:{async getUser(){return {data:{user:{id:activeOwner}},error:null};}},
    async rpc(name,args){
      events.push(name);
      if(name==='nexus_get_entity_sync_state')return {data:{mode:'delta',protocol_version:1,
        head_revision:1,snapshot_revision:0,compacted_through_revision:0,snapshot_updated_at:'snapshot-stamp'},error:null};
      if(name==='nexus_read_entity_operations')return {data:{mode:'delta',snapshot_required:false,
        head_revision:1,snapshot_revision:0,compacted_through_revision:0,next_revision:1,bytes:100,
        groups:[{revision:1,operation_id:'delete-topic-operation',changes:[
          {ordinal:0,collection:'topics',id:'topic-to-delete',operation:'delete',position:null,value:null}
        ]}]},error:null};
      return {data:null,error:{code:'unexpected_rpc'}};
    }
  };
  const pending={status:'pending',ownerUserId:'account-A',operationId:'shadow-snapshot-1',
    localSequence:11,baseServerVersion:'snapshot-stamp',payload:localPayload};
  const remoteSnapshotPayload={...localPayload,__nexusDeltaSync:'entity-delta-v1'};
  const api=factory({enabled:true,client,storage,
    getActiveOwner:()=>activeOwner,getLocalOwner:()=>activeOwner,
    getLocalBase:async()=>({serverVersion:'snapshot-stamp',...remoteSnapshotPayload}),
    getLocalWorkspace:async()=>localPayload,getPendingSnapshot:async()=>pending,
    readRemoteSnapshot:async()=>({payload:remoteSnapshotPayload,updated_at:'snapshot-stamp'}),
    acknowledgePendingSnapshot:async(owner,item,version)=>{
      events.push('acknowledge-shadow');
      assert.equal(owner,'account-A');assert.equal(item.operationId,'shadow-snapshot-1');
      assert.equal(item.localSequence,11);
      assert.equal(version,'snapshot-stamp');return true;
    },
    sameWorkspace:async(a,b)=>JSON.stringify(a.state)===JSON.stringify(b.state)&&
      JSON.stringify(a.featureState)===JSON.stringify(b.featureState),
    applyWorkspace:async workspace=>events.push('render-deleted-workspace-'+workspace.state.topics.length)
  });
  const result=await api.applyRemotePage('account-A');
  assert.equal(result.ok,true,'a verified shadow snapshot with no pending Delta outbox must not force a false conflict recovery');
  assert.equal(result.appliedCount,1,'the remote tombstone must be applied as a normal Delta group');
  const shadowAckIndex=events.indexOf('acknowledge-shadow');
  const remoteReadIndex=events.indexOf('nexus_read_entity_operations');
  const remoteDeleteIndex=events.indexOf('apply-remote-delete');
  assert.ok(remoteReadIndex>=0&&remoteReadIndex<shadowAckIndex,
    'the exact remote snapshot/Delta read-back must be verified before the compatibility shadow is acknowledged');
  assert.ok(shadowAckIndex>=0&&shadowAckIndex<remoteDeleteIndex,
    'the verified compatibility shadow must be acknowledged before applying the remote delete');
  assert.ok(events.includes('render-deleted-workspace-0'),'the deleted workspace must be applied to the live app view');
}
{
  const pending={status:'pending',ownerUserId:'account-A',baseServerVersion:'snapshot-stamp',payload};
  const cursor={ownerId:'account-A',generation:'generation-A',workspaceRevision:1,
    publishRevision:0,acknowledgedSequence:10,remoteHeadRevision:0,
    snapshotUpdatedAt:'snapshot-stamp',requiresPull:false};
  const h=harness({pendingSnapshot:pending,initialCursor:cursor,
    groups:[makeGroup('local-save-after-cursor',11,[putChange('topics','topic-local')])]});
  const pull=await h.client.applyRemotePage('account-A');
  assert.equal(pull.ok,true,
    'a newer local projection revision with a valid pending outbox must not force snapshot recovery: '+JSON.stringify(pull));
  assert.equal(pull.idle,true,
    'when the remote head is unchanged, remote apply should yield to the outbound publisher');
  assert.equal(h.shadowAcknowledgements.length,0,
    'a compatibility snapshot must remain pending until its newer local outbox is published');
  const push=await h.client.publishPending('account-A');
  assert.equal(push.ok,true);
  assert.equal(push.publishedCount,1,
    'the pending local change must reach the Delta operation publisher');
  assert.equal(h.calls.filter(call=>call.name==='nexus_publish_entity_operation').length,1);
  assert.equal(h.cursor().workspaceRevision,2);
}
{
  const pending={status:'pending',ownerUserId:'account-A',baseServerVersion:'snapshot-stamp',payload};
  const cursor={ownerId:'account-A',generation:'generation-A',workspaceRevision:1,
    publishRevision:0,acknowledgedSequence:10,remoteHeadRevision:0,
    snapshotUpdatedAt:'snapshot-stamp',requiresPull:false};
  const h=harness({pendingSnapshot:pending,initialCursor:cursor,groups:[]});
  const result=await h.client.applyRemotePage('account-A');
  assert.equal(result.snapshotRequired,true,
    'an empty outbox cannot explain a newer local workspace revision');
  assert.equal(h.shadowAcknowledgements.length,0,
    'an unexplained empty outbox must preserve the compatibility snapshot');
}
{
  let activeOwner='account-A',readCalled=false;
  const client={auth:{async getUser(){return {data:{user:{id:activeOwner}},error:null};}},
    async rpc(name){if(name==='nexus_get_entity_sync_state')return {data:{mode:'snapshot'},error:null};readCalled=true;return {data:null,error:null};}};
  const storage={async readWorkspaceEntityDeltaCursor(){return {ok:true,exists:false};},
    async initializeWorkspaceEntityDeltaCursor(){return {ok:true};},
    async applyWorkspaceEntityDeltaGroup(){throw new Error('snapshot mode must not apply deltas');}};
  const api=factory({enabled:true,client,storage,getActiveOwner:()=>activeOwner,getLocalOwner:()=>activeOwner,
    getLocalBase:async()=>null,getLocalWorkspace:async()=>null,getPendingSnapshot:async()=>null,sameWorkspace:async()=>true});
  const result=await api.applyRemotePage('account-A');
  assert.equal(result.skipped,true,'snapshot-mode accounts must remain on the legacy protocol');
  assert.equal(readCalled,false,'snapshot-mode accounts must not call the delta read RPC');
}

{
  const invalidIdentity=window.NexusEntityDeltaSync.validateRemotePage({
    mode:'delta',snapshot_required:false,head_revision:1,snapshot_revision:0,
    compacted_through_revision:0,next_revision:1,
    groups:[{revision:1,operation_id:'identity-mismatch',changes:[
      {ordinal:0,collection:'topics',id:'topic-key',operation:'put',position:0,
        value:{id:'different-topic-id',name:'Mismatched identity'}}
    ]}]
  },0);
  assert.equal(invalidIdentity.snapshotRequired,true,
    'remote puts must reject payload IDs that differ from the entity key');
  const metadataDelete=window.NexusEntityDeltaSync.validateRemotePage({
    mode:'delta',snapshot_required:false,head_revision:1,snapshot_revision:0,
    compacted_through_revision:0,next_revision:1,
    groups:[{revision:1,operation_id:'metadata-delete',changes:[
      {ordinal:0,collection:'trackerMeta',id:'tracker',operation:'delete'}
    ]}]
  },0);
  assert.equal(metadataDelete.snapshotRequired,true,
    'metadata roots must not be removed by a remote delta');
  const duplicateOperation=window.NexusEntityDeltaSync.validateRemotePage({
    mode:'delta',snapshot_required:false,head_revision:2,snapshot_revision:0,
    compacted_through_revision:0,next_revision:2,
    groups:[
      {revision:1,operation_id:'duplicate-operation-id',changes:[
        {ordinal:0,collection:'topics',id:'topic-one',operation:'put',position:0,value:{id:'topic-one'}}
      ]},
      {revision:2,operation_id:'duplicate-operation-id',changes:[
        {ordinal:0,collection:'topics',id:'topic-two',operation:'put',position:1,value:{id:'topic-two'}}
      ]}
    ]
  },0);
  assert.equal(duplicateOperation.snapshotRequired,true,
    'one server operation ID must not be reused for multiple revisions in a page');
}


function remoteOperation(revision,id){
  return {revision,operation_id:'remote-'+id,changes:[
    {ordinal:0,collection:'topics',id,operation:'put',position:revision,value:{id,name:id}}
  ]};
}
function coordinatorHarness(options={}){
  const owner='account-A',activeOwner={value:owner};
  const state={mode:options.mode||'delta',protocol_version:Number(options.protocolVersion??1),
    head_revision:Number(options.headRevision??(options.remoteGroups||[]).length),
    snapshot_revision:Number(options.snapshotRevision??0),
    compacted_through_revision:Number(options.compactedThroughRevision??0),
    snapshot_updated_at:'snapshot-stamp'};
  const remoteGroups=(options.remoteGroups||[]).map(group=>({...group,changes:group.changes.map(change=>({...change}))}));
  const outbox=(options.localGroups||[]).map(group=>({...group,changes:group.changes.map(change=>({...change}))}));
  const initialPublishRevision=Number(options.initialPublishRevision??0);
  let cursor={ownerId:owner,generation:'generation-A',workspaceRevision:2,publishRevision:initialPublishRevision,
    acknowledgedSequence:0,remoteHeadRevision:initialPublishRevision,
    snapshotUpdatedAt:'snapshot-stamp',requiresPull:false};
  const published=[],publishedGroups=[],applied=[],acknowledgements=[],calls=[];
  const storage={
    async readWorkspaceEntityDeltaCursor(){
      return {ok:true,exists:true,cursor:{...cursor},generation:cursor.generation,workspaceRevision:cursor.workspaceRevision};
    },
    async initializeWorkspaceEntityDeltaCursor(){throw new Error('the coordinator fixture starts from a verified cursor');},
    async readWorkspaceEntityOutboxGroups(requestedOwner,afterSequence){
      assert.equal(requestedOwner,owner);
      const groups=outbox.filter(group=>group.lastSequence>afterSequence);
      return {ownerId:owner,generation:cursor.generation,workspaceRevision:2,groups,
        throughSequence:groups.length?groups[groups.length-1].lastSequence:afterSequence,
        hasMore:false,snapshotRequired:false};
    },
    async acknowledgeWorkspaceEntityOutboxGroup(requestedOwner,batch,group,expectedRevision,receipt){
      if(requestedOwner!==owner||cursor.publishRevision!==expectedRevision||
         cursor.acknowledgedSequence!==group.firstSequence-1){
        return {ok:false,snapshotRequired:true,reason:'coordinator_fixture_cursor_mismatch'};
      }
      const index=outbox.findIndex(item=>item.operationId===group.operationId);
      if(index<0)return {ok:false,snapshotRequired:true,reason:'coordinator_fixture_group_missing'};
      outbox.splice(index,1);
      cursor={...cursor,workspaceRevision:batch.workspaceRevision,publishRevision:receipt.revision,
        acknowledgedSequence:group.lastSequence,remoteHeadRevision:receipt.head_revision,
        requiresPull:receipt.head_revision>receipt.revision};
      acknowledgements.push(group.operationId);
      return {ok:true,removed:group.changeCount,cursor:{...cursor}};
    },
    async applyWorkspaceEntityDeltaGroup(requestedOwner,group,expectedRevision,remoteHead){
      if(requestedOwner!==owner)return {ok:false,snapshotRequired:true,reason:'wrong_owner'};
      const pendingChanges=outbox.filter(item=>item.lastSequence>cursor.acknowledgedSequence)
        .flatMap(item=>item.changes||[]);
      const pendingIdentities=new Set(pendingChanges.map(change=>change.collection+'\u0000'+change.id));
      if(group.changes.some(change=>pendingIdentities.has(change.collection+'\u0000'+change.id))){
        return {ok:false,reason:'local_outbox_pending'};
      }
      if(cursor.publishRevision!==expectedRevision||group.revision!==expectedRevision+1){
        return {ok:false,snapshotRequired:true,reason:'cursor_mismatch'};
      }
      cursor={...cursor,publishRevision:group.revision,
        remoteHeadRevision:Math.max(cursor.remoteHeadRevision,remoteHead),
        requiresPull:Math.max(cursor.remoteHeadRevision,remoteHead)>group.revision,
        lastAppliedOperationId:group.operation_id};
      applied.push(group.operation_id);
      return {ok:true,cursor:{...cursor},workspace:payload};
    }
  };
  const client={
    auth:{async getUser(){return {data:{user:{id:activeOwner.value}},error:null};}},
    async rpc(name,args){
      calls.push({name,args:args?JSON.parse(JSON.stringify(args)):null});
      if(name==='nexus_get_entity_sync_state')return {data:{...state},error:null};
      if(name==='nexus_read_entity_operations'){
        const afterRevision=Number(args.p_after_revision)||0;
        const page=[...remoteGroups,...publishedGroups].filter(group=>group.revision>afterRevision)
          .sort((a,b)=>a.revision-b.revision).slice(0,args.p_limit_groups);
        return {data:{mode:'delta',snapshot_required:false,head_revision:state.head_revision,
          snapshot_revision:state.snapshot_revision,compacted_through_revision:state.compacted_through_revision,
          next_revision:page.length?page[page.length-1].revision:afterRevision,
          bytes:100,groups:page},error:null};
      }
      if(name==='nexus_publish_entity_operation'){
        if(options.rejectLocalPublish||state.head_revision!==args.p_expected_revision){
          return {data:{ok:false,code:'revision_conflict',head_revision:state.head_revision},error:null};
        }
        const revision=state.head_revision+1;
        state.head_revision=revision;
        published.push(args.p_operation_id);
        publishedGroups.push({revision,operation_id:args.p_operation_id,
          changes:args.p_changes.map((change,index)=>({...change,ordinal:index}))});
        return {data:{ok:true,replayed:false,operation_id:args.p_operation_id,revision,
          change_count:args.p_changes.length,head_revision:revision},error:null};
      }
      return {data:null,error:{code:'unexpected_rpc'}};
    }
  };
  const api=factory({enabled:true,client,storage,getActiveOwner:()=>activeOwner.value,
    getLocalOwner:()=>owner,getLocalBase:async()=>base,getLocalWorkspace:async()=>payload,
    getPendingSnapshot:async()=>options.pendingSnapshot||null,sameWorkspace:async()=>true,
    rebasePendingSnapshot:options.rebasePendingSnapshot,
    compactSnapshot:options.compactSnapshot,compactOperations:options.compactOperations});
  return {api,state,cursor:()=>({...cursor}),published,applied,acknowledgements,calls};
}

{
  const h=coordinatorHarness({remoteGroups:[remoteOperation(1,'remote-one'),remoteOperation(2,'remote-two')]});
  const result=await h.api.synchronize('account-A',{maxRounds:5});
  assert.equal(result.ok,true,'the coordinator must pull every bounded remote page before completing');
  assert.equal(result.appliedCount,2);
  assert.equal(result.publishedCount,0);
  assert.deepEqual(h.applied,['remote-remote-one','remote-remote-two']);
  assert.equal(h.cursor().publishRevision,2,'the inbound cursor must advance only after each atomic group apply');
}
{
  const h=coordinatorHarness({localGroups:[makeGroup('local-op-one',1,[putChange('topics','local-topic')])]});
  const result=await h.api.synchronize('account-A',{maxRounds:5});
  assert.equal(result.ok,true,'the coordinator must publish local-only work after confirming no remote page is pending');
  assert.equal(result.publishedCount,1);
  assert.equal(result.acknowledgedCount,1);
  assert.deepEqual(h.published,['local-op-one']);
  assert.deepEqual(h.acknowledgements,['local-op-one']);
  assert.equal(h.cursor().publishRevision,1);
}
{
  const h=coordinatorHarness({
    remoteGroups:[remoteOperation(1,'remote-concurrent')],
    localGroups:[makeGroup('local-concurrent',1,[putChange('topics','remote-concurrent')])]
  });
  const result=await h.api.synchronize('account-A',{maxRounds:5});
  assert.equal(result.ok,false);
  assert.equal(result.conflict,true);
  assert.equal(result.requiresSnapshotReconciliation,true,
    'overlapping local and remote edits to the same entity must stop for three-way reconciliation');
  assert.equal(result.reason,'local_and_remote_changes_overlap');
  assert.equal(h.published.length,0,'the coordinator must not publish local edits before resolving the remote conflict');
  assert.equal(h.acknowledgements.length,0,'the coordinator must preserve unacknowledged local changes');
  assert.equal(h.cursor().publishRevision,0,'the inbound cursor must not advance when local work blocks remote apply');
}
{
  const h=coordinatorHarness({
    remoteGroups:[remoteOperation(1,'remote-concurrent-disjoint')],
    localGroups:[makeGroup('local-concurrent-disjoint',1,[putChange('topics','local-concurrent-topic')])]
  });
  const result=await h.api.synchronize('account-A',{maxRounds:5});
  assert.equal(result.ok,true,
    'non-overlapping local and remote entities must reconcile without rebuilding the full workspace snapshot');
  assert.equal(result.appliedCount,1);
  assert.equal(result.publishedCount,1);
  assert.equal(result.acknowledgedCount,1);
  assert.deepEqual(h.applied,['remote-remote-concurrent-disjoint']);
  assert.deepEqual(h.published,['local-concurrent-disjoint']);
  assert.deepEqual(h.acknowledgements,['local-concurrent-disjoint']);
  assert.equal(h.cursor().publishRevision,2);
  assert.equal(h.cursor().acknowledgedSequence,1);
}
{
  const pendingSnapshot={status:'pending',ownerUserId:'account-A',
    operationId:'compatibility-shadow-before-remote-apply',localSequence:5,
    baseServerVersion:'snapshot-stamp',payload};
  const rebases=[];
  const h=coordinatorHarness({
    remoteGroups:[remoteOperation(1,'remote-with-shadow')],
    localGroups:[makeGroup('local-with-shadow',1,[putChange('topics','local-with-shadow')])],
    pendingSnapshot,
    rebasePendingSnapshot:async(owner,pending,version)=>{
      rebases.push({owner,operationId:pending.operationId,version});
      return owner==='account-A'&&pending.operationId===pendingSnapshot.operationId&&
        version==='snapshot-stamp';
    }
  });
  const result=await h.api.synchronize('account-A',{maxRounds:5});
  assert.equal(result.ok,true,
    'the compatibility recovery snapshot must be rebased after a disjoint remote apply before local outbox publication');
  assert.equal(rebases.length,1);
  assert.equal(rebases[0].owner,'account-A');
  assert.equal(rebases[0].version,'snapshot-stamp');
  assert.equal(result.publishedCount,1);
  assert.equal(result.acknowledgedCount,1);
}
{
  const h=coordinatorHarness({mode:'snapshot'});
  const result=await h.api.synchronize('account-A');
  assert.equal(result.skipped,true);
  assert.equal(result.mode,'snapshot','snapshot-mode accounts must stay on the legacy snapshot protocol');
  assert.equal(h.calls.some(call=>call.name==='nexus_publish_entity_operation'),false);
}
{
  const h=coordinatorHarness({protocolVersion:2});
  const result=await h.api.synchronize('account-A');
  assert.equal(result.ok,false,'an unsupported future delta protocol must not be interpreted using version 1 rules');
  assert.equal(result.snapshotRequired,true);
  assert.equal(result.reason,'unsupported_remote_sync_state');
  assert.equal(h.calls.some(call=>call.name==='nexus_publish_entity_operation'),false,
    'an unsupported mixed-version state must fail closed before publishing local changes');
}

{
  let cleanupCalls=0;
  const h=coordinatorHarness({
    headRevision:9,snapshotRevision:8,compactedThroughRevision:8,initialPublishRevision:9,
    compactOperations:async()=>{cleanupCalls++;return {ok:true,complete:true,pending:false};}
  });
  const result=await h.api.synchronize('account-A',{maxRounds:5,snapshotCompactionThreshold:250});
  assert.equal(result.ok,true,
    'a one-operation remote tail must complete sync without waiting for cleanup-only compaction work');
  assert.equal(result.appliedCount,0);
  assert.equal(result.snapshotCompaction,null,
    'below-threshold cleanup is maintenance, not part of the successful sync result');
  assert.equal(cleanupCalls,0,
    'cleanup-only cursor, compatibility snapshot and outbox checks must be deferred while a small remote tail remains');
}

{
  let compactCalls=0;
  const h=coordinatorHarness({
    headRevision:250,snapshotRevision:0,compactedThroughRevision:0,initialPublishRevision:250,
    compactSnapshot:async(owner,options)=>{
      compactCalls++;
      assert.equal(owner,'account-A');
      assert.equal(options.maxGroups,100);
      assert.equal(options.maxBytes,8*1048576);
      return {ok:true,recovered:true,snapshotRevision:250,headRevision:250,
        compaction:{ok:false,pending:true,reason:'compaction_permission_not_enabled'}};
    }
  });
  const result=await h.api.synchronize('account-A',{maxRounds:5,snapshotCompactionThreshold:250});
  assert.equal(result.ok,true,'idle sync should remain successful when checkpointing is deferred');
  assert.equal(compactCalls,1,'a fully reconciled delta history at the threshold should request one snapshot checkpoint');
  assert.equal(result.snapshotCompaction.completed,true,
    'successful checkpoint publication should be surfaced to the sync caller');
  assert.equal(result.snapshotCompaction.snapshotPublished,true);
  assert.equal(result.snapshotCompaction.cleanupPending,true,
    'the checkpoint must disclose that physical log cleanup remains pending');
  assert.equal(result.snapshotCompaction.cleanup.reason,'compaction_permission_not_enabled');
}

{
  let cleanupCalls=0;
  const h=coordinatorHarness({
    headRevision:250,snapshotRevision:250,compactedThroughRevision:250,initialPublishRevision:250,
    compactOperations:async(owner,floor,signal)=>{
      cleanupCalls++;
      assert.equal(owner,'account-A');
      assert.equal(floor,250);
      assert.equal(signal,null);
      return {ok:false,complete:false,pending:true,
        reason:'entity_operation_compaction_unavailable',deletedOperations:0,deletedReceipts:0,rounds:1};
    }
  });
  const result=await h.api.synchronize('account-A',{maxRounds:5,snapshotCompactionThreshold:250});
  assert.equal(result.ok,true,'a deferred physical cleanup retry must not turn a completed sync into failure');
  assert.equal(cleanupCalls,1,
    'a fully idle account with an advanced snapshot floor must retry pending physical cleanup below the snapshot threshold');
  assert.equal(result.snapshotCompaction.snapshotPublished,false,
    'a cleanup-only retry must not create another full workspace snapshot');
  assert.equal(result.snapshotCompaction.cleanupPending,true);
  assert.equal(result.snapshotCompaction.cleanup.reason,'entity_operation_compaction_unavailable');
}

{
  let cleanupCalls=0;
  const h=coordinatorHarness({
    headRevision:250,snapshotRevision:250,compactedThroughRevision:250,initialPublishRevision:250,
    localGroups:[makeGroup('still-pending-local-change',1,[putChange('topics','pending-topic')])],
    rejectLocalPublish:true,
    compactOperations:async()=>{cleanupCalls++;return {ok:true,complete:true,pending:false};}
  });
  const result=await h.api.synchronize('account-A',{maxRounds:5});
  assert.equal(result.ok,false);
  assert.equal(result.conflict,true,
    'the simulated server revision conflict must leave the local outbox unresolved');
  assert.equal(h.acknowledgements.length,0,
    'the local outbox group must remain unacknowledged after a server revision conflict');
  assert.equal(cleanupCalls,0,'physical cleanup must wait until all local operation groups are reconciled');
}

{
  let compactCalls=0;
  const h=coordinatorHarness({
    headRevision:249,snapshotRevision:0,initialPublishRevision:249,
    compactSnapshot:async()=>{compactCalls++;return {ok:true};}
  });
  const result=await h.api.synchronize('account-A',{maxRounds:5,snapshotCompactionThreshold:250});
  assert.equal(result.ok,true);
  assert.equal(compactCalls,0,'the client must not checkpoint before the configured operation-history threshold');
  assert.equal(result.snapshotCompaction,null);
}


{
  const baseSnapshot={
    app:'Nexus Spaced Repetition Tracker',schema:4,serverVersion:'snapshot-stamp',
    state:{
      schema:3,streams:[{id:'stream-main',name:'Main'}],
      subjects:[{id:'subject-main',name:'Main',streamId:'stream-main'}],
      topics:[
        {id:'topic-shared',name:'Shared',subjectId:'subject-main',notes:'Base notes'},
        {id:'topic-delete',name:'Delete me',subjectId:'subject-main',notes:'Keep only in base'}
      ],
      history:[],exams:[],settings:{theme:'light',intervalCap:120}
    },
    featureState:{
      settings:{dailyMinutes:90,weeklyReviewGoal:100},
      fsrsSettings:{request_retention:0.9,maximum_interval:120},
      selectedTopicIds:[],taskChecks:{},journal:[],papers:[],goals:[],studyLogs:[]
    }
  };
  const localSnapshot=JSON.parse(JSON.stringify(baseSnapshot));
  localSnapshot.state.topics[0].notes='Local notes';
  localSnapshot.state.topics.push({id:'topic-local',name:'Local only',subjectId:'subject-main',notes:'Local addition'});
  localSnapshot.state.settings.intervalCap=150;
  localSnapshot.featureState.settings.weeklyReviewGoal=120;
  const remoteGroups=[
    {revision:1,operation_id:'remote-op-one',changes:[
      {ordinal:0,collection:'trackerMeta',id:'tracker',operation:'put',position:0,
        value:{schema:3,settings:{theme:'dark',intervalCap:120}}},
      {ordinal:1,collection:'featureMeta',id:'features',operation:'put',position:0,
        value:{settings:{dailyMinutes:120,weeklyReviewGoal:100},
          fsrsSettings:{request_retention:0.9,maximum_interval:120},selectedTopicIds:[],taskChecks:{}}},
      {ordinal:2,collection:'topics',id:'topic-shared',operation:'put',position:0,
        value:{id:'topic-shared',name:'Shared',subjectId:'subject-main',notes:'Remote notes'}},
      {ordinal:3,collection:'topics',id:'topic-remote',operation:'put',position:2,
        value:{id:'topic-remote',name:'Remote only',subjectId:'subject-main',notes:'Remote addition'}}
    ]},
    {revision:2,operation_id:'remote-op-two',changes:[
      {ordinal:0,collection:'topics',id:'topic-delete',operation:'delete',position:null,value:null}
    ]},
    {revision:3,operation_id:'remote-op-three',changes:[
      {ordinal:0,collection:'topics',id:'topic-after-delete',operation:'put',position:2,
        value:{id:'topic-after-delete',name:'After delete',subjectId:'subject-main',notes:'Later group'}}
    ]}
  ];
  const prepared=await window.NexusEntityDeltaSync.prepareSnapshotReconciliation(
    baseSnapshot,localSnapshot,remoteGroups,0,3
  );
  assert.equal(prepared.ok,true,'reconciliation should rebuild a contiguous remote snapshot and run the shared merge');
  assert.equal(prepared.throughRevision,3);
  assert.equal(prepared.groupCount,3);
  assert.equal(prepared.changeCount,6);
  const mergedTopics=prepared.payload.state.topics;
  assert.equal(mergedTopics.find(row=>row.id==='topic-shared').notes,'Local notes',
    'the existing merge policy should preserve the local side of a same-field conflict');
  assert.ok(mergedTopics.some(row=>row.id==='topic-local'),'local-only records must survive');
  assert.ok(mergedTopics.some(row=>row.id==='topic-remote'),'remote-only records must survive');
  assert.ok(mergedTopics.some(row=>row.id==='topic-after-delete'),
    'a later insert must use the compacted order produced by the preceding deletion group');
  assert.ok(!mergedTopics.some(row=>row.id==='topic-delete'),'a one-sided remote deletion must be preserved');
  assert.equal(prepared.payload.state.settings.theme,'dark','remote metadata-root edits must be reconstructed');
  assert.equal(prepared.payload.state.settings.intervalCap,150,'independent local metadata-root edits must survive');
  assert.equal(prepared.payload.featureState.settings.dailyMinutes,120,'Study Hub metadata-root edits must be reconstructed');
  assert.equal(prepared.payload.featureState.settings.weeklyReviewGoal,120,'independent local Study Hub edits must survive');
  assert.ok(prepared.conflicts.length>0,'the losing concurrent value must be surfaced for the existing conflict archive');
  assert.equal(baseSnapshot.state.topics[0].notes,'Base notes','remote reconstruction must not mutate the verified base');
  assert.equal(localSnapshot.state.topics[0].notes,'Local notes','remote reconstruction must not mutate the active local workspace');

  const gap=window.NexusEntityDeltaSync.reconstructRemoteSnapshot(
    baseSnapshot,[remoteGroups[1]],0,3
  );
  assert.equal(gap.ok,false,'a missing first revision must fail closed');
  assert.equal(gap.reason,'remote_revision_gap');

  const collision=window.NexusEntityDeltaSync.reconstructRemoteSnapshot(baseSnapshot,[{
    revision:1,operation_id:'position-collision',changes:[{
      collection:'topics',id:'topic-collision',operation:'put',position:0,
      value:{id:'topic-collision',name:'Ambiguous position',subjectId:'subject-main'}
    }]
  }],0,1);
  assert.equal(collision.ok,false,'ambiguous record order must not be guessed during reconstruction');
  assert.equal(collision.reason,'remote_snapshot_position_collision');

  const limited=window.NexusEntityDeltaSync.reconstructRemoteSnapshot(
    baseSnapshot,remoteGroups,0,2,{maxGroups:1}
  );
  assert.equal(limited.ok,false,'reconstruction must enforce its total group budget');
  assert.equal(limited.reason,'remote_reconciliation_group_limit');
  let cooperativeYields=0;
  const originalSetTimeout=sandbox.setTimeout;
  sandbox.setTimeout=(callback,delay,...args)=>{
    if(delay===0)cooperativeYields++;
    return originalSetTimeout(callback,delay,...args);
  };
  const cooperative=await window.NexusEntityDeltaSync.reconstructRemoteSnapshotCooperatively(
    baseSnapshot,remoteGroups,0,3,{yieldEveryGroups:1}
  );
  sandbox.setTimeout=originalSetTimeout;
  const synchronous=window.NexusEntityDeltaSync.reconstructRemoteSnapshot(baseSnapshot,remoteGroups,0,3);
  assert.equal(cooperative.ok,true);
  assert.equal(cooperative.cooperative,true);
  assert.equal(cooperative.throughRevision,3);
  assert.ok(cooperativeYields>=2);
  assert.deepEqual(cooperative.payload,synchronous.payload);
}

{
  const baseSnapshot={
    app:'Nexus Spaced Repetition Tracker',schema:4,serverVersion:'snapshot-stamp',
    state:{schema:3,streams:[],subjects:[],topics:[
      {id:'topic-shared',name:'Shared',subjectId:'subject-main',notes:'Base notes'}
    ],history:[],exams:[],settings:{}},
    featureState:{settings:{dailyMinutes:90},journal:[],papers:[],goals:[],studyLogs:[]}
  };
  const localSnapshot=JSON.parse(JSON.stringify(baseSnapshot));
  localSnapshot.state.topics[0].notes='Local recovery candidate';
  const remoteGroups=[{
    revision:1,operation_id:'remote-op-one',changes:[{
      ordinal:0,collection:'topics',id:'topic-shared',operation:'put',position:0,
      value:{id:'topic-shared',name:'Shared',subjectId:'subject-main',notes:'Remote recovery candidate'}
    }]
  }];
  const state={
    mode:'delta',protocol_version:1,head_revision:1,snapshot_revision:0,
    compacted_through_revision:0,snapshot_updated_at:'snapshot-stamp'
  };
  const calls=[];
  const client={
    auth:{async getUser(){return {data:{user:{id:'account-A'}},error:null};}},
    async rpc(name,args){
      calls.push({name,args:args||null});
      if(name==='nexus_get_entity_sync_state')return {data:{...state},error:null};
      if(name==='nexus_read_entity_operations'){
        const page=remoteGroups.filter(group=>group.revision>args.p_after_revision)
          .slice(0,args.p_limit_groups);
        return {data:{
          mode:'delta',snapshot_required:false,head_revision:state.head_revision,
          snapshot_revision:state.snapshot_revision,
          compacted_through_revision:state.compacted_through_revision,
          next_revision:page.length?page[page.length-1].revision:args.p_after_revision,
          bytes:4096,groups:page
        },error:null};
      }
      return {data:null,error:{code:'unexpected_rpc'}};
    }
  };
  const pending={status:'pending',operationId:'local-queue-op',ownerUserId:'account-A',
    localSequence:11,baseServerVersion:'snapshot-stamp',payload:localSnapshot};
  const api=factory({
    enabled:true,client,storage:{},
    getActiveOwner:()=> 'account-A',getLocalOwner:()=> 'account-A',
    getLocalBase:async()=>({...baseSnapshot}),
    getLocalWorkspace:async()=>localSnapshot,
    getPendingSnapshot:async()=>pending,
    readRemoteSnapshot:async()=>({payload:{...baseSnapshot,__nexusDeltaSync:'entity-delta-v1'},
      updated_at:'snapshot-stamp'}),
    sameWorkspace:async(left,right)=>JSON.stringify(left)===JSON.stringify(right)
  });
  const prepared=await api.prepareConflictRecovery('account-A');
  assert.equal(prepared.ok,true,'the client should prepare a recoverable merge candidate from the snapshot revision');
  assert.equal(prepared.requiresSnapshotPublication,true);
  assert.equal(prepared.requiresLocalRebase,true);
  assert.equal(prepared.expectedHeadRevision,1);
  assert.equal(prepared.payload.state.topics[0].notes,'Local recovery candidate');
  assert.ok(prepared.conflicts.length>0);
  assert.equal(calls.filter(call=>call.name==='nexus_read_entity_operations').length,1);
  assert.equal(calls.some(call=>call.name==='nexus_publish_entity_snapshot'),false,
    'preparation must never publish or compact a snapshot');
  assert.equal(calls.some(call=>call.name==='nexus_publish_entity_operation'),false,
    'preparation must never publish or acknowledge local operations');
}

{
  const oldBase={
    app:'Nexus Spaced Repetition Tracker',schema:4,serverVersion:'old-snapshot-stamp',
    state:{schema:3,streams:[],subjects:[{id:'subject-main',name:'Main'}],topics:[
      {id:'topic-local-edit',name:'Local edit',subjectId:'subject-main',notes:'Old base notes'},
      {id:'topic-remote-snapshot',name:'Remote snapshot',subjectId:'subject-main',notes:'Old remote value'}
    ],history:[],exams:[],settings:{theme:'light'}},
    featureState:{settings:{dailyMinutes:60},journal:[],papers:[],goals:[],studyLogs:[]}
  };
  const oldLocal=JSON.parse(JSON.stringify(oldBase));
  oldLocal.state.topics[0].notes='Edited while device was offline';
  oldLocal.featureState.settings.dailyMinutes=90;
  const currentRemoteSnapshot={
    app:'Nexus Spaced Repetition Tracker',schema:4,exportedAt:'current-snapshot',
    __nexusDeltaSync:'entity-delta-v1',
    state:{...oldBase.state,settings:{theme:'dark'},topics:[
      oldBase.state.topics[0],
      {...oldBase.state.topics[1],notes:'Updated by another device'},
      {id:'topic-cloud-only',name:'Cloud only',subjectId:'subject-main',notes:'Added before compaction'}
    ]},
    featureState:{...oldBase.featureState,settings:{dailyMinutes:60,weeklyReviewGoal:120}}
  };
  const tailGroup={revision:6,operation_id:'post-compaction-tail',changes:[{
    ordinal:0,collection:'topics',id:'topic-after-snapshot',operation:'put',position:3,
    value:{id:'topic-after-snapshot',name:'After snapshot',subjectId:'subject-main',notes:'Delta after compaction'}
  }]};
  const remoteState={mode:'delta',protocol_version:1,head_revision:6,snapshot_revision:5,
    compacted_through_revision:5,snapshot_updated_at:'new-snapshot-stamp'};
  const calls=[];
  const client={
    auth:{async getUser(){return {data:{user:{id:'account-A'}},error:null};}},
    async rpc(name,args){
      calls.push({name,args:args||null});
      if(name==='nexus_get_entity_sync_state')return {data:{...remoteState},error:null};
      if(name==='nexus_read_entity_operations')return {data:{
        mode:'delta',snapshot_required:false,head_revision:remoteState.head_revision,
        snapshot_revision:remoteState.snapshot_revision,
        compacted_through_revision:remoteState.compacted_through_revision,
        next_revision:6,bytes:1024,groups:args.p_after_revision===5?[tailGroup]:[]
      },error:null};
      return {data:null,error:{code:'unexpected_rpc'}};
    }
  };
  let snapshotReads=0;
  const api=factory({
    enabled:true,client,storage:{},
    getActiveOwner:()=> 'account-A',getLocalOwner:()=> 'account-A',
    getLocalBase:async()=>({...oldBase}),
    getLocalWorkspace:async()=>JSON.parse(JSON.stringify(oldLocal)),
    getPendingSnapshot:async()=>null,
    readRemoteSnapshot:async owner=>{
      assert.equal(owner,'account-A');
      snapshotReads++;
      return {payload:JSON.parse(JSON.stringify(currentRemoteSnapshot)),
        updated_at:'new-snapshot-stamp',storageMode:'jsonb'};
    },
    sameWorkspace:async(left,right)=>JSON.stringify(left)===JSON.stringify(right)
  });
  const prepared=await api.prepareConflictRecovery('account-A',{maxGroups:20});
  assert.equal(prepared.ok,true,
    'a client with an older local base must recover by reading the current verified snapshot after compaction');
  assert.equal(prepared.baselineAdvanced,true);
  assert.equal(prepared.snapshotRevision,5);
  assert.equal(prepared.expectedHeadRevision,6);
  assert.equal(snapshotReads,1);
  assert.equal(prepared.payload.state.topics.find(row=>row.id==='topic-local-edit').notes,
    'Edited while device was offline','local edits made after the old base must survive snapshot advancement');
  assert.equal(prepared.payload.state.topics.find(row=>row.id==='topic-remote-snapshot').notes,
    'Updated by another device','changes in the newer compacted snapshot must be included');
  assert.ok(prepared.payload.state.topics.some(row=>row.id==='topic-cloud-only'),
    'remote records introduced before compaction must survive');
  assert.ok(prepared.payload.state.topics.some(row=>row.id==='topic-after-snapshot'),
    'deltas published after the compacted snapshot must be replayed');
  assert.equal(prepared.payload.state.settings.theme,'dark');
  assert.equal(prepared.payload.featureState.settings.weeklyReviewGoal,120);
  assert.equal(prepared.payload.featureState.settings.dailyMinutes,90,
    'independent offline Study Hub changes must survive the baseline rebase');
  assert.equal(calls.filter(call=>call.name==='nexus_read_entity_operations').length,1);
  assert.equal(calls.some(call=>call.name==='nexus_publish_entity_operation'),false,
    'stale-device recovery preparation must not publish deltas before the verified snapshot merge');

  const unverifiedApi=factory({
    enabled:true,client,storage:{},
    getActiveOwner:()=> 'account-A',getLocalOwner:()=> 'account-A',
    getLocalBase:async()=>({...oldBase}),
    getLocalWorkspace:async()=>JSON.parse(JSON.stringify(oldLocal)),
    getPendingSnapshot:async()=>null,
    readRemoteSnapshot:async()=>({payload:currentRemoteSnapshot,updated_at:'wrong-snapshot-stamp'}),
    sameWorkspace:async(left,right)=>JSON.stringify(left)===JSON.stringify(right)
  });
  const rejected=await unverifiedApi.prepareConflictRecovery('account-A');
  assert.equal(rejected.ok,false);
  assert.equal(rejected.reason,'remote_snapshot_baseline_unverified',
    'the old local workspace must not merge against a snapshot whose CAS timestamp does not match server sync state');
}

{
  const stamp='verified-missing-local-base';
  const remoteSnapshot={
    app:'Nexus Spaced Repetition Tracker',schema:4,exportedAt:'verified-remote-base',
    __nexusDeltaSync:'entity-delta-v1',
    state:{schema:3,streams:[],subjects:[{id:'subject-main',name:'Main'}],topics:[
      {id:'topic-local',name:'Local topic',subjectId:'subject-main',notes:'Remote base value'}
    ],history:[],exams:[],settings:{theme:'dark'}},
    featureState:{settings:{dailyMinutes:60},journal:[],papers:[],goals:[],studyLogs:[]}
  };
  const localSnapshot=JSON.parse(JSON.stringify(remoteSnapshot));
  localSnapshot.state.topics[0].notes='Offline edit after verified snapshot';
  localSnapshot.featureState.settings.dailyMinutes=90;
  const tailGroup={revision:6,operation_id:'missing-base-tail',changes:[{
    ordinal:0,collection:'topics',id:'topic-cloud-tail',operation:'put',position:1,
    value:{id:'topic-cloud-tail',name:'Cloud tail',subjectId:'subject-main',notes:'Published after snapshot'}
  }]};
  const remoteState={mode:'delta',protocol_version:1,head_revision:6,snapshot_revision:5,
    compacted_through_revision:5,snapshot_updated_at:stamp};
  const pending={operationId:'pending-owner-A',ownerUserId:'account-A',status:'pending',
    baseServerVersion:stamp,localSequence:12,payload:JSON.parse(JSON.stringify(localSnapshot))};
  const calls=[];
  const client={
    auth:{async getUser(){return {data:{user:{id:'account-A'}},error:null};}},
    async rpc(name,args){
      calls.push({name,args:args||null});
      if(name==='nexus_get_entity_sync_state')return {data:{...remoteState},error:null};
      if(name==='nexus_read_entity_operations')return {data:{
        mode:'delta',snapshot_required:false,head_revision:remoteState.head_revision,
        snapshot_revision:remoteState.snapshot_revision,
        compacted_through_revision:remoteState.compacted_through_revision,
        next_revision:6,bytes:1024,groups:args.p_after_revision===5?[tailGroup]:[]
      },error:null};
      return {data:null,error:{code:'unexpected_rpc'}};
    }
  };
  let snapshotReads=0;
  const api=factory({
    enabled:true,client,storage:{},
    getActiveOwner:()=> 'account-A',getLocalOwner:()=> 'account-A',
    getLocalBase:async()=>null,
    getLocalWorkspace:async()=>JSON.parse(JSON.stringify(localSnapshot)),
    getPendingSnapshot:async()=>({...pending}),
    readRemoteSnapshot:async owner=>{
      assert.equal(owner,'account-A');
      snapshotReads++;
      return {payload:JSON.parse(JSON.stringify(remoteSnapshot)),updated_at:stamp,storageMode:'chunked'};
    },
    sameWorkspace:async(left,right)=>JSON.stringify(left)===JSON.stringify(right)
  });
  const prepared=await api.prepareConflictRecovery('account-A',{maxGroups:20});
  assert.equal(prepared.ok,true,
    'a missing local base should be reconstructed from the exact owner-pending version after remote verification: '+JSON.stringify(prepared));
  assert.equal(prepared.baselineReconstructed,true);
  assert.equal(prepared.baselineAdvanced,false);
  assert.equal(snapshotReads,1);
  assert.equal(prepared.payload.state.topics.find(row=>row.id==='topic-local').notes,
    'Offline edit after verified snapshot','local edits must survive reconstruction of a missing merge base');
  assert.ok(prepared.payload.state.topics.some(row=>row.id==='topic-cloud-tail'),
    'remote delta operations after the verified snapshot must be replayed');
  assert.equal(calls.filter(call=>call.name==='nexus_read_entity_operations').length,1);

  const stalePendingApi=factory({
    enabled:true,client,storage:{},
    getActiveOwner:()=> 'account-A',getLocalOwner:()=> 'account-A',
    getLocalBase:async()=>null,
    getLocalWorkspace:async()=>JSON.parse(JSON.stringify(localSnapshot)),
    getPendingSnapshot:async()=>({...pending,baseServerVersion:'older-snapshot-stamp'}),
    readRemoteSnapshot:async()=>{throw new Error('must not read a snapshot for a stale queue baseline');},
    sameWorkspace:async(left,right)=>JSON.stringify(left)===JSON.stringify(right)
  });
  const stalePending=await stalePendingApi.prepareConflictRecovery('account-A');
  assert.equal(stalePending.ok,false);
  assert.equal(stalePending.reason,'pending_snapshot_base_version_mismatch',
    'a pending snapshot based on an older server version must not be treated as the current Delta baseline');

  const unverifiedApi=factory({
    enabled:true,client,storage:{},
    getActiveOwner:()=> 'account-A',getLocalOwner:()=> 'account-A',
    getLocalBase:async()=>null,
    getLocalWorkspace:async()=>JSON.parse(JSON.stringify(localSnapshot)),
    getPendingSnapshot:async()=>({...pending}),
    readRemoteSnapshot:async()=>({payload:remoteSnapshot,updated_at:'wrong-snapshot-stamp'}),
    sameWorkspace:async(left,right)=>JSON.stringify(left)===JSON.stringify(right)
  });
  const unverified=await unverifiedApi.prepareConflictRecovery('account-A');
  assert.equal(unverified.ok,false);
  assert.equal(unverified.reason,'remote_snapshot_baseline_unverified',
    'a matching queue timestamp is insufficient until the remote snapshot itself verifies');
}

{
  const baseSnapshot={
    app:'Nexus Spaced Repetition Tracker',schema:4,exportedAt:'base-export',
    state:{schema:3,streams:[],subjects:[{id:'subject-main',name:'Main'}],topics:[
      {id:'topic-shared',name:'Shared',subjectId:'subject-main',notes:'Base notes'}
    ],history:[],exams:[],settings:{}},
    featureState:{settings:{dailyMinutes:90},journal:[],papers:[],goals:[],studyLogs:[]}
  };
  const localSnapshot=JSON.parse(JSON.stringify(baseSnapshot));
  localSnapshot.exportedAt='local-export';
  localSnapshot.state.topics[0].notes='Local recovery candidate';
  const remoteGroup={revision:1,operation_id:'remote-op-recovery',changes:[{
    ordinal:0,collection:'topics',id:'topic-shared',operation:'put',position:0,
    value:{id:'topic-shared',name:'Shared',subjectId:'subject-main',notes:'Remote recovery candidate'}
  }]};
  const state={mode:'delta',protocol_version:1,head_revision:1,snapshot_revision:0,
    compacted_through_revision:0,snapshot_updated_at:'snapshot-stamp'};
  let remoteSnapshot={payload:{...baseSnapshot,__nexusDeltaSync:'entity-delta-v1'},
    updated_at:'snapshot-stamp',storageMode:'chunked'};
  const pending={operationId:'local-queue-recovery',ownerUserId:'account-A',
    baseServerVersion:'snapshot-stamp',localSequence:4,status:'pending',
    payload:JSON.parse(JSON.stringify(localSnapshot))};
  const calls=[];
  const client={
    auth:{async getUser(){return {data:{user:{id:'account-A'}},error:null};}},
    async rpc(name,args){
      calls.push({name,args:args||null});
      if(name==='nexus_get_entity_sync_state')return {data:{...state},error:null};
      if(name==='nexus_read_entity_operations')return {data:{
        mode:'delta',snapshot_required:false,head_revision:state.head_revision,
        snapshot_revision:state.snapshot_revision,compacted_through_revision:state.compacted_through_revision,
        next_revision:1,bytes:1024,groups:args.p_after_revision===0?[remoteGroup]:[]
      },error:null};
      return {data:null,error:{code:'unexpected_rpc'}};
    }
  };
  const base={...baseSnapshot,serverVersion:'snapshot-stamp'};
  let intent=null,staged=null,active=null,cursor=null,migrations=0,publishCalls=0,
    localCommits=0,applied=0;
  const storage={
    async readWorkspaceEntityRecovery(){return intent?{intent:{...intent}}:null;},
    async beginWorkspaceEntityRecovery(owner,input){
      assert.equal(owner,'account-A');
      if(!intent)intent={...input,ownerId:owner,phase:'prepared',activeGeneration:'generation-old'};
      return {ok:true,created:true,intent:{...intent}};
    },
    getStatus(){return {revision:10};},
    async migrateWorkspaceEntities(owner,nextState,nextFeatures,options){
      assert.equal(owner,'account-A');
      assert.equal(options.deferActivation,true);
      assert.equal(options.recoveryIntentId,intent.intentId);
      assert.equal(options.recoveryCandidateDigest,intent.candidateDigest,
        'a replacement generation must be bound to the original candidate digest');
      migrations++;
      if(migrations===1){
        assert.equal(options.recoveryRestage,false);
        throw new Error('simulated interruption after the recovery journal was prepared');
      }
      if(migrations===2)assert.equal(options.recoveryRestage,false,
        'a prepared journal with no staged generation must resume its initial staging path');
      if(migrations>2)assert.equal(options.recoveryRestage,true,
        'an interrupted staged recovery must use the explicit restage path');
      if(!staged){
        staged={ownerId:owner,generation:'generation-new',state:JSON.parse(JSON.stringify(nextState)),
          featureState:JSON.parse(JSON.stringify(nextFeatures)),pending:true};
        intent={...intent,phase:intent.phase==='published'?'published':'staged',pendingGeneration:'generation-new'};
      }
      return {staged:true,generation:'generation-new'};
    },
    async readWorkspaceEntities(owner,options={}){
      if(options.pending)return staged&&staged.ownerId===owner?{...staged}:null;
      return active&&active.ownerId===owner?{...active}:null;
    },
    async markWorkspaceEntityRecoveryPublished(owner,id,publication){
      assert.equal(id,intent.intentId);
      intent={...intent,phase:'published',publication:{...publication}};
      return {ok:true,intent:{...intent}};
    },
    async commitWorkspaceEntityRecovery(){return {ok:true};},
    async readWorkspaceEntityDeltaCursor(owner){
      return cursor?{ok:true,cursor:{...cursor}}:{ok:false,reason:'missing_cursor'};
    }
  };
  const api=factory({
    enabled:true,client,storage,
    getActiveOwner:()=> 'account-A',getLocalOwner:()=> 'account-A',
    getLocalBase:async()=>({...base}),
    getLocalWorkspace:async()=>JSON.parse(JSON.stringify(localSnapshot)),
    getPendingSnapshot:async()=>({...pending}),
    readRemoteSnapshot:async owner=>{
      assert.equal(owner,'account-A');
      return {payload:JSON.parse(JSON.stringify(remoteSnapshot.payload)),
        updated_at:remoteSnapshot.updated_at,storageMode:remoteSnapshot.storageMode};
    },
    sameWorkspace:async(left,right)=>JSON.stringify(left.state)===JSON.stringify(right.state)&&
      JSON.stringify(left.featureState)===JSON.stringify(right.featureState),
    publishSnapshot:async(owner,payload,expectedHead,stamp)=>{
      publishCalls++;
      assert.equal(owner,'account-A');
      assert.equal(expectedHead,1);
      assert.equal(stamp,'snapshot-stamp');
      assert.equal(payload.__nexusDeltaSync,'entity-delta-v1');
      remoteSnapshot={payload:JSON.parse(JSON.stringify(payload)),updated_at:'recovered-stamp',storageMode:'jsonb'};
      state.snapshot_revision=1;state.head_revision=1;state.compacted_through_revision=1;
      state.snapshot_updated_at='recovered-stamp';
      if(publishCalls===1)throw Object.assign(new Error('lost response after publish'),{code:'network_lost'});
      return {verified:true,snapshotRevision:1,headRevision:1,compactedThroughRevision:1,
        updated_at:'recovered-stamp',storageMode:'jsonb',
        compaction:{ok:true,complete:true,pending:false,alreadyCompacted:true,compactedThroughRevision:1,rounds:0}};
    },
    commitLocalRecovery:async(owner,payload,publication,conflicts,metadata)=>{
      localCommits++;
      assert.equal(owner,'account-A');
      assert.equal(metadata.intentId,intent.intentId);
      assert.equal(metadata.candidateDigest,intent.candidateDigest);
      assert.equal(publication.updated_at,'recovered-stamp');
      assert.ok(conflicts.length>0);
      active={ownerId:owner,generation:'generation-new',state:payload.state,
        featureState:payload.featureState,pending:false};
      staged=null;
      cursor={ownerId:owner,generation:'generation-new',publishRevision:1,
        remoteHeadRevision:1,snapshotUpdatedAt:'recovered-stamp',requiresPull:false,
        acknowledgedSequence:4,workspaceRevision:1};
      return {ok:true,generation:'generation-new',cursor:{...cursor},archivedConflicts:conflicts.length};
    },
    applyWorkspace:async workspace=>{
      applied++;
      assert.equal(workspace.generation,'generation-new');
    }
  });
  const recoveryProgress=[];
  const collectRecoveryProgress=event=>recoveryProgress.push({...event});
  const preparedAttempt=await api.publishConflictRecovery('account-A',{onProgress:collectRecoveryProgress});
  assert.equal(preparedAttempt.ok,false,
    'an interrupted initial staging attempt must leave the durable recovery journal prepared');
  assert.equal(intent.phase,'prepared',
    'the prepared recovery journal must remain available for a safe retry');
  assert.equal(migrations,1);
  const firstStageStart=recoveryProgress.find(event=>
    event.recoveryStep==='stage-generation'&&event.progressPhase==='started');
  const firstStageFailure=recoveryProgress.find(event=>
    event.recoveryStep==='stage-generation'&&event.progressPhase==='failed');
  assert.ok(firstStageStart,'recovery diagnostics must mark the start of local generation staging');
  assert.equal(firstStageStart.journalPhase,'prepared',
    'generation staging must report that the durable journal is still prepared');
  assert.ok(firstStageFailure,'a failed generation migration must emit a failed progress marker');
  assert.equal(firstStageFailure.ok,false);
  assert.equal(firstStageFailure.failureReason,'recovery_step_threw',
    'a thrown recovery step must expose a safe diagnostic reason without leaking its raw exception');
  assert.ok(Number.isSafeInteger(firstStageFailure.durationMs));
  assert.equal(publishCalls,0,'snapshot publication must not start until a candidate generation is staged');
  assert.equal(localCommits,0,'an incomplete staging attempt must not advance the local merge base');
  const first=await api.publishConflictRecovery('account-A',{onProgress:collectRecoveryProgress});
  assert.equal(first.ok,false,'a lost publication response must leave the local candidate staged');
  assert.equal(intent.phase,'staged','the crash-recovery intent must survive a lost server response');
  assert.equal(migrations,2,'the prepared candidate should be staged once after retry');
  assert.equal(localCommits,0,'an unverified/ambiguous write must not advance the local merge base');
  // Simulate a tab/process interruption after the journal reached "staged" but
  // before its pending entity generation remained readable.
  staged=null;
  const second=await api.publishConflictRecovery('account-A',{onProgress:collectRecoveryProgress});
  assert.equal(second.ok,true,'a retry should verify the exact already-published snapshot and finish locally: '+JSON.stringify(second));
  assert.equal(second.recovered,true);
  assert.equal(second.snapshotRevision,1);
  assert.equal(second.compaction?.ok,true,
    'the exact already-published snapshot must be reported as verified');
  assert.equal(second.compaction?.complete,true);
  assert.equal(second.compaction?.pending,false);
  assert.equal(second.compaction?.alreadyCompacted,true);
  assert.equal(second.compaction?.compactedThroughRevision,1);
  assert.equal(second.compaction?.rounds,0);
  assert.deepEqual(Object.keys(second.compaction||{}).sort(),
    ['alreadyCompacted','complete','compactedThroughRevision','ok','pending','rounds'].sort(),
    'the retry must return only the exact already-compacted snapshot evidence');
  assert.equal(migrations,3,'a missing staged generation must be reconstructed exactly once from the same digest-bound candidate');
  assert.ok(recoveryProgress.some(event=>
    event.recoveryStep==='restage-generation'&&event.progressPhase==='completed'&&event.journalPhase==='staged'),
    'recovery progress must identify successful digest-bound restaging after the staged generation is lost');
  assert.equal(publishCalls,1,'the retry must verify and reuse the already-published snapshot without publishing it again');
  assert.equal(second.snapshotReused,true);
  assert.equal(localCommits,1,'the verified publication should cause one atomic local recovery commit');
  assert.equal(applied,1,'the in-memory workspace must only switch after the local commit verifies');
  assert.equal(cursor.publishRevision,1);
  assert.equal(cursor.snapshotUpdatedAt,'recovered-stamp');
  assert.equal(intent.phase,'published','the durable fake journal records the verified server publication');
}



// P34-01: rebuild a realistic 77,144-topic workspace after a compacted remote snapshot.
// The device keeps a local offline edit while another device removes 12,032 old topics
// and updates an unrelated record. Reconciliation must retain the offline work without
// resurrecting records already removed from the current remote history.
{
  const topicCount=77144,historyCount=48000,studyLogCount=24000;
  const largeState={
    schema:3,
    streams:[{id:'large-stream',name:'Commerce'}],
    subjects:[{id:'large-subject',streamId:'large-stream',name:'Accounting'}],
    topics:Array.from({length:topicCount},(_,index)=>({
      id:'large-topic-'+index,subjectId:'large-subject',name:'Topic '+index,
      reviewCount:index%5,intervalDays:index%30,lastRating:index%5+1,
      dueDate:'2026-11-12'
    })),
    history:Array.from({length:historyCount},(_,index)=>({
      id:'large-review-'+index,topicId:'large-topic-'+(index%topicCount),
      reviewedAt:index%2?'2026-11-09':'2026-11-10',rating:index%5+1
    })),
    exams:[],settings:{dailyMinutes:90}
  };
  const largeFeatures={
    version:1,journal:[],papers:[],goals:[],
    studyLogs:Array.from({length:studyLogCount},(_,index)=>({
      id:'large-log-'+index,date:'2026-11-10',minutes:index%120
    })),
    selectedTopicIds:[]
  };
  const basePayload={
    app:'Nexus Spaced Repetition Tracker',schema:4,
    serverVersion:'large-workspace-snapshot-stamp',
    __nexusDeltaSync:'entity-delta-v1',
    state:largeState,featureState:largeFeatures
  };
  const localTopics=largeState.topics.map((topic,index)=>
    index===0?{...topic,notes:'Offline-only local edit'}:topic);
  localTopics.push({
    id:'large-offline-topic',subjectId:'large-subject',
    name:'Created while offline',notes:'Must survive three-way recovery'
  });
  const localPayload={
    ...basePayload,
    state:{...largeState,topics:localTopics},
    featureState:largeFeatures
  };

  const groups=[],deleteCount=12032;
  for(let offset=0;offset<deleteCount;offset+=1000){
    const indices=Array.from(
      {length:Math.min(1000,deleteCount-offset)},
      (_,index)=>10000+offset+index
    );
    const changes=indices.map((topicIndex,ordinal)=>({
      ordinal,collection:'topics',id:'large-topic-'+topicIndex,operation:'delete'
    }));
    if(offset+indices.length===deleteCount){
      changes.push({
        ordinal:changes.length,collection:'topics',id:'large-topic-5',
        operation:'put',position:5,
        value:{...largeState.topics[5],name:'Renamed by remote device'}
      });
    }
    groups.push({
      revision:groups.length+1,
      operation_id:'large-remote-operation-'+(groups.length+1),
      changes
    });
  }

  const prepared=await window.NexusEntityDeltaSync.prepareSnapshotReconciliation(
    basePayload,localPayload,groups,0,groups.length,undefined,
    {maxGroups:20,maxBytes:8*1048576}
  );
  assert.equal(prepared.ok,true,
    'large-workspace reconciliation should rebuild the full current remote view before merging');
  assert.equal(prepared.groupCount,13,
    'the recovery candidate must consume every contiguous remote operation group');
  assert.equal(prepared.changeCount,12033,
    'the recovery candidate must account for every remote delete and update');
  assert.ok(prepared.bytes>0&&prepared.bytes<8*1048576,
    'the remote tail must remain within the bounded recovery byte budget');
  assert.equal(prepared.remotePayload.state.topics.length,topicCount-deleteCount,
    'the reconstructed remote snapshot must not resurrect any of the 12,032 deleted topics');
  assert.equal(prepared.payload.state.topics.length,topicCount-deleteCount+1,
    'the merged workspace must retain the independent offline-created topic');
  const mergedTopics=new Map(prepared.payload.state.topics.map(topic=>[topic.id,topic]));
  assert.equal(mergedTopics.get('large-topic-0').notes,'Offline-only local edit',
    'an unrelated local edit must survive the remote reconstruction');
  assert.equal(mergedTopics.get('large-topic-5').name,'Renamed by remote device',
    'an unrelated remote edit must be present in the merged candidate');
  assert.equal(mergedTopics.has('large-offline-topic'),true,
    'the offline-created topic must remain in the recovery candidate');
  assert.equal(mergedTopics.has('large-topic-10000'),false,
    'a record removed remotely must not be reintroduced by the older local base');
  assert.equal(mergedTopics.has('large-topic-22031'),false,
    'the final record in the bounded deletion tail must also remain deleted');
  assert.equal(prepared.payload.state.history.length,historyCount,
    'review history must remain intact while the large topic collection is reconciled');
  assert.equal(prepared.payload.featureState.studyLogs.length,studyLogCount,
    'Study Hub logs must remain intact while the large workspace is reconciled');
  assert.equal(prepared.conflicts.length,0,
    'independent local and remote edits should not create false merge conflicts');
}

const stagingSupabaseUrl='http://127.0.0.1:54321';
const hostedQaSupabaseUrl='https://xuwfzibxhxzxxupprxsq.supabase.co';
const stagingFunctionStart=cloudSyncSource.indexOf('async function acknowledgeWorkspaceOperationsFromSnapshot(');
const stagingFunctionEnd=cloudSyncSource.indexOf('\nfunction upload(){',stagingFunctionStart);
assert.ok(stagingFunctionStart>=0&&stagingFunctionEnd>stagingFunctionStart,
  'cloud sync must expose an extractable staging-delta coordinator boundary for focused runtime tests');
const stagingFunctionSource=cloudSyncSource.slice(stagingFunctionStart,stagingFunctionEnd);

function makeStagingRuntimeHarness({
  gate=false,localOrigin=true,stagingUrl=stagingSupabaseUrl,recoveryIntent=null,
  syncResult={ok:true,publishedCount:1},recoveryResult={ok:true,recovered:true},
  missingChunkStorage=false,hostedQaGate=false,hostedQaOrigin='',hostedQaBranchOrigin='',
  productionGate=false,browserOrigin=null,sessionUser='account-A',localOwner='account-A',hostedQaRef='fix/sync-account-handoff-reliability',
  remoteState={mode:'delta',protocol_version:1},remoteStateError=null,
  productionEnableResult={ok:true,mode:'delta'},productionEnableError=null,
  pendingProofResult=null,pendingSnapshotEnabled=true,changeLocalOwnerOnEnable=false,
  snapshotTimestamp='production-snapshot-stamp',snapshotReadError=null,
  cursorReadResult=null,outboxReadResult=null,
  projectionResults=[{ok:true,workspaceRevision:4,projectionWorkspaceRevision:4}],
  projectionRebuildResult={ownerId:'account-A',mode:'snapshot-backfill'},
  projectionRebuildError=null
}={}){
  const calls={createClient:0,synchronize:null,synchronizeCount:0,recovery:null,cursorOwner:null,
    outboxOwner:null,outboxAfterSequence:null,
    localBaseOwner:null,pendingOwner:null,chunkWrite:null,localCommit:null,
    stateRead:null,rpc:null,rpcCount:0,enableRpcCount:0,projectionOwners:[],projectionRebuild:0,projectionDiagnostics:[],
    renderCount:0,hubRenderCount:0,featureUpdate:null,fsrsSettings:null};
  let currentRemoteState={
    snapshot_updated_at:'verified-snapshot-stamp',snapshot_revision:3,
    head_revision:3,compacted_through_revision:3,...remoteState
  };
  const stateQuery={
    select(columns){calls.stateRead={...calls.stateRead,columns};return this;},
    eq(column,value){calls.stateRead={...calls.stateRead,filterColumn:column,filterValue:value};return this;},
    abortSignal(value){calls.stateRead={...calls.stateRead,signal:value};return this;},
    async maybeSingle(){
      if(calls.stateRead.table==='nexus_user_data'){
        return {data:snapshotReadError?null:{updated_at:snapshotTimestamp},error:snapshotReadError};
      }
      return {data:currentRemoteState,error:remoteStateError};
    }
  };
  let currentLocalOwner=localOwner;
  const client={
    name:'staging-test-client',
    auth:{async getSession(){return {data:{session:{user:{id:sessionUser}}},error:null};}},
    from(table){calls.stateRead={table,columns:null,filterColumn:null,filterValue:null};return stateQuery;},
    async rpc(name,args){
      calls.rpcCount++;
      if(name==='nexus_enable_entity_delta')calls.enableRpcCount++;
      if(name==='nexus_get_entity_sync_state'){
        return {data:currentRemoteState,error:remoteStateError};
      }
      calls.rpc={name,args};
      if(name==='nexus_enable_entity_delta'){
        if(changeLocalOwnerOnEnable)currentLocalOwner='account-B';
        if(productionEnableError)return {data:null,error:productionEnableError};
        if(productionEnableResult&&productionEnableResult.ok===true&&productionEnableResult.mode==='delta'){
          currentRemoteState={...currentRemoteState,mode:'delta',protocol_version:1};
        }
        return {data:productionEnableResult,error:null};
      }
      return {data:productionEnableResult,error:null};
    }
  };
  const localStorage={getItem:key=>key==='owner-key'?currentLocalOwner:null};
  const payload={state:{streams:[],subjects:[],topics:[],history:[],exams:[]},
    featureState:{journal:[],papers:[],goals:[],studyLogs:[]}};
  const cursor={ownerId:sessionUser,generation:'projection-generation-a',workspaceRevision:0,
    snapshotUpdatedAt:'verified-snapshot-stamp',publishRevision:3,
    remoteHeadRevision:3,acknowledgedSequence:0,requiresPull:false};
  let pendingSnapshot=pendingSnapshotEnabled?{ownerUserId:sessionUser,status:'pending',operationId:'shadow-snapshot-operation',
    localSequence:1,baseServerVersion:'verified-snapshot-stamp',payload}:null;
  const queue={
    getBase(_local,owner){calls.localBaseOwner=owner;return {baseServerVersion:'base-stamp'};},
    getPending(_local,owner){calls.pendingOwner=owner;return pendingSnapshot;},
    acknowledge(_local,owner,operationId,baseVersion,serverVersion){
      calls.shadowSnapshotAcknowledgement={owner,operationId,baseVersion,serverVersion};
      if(pendingSnapshot&&pendingSnapshot.operationId===operationId)pendingSnapshot=null;
      return {acknowledged:true};
    },
    commitVerifiedEntityDeltaSnapshot(...args){calls.localCommit=args;return {ok:true};}
  };
  let projectionIndex=0;
  const storage={
    async readWorkspaceEntityRecovery(owner){
      calls.recoveryOwner=owner;
      return recoveryIntent?{intent:recoveryIntent}:null;
    },
    async readWorkspaceEntityDeltaCursor(owner){
      calls.cursorOwner=owner;
      return cursorReadResult||{ok:true,exists:true,generation:cursor.generation,cursor};
    },
    async readWorkspaceEntityOutboxGroups(owner,afterSequence){
      calls.outboxOwner=owner;calls.outboxAfterSequence=afterSequence;
      return outboxReadResult||{ownerId:owner,generation:cursor.generation,workspaceRevision:cursor.workspaceRevision,
        groups:[],hasMore:false,snapshotRequired:false};
    },
    async waitForWorkspaceEntitySync(owner){
      calls.projectionOwners.push(owner);
      const index=Math.min(projectionIndex++,projectionResults.length-1);
      return projectionResults[index]||{ok:false,reason:'entity_projection_unavailable'};
    },
    async syncWorkspaceEntities(owner,changes,options){
      calls.projectionRebuild++;
      assert.equal(owner,'account-A');
      assert.equal(changes,null);
      assert.equal(options&&options.replace,true);
      if(projectionRebuildError)throw projectionRebuildError;
      return projectionRebuildResult;
    }
  };
  const window={
    NEXUS_ENTITY_DELTA_SYNC_STAGING:gate,
    NEXUS_ENTITY_DELTA_SYNC_HOSTED_QA:hostedQaGate,
    NEXUS_ENTITY_DELTA_SYNC_QA_ORIGIN:hostedQaOrigin,
    NEXUS_ENTITY_DELTA_SYNC_QA_BRANCH_ORIGIN:hostedQaBranchOrigin,
    NEXUS_ENTITY_DELTA_SYNC_QA_REF:hostedQaRef,
    NEXUS_ENTITY_DELTA_SYNC_PRODUCTION:productionGate,
    NEXUS_ENTITY_DELTA_SYNC_PRODUCTION_ORIGIN:productionGate?'https://spaced-repetition-tracker-delta.vercel.app':'',
    NexusOfflineSyncQueue:queue,
    NexusStorage:storage,
    NexusEntityDeltaSync:{
      createClient(options){
        calls.createClient++;
        calls.clientOptions=options;
        let synchronizeIndex=0;
        return {
          async synchronize(owner,syncOptions){
            calls.synchronizeCount++;
            calls.synchronize={owner,options:syncOptions};
            const result=Array.isArray(syncResult)
              ?syncResult[Math.min(synchronizeIndex++,syncResult.length-1)]:syncResult;
            return result;
          },
          async verifyPendingSnapshotRemote(owner,pending){
            if(pendingProofResult)return pendingProofResult;
            return {ok:true,proof:{
              remoteReadbackVerified:true,pendingLocalChangesPreserved:true,
              pendingLocalChangeCount:0,ownerId:owner,
              pendingOperationId:pending.operationId,
              pendingLocalSequence:Number(pending.localSequence),
              snapshotUpdatedAt:currentRemoteState.snapshot_updated_at,
              snapshotRevision:Number(currentRemoteState.snapshot_revision),
              headRevision:Number(currentRemoteState.head_revision),
              compactedThroughRevision:Number(currentRemoteState.compacted_through_revision)
            }};
          },
          async publishConflictRecovery(owner,recoveryOptions){
            calls.recovery={owner,options:recoveryOptions};
            if(recoveryResult&&recoveryResult.ok===true&&recoveryResult.pendingSnapshotCommitted===true)
              pendingSnapshot=null;
            return recoveryResult;
          }
        };
      }
    },
    NexusNormalizeFeatureState:value=>({...value}),
    NexusRepairCurriculumState:value=>({...value,repairedForTest:true}),
    NexusSetFeatureState:(value,options)=>{calls.featureUpdate={value,options};},
    NexusFSRS:{setSettings:(value,options)=>{calls.fsrsSettings={value,options};}},
    NexusRenderHub:()=>{calls.hubRenderCount++;}
  };
  if(!missingChunkStorage){
    window.NexusCloudChunkStorage={
      async writeDeltaSnapshot(...args){
        calls.chunkWrite=args;
        return {verified:true,updated_at:'published-snapshot-stamp'};
      }
    };
  }
  const runtimeOrigin=browserOrigin||(localOrigin?
    'http://127.0.0.1:54321':'https://deploy-preview-126--nexussrt.netlify.app');
  const productionDeltaClientGateOpen=()=>window.NEXUS_ENTITY_DELTA_SYNC_PRODUCTION===true&&
    window.NEXUS_ENTITY_DELTA_SYNC_PRODUCTION_ORIGIN==='https://spaced-repetition-tracker-delta.vercel.app'&&
    stagingUrl==='https://txugbdavblpettcnhcxl.supabase.co'&&
    new URL(runtimeOrigin).protocol==='https:'&&
    new URL(runtimeOrigin).hostname==='spaced-repetition-tracker-delta.vercel.app'&&
    new URL(runtimeOrigin).origin==='https://spaced-repetition-tracker-delta.vercel.app';
  const context={
    window,client,sessionEpoch:0,session:{user:{id:sessionUser}},
    LIVE_SUPABASE_URL:'https://txugbdavblpettcnhcxl.supabase.co',
    LIVE_APP_HOST:'spaced-repetition-tracker-delta.vercel.app',
    productionDeltaIneligibleOwners:new Set(),
    productionDeltaClientGateOpen,
    assertActiveUser:async userId=>{
      const {data,error}=await client.auth.getSession();
      if(error||!data||!data.session||!data.session.user||
         data.session.user.id!==userId||sessionUser!==userId){
        throw new Error('The active account changed during hosted QA state verification.');
      }
    },
    attachAbortSignal:(query,signal)=>
      signal&&query&&typeof query.abortSignal==='function'?query.abortSignal(signal):query,
    localStorage,OWNER_KEY:'owner-key',
    STAGING_CONFIG:{url:stagingSupabaseUrl,key:'staging-test-key'},
    config:()=>({url:stagingUrl}),
    location:{
      hostname:localOrigin?'127.0.0.1':new URL(browserOrigin||'https://deploy-preview-126--nexussrt.netlify.app').hostname,
      origin:browserOrigin||(localOrigin?'http://127.0.0.1:54321':'https://deploy-preview-126--nexussrt.netlify.app'),
      protocol:browserOrigin?new URL(browserOrigin).protocol:(localOrigin?'http:':'https:')
    },
    URL,
    syncDiagErrorCategory:()=> 'other',
    syncDiag:(stage,_owner,details)=>calls.projectionDiagnostics.push({stage,details}),
    snapshot:()=>payload,
    sameWorkspace:()=>true,
    normalizeState:value=>({...value}),
    state:null,ready:true,
    renderAll:()=>{calls.renderCount++;},
    document:{querySelector:()=>({id:'view-studyhub'})}
  };
  vm.createContext(context);
  vm.runInContext(stagingFunctionSource,context,{filename:'cloud-sync-staging-delta-runtime.js'});
  return {context,calls,client,localStorage,payload,run:context.runStagingEntityDeltaSync};
}

const stagingSignal={name:'controlled-preview-abort-signal'};
const closedGate=makeStagingRuntimeHarness();
const closedGateResult=await closedGate.run('account-A',stagingSignal);
assert.equal(closedGateResult.skipped,true,'the cloud-sync integration must retain snapshot sync when its explicit opt-in is absent');
assert.equal(closedGate.calls.createClient,0,'a closed feature gate must not instantiate the delta client');

const pendingClosedGate=makeStagingRuntimeHarness({
  gate:false,recoveryIntent:{intentId:'pending-recovery'}
});
const pendingClosedResult=await pendingClosedGate.run('account-A',stagingSignal);
assert.equal(pendingClosedResult.blockedRecovery,true,
  'a pending recovery journal must block the legacy writer when the staging gate is closed');
assert.equal(pendingClosedResult.reason,'staging_recovery_journal_pending');
assert.equal(pendingClosedGate.calls.createClient,0);

const nonPreviewGate=makeStagingRuntimeHarness({gate:true,localOrigin:false});
assert.equal((await nonPreviewGate.run('account-A',stagingSignal)).skipped,true,
  'the runtime gate must reject a public preview origin even when the local build flag is true');
assert.equal(nonPreviewGate.calls.createClient,0);

const wrongProjectGate=makeStagingRuntimeHarness({
  gate:true,stagingUrl:'https://xuwfzibxhxzxxupprxsq.supabase.co'
});
assert.equal((await wrongProjectGate.run('account-A',stagingSignal)).skipped,true,
  'the runtime gate must reject the existing hosted staging project when the app is local');
assert.equal(wrongProjectGate.calls.createClient,0);

const hostedQaOrigin='https://nexus-dla-01-preview.vercel.app';
const activeHostedQa=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:hostedQaSupabaseUrl,
  hostedQaGate:true,hostedQaOrigin,browserOrigin:hostedQaOrigin,
  remoteState:{mode:'delta',protocol_version:1}
});
const activeHostedQaResult=await activeHostedQa.run('account-A',stagingSignal);
assert.equal(activeHostedQaResult.ok,true,
  'hosted QA may enter the Delta coordinator only on its exact generated Vercel origin and approved staging project');
assert.equal(activeHostedQa.calls.stateRead.table,'nexus_workspace_sync_state');
assert.equal(activeHostedQa.calls.stateRead.columns,'mode');
assert.equal(activeHostedQa.calls.stateRead.filterColumn,'user_id');
assert.equal(activeHostedQa.calls.stateRead.filterValue,'account-A');
assert.equal(activeHostedQa.calls.stateRead.signal,stagingSignal,
  'the remote state preflight must retain the caller abort signal');
assert.equal(activeHostedQa.calls.createClient,1);
assert.equal(activeHostedQa.calls.outboxOwner,'account-A',
  'a successful hosted Delta sync must verify the owner-scoped outbox after synchronization');
assert.equal(activeHostedQa.calls.outboxAfterSequence,0);
assert.deepEqual(activeHostedQa.calls.shadowSnapshotAcknowledgement,{
  owner:'account-A',operationId:'shadow-snapshot-operation',
  baseVersion:'verified-snapshot-stamp',serverVersion:'verified-snapshot-stamp'
},'a clean Delta cursor and empty outbox must acknowledge the matching compatibility shadow');

const unprovenPendingEdit=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:hostedQaSupabaseUrl,
  hostedQaGate:true,hostedQaOrigin,browserOrigin:hostedQaOrigin,
  remoteState:{mode:'delta',protocol_version:1},
  pendingProofResult:{ok:true,proof:{
    remoteReadbackVerified:true,pendingLocalChangesPreserved:false,pendingLocalChangeCount:0,
    ownerId:'account-A',pendingOperationId:'shadow-snapshot-operation',
    pendingLocalSequence:1,snapshotUpdatedAt:'verified-snapshot-stamp',
    snapshotRevision:3,headRevision:3,compactedThroughRevision:3
  }}
});
const unprovenPendingEditResult=await unprovenPendingEdit.run('account-A',stagingSignal);
assert.equal(unprovenPendingEditResult.ok,false,
  'a remote revision readback without the exact pending-local-change proof must not be reported as synced');
assert.equal(unprovenPendingEdit.calls.shadowSnapshotAcknowledgement,undefined,
  'the compatibility shadow must remain pending when its exact edit is not proven in the remote snapshot');

assert.equal(cloudSyncSource.includes('NEXUS_ENTITY_DELTA_SYNC_PRODUCTION_OWNER_IDS'),false,
  'the production runtime must not embed or consult a selected-owner UUID list');

const productionOrigin='https://spaced-repetition-tracker-delta.vercel.app';
const productionSupabaseUrl='https://txugbdavblpettcnhcxl.supabase.co';
const activeProduction=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:productionSupabaseUrl,
  productionGate:true,browserOrigin:productionOrigin,
  remoteState:{mode:'delta',protocol_version:1}
});
const activeProductionResult=await activeProduction.run('account-A',stagingSignal);
assert.equal(activeProductionResult.ok,true,
  'the explicitly enabled production runtime may enter Delta only on the canonical production origin and exact production Supabase project');
assert.equal(activeProduction.calls.createClient,1);
assert.equal(activeProduction.calls.stateRead.filterValue,'account-A');

const productionOwnerEnable=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:productionSupabaseUrl,
  productionGate:true,browserOrigin:productionOrigin,
  remoteState:{mode:'snapshot',protocol_version:1},
  productionEnableResult:{ok:true,mode:'delta'}
});
const productionOwnerEnableResult=await productionOwnerEnable.run('account-A',stagingSignal);
assert.equal(productionOwnerEnableResult.ok,true,
  'an approved production canary owner must enter Delta through the authenticated server-side allowlist RPC');
assert.equal(productionOwnerEnable.calls.rpc.name,'nexus_enable_entity_delta');
assert.equal(productionOwnerEnable.calls.rpc.args.p_expected_updated_at,'production-snapshot-stamp');
assert.equal(productionOwnerEnable.calls.stateRead.table,'nexus_workspace_sync_state',
  'the client must re-read and verify server mode after the authenticated enable RPC');

const productionRolloutOff=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:productionSupabaseUrl,
  productionGate:true,browserOrigin:productionOrigin,
  remoteState:{mode:'snapshot',protocol_version:1},
  productionEnableResult:{ok:false,code:'rollout_not_enabled',mode:'snapshot'}
});
const productionRolloutOffResult=await productionRolloutOff.run('account-A',stagingSignal);
assert.equal(productionRolloutOffResult.skipped,true,
  'a disabled private global rollout switch must keep an owner in snapshot mode');
assert.equal(productionRolloutOffResult.reason,'pilot_not_enabled');
assert.equal(productionRolloutOff.calls.createClient,0);
assert.equal(productionRolloutOff.calls.enableRpcCount,1);
await productionRolloutOff.run('account-A',stagingSignal);
assert.equal(productionRolloutOff.calls.enableRpcCount,1,
  'a server-denied owner must not repeat the enable RPC on every sync in the same page session');
assert.equal(productionRolloutOff.calls.createClient,0);

const productionEnableRejected=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:productionSupabaseUrl,
  productionGate:true,browserOrigin:productionOrigin,
  remoteState:{mode:'snapshot',protocol_version:1},
  productionEnableResult:{ok:false,code:'snapshot_conflict',mode:'snapshot'}
});
const productionEnableRejectedResult=await productionEnableRejected.run('account-A',stagingSignal);
assert.equal(productionEnableRejectedResult.ok,false,
  'a stale snapshot precondition must not enable production Delta or fall through to an unverified write');
assert.equal(productionEnableRejectedResult.reason,'production_delta_enable_snapshot_conflict');
assert.equal(productionEnableRejected.calls.createClient,0);

const productionOwnerSwitch=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:productionSupabaseUrl,
  productionGate:true,browserOrigin:productionOrigin,
  remoteState:{mode:'snapshot',protocol_version:1},
  productionEnableResult:{ok:true,mode:'delta'},
  changeLocalOwnerOnEnable:true
});
const productionOwnerSwitchResult=await productionOwnerSwitch.run('account-A',stagingSignal);
assert.equal(productionOwnerSwitchResult.ok,false,
  'the production enable path must fail closed if the local owner changes during the enable RPC');
assert.equal(productionOwnerSwitchResult.reason,'production_delta_owner_changed_during_enable');
assert.equal(productionOwnerSwitch.calls.createClient,0);

const productionNewOwner=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:productionSupabaseUrl,
  productionGate:true,browserOrigin:productionOrigin,
  sessionUser:'account-B',localOwner:'account-B',
  remoteState:{mode:'snapshot',protocol_version:1},
  productionEnableResult:{ok:true,mode:'delta'}
});
const productionNewOwnerResult=await productionNewOwner.run('account-B',stagingSignal);
assert.equal(productionNewOwnerResult.ok,true,
  'any authenticated owner with the matching local workspace may enroll when the private global switch is enabled');
assert.equal(productionNewOwner.calls.rpc.name,'nexus_enable_entity_delta');
assert.equal(productionNewOwner.calls.createClient,1,
  'the client must not require a build-time owner UUID after server-side universal enrollment');

const productionFirstSnapshot=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:productionSupabaseUrl,
  productionGate:true,browserOrigin:productionOrigin,
  sessionUser:'new-owner',localOwner:'new-owner',
  remoteState:null,
  productionEnableResult:{ok:true,mode:'delta'}
});
const productionFirstSnapshotResult=await productionFirstSnapshot.run('new-owner',stagingSignal);
assert.equal(productionFirstSnapshotResult.ok,true,
  'a newly created workspace with a verified compatibility snapshot must be enabled even when its sync-state row did not exist before the RPC');
assert.equal(productionFirstSnapshot.calls.rpc.name,'nexus_enable_entity_delta');
assert.equal(productionFirstSnapshot.calls.createClient,1,
  'after the enable RPC creates the sync-state row, the runtime must not incorrectly remain in snapshot mode');

const productionGateOff=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:productionSupabaseUrl,
  productionGate:false,browserOrigin:productionOrigin,
  remoteState:{mode:'delta',protocol_version:1}
});
assert.equal((await productionGateOff.run('account-A',stagingSignal)).skipped,true,
  'the canonical production origin must remain snapshot-only unless the build-time production gate is enabled');
assert.equal(productionGateOff.calls.createClient,0);

const productionWrongOrigin=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:productionSupabaseUrl,
  productionGate:true,browserOrigin:'https://nexus-preview.vercel.app',
  remoteState:{mode:'delta',protocol_version:1}
});
assert.equal((await productionWrongOrigin.run('account-A',stagingSignal)).skipped,true,
  'a preview or alternate origin must not inherit the production Delta gate');
assert.equal(productionWrongOrigin.calls.createClient,0);

const productionWrongProject=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:hostedQaSupabaseUrl,
  productionGate:true,browserOrigin:productionOrigin,
  remoteState:{mode:'delta',protocol_version:1}
});
assert.equal((await productionWrongProject.run('account-A',stagingSignal)).skipped,true,
  'the production Delta gate must reject any project other than the exact production Supabase project');
assert.equal(productionWrongProject.calls.createClient,0);

const productionWrongOwner=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:productionSupabaseUrl,
  productionGate:true,browserOrigin:productionOrigin,
  sessionUser:'account-B',localOwner:'account-B',
  remoteState:{mode:'delta',protocol_version:1}
});
assert.equal((await productionWrongOwner.run('account-A',stagingSignal)).skipped,true,
  'the production gate must still require the authenticated owner and local workspace owner to match the requested owner');
assert.equal(productionWrongOwner.calls.createClient,0);

const hostedCursorMismatch=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:hostedQaSupabaseUrl,
  hostedQaGate:true,hostedQaOrigin,browserOrigin:hostedQaOrigin,
  remoteState:{mode:'delta',protocol_version:1},
  cursorReadResult:{ok:false,snapshotRequired:true,reason:'local_delta_cursor_mismatch'}
});
const hostedCursorMismatchResult=await hostedCursorMismatch.run('account-A',stagingSignal);
assert.equal(hostedCursorMismatchResult.ok,false,
  'a successful coordinator response must not mask a missing or invalid durable cursor');
assert.equal(hostedCursorMismatchResult.reason,'local_delta_cursor_mismatch');

const hostedCursorMismatchRecovery=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:hostedQaSupabaseUrl,
  hostedQaGate:true,hostedQaOrigin,browserOrigin:hostedQaOrigin,
  syncResult:[
    {ok:false,snapshotRequired:true,reason:'local_delta_cursor_mismatch'},
    {ok:true,publishedCount:0,acknowledgedCount:0,appliedCount:0}
  ],
  pendingSnapshotEnabled:false,
  recoveryResult:{ok:true,recovered:true,snapshotRevision:3,headRevision:3}
});
const hostedCursorMismatchRecoveryResult=await hostedCursorMismatchRecovery.run('account-A',stagingSignal);
assert.equal(hostedCursorMismatchRecoveryResult.ok,true,
  'a local Delta cursor/manifest mismatch must enter snapshot recovery and verify its replacement cursor: '+JSON.stringify(hostedCursorMismatchRecoveryResult));
assert.equal(hostedCursorMismatchRecoveryResult.recovered,true);
assert.equal(hostedCursorMismatchRecoveryResult.recoveryTriggerReason,'local_delta_cursor_mismatch');
assert.equal(hostedCursorMismatchRecovery.calls.recovery.owner,'account-A');
assert.equal(hostedCursorMismatchRecovery.calls.synchronizeCount,2,
  'cursor mismatch recovery must be followed by a fresh authenticated Delta verification');
assert.ok(hostedCursorMismatchRecovery.calls.projectionDiagnostics.some(event =>
  event.stage==='delta-recovery-verification' && event.details?.ok===true &&
  event.details?.recoveryTriggerReason==='local_delta_cursor_mismatch'),
  'recovery must not report success until its replacement cursor and outbox are verified');

const hostedOutboxPending=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:hostedQaSupabaseUrl,
  hostedQaGate:true,hostedQaOrigin,browserOrigin:hostedQaOrigin,
  remoteState:{mode:'delta',protocol_version:1},
  outboxReadResult:{ownerId:'account-A',generation:'projection-generation-a',workspaceRevision:0,
    groups:[{operationId:'unacknowledged-local-operation'}],hasMore:false,snapshotRequired:false}
});
const hostedOutboxPendingResult=await hostedOutboxPending.run('account-A',stagingSignal);
assert.equal(hostedOutboxPendingResult.ok,false,
  'a successful coordinator response must not mask unacknowledged local outbox work');
assert.equal(hostedOutboxPendingResult.reason,'local_outbox_pending');

const hostedQaBranchOrigin='https://nexus-dla-04-branch.vercel.app';
const activeHostedQaBranchAlias=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:hostedQaSupabaseUrl,
  hostedQaGate:true,hostedQaOrigin,hostedQaBranchOrigin,
  browserOrigin:hostedQaBranchOrigin,
  remoteState:{mode:'delta',protocol_version:1}
});
const branchAliasResult=await activeHostedQaBranchAlias.run('account-A',stagingSignal);
assert.equal(branchAliasResult.ok,true,
  'the exact build-validated Vercel branch alias must enter the same hosted QA gate');
assert.equal(activeHostedQaBranchAlias.calls.createClient,1);

const unrelatedHostedQaAlias=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:hostedQaSupabaseUrl,
  hostedQaGate:true,hostedQaOrigin,hostedQaBranchOrigin,
  browserOrigin:'https://unrelated-preview.vercel.app'
});
assert.equal((await unrelatedHostedQaAlias.run('account-A',stagingSignal)).skipped,true,
  'a different preview origin must remain blocked even when both approved exact origins are embedded');
assert.equal(unrelatedHostedQaAlias.calls.createClient,0);

const hostedSnapshotMode=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:hostedQaSupabaseUrl,
  hostedQaGate:true,hostedQaOrigin,browserOrigin:hostedQaOrigin,
  remoteState:{mode:'snapshot',protocol_version:1}
});
const hostedSnapshotResult=await hostedSnapshotMode.run('account-A',stagingSignal);
assert.equal(hostedSnapshotResult.ok,true,
  'a hosted QA workspace with a verified snapshot must auto-enroll through the authenticated global rollout RPC');
assert.equal(hostedSnapshotMode.calls.rpc.name,'nexus_enable_entity_delta');
assert.equal(hostedSnapshotMode.calls.enableRpcCount,1);
assert.equal(hostedSnapshotMode.calls.createClient,1,
  'a successfully enrolled hosted QA workspace must enter Delta synchronization');
assert.equal(hostedSnapshotMode.calls.stateRead.filterValue,'account-A',
  'the snapshot-mode preflight and enrollment must be scoped to the authenticated owner');

const hostedLegacyMode=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:hostedQaSupabaseUrl,
  hostedQaGate:true,hostedQaOrigin,browserOrigin:hostedQaOrigin,remoteState:null
});
const hostedLegacyResult=await hostedLegacyMode.run('account-A',stagingSignal);
assert.equal(hostedLegacyResult.ok,true,
  'a hosted QA workspace without a sync-state row must enroll after verifying its existing cloud snapshot');
assert.equal(hostedLegacyMode.calls.rpc.name,'nexus_enable_entity_delta');
assert.equal(hostedLegacyMode.calls.createClient,1);

const hostedStateReadFailure=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:hostedQaSupabaseUrl,
  hostedQaGate:true,hostedQaOrigin,browserOrigin:hostedQaOrigin,
  remoteStateError:{message:'permission denied',code:'42501'}
});
await assert.rejects(()=>hostedStateReadFailure.run('account-A',stagingSignal),
  /Could not safely verify this workspace sync mode/,
  'an uncertain state read must fail closed rather than start a potentially destructive snapshot write');
assert.equal(hostedStateReadFailure.calls.createClient,0);

const hostedUnknownMode=makeStagingRuntimeHarness({
  gate:false,localOrigin:false,stagingUrl:hostedQaSupabaseUrl,
  hostedQaGate:true,hostedQaOrigin,browserOrigin:hostedQaOrigin,
  remoteState:{mode:'unknown',protocol_version:99}
});
await assert.rejects(()=>hostedUnknownMode.run('account-A',stagingSignal),
  /unsupported sync mode/,
  'an unknown server mode must not be treated as snapshot mode');

const wrongHostedOrigin=makeStagingRuntimeHarness({
  localOrigin:false,stagingUrl:hostedQaSupabaseUrl,hostedQaGate:true,
  hostedQaOrigin,browserOrigin:'https://another-preview.vercel.app'
});
assert.equal((await wrongHostedOrigin.run('account-A',stagingSignal)).skipped,true,
  'a different Vercel preview origin must not open the hosted QA gate');
assert.equal(wrongHostedOrigin.calls.createClient,0);

const wrongHostedProject=makeStagingRuntimeHarness({
  localOrigin:false,stagingUrl:'https://another-staging-project.supabase.co',
  hostedQaGate:true,hostedQaOrigin,browserOrigin:hostedQaOrigin
});
assert.equal((await wrongHostedProject.run('account-A',stagingSignal)).skipped,true,
  'the hosted QA runtime must reject every project except the exact approved staging project');
assert.equal(wrongHostedProject.calls.createClient,0);

const productionHostedProject=makeStagingRuntimeHarness({
  localOrigin:false,stagingUrl:'https://txugbdavblpettcnhcxl.supabase.co',
  hostedQaGate:true,hostedQaOrigin,browserOrigin:hostedQaOrigin
});
assert.equal((await productionHostedProject.run('account-A',stagingSignal)).skipped,true,
  'the production Supabase project must never pass the hosted QA runtime gate');
assert.equal(productionHostedProject.calls.createClient,0);

const publicNetlifyPreview=makeStagingRuntimeHarness({
  localOrigin:false,stagingUrl:hostedQaSupabaseUrl,hostedQaGate:true,
  hostedQaOrigin,browserOrigin:'https://deploy-preview-133--nexussrt.netlify.app'
});
assert.equal((await publicNetlifyPreview.run('account-A',stagingSignal)).skipped,true,
  'generic public previews and Netlify aliases must not open the Vercel-only hosted QA gate');
assert.equal(publicNetlifyPreview.calls.createClient,0);

const mismatchedAuthenticatedOwner=makeStagingRuntimeHarness({
  localOrigin:false,stagingUrl:hostedQaSupabaseUrl,hostedQaGate:true,
  hostedQaOrigin,browserOrigin:hostedQaOrigin,sessionUser:'account-B'
});
assert.equal((await mismatchedAuthenticatedOwner.run('account-A',stagingSignal)).skipped,true,
  'the hosted QA gate must require the authenticated owner to equal the requested owner');
assert.equal(mismatchedAuthenticatedOwner.calls.createClient,0);

const mismatchedLocalOwner=makeStagingRuntimeHarness({
  localOrigin:false,stagingUrl:hostedQaSupabaseUrl,hostedQaGate:true,
  hostedQaOrigin,browserOrigin:hostedQaOrigin,localOwner:'account-B'
});
assert.equal((await mismatchedLocalOwner.run('account-A',stagingSignal)).skipped,true,
  'the hosted QA gate must require the IndexedDB/local owner marker to match the authenticated owner');
assert.equal(mismatchedLocalOwner.calls.createClient,0);

const wrongHostedRef=makeStagingRuntimeHarness({
  localOrigin:false,stagingUrl:hostedQaSupabaseUrl,hostedQaGate:true,
  hostedQaOrigin,browserOrigin:hostedQaOrigin,hostedQaRef:'feat/another-preview'
});
assert.equal((await wrongHostedRef.run('account-A',stagingSignal)).skipped,true,
  'the hosted QA runtime must reject an unexpected build ref even on the exact origin');
assert.equal(wrongHostedRef.calls.createClient,0);

const incompleteDependencies=makeStagingRuntimeHarness({gate:true,missingChunkStorage:true});
await assert.rejects(
  ()=>incompleteDependencies.run('account-A',stagingSignal),
  /Staging entity-delta recovery dependencies are incomplete/,
  'an opted-in but incomplete runtime must fail closed rather than falling through to snapshot upload'
);

const projectionBackfill=makeStagingRuntimeHarness({
  gate:true,
  projectionResults:[
    {ok:false,snapshotRequired:true,reason:'entity_projection_unavailable',
      workspaceRevision:5,projectionWorkspaceRevision:null},
    {ok:true,workspaceRevision:5,projectionWorkspaceRevision:5}
  ],
  projectionRebuildResult:{ownerId:'account-A',mode:'snapshot-backfill'}
});
const projectionBackfillResult=await projectionBackfill.run('account-A',stagingSignal);
assert.equal(projectionBackfillResult.ok,true,
  'a missing local entity projection must be rebuilt once before the Delta coordinator starts');
assert.equal(projectionBackfill.calls.projectionRebuild,1);
assert.deepEqual(projectionBackfill.calls.projectionOwners,['account-A','account-A']);
assert.equal(projectionBackfill.calls.createClient,1,
  'the Delta client must not be created until the owner-scoped projection is verified ready');

const projectionBackfillFailure=makeStagingRuntimeHarness({
  gate:true,
  projectionResults:[{ok:false,snapshotRequired:true,reason:'stale_entity_projection',
    workspaceRevision:8,projectionWorkspaceRevision:7}],
  projectionRebuildResult:{ok:false,error:'synthetic local rebuild failure'}
});
const projectionBackfillFailureResult=await projectionBackfillFailure.run('account-A',stagingSignal);
assert.equal(projectionBackfillFailureResult.ok,false);
assert.equal(projectionBackfillFailureResult.skipped,undefined);
assert.equal(projectionBackfillFailureResult.reason,'entity_projection_rebuild_failed');
assert.equal(projectionBackfillFailure.calls.projectionRebuild,1);
assert.equal(projectionBackfillFailure.calls.createClient,0,
  'a failed local projection rebuild must fail closed before any Delta RPC client is created');
assert.equal(projectionBackfillFailure.calls.chunkWrite,null,
  'projection failure must not trigger a remote snapshot publication');
const projectionBackfillFailureEvent=projectionBackfillFailure.calls.projectionDiagnostics.find(
  event=>event.stage==='entity-projection-rebuild');
assert.equal(projectionBackfillFailureEvent.details.projectionRebuildFailureStage,'sync-workspace-entities');
assert.equal(projectionBackfillFailureEvent.details.projectionRebuildFailureReason,'rebuild-not-completed');

const projectionStorageFailure=new Error('PRIVATE INDEXEDDB DETAIL');
projectionStorageFailure.nexusEntityProjectionFailureStage='write-row-batch';
projectionStorageFailure.nexusEntityProjectionFailureReason='indexeddb-write-failed';
const projectionBackfillStorageFailure=makeStagingRuntimeHarness({
  gate:true,
  projectionResults:[{ok:false,reason:'stale_entity_projection',workspaceRevision:8,projectionWorkspaceRevision:6}],
  projectionRebuildError:projectionStorageFailure
});
const projectionBackfillStorageFailureResult=await projectionBackfillStorageFailure.run('account-A',stagingSignal);
assert.equal(projectionBackfillStorageFailureResult.ok,false);
const projectionBackfillStorageFailureEvent=projectionBackfillStorageFailure.calls.projectionDiagnostics.find(
  event=>event.stage==='entity-projection-rebuild');
assert.equal(projectionBackfillStorageFailureEvent.details.projectionRebuildFailureStage,'write-row-batch');
assert.equal(projectionBackfillStorageFailureEvent.details.projectionRebuildFailureReason,'indexeddb-write-failed');
assert.equal(JSON.stringify(projectionBackfillStorageFailureEvent).includes('PRIVATE'),false,
  'diagnostics must never forward the raw local IndexedDB exception');

const activeStaging=makeStagingRuntimeHarness({gate:true});
const activeResult=await activeStaging.run('account-A',stagingSignal);
assert.equal(activeResult.ok,true,'the preview gate should route an explicitly enabled staging account through the coordinator');
assert.equal(activeResult.cursor,activeResult.cursor,'the result must include the persisted inbound/outbound cursor');
assert.equal(activeResult.cursor.snapshotUpdatedAt,'verified-snapshot-stamp');
assert.equal(activeStaging.calls.synchronize.owner,'account-A');
assert.equal(activeStaging.calls.synchronize.options.maxRounds,20);
assert.equal(activeStaging.calls.synchronize.options.maxGroups,20);
assert.equal(activeStaging.calls.synchronize.options.maxBytes,1048576);
assert.equal(activeStaging.calls.cursorOwner,'account-A');
const wired=activeStaging.calls.clientOptions;
assert.equal(wired.enabled,true);
assert.equal(wired.client,activeStaging.client);
assert.equal(wired.getActiveOwner(),'account-A');
assert.equal(wired.getLocalOwner(),'account-A');
assert.equal(wired.getLocalBase('account-A').baseServerVersion,'base-stamp');
assert.equal(wired.getPendingSnapshot('account-A'),null,
  'a fully verified Delta cursor with an empty outbox must retire its matching compatibility shadow');
assert.equal(typeof wired.acknowledgePendingSnapshot,'function',
  'the Delta client must receive the owner-scoped compatibility shadow acknowledgement callback');
assert.equal(wired.getLocalWorkspace(),activeStaging.payload,
  'the coordinator must read the active local compatibility workspace through the supplied accessor');

const replacementWorkspace={
  state:{streams:[{id:'stream-recovered'}]},
  featureState:{fsrsSettings:{request_retention:0.91,maximum_interval:120}}
};
await wired.applyWorkspace(replacementWorkspace);
assert.equal(activeStaging.context.state.repairedForTest,true,
  'a published recovery candidate must be normalized before it is applied to the active view');
assert.equal(activeStaging.context.ready,true);
assert.equal(activeStaging.calls.renderCount,1);
assert.equal(activeStaging.calls.hubRenderCount,1,
  'a recovered Study Hub workspace must refresh its active view');
assert.equal(activeStaging.calls.featureUpdate.options.persist,false);
assert.equal(activeStaging.calls.featureUpdate.options.render,false);
assert.equal(activeStaging.calls.fsrsSettings.value.request_retention,0.91);

const snapshotCandidate={state:{streams:[]},featureState:{journal:[]}};
const publicationSignal={name:'snapshot-publication-signal'};
const publicationResult=await wired.publishSnapshot(
  'account-A',snapshotCandidate,3,'base-stamp',publicationSignal
);
assert.equal(publicationResult.verified,true);
assert.equal(activeStaging.calls.chunkWrite[0],activeStaging.client);
assert.equal(activeStaging.calls.chunkWrite[1],'account-A');
assert.equal(activeStaging.calls.chunkWrite[2],snapshotCandidate);
assert.equal(activeStaging.calls.chunkWrite[3],3);
assert.equal(activeStaging.calls.chunkWrite[4],'base-stamp');
assert.equal(activeStaging.calls.chunkWrite[5],publicationSignal);

const conflicts=[{entityId:'topic-1',reason:'same-field-edit'}];
const recoveryMetadata={
  baseServerVersion:'base-stamp',intentId:'recovery-intent-1',candidateDigest:'sha256-candidate'
};
const localCommitResult=await wired.commitLocalRecovery(
  'account-A',snapshotCandidate,{updated_at:'published-snapshot-stamp'},conflicts,recoveryMetadata
);
assert.equal(localCommitResult.ok,true);
assert.equal(activeStaging.calls.localCommit[0],activeStaging.localStorage);
assert.equal(activeStaging.calls.localCommit[1],'account-A');
assert.equal(activeStaging.calls.localCommit[2],snapshotCandidate);
assert.equal(activeStaging.calls.localCommit[3],'published-snapshot-stamp');
assert.equal(activeStaging.calls.localCommit[4],conflicts);
assert.equal(activeStaging.calls.localCommit[5].baseServerVersion,'base-stamp');
assert.equal(activeStaging.calls.localCommit[6].intentId,'recovery-intent-1');
assert.equal(activeStaging.calls.localCommit[6].candidateDigest,'sha256-candidate');

const pendingRecovery=makeStagingRuntimeHarness({
  gate:true,recoveryIntent:{intentId:'recovery-intent-2',phase:'staged'},
  recoveryResult:{ok:true,recovered:true,pendingSnapshotCommitted:true}
});
const resumedRecovery=await pendingRecovery.run('account-A',stagingSignal);
assert.equal(resumedRecovery.recovered,true,
  'an existing journal must resume publication before any ordinary delta sync attempt');
assert.equal(pendingRecovery.calls.synchronizeCount,1,
  'a resumed snapshot recovery must pass one ordinary Delta sync verification before being marked complete');
assert.equal(pendingRecovery.calls.synchronize.owner,'account-A');
assert.equal(pendingRecovery.calls.recovery.owner,'account-A');
assert.equal(pendingRecovery.calls.recovery.options.maxGroups,100);
assert.equal(pendingRecovery.calls.recovery.options.maxBytes,8*1048576);

const recoveryWithPendingOutbox=makeStagingRuntimeHarness({
  gate:true,recoveryIntent:{intentId:'recovery-intent-pending-outbox',phase:'staged'},
  outboxReadResult:{ownerId:'account-A',generation:'projection-generation-a',workspaceRevision:0,
    groups:[{operationId:'unacknowledged-recovery-operation'}],hasMore:false,snapshotRequired:false}
});
const recoveryWithPendingOutboxResult=await recoveryWithPendingOutbox.run('account-A',stagingSignal);
assert.equal(recoveryWithPendingOutboxResult.ok,false,
  'a recovered cursor must not be accepted while local Delta operations remain unacknowledged');
assert.equal(recoveryWithPendingOutboxResult.reason,'post_recovery_delta_sync_failed');
assert.equal(recoveryWithPendingOutboxResult.verificationReason,'outbox_not_clear');

const overlapRecovery=makeStagingRuntimeHarness({
  gate:true,
  syncResult:[
    {ok:false,conflict:true,requiresSnapshotReconciliation:true,
      reason:'local_and_remote_changes_overlap',appliedCount:0,publishedCount:0,
      acknowledgedCount:0,rounds:1},
    {ok:true,appliedCount:0,publishedCount:0,acknowledgedCount:0,rounds:1}
  ],
  recoveryResult:{ok:true,recovered:true,pendingSnapshotCommitted:true}
});
const overlapResult=await overlapRecovery.run('account-A',stagingSignal);
assert.equal(overlapResult.recovered,true,
  'an overlap requiring three-way reconciliation must use the verified recovery publication path');
assert.equal(overlapResult.recoveryTriggerReason,'local_and_remote_changes_overlap');
assert.equal(overlapResult.appliedCount,0);
assert.equal(overlapResult.publishedCount,0);
assert.equal(overlapResult.acknowledgedCount,0);
assert.equal(overlapResult.rounds,1,
  'the successful result must contain the post-recovery ordinary sync counters, not null recovery fields');
assert.equal(overlapRecovery.calls.synchronizeCount,2,
  'the coordinator must verify the recovered workspace with one ordinary sync pass');
assert.equal(overlapRecovery.calls.synchronize.owner,'account-A');
assert.equal(overlapRecovery.calls.recovery.owner,'account-A');
const overlapRecoveryStart=overlapRecovery.calls.projectionDiagnostics.find(
  event=>event.stage==='snapshot-recovery-start');
assert.equal(overlapRecoveryStart.details.triggerReason,'local_and_remote_changes_overlap');
assert.equal(overlapRecoveryStart.details.triggerConflict,true);
const overlapVerification=overlapRecovery.calls.projectionDiagnostics.find(
  event=>event.stage==='delta-recovery-verification');
assert.equal(overlapVerification.details.ok,true);
assert.equal(overlapVerification.details.cursorPublishRevision,3);
assert.equal(overlapVerification.details.cursorRemoteHeadRevision,3);

const failedRecoveryVerification=makeStagingRuntimeHarness({
  gate:true,
  syncResult:[
    {ok:false,snapshotRequired:true,reason:'local_snapshot_baseline_mismatch'},
    {ok:false,snapshotRequired:true,reason:'local_snapshot_baseline_mismatch'}
  ]
});
const failedRecoveryVerificationResult=await failedRecoveryVerification.run('account-A',stagingSignal);
assert.equal(failedRecoveryVerificationResult.ok,false,
  'a published recovery must not be reported as synced when the normal Delta path still rejects its baseline');
assert.equal(failedRecoveryVerificationResult.reason,'post_recovery_delta_sync_failed');
assert.equal(failedRecoveryVerificationResult.verificationReason,'local_snapshot_baseline_mismatch');
assert.equal(failedRecoveryVerification.calls.synchronizeCount,2);
const failedVerificationEvent=failedRecoveryVerification.calls.projectionDiagnostics.find(
  event=>event.stage==='delta-recovery-verification');
assert.equal(failedVerificationEvent.details.ok,false);
assert.equal(failedVerificationEvent.details.verificationReason,'local_snapshot_baseline_mismatch');

const snapshotOnlyServer=makeStagingRuntimeHarness({
  gate:true,syncResult:{ok:true,skipped:true,mode:'snapshot'}
});
const snapshotFallbackResult=await snapshotOnlyServer.run('account-A',stagingSignal);
assert.equal(snapshotFallbackResult.skipped,true);
assert.equal(snapshotFallbackResult.reason,'legacy_snapshot_server',
  'a snapshot-only server must return to the established compatibility snapshot path');

const uploadStart=cloudSyncSource.indexOf('async function performUpload(){');
const uploadDeltaCall=cloudSyncSource.indexOf(
  "deltaResult=await uploadScope.race(runStagingEntityDeltaSync(uploadUserId,uploadScope.signal),'Entity Delta synchronization');",uploadStart
);
const legacyQueueStart=cloudSyncSource.indexOf('let pending=null',uploadDeltaCall);
assert.ok(uploadStart>=0&&uploadDeltaCall>uploadStart&&legacyQueueStart>uploadDeltaCall,
  'the ordinary upload path must invoke the staging coordinator before legacy snapshot queue processing');
const uploadGateBlock=cloudSyncSource.slice(uploadDeltaCall,legacyQueueStart);
assert.match(uploadGateBlock,/if\(deltaResult\.blockedRecovery\)\{[\s\S]*?return false;/,
  'a pending recovery with the feature gate closed must stop the legacy snapshot writer');
assert.match(uploadGateBlock,/if\(!deltaResult\.skipped\)\{[\s\S]*?return true;/,
  'a completed delta sync must return before legacy snapshot upload can run');
assert.ok(cloudSyncSource.indexOf('writeRemoteSnapshot(',legacyQueueStart)>legacyQueueStart,
  'the unchanged compatibility snapshot writer must remain available after a skipped delta gate');

// DLA-03: an already-downgraded owner can verify snapshot mode idempotently
// without invoking Delta synchronization or attempting another server transition.
{
  const payload = {
    app: 'Nexus Spaced Repetition Tracker',
    schema: 4,
    state: { streams: [{ id: 'snapshot-stream' }], subjects: [], topics: [], history: [], exams: [] },
    featureState: { journal: [], papers: [], goals: [], studyLogs: [] }
  };
  const rpcCalls = [];
  const rpcState = {
    mode: 'snapshot',
    protocol_version: 1,
    head_revision: 7,
    snapshot_revision: 7,
    compacted_through_revision: 7,
    snapshot_updated_at: 'snapshot-mode-stamp'
  };
  const api = factory({
    enabled: true,
    client: {
      auth: { getUser: async () => ({ data: { user: { id: 'account-A' } }, error: null }) },
      rpc: async name => {
        rpcCalls.push(name);
        if (name === 'nexus_get_entity_sync_state') return { data: rpcState, error: null };
        throw new Error('Unexpected RPC in idempotent snapshot mode: ' + name);
      }
    },
    storage: {
      readWorkspaceEntityDeltaCursor: async () => ({ ok: true, exists: false }),
      readWorkspaceEntityOutboxGroups: async () => ({ ownerId: 'account-A', groups: [] }),
      readWorkspaceEntityRecovery: async () => ({ intent: null })
    },
    getActiveOwner: async () => 'account-A',
    getLocalOwner: async () => 'account-A',
    getLocalBase: async () => ({ ...payload, serverVersion: 'snapshot-mode-stamp' }),
    getLocalWorkspace: async () => payload,
    getPendingSnapshot: async () => null,
    readRemoteSnapshot: async () => ({ payload, updated_at: 'snapshot-mode-stamp' }),
    sameWorkspace: async (left, right) => JSON.stringify(left.state) === JSON.stringify(right.state) &&
      JSON.stringify(left.featureState) === JSON.stringify(right.featureState),
    mergeWorkspace: (base, local) => local,
    publishSnapshot: async () => { throw new Error('No Delta snapshot publication is allowed in snapshot mode.'); },
    commitLocalRecovery: async () => { throw new Error('No Delta local recovery commit is allowed in snapshot mode.'); },
    disableSnapshot: async () => { throw new Error('No second disable RPC is needed in snapshot mode.'); }
  });
  const result = await api.downgradeToSnapshot('account-A');
  assert.equal(result.ok, true, 'the already-snapshot owner should pass read-only verification');
  assert.equal(result.downgraded, true);
  assert.equal(result.alreadyDowngraded, true);
  assert.equal(result.mode, 'snapshot');
  assert.equal(result.headRevision, 7);
  assert.deepEqual(rpcCalls, ['nexus_get_entity_sync_state', 'nexus_get_entity_sync_state'],
    'an already-snapshot account must be verified twice without issuing the transition RPC');
}

// A queued compatibility snapshot prevents a false success report even if the
// remote owner is already in snapshot mode.
{
  const payload = {
    state: { streams: [] },
    featureState: { journal: [] }
  };
  const api = factory({
    enabled: true,
    client: {
      auth: { getUser: async () => ({ data: { user: { id: 'account-A' } }, error: null }) },
      rpc: async () => ({ data: {
        mode: 'snapshot', head_revision: 1, snapshot_revision: 1,
        compacted_through_revision: 1, snapshot_updated_at: 'snapshot-stamp'
      }, error: null })
    },
    storage: {
      readWorkspaceEntityDeltaCursor: async () => ({ ok: true, exists: false }),
      readWorkspaceEntityOutboxGroups: async () => ({ ownerId: 'account-A', groups: [] }),
      readWorkspaceEntityRecovery: async () => ({ intent: null })
    },
    getActiveOwner: async () => 'account-A',
    getLocalOwner: async () => 'account-A',
    getLocalWorkspace: async () => payload,
    getPendingSnapshot: async () => ({ status: 'pending' }),
    readRemoteSnapshot: async () => ({ payload, updated_at: 'snapshot-stamp' }),
    sameWorkspace: async () => true,
    publishSnapshot: async () => ({ verified: true }),
    commitLocalRecovery: async () => ({ ok: true }),
    disableSnapshot: async () => ({ data: { ok: true, mode: 'snapshot' } })
  });
  const result = await api.downgradeToSnapshot('account-A');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'compatibility_snapshot_still_pending');
}


function makeParkedRecoveryFixture(options={}){
  const owner='account-A';
  const originalNotes='n'.repeat(100),expectedNotes='x'+'n'.repeat(99);
  const originalTopic={id:'parked-topic',name:'original',notes:originalNotes};
  const parkedTopic={...originalTopic,name:'PARKED-EDIT',notes:expectedNotes};
  const extraLocalTopic=options.extraLocalTopic
    ?{id:'extra-local-topic',name:'LOCAL-SNAPSHOT-ONLY',notes:'preserve-from-pending-snapshot'}:null;
  const parkedPayload={
    app:'Nexus Spaced Repetition Tracker',
    schema:4,
    __nexusDeltaSync:'entity-delta-v1',
    state:{streams:[],subjects:[],topics:extraLocalTopic?[parkedTopic,extraLocalTopic]:[parkedTopic],
      history:[],exams:[]},
    featureState:{journal:[],papers:[],goals:[],studyLogs:[]}
  };
  // Reproduce the defect: the local base has the same server stamp but already
  // contains the parked edit. The authoritative remote snapshot at that stamp does not.
  const staleLocalBase={...parkedPayload,
    serverVersion:options.baseServerVersion||options.pendingBaseVersion||'snapshot-stamp'};
  const remoteBaseline={
    ...payload,
    __nexusDeltaSync:'entity-delta-v1',
    state:{...payload.state,topics:[originalTopic]}
  };
  const pending=(options.outboxOnly||options.outboxCurrentCursor)&&!options.includePendingSnapshot?null:{
    status:'pending',ownerUserId:owner,operationId:'parked-op-1',
    localSequence:11,baseServerVersion:options.pendingBaseVersion||'snapshot-stamp',payload:parkedPayload
  };
  const state={mode:'delta',protocol_version:1,
    head_revision:Number(options.headRevision)||0,
    snapshot_revision:Number(options.snapshotRevision)||0,
    compacted_through_revision:Number(options.compactedThroughRevision)||0,
    snapshot_updated_at:options.snapshotUpdatedAt||'snapshot-stamp'};
  let remoteSnapshot={payload:remoteBaseline,updated_at:state.snapshot_updated_at};
  let currentPending=pending,staged=null,
    active=(options.outboxOnly||options.outboxCurrentCursor||options.cursorMismatchWithPending)?{ownerId:owner,generation:'generation-B',
      state:parkedPayload.state,featureState:parkedPayload.featureState,pending:false}:null,
    intent=null,completedIntent=null,committed=false,outboxCommitted=false;
  const parkedOutboxGroup={operationId:'parked-outbox-op-1',firstSequence:1,lastSequence:1,
    changeCount:1,changes:[{collection:'topics',id:'parked-topic',operation:'put',position:0,
      value:parkedTopic}]};
  let outboxGroups=(options.outboxOnly||options.outboxCurrentCursor||options.cursorMismatchWithPending)?[parkedOutboxGroup]:[];
  let outboxDigest='d'.repeat(64);
  // The IndexedDB cursor is a local persisted baseline. Publishing a new remote
  // snapshot changes the server timestamp first; it must not mutate the local
  // cursor proof until the atomic local recovery commit advances that cursor.
  const initialLocalCursorSnapshotUpdatedAt=state.snapshot_updated_at;
  let publishedCandidate=null,readSnapshotCount=0,proofAtCommit=null,remoteReadbackBoundary=false,
    pendingReadbackMutationTriggered=false,outboxReadbackMutationTriggered=false;
  const storage={
    async readWorkspaceEntityRecovery(){return {intent:intent?{...intent}:null};},
    async beginWorkspaceEntityRecovery(targetOwner,input){
      intent={ownerId:targetOwner,intentId:input.intentId,phase:'prepared',
        activeGeneration:'generation-A',baseUpdatedAt:input.baseUpdatedAt,
        expectedHeadRevision:input.expectedHeadRevision,snapshotRevision:input.snapshotRevision,
        candidateDigest:input.candidateDigest,conflicts:input.conflicts,
        payloadMetadata:input.payloadMetadata,pendingSnapshotProof:input.pendingSnapshotProof,
        pendingOutboxProof:input.pendingOutboxProof};
      return {ok:true,intent:{...intent}};
    },
    getStatus(){return {revision:1};},
    async migrateWorkspaceEntities(targetOwner,nextState,nextFeatureState){
      staged={ownerId:targetOwner,generation:'generation-B',state:nextState,
        featureState:nextFeatureState,pending:true};
      intent={...intent,phase:'staged',pendingGeneration:'generation-B'};
      return {ok:true};
    },
    async readWorkspaceEntities(targetOwner,readOptions={}){
      if(readOptions.pending)return staged;
      return active|| (staged?{...staged,pending:false}:null);
    },
    async markWorkspaceEntityRecoveryPublished(targetOwner,intentId,publication){
      if(!intent||intent.intentId!==intentId)return {ok:false,reason:'intent_missing'};
      if(intent.pendingSnapshotProof||intent.pendingOutboxProof){
        const proof=publication&&publication.remoteReadbackProof;
        if(!proof||proof.proofVersion!==1||proof.remoteReadbackVerified!==true||
           proof.pendingLocalChangesPreserved!==true||
           (intent.pendingOutboxProof&&Number(intent.pendingOutboxProof.groupCount)>0&&
             (proof.pendingOutboxOverlayApplied!==true||Number(proof.pendingLocalChangeCount)<=0))||
           proof.ownerId!==targetOwner||
           proof.candidateDigest!==intent.candidateDigest||
           proof.remotePayloadDigest!==intent.candidateDigest||
           proof.snapshotUpdatedAt!==publication.updated_at||
           Number(proof.snapshotRevision)!==Number(publication.snapshotRevision)||
           Number(proof.headRevision)!==Number(publication.headRevision)||
           Number(proof.compactedThroughRevision)!==Number(publication.compactedThroughRevision)||
           JSON.stringify(proof.pendingSnapshotProof||null)!==JSON.stringify(intent.pendingSnapshotProof||null)||
           JSON.stringify(proof.pendingOutboxProof||null)!==JSON.stringify(intent.pendingOutboxProof||null)){
          return {ok:false,reason:'recovery_remote_readback_proof_required'};
        }
      }
      intent={...intent,phase:'published',publication};
      return {ok:true,intent};
    },
    async commitWorkspaceEntityRecovery(){return {ok:true};},
    async readWorkspaceEntityDeltaCursor(){
      if(options.outboxCurrentCursor&&!outboxCommitted){
        return {ok:true,exists:true,cursor:{ownerId:owner,generation:'generation-B',workspaceRevision:2,publishRevision:0,
          acknowledgedSequence:0,snapshotUpdatedAt:state.snapshot_updated_at,
          remoteHeadRevision:0,requiresPull:false},generation:'generation-B',workspaceRevision:2};
      }
      if((options.outboxOnly||options.cursorMismatchWithPending)&&!outboxCommitted){
        return {ok:false,snapshotRequired:true,reason:'local_delta_cursor_mismatch'};
      }
      return {ok:true,exists:true,cursor:{ownerId:owner,generation:'generation-B',workspaceRevision:2,
          publishRevision:committed?Number(state.snapshot_revision):0,
          acknowledgedSequence:outboxCommitted?1:0,snapshotUpdatedAt:state.snapshot_updated_at,
          remoteHeadRevision:committed?Number(state.head_revision):0,requiresPull:false},
        generation:'generation-B',workspaceRevision:2};
    },
    async readWorkspaceEntityDeltaRecoveryState(){
      const recoveryActive=!!((options.outboxOnly||options.outboxCurrentCursor||options.cursorMismatchWithPending)&&!outboxCommitted);
      const cursor=recoveryActive
        ?{ownerId:owner,generation:options.outboxCurrentCursor?'generation-B':'generation-A',workspaceRevision:2,publishRevision:0,acknowledgedSequence:0,
          remoteHeadRevision:0,snapshotUpdatedAt:initialLocalCursorSnapshotUpdatedAt,
          requiresPull:Number(state.head_revision)>0}
        :{generation:'generation-B',publishRevision:committed?Number(state.snapshot_revision):0,
          acknowledgedSequence:outboxCommitted?1:0,
          remoteHeadRevision:committed?Number(state.head_revision):0,
          snapshotUpdatedAt:state.snapshot_updated_at,requiresPull:false};
      const groups=recoveryActive?outboxGroups:[];
      return {ok:true,ownerId:owner,activeGeneration:'generation-B',
        generationMismatch:recoveryActive&&!options.outboxCurrentCursor,workspaceRevision:2,cursor,
        outbox:{groups,throughSequence:1,highWatermark:1,groupCount:groups.length,
          changeCount:groups.reduce((sum,group)=>sum+group.changeCount,0),
          digest:recoveryActive?outboxDigest:'e'.repeat(64),hasMore:false}};
    },
    async readWorkspaceEntityOutboxGroups(targetOwner,afterSequence=0){
      return {ownerId:owner,generation:'generation-B',workspaceRevision:2,
        groups:outboxCommitted?[]:outboxGroups.filter(group=>group.lastSequence>afterSequence),
        hasMore:false,snapshotRequired:false,unavailable:false};
    }
  };
  const h=harness({state,pendingSnapshot:pending,readPage:options.readPage});
  const client=h.createClient({
    storage,
    getLocalBase:async()=>staleLocalBase,
    getLocalWorkspace:async()=>(options.outboxOnly||options.outboxCurrentCursor)&&!options.includePendingSnapshot
      ?remoteBaseline:parkedPayload,
    getPendingSnapshot:async()=>currentPending,
    readRemoteSnapshot:async()=>{
      readSnapshotCount++;
      // The first read after publication is the real remote read-back boundary.
      // Mutations before publication belong to preparation, not the proof window.
      if(remoteReadbackBoundary&&!pendingReadbackMutationTriggered&&
         options.mutatePendingOnReadback&&currentPending){
        currentPending={...currentPending,payload:{...currentPending.payload,
          state:{...currentPending.payload.state,topics:[{...parkedTopic,name:'CHANGED-DURING-READBACK'}]}}};
        pendingReadbackMutationTriggered=true;
      }
      if(remoteReadbackBoundary&&!outboxReadbackMutationTriggered&&
         options.mutateOutboxOnReadback&&outboxGroups.length){
        outboxGroups=[{...parkedOutboxGroup,changes:[{...parkedOutboxGroup.changes[0],
          value:{...parkedTopic,name:'CHANGED-DURING-READBACK'}}]}];
        outboxDigest='f'.repeat(64);
        outboxReadbackMutationTriggered=true;
      }
      if(readSnapshotCount===2&&options.readbackMode==='missing')return null;
      if(readSnapshotCount>1&&options.readbackMode==='missing-edit'){
        return {payload:{...publishedCandidate,state:{...publishedCandidate.state,
          topics:[originalTopic]}},updated_at:'snapshot-stamp-2'};
      }
      if(readSnapshotCount>1&&options.readbackMode==='wrong-stamp')
        return {payload:publishedCandidate,updated_at:'wrong-stamp'};
      return remoteSnapshot;
    },
    publishSnapshot:async(targetOwner,candidate,expectedHead,expectedStamp)=>{
      publishedCandidate=candidate;
      if(options.staleOwner)h.setActiveOwner('account-B');
      const expectedRevision=Number(expectedHead);
      if(options.staleRevision){
        state.snapshot_revision=expectedRevision+1;
        state.head_revision=expectedRevision+1;
        state.compacted_through_revision=expectedRevision+1;
      }else{
        state.snapshot_revision=expectedRevision;
        state.head_revision=expectedRevision;
        state.compacted_through_revision=expectedRevision;
      }
      state.snapshot_updated_at='snapshot-stamp-2';
      // The authenticated sync-state RPC reads the harness-owned state object;
      // mirror the published revision tuple there before the mandatory read-back.
      Object.assign(h.state,state);
      if(options.readbackMode==='missing-edit')remoteSnapshot={
        payload:{...candidate,state:{...candidate.state,topics:[originalTopic]}},
        updated_at:'snapshot-stamp-2'
      };
      else if(options.readbackMode==='wrong-stamp')remoteSnapshot={payload:candidate,updated_at:'wrong-stamp'};
      else remoteSnapshot={payload:candidate,updated_at:'snapshot-stamp-2'};
      return {verified:true,updated_at:'snapshot-stamp-2',snapshotRevision:expectedRevision,
        headRevision:expectedRevision,compactedThroughRevision:expectedRevision};
    },
    commitLocalRecovery:async(targetOwner,candidate,publication,conflicts,metadata)=>{
      proofAtCommit={owner:targetOwner,candidate,publication,metadata,
        pending:currentPending?{...currentPending}:null,
        pendingOutboxProof:intent&&intent.pendingOutboxProof||null,
        remoteSnapshot:{...remoteSnapshot,payload:JSON.parse(JSON.stringify(remoteSnapshot.payload))},
        state:{...state}};
      if((options.outboxOnly||options.outboxCurrentCursor||options.cursorMismatchWithPending)&&
         (!intent||!intent.pendingOutboxProof||
          candidate.state.topics[0].name!=='PARKED-EDIT'||
          candidate.state.topics[0].notes!==expectedNotes||
          remoteSnapshot.payload.state.topics.find(row=>row.id==='parked-topic')?.notes!==expectedNotes||
          remoteSnapshot.updated_at!==publication.updated_at||
          Number(publication.snapshotRevision)!==Number(publication.headRevision)||
          Number(state.snapshot_revision)!==Number(publication.snapshotRevision))){
        return {ok:false,reason:'pending_outbox_candidate_or_remote_snapshot_proof_missing'};
      }
      committed=true;
      if(options.outboxOnly||options.outboxCurrentCursor||options.cursorMismatchWithPending){
        outboxCommitted=true;outboxGroups=[];currentPending=null;
      }
      active={...staged,pending:false};
      completedIntent=intent?{...intent}:null;intent=null;
      return {ok:true,generation:'generation-B'};
    }
  });
  return {client,h,state,pending:()=>currentPending,committed:()=>committed,
    intent:()=>intent||completedIntent,publishedCandidate:()=>publishedCandidate,
    proofAtCommit:()=>proofAtCommit,readSnapshotCount:()=>readSnapshotCount,
    remoteSnapshot:()=>remoteSnapshot,outbox:()=>outboxGroups,
    markRemoteReadbackBoundary:()=>{remoteReadbackBoundary=true;},
    pendingReadbackMutationTriggered:()=>pendingReadbackMutationTriggered,
    outboxReadbackMutationTriggered:()=>outboxReadbackMutationTriggered,
    setReadbackMode:value=>{options.readbackMode=value;}};
}

// The stale same-stamp local base must never be accepted as the three-way merge
// ancestor when it already contains the parked edit. Reconstruct the exact remote
// baseline and merge the owner-bound pending snapshot as the local side.
{
  const fixture=makeParkedRecoveryFixture();
  const prepared=await fixture.client.prepareConflictRecovery('account-A');
  assert.equal(prepared.ok,true,'the exact remote baseline should permit safe pending recovery: '+JSON.stringify(prepared));
  assert.equal(prepared.pendingSnapshotIncluded,true);
  assert.equal(prepared.pendingOperationId,'parked-op-1');
  assert.equal(prepared.pendingLocalSequence,11);
  assert.equal(prepared.payload.state.topics[0].name,'PARKED-EDIT',
    'the exact parked edit must survive merge even when the cached same-stamp base contains it');
  assert.equal(prepared.payload.state.topics[0].notes,'x'+'n'.repeat(99),
    'the exact 100-character parked notes value must survive candidate reconstruction');
  assert.equal(prepared.remotePayload.state.topics[0].name,'original',
    'the remote reconstruction must remain a distinct verified input to the merge');
  assert.equal(prepared.remotePayload.state.topics[0].notes,'n'.repeat(100),
    'the remote tail must retain the exact original notes value before merge');
}

// A successful recovery records the exact pending identity in its durable intent,
// reads the exact published snapshot back, verifies its revision tuple, and only
// then commits/archives the parked local queue item.
{
  const fixture=makeParkedRecoveryFixture();
  const progress=[];
  const result=await fixture.client.publishConflictRecovery('account-A',{onProgress:event=>progress.push(event)});
  assert.equal(result.ok,true,'the exact pending edit should recover only after remote read-back: '+JSON.stringify(result));
  assert.equal(fixture.publishedCandidate().state.topics[0].name,'PARKED-EDIT');
  assert.equal(fixture.publishedCandidate().state.topics[0].notes,'x'+'n'.repeat(99),
    'the published candidate must contain the exact parked notes, not the stale remote value');
  assert.equal(fixture.proofAtCommit().candidate.state.topics[0].name,'PARKED-EDIT');
  assert.equal(fixture.proofAtCommit().candidate.state.topics[0].notes,'x'+'n'.repeat(99),
    'the local commit must use the exact candidate proven by remote read-back');
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.remoteReadbackVerified,true);
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.pendingLocalChangesPreserved,true);
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.remotePayloadDigest,
    fixture.intent().candidateDigest);
  assert.equal(fixture.proofAtCommit().pending.operationId,'parked-op-1');
  assert.equal(fixture.intent().pendingSnapshotProof.operationId,'parked-op-1');
  assert.equal(fixture.intent().pendingSnapshotProof.payloadDigest.length,64);
  assert.equal(progress.some(event=>event.recoveryStep==='verify-pending-snapshot-readback'&&
    event.progressPhase==='completed'&&event.remoteReadbackVerified===true),true);
  assert.equal(fixture.committed(),true);
}

// A missing parked edit, missing read-back, wrong snapshot stamp, stale owner,
// changed pending payload, or stale remote revision must all leave the pending
// item untouched and prevent the local recovery commit.
for(const failure of [
  {readbackMode:'missing-edit'},
  {readbackMode:'missing'},
  {readbackMode:'wrong-stamp'},
  {staleOwner:true},
  {staleRevision:true},
  {mutatePendingOnReadback:true},
  {outboxOnly:true,mutateOutboxOnReadback:true}
]){
  const fixture=makeParkedRecoveryFixture(failure);
  const recoveryProgress=[];
  const result=await fixture.client.publishConflictRecovery('account-A',{
    onProgress:event=>{
      recoveryProgress.push({...event});
      if(event.recoveryStep==='verify-pending-snapshot-readback'&&event.progressPhase==='started')
        fixture.markRemoteReadbackBoundary();
    }
  });
  assert.notEqual(result.ok,true,'unsafe recovery must not be committed: '+JSON.stringify({failure,result}));
  if(failure.mutatePendingOnReadback){
    assert.equal(fixture.pendingReadbackMutationTriggered(),true,
      'the compatibility snapshot mutation must occur inside the remote read-back window');
    assert.equal(result.reason,'pending_snapshot_changed_before_remote_acknowledgement',
      'a post-publication compatibility-snapshot mutation must be rejected before acknowledgement');
  }
  if(failure.readbackMode==='missing-edit'){
    const diagnostic=recoveryProgress.find(event=>
      event.recoveryStep==='verify-pending-snapshot-readback'&&
      event.progressPhase==='failed'&&event.failureReason==='pending_snapshot_remote_readback_mismatch');
    assert.ok(diagnostic,'a failed remote read-back must expose its exact rejection reason');
    assert.equal(diagnostic.remotePayloadMatches,false,
      'diagnostics must identify that the exact remote payload did not match the published candidate');
    assert.equal(diagnostic.remotePayloadDigestMatches,false);
    assert.equal(diagnostic.pendingOutboxOverlayApplied,true,
      'diagnostics must distinguish a correct local overlay from a missing remote read-back');
  }
  if(failure.mutateOutboxOnReadback){
    assert.equal(fixture.outboxReadbackMutationTriggered(),true,
      'the outbox mutation must occur inside the remote read-back window');
    assert.equal(result.reason,'pending_outbox_changed_after_remote_readback',
      'a post-publication outbox mutation must be rejected by the second exact proof check');
  }
  assert.equal(fixture.committed(),false,'pending state must not be archived without exact remote proof: '+JSON.stringify(failure));
  if(failure.outboxOnly){
    assert.equal(fixture.outbox().length,1,
      'the mutated parked outbox group must remain present after failed remote verification');
    assert.equal(fixture.outbox()[0].changes[0].value.name,'CHANGED-DURING-READBACK');
  }else{
    assert.equal(fixture.pending().status,'pending','the parked snapshot must remain pending after failed verification');
  }
}


{
  const fixture=makeParkedRecoveryFixture({readbackMode:'missing'});
  const first=await fixture.client.publishConflictRecovery('account-A');
  assert.notEqual(first.ok,true,
    'a missing remote read-back must leave the durable staged recovery and pending edit intact');
  assert.equal(fixture.committed(),false);
  assert.equal(fixture.intent().phase,'staged');
  assert.equal(fixture.intent().pendingSnapshotProof.operationId,'parked-op-1');
  fixture.setReadbackMode('match');
  const retry=await fixture.client.publishConflictRecovery('account-A');
  assert.equal(retry.ok,true,
    'a restarted recovery must reuse its owner-bound pending proof and finish only after exact read-back: '+JSON.stringify(retry));
  assert.equal(fixture.committed(),true);
  assert.equal(fixture.proofAtCommit().candidate.state.topics[0].name,'PARKED-EDIT');
  assert.equal(fixture.proofAtCommit().candidate.state.topics[0].notes,'x'+'n'.repeat(99),
    'a retried publication must preserve the exact parked notes value');
}

// A stale cursor generation must validate every parked operation against the
// owner-scoped active projection and read the exact published candidate back before
// the storage layer may advance the acknowledged sequence and prune the outbox.
{
  const fixture=makeParkedRecoveryFixture({outboxOnly:true});
  const prepared=await fixture.client.prepareConflictRecovery('account-A');
  assert.equal(prepared.ok,true,
    'cursor-mismatch recovery should reconstruct the parked outbox edit: '+JSON.stringify(prepared));
  assert.equal(prepared.pendingSnapshotIncluded,false);
  assert.equal(prepared.pendingOutboxIncluded,true);
  assert.equal(prepared.pendingOutboxProof.groupCount,1);
  assert.equal(prepared.pendingOutboxProof.throughSequence,1);
  assert.equal(prepared.pendingOutboxOverlayApplied,true);
  assert.equal(prepared.pendingLocalChangeCount,1);
  assert.equal(fixture.outbox().length,1,
    'the pending outbox must remain intact before remote snapshot read-back and local commit');
  assert.equal(fixture.committed(),false);
  assert.equal(prepared.payload.state.topics[0].name,'PARKED-EDIT');
  const result=await fixture.client.publishConflictRecovery('account-A');
  assert.equal(result.ok,true,
    'the exact outbox-backed edit should be published and read back before local commit: '+JSON.stringify(result));
  assert.equal(fixture.publishedCandidate().state.topics[0].name,'PARKED-EDIT');
  assert.equal(fixture.publishedCandidate().state.topics[0].notes,'x'+'n'.repeat(99));
  assert.equal(fixture.remoteSnapshot().payload.state.topics[0].name,'PARKED-EDIT',
    'the exact parked edit must exist in the remote snapshot, not only the local candidate');
  assert.equal(fixture.remoteSnapshot().payload.state.topics[0].notes,'x'+'n'.repeat(99),
    'the remote snapshot must contain the exact parked notes value before acknowledgement');
  assert.equal(fixture.proofAtCommit().candidate.state.topics[0].name,'PARKED-EDIT');
  assert.equal(fixture.proofAtCommit().candidate.state.topics[0].notes,'x'+'n'.repeat(99));
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.pendingOutboxProof.throughSequence,1);
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.pendingOutboxOverlayApplied,true);
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.pendingLocalChangeCount,1);
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.remoteReadbackVerified,true);
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.remotePayloadDigest,
    fixture.proofAtCommit().publication.remoteReadbackProof.candidateDigest,
    'the remote snapshot digest must equal the exact prepared candidate digest');
  assert.equal(fixture.proofAtCommit().pendingOutboxProof.digest,'d'.repeat(64));
  assert.equal(fixture.intent().pendingOutboxProof.throughSequence,1);
  assert.equal(fixture.outbox().length,0,
    'the outbox may be cleared only after exact remote read-back and successful local commit');
  assert.equal(fixture.committed(),true);
}


  
// A remote conflict can require snapshot recovery even while the local cursor
// generation is current. Pending outbox groups must still be read, overlaid and
// proven in the exact remote snapshot before acknowledgement.
{
  const fixture=makeParkedRecoveryFixture({outboxCurrentCursor:true});
  const prepared=await fixture.client.prepareConflictRecovery('account-A');
  assert.equal(prepared.ok,true,
    'snapshot recovery with a current cursor must reconstruct the pending outbox edit: '+JSON.stringify(prepared));
  assert.equal(prepared.pendingOutboxIncluded,true);
  assert.equal(prepared.pendingOutboxProof.groupCount,1);
  assert.equal(prepared.pendingOutboxOverlayApplied,true);
  assert.equal(prepared.pendingLocalChangeCount,1);
  assert.equal(fixture.outbox().length,1,
    'the current-generation pending outbox must not be acknowledged before read-back');
  assert.equal(fixture.committed(),false);
  assert.equal(prepared.payload.state.topics[0].name,'PARKED-EDIT');
  assert.equal(prepared.payload.state.topics[0].notes,'x'+'n'.repeat(99));
  const result=await fixture.client.publishConflictRecovery('account-A');
  assert.equal(result.ok,true,
    'the current-generation outbox edit must be published and read back before local commit: '+JSON.stringify(result));
  assert.equal(fixture.publishedCandidate().state.topics[0].name,'PARKED-EDIT');
  assert.equal(fixture.remoteSnapshot().payload.state.topics[0].name,'PARKED-EDIT',
    'the current-generation conflict path must read back the exact parked edit from the remote snapshot');
  assert.equal(fixture.remoteSnapshot().payload.state.topics[0].notes,'x'+'n'.repeat(99));
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.pendingOutboxOverlayApplied,true);
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.pendingLocalChangeCount,1);
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.remoteReadbackVerified,true);
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.remotePayloadDigest,
    fixture.proofAtCommit().publication.remoteReadbackProof.candidateDigest,
    'the remote snapshot digest must equal the exact prepared candidate digest');
  assert.equal(fixture.outbox().length,0,
    'the outbox may be cleared only after the exact remote read-back proof and local commit');
  assert.equal(fixture.committed(),true);
}


// A parked compatibility snapshot may carry additional local state that is not
// represented by the single pending Delta group. The outbox must match its exact
// operation in the active projection, while the complete owner/revision-bound
// snapshot remains the merge source and is preserved in the remote read-back.
{
  const fixture=makeParkedRecoveryFixture({
    outboxCurrentCursor:true,includePendingSnapshot:true,extraLocalTopic:true
  });
  const prepared=await fixture.client.prepareConflictRecovery('account-A');
  assert.equal(prepared.ok,true,
    'a complete pending snapshot must remain recoverable when the outbox is only an operation witness: '+JSON.stringify(prepared));
  assert.equal(prepared.pendingSnapshotIncluded,true);
  assert.equal(prepared.pendingOutboxIncluded,true);
  assert.equal(prepared.pendingOutboxProof.groupCount,1);
  assert.equal(prepared.pendingLocalChangesPreserved,true);
  assert.equal(prepared.pendingLocalChangeCount,1);
  assert.equal(prepared.payload.state.topics.some(row=>row.id==='extra-local-topic'),true,
    'local snapshot state outside the current outbox group must remain in the recovery candidate');
  assert.equal(fixture.pending().status,'pending');
  assert.equal(fixture.outbox().length,1);
  const result=await fixture.client.publishConflictRecovery('account-A');
  assert.equal(result.ok,true,
    'the full pending snapshot and parked outbox operation must be published and read back: '+JSON.stringify(result));
  const remoteTopics=fixture.remoteSnapshot().payload.state.topics;
  assert.equal(remoteTopics.find(row=>row.id==='parked-topic').name,'PARKED-EDIT');
  assert.equal(remoteTopics.find(row=>row.id==='parked-topic').notes,'x'+'n'.repeat(99));
  assert.equal(remoteTopics.find(row=>row.id==='extra-local-topic').notes,'preserve-from-pending-snapshot');
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.remoteReadbackVerified,true);
  assert.equal(fixture.proofAtCommit().publication.remoteReadbackProof.remotePayloadDigest,
    fixture.proofAtCommit().publication.remoteReadbackProof.candidateDigest);
  assert.equal(fixture.pending(),null,'the compatibility snapshot is acknowledged only after remote read-back');
  assert.equal(fixture.outbox().length,0,'the outbox is pruned only after remote read-back and local commit');
  assert.equal(fixture.committed(),true);
}


// Cursor-mismatch regression: the stored base and active projection already
// contain the parked edit, but the authoritative snapshot/tail contains a later
// remote value. A three-way merge alone treats the local edit as unchanged and
// would overwrite it. The outbox must be reapplied, the remote conflict archived,
// and the exact read-back/revision checked before local acknowledgement.
{
  const expectedNotes='x'+'n'.repeat(99),remoteNotes='r'+'n'.repeat(99);
  const fixture=makeParkedRecoveryFixture({
    cursorMismatchWithPending:true,extraLocalTopic:true,
    baseServerVersion:'older-snapshot-stamp',
    pendingBaseVersion:'older-snapshot-stamp',
    snapshotUpdatedAt:'current-snapshot-stamp',
    headRevision:1,
    readPage:{
      mode:'delta',snapshot_required:false,head_revision:1,snapshot_revision:0,
      compacted_through_revision:0,next_revision:1,bytes:256,
      groups:[{revision:1,operation_id:'remote-overwrite-after-park',changes:[
        {ordinal:0,collection:'topics',id:'parked-topic',operation:'put',position:0,
          value:{id:'parked-topic',name:'original',notes:remoteNotes}}
      ]}]
    }
  });
  const prepared=await fixture.client.prepareConflictRecovery('account-A');
  assert.equal(prepared.ok,true,
    'the cursor-mismatch recovery must reconstruct the parked outbox edit: '+JSON.stringify(prepared));
  assert.equal(prepared.pendingSnapshotIncluded,true);
  assert.equal(prepared.pendingOutboxIncluded,true);
  assert.equal(prepared.pendingOutboxOverlayApplied,true);
  assert.equal(prepared.pendingLocalChangesPreserved,true);
  assert.equal(prepared.pendingLocalChangeCount,1);
  assert.equal(prepared.remotePayload.state.topics[0].notes,remoteNotes,
    'the remote reconstruction must preserve the competing remote value as a distinct input');
  assert.equal(prepared.payload.state.topics[0].notes,expectedNotes,
    'the candidate must reapply the exact parked outbox value instead of retaining the remote overwrite');
  const preservedPendingTopic=prepared.payload.state.topics.find(row=>row.id==='extra-local-topic');
  assert.ok(preservedPendingTopic,
    'cursor-mismatch recovery must retain complete pending-snapshot state beyond the outbox operation');
  assert.equal(preservedPendingTopic.notes,'preserve-from-pending-snapshot',
    'the exact local-only record must survive candidate reconstruction');
  assert.equal(prepared.conflicts.some(conflict=>
    conflict.path==='state.topics[parked-topic]'&&conflict.resolution==='local'),true,
    'the competing remote edit must be archived as a local-preserved conflict');
  const result=await fixture.client.publishConflictRecovery('account-A');
  assert.equal(result.ok,true,
    'the exact parked value should be published and read back before local commit: '+JSON.stringify(result));
  const atCommit=fixture.proofAtCommit();
  assert.equal(atCommit.remoteSnapshot.payload.state.topics[0].notes,expectedNotes,
    'the exact record/value must exist in the remote snapshot before the pending/outbox state is cleared');
  const readBackPendingTopic=atCommit.remoteSnapshot.payload.state.topics.find(row=>row.id==='extra-local-topic');
  assert.ok(readBackPendingTopic,
    'the full pending snapshot must be present in the verified remote read-back');
  assert.equal(readBackPendingTopic.notes,'preserve-from-pending-snapshot',
    'the exact local-only record must be proven remotely before pending state is cleared');
  assert.equal(atCommit.remoteSnapshot.updated_at,'snapshot-stamp-2');
  assert.equal(atCommit.state.snapshot_revision,1);
  assert.equal(atCommit.state.head_revision,1);
  assert.equal(atCommit.publication.remoteReadbackProof.snapshotRevision,1);
  assert.equal(atCommit.publication.remoteReadbackProof.headRevision,1);
  assert.equal(atCommit.publication.remoteReadbackProof.pendingOutboxOverlayApplied,true);
  assert.equal(atCommit.publication.remoteReadbackProof.pendingLocalChangeCount,1);
  assert.equal(fixture.outbox().length,0);
  assert.equal(fixture.pending(),null);
  assert.equal(fixture.committed(),true);
}

// Without a durable Delta outbox, an older pending snapshot whose base already
// contains its local edit is ambiguous when the newer remote snapshot differs.
// Do not guess, publish a false Synced state, or clear the pending snapshot.
{
  const fixture=makeParkedRecoveryFixture({
    baseServerVersion:'older-snapshot-stamp',
    pendingBaseVersion:'older-snapshot-stamp',
    snapshotUpdatedAt:'current-snapshot-stamp'
  });
  const result=await fixture.client.publishConflictRecovery('account-A');
  assert.notEqual(result.ok,true,
    'an unprovable compatibility-snapshot edit must remain pending instead of being silently overwritten');
  assert.equal(result.reason,'pending_snapshot_local_intent_unproven');
  assert.equal(fixture.committed(),false);
  assert.equal(fixture.pending().status,'pending');
}

// If the outbox changes while the remote snapshot is being read back, recovery
// must stop with the parked rows intact rather than acknowledge a stale proof.
for(const failure of [
  {outboxOnly:true,mutateOutboxOnReadback:true},
  {outboxOnly:true,readbackMode:'missing-edit'}
]){
  const fixture=makeParkedRecoveryFixture(failure);
  const result=await fixture.client.publishConflictRecovery('account-A',{
    onProgress:event=>{
      if(event.recoveryStep==='verify-pending-snapshot-readback'&&event.progressPhase==='started')
        fixture.markRemoteReadbackBoundary();
    }
  });
  if(failure.mutateOutboxOnReadback){
    assert.equal(fixture.outboxReadbackMutationTriggered(),true,
      'the outbox mutation must occur inside the exact remote read-back window');
    assert.equal(result.reason,'pending_outbox_changed_after_remote_readback');
  }
  assert.notEqual(result.ok,true,
    'changed or incomplete outbox-backed remote content must not be reported as recovered: '+JSON.stringify({failure,result}));
  assert.equal(fixture.committed(),false);
  assert.equal(fixture.outbox().length,1,
    'failed outbox proof must retain the local pending operation');
  assert.equal(fixture.intent().pendingOutboxProof.digest,'d'.repeat(64),
    'the durable recovery journal must retain the original proof for a safe retry');
}

console.log('Nexus entity-delta client and cloud-sync integration tests passed: feature gate, baseline verification, stable receipt retry, owner checks, conflict safety, strict remote-page validation, and outbox-backed recovery proof/read-back.');
