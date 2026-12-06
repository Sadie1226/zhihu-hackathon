import test from 'node:test'
import assert from 'node:assert/strict'
import {journeyCopy} from '../lib/appearance/journey-copy.ts'
test('product presentation removes internal producer wording while ordinary prose stays unchanged',()=>{
 assert.equal(journeyCopy('程序虚拟旅途：从免费分享篮取到小毛线卷'),'从免费分享篮取到小毛线卷')
 assert.equal(journeyCopy('虚拟分享角取到的小毛线卷，捎给你。'),'分享角取到的小毛线卷，捎给你。')
 assert.equal(journeyCopy('我在书中读到一个虚拟分享角。'),'我在书中读到一个虚拟分享角。')
 assert.equal(journeyCopy('第一段\n\n第二段'),'第一段\n\n第二段')
})
