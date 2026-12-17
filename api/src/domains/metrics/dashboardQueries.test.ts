import type { MetricsAccess } from './access';
import { drainMetricsOutbox } from './capture';
import type { Db } from '../../db/adapter/types';
import { setupTestDb, teardownTestDb } from '../../db/testDb';
import { seedMetricsScenario } from './testScenario';
import { createDefinition } from './definitions';
import { queryMetricsBatch, queryContributors, runMetricsQueryJobs, cancelQuery } from './queries';
import { getMetricsCatalog } from './catalog';
import { loadMetricData } from './data';
import { evaluateMetric } from './evaluator';
import type { MetricDefinition } from './contracts';

let db:Db;
const access:MetricsAccess={tenantId:1,projectId:null,actor:'dashboard'};
const count:MetricDefinition={version:1,key:'dashboard_count',name:'Count',grain:'task',time_basis:'current',missing_policy:'exclude_and_report',measure:{kind:'aggregate',aggregate:'count'}};
let query:{metric_revision_id:string;scope:{project_id:number}};
beforeEach(async()=>{
  db=await setupTestDb();
  await seedMetricsScenario(db);
  const metric=await createDefinition(db,access,'metric',{key:count.key,name:count.name,scope:{project_id:11},definition:count});
  query={metric_revision_id:metric.latest_revision_id,scope:{project_id:11}};
});
afterEach(teardownTestDb);

async function request(options:Record<string,unknown>={},job_id?:string,who=access){
  const response=await queryMetricsBatch(db,who,{dashboard:{revision:'page-1',...options},queries:[{binding_id:'card',query,job_id}]});
  return response.results[0] as {job_id?:string;response?:any;error?:{code:string};query?:any};
}

it('coalesces cold requests and manual refresh, returns the matching proof, and isolates actor, window and revision',async()=>{
  const [a,b]=await Promise.all([request(),request()]);
  expect(a.job_id).toBeTruthy();
  expect(a.job_id).toBe(b.job_id);
  expect(a.response).toBeUndefined();
  expect(await runMetricsQueryJobs(db)).toEqual({processed:1});
  const done=await request({},a.job_id);
  expect(done.response).toMatchObject({query_id:a.job_id,value:6});
  expect(done.response).not.toHaveProperty('contributors');
  expect((await queryContributors(db,access,done.response.query_id,{})).total).toBe(6);
  const warm=await request();
  expect(warm.job_id).toBeUndefined();
  expect(warm.response).toEqual(done.response);
  await db.run('UPDATE tasks SET status=? WHERE id=1001','review');
  const refresh=await request({refresh:true});
  expect(refresh.response).toEqual(done.response);
  expect(refresh.job_id).toBeTruthy();
  expect((await request({refresh:true})).job_id).toBe(refresh.job_id);
  expect((await request({revision:'page-2'})).response).toBeUndefined();
  expect((await request({range:'7d'})).response).toBeUndefined();
  expect((await request({},undefined,{...access,actor:'someone-else'})).response).toBeUndefined();
  expect((await request({},a.job_id,{...access,actor:'someone-else'})).response).toBeUndefined();
});

it('reuses rolling selections with their real bounds, refreshes stale entries and removes expired values',async()=>{
  const anchor=new Date(Date.now()-5000).toISOString();
  const first=await request({range:'48h',anchor});
  await runMetricsQueryJobs(db);
  const hit=await request({range:'48h',anchor:new Date().toISOString()});
  expect(hit.response.query_id).toBe(first.job_id);
  expect(hit.query.filter.all[1].value).toBe(anchor);
  await db.run("UPDATE telemetry_query_results SET created_at=clock_timestamp()-interval '31 seconds' WHERE id=?",first.job_id);
  const stale=await request({range:'48h'});
  expect(stale.job_id).toBeTruthy();
  expect(stale.response.query_id).toBe(first.job_id);
  await db.run("UPDATE telemetry_query_results SET created_at=clock_timestamp()-interval '6 minutes' WHERE id=?",first.job_id);
  expect((await request({range:'48h'})).response).toBeUndefined();
  await cancelQuery(db,access,stale.job_id!);
  const cancelled=await request({range:'48h'},stale.job_id);
  expect(cancelled.error).toBeTruthy();
  expect(cancelled.job_id).toBeUndefined();
});

