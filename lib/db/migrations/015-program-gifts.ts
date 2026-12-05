import type { Migration } from '../migrations.ts'

/** Append only. No historical journey is backfilled or old exchange rewritten. */
export const programGiftMigration: Migration = {
  version: 15,
  name: 'trusted virtual journey acquisitions and automatic gift receipts',
  sql: `
CREATE TABLE trip_program_journey (
  trip_id TEXT PRIMARY KEY REFERENCES trip(id),
  dog_id TEXT NOT NULL REFERENCES dog(id),
  route_id TEXT NOT NULL,
  item_id TEXT,
  catalog_revision TEXT NOT NULL,
  happened_at TEXT NOT NULL
);
CREATE TRIGGER trip_program_journey_running_insert BEFORE INSERT ON trip_program_journey
WHEN NOT EXISTS (SELECT 1 FROM trip t JOIN dog d ON d.id=t.dog_id
  WHERE t.id=NEW.trip_id AND t.dog_id=NEW.dog_id AND t.status='running'
    AND d.is_sample=0 AND d.owner_id IS NOT NULL AND t.started_at IS NOT NULL
    AND julianday(NEW.happened_at)>=julianday(t.started_at))
BEGIN SELECT RAISE(ABORT,'Program journey requires its own running owner trip'); END;
CREATE TRIGGER trip_program_journey_immutable_update BEFORE UPDATE ON trip_program_journey
BEGIN SELECT RAISE(ABORT,'Program journey is immutable'); END;
CREATE TRIGGER trip_program_journey_immutable_delete BEFORE DELETE ON trip_program_journey
BEGIN SELECT RAISE(ABORT,'Program journey is immutable'); END;
CREATE TABLE trip_gift_receipt (
  trip_id TEXT PRIMARY KEY REFERENCES trip(id),
  dog_id TEXT NOT NULL REFERENCES dog(id),
  peer_dog_id TEXT REFERENCES dog(id),
  source_find_id TEXT UNIQUE REFERENCES find(id),
  catalog_revision TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('sent','skipped')),
  reason TEXT NOT NULL,
  exchange_id TEXT UNIQUE REFERENCES exchange(id),
  created_at TEXT NOT NULL,
  CHECK((outcome='sent' AND peer_dog_id IS NOT NULL AND source_find_id IS NOT NULL AND exchange_id IS NOT NULL AND reason='SENT')
    OR (outcome='skipped' AND exchange_id IS NULL))
);
CREATE TRIGGER trip_gift_receipt_running_insert BEFORE INSERT ON trip_gift_receipt
WHEN NOT EXISTS (SELECT 1 FROM trip t WHERE t.id=NEW.trip_id AND t.dog_id=NEW.dog_id
  AND t.status='running' AND julianday(NEW.created_at)>=julianday(t.started_at))
BEGIN SELECT RAISE(ABORT,'Gift receipt requires its own running trip'); END;
CREATE TRIGGER trip_gift_receipt_sent_insert BEFORE INSERT ON trip_gift_receipt
WHEN NEW.outcome='sent' AND NOT EXISTS (
  SELECT 1 FROM trip_program_journey j JOIN trip_encounter e ON e.trip_id=j.trip_id
  JOIN find f ON f.id=NEW.source_find_id AND f.trip_id=j.trip_id
  JOIN exchange x ON x.id=NEW.exchange_id
  WHERE j.trip_id=NEW.trip_id AND j.dog_id=NEW.dog_id AND j.item_id IS NOT NULL
    AND j.catalog_revision=NEW.catalog_revision AND e.outcome='met' AND e.peer_dog_id=NEW.peer_dog_id
    AND x.from_dog=NEW.dog_id AND x.to_dog=NEW.peer_dog_id AND x.kind='gift'
    AND json_extract(x.payload,'$.sourceFindId')=f.id)
BEGIN SELECT RAISE(ABORT,'Gift receipt does not match source, encounter and exchange'); END;
CREATE TRIGGER trip_gift_receipt_immutable_update BEFORE UPDATE ON trip_gift_receipt
BEGIN SELECT RAISE(ABORT,'Gift outcome is immutable'); END;
CREATE TRIGGER trip_gift_receipt_immutable_delete BEFORE DELETE ON trip_gift_receipt
BEGIN SELECT RAISE(ABORT,'Gift outcome is immutable'); END;
`,
}
