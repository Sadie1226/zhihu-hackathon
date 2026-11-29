import { resolve } from 'node:path'
import { access } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { registerDConformance } from '../../tests/helpers/a01-d-conformance.mjs'

const args = process.argv.slice(2)
if (args.length !== 2 || args[0] !== '--implementation') {
  console.error('Usage: node scripts/a01/verify-d-service.mjs --implementation lib/social/relations.ts')
  process.exit(2)
}
const target = resolve(args[1])
try { await access(target) } catch {
  console.error('D implementation not present. Contract tests passing are not a completed block service.')
  process.exit(2)
}
const module = await import(pathToFileURL(target).href)
if (typeof module.blockPartner !== 'function') {
  console.error('Expected export: blockPartner(db, { request, dogId, exchangeId })')
  process.exit(2)
}
registerDConformance(module.blockPartner)
