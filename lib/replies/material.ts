// lib/replies/material.ts —— B8 第3项：从真实原回应确定性提取可搜索材料的纯函数。
// 不连库、不调模型、不落库。写库与事务复验在 material-store.ts。
// 六类 category 与 CATEGORY_KEYWORDS 同源 contracts/types.ts，归类失败不生成，
// 不凭空造来源，照片不进搜索词。

import { CATEGORY_KEYWORDS, INTEREST_CATEGORIES } from '../../contracts/types.ts'
import type { InterestCategory } from '../../contracts/types.ts'

/** 与 A 的 material-contract / B 的 blocked-topics 完全同口径：NFKC + zh-CN 小写 + 子串。 */
export function materialKey(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase('zh-CN')
}

/** 纯寒暄、纯情绪、纯称谓——不生成长期材料。 */
const FILLER_ONLY =
  /^(?:嗯+|啊+|哦+|好+|好的+|收到|谢谢|感谢|哈哈+|嘿嘿+|行|ok|okay|是的|对|对的|知道了|没问题的?)[，。！？!～~、\s.]*$/iu
const LEADING_ADDRESS = /^(?:它|你|亲|亲爱的|狗子|小朋友|宝|宝贝)[，,]\s*/u
const LEADING_INTENT = /^(?:好想|真想|我想|我想看|我想去|想看|想去|想要|想|希望|能不能|可以帮我|帮我|给我看看|给我)\s*/u
const TRAILING_TONE = /[，。！？!～~、\s.啊呢吧呀哦嘛]+$/u

export type ExtractedMaterial = { text: string; category: InterestCategory }

/**
 * 只从原回应文字提取；纯照片（text 空）、寒暄、不可归类都返回 null。
 * 剥称谓与意图引导词、去句尾语气后必须命中某个兴趣类目关键词。
 */
export function extractReplyMaterial(text: string | null | undefined): ExtractedMaterial | null {
  if (typeof text !== 'string') return null
  const raw = text.trim()
  if (raw.length === 0 || FILLER_ONLY.test(raw)) return null

  let intent = raw.replace(LEADING_ADDRESS, '').replace(LEADING_INTENT, '').replace(TRAILING_TONE, '').trim()
  if (intent.length === 0 || FILLER_ONLY.test(intent)) return null

  const key = materialKey(intent)
  const category = INTEREST_CATEGORIES.find((candidate) =>
    CATEGORY_KEYWORDS[candidate].some((word) => key.includes(materialKey(word))),
  )
  if (!category) return null
  if ([...intent].length > 200) intent = [...intent].slice(0, 200).join('')
  if (intent.trim().length === 0) return null
  return { text: intent, category }
}

/** 屏蔽优先：命中主人已屏蔽主题时，这条回应材料不进入下次出行。 */
export function isMaterialBlocked(text: string, blockedTopics: readonly string[]): boolean {
  const key = materialKey(text)
  return blockedTopics.some((topic) => {
    const topicKey = materialKey(topic.trim())
    return topicKey.length > 0 && key.includes(topicKey)
  })
}

/** 一条原回应最多一条材料；不往文本/来源塞任何溯源标记。 */
export function replyMaterialId(replyId: string): string {
  return `mat_${replyId}`
}
