/** Offline contract fixtures. These functions never contact a pricing or model service. */
export interface FixtureCostItem {
    address: string;
    type: string;
    name: string;
    change: 'add' | 'remove' | 'noop';
    monthly: number | null;
}
export function fixtureCostEstimate(runID: string, previous: number, items: FixtureCostItem[]) {
    if (!Number.isFinite(previous) || items.some(i => i.monthly !== null && (!Number.isFinite(i.monthly) || i.monthly < 0)))
        throw new Error('Invalid fixture cost');
    const resources = items.filter(i => i.monthly !== null).map(i => ({ ...i, monthly: { min: i.monthly, max: i.monthly } }));
    const unpriced = items.filter(i => i.monthly === null).map(({ address, type, change }) => ({ address, type, change }));
    const delta = items.reduce((n, i) => n + (i.monthly ?? 0) * (i.change === 'add' ? 1 : i.change === 'remove' ? -1 : 0), 0);
    const range = (n: number) => ({ min: n, max: n });
    return { data: { id: 'cost-estimate-' + runID.replace(/^run-/, ''), type: 'cost-estimates', attributes: { currency: 'USD', total: range(previous + delta), previous: range(previous), diff: range(delta), resources, unpriced }, relationships: { run: { data: { id: runID, type: 'runs' } } } } };
}
export function fixturePlanSummary(runID: string, fixture: {
    description: string;
    riskLevel: 'low' | 'medium' | 'high';
    model: string;
    createdAt: string;
} | null) {
    if (!fixture)
        return null;
    const id = runID.replace(/^run-/, '');
    return { data: { id: 'plan-summary-' + id, type: 'plan-summaries', attributes: { kind: 'plan_summary', status: 'ready', description: fixture.description, 'risk-level': fixture.riskLevel, 'risk-factors': [], model: fixture.model, 'input-tokens': 0, 'output-tokens': 0, 'error-message': '', 'created-at': fixture.createdAt, 'updated-at': fixture.createdAt }, relationships: { plan: { data: { id: 'plan-' + id, type: 'plans' } }, run: { data: { id: runID, type: 'runs' } } } } };
}
