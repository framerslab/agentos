import { archiveSchemaSql } from '../../archive/SqlStorageMemoryArchive.js';
import { relationshipSchemaSql } from '../../../relationship/RelationshipStore.js';
import { brainIndexName, type BrainTableNames } from './brain-tables.js';

/** Table and index DDL in foreign-key dependency order. */
export function brainSchemaSql(tables: BrainTableNames, prefix: string): string[] {
  return [
    `
CREATE TABLE IF NOT EXISTS ${tables.brain_meta} (
  brain_id TEXT NOT NULL,
  key      TEXT NOT NULL,
  value    TEXT NOT NULL,
  PRIMARY KEY (brain_id, key)
);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.memory_traces} (
  brain_id        TEXT    NOT NULL,
  id              TEXT    NOT NULL,
  type            TEXT    NOT NULL,
  scope           TEXT    NOT NULL,
  content         TEXT    NOT NULL,
  embedding       BLOB,
  strength        REAL    NOT NULL DEFAULT 1.0,
  created_at      INTEGER NOT NULL,
  last_accessed   INTEGER,
  retrieval_count INTEGER NOT NULL DEFAULT 0,
  tags            TEXT    NOT NULL DEFAULT '[]',
  emotions        TEXT    NOT NULL DEFAULT '{}',
  metadata        TEXT    NOT NULL DEFAULT '{}',
  deleted         INTEGER NOT NULL DEFAULT 0,
  scope_id        TEXT    NOT NULL DEFAULT '',
  PRIMARY KEY (brain_id, id)
);

CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'memory_traces_brain_type')}
  ON ${tables.memory_traces} (brain_id, type, created_at DESC);
CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'memory_traces_brain_scope')}
  ON ${tables.memory_traces} (brain_id, scope);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.memory_scopes} (
  brain_id        TEXT   NOT NULL,
  scope           TEXT   NOT NULL,
  scope_id        TEXT   NOT NULL,
  kind            TEXT   NOT NULL,
  agent_id        TEXT   NOT NULL,
  created_at      BIGINT NOT NULL,
  compiled_at     BIGINT,
  rebuild_sources TEXT,
  PRIMARY KEY (brain_id, scope, scope_id)
);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.memory_pages} (
  brain_id     TEXT   NOT NULL,
  scope        TEXT   NOT NULL,
  scope_id     TEXT   NOT NULL,
  page_id      TEXT   NOT NULL,
  content      TEXT   NOT NULL,
  content_hash TEXT   NOT NULL,
  chunk_ids    TEXT   NOT NULL,
  updated_at   BIGINT NOT NULL,
  PRIMARY KEY (brain_id, scope, scope_id, page_id)
);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.memory_legacy_owner} (
  brain_id      TEXT   NOT NULL,
  agent_id      TEXT   NOT NULL,
  owner_key     TEXT   NOT NULL,
  attributed_at BIGINT NOT NULL,
  PRIMARY KEY (brain_id, agent_id)
);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.knowledge_nodes} (
  brain_id   TEXT    NOT NULL,
  id         TEXT    NOT NULL,
  type       TEXT    NOT NULL,
  label      TEXT    NOT NULL,
  properties TEXT    NOT NULL DEFAULT '{}',
  embedding  BLOB,
  confidence REAL    NOT NULL DEFAULT 1.0,
  source     TEXT    NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (brain_id, id)
);

CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'knowledge_nodes_brain_type')}
  ON ${tables.knowledge_nodes} (brain_id, type);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.knowledge_edges} (
  brain_id      TEXT    NOT NULL,
  id            TEXT    NOT NULL,
  source_id     TEXT    NOT NULL,
  target_id     TEXT    NOT NULL,
  type          TEXT    NOT NULL,
  weight        REAL    NOT NULL DEFAULT 1.0,
  bidirectional INTEGER NOT NULL DEFAULT 0,
  metadata      TEXT    NOT NULL DEFAULT '{}',
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (brain_id, id),
  FOREIGN KEY (brain_id, source_id) REFERENCES ${tables.knowledge_nodes}(brain_id, id),
  FOREIGN KEY (brain_id, target_id) REFERENCES ${tables.knowledge_nodes}(brain_id, id)
);

CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'knowledge_edges_brain_source')}
  ON ${tables.knowledge_edges} (brain_id, source_id);
CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'knowledge_edges_brain_target')}
  ON ${tables.knowledge_edges} (brain_id, target_id);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.documents} (
  brain_id     TEXT    NOT NULL,
  id           TEXT    NOT NULL,
  path         TEXT    NOT NULL,
  format       TEXT    NOT NULL,
  title        TEXT,
  content_hash TEXT    NOT NULL,
  chunk_count  INTEGER NOT NULL DEFAULT 0,
  metadata     TEXT    NOT NULL DEFAULT '{}',
  ingested_at  INTEGER NOT NULL,
  PRIMARY KEY (brain_id, id)
);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.document_chunks} (
  brain_id     TEXT    NOT NULL,
  id           TEXT    NOT NULL,
  document_id  TEXT    NOT NULL,
  trace_id     TEXT,
  content      TEXT    NOT NULL,
  chunk_index  INTEGER NOT NULL,
  page_number  INTEGER,
  embedding    BLOB,
  PRIMARY KEY (brain_id, id),
  FOREIGN KEY (brain_id, document_id) REFERENCES ${tables.documents}(brain_id, id),
  FOREIGN KEY (brain_id, trace_id) REFERENCES ${tables.memory_traces}(brain_id, id)
);

CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'document_chunks_brain_document')}
  ON ${tables.document_chunks} (brain_id, document_id, chunk_index);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.document_images} (
  brain_id    TEXT    NOT NULL,
  id          TEXT    NOT NULL,
  document_id TEXT    NOT NULL,
  chunk_id    TEXT,
  data        BLOB    NOT NULL,
  mime_type   TEXT    NOT NULL,
  caption     TEXT,
  page_number INTEGER,
  embedding   BLOB,
  PRIMARY KEY (brain_id, id),
  FOREIGN KEY (brain_id, document_id) REFERENCES ${tables.documents}(brain_id, id),
  FOREIGN KEY (brain_id, chunk_id) REFERENCES ${tables.document_chunks}(brain_id, id)
);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.consolidation_log} (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  brain_id    TEXT    NOT NULL,
  ran_at      INTEGER NOT NULL,
  pruned      INTEGER NOT NULL DEFAULT 0,
  merged      INTEGER NOT NULL DEFAULT 0,
  derived     INTEGER NOT NULL DEFAULT 0,
  compacted   INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'consolidation_log_brain_time')}
  ON ${tables.consolidation_log} (brain_id, ran_at DESC);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.retrieval_feedback} (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  brain_id   TEXT    NOT NULL,
  trace_id   TEXT    NOT NULL,
  signal     TEXT    NOT NULL,
  query      TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (brain_id, trace_id) REFERENCES ${tables.memory_traces}(brain_id, id)
);

CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'retrieval_feedback_brain_trace')}
  ON ${tables.retrieval_feedback} (brain_id, trace_id, created_at DESC);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.conversations} (
  brain_id   TEXT    NOT NULL,
  id         TEXT    NOT NULL,
  title      TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  metadata   TEXT    NOT NULL DEFAULT '{}',
  PRIMARY KEY (brain_id, id)
);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.messages} (
  brain_id        TEXT    NOT NULL,
  id              TEXT    NOT NULL,
  conversation_id TEXT    NOT NULL,
  role            TEXT    NOT NULL,
  content         TEXT    NOT NULL,
  created_at      INTEGER NOT NULL,
  metadata        TEXT    NOT NULL DEFAULT '{}',
  PRIMARY KEY (brain_id, id),
  FOREIGN KEY (brain_id, conversation_id) REFERENCES ${tables.conversations}(brain_id, id)
);

CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'messages_brain_conversation')}
  ON ${tables.messages} (brain_id, conversation_id, created_at);
`,
    reminderTableSql(tables.prospective_items),
    ...archiveSchemaSql(prefix),
    ...relationshipSchemaSql(tables, prefix),
  ];
}

/** The reminder table also used when a migration creates a store from its first row. */
export function reminderTableSql(table: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${table} (
  brain_id             TEXT    NOT NULL,
  id                   TEXT    NOT NULL,
  content              TEXT    NOT NULL,
  trigger_type         TEXT    NOT NULL,
  trigger_at           INTEGER,
  trigger_event        TEXT,
  cue_text             TEXT,
  cue_embedding        BLOB,
  similarity_threshold REAL    DEFAULT 0.7,
  importance           REAL    NOT NULL DEFAULT 0.5,
  triggered            INTEGER NOT NULL DEFAULT 0,
  recurring            INTEGER NOT NULL DEFAULT 0,
  source_trace_id      TEXT,
  agent_id             TEXT    NOT NULL,
  scope                TEXT    NOT NULL DEFAULT 'user',
  scope_id             TEXT,
  tier_rank            REAL,
  heard                INTEGER NOT NULL DEFAULT 0,
  created_at           INTEGER NOT NULL,
  PRIMARY KEY (brain_id, id)
);
`;
}
