CREATE FUNCTION is_uuid_v4(candidate uuid) RETURNS boolean
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
        SELECT substr(candidate::text, 15, 1) = '4'
           AND substr(candidate::text, 20, 1) IN ('8', '9', 'a', 'b');
    $$;

CREATE TABLE users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid() CHECK (is_uuid_v4(id)),
    email_normalized text NOT NULL UNIQUE CHECK (
        email_normalized = lower(btrim(email_normalized))
        AND char_length(email_normalized) BETWEEN 3 AND 254
    ),
    password_hash text NOT NULL CHECK (char_length(password_hash) BETWEEN 1 AND 512),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid() CHECK (is_uuid_v4(id)),
    user_id uuid NOT NULL REFERENCES users(id),
    token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
    revoked_at timestamptz
);

CREATE INDEX auth_sessions_user_expiry_idx ON auth_sessions (user_id, expires_at);

CREATE TABLE workspaces (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid() CHECK (is_uuid_v4(id)),
    owner_id uuid NOT NULL REFERENCES users(id),
    name text NOT NULL CHECK (char_length(btrim(name)) >= 1 AND char_length(name) <= 100),
    dataset_version integer NOT NULL CHECK (dataset_version > 0),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (owner_id, id)
);

CREATE INDEX workspaces_owner_status_updated_idx ON workspaces (owner_id, status, updated_at DESC);

CREATE TABLE workspace_members (
    workspace_id uuid NOT NULL REFERENCES workspaces(id),
    reviewer_id uuid NOT NULL REFERENCES users(id),
    granted_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, reviewer_id)
);

CREATE INDEX workspace_members_reviewer_workspace_idx ON workspace_members (reviewer_id, workspace_id);

-- Each document has an independent version and revision. The Node writer validates
-- exact fields, enum values, and the aggregate workspace wire size before commit.
CREATE TABLE contexts (
    workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),
    schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version > 0),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object' AND octet_length(state::text) <= 131072),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE documents (
    workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),
    schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version > 0),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object' AND octet_length(state::text) <= 131072),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        jsonb_typeof(state -> 'body') IS NOT DISTINCT FROM 'string'
        AND (state ->> 'format') IS NOT DISTINCT FROM 'plain-text'
        AND octet_length(state ->> 'body') <= 16384
    )
);

CREATE TABLE chart_configs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid() CHECK (is_uuid_v4(id)),
    workspace_id uuid NOT NULL REFERENCES workspaces(id),
    kind text NOT NULL CHECK (kind IN ('errorRate', 'requestVolume', 'latency')),
    schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version > 0),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object' AND octet_length(state::text) <= 131072),
    updated_at timestamptz NOT NULL DEFAULT now(),
    title_changed_revision bigint NOT NULL DEFAULT 1 CHECK (title_changed_revision BETWEEN 1 AND revision),
    color_changed_revision bigint NOT NULL DEFAULT 1 CHECK (color_changed_revision BETWEEN 1 AND revision),
    UNIQUE (workspace_id, kind),
    UNIQUE (workspace_id, id)
);

CREATE TABLE scenarios (
    workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),
    schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version > 0),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object' AND octet_length(state::text) <= 131072),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workflow_states (
    workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),
    schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version > 0),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object' AND octet_length(state::text) <= 131072),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        jsonb_typeof(state -> 'stage') IS NOT DISTINCT FROM 'string'
        AND (state ->> 'stage') IN ('collect', 'analyze', 'compare', 'decide', 'review', 'submitted')
        AND jsonb_typeof(state -> 'reviewRequired') IS NOT DISTINCT FROM 'boolean'
    )
);

CREATE TABLE decision_drafts (
    workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),
    schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version > 0),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object' AND octet_length(state::text) <= 131072),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE operational_states (
    workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),
    schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version > 0),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object' AND octet_length(state::text) <= 131072),
    updated_at timestamptz NOT NULL DEFAULT now(),
    -- The generated key is derived from JSONB solely for referential integrity.
    selected_chart_id uuid GENERATED ALWAYS AS ((state ->> 'selectedChartId')::uuid) STORED,
    CHECK (
        jsonb_typeof(state -> 'selectedChartId') IS NOT DISTINCT FROM 'string'
        OR jsonb_typeof(state -> 'selectedChartId') IS NOT DISTINCT FROM 'null'
    ),
    FOREIGN KEY (workspace_id, selected_chart_id) REFERENCES chart_configs(workspace_id, id)
);

CREATE TABLE user_sync_counters (
    owner_id uuid PRIMARY KEY REFERENCES users(id),
    last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    -- This is the first retained sequence, so sequence zero is a valid initial cursor.
    min_retained_seq bigint NOT NULL DEFAULT 1 CHECK (min_retained_seq > 0 AND min_retained_seq - 1 <= last_seq),
    epoch uuid NOT NULL DEFAULT gen_random_uuid() CHECK (is_uuid_v4(epoch))
);

