# Release checklist

| Priority | Work | Acceptance criteria |
| --- | --- | --- |
| P0 | Authentication and isolation | Startup requires authentication. OAuth codes and grants are bound to a registered client. Scoped Bearer tokens expire and can be revoked. Default deployment omits the execution runner. |
| P0 | MCP transport | Exercise initialization, notification acknowledgement, discovery, calls, bad requests, auth challenges and shutdown. Report the exact tested revisions. |
| P1 | Operational safeguards | Bound HTTP work and body size. Record request IDs and outcomes without request contents. Keep approval, project and runner safeguards. |
| P1 | Packaging | Verify source installation, Compose validation, isolated smoke tests, and distributor-neutral examples. Preserve the existing local tunnel configuration. |
| P1 | Supply chain | Test clean installation and dependency audit. Scan source, history and images where available. Review license rights and workflow pins. |
| P2 | Performance and clients | Compare identical workloads and document client-specific configuration with official sources. Record live client and sustained-load gaps. |

Before release, review the [security audit](../OPEN_SOURCE_RELEASE_REPORT.md), verify publisher rights and licensing, run CI and image scans, and verify the intended clients on a disposable TLS deployment. Publish only after explicit approval.
