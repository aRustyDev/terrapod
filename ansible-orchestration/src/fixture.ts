import { timingSafeEqual } from "node:crypto";
import { HttpError, type JobSelectors, type PinnedJob } from "./contracts";
import type { Runner } from "./runner";

interface FixtureCredentials {
  users: Record<string, string>;
  runners: (Runner & { token: string })[];
}

export const fixtureCommit = "9f90abaad84d50556ee3bcd705eb9569439b5f35";

export function parseFixture(value: string | undefined): FixtureCredentials {
  if (!value) throw new HttpError(503, "Fixture credentials unavailable");
  return JSON.parse(value) as FixtureCredentials;
}

async function matches(request: Request, credentials: [string, string][]) {
  const header = request.headers.get("Authorization") ?? "";
  if (!header.startsWith("Bearer ") || header.length > 256) throw new HttpError(401, "Authentication required");
  const digest = (text: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const token = await digest(header.slice(7));
  const candidates = await Promise.all(credentials.map(async ([id, secret]) => ({
    id, matches: typeof secret === "string" && secret.length >= 32 && timingSafeEqual(new Uint8Array(token), new Uint8Array(await digest(secret))),
  })));
  const match = candidates.find(entry => entry.matches);
  if (!match) throw new HttpError(401, "Authentication required");
  return match.id;
}

export function fixtureUser(request: Request, config: FixtureCredentials) {
  return matches(request, Object.entries(config.users));
}

export async function fixtureRunner(request: Request, config: FixtureCredentials): Promise<Runner> {
  const id = await matches(request, config.runners.map(runner => [runner.id, runner.token]));
  return config.runners.find(runner => runner.id === id)!;
}

export async function resolveFixture(_actor: string, input: JobSelectors): Promise<Omit<PinnedJob, "answers">> {
  if (input.workspace !== "fixture-workspace" || input.project !== "fixture-project" ||
      !["main", fixtureCommit].includes(input.revision) || input.playbook !== "site.yml" ||
      input.inventory !== "fixture-inventory" || input.image !== "fixture-ee" || input.pool !== "fixture-pool" ||
      input.credentials.some(credential => credential !== "fixture-credential")) {
    throw new HttpError(422, "A launch input is unavailable to this workspace");
  }
  return {
    project: input.project, commit: fixtureCommit, source: "fixtures/project/" + fixtureCommit, playbook: input.playbook,
    inventory: { id: input.inventory, version: "fixture-v1", digest: "sha256:" + "b".repeat(64) },
    image: "registry.example/fixture/ansible@sha256:" + "a".repeat(64), pool: input.pool,
    credentials: input.credentials.map(id => ({ id, version: "fixture-v1" })),
  };
}
