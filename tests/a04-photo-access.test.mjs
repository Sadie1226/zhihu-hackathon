import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { mailboxDatabase, ownedDog, insertExchange, createdAt } from './helpers/mailbox-fixtures.mjs'
import { closeoutMigrations } from '../lib/db/migrations-closeout.ts'
import { migrations } from '../lib/db/migrations.ts'
import { handlePhotoRead, handleBarePhotoRead } from '../lib/closeout/photos.ts'
import { makePhotoUrl } from '../app/(b)/b6-photo.ts'
import { revokeSession, issueOwnerSession } from '../lib/auth/session.ts'
import { blockPartner } from '../lib/social/relations.ts'

const imageBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
function fixture(t, versions = closeoutMigrations) {
  const { db } = mailboxDatabase(t, versions)
  const owner = ownedDog(db, 'dog_owned')
  const peer = ownedDog(db, 'dog_peer')
  const other = ownedDog(db, 'dog_other')
  const directory = mkdtempSync(join(tmpdir(), 'a04-photos-'))
  const root = resolve(tmpdir()) + sep
  assert.ok(directory.startsWith(root))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  function file(actor = owner) {
    const url = makePhotoUrl(actor.sessionId, 'image/png')
    const name = url.slice('/uploads/'.length)
    const path = join(directory, name)
    writeFileSync(path, imageBytes)
    return { url, name, path }
  }
  function exchange(id, from = peer, to = owner, arrived = true, image = null) {
    insertExchange(db, id, from.id, to.id, 1,
      { kind: 'gift', giftName: '纸船', note: '只是测试', imagePath: image })
    if (arrived) db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(createdAt, id)
    return id
  }
  function reply(id, source, image, invitation = false) {
    db.prepare(`INSERT INTO reply(id,exchange_id,invitation_id,text,photo_url,created_at)
      VALUES(?,?,?,?,?,?)`).run(id, invitation ? null : source, invitation ? source : null, '收到了', image, createdAt)
    return id
  }
  const req = (actor = owner, url = 'http://localhost/photo') => new Request(url, { headers: { cookie: actor.cookie } })
  const options = { directory }
  return { db, owner, peer, other, directory, file, exchange, reply, req, options }
}

test('A04: source-bound exchange Reply photo is shared only with both arrived participants', async t => {
  const f = fixture(t)
  const image = f.file()
  const source = f.exchange('source')
  f.reply('reply', source, image.url)
  const before = f.db.prepare('SELECT * FROM reply').get()
  for (const actor of [f.owner, f.peer]) {
    const response = await handlePhotoRead(f.req(actor), { kind: 'reply', id: 'reply' }, f.db, f.options)
    assert.equal(response.status, 200)
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), imageBytes)
    assert.equal(response.headers.get('Content-Type'), 'image/png')
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
    assert.equal(response.headers.get('Vary'), 'Cookie')
  }
  assert.equal((await handlePhotoRead(f.req(f.other), { kind: 'reply', id: 'reply' }, f.db, f.options)).status, 404)
  assert.equal((await handlePhotoRead(new Request('http://localhost/photo'), { kind: 'reply', id: 'reply' }, f.db, f.options)).status, 404)
  assert.deepEqual(f.db.prepare('SELECT * FROM reply').get(), before)
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('A04: invitation Reply photo is visible only to the invitation dog owner', async t => {
  const f = fixture(t)
  const image = f.file()
  f.db.prepare('INSERT INTO invitation(id,dog_id,text,created_at) VALUES(?,?,?,?)')
    .run('invitation', f.owner.id, '去看看', createdAt)
  f.reply('reply', 'invitation', image.url, true)
  assert.equal((await handlePhotoRead(f.req(), { kind: 'reply', id: 'reply' }, f.db, f.options)).status, 200)
  assert.equal((await handlePhotoRead(f.req(f.peer), { kind: 'reply', id: 'reply' }, f.db, f.options)).status, 404)
  assert.equal((await handleBarePhotoRead(f.req(), image.name, f.db, f.options)).status, 404)
})

test('A04: on-the-way gift photo retains sender original while recipient remains sealed', async t => {
  const f = fixture(t)
  const image = f.file(f.peer)
  f.exchange('pending', f.peer, f.owner, false, image.url)
  assert.equal((await handlePhotoRead(f.req(f.peer), { kind: 'exchange', id: 'pending' }, f.db, f.options)).status, 200)
  assert.equal((await handlePhotoRead(f.req(), { kind: 'exchange', id: 'pending' }, f.db, f.options)).status, 404)
  assert.equal((await handleBarePhotoRead(f.req(f.peer), image.name, f.db, f.options)).status, 404)
  f.db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(createdAt, 'pending')
  assert.equal((await handlePhotoRead(f.req(), { kind: 'exchange', id: 'pending' }, f.db, f.options)).status, 200)
})

