// Diagnostics expose only fixed labels and bounded numeric data, never raw
// headers, response bodies, URLs, origins, request paths or credentials.
export type UpstreamStage = 'tag' | 'manifest' | 'blob' | 'token';
const mediaTypes: Record<string,string> = {
  'application/vnd.oci.image.manifest.v1+json': 'oci-image',
  'application/vnd.oci.image.index.v1+json': 'oci-index',
  'application/vnd.docker.distribution.manifest.v2+json': 'docker-image',
  'application/vnd.docker.distribution.manifest.list.v2+json': 'docker-index',
  'application/json': 'json', 'text/html': 'html', 'text/plain': 'text',
};
export class UpstreamResponseError extends Error {
  readonly detail: {stage:UpstreamStage; upstream_status:number; media_type:string; retry_after_seconds?:number};
  constructor(stage: UpstreamStage, response: Response) {
    super('upstream request failed or returned an unsupported media type');
    const raw = response.headers.get('content-type');
    const media = raw?.split(';',1)[0].trim().toLowerCase();
    const retry = response.headers.get('retry-after')?.trim();
    this.detail = {stage, upstream_status:response.status, media_type:raw ? (media && Object.hasOwn(mediaTypes,media) ? mediaTypes[media] : 'other') : 'missing'};
    if (retry && /^\d{1,5}$/.test(retry) && Number(retry) <= 86400) this.detail.retry_after_seconds = Number(retry);
  }
}
export async function rejectUpstream(stage: UpstreamStage, response: Response): Promise<never> {
  const error = new UpstreamResponseError(stage,response);
  await response.body?.cancel().catch(() => {});
  throw error;
}
