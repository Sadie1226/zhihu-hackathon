// 目标位置：app/(b)/uploads/[name]/route.ts
// 对外 GET /uploads/<name>：照片已从 public/ 移到 uploadDir()（本地 ./data/uploads，
// 部署 UPLOAD_DIR=/var/lib/zhihu-hackathon/uploads）。public/ 在 next start 下只读且
// 不再写入，因此必须有这个读取端，否则 <img src="/uploads/..."> 会 404。
// route group (b) 不进 URL；文件名形状与上传/回应校验共用同一正则口径。
import { getDatabase } from '@/lib/db/index'
import { handleBarePhotoRead } from '@/lib/closeout/photos'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Context = { params: Promise<{ name: string }> }
export async function GET(request: Request, context: Context) {
  const { name } = await context.params
  return handleBarePhotoRead(request, name, getDatabase())
}