test('A04: true D compatibility block denies Reply and gift photos for both directions without deleting files', async t => {
  const f = fixture(t)
  const image = f.file()
  f.exchange('source', f.peer, f.owner, true, image.url)
  f.reply('reply', 'source', image.url)
  const before = f.db.prepare('SELECT * FROM exchange').get()
  blockPartner(f.db, { request: f.req(), dogId: f.owner.id, exchangeId: 'source' })
  assert.equal(f.db.prepare('SELECT count(*) n FROM relation').get().n, 0)
  for (const actor of [f.owner, f.peer]) {
    assert.equal((await handlePhotoRead(f.req(actor), { kind: 'reply', id: 'reply' }, f.db, f.options)).status, 404)
    assert.equal((await handlePhotoRead(f.req(actor), { kind: 'exchange', id: 'source' }, f.db, f.options)).status, 404)
    assert.equal((await handleBarePhotoRead(f.req(actor), image.name, f.db, f.options)).status, 404)
  }
  assert.ok(existsSync(image.path))
  assert.deepEqual(readFileSync(image.path), Buffer.from(imageBytes))
  assert.deepEqual(f.db.prepare('SELECT * FROM exchange').get(), before)
})

test('A04: relation blocking also denies new source photo reads', async t => {
  const f = fixture(t)
  const image = f.file()
  f.exchange('source')
  f.reply('reply', 'source', image.url)
  f.db.prepare(`INSERT INTO relation VALUES('relation','dog_owned','dog_peer',?,?,1,1,?)`)
    .run(createdAt, createdAt, createdAt)
  assert.equal((await handlePhotoRead(f.req(), { kind: 'reply', id: 'reply' }, f.db, f.options)).status, 404)
})

test('A04: an allowed source cannot authorize a bare URL for the same image reused by a blocked source', async t => {
  const f = fixture(t)
  const image = f.file()
  f.exchange('blocked-source')
  f.exchange('allowed-source', f.other)
  f.reply('blocked-reply', 'blocked-source', image.url)
  f.reply('allowed-reply', 'allowed-source', image.url)
  blockPartner(f.db, { request: f.req(), dogId: f.owner.id, exchangeId: 'blocked-source' })
  assert.equal((await handlePhotoRead(f.req(f.other), { kind: 'reply', id: 'allowed-reply' }, f.db, f.options)).status, 200)
  assert.equal((await handlePhotoRead(f.req(f.peer), { kind: 'reply', id: 'blocked-reply' }, f.db, f.options)).status, 404)
  assert.equal((await handleBarePhotoRead(f.req(), image.name, f.db, f.options)).status, 404)
  assert.equal((await handleBarePhotoRead(f.req(f.other), image.name, f.db, f.options)).status, 404)
})

test('A04: completely unbound upload is a current-uploader-only draft preview in closeout11', async t => {
  const f = fixture(t)
  const image = f.file()
  assert.equal((await handleBarePhotoRead(f.req(), image.name, f.db, f.options)).status, 200)
  assert.equal((await handleBarePhotoRead(f.req(f.peer), image.name, f.db, f.options)).status, 404)
  assert.equal((await handleBarePhotoRead(new Request('http://localhost/photo'), image.name, f.db, f.options)).status, 404)
  revokeSession(f.req(), f.db)
  assert.equal((await handleBarePhotoRead(f.req(), image.name, f.db, f.options)).status, 404)
})

test('A04: default8 old capability reads remain explicit compatibility, not closeout privacy acceptance', async t => {
  const f = fixture(t, migrations)
  const image = f.file()
  const response = await handleBarePhotoRead(new Request('http://localhost/photo'), image.name, f.db, f.options)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'private, max-age=3600')
  assert.equal(f.db.prepare('PRAGMA user_version').get().user_version, 8)
})

test('A04: malformed filename, traversal, queries and non-GET requests never read bytes', async t => {
  const f = fixture(t)
  let reads = 0
  const options = { ...f.options, readBytes: async () => { reads++; return imageBytes } }
  for (const name of ['../secret.png', 'subdir/image.png', 's_short_1234567890abcdef.png']) {
    assert.equal((await handleBarePhotoRead(f.req(), name, f.db, options)).status, 404)
  }
  const image = f.file()
  assert.equal((await handleBarePhotoRead(f.req(f.owner, 'http://localhost/photo?owner=forged'), image.name, f.db, options)).status, 404)
  assert.equal((await handleBarePhotoRead(new Request('http://localhost/photo', { method: 'POST', headers: { cookie: f.owner.cookie } }), image.name, f.db, options)).status, 404)
  assert.equal(reads, 0)
})

