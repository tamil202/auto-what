# Auto-What security review

This review covered configuration, authentication, MCP dispatch, filesystem and project permissions, the execution runner, dependency provisioning, the optional WhatsApp bridge, package contents, and deployment manifests. Checks ran against disposable fixtures.

## Findings addressed

| Area | Finding | Fix |
| --- | --- | --- |
| Project isolation | Overlapping project storage and the default workspace could make named project files visible through default workspace tools. Private state inside project storage would also erode the boundary. | Startup rejects overlapping paths in either direction, including paths that resolve through symlinked parents. |
| WhatsApp lifecycle | A stale QR encoding failure could retire a client after the session had become ready. | Only an error from the current QR generation can retire the active client. |
| Configuration | Runner and WhatsApp integrations could be configured with the same socket path. | Startup rejects that configuration. |
| Secret handling | The operator key name was missing from the shared secret patterns. | Recognizable operator-key assignments are included in the existing file and output checks. |

## What the controls cover

- Bearer and OAuth tokens are scoped. Projects independently enforce roles; supported operations have per-project execution locks. Review key issuance and approvals alongside connector permissions.
- The workspace uses relative, symlink-resistant filesystem operations. Keep workspace, project storage and private state on separate paths and avoid host bind mounts that alias one another.
- The runner has no network interface beyond loopback in its deployed configuration. Its process launcher uses resource controls and a fixed environment. The core container does not mount the Docker socket. Registry lookups target the configured public registry path rather than a tool-supplied origin.
- The experimental WhatsApp integration uses a private socket and a loopback operator UI. MCP drafts require an operator decision, and inbox retention is opt-in. Treat inbox messages, workspace files and tool output as untrusted.
- Secret pattern matching is a secondary safeguard. Keep real credentials and private session data outside all accessible workspace directories. Release validation uses an npm archive allowlist.

## Remaining risk and next work

| Priority | Open issue or coverage gap |
| --- | --- |
| Release gate | The worker remains experimental and disabled by default. Verify real pairing and authorized send/receive with a disposable account before treating this integration as production-ready. |
| High | Track remaining Debian base advisories and retain fresh image scans for each published architecture. Run specialized static analysis and an independent scoped security assessment before public deployment. |
| High | Validate pairing, session cleanup, and authorized send/receive against a disposable account. A separate sandboxed Chromium local-page smoke passed. No external messages were sent in this review. |
| Medium | Exercise sustained-load, shutdown, and recovery scenarios on representative hardware. Current request cancellation stops output delivery but does not roll back an already-started mutation. |
| Medium | Verify remote clients and connector approval behavior over a staging TLS deployment. Review proxy access and rate limiting, especially where many authenticated requests share one upstream address. |

The checkout had no reachable Git commits. The source scan provides no evidence about unavailable Git history. No general guarantee of exploit resistance follows from passing tests or dependency scans.

Reference: [OWASP MCP Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet.html).

## Checks run

| Check | Result |
| --- | --- |
| ESLint and Node regression suite | Passed, seven test files. |
| C launcher warning and syntax check | Passed with compiler warnings treated as errors. |
| npm package allowlist, isolated installs and authenticated stdio | Passed. |
| Source secret scan | No candidate files reported. |
| Compose manifest checks and isolated core Docker smoke | Passed. |
| WhatsApp bridge smoke | Passed for authentication, scopes, draft review and rejection. Chromium and external messages were outside the fixture. |
| Core npm audit | Zero advisories reported. |
| Optional WhatsApp npm audit | Zero advisories after the Puppeteer, ZIP stream and glob updates. |

## Extended verification

The expanded smoke suite uses disposable Compose services and ephemeral ports. It runs all seven core workspace tools, validates OAuth discovery and consent for the isolated development stack, exercises the runner lifecycle and tests the WhatsApp bridge without sending messages. The OAuth suite verifies unauthenticated rejection across the discovered tool inventory and checks single-scope tools with a read-only grant.

A 12,000-request authenticated tool discovery test used four concurrent clients and the Compose Node heap options. It completed in 48.1 seconds with zero HTTP failures and 26.0 ms p95 latency. RSS rose from 60.2 MiB to 88.6 MiB and stayed at 88.6 MiB during a 15-second idle period. This run does not establish multi-hour behavior or runner workload limits.

Trivy scanned the pre-hardening image and reported 39 high-or-critical Debian package entries and six high entries in bundled npm. The build now applies Debian package updates and removes unused npm from the core and relay images. The runner and dependency broker retain npm for their configured tool workflows. The scan is package-level evidence, independent of npm audit.

The rebuilt ARM64 core image had zero high-or-critical language-package findings and 34 Debian findings (one critical and 33 high). The scanner listed no fixed Debian version for any of the remaining entries. Container release still needs an explicit assessment of package applicability or a separately tested alternative base.
