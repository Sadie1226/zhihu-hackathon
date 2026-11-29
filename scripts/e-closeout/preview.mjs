import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { resolve, join, extname, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { build } = require(process.env.E_UI_ESBUILD_MODULE || 'esbuild')
const root = resolve(fileURLToPath(new URL('../../', import.meta.url)))
const out = resolve(process.env.E_UI_PREVIEW_OUT || join(root,'..','.tmp-e-closeout-preview'))
const rel = relative(root,out)
if (!(rel.startsWith('..'+sep) || isAbsolute(rel))) throw new Error('Preview output must be outside the repository')
await mkdir(out,{recursive:true})
await build({entryPoints:[join(root,'scripts/e-closeout/preview-entry.tsx')],outfile:join(out,'preview.js'),bundle:true,format:'iife',platform:'browser',jsx:'automatic',external:['/assets/*'],define:{'process.env.NODE_ENV':'"development"'},logLevel:'warning'})
const html='<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>看山出门 · E 展示草稿</title><link rel="stylesheet" href="/preview.css"></head><body><div id="root"></div><script src="/preview.js"></script></body></html>'
await writeFile(join(out,'index.html'),html)
if (process.argv.includes('--build-only')) { console.log(JSON.stringify({output:out,kind:'standalone visual fixture; not production integration'})); process.exit(0) }
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.png':'image/png','.woff2':'font/woff2'}
const port=Number(process.env.E_UI_PORT || 3220)
const host=process.env.E_UI_HOST || '127.0.0.1'
const server=createServer(async (req,res)=>{
  try {
    if (!['GET','HEAD'].includes(req.method || '')) {res.writeHead(405);res.end();return}
    const pathname=decodeURIComponent(new URL(req.url || '/', 'http://localhost').pathname)
    let path
    if (pathname.startsWith('/assets/')) {
      const publicRoot=join(root,'public')
      path=resolve(publicRoot,'.'+pathname)
      if (!path.startsWith(publicRoot+sep)) throw new Error('path')
    } else if (['/','/preview.js','/preview.css'].includes(pathname)) path=join(out,pathname==='/'?'index.html':pathname.slice(1))
    else {res.writeHead(404);res.end();return}
    const data=await readFile(path)
    res.writeHead(200,{'Content-Type':types[extname(path)] || 'application/octet-stream','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'})
    res.end(req.method==='HEAD'?undefined:data)
  } catch {res.writeHead(404);res.end()}
})
server.listen(port,host,()=>console.log(`E visual fixture: http://${host}:${port} (no API / no database)`))
for(const signal of ['SIGTERM','SIGINT']) process.on(signal,()=>server.close(()=>process.exit(0)))
