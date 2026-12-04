import { bindings, defineConfig, defineContainer, exports } from 'cf/config';

export default defineConfig(() => {
  const name = process.env.TP_REGISTRY_RUNNER_FIXTURE ?? '';
  const registry = process.env.TP_REGISTRY_RUNNER_ORIGIN ?? '';
  if (!/^terrapod-registry-runner-[a-f0-9]{12,20}$/.test(name)) {
    throw new Error('TP_REGISTRY_RUNNER_FIXTURE must name a dedicated runner fixture');
  }
  if (!/^https:\/\/terrapod-registry-[a-f0-9]{12,20}\.[a-z0-9-]+\.workers\.dev$/.test(registry)) {
    throw new Error('TP_REGISTRY_RUNNER_ORIGIN must point at a dedicated registry fixture');
  }
  const reference = process.env.TP_REGISTRY_RUNNER_IMAGE;
  if (reference && !new RegExp(`^registry\\.cloudflare\\.com/[a-f0-9]{32}/${name}@sha256:[a-f0-9]{64}$`).test(reference)) {
    throw new Error('TP_REGISTRY_RUNNER_IMAGE must be a digest in the dedicated fixture repository');
  }
  const image = reference ? { reference } : { dockerfile: './Dockerfile' };
  const runner = defineContainer({ name, image, instanceType: 'basic', maxInstances: 1 });
  return {
    containers: [runner],
    worker: {
      name, entrypoint: './worker.ts', compatibilityDate: '2026-12-03',
      compatibilityFlags: ['nodejs_compat'], workersDev: true, previewUrls: false,
      observability: { enabled: true, redactQueryString: true, traces: { enabled: true } },
      exports: { RunnerContainer: exports.durableObject({ storage: 'sqlite', container: runner }) },
      env: {
        RUNNER: bindings.durableObject({ worker: name, exportName: 'RunnerContainer' }),
        REGISTRY: bindings.worker({ worker: new URL(registry).hostname.split('.')[0] }),
        REGISTRY_ORIGIN: bindings.text(registry),
        REGISTRY_READER: bindings.secret(),
        RUNNER_CHECK_KEY: bindings.secret(),
      },
    },
  };
});
