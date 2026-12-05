import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Find, InterestCategory, Message } from '../../contracts/types.ts'
import { resolveTripOwnerContext as resolveAuthContext } from './owner-context.ts'
import { readReplyMaterialSourceForOwner, ReplyMaterialContractError } from '../replies/material-contract.ts'
import type { ReplyMaterialRow } from '../replies/material-contract.ts'
import { extractReplyMaterial } from '../replies/material.ts'
import { selectActiveWish } from '../wishes/contract.ts'
import { findContentHash, ownerDiscoveryIntent, readDiscoveryReceipt } from './discovery-receipt.ts'
import { TripError } from './errors.ts'
import { blockedBy, normalizeBlockedText } from './search-proof.ts'

type Scope = Request | string
export type ReplyMaterialSelection = Readonly<{
 tripId: string; dogId: string; ownerId: string; materialId: string; replyId: string
 query: string; category: InterestCategory; fingerprint: string
}>
type Binding = {
 trip_id: string; dog_id: string; owner_id: string; material_id: string | null; fingerprint: string | null
 selected_at: string; find_ids_json: string | null; confirmed_at: string | null; message_id: string | null; consumed_at: string | null
}
type TripScope = { id: string; dog_id: string; owner_id: string; status: string; trigger: string; wish_id: string | null; started_at: string; ended_at: string | null }
const missing = (): never => { throw new TripError('NOT_FOUND', '这条记录不在这里') }
const changed = (): never => { throw new TripError('CONFLICT', '回应材料的出行依据已变化') }
const available = (db: DatabaseSync) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='trip_reply_material'").get()
function transaction(db: DatabaseSync): void {
 if (!db.isTransaction) throw new Error('Reply material use requires caller transaction')
}
function ownedTrip(db: DatabaseSync, tripId: string, scope: Scope): TripScope {
 const owner = typeof scope === 'string' ? scope : resolveAuthContext(scope, db, tripId)?.ownerId
 if (!owner) return missing()
 const row = db.prepare(`SELECT t.*,d.owner_id FROM trip t JOIN dog d ON d.id=t.dog_id
  WHERE t.id=? AND d.owner_id=? AND d.is_sample=0`).get(tripId, owner) as TripScope | undefined
 if (!row) return missing()
 if (!row.started_at || !Number.isFinite(Date.parse(row.started_at))) return changed()
 return row
}
function binding(db: DatabaseSync, tripId: string): Binding | undefined {
 return db.prepare('SELECT * FROM trip_reply_material WHERE trip_id=?').get(tripId) as Binding | undefined
}
function current(db: DatabaseSync, trip: TripScope, materialId: string): ReplyMaterialSelection {
 const row = db.prepare('SELECT * FROM reply_material WHERE id=?').get(materialId) as ReplyMaterialRow | undefined
 if (!row || row.dog_id !== trip.dog_id || row.revoked_at !== null ||
     (row.consumed_trip_id !== null && row.consumed_trip_id !== trip.id)) return changed()
 if (![row.created_at, trip.started_at].every(at => Number.isFinite(Date.parse(at))) || Date.parse(row.created_at)>Date.parse(trip.started_at)) return changed()
 let source: ReturnType<typeof readReplyMaterialSourceForOwner>
 try { source = readReplyMaterialSourceForOwner(db, trip.owner_id, row.reply_id) }
 catch(error) {
  if(error instanceof ReplyMaterialContractError) throw new TripError(error.code,error.message)
  throw error
 }
 const extracted = extractReplyMaterial(source.reply.text)
 if (source.dogId !== trip.dog_id || !extracted || row.text !== extracted.text || row.category !== extracted.category ||
     !Number.isFinite(Date.parse(source.reply.createdAt)) || Date.parse(source.reply.createdAt)>Date.parse(trip.started_at) ||
     blockedBy(source.blockedTopics,row.text,row.category)) return changed()
 // Include persisted provenance, not read/replied timestamps that normal reading may change.
 const raw = source.reply.exchangeId
  ? db.prepare(`SELECT e.id,e.from_dog,e.to_dog,e.kind,e.payload,e.delivered_at,e.created_at,
    a.owner_id AS from_owner,b.owner_id AS to_owner FROM exchange e
    JOIN dog a ON a.id=e.from_dog JOIN dog b ON b.id=e.to_dog WHERE e.id=?`).get(source.reply.exchangeId)
  : db.prepare(`SELECT i.id,i.dog_id,i.text,i.based_on_find_id,i.created_at,f.title,f.excerpt,t.dog_id AS find_dog
    FROM invitation i LEFT JOIN find f ON f.id=i.based_on_find_id LEFT JOIN trip t ON t.id=f.trip_id WHERE i.id=?`).get(source.reply.invitationId!)
 const fingerprint = createHash('sha256').update(JSON.stringify([
  'reply-trip-use-v1',row.id,row.reply_id,row.dog_id,row.text,row.category,row.created_at,source.reply,raw,
 ])).digest('hex')
 return { tripId:trip.id,dogId:trip.dog_id,ownerId:trip.owner_id,materialId:row.id,replyId:row.reply_id,
  query:row.text,category:row.category,fingerprint }
}

