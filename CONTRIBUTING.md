# Contributing

Use Node.js 24 or later on Linux. Run npm test, node ops/scan-secrets.mjs, and validate the generated Compose configuration. Run the Docker smoke test on a host with all required cgroup controllers.

Keep tools scoped by project and OAuth permissions. Test denied access, approval replay and compatibility when changing those paths. Use synthetic fixtures. Keep credentials, snapshots, project data and generated Compose files out of Git.

New dependencies require a provenance, maintenance, and license review. A public release requires choosing a project license, rechecking distributed image notices, and scanning the full Git history.
