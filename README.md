<h1 align="center">RelayDesk</h1>

<p align="center"><strong>Intelligent State Continuity Platform</strong></p>
<p align="center"><em>Your work continues. Even when your connection doesn't.</em></p>
<p align="center">Resume a checkout reliability investigation with its notes, chart settings, calculations, and unfinished decisions intact.</p>
<p align="center">
  <img alt="RelayDesk v3.1" src="https://img.shields.io/badge/release-v3.1-145844">
  <img alt="M24 final regression passed" src="https://img.shields.io/badge/M24-final%20regression%20passed-145844">
  <img alt="React 19 and TypeScript 5.9" src="https://img.shields.io/badge/frontend-React%2019%20%2B%20TypeScript%205.9-23579A">
  <img alt="Node.js 22 and Fastify 5" src="https://img.shields.io/badge/API-Node.js%2022%20%2B%20Fastify%205-40566B">
  <img alt="PostgreSQL 17 and JSONB" src="https://img.shields.io/badge/storage-PostgreSQL%2017%20%2B%20JSONB-40566B">
</p>

<p align="center">
  <a href="https://app.relaydesk-demo.dynv6.net/">Open RelayDesk</a> ·
  <a href="#live-demo">Try the guided demo</a> ·
  <a href="#getting-started">Run locally</a> ·
  <a href="docs/evidence/M24.md">Read the final acceptance matrix</a>
</p>

## Contents

