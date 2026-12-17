import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dashboardComparisonWindow, dashboardQuery, loadDashboardBatch } from './dashboardRequests.ts';
import type { DashboardMetricState } from './dashboardMetricState';
import type { MetricsBatchRequest, MetricsQueryResponse } from './metricsTypes';

const query = dashboardQuery({id:'a',metric_revision_id:'pin',view:{filter:{field:'id',op:'eq',value:1}}}, {project_id:4}, 'UTC');
const batch: MetricsBatchRequest = {dashboard:{revision:'page'},queries:[{binding_id:'a',query}]};
const result = (id:string) => ({query_id:id,value:0,as_of:new Date().toISOString(),coverage:{},definition:{grain:'task'}} as MetricsQueryResponse);

test('requests only the pinned revision and view overrides and cannot widen dashboard scope',()=>{
  assert.equal(query.metric_revision_id,'pin');
  assert.deepEqual(query.filter,{field:'id',op:'eq',value:1});
  const binding={id:'b',metric_revision_id:'old',view:{scope:{project_id:3,include_archived:true},timezone:'America/New_York'}};
  assert.throws(()=>dashboardQuery(binding,{project_id:4},'UTC'),/project 4/);
  const scoped=dashboardQuery(binding,{include_archived:false},'UTC');
  assert.equal(scoped.scope?.include_archived,false);
  assert.equal(scoped.timezone,'America/New_York');
});

test('comparison windows distinguish differently anchored rolling values and allow distinct metric populations',()=>{
  const at=(value:string)=>dashboardComparisonWindow({...query,filter:{all:[query.filter!,{all:[{field:'created_at',op:'lt',value}]}]}});
  assert.notEqual(at('2026-01-01T00:00:00Z'),at('2026-01-01T00:00:05Z'));
  assert.equal(dashboardComparisonWindow(query),dashboardComparisonWindow({...query,filter:undefined}));
  assert.notEqual(dashboardComparisonWindow(query),dashboardComparisonWindow({...query,to:'2026-01-01T00:00:00Z'}));
});

test('publishes completed cards immediately, keeps the last verified zero and polls only the pending job',async()=>{
  const states:Record<string,DashboardMetricState[]>={a:[],b:[],c:[]};
  let calls=0;
  await loadDashboardBatch({...batch,queries:['a','b','c'].map(binding_id=>({binding_id,query}))},async request=>{
    if (!calls++) return {as_of:'',results:[
      {binding_id:'a',response:result('old'),job_id:'job'},
      {binding_id:'b',response:result('fast')},
      {binding_id:'c',error:{code:'invalid_definition',message:'Invalid filter'}},
    ]};
    assert.equal(states.b[0].result?.query_id,'fast');
    assert.deepEqual(request.queries,[{binding_id:'a',query,job_id:'job'}]);
    return {as_of:'',results:[{binding_id:'a',response:result('job')}]};
  },new AbortController().signal,(id,state)=>states[id].push(state),{pollMs:1});
  assert.equal(states.a[0].result?.value,0);
  assert.equal(states.a[0].background,true);
  assert.equal(states.a[1].background,false);
  assert.equal(states.a[1].result?.query_id,'job');
  assert.equal(states.c[0].error,'Invalid filter');
  assert.equal(calls,2);
});

test('an unresponsive request times out and marks its card actionable',async()=>{
  const states: DashboardMetricState[]=[];
  const keepAlive=setTimeout(()=>{},500);
  try{
    await loadDashboardBatch(batch,(_request,signal)=>new Promise((_,reject)=>{
      signal.addEventListener('abort',()=>reject(signal.reason));
    }),new AbortController().signal,(_,state)=>states.push(state),{initialMs:10});
    assert.equal(states[0].busy,false);
    assert.match(states[0].error!,/timed out/);
  }finally{clearTimeout(keepAlive);}
});

test('bounded polling stops with a check-status action and no resubmission',async()=>{
  const states: DashboardMetricState[]=[];
  await loadDashboardBatch(batch,async()=>({as_of:'',results:[{binding_id:'a',job_id:'job'}]}),
    new AbortController().signal,(_,state)=>states.push(state),{pollMs:100,budgetMs:20});
  assert.equal(states[0].background,true);
  assert.equal(states.at(-1)?.jobId,'job');
  assert.equal(states.at(-1)?.busy,false);
  assert.match(states.at(-1)!.error!,/Check status/);
});

test('a revoked proof clears old values and navigation suppresses late responses',async()=>{
  const states: DashboardMetricState[]=[];
  let count=0;
  await loadDashboardBatch(batch,async()=>({as_of:'',results:[count++
    ? {binding_id:'a',error:{code:'result_unavailable',message:'Revoked'}}
    : {binding_id:'a',job_id:'job',response:result('old')}]}), new AbortController().signal,(_,state)=>states.push(state),{pollMs:1});
  assert.equal(states[1].result,undefined);
  assert.equal(states[1].jobId,undefined);
  const controller=new AbortController();
  await loadDashboardBatch(batch,async()=>{
    controller.abort();
    return {as_of:'',results:[{binding_id:'a',response:result('old')}]};
  },controller.signal,()=>assert.fail('obsolete state published'));
});

test('retries transient status errors without submitting twice, and stops on access loss',async()=>{
  for (const status of [503,403]) {
    let submitted=0,polls=0;
    const states:DashboardMetricState[]=[];
    await loadDashboardBatch(batch,async ({queries})=>{
      if (!queries[0].job_id) {
        submitted++;
        return {as_of:'',results:[{binding_id:'a',response:result('old'),job_id:'job'}]};
      }
      if (++polls===1) throw Object.assign(new Error('Transient failure'),{status});
      return {as_of:'',results:[{binding_id:'a',response:result('job')}]};
    },new AbortController().signal,(_,state)=>states.push(state),{pollMs:1});
    assert.equal(submitted,1);
    assert.equal(polls,status===503?2:1);
    assert.equal(states.at(-1)?.result?.query_id,status===503?'job':undefined);
  }
});
