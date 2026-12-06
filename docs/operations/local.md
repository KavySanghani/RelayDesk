# Local Compose runbook

Use Docker Desktop with Linux ARM64 images on Apple Silicon. From the repository root:

```sh
docker compose config --quiet
docker compose build ingress
docker compose build api
docker compose build intelligence
docker compose up --detach --wait
docker compose ps
```

Open `http://127.0.0.1:8080`. Set `RELAYDESK_PORT` to an available loopback port if needed. NGINX is the only published endpoint. Use **Create account** with a synthetic email and a password of at least 12 characters, then create a workspace from the account page.

The default Compose app accepts the exact loopback HTTP origin and generates an ephemeral server-only CSRF secret. For a standalone Vite session, set `AUTH_ORIGIN=http://127.0.0.1:5173` and `ALLOW_INSECURE_LOOPBACK=true` on the standalone API pointing to a migrated database. HTTPS mode requires the exact trusted origin and a configured server-only `AUTH_CSRF_SECRET` of at least 32 bytes. The session and pre-login cookies are host-only, HttpOnly and SameSite=Lax, with Secure on HTTPS.

Compose persists a dedicated sync signing key in its own private named volume. Preserve that volume across restarts. A standalone API can use an existing private signing file via `RELAYDESK_LOCAL_SIGNING_FILE` in loopback mode, or a server-only `SYNC_SIGNING_SECRET` of at least 32 bytes. A stable `AUTH_CSRF_SECRET` is also accepted as the signing-key source with separate MAC domains. Use the same sync signing key on each local API test instance.

```sh
curl --fail http://127.0.0.1:8080/api/v1/health/live
curl --fail http://127.0.0.1:8080/api/v1/health/ready
docker compose logs --tail 40 ingress api intelligence
docker compose stop
```

The local database uses an isolated Compose volume and synthetic development configuration. The one-shot `migrate` service applies pending SQL before the API starts. API readiness checks both database access and the expected migration history. It returns 503 during a database outage while process liveness remains available. To regenerate the immutable synthetic dataset after a build, run `pnpm --filter @relaydesk/api seed`. Its seed is `0x52454c59`. The checkout demo slice includes 24,000 requests and 2,016 failures across 24 one-minute buckets.

Start an isolated ingress verification project with `bash scripts/verify-compose.sh` on port 18080. Run `bash scripts/verify-db.sh` on port 18084 for the clean migration, real database constraints and repository checks, outage readiness, and schema backup/restore verification. Both scripts scope resources to their own Compose projects, stop their containers at exit, and retain their test volumes.

Use `bash scripts/verify-commands.sh` for concurrency, idempotency and command rollback. Use `bash scripts/verify-identity.sh` on port 18086 for HTTP identity and workspace verification and a single headless browser. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to a compatible browser path where needed.

After `pnpm build`, run `node scripts/verify-indexeddb.mjs` for native browser storage tests. It starts a test-only Vite server on loopback port 18107 and uses a disposable browser context.

Run `bash scripts/verify-offline.sh` for the production NGINX service worker and cold offline refresh checks in headless Chromium. The isolated Compose project uses port 18089 and stops its own containers when the check exits. Offline access requires preparation in the same browser profile, explicit device opt-in, and owner verification within the last 24 hours. Browser eviction can remove prepared content. Wait for the local save indicator before closing a tab.

Run `bash scripts/verify-offline.sh studio` to include the native Studio and IndexedDB checks in the same production build. The browser suites run sequentially.

Run `bash scripts/verify-offline.sh context` to also check context capture, editor selection, focus recovery, and navigation while offline.

Run `bash scripts/verify-offline.sh workflow` to include native offline workflow and Decision draft coverage. The command integration suite also checks authoritative workflow transitions against PostgreSQL.

Run `bash scripts/verify-sync.sh` for the HTTP sync checks under two local API processes and an isolated PostgreSQL instance. Pull requires the device UUID header. For a normal poll, use the cursor from the last complete page and the default limit of 100. A smaller limit that cannot fit the first atomic command group returns 422. An invalid, expired, or pruned cursor returns 410 and requires a fresh snapshot.

Run `bash scripts/verify-offline.sh sync` to add native client synchronization between two independent Chromium profiles. The Sync Center reports local pending work, the last committed acknowledgement, the last pull, and the current recovery or connection state. The `recovery` mode verifies an isolated server epoch change and snapshot recovery. The `conflicts` mode exercises reviewed resolution and convergence between the two profiles.

The pull response supplies a device-bound seven-day replay grant. Push accepts up to 25 mutations and reports each outcome in input order. An exact committed retry returns `duplicate` with its original outcome. A missing predecessor returns `blocked_dependency`, and a competing edit returns `conflict` with an identifier. Private payloads and signed grants are excluded from diagnostics.

Run `pnpm --filter @relaydesk/api retention <owner-uuid>` against the intended local database to preview one bounded retention transaction. An explicit `--apply` prunes eligible whole command groups and receipt payloads. Unresolved conflicts, online commands without an expiry, and action receipts retain their protective history.

For rollback, use the prior verified application image from the same project and restart services against preserved data. Once migrations exist, take and verify a backup before a schema rollback. On the local Mac, build services sequentially, keep the browser suite at one worker, and schedule load tests separately.

## Isolated local release checks

```sh
bash scripts/verify-release.sh prepare
node scripts/verify-release-browser.mjs
bash scripts/verify-release-load.sh 10
node scripts/verify-release-restore.mjs
bash scripts/verify-release.sh stop
```

The release app is at `http://127.0.0.1:18121`. The release script builds frozen dependencies, checks migrations, verifies the immutable synthetic dataset against its deterministic seed, and checks that only NGINX is published on loopback. Its release network uses explicit local subnets so it can run alongside earlier isolated projects. Inspect the network assignments before using it on a host that reserves those ranges.

The performance script uses the pinned `grafana/k6:2.3.0` image locally. Use `50` in place of `10` when the host has headroom for both runs. It starts with 10 users, each with three workspaces and a 16 KiB draft, and writes per-route measurements and database and container samples to the supplied evidence directory or a new temporary directory. Keep Chromium closed during load measurement. The authenticated read and write workload targets the isolated gateway only.

The restore drill uses its own Compose project and database on loopback port 18122. It stages a custom-format PostgreSQL dump in a restricted temporary directory, restores into a separate database, checks the restored state, and rotates the epoch before pointing the isolated API at it. Keep backup artifacts private. To recover from an older production backup, keep traffic off the target until its epoch has rotated and probes and receipt checks pass, then require resynchronization from clients. Keep both original and restored databases intact until the release owner approves disposition.

Choose **Try Live Demo** on the landing page or dashboard for a guided checkout investigation. The walkthrough uses the normal sign-in, workspace, and recovery flows. A repeat visit can reopen the same active demo workspace. On the isolated release project, run `node scripts/verify-demo-browser.mjs` to verify the complete path across two Chromium profiles.

To demonstrate state continuity manually, register a synthetic owner account and create a workspace. Open the same workspace in an independent browser profile. In the first profile choose **Prepare offline** and wait for **Offline ready**. Edit notes, choose an evidence filter, and leave the decision form unfinished. Disconnect the first profile, make another edit, and refresh. Confirm that the first profile restores its durable edit and the second still shows its last committed state. Reconnect, wait for acknowledgement, and use **Continue** and **Recovery Inspector** from the Resume Capsule to verify the rendered fields on the second profile. Resolve any genuine competing edit in Sync Center. Complete Review and explicitly confirm submission, then grant an existing separate synthetic account reviewer access to see the immutable report. Revoke access and refresh the reviewer view.
