# OCI upstream authentication

OCI mirrors are off unless their registry origin is listed in `OCI_UPSTREAMS` and the network transport permits the origin through `UPSTREAMS`. To bind the optional `OCI_UPSTREAM_AUTH` secret at deployment time, set `TP_REGISTRY_OCI_AUTH_ENABLED=true` in the build configuration and provision the secret through the deployment's secret mechanism. The secret is a JSON object keyed by exact registry origin. For example, the structure is:

```json
{
  "https://registry.example": {
    "username": "REGISTRY_USERNAME",
    "password": "REGISTRY_PASSWORD",
    "realms": {
      "https://auth.example/token": {
        "service": "registry.example",
        "username": "TOKEN_SERVICE_USERNAME",
        "password": "TOKEN_SERVICE_PASSWORD"
      }
    },
    "redirectOrigins": ["https://cdn.example"]
  }
}
```

Registry credentials are used only in response to a Basic challenge from that registry. A Bearer challenge is accepted only when its exact HTTPS realm URL is listed in that registry's `realms`; a `service` value is required and must exactly match the challenge. Omit realm username and password for an anonymous token service. Realm credentials are separate from registry credentials, and token requests are scoped to pulling the requested repository. Both realm and redirect origins must also be explicitly listed in `UPSTREAMS`. Approved redirects receive no registry or token-service credentials; token-service redirects are rejected. `CACHE_ONLY` still blocks every upstream request. Keep real secret values out of checked-in configuration and logs.
