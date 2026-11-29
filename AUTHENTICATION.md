# Authentication

| Mode | Configuration |
| --- | --- |
| Bearer only | `MCP_AUTH_MODE=bearer` and private `MCP_STATE` |
| OAuth only | `MCP_AUTH_MODE=oauth` and the registered OAuth settings |
| Both | `MCP_AUTH_MODE=both`, registered OAuth settings and private state |
| Legacy inference | `auto` preserves existing `MCP_ENABLE_BEARER` and legacy refresh configuration |

API keys are random opaque tokens. Use `Authorization: Bearer <token>` or `X-API-Key: <token>` for a static token, one header per request. Run `autowhat token create files:read 3600`, `token list`, `token rotate ID 3600`, or `token revoke ID` from the private configuration directory. Scopes are `files:read`, `files:write`, `whatsapp:read` and `whatsapp:draft`. Project-enabled deployments retain the existing read-only legacy workspace role for static keys. WhatsApp scopes require independently enabled worker access.

OAuth uses PKCE S256, one-use codes, exact redirect matching, an HTTPS issuer and resource binding to `/mcp`. Opaque access tokens expire in five minutes. Refresh grants rotate, reject replay, and time out after 30 days. Register a primary client and optional extra clients with `MCP_OAUTH_CLIENTS`. There is no dynamic registration, remote client metadata fetching or token passthrough. Delegated OAuth users cannot obtain the WhatsApp scopes.

## Clients

- **ChatGPT**. Use the custom plugin or connector flow and choose predefined OAuth credentials when offered. Use the exact callback provided by the client. The prior deployment used OAuth, but the current candidate was not exercised in the ChatGPT UI. [Official authentication guide](https://developers.openai.com/plugins/build/auth)
- **Claude**. In a remote custom connector choose your own OAuth client and register the callback required by your Claude environment. Use fixed headers only where the client documents them. This candidate has no Claude UI verification. [Official custom connector guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- **Codex**. For HTTP, set `url = "https://mcp.example.com/mcp"` and `bearer_token_env_var = "AUTOWHAT_TOKEN"` under `[mcp_servers.autowhat]`. For local stdio use `command = "autowhat"` and `args = ["stdio"]`, with `AUTOWHAT_STDIO_TOKEN` available to the subprocess and the intended configuration directory selected. Live Codex client verification remains pending. [Official Codex MCP docs](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
- **Custom clients**. Send JSON-RPC to `/mcp` with `Content-Type: application/json`. Legacy stateless initialization and the modern `server/discover` protocol route share the same tool gate. The local stdio CLI uses the legacy initialization shape and exposes standalone workspace files only. Authentication is required even for discovery.
