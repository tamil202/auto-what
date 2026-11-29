# Auto-What 0.1.0 release-readiness report

**Status: not approved for public release.** The repository contains the core release candidate and a separately enabled experimental WhatsApp worker. No package, image or repository was published, and the live services were left untouched.

## Architecture and audit

The source review covered the HTTP MCP router, protocol negotiation, project and file tools, authentication state, npm and execution IPC, isolated launcher, Compose profiles and maintenance entry points. The original WhatsApp browser app was a separate workspace project. Its pairing and manual-send UI was brought into an optional worker without copying its browser profile, data, configuration, or installed dependencies. See [architecture](ARCHITECTURE.md).

| Finding | Outcome |
| --- | --- |
| Bearer-only core crashed when routing requests with OAuth disabled | Fixed by representing a disabled OAuth provider as absent. |
| Web session could retain up to eight browser clients and had no idle inbox/draft policy | Worker serializes browser startup and sends, and bounds, expires and clears draft/inbox data. |
| Pairing and direct send required only a browser session before this packaging work | Worker API now requires an independent operator key; the UI binds to localhost and checks Host and Origin. |
| MCP-triggered sends need a separate consent boundary | MCP can queue a draft. An authenticated operator must review and approve it. Idempotency covers draft retries and concurrent review; an uncertain send is never replayed automatically. |
| File-write cleanup could mask the original failure | Cleanup now preserves the primary failure. |
| WhatsApp dependencies used vulnerable browser and archive packages | Updated Puppeteer, ZIP stream and glob dependencies. The refreshed lockfile reports zero npm advisories. Keep the worker opt-in until live account workflows are independently verified. |
| File and IPC trust boundaries | Existing directory-relative, symlink-resistant access; fixed runner destinations; bounded commands; no unrestricted shell, sudo, or Docker socket. Local socket directory membership remains a security boundary. |
| Shared single-process state and partial HTTP cancellation | Project locks and replay checks are per instance. Cancellation stops delivery of the response. It does not roll back an in-flight operation. Deploy as a single instance unless state and locking are redesigned. |

Security review used the [OWASP MCP Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet.html) and the [MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization). Review proxy configuration and message privacy independently before handling account data. npm advisory results are a point-in-time assessment.

## Authentication and interoperability

- Static tokens are hash-only in SQLite, scoped, expiring and individually revocable or rotatable. Static credentials accept Bearer or API-key headers. OAuth uses predefined clients, exact callbacks, PKCE, issuer/resource binding, short-lived access tokens and rotating refresh tokens.
- Auth modes are Bearer only, OAuth only, both, and backward-compatible inference. Static workspace access stays limited by the existing legacy project role.
- Existing MCP tool definitions remain available in their configured modes. The WhatsApp worker adds status, draft and opt-in inbox tools. No browser profile, pairing data or raw OAuth credential is forwarded through IPC.
- Streamable HTTP supports the existing stateless initialization and modern discovery paths. Local stdio uses a scoped token and exposes standalone workspace tools. Standalone legacy SSE and automatic OAuth registration are unavailable.
- Custom MCP transport and OAuth lifecycle are covered by tests. The previous live deployment passed an independent OAuth probe. Interactive ChatGPT, Claude and Codex verification for this release candidate remains pending. Connection paths and official sources are in [authentication](AUTHENTICATION.md). Voice control is documented as a client-dependent draft workflow; it has not been tested.

## Candidate package and deployment

- Candidate registry name `autowhat`, version `0.1.0`. Registry lookup returned HTTP 404 during this audit. That does not reserve the name. The package remains private and unlicensed pending owner action.
- CLI supports `init`, `start`, `status`, `doctor`, `stdio`, `version` and local token lifecycle commands. Use Docker or systemd to supervise processes.
- The npm file allowlist is checked against the generated archive. It excludes workspace files, private browser profiles, environment and Cloudflare files, SQLite databases, logs and test fixtures.
- Core Compose runs a non-root MCP process with persistent state, health checks, resource limits and loopback exposure. Existing execution Compose remains available. Optional WhatsApp Compose is a host-worker socket overlay; the browser and persistent profile remain on the host.
- Local deployment verification used Linux ARM64. AMD64 and hosted ARM64 builds are configured in CI and have not run there.

## Verification and measurements

See the final verification table below. The performance workload is a short, local, authenticated `tools/list` run on four concurrent clients. It measures core service startup, latency and process CPU/RSS/heap. It does not establish long-duration leak behavior, Chromium memory consumption, or a production throughput limit. `ops/benchmark.mjs` reproduces the workload.

## Changes

