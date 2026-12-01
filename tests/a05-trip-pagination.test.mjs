import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mailboxDatabase, ownedDog, insertDog } from './helpers/mailbox-fixtures.mjs'
import { closeoutMigrations } from '../lib/db/migrations-closeout.ts'
import { createTripService } from '../lib/trips/service.ts'
import { handleTripRequest } from '../lib/trips/http.ts'
import { revokeSession } from '../lib/auth/session.ts'

function setup(t, versions) {
  const { db } = mailboxDatabase(t, versions)
  const a = ownedDog(db, 'dog_a'), b = ownedDog(db, 'dog_b')
  const service = createTripService(db)
  function add(dog, seq) {
    // Equal timestamps make a timestamp-based cursor wrong; only per-dog seq orders history.
    const at = '2026-12-01T00:00:00.000Z'
    db.prepare(`INSERT INTO trip(id,dog_id,seq,status,trigger,created_at,started_at,ended_at)
      VALUES(?,?,?,'done','auto',?,?,?)`).run(`${dog.id}_${seq}`, dog.id, seq, at, at, at)
  }
  const request = (query = '', cookie = a.cookie) => new Request(`http://localhost/api/dogs/${a.id}/trips${query}`,
    { headers: { cookie } })
  const call = (query = '', cookie = a.cookie, id = a.id) =>
    handleTripRequest(request(query, cookie), 'list', id, () => db)
  return { db, a, b, service, add, request, call }
}

