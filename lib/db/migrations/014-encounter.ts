import type { Migration } from '../migrations.ts'

/** One durable outcome per trip. Existing journeys are not backfilled. */
export const encounterMigration: Migration = {
  version: 14,
  name: 'one durable natural encounter per trip',
  sql: `
CREATE TABLE trip_encounter (
  trip_id TEXT PRIMARY KEY REFERENCES trip(id),
  dog_id TEXT NOT NULL REFERENCES dog(id),
  peer_dog_id TEXT REFERENCES dog(id),
  outcome TEXT NOT NULL CHECK(outcome IN ('met','empty')),
  created_at TEXT NOT NULL,
  CHECK((outcome='met' AND peer_dog_id IS NOT NULL AND peer_dog_id<>dog_id)
     OR (outcome='empty' AND peer_dog_id IS NULL))
);
CREATE TRIGGER trip_encounter_running_insert
BEFORE INSERT ON trip_encounter
WHEN NOT EXISTS (
  SELECT 1 FROM trip t WHERE t.id=NEW.trip_id AND t.dog_id=NEW.dog_id
    AND t.status='running' AND t.started_at IS NOT NULL
    AND julianday(NEW.created_at)>=julianday(t.started_at)
)
BEGIN SELECT RAISE(ABORT,'Encounter requires its own running trip and actual time'); END;
CREATE TRIGGER trip_encounter_immutable_update
BEFORE UPDATE ON trip_encounter
BEGIN SELECT RAISE(ABORT,'Encounter outcome is immutable'); END;
CREATE TRIGGER trip_encounter_immutable_delete
BEFORE DELETE ON trip_encounter
BEGIN SELECT RAISE(ABORT,'Encounter outcome is immutable'); END;
`,
}
