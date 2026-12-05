# PostgreSQL state and migration boundaries

```mermaid
erDiagram
    USERS ||--o{ AUTH_SESSIONS : authenticates
    USERS ||--o{ WORKSPACES : owns
    USERS ||--|| USER_SYNC_COUNTERS : orders
    WORKSPACES ||--o{ WORKSPACE_MEMBERS : grants
    WORKSPACES ||--|| CONTEXTS : contains
    WORKSPACES ||--|| DOCUMENTS : contains
    WORKSPACES ||--o{ CHART_CONFIGS : contains
    WORKSPACES ||--|| SCENARIOS : contains
    WORKSPACES ||--|| WORKFLOW_STATES : contains
    WORKSPACES ||--|| DECISION_DRAFTS : contains
    WORKSPACES ||--|| OPERATIONAL_STATES : contains
    WORKSPACES ||--o{ SYNC_MUTATIONS : records
    WORKSPACES ||--o{ CHANGE_LOG : projects
    WORKSPACES ||--o{ SYNC_CONFLICTS : preserves
    WORKSPACES ||--o| ACTION_RECEIPTS : submits
```

SQL keeps ownership, foreign keys, revisions, change order, and receipt identity. Seven state document types use JSONB. The SQL constraints guard the object envelope, referential integrity, and essential byte and revision limits. The strict shared contracts validate full document values on repository reads and writes. Operational state has a stored generated chart key that enforces a same-workspace foreign key against the JSONB selection.

The API repository maps PostgreSQL bigints to decimal strings without passing through JavaScript numbers. It accepts the transaction client from the caller. An update requires the expected revision and advances it by one. The command executor is responsible for the owner lock, authorization, full workspace invariants, the change log, and the idempotency receipt in the same transaction.

The migration runner applies ordered SQL files under a PostgreSQL transaction advisory lock. It stores file names and SHA-256 checksums. Previously applied history must match an exact prefix of the current files. The API readiness probe requires a current history and a live database. A canonical state migration that changes a value must advance that entity revision and publish an ordered change.

The isolated test project applies SQL before API startup, runs repository and constraint checks inside the private data network, then runs a disposable PostgreSQL dump and restore into a separate test database. Keep application state, revisions, counters, changes, and receipts in complete backups. The M21 drill verifies recovery with existing application state and epoch rotation.
