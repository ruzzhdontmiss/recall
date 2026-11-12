-- Agent memory metadata (MCP integration).
--
-- Additive only: every column is nullable, so memories written by the existing
-- extraction pipeline keep working and are simply reported with null metadata.
-- `category` / `importance` are user-facing classification; `source` records the
-- attribution supplied by the client; `updated_at` records the last metadata or
-- content revision (distinct from `created_at`, which never changes).

ALTER TABLE memories ADD COLUMN category    TEXT;
ALTER TABLE memories ADD COLUMN importance  TEXT;
ALTER TABLE memories ADD COLUMN source      TEXT;
ALTER TABLE memories ADD COLUMN updated_at  TEXT;

CREATE INDEX idx_memories_container_source   ON memories (container_tag, source);
CREATE INDEX idx_memories_container_category ON memories (container_tag, category);