it('refuses reuse when a source changed without invalidation and isolates denied credentials',async()=>{
  const first=await request();
  await runMetricsQueryJobs(db);
  expect((await request()).response.value).toBe(6);
  await db.exec('ALTER TABLE tasks DISABLE TRIGGER telemetry_capture');
  try {await db.run('UPDATE tasks SET project_id=12,workflow_id=112 WHERE id=1001');}
  finally {await db.exec('ALTER TABLE tasks ENABLE TRIGGER telemetry_capture');}
  expect((await request({},first.job_id)).response).toBeUndefined();
  expect((await request()).response).toBeUndefined();
  expect((await request({},undefined,{...access,projectId:12})).error).toBeDefined();
});

it('shares snapshots and isolates failed definitions and cancelled jobs within a group',async()=>{
  const inputs=[query,{...query,filter:{field:'id',op:'eq',value:1001}},{...query,filter:{field:'unknown_field',op:'eq',value:1}},{...query,filter:{field:'id',op:'eq',value:1002}}];
  const queries=inputs.map((item,i)=>({binding_id:String(i),query:item}));
  const initial=await queryMetricsBatch(db,access,{dashboard:{},queries});
  const poll=queries.map((q,i)=>({...q,job_id:(initial.results[i] as {job_id:string}).job_id}));
  await cancelQuery(db,access,poll[3].job_id);
  expect((await runMetricsQueryJobs(db)).processed).toBe(3);
  const result=await queryMetricsBatch(db,access,{dashboard:{},queries:poll});
  expect(result.results[0].response.value).toBe(6);
  expect(result.results[1].response.value).toBe(1);
  expect(result.results[0].response.as_of).toBe(result.results[1].response.as_of);
  expect(result.results[2].error).toBeDefined();
  expect(result.results[3].error).toBeDefined();
});

it('reads the executor from a current run and keeps history for creation-time fields',async()=>{
  await drainMetricsOutbox(db,{batchSize:1000});
  const {fields}=await getMetricsCatalog(db,access);
  const as_of=new Date().toISOString();
  const definition:MetricDefinition={...count,grain:'run',attribution:'executing_agent',group_by:[{field:'agent_id'}]};
  const data=await loadMetricData(db,access,query.scope,definition,fields,as_of,100);
  expect(data.observations).toHaveLength(0);
  const result=evaluateMetric({definition,as_of,entities:data.entities,observations:data.observations,catalog:fields});
  expect(result.groups[0].key).toEqual([101]);
  expect(result.attribution_coverage).toEqual({known:1,unknown:0});
  for(const field of ['runtime_type','instruction_fingerprint']){
    const historical=await loadMetricData(db,access,query.scope,{...definition,group_by:[{field}]},fields,as_of,100);
    expect(historical.observations.length).toBeGreaterThan(0);
  }
});

it('matches capture for exact custom values, overrides, retired fields and visible status identities',async()=>{
  await db.run("INSERT INTO task_field_schemas(tenant_id,workflow_type_key,task_type,schema_json) VALUES(1,'content','article',?)",
    JSON.stringify({fields:[{key:'amount',type:'number'},{key:'memo',type:'text'}]}));
  await db.run('UPDATE tasks SET custom_fields_json=? WHERE id=1001','{"amount":123456789.123456789012345,"needs_changes":false,"memo":"'+ 'z'.repeat(8193)+'"}');
  const {fields}=await getMetricsCatalog(db,access,query.scope);
  const amount=fields.find(field=>field.key==='amount'&&field.scope.task_type==='article')!;
  const fallback=fields.find(field=>field.key==='amount'&&!field.scope.task_type)!;
  const memo=fields.find(field=>field.key==='memo')!;
  const definition:MetricDefinition={...count,group_by:[{field:amount.id},{field:fallback.id},{field:memo.id}]};
  const snapshot=await db.value<Record<string,unknown>>('SELECT telemetry_task_snapshot(to_jsonb(t)) FROM tasks t WHERE id=1001');
  const read=()=>loadMetricData(db,access,query.scope,definition,fields,new Date().toISOString(),100);
  const current=(await read()).entities.find(entity=>entity.id===1001)!;
  expect(current.fields.status_identity).toBe(snapshot!.status_identity);
  expect(current.fields[amount.id]).toEqual({decimal:'123456789.123456789012345'});
  expect(current.fields[amount.id]).toEqual((snapshot!.custom_fields as Record<string,unknown>).amount);
  expect(current.fields[fallback.id]).toBeUndefined();
  expect(current.fields[memo.id]).toBeUndefined();
  await db.run("UPDATE task_field_schemas SET schema_json=? WHERE task_type='article'",JSON.stringify({fields:[{key:'amount',type:'text'}]}));
  expect((await read()).entities[0].fields[amount.id]).toBeUndefined();
});

