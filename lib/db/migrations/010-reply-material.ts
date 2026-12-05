import type { Migration } from '../migrations.ts'

/** B8 is opt-in. This table never changes the public Wish source contract. */
export const REPLY_MATERIAL_V10_SQL = `
CREATE TABLE IF NOT EXISTS reply_material (
  id TEXT PRIMARY KEY NOT NULL CHECK(length(id)>0),
  reply_id TEXT NOT NULL UNIQUE REFERENCES reply(id),
  dog_id TEXT NOT NULL REFERENCES dog(id),
  text TEXT NOT NULL CHECK(length(trim(text)) BETWEEN 1 AND 200),
  category TEXT NOT NULL CHECK(category IN ('自然风景','城市角落','手作与食物','人与故事','动物与植物','冷知识')),
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  consumed_trip_id TEXT UNIQUE REFERENCES trip(id),
  consumed_at TEXT,
  CHECK((consumed_trip_id IS NULL) = (consumed_at IS NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS reply_material_processing (
 reply_id TEXT PRIMARY KEY NOT NULL REFERENCES reply(id),
 dog_id TEXT NOT NULL REFERENCES dog(id),
 state TEXT NOT NULL CHECK(state IN ('pending','skipped','failed','materialized')),
 reason TEXT CHECK(reason IS NULL OR reason IN ('no-searchable-intent','blocked','write-failed','source-unavailable')),
 attempt_count INTEGER NOT NULL CHECK(attempt_count>=0),
 updated_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS reply_material_processing_source BEFORE INSERT ON reply_material_processing
BEGIN
 SELECT RAISE(ABORT,'reply material processing: source must belong to dog') WHERE NOT EXISTS (
  SELECT 1 FROM reply r LEFT JOIN invitation i ON i.id=r.invitation_id
  LEFT JOIN exchange e ON e.id=r.exchange_id WHERE r.id=NEW.reply_id
  AND ((r.invitation_id IS NOT NULL AND r.exchange_id IS NULL AND i.dog_id=NEW.dog_id)
    OR (r.exchange_id IS NOT NULL AND r.invitation_id IS NULL AND e.to_dog=NEW.dog_id AND e.delivered_at IS NOT NULL))
 );
END;
CREATE TRIGGER IF NOT EXISTS reply_material_processing_identity BEFORE UPDATE ON reply_material_processing
WHEN NEW.reply_id IS NOT OLD.reply_id OR NEW.dog_id IS NOT OLD.dog_id OR NEW.attempt_count<OLD.attempt_count
BEGIN SELECT RAISE(ABORT,'reply material processing: immutable source or attempt rollback'); END;
CREATE TRIGGER IF NOT EXISTS reply_material_processing_materialized_insert BEFORE INSERT ON reply_material_processing
WHEN NEW.state='materialized' AND NOT EXISTS (SELECT 1 FROM reply_material WHERE reply_id=NEW.reply_id AND dog_id=NEW.dog_id)
BEGIN SELECT RAISE(ABORT,'reply material processing: materialized requires real material'); END;
CREATE TRIGGER IF NOT EXISTS reply_material_processing_materialized_update BEFORE UPDATE ON reply_material_processing
WHEN NEW.state='materialized' AND NOT EXISTS (SELECT 1 FROM reply_material WHERE reply_id=NEW.reply_id AND dog_id=NEW.dog_id)
BEGIN SELECT RAISE(ABORT,'reply material processing: materialized requires real material'); END;
CREATE INDEX IF NOT EXISTS idx_reply_material_pending ON reply_material(dog_id,created_at,id)
 WHERE revoked_at IS NULL AND consumed_trip_id IS NULL;
CREATE TRIGGER IF NOT EXISTS reply_material_source_insert BEFORE INSERT ON reply_material
BEGIN
 SELECT RAISE(ABORT,'reply material: source must belong to dog') WHERE NOT EXISTS (
  SELECT 1 FROM reply r LEFT JOIN invitation i ON i.id=r.invitation_id
  LEFT JOIN exchange e ON e.id=r.exchange_id WHERE r.id=NEW.reply_id
  AND ((r.invitation_id IS NOT NULL AND r.exchange_id IS NULL AND i.dog_id=NEW.dog_id)
    OR (r.exchange_id IS NOT NULL AND r.invitation_id IS NULL AND e.to_dog=NEW.dog_id AND e.delivered_at IS NOT NULL))
 );
 SELECT RAISE(ABORT,'reply material: cannot insert already consumed')
 WHERE NEW.consumed_trip_id IS NOT NULL OR NEW.consumed_at IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS reply_material_identity BEFORE UPDATE ON reply_material
WHEN NEW.id IS NOT OLD.id OR NEW.reply_id IS NOT OLD.reply_id OR NEW.dog_id IS NOT OLD.dog_id
 OR NEW.text IS NOT OLD.text OR NEW.category IS NOT OLD.category OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT,'reply material: source and content are immutable'); END;
CREATE TRIGGER IF NOT EXISTS reply_material_revoke BEFORE UPDATE OF revoked_at ON reply_material
WHEN OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NOT OLD.revoked_at
BEGIN SELECT RAISE(ABORT,'reply material: revocation is immutable'); END;
CREATE TRIGGER IF NOT EXISTS reply_material_consume BEFORE UPDATE OF consumed_trip_id,consumed_at ON reply_material
BEGIN
 SELECT RAISE(ABORT,'reply material: first consumption is immutable')
 WHERE OLD.consumed_trip_id IS NOT NULL AND (NEW.consumed_trip_id IS NOT OLD.consumed_trip_id OR NEW.consumed_at IS NOT OLD.consumed_at);
 SELECT RAISE(ABORT,'reply material: consumption requires same dog done trip')
 WHERE NEW.consumed_trip_id IS NOT NULL AND (NEW.revoked_at IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM trip WHERE id=NEW.consumed_trip_id AND dog_id=NEW.dog_id AND status='done'
 ));
END;
CREATE TRIGGER IF NOT EXISTS reply_material_history BEFORE DELETE ON reply_material
BEGIN SELECT RAISE(ABORT,'reply material: preserve history'); END;
`
export const replyMaterialMigration: Migration = {
 version: 10, name: 'private reply materials and stable source provenance',
 sql(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chat_message'").get()) {
   throw new Error('B8 v10 requires the registered chat v9 predecessor')
  }
  return REPLY_MATERIAL_V10_SQL
 },
}
