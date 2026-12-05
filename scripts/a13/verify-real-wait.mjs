import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { openAutonomyDatabase } from '../../lib/db/autonomy-mode.ts'
import { createTripService } from '../../lib/trips/service.ts'
import { createAutonomyWorker } from '../../lib/trips/autonomy-worker.ts'
import { fixtureSession } from '../../tests/helpers/owner-session.mjs'
import { insertDog } from '../../tests/helpers/mailbox-fixtures.mjs'

// Wall-clock observation in a newly created isolated DB. No clock/old SQL time edits.
const out = resolve(process.env.A13_REAL_WAIT_DIR ?? '.local/a13-real-wait')
mkdirSync(out, { recursive: true })
const resume = process.env.A13_REAL_WAIT_RESUME
const path = resume ? resolve(resume) : join(out, `real-wait-${Date.now()}.sqlite`)
assert.ok(path.startsWith(out + (process.platform === 'win32' ? '\\' : '/')), 'observation DB must be inside its dedicated output directory')
let db = openAutonomyDatabase(path)
let trip
if (resume) {
  const row = db.prepare("SELECT id,started_at FROM trip WHERE dog_id='real-wait-synthetic' AND status='running'").get()
  assert.ok(row, 'resume only the same existing running observation')
  trip = { id: row.id, startedAt: row.started_at }
} else {
  const owner = fixtureSession(db)
  insertDog(db, 'real-wait-synthetic', owner.sessionId)
  const lifecycle = createTripService(db)
  const created = lifecycle.create('real-wait-synthetic', owner.sessionId, 'auto')
  trip = lifecycle.start(created.id, owner.sessionId).trip
}
const started = Date.parse(trip.startedAt), due = started + 30 * 60_000
const observations = resume ? JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')).observations : []
if (resume) observations.push({ at: new Date().toISOString(), phase: 'observer-process-restarted-on-final-source-with-original-trip-times' })
const save = extra => writeFileSync(join(out, 'result.json'), JSON.stringify({ path, tripId: trip.id, startedAt: trip.startedAt,
  dueAt: new Date(due).toISOString(), observations, ...extra,
  scope: 'Actual wall-clock 30-minute wait in a new isolated DB, controlled search provider, worker restart. No physical phones, real OAuth or real search claim.' }, null, 2))
const provider = async () => ({ ok: true, httpStatus: 200, fetchedAt: new Date().toISOString(), items: [1, 2, 3].map(i => ({
  title: `隔离真实等待阅读${i}`, excerpt: '受控搜索协议资料，非真实知乎内容',
  sourceUrl: `https://www.zhihu.com/question/${98100 + i}`, sourceMode: 'live', authorityLevel: 1, voteUpCount: 2,
})) })
try {
  let worker = createAutonomyWorker(db, { provider })
  await worker.tick()
  assert.equal(db.prepare('SELECT status FROM trip WHERE id=?').get(trip.id).status, 'running')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM message WHERE trip_id=?').get(trip.id).n, 0)
  observations.push({ at: new Date().toISOString(), phase: 'prepared-still-running', elapsedMs: Date.now() - started })
  // A genuine process/database reconstruction: no old worker instance is reused.
  db.close(); db = openAutonomyDatabase(path); worker = createAutonomyWorker(db, { provider })
  observations.push({ at: new Date().toISOString(), phase: 'database-reopened-worker-recreated' })
  save({ passed: null, status: 'observing' })
  while (Date.now() < due) {
    await worker.tick()
    const row = db.prepare('SELECT status FROM trip WHERE id=?').get(trip.id)
    assert.equal(row.status, 'running', 'must remain running before real due time')
    assert.equal(db.prepare('SELECT COUNT(*) n FROM message WHERE trip_id=?').get(trip.id).n, 0)
    observations.push({ at: new Date().toISOString(), phase: 'waiting', elapsedMs: Date.now() - started })
    save({ passed: null, status: 'observing' })
    await setTimeout(Math.min(15_000, Math.max(1, due - Date.now())))
  }
  await worker.tick()
  const returned = db.prepare('SELECT status,started_at,ended_at FROM trip WHERE id=?').get(trip.id)
  assert.equal(returned.status, 'done')
  assert.equal(returned.started_at, trip.startedAt)
  assert.ok(Date.parse(returned.ended_at) - started >= 30 * 60_000)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM message WHERE trip_id=?').get(trip.id).n, 1)
  await worker.tick()
  assert.equal(db.prepare('SELECT COUNT(*) n FROM message WHERE trip_id=?').get(trip.id).n, 1)
  observations.push({ at: new Date().toISOString(), phase: 'done-and-replayed-once', endedAt: returned.ended_at })
  save({ passed: true, status: 'complete', elapsedMs: Date.parse(returned.ended_at) - started })
  console.log('Real 30-minute wait and restarted worker passed.')
} catch (error) { save({ passed: false, status: 'failed', error: String(error) }); throw error }
finally { db.close() }
