FROM node:24-bookworm-slim AS node
FROM python:3.14-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client libstdc++6 && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir ansible-core==2.22.0
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY runner.mjs /usr/local/lib/terrapod-configure-runner/runner.mjs
ENV TP_ANSIBLE_UNPRIVILEGED=1
ENTRYPOINT ["node", "/usr/local/lib/terrapod-configure-runner/runner.mjs"]
