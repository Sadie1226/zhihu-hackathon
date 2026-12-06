/** Presentation only: historical source text and integrity hashes stay untouched. */
export function journeyCopy(text:string):string {
 if(!text.includes('程序虚拟旅途：') && ![
  '虚拟旅途中捡到的小石头，想带给你。','虚拟分享角取到的小毛线卷，捎给你。',
  '虚拟分享架取到的明信片，想送给你。','虚拟小径中允许捡取的散落小石头',
  '虚拟分享篮明确允许取走的一卷毛线','虚拟分享架明确允许取走的一张明信片',
  '这是程序安排的虚拟散步片段，不代表真实位置或天气。',
 ].includes(text))return text
 return text.replace(/程序虚拟旅途：/g,'').replace(/虚拟旅途中/g,'旅途中')
  .replace(/虚拟分享角/g,'分享角').replace(/虚拟分享架/g,'分享架')
  .replace(/虚拟分享篮/g,'分享篮').replace(/虚拟小径中/g,'小径中')
  .replace('这是程序安排的虚拟散步片段，不代表真实位置或天气。','在看山的小世界里，慢慢走了一会儿。')
}
