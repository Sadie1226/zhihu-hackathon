import type { Migration } from '../migrations.ts'

/** A deny receipt for legitimate exchanges without a relation, never an encounter. */
export const PARTNER_BLOCK_V11_SQL = `
CREATE TABLE partner_block (
  dog_a TEXT NOT NULL REFERENCES dog(id),
  dog_b TEXT NOT NULL REFERENCES dog(id),
  source_exchange_id TEXT NOT NULL REFERENCES exchange(id),
  actor_dog_id TEXT NOT NULL REFERENCES dog(id),
  blocked_at TEXT NOT NULL CHECK(length(blocked_at) > 0),
  PRIMARY KEY (dog_a, dog_b),
  CHECK(dog_a < dog_b),
  CHECK(actor_dog_id IN (dog_a, dog_b))
) STRICT;
CREATE TRIGGER partner_block_source BEFORE INSERT ON partner_block
BEGIN
  SELECT RAISE(ABORT, 'partner block requires an arrived incoming source') WHERE NOT EXISTS (
    SELECT 1 FROM exchange e WHERE e.id=NEW.source_exchange_id
      AND e.delivered_at IS NOT NULL AND e.to_dog=NEW.actor_dog_id
      AND ((e.from_dog=NEW.dog_a AND e.to_dog=NEW.dog_b)
        OR (e.from_dog=NEW.dog_b AND e.to_dog=NEW.dog_a))
  );
END;
`

export const partnerBlockMigration: Migration = {
  version: 11,
  name: 'partner block receipts without manufactured encounter history',
  sql(db) {
    for (const name of ['chat_message', 'reply_material', 'reply_material_processing']) {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)) {
        throw new Error('Partner block v11 requires the registered v9/v10 predecessors')
      }
    }
    return PARTNER_BLOCK_V11_SQL
  },
}
