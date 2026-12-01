import type { DatabaseSync } from 'node:sqlite'
import type { BlockPartnerReceipt } from '../../contracts/closeout.ts'
import type { AuthorizedPartnerBlock, BlockPartnerInput } from './block-contract.ts'
import {
  authorizePartnerBlockInTransaction,
  preparePartnerBlock,
  readPartnerBlock,
} from './block-contract.ts'

/**
 * 屏蔽一位伙伴：把拒绝真正写进库，刷新、重启之后仍然生效。
 *
 * 分工（A-01 固定合同）：本函数只负责「写」。路由、统一读取过滤、照片与前端 wiring
 * 都不在这里 —— 本批没有对外入口，所以它现在只能被测试和 A 的 adapter 调用。
 *
 * 事务所有权：**本函数自己开一次 BEGIN IMMEDIATE**，不接受调用方已开的事务。
 * 理由很实际：权限复验必须和写在同一个锁里，否则「先验后写」中间那段窗口就又回到了
 * d9 验过的 TOCTOU 形态。外包事务会让复验与写落到两个时间点上。
 *
 * 可重入语义（A 的十项第 3、4 项）：
 *   · 重复屏蔽仍成功，不重复写、不改第一次的 blocked_at；
 *   · 同一来源重放、换一个来源、反向由对方发起，三种都保留第一次的时间；
 *   · 已经屏蔽过时也必须完整走完事务再返回 —— 不提交就返回等于给了个假回执。
 *
 * 失败语义：任一步失败一律 ROLLBACK 后把异常抛出去，绝不返回成功回执。
 * 非 PartnerBlockError 的异常（SQL 层失败等）原样上抛，由 A 的 adapter 映射成
 * 可重试的 NETWORK/503 —— 这里不做「吞掉错误再猜一个状态码」的事。
 */
export function blockPartner(db: DatabaseSync, input: BlockPartnerInput): BlockPartnerReceipt {
  if (db.isTransaction) {
    throw new Error('blockPartner 自己拥有事务：不能在外层事务里调用')
  }

  // 锁外初验：确认会话有效、这只狗是我的、这封来信确实已到达我这里。
  // 保留原始 Request，持锁后要拿它再验一次。
  const attempt = preparePartnerBlock(db, input)

  db.exec('BEGIN IMMEDIATE')
  try {
    // 取锁后重验 owner / tokenHash / namespace / 狗归属 / 源双方，全部与初验一致。
    // 首次、重复、重放三条路径都从这里过，没有旁路。
    const authorized = authorizePartnerBlockInTransaction(db, attempt)
    const receipt = authorized.existing ?? writeFirstBlock(db, authorized)
    db.exec('COMMIT')
    return receipt
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

/**
 * 首次屏蔽：只写「拒绝」这一个事实。
 *
 * 两条存储路径的区别只在「有没有真实关系」：
 *   · relation       —— 有真实相遇过，写原字段 is_blocked/blocked_at，
 *                        first_met_at / last_met_at / met_count 一个都不动；
 *   · compatibility  —— 合法来信但从未相遇过（现有代码允许），没有 relation 可写，
 *                        只往 partner_block 记一条拒绝回执。**不造 relation、不造相遇行**。
 *
 * 时间在事务内取，服务端生成；写入与回执用的是同一个值。
 */
function writeFirstBlock(db: DatabaseSync, authorized: AuthorizedPartnerBlock): BlockPartnerReceipt {
  const blockedAt = new Date().toISOString()

  if (authorized.storage === 'relation') {
    // 带 is_blocked=0 条件：锁内理论上不会有人改过，但零命中就宁可报错，也不要覆盖别人写的时间。
    // 零命中的成因不止「有写入绕过了锁」—— `RAISE(IGNORE)` 触发器、被别的连接改过、
    // 甚至表结构异常都能造成同一结果，所以这里只说「写入没能命中唯一那一行」，
    // 不推断具体原因。它属于**存储层/写入一致性异常**，不是用户请求格式错：
    // 抛普通 Error 交给 A 的 adapter 映射成 NETWORK/503/可重试，而不是 CONFLICT/409。
    // （A 已用真实 UPDATE 触发器验证 503 且不假成功，见 1130-a-给D-回复。）
    const result = db.prepare(`UPDATE relation SET is_blocked = 1, blocked_at = ?
       WHERE dog_a = ? AND dog_b = ? AND is_blocked = 0`)
      .run(blockedAt, authorized.dogA, authorized.dogB)
    if (Number(result.changes) !== 1) throw new Error('屏蔽写入没有命中唯一的那条关系')
  } else {
    // 只 INSERT，不 UPSERT：重放的路径在上面就被 existing 截走了，走不到这里。
    // 用 UPSERT 会把首次时间刷成本次时间，正是要防的那件事。
    db.prepare(`INSERT INTO partner_block(dog_a, dog_b, source_exchange_id, actor_dog_id, blocked_at)
      VALUES (?, ?, ?, ?, ?)`)
      .run(authorized.dogA, authorized.dogB, authorized.sourceExchangeId, authorized.dogId, blockedAt)
  }

  // 回执从库里读回来，不用内存里的时间戳 —— 写的和读的是不是同一行，这一步才认得出。
  const stored = readPartnerBlock(db, authorized.dogA, authorized.dogB)
  if (!stored) throw new Error('屏蔽写入后读不回回执')
  return {
    dogId: authorized.dogId,
    partnerDogId: authorized.partnerDogId,
    blocked: true,
    blockedAt: stored.blockedAt,
  }
}