for (const [name, versions] of [['default8', undefined], ['explicit11', closeoutMigrations]]) {
  test(`A05 ${name}: 53 trips cross pages once, isolated per dog, with stable seq cursor and no writes`, async t => {
    const { db, a, b, service, add, call } = setup(t, versions)
    for (let seq = 1; seq <= 53; seq++) add(a, seq)
    for (let seq = 1; seq <= 7; seq++) add(b, seq)
    const before = db.prepare('SELECT * FROM trip ORDER BY dog_id,seq').all()
    const changes = db.prepare('SELECT total_changes() n').get().n
    const response = await call('?limit=50')
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('vary'), 'Cookie')
    const first = await response.json()
    assert.equal(first.trips.length, 50)
    assert.equal(first.nextBeforeSeq, 4)
    assert.deepEqual(first.trips.map(row => row.seq), Array.from({ length: 50 }, (_, i) => 53 - i))
    const second = await (await call(`?limit=50&beforeSeq=${first.nextBeforeSeq}`)).json()
    assert.deepEqual(second.trips.map(row => row.seq), [3, 2, 1])
    assert.equal(second.nextBeforeSeq, null)
    const all = [...first.trips, ...second.trips]
    assert.equal(new Set(all.map(row => row.id)).size, 53)
    assert.ok(all.every(row => row.dogId === a.id))
    assert.deepEqual(service.list(a.id, a.sessionId), first.trips.slice(0, 10))
    assert.deepEqual(service.list(a.id, a.sessionId, 50), first.trips)
    assert.equal(db.prepare('SELECT total_changes() n').get().n, changes)
    assert.deepEqual(db.prepare('SELECT * FROM trip ORDER BY dog_id,seq').all(), before)
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, name === 'default8' ? 8 : 11)
  })

  test(`A05 ${name}: inserting newer trips between pages cannot shift or duplicate older records`, async t => {
    const { a, add, call } = setup(t, versions)
    for (let seq = 1; seq <= 53; seq++) add(a, seq)
    const first = await (await call('?limit=20')).json()
    assert.equal(first.nextBeforeSeq, 34)
    add(a, 54); add(a, 55)
    const second = await (await call(`?limit=20&beforeSeq=${first.nextBeforeSeq}`)).json()
    const third = await (await call(`?limit=20&beforeSeq=${second.nextBeforeSeq}`)).json()
    const original = [...first.trips, ...second.trips, ...third.trips]
    assert.deepEqual(original.map(row => row.seq), Array.from({ length: 53 }, (_, i) => 53 - i))
    assert.equal(new Set(original.map(row => row.id)).size, 53)
    assert.equal(third.nextBeforeSeq, null)
    const refreshed = await (await call('?limit=20')).json()
    assert.deepEqual(refreshed.trips.slice(0, 2).map(row => row.seq), [55, 54])
  })

  test(`A05 ${name}: empty, exact final page, smallest cursor and max limit report a real terminal cursor`, async t => {
    const { a, add, call } = setup(t, versions)
    assert.deepEqual(await (await call()).json(), { trips: [], nextBeforeSeq: null })
    for (let seq = 1; seq <= 100; seq++) add(a, seq)
    const first = await (await call('?limit=50')).json()
    const second = await (await call('?limit=50&beforeSeq=51')).json()
    assert.equal(first.nextBeforeSeq, 51)
    assert.equal(second.trips.length, 50)
    assert.equal(second.nextBeforeSeq, null)
    assert.equal((await (await call('?limit=100')).json()).trips.length, 100)
    assert.equal((await (await call('?limit=100')).json()).nextBeforeSeq, null)
    assert.deepEqual(await (await call('?limit=50&beforeSeq=1')).json(), { trips: [], nextBeforeSeq: null })
    const defaultPage = await (await call()).json()
    assert.equal(defaultPage.trips.length, 10)
    assert.equal(defaultPage.nextBeforeSeq, 91)
  })

  test(`A05 ${name}: malformed/duplicate cursors and limits never widen reads or mutate history`, async t => {
    const { db, a, service, add, call } = setup(t, versions)
    add(a, 1)
    const before = db.prepare('SELECT * FROM trip').all()
    for (const query of [
      '?beforeSeq=', '?beforeSeq=0', '?beforeSeq=-1', '?beforeSeq=01', '?beforeSeq=1.0', '?beforeSeq=1.2',
      '?beforeSeq=%2B1', '?beforeSeq=1e2', '?beforeSeq=%201', '?beforeSeq=9007199254740992',
      '?beforeSeq=2&beforeSeq=3', '?limit=0', '?limit=101', '?limit=01', '?limit=1&limit=2',
      '?limit=1&owner_id=dog_b', '?beforeSeq=2&session_id=other',
    ]) {
      const response = await call(query)
      assert.equal(response.status, 409, query)
      const body = await response.json()
      assert.equal(body.code, 'CONFLICT')
      assert.equal(body.retriable, false)
      assert.equal('trips' in body, false)
    }
    for (const cursor of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => service.listPage(a.id, a.sessionId, 10, cursor), error => error.code === 'CONFLICT')
    }
    assert.equal(service.listPage(a.id, a.sessionId, 1, Number.MAX_SAFE_INTEGER).trips.length, 1)
    assert.deepEqual(db.prepare('SELECT * FROM trip').all(), before)
  })

  test(`A05 ${name}: each page checks current owner/session and sample or foreign dogs stay inaccessible`, async t => {
    const { db, a, b, add, request, call } = setup(t, versions)
    for (let seq = 1; seq <= 53; seq++) add(a, seq)
    add(b, 1)
    const first = await (await call('?limit=50')).json()
    assert.equal(first.nextBeforeSeq, 4)
    for (const cookie of ['', b.cookie]) {
      const denied = await call('?limit=50&beforeSeq=4', cookie)
      assert.equal(denied.status, 404)
      assert.ok(!(await denied.text()).includes('dog_a_'))
    }
    assert.equal((await call('?limit=50', a.cookie, b.id)).status, 404)
    insertDog(db, 'dog_seed', 'seed-session', 1)
    assert.equal((await call('?limit=50', a.cookie, 'dog_seed')).status, 404)
    const before = db.prepare('SELECT * FROM trip ORDER BY id').all()
    revokeSession(request(), db)
    assert.equal((await call('?limit=50&beforeSeq=4')).status, 404)
    assert.deepEqual(db.prepare('SELECT * FROM trip ORDER BY id').all(), before)
    assert.equal((await call('?limit=50', b.cookie, b.id)).status, 200)
  })
}
