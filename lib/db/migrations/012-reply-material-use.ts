import type { Migration } from '../migrations.ts'

export const REPLY_MATERIAL_USE_V12_SQL = `
CREATE TABLE trip_reply_material (
 trip_id TEXT PRIMARY KEY NOT NULL REFERENCES trip(id),
 dog_id TEXT NOT NULL REFERENCES dog(id),
 owner_id TEXT NOT NULL REFERENCES owner(id),
 material_id TEXT REFERENCES reply_material(id),
 fingerprint TEXT,
 selected_at TEXT NOT NULL,
 find_ids_json TEXT,
 confirmed_at TEXT,
 message_id TEXT REFERENCES message(id),
 consumed_at TEXT,
 CHECK((material_id IS NULL) = (fingerprint IS NULL)),
 CHECK((find_ids_json IS NULL) = (confirmed_at IS NULL)),
 CHECK((message_id IS NULL) = (consumed_at IS NULL)),
 CHECK(material_id IS NOT NULL OR (find_ids_json IS NULL AND message_id IS NULL)),
 CHECK(message_id IS NULL OR find_ids_json IS NOT NULL)
) STRICT;
CREATE INDEX idx_trip_reply_material_material ON trip_reply_material(material_id);
CREATE TRIGGER trip_reply_material_source BEFORE INSERT ON trip_reply_material
BEGIN
 SELECT RAISE(ABORT,'reply use: invalid trip scope') WHERE NOT EXISTS (
  SELECT 1 FROM trip t JOIN dog d ON d.id=t.dog_id
  WHERE t.id=NEW.trip_id AND t.dog_id=NEW.dog_id AND d.owner_id=NEW.owner_id
   AND d.is_sample=0 AND t.status='running' AND t.started_at=NEW.selected_at);
 SELECT RAISE(ABORT,'reply use: invalid material scope') WHERE NEW.material_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM reply_material m WHERE m.id=NEW.material_id AND m.dog_id=NEW.dog_id
   AND m.revoked_at IS NULL AND m.consumed_trip_id IS NULL);
 SELECT RAISE(ABORT,'reply use: evidence must be confirmed later') WHERE NEW.find_ids_json IS NOT NULL OR NEW.message_id IS NOT NULL;
END;
CREATE TRIGGER trip_reply_material_identity BEFORE UPDATE ON trip_reply_material
WHEN NEW.trip_id IS NOT OLD.trip_id OR NEW.dog_id IS NOT OLD.dog_id OR NEW.owner_id IS NOT OLD.owner_id
 OR NEW.material_id IS NOT OLD.material_id OR NEW.fingerprint IS NOT OLD.fingerprint OR NEW.selected_at IS NOT OLD.selected_at
BEGIN SELECT RAISE(ABORT,'reply use: immutable selection'); END;
CREATE TRIGGER trip_reply_material_evidence BEFORE UPDATE ON trip_reply_material
WHEN (OLD.find_ids_json IS NOT NULL AND (NEW.find_ids_json IS NOT OLD.find_ids_json OR NEW.confirmed_at IS NOT OLD.confirmed_at))
 OR (OLD.message_id IS NOT NULL AND (NEW.message_id IS NOT OLD.message_id OR NEW.consumed_at IS NOT OLD.consumed_at))
BEGIN SELECT RAISE(ABORT,'reply use: immutable confirmation'); END;
CREATE TRIGGER trip_reply_material_history BEFORE DELETE ON trip_reply_material
BEGIN SELECT RAISE(ABORT,'reply use: preserve history'); END;
`

export const replyMaterialUseMigration: Migration = {
 version: 12, name: 'private reply material adoption and confirmed consumption', sql: REPLY_MATERIAL_USE_V12_SQL,
}
