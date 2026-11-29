# Third-party inventory

The core has no external runtime npm dependencies. The project uses Node.js built-ins, including SQLite, HTTP and crypto. The official Node.js Debian Bookworm slim image includes upstream Node.js and Debian runtime packages. GCC and libc development packages are used in the launcher build stage. The launcher links against runtime libc.

Preserve applicable licenses and notices and inventory the exact image digest and packages before distribution.

- [Node.js distribution license](https://github.com/nodejs/node/blob/v24.x/LICENSE)
- [Docker Official Node.js image](https://github.com/nodejs/docker-node)
- [Debian licensing information](https://www.debian.org/legal/licenses/)

The separately installed experimental WhatsApp worker uses the dependencies declared in its lockfile. The inventory includes LGPL-3.0-or-later `node-webpmux` and a nested `async` package without license metadata in that lockfile. Review upstream notices and applicable redistribution obligations before bundling worker dependencies or browser binaries. The npm tarball contains worker source and manifests only.
