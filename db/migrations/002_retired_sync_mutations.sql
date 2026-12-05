-- Preserve terminal mutation identity after its outcome has aged out.
CREATE TABLE retired_sync_mutations (
    owner_id uuid NOT NULL REFERENCES user_sync_counters(owner_id),
    mutation_id uuid NOT NULL CHECK (is_uuid_v4(mutation_id)),
    PRIMARY KEY (owner_id, mutation_id)
);
