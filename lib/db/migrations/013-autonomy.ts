import type { Migration } from '../migrations.ts'
import { CHAT_REPLY_SQL } from '../../messages/chat-schema.ts'

/** Additive only. Legacy Trip timestamps are never rewritten. */
export const autonomyMigration: Migration = { version: 13, name: 'durable autonomous trips and due return', sql: `${CHAT_REPLY_SQL}
CREATE TABLE autonomy_plan (
 dog_id TEXT PRIMARY KEY REFERENCES dog(id), owner_id TEXT NOT NULL REFERENCES owner(id),
 enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 last_slot TEXT, schedule TEXT NOT NULL DEFAULT '08:00,18:00' CHECK(schedule='08:00,18:00')
);
CREATE TABLE trip_task (
 trip_id TEXT PRIMARY KEY REFERENCES trip(id), owner_id TEXT NOT NULL REFERENCES owner(id),
 origin TEXT NOT NULL DEFAULT 'manual' CHECK(origin IN ('manual','autonomous')),
 return_due_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued'
 CHECK(state IN ('queued','working','waiting','retry','done','stopped')),
 attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL,
 lease_token TEXT, lease_until TEXT, last_error TEXT, created_at TEXT NOT NULL,
 test_early_at TEXT,
 CHECK((lease_token IS NULL) = (lease_until IS NULL))
);
CREATE INDEX trip_task_ready ON trip_task(state,next_attempt_at,lease_until);
INSERT INTO autonomy_plan(dog_id,owner_id,created_at,updated_at)
 SELECT id,owner_id,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now')
 FROM dog WHERE is_sample=0 AND owner_id IS NOT NULL;
-- Existing running trips keep their actual departure and get the same 30-minute gate.
INSERT INTO trip_task(trip_id,owner_id,return_due_at,next_attempt_at,created_at)
 SELECT t.id,d.owner_id,strftime('%Y-%m-%dT%H:%M:%fZ',t.started_at,'+30 minutes'),
 strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now')
 FROM trip t JOIN dog d ON d.id=t.dog_id
 WHERE t.status='running' AND t.started_at IS NOT NULL AND d.is_sample=0 AND d.owner_id IS NOT NULL;
` }
