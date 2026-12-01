/* global document, getComputedStyle, innerWidth */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const spec=process.env.E_UI_PLAYWRIGHT_MODULE || 'playwright'
const { chromium }=await import(spec.startsWith('/') || /^[A-Z]:[\\/]/i.test(spec) ? pathToFileURL(spec).href : spec)
const base=process.env.E_UI_BASE_URL || 'http://localhost:3220'
const out=process.env.E_UI_EVIDENCE_DIR || 'team/2026-11-29/e/closeout-ui/evidence/browser'
await mkdir(out,{recursive:true})
const browser=await chromium.launch({headless:true,executablePath:process.env.E_UI_CHROME,args:['--no-sandbox']})
const results=[]
try {
  for(const [width,height] of [[320,568],[375,667],[1440,900]]){
    const page=await browser.newPage({viewport:{width,height}})
    const errors=[],apiCalls=[]
    page.on('pageerror',error=>errors.push(error.message))
    page.on('request',request=>{if(new URL(request.url()).pathname.startsWith('/api/')) apiCalls.push({method:request.method(),url:request.url()})})
    await page.goto(base)
    await page.getByRole('button',{name:'重置试样',exact:true}).waitFor()
    assert(await page.getByRole('button',{name:'重置试样',exact:true}).isEnabled())
    await page.evaluate(()=>document.fonts.ready)
    await page.screenshot({path:`${out}/${width}-reply-and-history.png`,fullPage:true})
    const letter=page.locator('article')
    const body=letter.locator(':scope > p').first()
    const originalBody=await body.textContent()
    assert(originalBody?.trim(), 'The fixture must contain the original letter body')
    const reply=letter.locator('section[aria-label="回应读回"]')
    const originalReply=await reply.locator(':scope > p').textContent()
    assert(originalReply?.trim(), 'The fixture must contain reply text')
    const photo=reply.locator('figure img')
    const originalPhoto=await photo.getAttribute('src')
    assert(originalPhoto, 'The fixture must contain a reply photo')
    const assertReadingPreserved=async()=>{
      assert.equal(await body.textContent(), originalBody)
      assert.equal(await reply.locator(':scope > p').textContent(), originalReply)
      assert.equal(await photo.getAttribute('src'), originalPhoto)
      assert(await photo.evaluate(async image=>{
        await image.decode()
        return image.naturalWidth>0
      }))
    }
    const actions=page.getByLabel('伙伴操作',{exact:true})
    await actions.click()
    await page.getByRole('button',{name:'屏蔽这位伙伴',exact:true}).click()
    const confirmation=page.getByRole('dialog',{name:'屏蔽这位伙伴？',exact:true})
    await confirmation.waitFor()
    assert.equal(await confirmation.getByRole('button',{name:'举报',exact:true}).count(),0)
    await page.screenshot({path:`${out}/${width}-block-confirm.png`})
    await confirmation.getByRole('button',{name:'先不屏蔽',exact:true}).click()
    await confirmation.waitFor({state:'hidden'})
    assert(await actions.evaluate(node=>node===document.activeElement))
    await assertReadingPreserved()
    await actions.click()
    await page.getByRole('button',{name:'屏蔽这位伙伴',exact:true}).click()
    await confirmation.getByRole('button',{name:'确认屏蔽',exact:true}).click()
    await confirmation.getByRole('alert').waitFor()
    assert((await confirmation.getByRole('alert').textContent()).includes('来信仍保留'))
    await assertReadingPreserved()
    await page.screenshot({path:`${out}/${width}-block-failed.png`})
    await confirmation.getByRole('button',{name:'先不屏蔽',exact:true}).click()
    await page.getByLabel('模拟屏蔽失败').uncheck()
    await actions.click()
    await page.getByRole('button',{name:'屏蔽这位伙伴',exact:true}).click()
    await confirmation.getByRole('button',{name:'重新确认屏蔽',exact:true}).click()
    await page.getByRole('heading',{name:'本地试样：这一封已收起',exact:true}).waitFor()
    assert.equal(await page.locator('dialog[open]').count(),0)
    await page.getByRole('button',{name:'重置试样',exact:true}).click()
    const scenario=page.getByLabel('展示场景')
    for(const state of ['reply-loading','reply-empty','reply-unavailable']){
      await scenario.selectOption(state)
      const reply=page.getByRole('region',{name:'回应读回',exact:true})
      assert.equal(await reply.locator('img[alt="小屋插画，用于检查回应图片的显示区域"]').count(),0)
      assert(!((await reply.textContent()) || '').includes('楼下的桂花开了'))
    }
    await scenario.selectOption('reply-failed')
    await page.getByRole('button',{name:'重新读取回应',exact:true}).click()
    await page.getByText('楼下的桂花开了。我拍了张小屋的画，想放在这封信里。',{exact:true}).waitFor()
    await page.getByRole('button',{name:'更早记录',exact:true}).click()
    assert(await page.getByRole('button',{name:'正在读取更早记录…',exact:true}).isDisabled())
    assert((await page.locator('article').textContent()).includes('朋友的近况'))
    await page.getByText('本地示例：更早的一条记录，原有内容没有被清空。',{exact:true}).waitFor()
    await scenario.selectOption('history-failed')
    await page.getByRole('button',{name:'重新读取记录',exact:true}).click()
    assert.equal(await page.getByRole('button',{name:'重新读取记录',exact:true}).count(),0)
    const geometry=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,width:innerWidth,small:[...document.querySelectorAll('button,select,summary')].filter(node=>{const r=node.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(node).visibility!=='hidden'&&r.height<44}).map(node=>node.textContent)}))
    assert(geometry.scroll<=geometry.width,JSON.stringify(geometry))
    assert.deepEqual(geometry.small,[])
    assert.deepEqual(errors,[])
    assert.deepEqual(apiCalls,[])
    results.push({width,height,fixtureOnly:true,cancelPreservesDetail:true,failurePreservesDetail:true,confirmedPhaseClosesOnlyFixture:true,unavailableHasNoStaleReply:true,replyRetry:true,historyKeepsContent:true,noOverflow:true,targetsAtLeast44:true,pageErrors:errors,apiRequests:apiCalls})
    await page.close()
  }
  await writeFile(`${out}/verification.json`,JSON.stringify({scope:'standalone UI fixture, not production permissions or real block',results},null,2))
  console.log(JSON.stringify(results,null,2))
}finally{await browser.close()}
