/** Appended by v13; the immutable v9 owner-message table stays unchanged. */
export const CHAT_REPLY_SQL = `
CREATE TABLE chat_reply (
  message_id TEXT PRIMARY KEY REFERENCES chat_message(id),
  status TEXT NOT NULL CHECK(status IN ('pending','failed','done')),
  claim_id TEXT,
  lease_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  reply_text TEXT,
  model_name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((status = 'pending' AND claim_id IS NOT NULL AND lease_until IS NOT NULL)
     OR (status <> 'pending' AND claim_id IS NULL AND lease_until IS NULL)),
  CHECK((status = 'done' AND reply_text IS NOT NULL AND length(reply_text) > 0)
     OR (status <> 'done' AND reply_text IS NULL))
) STRICT;
`
