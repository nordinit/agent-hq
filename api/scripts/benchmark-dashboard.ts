/** Run with AGENT_HQ_TEST_PG_URL set, using node --import tsx scripts/benchmark-dashboard.ts.
 * The disposable fixture never opens the application's configured database. */
import { setupTestDb, teardownTestDb } from '../src/db/testDb';
import { dropWorkerDatabase } from '../src/db/pg/testFixture';
import { seedMetricsScenario } from '../src/domains/metrics/testScenario';
import { getMetricsCatalog } from '../src/domains/metrics/catalog';
import { createDefinition } from '../src/domains/metrics/definitions';
import { currentTaskRows } from '../src/domains/metrics/currentTasks';
import { drainMetricsOutbox } from '../src/domains/metrics/capture';
import { queryMetricsBatch, runMetricsQueryJobs, type MetricsQuery } from '../src/domains/metrics/queries';

async function benchmark() {
  const db = await setupTestDb();
  await seedMetricsScenario(db);
  const fields = Array.from({length:40},(_,i)=>({key:'number_'+i,label:'Number '+i,type:'number'}));
  const values = Object.fromEntries(fields.map((field,i)=>[field.key,i+1]));
  await db.run("UPDATE task_field_schemas SET schema_json=? WHERE id=701",JSON.stringify({fields}));
  await db.run(`INSERT INTO tasks(id,tenant_id,title,status,project_id,workflow_id,task_type,assigned_agent_id,custom_fields_json)
    SELECT n,1,'Task '||n,'review',11,111,'article',101,? FROM generate_series(10000,12499) n`,JSON.stringify(values));
  for (let i=0; ; i++) {
    const batch=await drainMetricsOutbox(db,{batchSize:1000});
    if (batch.failed || (batch.pending && (!batch.processed || i>=20))) throw new Error('Fixture projection stalled');
    if (!batch.pending) break;
  }
  const access={tenantId:1,projectId:null,actor:'benchmark'};
  const scope={project_id:11,workflow_id:111,task_type:'article'};
  const catalog=await getMetricsCatalog(db,access,scope);
  const outcome=catalog.outcomes.find(item=>item.key==='changes_requested')!;
  const selected=catalog.fields.filter(field=>field.key.startsWith('number_')).slice(0,9);
  if (selected.length!==9) throw new Error('Fixture needs nine distinct numeric fields');
  const queries: Array<{binding_id:string; query:MetricsQuery}>=[];
  for (const field of selected) {
    const saved=await createDefinition(db,access,'metric',{key:field.key,name:field.label,scope,definition:{
      version:1,key:field.key,name:field.label,grain:'task',time_basis:'current',missing_policy:'exclude_and_report',
      measure:{kind:'aggregate',aggregate:'sum',value:{field:field.id}},
      group_by:[{if:{left:{event_exists:{field:'event.outcome',op:'eq',value:outcome.id}},op:'eq',right:{literal:true}},
        then:{literal:'Changed'},else:{literal:'Unchanged'}}],
    }});
    queries.push({binding_id:field.key,query:{scope,metric_revision_id:saved.latest_revision_id}});
  }
  const timed=async<T>(name:string,work:()=>Promise<T>)=>{
    const start=performance.now();
    const result=await work();
    console.log(name, Math.round(performance.now()-start),'ms');
    return result;
  };
  const where={sql:'t.tenant_id=? AND t.project_id=? AND t.workflow_id=? AND t.task_type=?',params:[1,11,111,'article']};
  await timed('capture snapshot read',()=>db.all(`SELECT t.id,telemetry_task_snapshot(to_jsonb(t)) FROM tasks t WHERE ${where.sql} ORDER BY t.id`,...where.params));
  await timed('current projection read',()=>currentTaskRows(db,1,where,10001,selected));
  const submit=()=>queryMetricsBatch(db,access,{dashboard:{revision:'benchmark'},queries});
  await timed('cold enqueue',submit);
  await timed('nine calculations and proof writes',()=>runMetricsQueryJobs(db));
  const result=await timed('warm authorized lookup',submit);
  for (const row of result.results) {
    const expected=values[row.binding_id]*2500;
    if (row.response?.value!==expected) throw new Error('Unexpected result for '+row.binding_id+' '+JSON.stringify(row.error));
  }
  console.log('Verified all nine totals.');
}
benchmark().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  await teardownTestDb();
  await dropWorkerDatabase();
});
