# Vendored tarballs

Packages the workspace depends on that are not published to the npm registry, kept here so installs
never reach their upstream host.

| File | Package | Upstream | sha512 (the lockfile's `integrity`) |
|---|---|---|---|
| `xlsx-0.20.3.tgz` | SheetJS `xlsx` 0.20.3 (`packages/server`) | https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz | `oLDq3jw7AcLqKWH2AhCpVTZl8mf6X2YReP+Neh0SJUzV/BdZYjth94tG5toiMB1PPrYtxOCfaoUCkvtuH+3AJA==` |
| `raft-message-sync-core-0.1.0-dev.c1e7d08196.tgz` | `@botiverse/raft-message-sync-core` 0.1.0-dev.c1e7d08196 (`packages/web`, shadow compare only) | CI artifact of botiverse/mobile, see `raft-message-sync-core.provenance.json` | `a5BzyXdfwokhey1REbo5dBHXwygAJ9D786feERCJ+LSpOXJwrQ1Vut1yYrhM8x2DqkI7xkXoL8LPo+gqappgTA==` |

SheetJS publishes only to its own CDN, which was slow or unreachable from CI runners often enough
to stall installs.

To update: download the new tarball from the upstream URL, check its sha512
(`openssl dgst -sha512 -binary <file> | base64`), replace the file, point the `file:` specifier at
it, run `pnpm install --lockfile-only`, and confirm the lockfile's integrity equals the sha512 you
computed. Docker images that install the package copy this directory (`packages/server/Dockerfile`).

## `@botiverse/raft-message-sync-core`

The Kotlin/JS build of mobile's message sync core (`botiverse/mobile`, `compose/message-sync-core`). The web
loads it only for the shadow compare of `mergeIncomingMessage` (flag `message_sync_core_shadow_web_v0`,
`packages/web/src/store/messageMergeShadow.ts`); the TypeScript merge stays the one that applies. It is not
published to a registry (artin), so it is vendored here for the shadow-compare phase only (Tenny,
#raft-architecture:4d8246dd): before the package replaces the TypeScript merge, it moves to a proper package
source, and artin decides then whether that is a registry.

Licence: the tarball's own `package.json` says `UNLICENSED` because the package is not published anywhere.
The copy in this repository is covered by the repository's licence, the Raft License in `LICENSE`, like
every other file here (tygg, #wg-opensource:43ea53d4, 2026-12-13). Its source stays in the private mobile
repository; this build is what is licensed.

`raft-message-sync-core.provenance.json` records where the tarball came from: the mobile commit, the CI run
and artifact, and its SHA-256. Only one version is kept. To update, run

    scripts/vendor/update-raft-message-sync-core.sh <mobile-ci-run-id> <expected-sha256> [<artifact-id> [<mobile-pr-number>]]

It downloads the run's `raft-message-sync-core-npm-tarball-*` artifact (`gh`, or `stamp` when `gh` is not
installed), fails unless the tarball's SHA-256 equals the one given (copy it from the mobile PR or the
artifact's `package-metrics.json` as published by the mobile DRI, not from the download), deletes the old
tarball, and rewrites the provenance file, the `file:` specifier in `packages/web/package.json`, this
README's row, the carrier gate's path list and the lockfile. Review the diff before committing.
