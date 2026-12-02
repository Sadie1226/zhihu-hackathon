import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { migrations } from '../lib/db/migrations.ts'
import { handleTripCapabilities } from '../lib/trips/capabilities-http.ts'
import { revokeSession } from '../lib/auth/session.ts'

for (const [name, versions, expected] of [['default8', migrations, false], ['a4', a4Migrations, true]]) {
  test(`A6 capability ${name} authorizes current owner without changing schema or data`, async t => {
    const { db } = mailboxDatabase(t, versions), owner = ownedDog(db, 'a6_owner')
    const request = () => new Request('http://local.test/api/trips/capabilities', { headers: { cookie: owner.cookie } })
    const changes = () => db.prepare('SELECT total_changes() n').get().n
    const before = changes()
    const response = handleTripCapabilities(request(), db)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { advance: expected })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('vary'), 'Cookie')
    assert.equal(changes(), before)
    assert.equal(handleTripCapabilities(new Request('http://local.test/api/trips/capabilities'), db).status, 404)
    assert.equal(handleTripCapabilities(new Request('http://local.test/api/trips/capabilities?dogId=other', { headers: { cookie: owner.cookie } }), db).status, 409)
    revokeSession(request(), db)
    assert.equal(handleTripCapabilities(request(), db).status, 404)
  })
}
