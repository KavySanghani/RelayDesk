# RelayDesk architecture decisions

The local implementation uses these boundaries for the v3.1 investigation workflow. The API owns shared durable writes, browsers own local drafts and queues, and PostgreSQL is the sole shared authority.

| Decision | Implementation boundary |
| --- | --- |
| PostgreSQL state | Relational ownership, references, revisions, ordering and receipts surround seven independently revisioned JSONB entity types with strict contracts. |
| Shared commands | One Node API pipeline rechecks current authorization and commits state, revisions, changes and the receipt together. The owner counter orders shared changes. Sync is owner-only. |
| Browser durability | Per-owner IndexedDB keeps a canonical shadow, local projection and an atomic intent outbox. Durable local commit and server acknowledgement are distinct events. |
| Reviewer and actions | Reviewers read authorized committed projections online. Report submission requires explicit confirmation and has a stable durable receipt. |
| Scope | One synthetic checkout investigation, P0 features F01–F14, and archive/restore as the workspace lifecycle. Optional features wait until the core and cloud gates pass. |
| Auxiliary services | FastAPI computes deterministic private enrichment, and Redis handles non-authoritative limits. Core commands and recovery retain deterministic fallbacks. |
| Delivery | Docker Compose serves the local stack behind NGINX. The deployment design uses a managed HTTPS load balancer with private application and data services. |

## Implementation gates

| Owner | Gate | Decision or evidence |
| --- | --- | --- |
| Engineering | M02 | Pin the first application dependencies. Freeze exact wire fields, canonical hashing, and grant binding. |
| Engineering | M04–M06 | Select the migration runner and disposable database isolation. Record canonical field ownership and byte accounting, per-owner lock order including revocation, and the secure local session flow. |
| Engineering | M07–M09 | Verify atomic IndexedDB capture and choose the supported browser matrix, offline opt-in and expiry behavior. |
| Engineering | M13–M15 | Define ordered pull visibility for a multi-entity command, cursor and grant scope, retention, and epoch recovery. Include edits made during snapshot staging in the fenced cutover. |
| Engineering | M16–M18 | Preserve conflict descendants during resolution. Verify rendered cross-device state and fence confirmed submissions across epoch rotation. |
| Engineering | M21 | Measure local performance and verify a disposable backup and restore drill, including a previously confirmed action whose receipt may be absent in the backup. |
| Project owner | Before cloud execution or submission | Select provider and region, approve resources and budget, arrange domain and TLS, and confirm event eligibility and disclosure requirements. |

Initial policy values for verification are at least 30 days for replay history, seven days for replay grants and sessions, and up to 24 hours for opted-in offline trust. Application checks are bounded independently of latency targets.

## M02 wire decisions

Version 1 SHA-256 input is canonical UTF-8 JSON over validated semantic fields. Object keys sort deterministically, array order is meaningful, and explicit null is distinct from an absent field. Transport metadata is outside the semantic hash. The seal retains the original device, grant and epoch, and a push batches seals with matching transport metadata.

Pull uses `X-RelayDesk-Device-Id` with one validated UUIDv4 so the server can issue a grant scoped to that device, the authenticated owner, and the current epoch. Rebootstrap carries the device identifier in its request body. The action confirmation includes the epoch and the reviewed revision vector. The server must enforce current epoch and authorization when those routes are implemented.

## M05 command authority

Every command takes the owner-counter lock, then the authenticated session row, then the owned workspace, then entity rows in table order and chart UUID order. Logout uses the same counter-to-session order. State, ordered change rows, and terminal receipt commit in one transaction. Retryable decisions roll back. A type-safe committed result can be returned after the transaction completes. A repeated request requires the same semantic hash and original grant identity plus current authorization. Every command's changes share an identifier and fit within the pull bounds for atomic presentation.

The base workspace revision fences archive and restore independently of each entity revision. Stale content remains in a conflict even if the entity was unchanged through an archive and restore. A conflict presents a complete candidate when a compatible client base exists and preserves a typed partial intent otherwise. Chart auto-merge requires server field revision proof. The no-change receipt carries the target identity and actual revision for dependent intents.

