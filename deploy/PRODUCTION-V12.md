# Explicit production v12 and Zhihu login

Use Node 24.11.1 or a verified compatible Node24 release, one application instance,
local persistent SQLite storage and a persistent upload directory. The v12 mode
is enabled only with the explicit settings in `production.env.example`.

Default v8 and all historical isolated development modes retain their old guards.
Production-v12 initializes an empty database or opens an existing v12 database.
It deliberately refuses to upgrade an existing v1-v11 database at application
startup. Do not change `user_version`, delete database/WAL files, remove guards,
or open an active historical database to force a cutover. Existing installations
need a separately reviewed offline migration, consistent backup and paired restore.
The initial Hong Kong deployment uses a new empty database; c01 and earlier
development databases are not imported.

Before release: `npm ci`, lint, serial tests, contract/mailbox checks, and
`npx next build --webpack`. jsdom is declared as a development dependency for CI.
Keep `contracts/schema.sql`, public assets and runtime dependencies in the release.
Use a fixed commit, retain the previous release, and keep data outside code.

`kanshan-production.service` runs as an unprivileged user on loopback port 3000.
Create `/var/lib/kanshan/uploads` and `/var/lib/kanshan/backups`, owned by `kanshan`.
Write `/etc/kanshan.env` with root ownership and mode0600; it contains the real
server-side secrets. The service reads it through systemd. Never include this file
in an artifact, repository, workflow log, or browser response.

Terminate HTTPS at Nginx and forward Host and X-Forwarded-Proto correctly.
Set `access_log off` for `/auth/callback` so authorization codes are not logged.
The callback URL is configured on both the app and Zhihu dashboard, exactly equal.
Do not expose port3000. Start/callback responses disable caching and referrers.

OAuth uses strict state, a browser-binding HttpOnly/Secure cookie, a ten-minute
single-use pending attempt, server-side token exchange and verified `/user` identity.
The numeric uid is parsed losslessly and stored as an opaque string. A platform
callback without state is rejected explicitly; it is not accepted as a weaker
production login. Final authorization is performed by the human user.

Application owners/sessions live in SQLite. Provider tokens are held only in the
single Node process. A restart or provider expiry requires reauthorization to read
provider data; existing adopted dogs remain attached to the persistent owner.
The UI supplies a reauthorization action. User-data calls always carry the current
user OAuth token and never silently fall back to the CLI owner's data.

Verify public health, login redirect/cookies, callback failures, origin rejection,
actual authorization, adoption and account isolation, production v12 capabilities,
photos/blocking, restart persistence and the two-phone flow separately. A 200 health
response, a mock OAuth test or a successful build does not establish those results.

Backups must be consistent SQLite snapshots including the relevant uploaded files.
Pair backup/restore with its app SHA and schema. A code rollback must not point old
v8 code at a v12 database; switch a known compatible code/data pair under stopped
writes. No automatic schema downgrade or database deletion is provided.
