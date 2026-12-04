FROM node:24-bookworm-slim AS node
FROM python:3.14-slim-bookworm AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client libstdc++6 && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir ansible-core==2.22.0
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY runner.mjs /usr/local/lib/terrapod-configure-runner/runner.mjs
ENTRYPOINT ["node", "/usr/local/lib/terrapod-configure-runner/runner.mjs"]

FROM python:3.14-slim-bookworm AS isolation-build
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev
COPY no-dump.c /tmp/no-dump.c
RUN cc -O2 -Wall -Wextra -Werror -fPIC -shared -o /tmp/no-dump.so /tmp/no-dump.c

FROM runtime AS kubernetes
COPY --from=isolation-build /tmp/no-dump.so /usr/local/lib/terrapod-configure-runner/no-dump.so
RUN groupadd --gid 1000 runner && useradd --uid 1000 --gid 1000 --create-home runner
ENV LD_PRELOAD=/usr/local/lib/terrapod-configure-runner/no-dump.so \
    NODE_OPTIONS=--use-openssl-ca \
    TP_CONFIGURE_LISTENER_JOB=1
ENTRYPOINT ["node", "--disable-sigusr1", "/usr/local/lib/terrapod-configure-runner/runner.mjs"]
USER 1000:1000

FROM runtime AS hosted
ENV TP_ANSIBLE_UNPRIVILEGED=1