## M07 local durability

The browser keeps a device identity and separate IndexedDB databases for verified owners. Every owner transaction checks its access token, generation, and trust age. Switching accounts, opting out of offline access, or accepting logout fences old readers. The owner lock and pending logout marker commit together. The device reconciles an interrupted logout after a restart. The queued revoke is bound to the verified account and non-credential session instance. The server keeps ownership and session authority in the verified HttpOnly cookie.

Capture updates the projected entity, durable outbox, and local sequence in one transaction. Sealing records canonical bytes, SHA-256, device, epoch, and original grant. Web Crypto runs outside the IndexedDB transaction. Before saving the seal a new transaction rechecks the fence and mutation contents. ACK applies the exact canonical predecessor and preserves the later draft. A successful no-op receipt can include the canonical entity without emitting a change log entry. Pull keeps dirty projections separate from monotonic server shadow values.

Unsupported old records enter an owner-scoped quarantine for recovery. Local verification uses native Chromium IndexedDB, including synthetic quota exceptions during actual transactions. M09 verifies cold launch of a cached app shell and bounded worker coordination.

## M09 offline shell and foreground leadership

NGINX serves a versioned service worker from a revalidated path. The worker caches only the public shell and its build-matched hashed files. Protected requests bypass the service worker cache. Waiting versions activate after previous tabs close. Offline preparation binds the verified app build and dataset to an active owner generation in IndexedDB. A protected authorization denial locks the matching local session fence.

Foreground tabs using Web Locks and fallback tabs contend for the same persisted IndexedDB lease. Every worker transaction rechecks the account, generation, and lease token. BroadcastChannel and reconnect or visibility events prompt checks. The service worker only serves shell files. Chromium is covered by the local verification suites.

## M12 workflow and decision draft

The shared workflow rules check each completed stage in order. Forward movement is adjacent. Backward movement preserves draft values and leaving Review requires a fresh review. The context owns the latest completed milestone and committed provenance. The workflow owns the active stage and review-required flag. The scenario choice and decision choice cover separate steps.

Authoritative forward transitions write the workflow and context in one command group. Edits to relevant reviewed dependencies set the workflow review requirement transactionally. Browser transitions capture which prerequisite intents and revisions the user had reviewed. Those intents may finish independently, and their exact canonical acknowledgement supplies the revision before sealing. Later edits keep their own outbox identities. Each successive workflow receipt can advance a queued context edit only through its exact causal revision.

## M13 synchronization stream

Every pull uses one repeatable-read owner snapshot and verifies the live session. The response ends on a committed command boundary and counts the full response against the byte cap. An absent cursor starts at sequence zero only while the full history remains. A seven-day cursor is bound to owner, epoch, and sequence. A separate seven-day replay grant is bound to owner, device, and epoch. Cursor and grant authentication use distinct HMAC domains.

An expired grant can retrieve an exactly matching receipt with current owner authority. The owner counter lock also protects receipt cleanup. Change and eligible receipt history is retained for at least 30 days. Applied predecessor receipts remain for at least 37 days to cover the 30-day dependency lookback and any live seven-day grant. Retired, owner-scoped mutation IDs remain as compact markers after payload cleanup, including across grant renewal. No startup process prunes data.

## M15 snapshot recovery and M16 conflict review

A recovery snapshot binds owner scope, canonical projection and stream high-water to one repeatable-read transaction. Browser cutover checks overlapping canonical revisions as well as the cursor. The previous generation remains readable until the switch transaction commits. A held recovery disposition remains visible after reload. An old-epoch intent requires review, and a new request requires proof that the original same-epoch grant expired without applying.

Conflict review displays immutable source copies alongside the latest canonical entity and workspace revision. The confirmed resolution is stored locally with a stable request ID. The owner command transaction verifies both reviewed revisions before applying an allowlisted choice and emitting the canonical changes and resolution marker. Either an acknowledgement or ordered pull can reconcile the proven source intent. Later dependent drafts remain held for local review with their raw edits preserved.
