import { Router, type Request, type Response } from 'express';
import { z, ZodError } from 'zod';
import { getDb } from '../db/client';
import { MetricsError, metricsAccess, queryScope, resolveScope } from '../domains/metrics/access';
import { getMetricsCatalog } from '../domains/metrics/catalog';
import { getMetricsRoutingCatalog, routingCatalogPageSchema } from '../domains/metrics/catalogRouting';
import { recipeCatalog, coreRuntimeRecipes } from '../domains/metrics/recipes';
import { MetricsDefinitionError } from '../domains/metrics/contracts';
import { compileDefinition, createDefinition, reviseDefinition, getDefinition, listDefinitions, archiveDefinition, listBindings, previewBinding, saveBinding, type DefinitionKind } from '../domains/metrics/definitions';
import { queryMetrics, queryMetricsBatch, readQuery, queryContributors, cancelQuery, freezeReport, listSnapshots, getMetricsSettings, updateMetricsSettings } from '../domains/metrics/queries';
import { backfillMetrics, getMetricsCoverage, METRICS_BACKFILL_SOURCES } from '../domains/metrics/capture';
import { exportMetrics, importMetrics } from '../domains/metrics/portability';
import { getMetricsDefinitionContract } from '../domains/metrics/definitionContract';

const router=Router();
const handle=(fn:(req:Request,res:Response)=>Promise<unknown>)=>(req:Request,res:Response)=>{void fn(req,res).catch(error=>{
  if(error instanceof ZodError){res.status(400).json({code:'invalid_definition',error:'The metrics request is invalid.',issues:error.issues});return;}
  if(error instanceof MetricsError){res.status(error.status).json({code:error.code,error:error.message,details:error.details});return;}
  if(error instanceof MetricsDefinitionError){res.status(error.code==='query_limit_exceeded'?413:400).json({code:error.code,error:error.message,issues:error.issues});return;}
  if(error?.code==='23505'){res.status(409).json({code:'revision_conflict',error:'This name or scope already exists, or another editor saved first. Reload before retrying.'});return;}
  if(error?.code==='57014'){res.status(413).json({code:'query_limit_exceeded',error:'The query exceeded its time budget. Narrow the scope or request a background evaluation.'});return;}
  console.error('[metrics] Request failed',{code:error?.code??'unknown',path:req.path});
  res.status(500).json({code:'telemetry_unavailable',error:'Metrics could not complete this request. No result was substituted.'});
});};
router.get('/catalog',handle(async(req,res)=>{
  const db=getDb(),access=await metricsAccess(db,req),scope=await resolveScope(db,access,queryScope(req.query));
  const includeRouting=z.enum(['true','false']).default('true').parse(req.query.include_routing)==='true';
  const routingPage=routingCatalogPageSchema.parse({limit:req.query.routing_limit,offset:req.query.routing_offset});
  res.json({...await getMetricsCatalog(db,access,scope,{includeRouting,routingPage}),definition_contract:getMetricsDefinitionContract(),recipes:recipeCatalog,core_metrics:coreRuntimeRecipes(),coverage:await getMetricsCoverage(db,access.tenantId,scope.project_id==null?undefined:[scope.project_id]),operations:['count','distinct_count','count_if','sum','mean','min','max','percentile','distribution','ratio','duration','funnel'],scope});
}));
router.get('/catalog/routing',handle(async(req,res)=>{
  const db=getDb(),access=await metricsAccess(db,req);
  res.json(await getMetricsRoutingCatalog(db,access,queryScope(req.query),routingCatalogPageSchema.parse(req.query)));
}));
router.post('/definitions/validate',handle(async(req,res)=>{
  const db=getDb(),access=await metricsAccess(db,req),scope=await resolveScope(db,access,req.body.scope??{});
  const compiled=await compileDefinition(db,access,req.body.definition,scope,req.body.profile_revision_id);
  res.json({valid:true,errors:[],references:compiled.dependencies.catalog.map((field:any)=>field.id),definition:compiled.definition,description:compiled.definition.description??`${compiled.definition.name}: ${compiled.definition.grain} / ${compiled.definition.measure.kind}`,dependencies:compiled.dependencies});
}));
for(const [plural,kind] of Object.entries({metrics:'metric',profiles:'profile',reports:'report',dashboards:'dashboard'}) as Array<[string,DefinitionKind]>){
  router.get(`/${plural}`,handle(async(req,res)=>{const db=getDb(),access=await metricsAccess(db,req),scope=await resolveScope(db,access,queryScope(req.query));res.json({[plural]:await listDefinitions(db,access,kind,scope)});}));
  router.post(`/${plural}`,handle(async(req,res)=>{const db=getDb();res.status(201).json(await createDefinition(db,await metricsAccess(db,req),kind,req.body));}));
  router.get(`/${plural}/:id`,handle(async(req,res)=>{const db=getDb();res.json(await getDefinition(db,await metricsAccess(db,req),kind,req.params.id));}));
  router.post(`/${plural}/:id/revisions`,handle(async(req,res)=>{const db=getDb();res.status(201).json(await reviseDefinition(db,await metricsAccess(db,req),kind,req.params.id,req.body));}));
  router.delete(`/${plural}/:id`,handle(async(req,res)=>{const db=getDb();res.json(await archiveDefinition(db,await metricsAccess(db,req),kind,req.params.id));}));
}
router.get('/bindings',handle(async(req,res)=>{const db=getDb(),access=await metricsAccess(db,req),scope=await resolveScope(db,access,queryScope(req.query));res.json({bindings:await listBindings(db,access,scope)});}));
router.post('/bindings/preview',handle(async(req,res)=>{const db=getDb();res.json(await previewBinding(db,await metricsAccess(db,req),req.body));}));
router.put('/bindings',handle(async(req,res)=>{const db=getDb();res.json(await saveBinding(db,await metricsAccess(db,req),req.body));}));
router.post('/queries/preview',handle(async(req,res)=>{const db=getDb();res.json(await queryMetrics(db,await metricsAccess(db,req),req.body,{preview:true}));}));
router.post('/queries/batch',handle(handleBatch));
router.post('/queries',handle(async(req,res)=>{const db=getDb(),result=await queryMetrics(db,await metricsAccess(db,req),req.body);res.status(result.state==='queued'?202:200).json(result);}));
router.get('/queries/:id',handle(async(req,res)=>{const db=getDb();res.json(await readQuery(db,await metricsAccess(db,req),req.params.id));}));
router.delete('/queries/:id',handle(async(req,res)=>{const db=getDb();res.json(await cancelQuery(db,await metricsAccess(db,req),req.params.id));}));
router.get('/queries/:id/contributors',handle(async(req,res)=>{const db=getDb();res.json(await queryContributors(db,await metricsAccess(db,req),req.params.id,req.query));}));
router.get('/snapshots',handle(async(req,res)=>{const db=getDb();res.json(await listSnapshots(db,await metricsAccess(db,req)));}));
router.get('/reports/:id/snapshots',handle(async(req,res)=>{const db=getDb();res.json(await listSnapshots(db,await metricsAccess(db,req),req.params.id));}));
router.post('/reports/:id/snapshots',handle(async(req,res)=>{const db=getDb();res.status(201).json(await freezeReport(db,await metricsAccess(db,req),req.params.id,req.body));}));
router.get('/coverage',handle(async(req,res)=>{const db=getDb(),access=await metricsAccess(db,req),scope=await resolveScope(db,access,queryScope(req.query));res.json(await getMetricsCoverage(db,access.tenantId,scope.project_id==null?undefined:[scope.project_id]));}));
router.get('/backfills',handle(async(req,res)=>{const db=getDb(),access=await metricsAccess(db,req);res.json(await getMetricsCoverage(db,access.tenantId,access.projectId==null?undefined:[access.projectId]));}));
router.post('/backfills',handle(async(req,res)=>{
  const db=getDb(),access=await metricsAccess(db,req);
  if(access.projectId!=null)throw new MetricsError('forbidden','Backfill is tenant-wide operator work.',403);
  const input=z.object({source:z.string().optional(),batch_size:z.number().int().min(1).max(10000).optional()}).strict().parse(req.body);
  if(input.source&&!METRICS_BACKFILL_SOURCES.includes(input.source as any))throw new MetricsError('invalid_definition','Unknown backfill source.');
  res.json(await backfillMetrics(db,{tenantId:access.tenantId,source:input.source as any,batchSize:input.batch_size}));
}));
router.get('/settings',handle(async(req,res)=>{const db=getDb(),access=await metricsAccess(db,req);res.json(await getMetricsSettings(db,access.tenantId));}));
router.put('/settings',handle(async(req,res)=>{const db=getDb();res.json(await updateMetricsSettings(db,await metricsAccess(db,req),req.body));}));
router.post('/export',handle(async(req,res)=>{const db=getDb();res.json(await exportMetrics(db,await metricsAccess(db,req),req.body));}));
router.post('/import',handle(async(req,res)=>{const db=getDb();res.status(201).json(await importMetrics(db,await metricsAccess(db,req),req.body));}));
// Keep pool waits and metadata work inside the dashboard's HTTP budget.
// Already committed jobs remain durable when a viewer navigates away.
async function handleBatch(req:Request,res:Response) {
  const controller=new AbortController();
  const abort=()=>controller.abort();
  res.once('close',abort);
  const timer=req.body?.dashboard?setTimeout(()=>{
    if(!controller.signal.aborted){
      abort();
      res.status(503).json({code:'dashboard_timeout',error:'Dashboard request timed out. Please retry.'});
    }
  },3000):undefined;
  try {
    const db=getDb(),access=await metricsAccess(db,req);
    if(controller.signal.aborted)return;
    const result=await queryMetricsBatch(db,access,req.body,controller.signal);
    if(!controller.signal.aborted)res.json(result);
  }catch(error){
    if(controller.signal.aborted)return;
    if(req.body?.dashboard && ['57014','55P03'].includes((error as {code?:string}).code??'')){
      res.status(503).json({code:'dashboard_timeout',error:'Dashboard request timed out. Please retry.'});
      return;
    }
    throw error;
  }finally{
    clearTimeout(timer);
    res.off('close',abort);
  }
}
export default router;
