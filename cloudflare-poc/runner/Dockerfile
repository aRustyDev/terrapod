FROM ghcr.io/opentofu/opentofu:1.12.4-minimal@sha256:9433e6988b3951309fe14c6924af5092b1ad6befbcf8736ee34979432df87ea7 AS opentofu

FROM node:24-alpine
RUN apk add --no-cache python3
WORKDIR /app
COPY --from=opentofu /usr/local/bin/tofu /usr/local/bin/tofu
COPY once.mjs /app/once.mjs
COPY configuration.mjs /app/configuration.mjs
COPY extract.py /app/extract.py
ENV TP_TOFU_BIN=/usr/local/bin/tofu
USER node
ENTRYPOINT ["node", "/app/once.mjs"]
