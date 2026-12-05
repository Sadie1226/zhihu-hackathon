import { DatabaseSync } from 'node:sqlite'

const db = new DatabaseSync(process.argv[2])
const now = new Date().toISOString()
const owners = db.prepare('SELECT id FROM owner ORDER BY created_at').all().map(row => row.id)
const insertTrip = db.prepare("INSERT INTO trip(id,dog_id,seq,status,trigger,created_at,started_at) VALUES(?,?,1,'running','auto',?,?)")

for (const [id, dog] of [['trip_http_a', 'dog_http_a'], ['trip_http_b', 'dog_http_b']]) {
  if (!db.prepare('SELECT 1 FROM trip WHERE id=?').get(id)) insertTrip.run(id, dog, now, now)
}
console.log(JSON.stringify({ owners, trips: db.prepare('SELECT id,dog_id,status FROM trip').all() }))
db.close()
