<!-- shared: structure — headings kept in sync across Migz93 self-hosted apps, content is app-specific -->

# Deployment

## Image And Container

| Thing | Value |
|---|---|
| Image name | `shelfbridge` |
| Container name | `shelfbridge` |
| Port | `9303` |
| Host data directory | `/opt/shelfbridge` |
| Container data directory | `/config` |

The image holds the built React client in `dist/client`, the compiled Express
server in `dist/server`, and production dependencies only. The server command is
`node dist/server/server/index.js`.

## Running It

See [Manual Smoke Test](../TESTING.md#manual-smoke-test) for candidate builds
and disposable checks, and [Live replacement and verification](../TESTING.md#live-replacement-and-verification)
for deployment and rollback. [AGENTS.md](../AGENTS.md) covers the host and
container conventions.

An explicit request to update or replace the live image authorizes stopping
and recreating the container with its existing startup and scheduled jobs.
Proceed without separate confirmation about manual jobs or schedule changes.
An idle window is not required; running jobs may be interrupted.

### Graceful shutdown

ShelfBridge handles SIGTERM and SIGINT by closing the HTTP listener, stopping
scheduled and manual job starts, and waiting for already accepted requests
and background work. The Goodreads sign-in browser is closed and active or queued cover-cache and
profile-sync work is drained. Startup recovery handles interrupted sync records.
Once drained, it closes SQLite and ends logging, then exits with status 0.
If work cannot finish within 50 seconds, the process exits with status 1 without
closing SQLite underneath running work.

Use a Docker stop timeout of at least 60 seconds (`--stop-timeout 60` for
standalone containers, `stop_grace_period: 60s` for Compose). For an existing
container, `docker stop --timeout 60 shelfbridge` supplies the grace period for that
stop. A nonzero exit status indicates an incomplete shutdown.

## Persistent Data

Everything ShelfBridge keeps — config, SQLite database, image cache, logs — lives in `/config`,
bind-mounted from `/opt/shelfbridge` on the host. Keep it flat except for the
app-managed `logs/`, `backups/`, and `image-cache/` directories — don't add other operator-created
subdirectories like `config/` or `data/`. Don't use named Docker volumes for
this app; the user needs host-visible files.

## Container User

The container starts as root, but the app process (PID 1) ends up as the
unprivileged `node` user. `docker-entrypoint.sh` gets it there:

1. Pins `PATH` to system directories, so nothing it runs as root can be shadowed
   by a binary from a writable mount.
2. Canonicalises `DATA_DIR` and refuses to start unless it resolves to exactly
   `/config` — not a subpath, because the components of a subpath would live
   inside the bind mount and could be swapped for symlinks between validation
   and use.
3. Repairs ownership of `/config` via `docker-ownership-repair.py`, which walks
   the tree using directory descriptors and no-follow operations at every level,
   and chowns only entries that don't already match `node`. An entry it isn't
   allowed to chown (for example on NFS with root_squash, or a read-only mount)
   gets a warning and is skipped rather than stopping startup.
4. Checks, as `node`, that `/config` has write and search (`x`) permission,
   and refuses to start with an error naming the UID if it doesn't. On mounts
   where root can't chown, fix the ownership or permissions on the host.
5. Drops privileges with `gosu node` before `exec`ing the real `CMD`.

No host-side setup is needed. A brand-new empty bind mount (root-owned when
Docker creates it) is repaired on first start, and an existing mount from an
older root-run container is repaired on upgrade. `/app` stays root-owned, so
`node` can read but not write application code.

Steps 1–4 only run when the container starts as root. An unsupported non-root
launch (`docker run --user`) skips straight to `exec` with whatever `DATA_DIR`
and UID it was given, and none of the validation or repair applies.

**Known limitation — hard links.** The symlink protections can't extend to hard
links: `chown` acts on the inode, so a hard link inside `/config` sharing an
inode with a file elsewhere on the same host filesystem would be re-owned too.
This is inherent to recursively chowning any directory whose contents aren't
fully trusted, and applies equally to official images that repair their own data
directories. Linux's `fs.protected_hardlinks` (enabled by default on modern
distributions) blocks creating such a link without access to the target.

## Runtime Config

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `9303` | HTTP listen port |
| `DATA_DIR` | `/config` | Persistent config/database/log directory |
| `LOG_LEVEL` | `info` | Server log level |
| `TZ` | `UTC` | Container timezone |
| `BUILD_CHANNEL` | `develop` | Build metadata shown by the app |
| `COMMIT_SHA` | `local` | Build metadata shown by the app |

## Base Image Pinning

All stages inherit the same `base` stage, which pins `node:22-trixie-slim`
by digest and applies the Debian glibc security update. To refresh the Node
image, resolve the new digest and update the base stage's `FROM` line:

```bash
docker buildx imagetools inspect node:22-trixie-slim
```

## Reverse Proxy

When ShelfBridge runs behind a reverse proxy such as Nginx, Traefik, or Caddy,
enable **Settings → General → Network → Trust Proxy** and restart the container.
This makes Express trust one proxy hop so rate limiting uses the real client IP
from `X-Forwarded-For` headers without accepting arbitrary proxy chains.

## Goodreads sign-in

Browser sign-in needs Chromium's namespace sandbox. For Docker, use the
[Playwright seccomp profile](https://playwright.dev/docs/docker#crawling-and-scraping)
for browsers running as a non-root user. Download its
[`seccomp_profile.json`](https://raw.githubusercontent.com/microsoft/playwright/v1.65.1/utils/docker/seccomp_profile.json)
on the Docker host and pass `--security-opt seccomp=/absolute/path/seccomp_profile.json`
to Docker, or add the same `seccomp=/absolute/path/seccomp_profile.json` entry
under `security_opt` in Compose. The host must support unprivileged user
namespaces. If Chromium cannot start with its sandbox, browser sign-in is
unavailable and **Manual session setup** remains available over secure transport.
Regular Goodreads sync uses the saved session without Chromium.

Goodreads sign-in and new manual session values require one of these
connections:

- **HTTPS through a reverse proxy.** Enable **Trust Proxy**, point
  `SHELFBRIDGE_GOODREADS_TRUSTED_PROXY` at the immediate proxy's IP address as
  seen by ShelfBridge, and have the proxy set `X-Forwarded-Proto` to `https`
  for HTTPS requests. Give the proxy a stable address and restrict the backend
  port to that proxy.
- **Local HTTP.** Set `SHELFBRIDGE_BIND_ADDRESS` to `127.0.0.1` or `::1`
  and connect locally. This binds the application itself to loopback. In Docker,
  loopback refers to the container's own network namespace.

An explicit session removal is available even when adding a credential requires
a secure connection.

## Credential backup and restore

Use a consistent SQLite snapshot, such as one produced by SQLite's backup API
or `VACUUM INTO`. For a filesystem copy, stop ShelfBridge and verify the WAL
has been checkpointed before copying the database file. Copying the main file
alone while ShelfBridge is writing can miss committed changes. A consistent
snapshot taken after the upgrade contains the key and encrypted integration
credentials together. No separate key file or environment variable is needed.

Migration 8 changes stored credentials to encrypted values in one transaction.
The pre-migration snapshot and other older backups may contain plaintext.
SQLite's secure-delete mode reduces plaintext remnants in pages rewritten
during the migration. Older WAL frames, filesystem snapshots and backups may
still contain plaintext, so protect those copies and follow your backup
retention policy.

To roll back to a build that predates migration 8, stop ShelfBridge and restore
a compatible pre-upgrade snapshot before starting the older build. The older
build cannot open the newer schema. Restoring the snapshot also reverts
database changes made after it was taken.

Early versions that used a separate credential key require a backup and its
original key to be restored together with the matching older build. Recover
those credentials there, then re-enter them into a current instance or use
the compatible migration procedure for that historical release. A current
backup whose integration key is missing requires a complete backup that
contains its matching key.
