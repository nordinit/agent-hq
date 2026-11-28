import assert from 'node:assert/strict';
import { test } from 'node:test';
import { availableMetricsDisplays, sortedMetricsGroups, metricsDimensionLabel, metricsGroupLabel, metricsScopeConflict, metricsScopeConflictMessage, metricsTimeSeries, metricsWidgetQuery, metricsCreatedWithin } from './metricsViews.ts';
import { buildMetricsDefinition, newMetricsGuide, metricsGuideFromDefinition } from './metricsBuilder.ts';
import { metricsGuideSelectionIssue } from './metricsBuilderOptions.ts';
import { metricAttributionIssues } from './metrics-contracts/requirements.ts';
import type { GroupResult, MetricsCatalog, MetricsWidget } from './metricsTypes.ts';
const catalog:MetricsCatalog={fields:[],statuses:[],outcomes:[],projects:[],workflows:[],workflow_types:[],task_types:[],agents:[{id:1,name:'Vega'}],recipes:[],core_metrics:[]};
const count=buildMetricsDefinition(newMetricsGuide());
const group=(key:GroupResult['key'],value:GroupResult['value']):GroupResult=>({key,value,sample_count:1});

test('entry attribution cannot silently use a current snapshot, and legacy definitions can be repaired losslessly',()=>{
  const invalid={...count,attribution:'assigned_agent_at_entry' as const};
  assert.match(metricAttributionIssues(invalid)[0].message,/defined entry/);
  const reopened=metricsGuideFromDefinition(invalid)!;
  assert.ok(reopened);assert.equal(reopened.recipe,'count');
  assert.match(metricsGuideSelectionIssue(reopened,catalog)!,/journey/);
  assert.deepEqual(buildMetricsDefinition(reopened),invalid);
});
test('journey count defines entry and success explicitly and survives guided reopening',()=>{
  const guide={...newMetricsGuide(),recipe:'journey_count' as const,attribution:'assigned_agent_at_entry' as const,success:'event:task.finished',denominator:'all_started' as const};
  const definition=buildMetricsDefinition(guide);
  assert.equal(definition.grain,'journey');assert.equal(definition.journey?.denominator,'all_started');
  assert.deepEqual(metricAttributionIssues(definition),[]);
  assert.deepEqual(buildMetricsDefinition(metricsGuideFromDefinition(definition)!),definition);
  assert.match(metricsGuideSelectionIssue({...guide,start:''},catalog)!,/starts/);
});
test('single-agent and unknown group labels are explicit and never raw IDs',()=>{
  assert.equal(metricsGroupLabel([1],{...count,group_by:[{field:'agent_id'}]},catalog),'Vega');
  assert.equal(metricsDimensionLabel(null,'agent_id',catalog),'Unknown agent');
  assert.equal(metricsDimensionLabel(99,'agent_id',catalog),'Agent #99');
});
test('sorting preserves exact ratios and distinguishes missing values from zero',()=>{
  const groups=[group([1],null),group([2],-3),group([3],0),group([4],{decimal:'0.1234567890123456789'})];
  const sorted=sortedMetricsGroups(groups,'value_desc',item=>String(item.key));
  assert.deepEqual(sorted.map(item=>item.key[0]),[4,3,2,1]);assert.deepEqual(sorted[0].value,groups[3].value);
});
test('time series are chronological, separate agents, and retain missing buckets as gaps',()=>{
  const {times,series}=metricsTimeSeries([group(['2026-09-03',1],3),group(['2026-09-01',1],1),group(['2026-09-02',2],2)]);
  assert.deepEqual(times,['2026-09-01','2026-09-02','2026-09-03']);
  assert.equal(series.length,2);assert.equal(series[0].groups[1],undefined);assert.equal(series[1].groups[0],undefined);
  assert.ok(!availableMetricsDisplays(count).some(display=>display.value==='line'));
});
test('widgets retain pins, intersect scope, and do not turn snapshot counts into historical charts',()=>{
  const widget:MetricsWidget={id:'one',metric_revision_id:'pinned',view:{group_by:[{field:'agent_id'}],scope:{project_id:11},from:'2026-09-01T00:00:00Z'}};
  const query=metricsWidgetQuery(widget,count,{}, {from:'2026-08-01T00:00:00Z'});
  assert.equal(query.metric_revision_id,'pinned');assert.equal(query.from,undefined);assert.equal(query.scope?.project_id,11);
  assert.throws(()=>metricsWidgetQuery(widget,count,{project_id:12}),/but this dashboard only covers project 12/);
  assert.equal(metricsWidgetQuery({...widget,view:{scope:{include_archived:true}}},count,{include_archived:false}).scope?.include_archived,false);
  assert.equal(metricsWidgetQuery({...widget,view:{timezone:'America/New_York'}},count,{}, {timezone:'UTC'}).timezone,'America/New_York');
});

test('dashboard scope conflicts name both sides so an incompatible metric is explained before it is added',()=>{
  const named:MetricsCatalog={...catalog,workflows:[{id:114,name:'Lead Generation',project_id:99,workflow_type:'lead_generation'},{id:115,name:'Development',project_id:99,workflow_type:'dev'}]};
  assert.equal(metricsScopeConflict({project_id:99,workflow_id:115},{project_id:99}),null);
  assert.equal(metricsScopeConflict({project_id:99},{project_id:99,workflow_id:114,task_type:'lead_search'}),null);
  assert.equal(metricsScopeConflict(undefined,{workflow_id:114}),null);
  const conflict=metricsScopeConflict({project_id:99,workflow_id:115},{project_id:99,workflow_id:114});
  assert.deepEqual(conflict,{key:'workflow_id',own:115,dashboard:114});
  assert.equal(metricsScopeConflictMessage(conflict!,named),'This metric is limited to workflow Development, but this dashboard only covers workflow Lead Generation. Remove the block, or use a dashboard without that filter.');
  assert.match(metricsScopeConflictMessage(metricsScopeConflict({task_type:'ops'},{task_type:'lead_search'})!),/task type ops.*task type lead_search/);
});

test('a dashboard time range limits current snapshots to records created inside it, keeping saved filters',()=>{
  const widget:MetricsWidget={metric_revision_id:'r1',view:{filter:{field:'status',op:'eq',value:'closed'}}};
  const window={from:'2026-11-22T00:00:00.000Z',to:'2026-11-24T00:00:00.000Z',timezone:'UTC'};
  assert.deepEqual(metricsWidgetQuery(widget,count,{},window).filter,widget.view!.filter);
  const query=metricsWidgetQuery(widget,count,{},{...window,snapshotCohort:true});
  assert.deepEqual(query.filter,{all:[{field:'status',op:'eq',value:'closed'},{all:[{field:'created_at',op:'gte',value:window.from},{field:'created_at',op:'lt',value:window.to}]}]});
  assert.equal(query.from,undefined);
  assert.equal(metricsCreatedWithin(),undefined);
  assert.deepEqual(metricsCreatedWithin(window.from),{all:[{field:'created_at',op:'gte',value:window.from}]});
  const historical={...count,time_basis:'event_occurred_at' as const,grain:'event' as const};
  const history=metricsWidgetQuery({metric_revision_id:'r2'},historical,{},{...window,snapshotCohort:true});
  assert.equal(history.filter,undefined);assert.equal(history.from,window.from);
});
