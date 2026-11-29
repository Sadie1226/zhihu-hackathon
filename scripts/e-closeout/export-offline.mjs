import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve, join, dirname } from 'node:path'

const root=fileURLToPath(new URL('../../',import.meta.url))
const input=resolve(process.env.E_UI_PREVIEW_OUT || join(root,'..','.tmp-e-closeout-preview'))
const output=resolve(process.env.E_UI_OFFLINE_OUT || join(root,'..','deliveries/e-closeout-ui-20261129/preview.html'))
let js=await readFile(join(input,'preview.js'),'utf8')
let css=await readFile(join(input,'preview.css'),'utf8')
const paths=[...new Set((js+'\n'+css).match(/\/assets\/[A-Za-z0-9_./-]+/g) || [])]
for(const path of paths){
  if(path.includes('..'))throw new Error('Unexpected asset path')
  const bytes=await readFile(join(root,'public',path))
  const mime=path.endsWith('.woff2')?'font/woff2':path.endsWith('.png')?'image/png':null
  if(!mime)throw new Error('Unexpected asset type')
  const uri=`data:${mime};base64,${bytes.toString('base64')}`
  js=js.split(path).join(uri);css=css.split(path).join(uri)
}
js=js.replace(/<\/script/gi,'<\\/script')
const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>看山出门 · E 展示草稿（离线）</title><style>${css}</style></head><body><div id="root"></div><script>${js}</script></body></html>`
if(/(?:src|href)=["']https?:/i.test(html))throw new Error('Offline artifact must not load external resources')
await mkdir(dirname(output),{recursive:true});await writeFile(output,html)
console.log(JSON.stringify({file:output,bytes:Buffer.byteLength(html),embeddedAssets:paths,kind:'interactive visual fixture only; no real API or data'}))
