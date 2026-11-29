# Installation

Use Linux with Node.js 24. On Raspberry Pi use a 64-bit OS and a maintained system Chromium for the optional worker. The core service has no production npm dependencies.

```bash
npm ci --ignore-scripts
node bin/autowhat.js init
node bin/autowhat.js token create files:read 3600
node bin/autowhat.js start
```

Store the emitted token privately. Pass `--workspace /absolute/path` to select a directory you trust. Without a path, the first setup creates a private `workspace/`. If that name is already taken, setup creates a new `workspace-<UTC date and time>/` directory instead. The selection is recorded as `MCP_WORKSPACE_HOST` in `.env`. Repeating setup reuses the configured directory. Existing settings and files are preserved. A native deployment can still use the legacy `MCP_DATA` override. Choose a workspace separate from the repository root and private state. Run `autowhat doctor` to view enabled capabilities and `autowhat status` for readiness. Use systemd or Docker for process supervision.

## Package candidate

```bash
npm pack --ignore-scripts
npm install -g ./autowhat-0.1.0.tgz
autowhat version
```

A local tarball also works via `npm exec --package ./autowhat-0.1.0.tgz -- autowhat version`. A future registry install would use `npm install -g autowhat` or `npx autowhat` after release. Clone the owner-approved Git repository or download its release archive when available.

## Docker and HTTPS

`docker compose -f compose.production.yaml up --build --wait` starts only the control plane with a loopback binding, persistent private state, and a Docker-managed workspace. To use the workspace selected in `.env`, run `docker compose -f compose.production.yaml -f compose.workspace.yaml up --build --wait`. The development Compose file uses that same host path automatically. Ensure the workspace is readable and writable by the container user before startup. Set `MCP_AUTH_MODE=bearer` or configure OAuth first. For a container-managed token, run `docker compose -f compose.production.yaml exec -T mcp node ops/token.mjs create files:read 3600`. Start the existing development stack with `-f compose.yaml` when you need execution isolation. Set a distinct `MCP_PREVIEW_PUBLISHED_PORT` if the host port is in use.

Reverse-proxy `/mcp`, `/.well-known/*`, `/oauth/*` and, where applicable, `/approvals/*` through HTTPS. Preserve the public Host and Authorization headers, set the OAuth issuer to the exact HTTPS origin, and keep proxy token and query-string logging disabled. OAuth discovery must be accessible to the client. Keep raw listeners loopback or firewall-restricted.

## Experimental WhatsApp worker

Use a disposable test account only after reviewing the [release report](OPEN_SOURCE_RELEASE_REPORT.md) for browser and account limitations. Install the worker separately with `npm --prefix integrations/whatsapp ci --ignore-scripts --omit=optional` and specify a maintained system Chromium in `WA_CHROMIUM`. Keep Chromium sandboxing enabled.

Configure `WA_EXPERIMENTAL_ACK=1`, an independent `WA_OPERATOR_KEY` generated with `openssl rand -hex 32`, a private absolute `WA_STATE` outside the MCP workspace, and an absolute `WA_SOCKET` in a worker-owned directory. The default operator HTTP port is 32111. Set `WA_RETAIN_INBOX=1` only if receiving message text into a short-lived in-memory buffer is authorized. Start with `node --env-file=/path/to/private-worker.env integrations/whatsapp/server.mjs`, then access the loopback operator UI locally or over SSH forwarding. Never expose the control UI publicly. Protect or exclude backups of `WA_STATE` like account credentials.

Point `MCP_WHATSAPP_SOCKET` at the worker socket. For containerized MCP with a host worker, add `-f compose.whatsapp.yaml` and set `WA_SOCKET_HOST_DIR` and `WA_SOCKET_GID`; a group-readable/traversable socket directory whose group matches the socket is required. The worker UI and browser profile stay on the host.

## Smoke tests

Run `npm test` for the OAuth inventory and authorization matrix and `npm run smoke` for the disposable core, project runner and WhatsApp bridge. The core smoke executes every advertised core file tool. The development smoke exercises OAuth consent and the runner lifecycle. The bridge smoke checks draft authorization and rejection without sending a message. Project and npm behavior is also covered in the test suite.

After installing the worker dependencies, run `WA_CHROMIUM=/path/to/chromium npm run smoke:browser`. It opens a local test page with sandboxing enabled. These checks do not require a real WhatsApp account.