CREATE TABLE change_log (
    owner_id uuid NOT NULL REFERENCES user_sync_counters(owner_id),
    seq bigint NOT NULL CHECK (seq > 0),
    workspace_id uuid NOT NULL,
    -- One server-generated identifier per committed command for atomic pull grouping.
    command_id uuid NOT NULL CHECK (is_uuid_v4(command_id)),
    entity_type text NOT NULL CHECK (entity_type IN (
        'context', 'document', 'chart', 'scenario', 'workflow', 'decision', 'operational',
        'workspace', 'conflict', 'action'
    )),
    entity_id uuid NOT NULL CHECK (is_uuid_v4(entity_id)),
    revision bigint NOT NULL CHECK (revision > 0),
    operation text NOT NULL CHECK (operation IN ('upsert', 'workspace', 'tombstone', 'conflictResolved', 'actionCommitted')),
    projection jsonb CHECK (
        projection IS NULL OR (
            jsonb_typeof(projection) = 'object' AND octet_length(projection::text) <= 131072
        )
    ),
    changed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, seq),
    FOREIGN KEY (owner_id, workspace_id) REFERENCES workspaces(owner_id, id),
    CHECK (operation NOT IN ('upsert', 'workspace') OR projection IS NOT NULL),
    CHECK (operation <> 'tombstone' OR projection IS NULL)
);

CREATE TABLE sync_mutations (
    owner_id uuid NOT NULL REFERENCES user_sync_counters(owner_id),
    mutation_id uuid NOT NULL CHECK (is_uuid_v4(mutation_id)),
    workspace_id uuid,
    request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    terminal_result jsonb NOT NULL CHECK (
        jsonb_typeof(terminal_result) = 'object' AND octet_length(terminal_result::text) <= 262144
    ),
    device_id uuid CHECK (is_uuid_v4(device_id)),
    grant_id uuid CHECK (is_uuid_v4(grant_id)),
    grant_epoch uuid CHECK (is_uuid_v4(grant_epoch)),
    grant_expires_at timestamptz,
    committed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, mutation_id),
    FOREIGN KEY (owner_id, workspace_id) REFERENCES workspaces(owner_id, id),
    CHECK (num_nonnulls(device_id, grant_id, grant_epoch, grant_expires_at) IN (0, 4))
);

CREATE INDEX sync_mutations_owner_committed_idx ON sync_mutations (owner_id, committed_at);

CREATE TABLE sync_conflicts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid() CHECK (is_uuid_v4(id)),
    owner_id uuid NOT NULL REFERENCES user_sync_counters(owner_id),
    workspace_id uuid NOT NULL,
    source_mutation_id uuid NOT NULL CHECK (is_uuid_v4(source_mutation_id)),
    entity_type text NOT NULL CHECK (entity_type IN (
        'context', 'document', 'chart', 'scenario', 'workflow', 'decision', 'operational'
    )),
    entity_id uuid NOT NULL CHECK (is_uuid_v4(entity_id)),
    base_value jsonb CHECK (
        base_value IS NULL OR (jsonb_typeof(base_value) = 'object' AND octet_length(base_value::text) <= 131072)
    ),
    local_value jsonb NOT NULL CHECK (
        jsonb_typeof(local_value) = 'object' AND octet_length(local_value::text) <= 131072
    ),
    server_value jsonb CHECK (
        server_value IS NULL OR (jsonb_typeof(server_value) = 'object' AND octet_length(server_value::text) <= 131072)
    ),
    reviewed_revision bigint CHECK (reviewed_revision > 0),
    target text NOT NULL CHECK (target IN ('active', 'archived', 'missing')),
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
    resolution_id uuid CHECK (is_uuid_v4(resolution_id)),
    created_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz,
    FOREIGN KEY (owner_id, workspace_id) REFERENCES workspaces(owner_id, id),
    UNIQUE (owner_id, source_mutation_id),
    UNIQUE (owner_id, resolution_id),
    CHECK ((status = 'resolved' AND num_nonnulls(resolution_id, resolved_at) = 2)
        OR (status = 'open' AND num_nonnulls(resolution_id, resolved_at) = 0))
);

CREATE INDEX sync_conflicts_owner_created_idx ON sync_conflicts (owner_id, created_at DESC);

CREATE TABLE action_receipts (
    owner_id uuid NOT NULL REFERENCES user_sync_counters(owner_id),
    action_id uuid NOT NULL CHECK (is_uuid_v4(action_id)),
    workspace_id uuid NOT NULL UNIQUE,
    epoch uuid NOT NULL CHECK (is_uuid_v4(epoch)),
    request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    expected_refs jsonb NOT NULL CHECK (
        CASE WHEN jsonb_typeof(expected_refs) = 'array'
             THEN jsonb_array_length(expected_refs) BETWEEN 1 AND 9
             ELSE false
        END
    ) CHECK (octet_length(expected_refs::text) <= 4096),
    report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object' AND octet_length(report::text) <= 131072),
    committed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, action_id),
    FOREIGN KEY (owner_id, workspace_id) REFERENCES workspaces(owner_id, id)
);

CREATE INDEX action_receipts_owner_committed_idx ON action_receipts (owner_id, committed_at);

CREATE FUNCTION reject_action_receipt_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
        RAISE EXCEPTION 'Action receipts are immutable' USING ERRCODE = '55000';
    END;
    $$;

CREATE TRIGGER action_receipts_immutable
    BEFORE UPDATE OR DELETE ON action_receipts
    FOR EACH ROW EXECUTE FUNCTION reject_action_receipt_mutation();
