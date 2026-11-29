# Architecture

The MCP control plane uses Node.js 24, built-in HTTP and SQLite. Opaque OAuth and API credentials are stored as hashes in private state, separate from workspace source. Tool boundaries validate typed arguments and scopes. The project layer adds roles, browser approvals, snapshots and audit records.

```text
MCP client → Streamable HTTP /mcp → authentication → tool authorization
                                              ├─ workspace / project state
                                              ├─ Unix socket → isolated runner → optional HTTP relay
                                              └─ Unix socket → opt-in WhatsApp worker
local operator → loopback WhatsApp UI → review, pairing, approval
```

The execution runner uses a sanitized source export, network isolation and a resource-limited, unprivileged child launcher. The optional npm provisioner is a separate process. Core-only Compose omits both execution and WhatsApp.

The WhatsApp worker keeps a single Chromium session. An operator explicitly connects, handles pairing in a private UI and reviews drafts there. The browser profile persists in `WA_STATE`. Drafts and subscribed incoming messages are memory-only, bounded and expire after ten minutes. Drafts are never replayed after a restart. Use a dedicated worker user and keep its profile out of the MCP workspace. A recovery restart does not automatically send or pair. Chromium is outside the isolated MCP runner because WhatsApp requires network access.
