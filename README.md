# RelayDesk v3.1

RelayDesk helps you resume a checkout reliability investigation after closing a tab, losing your connection, or switching devices. It preserves chart settings, calculations, notes, unfinished decisions and workflow progress. The workspace shows when changes are saved on this device and when they are available elsewhere.

[Open the live demo](https://app.relaydesk-demo.dynv6.net/demo) · [Follow the recovery walkthrough](docs/operations/demo.md)

Create a synthetic account, choose **Create demo workspace**, and open the Studio. Use synthetic content only.

## Local workspace

Use Node.js 22.19.0 and pnpm 10.34.9. Python 3.13 and Docker with Compose are required by the local service stack.

```sh
pnpm install --frozen-lockfile
pnpm -r list --depth -1
```

The workspace separates the browser app, Node API, shared contracts, continuity engine, and private FastAPI service.

```sh
pnpm build
pnpm typecheck
pnpm lint
pnpm test
python3 -m venv .venv
.venv/bin/python -m pip install -c services/intelligence/constraints.txt -r services/intelligence/requirements-dev.in
pnpm test:python
```

For a separate Vite development server, run `pnpm --filter @relaydesk/web dev` and open `http://127.0.0.1:5173`. The proxy targets the API loopback port 3000. A standalone API started with `pnpm --filter @relaydesk/api start` requires `DATABASE_URL` for a migrated PostgreSQL instance. Compose handles private service startup and migration order.

See the [local Compose runbook](docs/operations/local.md) for startup, health and isolated Docker verification.

## How recovery works

- React and IndexedDB keep the workspace and queued edits on the active device. Prepare offline access first, and wait for the local save indicator before closing a tab.
- The Node API is the shared writer. It commits independently revisioned PostgreSQL JSONB documents, change records and acknowledgement receipts together. Redis and the private FastAPI service provide optional acceleration and computation.
- A second device can restore only work the server has received. The Recovery Inspector compares the requested state against the fields restored on that device. When changes overlap, RelayDesk preserves both copies for review.

[API, JSONB and synchronization design](docs/architecture/database.md) · [Production operations and recovery](docs/operations/cloud.md) · [Release notes and submission checklist](docs/operations/release-notes.md)

## Development provenance

Independent local implementation started on 29 November 2026 with AI assistance. That work predates the published SpectoV build phase of 1–6 December 2026. Any event submission requires an eligibility review and disclosure of relevant prior work and AI assistance.
