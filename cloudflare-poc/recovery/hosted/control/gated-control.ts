import control, { StateEvents, WorkspaceLists } from '../../../src/index';
export { StateEvents, WorkspaceLists };

import { targetWritable } from './gate.mjs';
export default { ...control, async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
  if (env.RECOVERY_TARGET_GATE === 'true' && !(await targetWritable(env.DB))) return new Response(null,{status:503});
  return control.fetch!(request,env,ctx) as Promise<Response>;
} };
