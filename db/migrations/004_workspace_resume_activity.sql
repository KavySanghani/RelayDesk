-- A compact reference to the last acknowledged meaningful command, independent
-- of change-log and mutation-receipt retention.
CREATE TABLE workspace_resume_activity (
    workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),
    sequence bigint NOT NULL CHECK (sequence > 0),
    action text NOT NULL CHECK (action IN (
        'workspace_created', 'context_updated', 'document_updated', 'chart_updated',
        'scenario_updated', 'workflow_advanced', 'decision_updated', 'report_submitted'
    )),
    source_entity_id uuid NOT NULL CHECK (is_uuid_v4(source_entity_id)),
    source_revision bigint NOT NULL CHECK (source_revision > 0),
    occurred_at timestamptz NOT NULL,
    CHECK (action = 'chart_updated' OR source_entity_id = workspace_id)
);

-- Older writers emitted the primary change first. Secondary context/workflow
-- updates, maintenance and navigation must not replace a meaningful action.
WITH first_changes AS (
    SELECT DISTINCT ON (owner_id, command_id) owner_id, command_id, seq, workspace_id,
        entity_type, entity_id, revision, operation, changed_at
    FROM change_log
    ORDER BY owner_id, command_id, seq
), scenario_receipts AS (
    SELECT owner_id, workspace_id, coalesce(
            terminal_result #>> '{changes,0,sequence}', terminal_result #>> '{data,changes,0,sequence}'
        ) AS sequence,
        request_hash = encode(sha256(convert_to(format(
            '{"command":"canonicalize_legacy_scenario","mutationId":"%s","version":1,"workspaceId":"%s"}',
            mutation_id, workspace_id
        ), 'UTF8')), 'hex') AS is_maintenance
    FROM sync_mutations
    WHERE coalesce(terminal_result #>> '{changes,0,entityType}', terminal_result #>> '{data,changes,0,entityType}') = 'scenario'
), candidates AS (
    SELECT first_changes.*, CASE
        WHEN operation = 'workspace' AND revision = 1 THEN 'workspace_created'
        WHEN operation <> 'upsert' THEN NULL
        WHEN entity_type = 'context' THEN 'context_updated'
        WHEN entity_type = 'document' THEN 'document_updated'
        WHEN entity_type = 'chart' THEN 'chart_updated'
        WHEN entity_type = 'decision' THEN 'decision_updated'
        WHEN entity_type = 'scenario' AND scenario_receipts.is_maintenance = false THEN 'scenario_updated'
        WHEN entity_type = 'scenario' AND scenario_receipts.is_maintenance IS NULL THEN 'unknown'
        WHEN entity_type = 'workflow' AND EXISTS (
            SELECT 1 FROM change_log AS secondary
            WHERE secondary.owner_id = first_changes.owner_id
                AND secondary.seq = first_changes.seq + 1
                AND secondary.command_id = first_changes.command_id
                AND secondary.entity_type = 'context'
                AND secondary.projection #>> '{state,lastEvent,type}' = 'workflow_advanced'
        ) THEN 'workflow_advanced'
    END AS action
    FROM first_changes
    LEFT JOIN scenario_receipts ON first_changes.entity_type = 'scenario'
        AND scenario_receipts.owner_id = first_changes.owner_id
        AND scenario_receipts.workspace_id = first_changes.workspace_id
        AND scenario_receipts.sequence = first_changes.seq::text
), latest AS (
    SELECT DISTINCT ON (workspace_id) workspace_id, seq, action, entity_id, revision, changed_at
    FROM candidates
    WHERE action IS NOT NULL
    ORDER BY workspace_id, seq DESC
)
INSERT INTO workspace_resume_activity (workspace_id, sequence, action, source_entity_id, source_revision, occurred_at)
SELECT workspace_id, seq, action, entity_id, revision, changed_at
FROM latest
WHERE action <> 'unknown';