/** Freeze one choice at committed departure. Requests cannot choose a material or another dog. */
export function prepareTripReplyMaterial(db: DatabaseSync, tripId: string, scope: Scope): ReplyMaterialSelection | null {
 if (!available(db)) return null
 if (db.isTransaction) throw new Error('Reply material preparation owns its transaction')
 db.exec('BEGIN IMMEDIATE')
 try {
  const trip = ownedTrip(db,tripId,scope)
  if (!['running','done'].includes(trip.status)) return changed()
  const prior = binding(db,tripId)
  if (prior) {
   if (prior.owner_id !== trip.owner_id || prior.dog_id !== trip.dog_id || prior.selected_at !== trip.started_at) return changed()
   if (prior.material_id === null) { db.exec('COMMIT'); return null }
   const selected=current(db,trip,prior.material_id)
   if (selected.fingerprint!==prior.fingerprint) return changed()
   assertTripReplyMaterial(db,selected,scope)
   db.exec('COMMIT');return selected
  }
  if (trip.status !== 'running') return changed()
  let selected: ReplyMaterialSelection | null=null
  if (trip.trigger==='auto' && trip.wish_id===null) {
   const raw=db.prepare('SELECT blocked_topics FROM dog WHERE id=?').get(trip.dog_id)?.blocked_topics
   let topics: unknown;try {topics=JSON.parse(String(raw))} catch {return changed()}
   if (!Array.isArray(topics)||topics.some(x=>typeof x!=='string')) return changed()
   const wish=selectActiveWish(db,trip.dog_id,trip.owner_id,w=>['owner','collection'].includes(w.source)&&!blockedBy(topics as string[],w.text,w.category))
   if (!wish) {
    const rows=db.prepare(`SELECT m.id FROM reply_material m WHERE m.dog_id=? AND m.revoked_at IS NULL AND m.consumed_trip_id IS NULL
     AND julianday(m.created_at)<=julianday(?) AND NOT EXISTS(SELECT 1 FROM trip_reply_material u JOIN trip t ON t.id=u.trip_id
      WHERE u.material_id=m.id AND t.id<>? AND t.status IN ('pending','running')) ORDER BY julianday(m.created_at),m.id`).all(trip.dog_id,trip.started_at,trip.id)
    for (const row of rows) {
     try { selected=current(db,trip,String(row.id));break }
     catch(error) { if (!(error instanceof ReplyMaterialContractError || error instanceof TripError)) throw error }
    }
   }
  }
  db.prepare(`INSERT INTO trip_reply_material(trip_id,dog_id,owner_id,material_id,fingerprint,selected_at) VALUES(?,?,?,?,?,?)`)
   .run(tripId,trip.dog_id,trip.owner_id,selected?.materialId??null,selected?.fingerprint??null,trip.started_at)
  db.exec('COMMIT');return selected
 } catch(error) {if(db.isTransaction)db.exec('ROLLBACK');throw error}
}

/** Recheck the original scope and persisted source under the same write lock as the caller. */
export function assertTripReplyMaterial(db: DatabaseSync, selection: ReplyMaterialSelection, scope: Scope): void {
 transaction(db)
 const trip=ownedTrip(db,selection.tripId,scope),row=binding(db,trip.id)
 if (!['running','done'].includes(trip.status)||trip.trigger!=='auto'||trip.wish_id!==null||trip.owner_id!==selection.ownerId||trip.dog_id!==selection.dogId||
     !row||row.material_id!==selection.materialId||row.fingerprint!==selection.fingerprint||row.selected_at!==trip.started_at) return changed()
 const actual=current(db,trip,selection.materialId)
 if (JSON.stringify(actual)!==JSON.stringify(selection)) return changed()
 const raw=db.prepare('SELECT blocked_topics FROM dog WHERE id=?').get(trip.dog_id)?.blocked_topics
 let topics:unknown;try{topics=JSON.parse(String(raw))}catch{return changed()}
 if(!Array.isArray(topics)||topics.some(x=>typeof x!=='string'))return changed()
 if(selectActiveWish(db,trip.dog_id,trip.owner_id,w=>['owner','collection'].includes(w.source)&&
   !blockedBy(topics as string[],w.text,w.category)))return changed()
}

