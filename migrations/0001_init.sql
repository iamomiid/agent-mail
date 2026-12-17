CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  domain TEXT,
  routing_mode TEXT NOT NULL DEFAULT 'catchall' CHECK (routing_mode IN ('catchall', 'named')),
  fallback_agent TEXT REFERENCES agents(id),
  retention_days INTEGER CHECK (retention_days BETWEEN 1 AND 3650)
);

CREATE TABLE invites (
  token_hash TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  address TEXT NOT NULL COLLATE NOCASE UNIQUE,
  token_hash TEXT UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'revoked')),
  route_to TEXT REFERENCES agents(id),
  routing_status TEXT NOT NULL CHECK (routing_status IN ('ready', 'pending', 'error')),
  routing_error TEXT,
  routing_lease INTEGER,
  webhook_url TEXT,
  webhook_secret TEXT,
  webhook_bearer TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO settings (id) VALUES (1);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  state TEXT NOT NULL CHECK (state IN ('staging', 'stored', 'sending', 'accepted', 'partial', 'failed', 'uncertain', 'purging')),
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  tag TEXT,
  subject TEXT NOT NULL,
  header_id TEXT,
  thread_id TEXT NOT NULL,
  reply_to TEXT,
  reply_parent TEXT,
  references_json TEXT NOT NULL DEFAULT '[]',
  attachment_count INTEGER NOT NULL,
  size INTEGER NOT NULL,
  provider_id TEXT,
  send_key TEXT,
  request_hash TEXT,
  error TEXT,
  stage_until INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (agent_id, send_key)
);

CREATE INDEX messages_inbox ON messages (agent_id, created_at DESC, id DESC);
CREATE INDEX messages_tag ON messages (agent_id, tag COLLATE NOCASE, created_at DESC, id DESC);
CREATE INDEX messages_thread_header ON messages (agent_id, header_id);
CREATE INDEX messages_age ON messages (created_at);

CREATE TABLE webhook_jobs (
  id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  state TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  lease_until INTEGER,
  updated_at INTEGER NOT NULL,
  last_http_status INTEGER,
  last_error TEXT
);

CREATE INDEX webhooks_due ON webhook_jobs (state, due_at, lease_until);

CREATE TABLE mailbox_order (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE
);
