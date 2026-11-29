FROM node:26-bookworm-slim AS base
WORKDIR /app
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*
COPY package.json ./
COPY src/ ./src/

FROM node:26-bookworm-slim AS launcher-build
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*
COPY runner/launch.c /tmp/launch.c
RUN gcc -O2 -Wall -Wextra -Werror -o /workspace-launch /tmp/launch.c

FROM base AS execution
COPY --from=launcher-build /workspace-launch /usr/local/bin/workspace-launch
RUN install -d /ipc/control /ipc/relay
CMD ["node", "src/runner.js"]

FROM base AS dependency-broker
RUN install -d -m 0700 -o node -g node /ipc/dependencies
USER node
CMD ["node", "src/dependency-broker.js"]

FROM base AS server-runtime
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

FROM server-runtime AS relay
USER node
CMD ["node", "src/relay.js"]

FROM server-runtime AS mcp
RUN install -d -m 0700 -o node -g node /data/files /data/files/auth /data/files/workspace
COPY ops/token.mjs ./ops/token.mjs
USER node
EXPOSE 2122
CMD ["node", "src/server.js"]
