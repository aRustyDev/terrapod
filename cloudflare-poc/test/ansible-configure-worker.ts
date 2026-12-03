import { resolveSecretDelivery } from '../src/secret-delivery';

// Test-only endpoint. A real configure scheduler must provide its own trusted selector.
export async function configureDelivery(env: Parameters<typeof resolveSecretDelivery>[0], input: {
  workspace: string; run: string; version: string; digest: string; leaseHash: string; nonce: string;
}): Promise<Response> {
  return resolveSecretDelivery(env, {
    sql: `SELECT workspace_id, run_id, phase, attempt_nonce, fence, secret_version, delivery, ciphertext_sha256
      FROM configure_fixture_attempts WHERE workspace_id = ? AND run_id = ? AND secret_version = ?
      AND ciphertext_sha256 = ? AND lease_hash = ? AND attempt_nonce = ? AND phase = 'configure'
      AND delivery = 'configure-credentials' AND expires_at > unixepoch() AND active = 1`,
    bindings: [input.workspace, input.run, input.version, input.digest, input.leaseHash, input.nonce],
  });
}
