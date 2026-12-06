import type { Migration } from '../migrations.ts'
export const runtimeRepairMigration: Migration = { version: 16, name: 'honest degraded returns and durable search budget', sql: `
CREATE TABLE trip_degraded_return (
 trip_id TEXT PRIMARY KEY REFERENCES trip(id), dog_id TEXT NOT NULL REFERENCES dog(id),
 owner_id TEXT NOT NULL REFERENCES owner(id), reason TEXT NOT NULL CHECK(reason IN ('QUOTA','SEARCH_UNAVAILABLE','INSUFFICIENT_FACTS')),
 ended_at TEXT NOT NULL, finds_json TEXT NOT NULL CHECK(json_valid(finds_json))
);
CREATE TRIGGER degraded_return_guard BEFORE INSERT ON trip_degraded_return WHEN NOT EXISTS (
 SELECT 1 FROM trip t JOIN dog d ON d.id=t.dog_id WHERE t.id=NEW.trip_id AND t.dog_id=NEW.dog_id
 AND d.owner_id=NEW.owner_id AND d.is_sample=0 AND t.status='done' AND t.ended_at=NEW.ended_at
) OR EXISTS(SELECT 1 FROM trip_discovery_receipt WHERE trip_id=NEW.trip_id)
BEGIN SELECT RAISE(ABORT,'Degraded return requires its own finished trip without normal receipt'); END;
CREATE TRIGGER degraded_return_no_update BEFORE UPDATE ON trip_degraded_return BEGIN SELECT RAISE(ABORT,'Immutable degraded return'); END;
CREATE TRIGGER degraded_return_no_delete BEFORE DELETE ON trip_degraded_return BEGIN SELECT RAISE(ABORT,'Immutable degraded return'); END;
CREATE TABLE search_quota_hold (day TEXT PRIMARY KEY, reason TEXT NOT NULL CHECK(reason='QUOTA'), created_at TEXT NOT NULL);
` }
