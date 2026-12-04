import { setTimeout as delay } from "node:timers/promises";

export function recoveryOperator({ origin, token, scenario, fetchImpl = fetch }) {
  return async (verb, side) => {
    const attempts = verb === "promote" ? 3 : 1;
    for (let attempt = 1; ; attempt++) {
      let status;
      try {
        const response = await fetchImpl(new URL("/" + scenario, origin), {
          method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ verb, ...(side ? { side } : {}) }),
          redirect: "error", signal: AbortSignal.timeout(30_000),
        });
        if (response.ok) return (await response.json()).value;
        status = response.status;
        await response.body?.cancel();
        throw new Error(`${scenario} fixture ${verb} failed with HTTP ${status}`);
      } catch (error) {
        const retryable = status === undefined || status >= 500 || [408, 409, 429].includes(status);
        if (attempt === attempts || !retryable) throw error;
        await delay(250 * attempt);
      }
    }
  };
}
