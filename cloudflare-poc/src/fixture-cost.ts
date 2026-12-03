/** Deterministic offline cost fixtures. No state, pricesheet, or provider is accessed here. */
export interface CostRange { min: number; max: number }
export interface CostItem {
  address: string;
  type: string;
  name: string;
  change: 'add' | 'remove' | 'noop';
  monthly: CostRange | null;
}
export interface StateFixture { id: string; serial: number; createdAt: string; items: CostItem[] }
export interface RunFixture { previous: CostRange; items: CostItem[] }

function checked(range: CostRange): CostRange {
  if (!Number.isFinite(range.min) || !Number.isFinite(range.max) || range.min > range.max) throw new Error('Invalid fixture cost range');
  return {min:range.min,max:range.max};
}
function attributes(items: CostItem[], previous: CostRange, state: boolean) {
  const before = checked(previous);
  const resources = [], unpriced = [];
  let min = 0, max = 0;
  for (const item of items) {
    const change = state ? 'noop' : item.change;
    if (!item.monthly) { unpriced.push({address:item.address,type:item.type,change}); continue; }
    const monthly = checked(item.monthly);
    if (monthly.min < 0) throw new Error('Invalid fixture resource cost');
    resources.push({address:item.address,type:item.type,name:item.name,change,monthly});
    if (state || change === 'add') { min += monthly.min; max += monthly.max; }
    else if (change === 'remove') { min -= monthly.max; max -= monthly.min; }
  }
  const total = state ? {min,max} : {min:before.min+min,max:before.max+max};
  return {currency:'USD',total,previous:state ? {...total} : before,
    diff:state ? {min:0,max:0} : {min,max},resources,unpriced};
}
function response(data: unknown, status = 200): Response {
  return Response.json(data, {status});
}
function denied(): Response { return response({errors:[{status:'403',title:'Forbidden'}]},403); }

/** Null artifact means the estimate has not been produced or has expired. */
export function fixtureRunCost(runID: string, canReadRun: boolean, artifact: RunFixture | null): Response {
  if (!canReadRun) return denied();
  if (!artifact) return response({errors:[{status:'404',title:'Cost estimate not found'}]},404);
  return response({data:{id:'cost-estimate-'+runID.replace(/^run-/,''),type:'cost-estimates',
    attributes:attributes(artifact.items,artifact.previous,false),relationships:{run:{data:{id:runID,type:'runs'}}}}});
}

/** Null state includes both no state version and a version whose bytes are unavailable. */
export function fixtureWorkspaceCost(workspaceID: string, canReadState: boolean, state: StateFixture | null): Response {
  if (!canReadState) return denied();
  const costs = attributes(state?.items ?? [],{min:0,max:0},true);
  return response({data:{id:'workspace-cost-'+workspaceID.replace(/^ws-/,''),type:'workspace-cost-estimates',
    attributes:{...costs,'state-version':state ? {id:state.id,serial:state.serial,'created-at':state.createdAt} : null},
    relationships:{workspace:{data:{id:workspaceID,type:'workspaces'}}}}});
}