- [Project overview](#project-overview) · [Problem statement](#problem-statement) · [Proposed solution](#proposed-solution)
- [Live demo](#live-demo) · [Screenshots](#screenshots) · [Core features](#core-features) · [Beyond basic autosave](#beyond-basic-autosave)
- [System architecture](#system-architecture) · [Technical implementation](#technical-implementation) · [Technology stack](#technology-stack)
- [Repository structure](#repository-structure) · [Getting started](#getting-started) · [Cloud deployment](#cloud-deployment) · [Security and data integrity](#security-and-data-integrity)
- [Performance benchmarks](#performance-benchmarks) · [Testing and acceptance](#testing-and-acceptance) · [Known limitations](#known-limitations) · [Future scope](#future-scope)
- [Documentation](#documentation) · [Hackathon and development disclosure](#hackathon-and-development-disclosure) · [Author and acknowledgements](#author-and-acknowledgements)

## Project overview

RelayDesk helps people pick up where they left off after a refresh, a connection loss, or a device switch. An engineer investigating a checkout slowdown can reopen the right chart, see the note they were writing, and continue an unfinished decision without reconstructing the session from memory.

The **Investigation & Decision Studio** is the working application. It guides an incident owner through five stages of a synthetic checkout investigation — Collect, Analyze, Compare, Decide, and Review — before submitting a decision for an online reviewer. The **State Continuity Engine** underneath captures supported UI state, saves it on the device, synchronizes it, and verifies what the next session actually restored.

## Problem statement

An interrupted investigation can leave a note saved while its chart filters, calculation, form inputs, and workflow stage are lost. A refresh or closed tab interrupts incomplete work. A second device may have an older copy. When both devices edit the same material, a later write can hide a competing draft. If a connection drops after a submission, the user may have no way to tell whether the server recorded it.

Basic autosave can preserve a document. Recovering a working session also requires durable context, a way to reconcile competing changes, and evidence of what the server committed. RelayDesk addresses **SNH-WD-01 · StateSync Web**, a challenge in the SpectoV SNH’26 Web Development track. [Official challenge](https://snh.hiringspectov.com/tracks/web-dev/)

## Proposed solution

RelayDesk captures notes, unfinished decision forms with raw incomplete or invalid values, chart configuration and filters, calculator inputs, and workflow progress. It also remembers supported semantic navigation, including panel, focus, scroll anchor, and editor selection where applicable. Recovery metadata records which source and revisions were used and what the browser could verify after restoring them.

**Saved locally** means the browser completed its IndexedDB write. **Synced** means the server acknowledged the committed work and the device has accounted for its queue and conflicts. The Resume Capsule highlights where to continue. The Recovery Inspector checks the fields the browser restored and shows where it adapted or could only partially recover them.

## Live demo

Open RelayDesk over HTTPS and choose **Try live demo**. Use a synthetic account and synthetic investigation data. [Open the live application](https://app.relaydesk-demo.dynv6.net/) · [Go straight to the guided demo](https://app.relaydesk-demo.dynv6.net/demo)

1. Sign in or create a synthetic account. Select **Create demo workspace** or **Open demo workspace**, then choose **Continue** to enter the Studio.
2. Open **Evidence charts** and change a chart title or filter. Open **Investigation notes**, write a baseline note, and wait for **Synced on this device**.
3. Choose **Prepare offline** and wait for **Offline ready**. In Chromium DevTools, open **Network** and select **Offline** in the throttling menu.
4. Edit the note again. Wait for **Draft saved locally**, refresh while offline, and reopen the notes to check that the exact text returns.
5. Restore connectivity in DevTools. Wait for synchronization and zero pending changes.
6. In a separate browser profile, sign in with the same synthetic owner account. Open the same workspace, review the **Resume Capsule**, and choose **Continue**. Expand **Field readback** in the **Recovery Inspector** and compare the restored chart and note with your edits.

The second profile can see only the earlier committed state while the originating device is offline. The offline edits become available there after the originating device reconnects and the server acknowledges them. [Full walkthrough, including conflict review and reviewer access](docs/operations/demo.md)

## Project Demonstration & Presentation

| Resource | Access |
|---|---|
| Live Application | [Launch RelayDesk](https://app.relaydesk-demo.dynv6.net/) |
| Demo Video | [Watch the demonstration](https://drive.google.com/file/d/1icFzHfwCX136n02tKqjLimbf4lirfb8O/view?usp=sharing) |
| Project Presentation (PDF) | [View PDF](https://drive.google.com/file/d/1YveU8Z-8qMyHNmGSMbidCgsdgx-ND3Xo/view?usp=sharing) |
| Project Presentation (PPTX) | [View PowerPoint](https://docs.google.com/presentation/d/1uF46H2MdZ_GK0t9A-FZ-avhzYNMLLQKd/edit?usp=sharing) |
| Source Code | [GitHub Repository](https://github.com/KavySanghani/RelayDesk) |

The demonstration showcases offline editing, recovery after a browser refresh,
cross-device synchronization, conflict resolution and verified state restoration
using a synthetic checkout incident.

## Screenshots

The screenshots show synthetic workspaces and fixture accounts.

<p align="center">
  <img src="docs/evidence/screenshots/ui-refinement/desktop-landing.png" width="960" alt="RelayDesk desktop landing page with sign-in, account creation, and guided live demo actions">
  <br><em>Desktop landing page</em>
</p>

<table>
  <tr>
    <th scope="col">Workspace dashboard</th>
    <th scope="col">Investigation &amp; Decision Studio</th>
  </tr>
  <tr>
    <td><img src="docs/evidence/screenshots/ui-refinement/desktop-demo-dashboard.png" width="480" alt="Workspace dashboard with Create demo workspace and the guided recovery steps"></td>
    <td><img src="docs/evidence/screenshots/ui-refinement/03-desktop-studio-charts.png" width="480" alt="Desktop Studio showing evidence chart controls, workflow steps, and the Recovery Inspector"></td>
  </tr>
</table>

<table>
  <tr>
    <th scope="col">Mobile Resume Capsule</th>
    <th scope="col">Mobile submitted report</th>
  </tr>
  <tr>
    <td><img src="docs/evidence/screenshots/ui-refinement/mobile-resume.png" width="260" alt="Mobile workspace with the next unfinished step, sync status, and offline preparation controls"></td>
    <td><img src="docs/evidence/screenshots/ui-refinement/10-mobile-submitted-report.png" width="260" alt="Mobile view of an immutable report with investigation, evidence, and decision details"></td>
  </tr>
</table>

<details>
<summary>View the full mobile Recovery Inspector</summary>
<p><img src="docs/evidence/screenshots/ui-refinement/mobile-recovery-inspector.png" width="390" alt="Mobile Studio with Recovery Inspector field readback expanded to show the outcomes of restoring saved context"></p>
</details>

## Core features

| Feature | What it does |
| --- | --- |
| Offline-first persistence | A service worker caches the application shell after offline preparation. IndexedDB stores the active owner's server shadow, working projection, and queued edits. |
| Automatic state capture | Typed continuity adapters preserve supported fields. Local projection changes and their outbox intents are written in the same IndexedDB transaction. |
| Ordered synchronization | The client sends sealed requests with stable mutation IDs and pulls ordered committed changes. Idempotent replay handles an interrupted response. |
| Cross-device recovery | The Resume Capsule previews progress and source. The Recovery Inspector reads the restored fields back from the application and reports their outcomes. |
| Conflict review | Competing versions remain available. Depending on the entity and its state, the user can keep the server copy, use their own changes, or review a manual merge. |
| Permissions and submission | Owners control access. Reviewers use an online read-only view. Explicit confirmation creates an immutable report with a durable action receipt. |
| Computation and usability | A deterministic calculator has a built-in TypeScript path and optional private FastAPI cross-check. The Studio supports responsive layouts and includes a guided live demo. |

## Beyond basic autosave

| Question after an interruption | Basic document autosave | RelayDesk |
| --- | --- | --- |
| Where was I? | Can restore the latest saved document. | Restores supported workflow, chart, calculator, draft, and navigation state. |
| Did the other device get my edit? | A save indicator alone may leave the answer unclear. | Shows device-local durability and server-acknowledged synchronization separately. |
| What if both copies changed? | The answer depends on the application's merge policy. | Uses revision checks, preserves competing copies, and exposes reviewed resolution. |
| Did my action happen? | A lost response may leave the result ambiguous. | Can look up the durable action receipt and confirm the outcome. |

## System architecture

### Application and service boundaries

```mermaid
flowchart LR
    User["Workspace owner or online reviewer"] --> Web["React and TypeScript UI"]
    Web --> Adapters["Typed continuity adapters"]
    Adapters --> Sync["Browser synchronization engine"]
    Adapters --> IDB["IndexedDB shadow, projection, and outbox"]
    Sync <--> IDB
    Web --> SW["Service worker for cached app shell"]
    SW --> Nginx["NGINX static assets"]
    Web --> Nginx
    Sync --> Nginx
    Nginx --> API["Node.js and Fastify API"]
    API --> PG["PostgreSQL authoritative state and receipts"]
    API -.-> Redis["Redis optional rate-limit support"]
    API -.-> Compute["Python and FastAPI optional computation"]
```

### From a local edit to another device

```mermaid
sequenceDiagram
    participant A as Browser A
    participant DB as IndexedDB
    participant API as Node API
    participant PG as PostgreSQL
    participant B as Browser B
    A->>DB: Commit projection and outbox intent together
    DB-->>A: Local transaction complete
    A->>API: Push sealed mutation with stable ID
    API->>PG: Check authority and revisions, then commit changes and receipt
    PG-->>API: Commit completes
    API-->>A: Acknowledgement or recorded mutation outcome
    A->>DB: Update shadow and queue in one transaction
    B->>API: Pull committed changes after its cursor
    API-->>B: Ordered changes or rebootstrap required
    B->>B: Reconcile projection and verify restored fields
```

### Offline interruption and recovery

```mermaid
flowchart LR
    Ready["Prepare offline while signed in"] --> Edit["Edit offline and wait for local save"]
    Edit --> Refresh["Refresh using cached shell and local state"]
    Refresh --> Reconnect["Reconnect and replay sealed requests"]
    Reconnect --> Review{"Competing change"}
    Review -->|Yes| Resolve["Review and resolve competing copies"]
    Review -->|No| Ack["Server-acknowledged working state"]
    Resolve --> Ack
    Ack --> Resume["Sign in and resume on a second profile"]
    Resume --> Inspect["Inspect field readback"]
```

### Deployed AWS topology

```mermaid
flowchart LR
    Browser["Public browser"]
    subgraph Mumbai["AWS Mumbai"]
        ALB["Internet-facing Application Load Balancer"]
        ACM["AWS Certificate Manager TLS certificate"] -.-> ALB
        ALB -->|"Private target HTTP 8080"| Ingress
        subgraph EC2["One Ubuntu EC2 m7i-flex.large target"]
            Ingress["NGINX ingress"] --> API["Private Node.js API"]
            API --> PG["Private PostgreSQL"]
            API -.-> Redis["Private Redis"]
            API -.-> FastAPI["Private FastAPI"]
            PG --> Disk["Encrypted EBS-backed database volume"]
        end
    end
    Browser -->|"HTTPS 443"| ALB
    Browser -->|"HTTP 80 redirects to HTTPS"| ALB
```

## Technical implementation

- **Canonical and working state.** PostgreSQL holds the shared, authoritative state. A relational envelope carries identity, workspace links, and revisions. Seven entity types store independently versioned JSONB state. IndexedDB holds a server shadow and a working projection that can include locally durable, unacknowledged edits.
- **Local commit and replay.** The client writes the working projection and outbox together. Once a request is sealed its contents and mutation ID stay stable. The server checks the current access rules, relevant entity revisions, and any required predecessor acknowledgement. It commits the canonical state, ordered change records, and receipt together before acknowledging. An exact replay returns the recorded outcome.
- **Pull and recovery.** The client advances its cursor through ordered committed changes and preserves dirty local projections during pulls. Expired or invalid cursors require a consistent snapshot. A server epoch change fences stale replay authority and triggers rebootstrap while preserving pending work for review.
- **Conflicts, permissions, and actions.** Revision checks protect overlapping edits, and server-maintained chart field revisions allow provably disjoint changes to merge. Workspace and reviewer permissions are checked at the API. Submission requires explicit valid confirmation. A persisted action ID supports receipt lookup after an ambiguous response.
- **Verified restoration.** The Resume Capsule describes the source and next step. The Recovery Inspector compares intended state against actual field readback and can report exact, adapted, failed, or pending outcomes.

[Architecture decisions](docs/architecture/DECISIONS.md) · [Database and migration boundaries](docs/architecture/database.md)

## Technology stack

| Layer | Technologies | Role |
| --- | --- | --- |
| Frontend | React 19.2.3, TypeScript 5.9.3, Vite 7.2.7, Recharts 3.6.0 | Typed, responsive interaction and chart rendering. |
| Browser continuity | IndexedDB, Dexie 4.2.1, service worker | Transactional local state and a prepared offline shell. |
| API and contracts | Node.js 22.19.0, Fastify 5.6.2, Zod 4.1.13 | One shared write authority and strict request and state validation. |
| Server data | PostgreSQL 17.6 with JSONB, Redis 7.4.5 | PostgreSQL commits durable state and receipts. Redis supports transient rate limiting. |
| Computation | Python 3.13.5, FastAPI 0.121.3 | Private deterministic computation with a built-in TypeScript fallback. |
| Hosting | Docker Compose, NGINX 1.28.0, AWS ALB, ACM, EC2 and EBS | Repeatable service layout, public TLS termination, private backends, and persistent disk. |
| Verification | pnpm 10.34.9, Biome 2.3.10, Vitest 3.2.6, pytest 8.4.2, Playwright 1.57.0, k6 2.3.0 | Locked installs, linting, unit and integration tests, real browser verification, and measured load. |

## Repository structure

```text
apps/
  api/             Fastify API, authorization, persistence, and sync
  web/             React Studio, service worker, and recovery UI
packages/
  config/          Shared configuration
  contracts/       Zod schemas and shared wire contracts
  continuity/     State adapters, IndexedDB, and synchronization primitives
services/
  intelligence/   Private FastAPI computation service
db/
  migrations/      Versioned PostgreSQL SQL
  seeds/           Synthetic checkout data
infra/
  cloud/          Production Compose, ingress, and backup verification
  docker/         Application and service images
  nginx/          Local ingress configuration
docs/
  architecture/   Data model and architecture decisions
  evidence/       Verification reports and screenshots
  operations/     Local, cloud, and demo runbooks
scripts/          Test, release, and restore tools
compose.yaml      Default local services
```

## Getting started

### Prerequisites and checkout

Use Git, Node.js **22.19.0**, pnpm **10.34.9**, and Docker with the Compose plugin. Use Python **3.13** for host-side Python tests. The local end-to-end configuration was verified on Apple Silicon macOS with Docker Desktop and Chromium. Cloning the private repository requires a GitHub account or SSH identity with access.

```sh
git clone https://github.com/KavySanghani/RelayDesk.git
cd RelayDesk
pnpm install --frozen-lockfile
```

### Start the default Compose stack

The default Compose stack uses loopback-only ingress and synthetic development configuration. Use the blank [environment template](.env.example) as a variable reference for standalone configuration. A default Compose start works without copying it. Keep real environment values in an ignored local file. `RELAYDESK_PORT` can change the loopback port if 8080 is in use.

```sh
docker compose config --quiet
docker compose build ingress
docker compose build api
docker compose build intelligence
docker compose up --detach --wait
docker compose ps
curl --fail http://127.0.0.1:8080/api/v1/health/ready
```

Open **http://127.0.0.1:8080**. Compose starts NGINX, the API, PostgreSQL, Redis, and FastAPI. A one-shot migration service applies the SQL before the API starts. The demo uses the bundled deterministic synthetic checkout fixture. Create a synthetic account with a password of at least twelve characters, then choose **Try Live Demo**.

To stop the default stack while retaining its database and signing volumes, use `docker compose stop`.

### Verify locally

```sh
pnpm build
pnpm typecheck
pnpm lint
pnpm test
python3 -m venv .venv
.venv/bin/python -m pip install -c services/intelligence/constraints.txt -r services/intelligence/requirements-dev.in
pnpm test:python
```

<details>
<summary>Isolated release smoke</summary>

The release smoke uses a separate Compose project at **http://127.0.0.1:18121** with its own volumes and fixture accounts. Use a Chromium installation recognized by Playwright or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to its executable path. Run the heavier load and restore checks separately as described in the local runbook.

```sh
bash scripts/verify-release.sh prepare
node scripts/verify-demo-browser.mjs
bash scripts/verify-release.sh stop
```

</details>

[Local operations and verification commands](docs/operations/local.md)

## Cloud deployment

The Mumbai deployment has an internet-facing AWS Application Load Balancer with an ACM-managed HTTPS certificate. The ALB redirects HTTP to HTTPS and checks `/health/live` on the private NGINX target. The target is a single **EC2 m7i-flex.large** running **Ubuntu 24.04 LTS** on **linux/amd64**. NGINX serves the web app and proxies API traffic. PostgreSQL, Redis, and FastAPI use private container networks. PostgreSQL persists data on an encrypted **30 GiB EBS** disk.

The application running in AWS was built from source revision **`f14a547`**. The final release documentation and verification checkpoint is **`d9e13abb210586d327a82a57729936060557ac52`**. A source or documentation commit alone does not change the deployed version.

One EC2 target serves production. A target or disk failure can cause downtime, and the verified backup resides on the same disk. The estimated operating cost is **US$105–111 per 730-hour month** before transfer, taxes, credits, or independent backup storage. This is a planning estimate. [Cloud operations, cost assumptions, and cleanup](docs/operations/cloud.md) · [Deployment verification](docs/evidence/M22.md)

## Security and data integrity

- Production sessions use Secure, HttpOnly, host-only cookies with SameSite=Lax. Mutation requests use CSRF protection and origin validation.
- Workspace ownership and reviewer access are enforced server-side. Reviewers have online read-only access, and revocation blocks subsequent authorized reads.
- Only managed ingress reaches the private NGINX target. Backend services have no published host bindings. Production configuration requires explicit database and signing secret values.
- Shared writes commit state, revisions, change records, and receipts atomically. IndexedDB transactions protect the local projection and outbox. Exact replay helps recover from a lost response.
- PostgreSQL archives were restored into separate databases during verification. The local drill also checked epoch rotation and receipt recovery.

[Security and restore evidence](docs/evidence/M24.md) · [Backup and rollback procedure](docs/operations/cloud.md)

## Performance benchmarks

The browser measurements used Chromium 158 at **1440 × 960** over unthrottled loopback on the rebuilt UI. Edit-to-observed durability includes Playwright input, blur-triggered capture, and polling until a completed native IndexedDB read returned the exact text.

| Local browser measure | Observed | Acceptance target |
| --- | ---: | --- |
| Studio largest contentful paint (LCP) | 124 ms | ≤ 2.5 s |
| Reconnect to zero pending edits | 796.5 ms | ≤ 15 s under the documented demo conditions |
| Reconnect to exact second-profile readback | 3.677 s | ≤ 5 s under healthy conditions |
| Edit-to-observed durability, p95 | 40.9 ms | Recorded without a numeric target |
| Exact IndexedDB durability readbacks | 100 of 100 | All 100 edits verified individually |

The browser benchmark coalesced those edits into **two durable outbox intents**. The queue-drain figure describes that observed browser workload. The original target describes a queue of 100 small pending intents under documented demo conditions.

The preserved local k6 run at **50 virtual users** recorded **5,450 steady requests and zero request errors**. It used synthetic owners with three workspaces each and 16 KiB drafts, with 30 seconds of warm-up and 120 seconds of steady traffic. Resume p95 was **83.92 ms** against the proposed **800 ms** target. The slowest measured route p95 was **99.01 ms**, below the proposed **400 ms** ordinary API target. These runs used the isolated local stack. [Local load and restore evidence](docs/evidence/M21.md) · [Rebuilt UI measurements](docs/evidence/UI-REFINEMENT.md)

## Testing and acceptance

**M01–M22 and M24 passed. M23 was intentionally deferred.** A01–A20 passed under the documented verification scopes. [Full acceptance matrix](docs/evidence/M24.md)

| Scope | Recorded evidence |
| --- | --- |
| Local build and automation | Fresh frozen install, build, typecheck, lint, 93 TypeScript tests, 38 pytest tests, and 29 PostgreSQL integration tests. |
| Local production-style Chromium | Native IndexedDB and offline shell, synchronization, conflicts, recovery, receipts, and 47 visual, responsive, and keyboard assertions. |
| Deployed Chromium | Fresh authenticated demo, offline refresh, exact second-profile chart and note readback, session security, and reviewer grant and revocation. |
| Owner-performed verification | Trusted HTTPS from independent mobile data and a Safari 26.1 smoke in which Continue opened the Studio. |
| Database recovery | Isolated restore locally and in the deployed environment, with receipt and epoch checks in the local restore drill. |

Some aggregate runs exited nonzero because of Docker Hub timeouts and browser fixture failures. The affected assertions passed in isolated reruns. Full automated Safari and Firefox coverage was unavailable. [Final execution record](docs/evidence/M24.md)

## Known limitations

- Offline edits remain on the originating browser until it reconnects and receives a server acknowledgement. Wait for local save before closing the tab. The last volatile keystrokes can be lost.
- Offline access requires preparation in each browser profile and recent owner verification. Browser eviction or clearing site data can remove local-only work. Semantic restoration depends on supported fields and available UI targets.
- Reviewer access and confirmed report submission require connectivity. The public demo is intended for synthetic data.
- Automated browser coverage is Chromium. Safari 26.1 has owner-performed smoke coverage. Full Safari and Firefox regressions are unavailable.
- Production has one EC2 target and same-disk backups. The recorded performance results are local and workload-specific.
- M23 encrypted transfer and QR handoff are deferred.

## Future scope

Potential extensions include a reusable state-continuity SDK, adapters for more applications, encrypted handoff between devices, more resilient hosting, independent backup storage, and broader browser regression coverage.

## Documentation

| Topic | Reference |
| --- | --- |
| Design and data model | [Architecture decisions](docs/architecture/DECISIONS.md) · [PostgreSQL and JSONB](docs/architecture/database.md) |
| Local operation and demo | [Local operations](docs/operations/local.md) · [Guided demonstration](docs/operations/demo.md) |
| Deployment and release | [Cloud runbook](docs/operations/cloud.md) · [Release notes](docs/operations/release-notes.md) · [M22 cloud evidence](docs/evidence/M22.md) |
| Verification | [UI refinement evidence](docs/evidence/UI-REFINEMENT.md) · [M24 final acceptance matrix](docs/evidence/M24.md) |

## Hackathon and development disclosure

RelayDesk addresses **StateSync Web (SNH-WD-01)** for the SpectoV National Hackathon **SNH’26**. Independent development started on **29 November 2026**, before the published **1–6 December** build phase. The deployed source revision is dated **6 December**. Deployment and final verification were recorded on **7 December 2026 IST**.

OpenAI Codex assisted with implementation, testing, debugging, documentation, and deployment verification. The owner reports a revised submission deadline of **8 December 2026**. The public schedule and submission form continued to show **6 December** when checked for the final release. The extension and exact cutoff remain independently unverified. Technical completion is recorded above. Hackathon eligibility and the treatment of prior work remain subject to organizer confirmation. [Official timeline](https://snh.hiringspectov.com/) · [Official rules](https://snh.hiringspectov.com/rules/) · [Submission form](https://snh.hiringspectov.com/submission/)

## Author and acknowledgements

Project owner and repository author **KavySanghani**. RelayDesk uses the open-source tooling listed in the stack table and synthetic checkout data for its demonstration. [GitHub repository](https://github.com/KavySanghani/RelayDesk)