test('A04: session revoked during file I/O rejects the already-read bytes', async t => {
  const f = fixture(t)
  const image = f.file()
  f.exchange('source')
  f.reply('reply', 'source', image.url)
  let reads = 0
  const result = await handlePhotoRead(f.req(), { kind: 'reply', id: 'reply' }, f.db, {
    ...f.options, readBytes: async () => {
      reads++
      assert.equal(f.db.isTransaction, false, 'no database transaction spans asynchronous I/O')
      revokeSession(f.req(), f.db)
      return imageBytes
    },
  })
  assert.equal(reads, 1)
  assert.equal(result.status, 404)
  assert.equal(await result.text(), 'Not Found')
})

test('A04: same-owner token replacement and new block during file I/O both reject', async t => {
  const f = fixture(t)
  const image = f.file()
  f.exchange('source')
  f.reply('reply', 'source', image.url)
  const result = await handlePhotoRead(f.req(), { kind: 'reply', id: 'reply' }, f.db, {
    ...f.options, readBytes: async () => {
      blockPartner(f.db, { request: f.req(), dogId: f.owner.id, exchangeId: 'source' })
      return imageBytes
    },
  })
  assert.equal(result.status, 404)
  // A mutable Request is possible at an internal handler boundary; retain the exact original token.
  const image2 = f.file()
  const request = f.req()
  const subject = f.db.prepare('SELECT provider_subject FROM owner WHERE id=?').get(f.owner.sessionId).provider_subject
  const another = issueOwnerSession(f.db, { provider: 'zhihu', subject }).setCookie.split(';')[0]
  const tokenChanged = await handleBarePhotoRead(request, image2.name, f.db, {
    ...f.options, readBytes: async () => { request.headers.set('cookie', another); return imageBytes },
  })
  assert.equal(tokenChanged.status, 404)
})

test('A04: source photo mutation and newly-bound draft during file I/O reject stale bytes', async t => {
  const f = fixture(t)
  const image = f.file()
  const changed = f.file()
  f.exchange('source')
  f.reply('reply', 'source', image.url)
  const response = await handlePhotoRead(f.req(), { kind: 'reply', id: 'reply' }, f.db, {
    ...f.options, readBytes: async () => {
      f.db.prepare('UPDATE reply SET photo_url=? WHERE id=?').run(changed.url, 'reply')
      return imageBytes
    },
  })
  assert.equal(response.status, 404)
  const draft = f.file()
  f.exchange('draft-source')
  const newlyBound = await handleBarePhotoRead(f.req(), draft.name, f.db, {
    ...f.options, readBytes: async () => { f.reply('draft-bound', 'draft-source', draft.url); return imageBytes },
  })
  assert.equal(newlyBound.status, 404)
  assert.equal(f.db.prepare('SELECT count(*) n FROM reply WHERE id=?').get('draft-bound').n, 1)
})

test('A04: corrupt gift payload cannot accidentally classify a submitted file as a safe unbound draft', async t => {
  const f = fixture(t)
  const image = f.file()
  f.exchange('source', f.peer, f.owner, true, image.url)
  f.db.prepare('UPDATE exchange SET payload=? WHERE id=?').run('{"kind":"gift"}', 'source')
  assert.equal((await handleBarePhotoRead(f.req(), image.name, f.db, f.options)).status, 404)
  assert.equal((await handlePhotoRead(f.req(), { kind: 'exchange', id: 'source' }, f.db, f.options)).status, 404)
})

test('A04: HEAD shares permission checks and emits no bytes; missing mapped file is not readable', async t => {
  const f = fixture(t)
  const image = f.file()
  f.exchange('source')
  f.reply('reply', 'source', image.url)
  const head = actor => new Request('http://localhost/photo', { method: 'HEAD', headers: { cookie: actor.cookie } })
  const response = await handlePhotoRead(head(f.owner), { kind: 'reply', id: 'reply' }, f.db, f.options)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Length'), String(imageBytes.byteLength))
  assert.equal((await response.arrayBuffer()).byteLength, 0)
  assert.equal((await handlePhotoRead(head(f.other), { kind: 'reply', id: 'reply' }, f.db, f.options)).status, 404)
  assert.ok(image.path.startsWith(f.directory + sep))
  rmSync(image.path)
  assert.equal((await handlePhotoRead(f.req(), { kind: 'reply', id: 'reply' }, f.db, f.options)).status, 404)
})
