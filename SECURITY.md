# Security model

AUTO-WHAT is single-host development infrastructure. A trusted host operator controls Docker, OAuth configuration, user provisioning and backups.

- Authentication, audit, ACLs and snapshots live in the MCP container's private volume. Each named project has an independent source directory and, after host provisioning, a dedicated runner and control socket.
- Runners read one sanitized export and give jobs a disposable writable checkout. Jobs run as UID/GID 1000 without networking, Docker API, or an authentication-volume mount. Runner startup requires working CPU, PID and memory limits.
- OAuth scopes gate individual tools. Roles are cumulative. A viewer reads, an editor changes source and works with snapshots, an operator manages execution, and an admin manages members and project lifecycle. Only the platform owner can create projects or inspect cross-project audit and system status. Legacy bearer tokens have default-project read access.
- Approval is bound to the requesting account, project, operation and exact arguments. It expires after five minutes and can be used once. Enter approval keys only on the server's HTTPS confirmation page.
- Audit records action names, account names, project IDs, outcomes, approval status and file-path metadata. It excludes command arguments, logs, file contents and secrets. Retention is bounded to roughly 10,000 records. A privileged host administrator can alter it.
- Name and text filtering covers known credential formats and is heuristic. Keep secrets and production data outside source roots. Workspace code can still read allowed project source and use its own resource budget. Docker and Linux must stay patched. This setup supplies kernel container isolation and no separate disk quota.

Unrestricted shells, network dependency installation, public port exposure and automated deployment are unavailable. Recognized production configuration changes and destructive source/project operations require browser approval. Application stop and restart are reversible lifecycle operations.

Report security issues privately to the maintainer with synthetic values and minimized logs.

## npm package policy

Dedicated npm mutation tools require an operator role, the npm write scope, an explicit project policy, and exact browser approval. Approved npm scripts require a matching content digest. npm processes remain offline, use a vetted public-only cache, and cannot persist installed modules. Only validated manifest and lockfile updates can be written back. The control plane optionally queries the fixed public npm registry without credentials or redirects. These queries are bounded and disabled by default. Global npm operations are unsupported.

## Optional dependency provisioner

The separate provisioner is disabled by default. On approved lockfile-based npm operations it accepts canonical public registry tarball descriptors over a private Unix socket, verifies strong integrity, caps batch size and storage, and rejects HTTP redirects. It never executes npm or package code. Do not attach project or credential volumes to it. The offline runner's cache mount remains read-only. Network access is limited at the application layer to the fixed npm registry; hosts needing external egress enforcement should also apply a network policy to the provisioner service.

## Private disclosure

Use GitHub private vulnerability reporting when enabled, or contact the repository owner privately. Avoid sending live credentials, QR codes, browser profiles or contact information. The optional WhatsApp worker remains experimental while live account workflows are unverified. See [release findings](OPEN_SOURCE_RELEASE_REPORT.md).