it('publishes current counts while a history read for the same project is blocked', async()=>{
  const history=await createDefinition(db,access,'metric',{key:'with_events',name:'With events',scope:query.scope,
    definition:{...count,key:'with_events',group_by:[{event_count:{field:'event.type',op:'eq',value:'task.created'}}]}});
  const queries=[{binding_id:'events',query:{...query,metric_revision_id:history.latest_revision_id}},{binding_id:'count',query}];
  const initial=await queryMetricsBatch(db,access,{dashboard:{},queries});
  const jobs=queries.map((q,i)=>({...q,job_id:(initial.results[i] as {job_id:string}).job_id}));
  let whileBlocked:unknown;
  const slow=(current:Db):Db=>new Proxy(current,{get(target,property){
    if(property==='withTransaction')return (fn:(tx:Db)=>Promise<unknown>)=>target.withTransaction(tx=>fn(slow(tx)));
    if(property==='all')return async(sql:string,...args:unknown[])=>{
      if(sql.includes('SELECT o.* FROM telemetry_observations')){
        const until=Date.now()+2000;
        do{
          const poll=await queryMetricsBatch(db,access,{dashboard:{},queries:jobs});
          if(poll.results[1].response){
            whileBlocked=[poll.results[0].response,poll.results[1].response.value];
            break;
          }
          await new Promise(resolve=>setTimeout(resolve,20));
        }while(Date.now()<until);
      }
      return target.all(sql,...args);
    };
    const value=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
  }});
  await runMetricsQueryJobs(slow(db));
  expect(whileBlocked).toEqual([undefined,6]);
  expect((await queryMetricsBatch(db,access,{dashboard:{},queries:jobs})).results[0].response.value).toBe(6);
});

it('does not mix groups with different scopes and keeps separate exact proofs after a timeout',async()=>{
  const all=await createDefinition(db,access,'metric',{key:'all',name:'All',scope:{},definition:{...count,key:'all'}});
  const queries=Array.from({length:10},(_,index)=>({binding_id:String(index),query:{
    metric_revision_id:all.latest_revision_id,scope:{project_id:index===9?11:12},filter:{field:'id',op:'gte',value:index},
  }}));
  const initial=await queryMetricsBatch(db,access,{dashboard:{},queries});
  const poll=queries.map((q,i)=>({...q,job_id:(initial.results[i] as {job_id:string}).job_id}));
  let attempts=0;
  const slow=(current:Db):Db=>new Proxy(current,{get(target,property){
    if(property==='withTransaction')return (fn:(tx:Db)=>Promise<unknown>)=>target.withTransaction(tx=>fn(slow(tx)));
    if(property==='all')return async(sql:string,...args:unknown[])=>{
      if(sql.includes('SELECT t.id, jsonb_build_object')&&args.includes(12)){
        attempts++;
        await target.exec('SET LOCAL statement_timeout=1');
        await target.value('SELECT pg_sleep(0.02)');
      }
      return target.all(sql,...args);
    };
    const value=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
  }});
  expect((await runMetricsQueryJobs(slow(db))).processed).toBe(10);
  const completed=await queryMetricsBatch(db,access,{dashboard:{},queries:poll});
  expect(attempts).toBe(1);
  expect(completed.results.slice(0,9).every(row=>row.error?.code==='dashboard_timeout')).toBe(true);
  expect(completed.results[9].response.value).toBe(6);
  expect((await queryContributors(db,access,poll[9].job_id,{})).total).toBe(6);
});
