// A transient read failure cannot establish divergence; retry only the
// observation. Unexpected errors and authorization failures fail closed.
export async function observeDivergedRun(read, parse) {
  let response;
  try {
    response = await read();
  } catch (error) {
    if (["TimeoutError", "AbortError"].includes(error?.name) ||
        (error instanceof TypeError && error.message === "fetch failed")) return null;
    throw error;
  }
  if ([429, 502, 503, 504].includes(response.status)) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const item = await parse(response);
  return item.attributes.status === "state_diverged" ? item : null;
}
