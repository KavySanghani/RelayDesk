CREATE INDEX sync_conflicts_open_page_idx
ON sync_conflicts (owner_id, created_at DESC, id DESC) WHERE status = 'open';
