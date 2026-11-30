/** Display helpers only. This file neither defines transport DTOs nor authorizes data. */
export function displayMoment(value: string | null | undefined): { iso: string; label: string } | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  return {
    iso: date.toISOString(),
    label: new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(date),
  }
}

/** Never render a raw exception/body from an unknown endpoint as product copy. */
export const BLOCK_COPY = {
  explanation: '屏蔽后，你将不再看到这位伙伴的来信、礼物、等待提示和回应，也不会再与它产生新的互动。',
  history: '已有记录会保留。这不会删除对方已经保存或下载的内容。',
  failed: '屏蔽暂未完成。来信仍保留在这里，可以再试一次。',
} as const
