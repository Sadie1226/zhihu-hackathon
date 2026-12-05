import type { SessionView } from '../../lib/adoption/view.ts'

export function identityCopy(provider: SessionView['provider'] | undefined) {
  if (provider === 'zhihu') return {
    badge: '知乎身份',
    description: '当前使用知乎身份。这里显示已保存的资料；未能读取的资料会单独提示。',
    logout: '退出登录',
  }
  if (provider === 'development') return {
    badge: '测试身份 · 模拟资料 · 参考外观',
    description: '当前为测试身份，知乎资料为模拟内容。测试资料与正式知乎身份分开保存。',
    logout: '退出测试身份',
  }
  return { badge: '身份暂不可用', description: '当前身份尚未就绪，请重新读取或登录。', logout: '退出登录' }
}