- `src/`: explicit authentication modes, fixed Bearer-only routing, API-key support, stdio, WhatsApp tool connection and credential detection, file-write cleanup.
- `integrations/whatsapp/`: adapted pairing UI, bounded browser controller, protected loopback operator and Unix IPC service, separate npm lockfile.
- `bin/`, npm manifests and ignore files, `scripts/check-package.sh`, `scripts/smoke-compose.sh`, `ops/benchmark.mjs`, and new Bearer/WhatsApp tests.
- `compose.production.yaml`, `compose.whatsapp.yaml`, `docker-compose.yml` and `.env.example` for standalone packaging.
- README, architecture, installation, authentication, tool reference, troubleshooting, contribution and security guidance, changelog, code of conduct, license proposal and GitHub workflows/templates.

There are zero reachable commits in the provided repository, so there was no existing Git history to scan. Scan all refs again before publishing the actual owner repository.

## Release procedure

1. Verify pairing, sends and receives with a disposable, authorized account, or explicitly exclude the experimental worker from the public release.
2. Obtain owner approval for a license. MIT is recommended for owner-controlled code, subject to confirming contribution rights and third-party notices. Add the approved license and then update package metadata. Keep publication disabled until the release is approved.
3. Add the owner-confirmed repository URL, issue and security contacts, and optional repository topics (`mcp`, `self-hosted`, `nodejs`, `raspberry-pi`). No remote was configured here.
4. Verify the intended client and voice workflows and run CI for both architectures. Re-run source, Git history, dependency and container-image scans. Review the exact tarball and image candidates and obtain a separate publishing approval.
5. With that approval, set the npm package publishable, verify name availability again, tag the approved commit, and publish the reviewed tarball using owner-controlled npm credentials and provenance where available. Build and publish reviewed ARM64/AMD64 images using the approved registry namespace. Publish GitHub release notes from the changelog and attach checksums and build evidence. The current workflow creates candidate artifacts only.

Installation commands and configuration are documented in [Installation](INSTALLATION.md). After owner approval, release one reviewed artifact per version using semantic versioning.

## Final verification matrix

| Area | Status | Evidence or gap |
| --- | --- | --- |
| Core source audit, lint and regression suite | PASS | ESLint and seven Node test files. Existing runner/project tests plus new token and WhatsApp tests. |
| Static credential and OAuth flows | PASS | Live isolated HTTP Bearer, API-key and scope denial; token expiry/rotation/revocation and OAuth refresh/replay/revocation tests. |
| MCP transports | PASS | Custom Streamable HTTP smoke for 2025 initialization and 2026 discovery; installed CLI stdio call. Full tool-by-tool execution and interoperability certification were outside this run. |
| WhatsApp operator approval, send/receive controller | PASS | Mock events, browser startup exclusion, draft deduplication, one approval under concurrent review, mock send and inbox expiry. A separate smoke verified HTTP MCP → Unix IPC → operator draft rejection without opening Chromium. |
| Chromium | PASS | Local sandboxed browser test with a data URL. |
| Actual WhatsApp account | NOT VERIFIED | No authorized disposable account was used. |
| Optional WhatsApp dependency audit | PASS | Refreshed npm audit reports zero advisories. |
| Core dependency audit and source secret scan | PASS | npm audit reported zero core findings. The repository scanner reported zero candidate files. No commits were present. The independent base-image scan and remaining release risk are documented in [the security audit](docs/SECURITY_AUDIT.md). Specialized SAST remains pending. |
| Local package and CLI | PASS | npm pack file manifest, isolated local and global installs, npm exec and local stdio were exercised. Registry distribution remains disabled. |
| Core Docker on Linux ARM64 | PASS | Native AArch64 image built; isolated non-root Compose smoke exposed an ephemeral local endpoint and passed. |
| AMD64 CI, public clients and voice | NOT VERIFIED | Workflows and connection notes prepared. Hosted jobs and provider UIs were not exercised. |
| License, registry, GitHub and container publication | NOT APPROVED | Owner decisions, repository URL, candidate artifact review and a separate publication authorization are required. |

### Linux ARM64 benchmark

| Metric | Measured result |
| --- | --- |
| Workload | 1,000 authenticated tool-list requests, four concurrent clients, zero HTTP failures |
| Startup | 324 ms from child process spawn to listener log |
| Latency | 17.90 ms median, 34.23 ms p95 |
| Wall time and process CPU | 5.14 s wall, 2.89 s user plus system CPU during the workload, about 56% of one logical CPU |
| RSS | 60.1 MiB at startup, 81.0 MiB after workload and after a two-second idle period |
| Heap used | 8.4 MiB at startup, 13.3 MiB after workload and after idle |

A previous baseline used legacy authentication and different code. These readings cannot establish a before-and-after performance gain. No forced garbage collection or periodic restart was used during the measurement.
