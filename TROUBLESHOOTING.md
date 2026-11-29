# Troubleshooting

- **MCP returns 401**. Check token expiry, header syntax and whether the deployment enabled the intended auth mode. For OAuth, confirm public discovery responses and exact callback, issuer and resource values.
- **Tool is missing or denied**. Run authenticated tool discovery and verify feature switches, OAuth scopes, and project roles. Restart after changing worker socket configuration.
- **WhatsApp worker unavailable**. Check Unix socket ownership and mode, directory traversal permissions and container group membership. The operator port is separate from the MCP port.
- **Chromium cannot start**. Verify the system browser and sandbox support under the worker user. Stop the worker before troubleshooting its private browser profile. Keep browser logs, QR data and profile contents private.
- **Port 2211 collision**. Set `MCP_PREVIEW_PUBLISHED_PORT` to an unused loopback port. Apps still listen on 2211 inside the isolated runner.
- **Send outcome uncertain**. Check the linked WhatsApp account before queueing a replacement draft.
