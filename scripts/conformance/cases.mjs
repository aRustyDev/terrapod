import { cases as workspace } from './workspace-cases.mjs';
import { cases as bff, capabilityCases as bffCapabilities } from './bff-cases.mjs';
import { cases as listener, capabilityCases as listenerCapabilities } from './listener-cases.mjs';
import { cases as runs } from './run-cases.mjs';
import { cases as tofu } from './tofu-cases.mjs';

export const cases = [...workspace, ...bff, ...listener, ...runs, ...tofu, ...bffCapabilities, ...listenerCapabilities];

if (process.env.TERRAPOD_BROWSER_BUILD) {
  const { cases: browser } = await import('./browser-cases.mjs');
  cases.push(...browser);
}
