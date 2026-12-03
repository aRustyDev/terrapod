const fs = require('node:fs');
const file = 'build/web/next.config.js';
const config = fs.readFileSync(file, 'utf8');
const marker = "  output: 'standalone',";
if (!config.includes(marker)) throw new Error('upstream standalone setting changed');
fs.writeFileSync(file, config.replace(marker, ''));
// The upstream hook starts a Node HTTP metrics listener and reads process CPU
// counters, neither available in workerd. Keep application routes unchanged.
const instrumentation = 'build/web/src/instrumentation.ts';
if (!fs.readFileSync(instrumentation, 'utf8').includes('startMetricsServer')) {
  throw new Error('upstream instrumentation changed');
}
fs.writeFileSync(instrumentation, 'export async function register() {}\n');
