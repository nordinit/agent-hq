import { setupTestDb, teardownTestDb } from '../../db/testDb';
import type { Db } from '../../db/adapter/types';
import type { MetricDefinition, Predicate } from './contracts';
import { seedMetricsScenario } from './testScenario';
import { onlyTaskOutcomes } from './data';
import { queryMetrics } from './queries';
import { drainMetricsOutbox } from './capture';

const type: Predicate = {field:'event.type',op:'eq',value:'task.outcome'};
const definition: MetricDefinition = {
  version:1, key:'outcomes', name:'Recorded outcomes', grain:'event', time_basis:'event_occurred_at',
  missing_policy:'exclude_and_report', population:{all:[type,{field:'event.outcome',op:'eq',value:'changes_requested'}]},
  measure:{kind:'aggregate',aggregate:'distinct_count',value:{field:'id'}},
};
const access = {tenantId:1,projectId:11,actor:'test'};
const scope = {project_id:11,workflow_id:111,task_type:'article'};
let db: Db;

test('only mandatory outcome filters without other history may skip unrelated events', () => {
  expect(onlyTaskOutcomes(definition)).toBe(true);
  expect(onlyTaskOutcomes({...definition,population:{not:type}})).toBe(false);
  expect(onlyTaskOutcomes({...definition,population:{any:[type,{field:'id',op:'eq',value:1}]}})).toBe(false);
  expect(onlyTaskOutcomes({...definition,measure:{kind:'aggregate',aggregate:'sum',value:{event_count:type}}})).toBe(false);
  expect(onlyTaskOutcomes({...definition,measure:{kind:'aggregate',aggregate:'count_if',where:{left:{event_exists:type},op:'eq',right:{literal:true}}}})).toBe(false);
});

describe('time-bounded task outcomes', () => {
  beforeEach(async () => { db=await setupTestDb(); await seedMetricsScenario(db); });
  afterEach(async () => { await teardownTestDb(); });

  test('counts older tasks by event time and ignores unrelated activity and repeat outcomes',async()=>{
    await db.exec(`UPDATE tasks SET created_at='2020-01-01 00:00:00' WHERE id=1002;
      INSERT INTO task_history(tenant_id,task_id,field,new_value) VALUES
      (1,1002,'lifecycle_outcome','changes_requested'),(1,1101,'lifecycle_outcome','changes_requested');`);
    const from=new Date(Date.now()-60000).toISOString(), to=new Date(Date.now()+60000).toISOString();
    const result:any = await queryMetrics(db,access,{definition,scope,from,to});
    expect(result.value).toBe(1);
    expect(result.coverage.total).toBe(2);
    const unoptimized:any=await queryMetrics(db,access,{definition:{...definition,population:{any:[definition.population]}},scope,from,to});
    expect(result.value).toEqual(unoptimized.value);
    expect(result.coverage.total).toBeLessThan(unoptimized.coverage.total);
  });

  test('a correction that moves an outcome beyond the upper bound retracts the original',async()=>{
    const from=new Date(Date.now()-60000).toISOString(), to=new Date(Date.now()+60000).toISOString();
    await drainMetricsOutbox(db);
    await db.run("UPDATE task_history SET created_at=? WHERE task_id=1002 AND field='lifecycle_outcome'",new Date(Date.now()+120000).toISOString());
    const result:any=await queryMetrics(db,access,{definition,scope,from,to});
    expect(result.sample_count).toBe(0);
    expect(result.value).not.toBe(1);
  });
});
