# RelayDesk v3.1

RelayDesk preserves the working state of a checkout reliability investigation across reloads, disconnections, and device changes. It distinguishes local durability, pending work, server acknowledgement, and conflicts.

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

## Development provenance

Independent local implementation started on 29 November 2026 with AI assistance. That work predates the published SpectoV build phase of 1–6 December 2026. Any event submission requires an eligibility review and disclosure of relevant prior work and AI assistance.
