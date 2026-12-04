import { runCheck, type CheckEnv } from '../runner-fixture/check';

export default {
  fetch(request: Request, env: CheckEnv & { TEST_UPSTREAM: Fetcher }) {
    return runCheck(request, env, async stream => {
      const body = new Uint8Array(await stream.arrayBuffer());
      const end = body.indexOf(10);
      const decoder = new TextDecoder();
      const prefix = JSON.parse(decoder.decode(body.subarray(0, end)));
      return Response.json({ prefix, bytes: decoder.decode(body.subarray(end + 1)), authorization: stream.headers.get('authorization') });
    }, (url, init) => env.TEST_UPSTREAM.fetch(new Request(url, init)));
  },
};