function readFind(db: DatabaseSync,id: string): Find | undefined {
 return db.prepare(`SELECT id,trip_id AS tripId,kind,title,excerpt,source_url AS sourceUrl,source_mode AS sourceMode,
  authority_level AS authorityLevel,vote_up_count AS voteUpCount,asset_path AS assetPath,created_at AS createdAt FROM find WHERE id=?`).get(id) as Find | undefined
}
function matchingFinds(db: DatabaseSync,trip: TripScope,selected: ReplyMaterialSelection,intentId: string) {
 const receipt=readDiscoveryReceipt(db,{tripId:trip.id,dogId:trip.dog_id,ownerId:trip.owner_id,intentId})
 if (!receipt) return null
 const ids:string[]=[]
 for(const [id,hash,filter] of receipt.members) {
  if ((filter[0]!=='search'&&filter[0]!=='cache')||filter[1]!==normalizeBlockedText(selected.query)||filter[2]!==normalizeBlockedText(selected.category)) continue
  const find=readFind(db,id)
  if(!find||find.tripId!==trip.id||find.kind!=='zhihu'||!['live','cache'].includes(String(find.sourceMode))||findContentHash(find)!==hash) return changed()
  ids.push(id)
 }
 return {ids:ids.sort(),completedAt:receipt.completedAt}
}

/** Only a real confirmed search member can establish the material -> Find link. */
export function recordTripReplyMaterialDiscovery(db: DatabaseSync,tripId: string,ownerId: string,intentId: string,at: string): void {
 transaction(db);if(!available(db))return
 const row=binding(db,tripId);if(!row?.material_id)return
 const trip=ownedTrip(db,tripId,ownerId),selected=current(db,trip,row.material_id)
 assertTripReplyMaterial(db,selected,ownerId)
 const evidence=matchingFinds(db,trip,selected,intentId)
 if(!evidence||!evidence.ids.length)return
 if(!Number.isFinite(Date.parse(at))||Date.parse(evidence.completedAt)>Date.parse(at))return changed()
 const ids=JSON.stringify(evidence.ids)
 if(row.find_ids_json!==null){if(row.find_ids_json!==ids||row.confirmed_at!==evidence.completedAt)return changed();return}
 db.prepare('UPDATE trip_reply_material SET find_ids_json=?,confirmed_at=? WHERE trip_id=? AND find_ids_json IS NULL')
  .run(ids,evidence.completedAt,tripId)
}

/** Called inside the existing done + Message transaction, never from the generic finish endpoint. */
export function consumeTripReplyMaterial(db: DatabaseSync,tripId: string,scope: Scope,message: Pick<Message,'id'|'tripId'|'createdAt'>,
 visibleFinds: readonly Find[],endedAt: string): void {
 transaction(db);if(!available(db))return
 const row=binding(db,tripId);if(!row?.material_id||row.find_ids_json===null)return
 const trip=ownedTrip(db,tripId,scope),selected=current(db,trip,row.material_id)
 assertTripReplyMaterial(db,selected,scope)
 if(trip.status!=='done'||trip.ended_at!==endedAt||message.tripId!==tripId||message.createdAt!==endedAt)return changed()
 const saved=db.prepare('SELECT trip_id,created_at FROM message WHERE id=?').get(message.id)
 if(!saved||saved.trip_id!==tripId||saved.created_at!==endedAt||!/^msg_auto_return_v1_[0-9a-f]{64}$/.test(message.id))return changed()
 const intent=db.prepare('SELECT intent_id FROM trip_discovery_receipt WHERE trip_id=?').get(tripId)?.intent_id
 const expectedMessage='msg_auto_return_v1_'+createHash('sha256').update(JSON.stringify([
  'c10-auto-return-v1','owner',trip.owner_id,trip.dog_id,tripId,ownerDiscoveryIntent(tripId),
 ])).digest('hex')
 if(message.id!==expectedMessage)return changed()
 const evidence=matchingFinds(db,trip,selected,typeof intent==='string'?intent:ownerDiscoveryIntent(tripId))
 if(!evidence||!evidence.ids.length||JSON.stringify(evidence.ids)!==row.find_ids_json||evidence.completedAt!==row.confirmed_at||
    Date.parse(evidence.completedAt)>Date.parse(endedAt)||!evidence.ids.every(id=>visibleFinds.some(f=>f.id===id&&findContentHash(f)===findContentHash(readFind(db,id)!))))return changed()
 const material=db.prepare('SELECT consumed_trip_id,consumed_at FROM reply_material WHERE id=?').get(selected.materialId)
 if(row.message_id!==null){if(row.message_id!==message.id||row.consumed_at!==endedAt||material?.consumed_trip_id!==tripId||material.consumed_at!==endedAt)return changed();return}
 if(material?.consumed_trip_id!==null)return changed()
 const result=db.prepare(`UPDATE reply_material SET consumed_trip_id=?,consumed_at=? WHERE id=? AND consumed_trip_id IS NULL AND revoked_at IS NULL`)
  .run(tripId,endedAt,selected.materialId)
 if(result.changes!==1)return changed()
 db.prepare('UPDATE trip_reply_material SET message_id=?,consumed_at=? WHERE trip_id=? AND message_id IS NULL').run(message.id,endedAt,tripId)
}
