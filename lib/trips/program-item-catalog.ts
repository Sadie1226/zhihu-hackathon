/** Reviewed virtual journey rules. No location/weather sensor or private text is used. */
export const PROGRAM_GIFT_REVISION = 'virtual-journey-gifts-v1'
export const PROGRAM_ITEM_CATALOG = Object.freeze([
  { itemId: 'smooth-stone', name: '光滑的小石头', topics: ['石头', '散步'], routeId: 'virtual-stone-path',
    scene: '程序虚拟旅途：来到捡石小径', acquisition: '程序虚拟旅途：捡起一颗光滑的小石头',
    condition: '虚拟小径中允许捡取的散落小石头', note: '虚拟旅途中捡到的小石头，想带给你。', imagePath: null },
  { itemId: 'wool-roll', name: '小毛线卷', topics: ['毛线', '手工'], routeId: 'virtual-craft-corner',
    scene: '程序虚拟旅途：来到手工分享角', acquisition: '程序虚拟旅途：从免费分享篮取到小毛线卷',
    condition: '虚拟分享篮明确允许取走的一卷毛线', note: '虚拟分享角取到的小毛线卷，捎给你。', imagePath: null },
  { itemId: 'postcard', name: '风景明信片', topics: ['明信片', '风景'], routeId: 'virtual-postcard-corner',
    scene: '程序虚拟旅途：来到明信片分享角', acquisition: '程序虚拟旅途：从免费分享架取到风景明信片',
    condition: '虚拟分享架明确允许取走的一张明信片', note: '虚拟分享架取到的明信片，想送给你。', imagePath: null },
] as const)

export function programItem(itemId: string | null) {
  return PROGRAM_ITEM_CATALOG.find(item => item.itemId === itemId)
}
