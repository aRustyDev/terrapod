export function managedRunStatus(run: { status: string; configure_status?: string | null }): string {
  if (["queued", "running", "stopping"].includes(run.configure_status ?? "")) return "configuring";
  if (run.configure_status === "failed") return "failed";
  if (run.configure_status === "cancelled") return "cancelled";
  return run.status;
}
