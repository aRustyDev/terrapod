/** Deterministic, offline fixture only; this never calls a model or reads secrets. */
export type FixtureAiMode = "ready" | "unavailable" | "failure";
export interface FixtureAiInput {
  enabled: boolean;
  mode: FixtureAiMode;
  runId: string;
  plan: unknown;
  timestamp: string;
}
export type PlanAction = "create" | "update" | "delete" | "read" | "no-op";
export function fixturePlanShape(plan: unknown): {
  actions: Record<PlanAction, number>;
} {
  const actions: Record<PlanAction, number> = {
    create: 0,
    update: 0,
    delete: 0,
    read: 0,
    "no-op": 0,
  };
  if (
    typeof plan !== "object" ||
    plan === null ||
    !Array.isArray((plan as { resource_changes?: unknown }).resource_changes)
  )
    return { actions };
  for (const resource of (
    plan as { resource_changes: unknown[] }
  ).resource_changes.slice(0, 10000)) {
    if (typeof resource !== "object" || resource === null) continue;
    const change = (resource as { change?: unknown }).change;
    if (typeof change !== "object" || change === null) continue;
    const values = (change as { actions?: unknown }).actions;
    if (!Array.isArray(values)) continue;
    for (const action of values)
      if (typeof action === "string" && Object.hasOwn(actions, action))
        actions[action as PlanAction]++;
  }
  return { actions };
}
export function fixturePlanSummary(input: FixtureAiInput): Response {
  if (input.enabled !== true || input.mode === "unavailable")
    return new Response(null, { status: 404 });
  if (
    !["ready", "failure"].includes(input.mode) ||
    !/^run-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
      input.runId,
    ) ||
    !Number.isFinite(Date.parse(input.timestamp))
  )
    return new Response(null, { status: 422 });
  const timestamp = new Date(input.timestamp).toISOString();
  const shape = fixturePlanShape(input.plan);
  const failed = input.mode === "failure";
  const uuid = input.runId.slice(4);
  const description = failed
    ? ""
    : `Fixture summary: ${shape.actions.create} create, ${shape.actions.update} update, ${shape.actions.delete} delete actions.`;
  return Response.json(
    {
      data: {
        id: `plan-summary-${uuid}`,
        type: "plan-summaries",
        attributes: {
          kind: "plan_summary",
          status: failed ? "errored" : "ready",
          description,
          "risk-level": shape.actions.delete ? "medium" : "low",
          "risk-factors": [],
          model: "fixture/offline",
          "input-tokens": 0,
          "output-tokens": 0,
          "error-message": failed ? "Fixture summary unavailable" : "",
          "created-at": timestamp,
          "updated-at": timestamp,
        },
        relationships: {
          plan: { data: { id: `plan-${uuid}`, type: "plans" } },
          run: { data: { id: input.runId, type: "runs" } },
        },
      },
    },
    {
      headers: {
        "content-type": "application/vnd.api+json",
        "cache-control": "no-store",
      },
    },
  );
}
