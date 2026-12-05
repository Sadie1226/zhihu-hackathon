# 看山出门 · 发布视觉素材（1205）

用户选中的发布用视觉素材，共 7 张：3 张 ICON、2 张封面、2 张素材图。**全部保留，未做筛选、未做替换，也未从仓库或旧记录补图。**

## 归档内容

| 包内位置 | 用途 | 格式 | 尺寸 | 大小 | 原附件名 |
| --- | --- | --- | --- | --- | --- |
| `icons/kanshan-icon-mapwalk-1x1.png` | ICON：看山踩折叠地图行走，墨绿底 | PNG | 512×512（1:1） | 111,908 B | `kanshan-icon-mapwalk-1x1.png` |
| `icons/kanshan-icon-1x1.png` | ICON：看山头像＋叶斗篷，灰绿底 | PNG | 512×512（1:1） | 70,894 B | `kanshan-icon-1x1.png` |
| `icons/kanshan-icon-door-1x1.png` | ICON：拱门内看山探头，米黄底 | PNG | 512×512（1:1） | 207,665 B | `kanshan-icon-door-1x1.png` |
| `covers/kanshan-cover-walk-16x9.jpg` | 封面：小屋场景＋看山走向门口 | JPEG | 1920×1080（16:9） | 276,243 B | `clipboard-2026-12-05T10-04-09-683Z-346aa13a.jpg` |
| `covers/kanshan-cover-16x9.jpg` | 封面：小屋场景＋看山站立 | JPEG | 1920×1080（16:9） | 278,503 B | `clipboard-2026-12-05T10-04-09-688Z-f60ce52b.jpg` |
| `source-assets/folded-hiking-map.jpg` | 素材：像素折叠徒步地图（三折、红色路线与标记） | JPEG | 1920×710（约 2.70:1） | 54,561 B | `clipboard-2026-12-05T10-04-09-680Z-6f4b9dc2.jpg`（用户称「像素折叠徒步地图.png」） |
| `source-assets/kanshan-leaf-cape-sprite.jpg` | 素材：披叶斗篷的梨形小精灵立绘 | JPEG | 1073×1465（约 0.73:1） | 94,028 B | `clipboard-2026-12-05T10-04-09-686Z-4a9f6eaa.jpg`（用户称「披叶斗篷的梨形小精灵.png」） |

压缩包：`kanshan-publish-visuals-1205.zip`（1,078,041 B，ZIP_DEFLATED）。

## 发布用途检查

| 检查项 | 结果 |
| --- | --- |
| ICON 正方形 | 3 张均为 512×512，1:1，通过 |
| 封面 16:9 | 2 张均为 1920×1080，比例 1.7778，通过 |
| 格式 | PNG／JPEG，均在支持范围内 |
| 单张 ≤ 5 MB | 最大 278,503 B（约 0.27 MB），通过 |

## 与要求的偏差（照常归档，此处如实标注）

1. **两张素材图实际是 JPEG，不是 PNG，没有透明通道。** 你给的名称带 `.png`，但收到的字节是 JFIF/JPEG（RGB，无 alpha）；「披叶斗篷的梨形小精灵」的白底是**不透明像素**，不是透明背景。按「扩展名与实际格式不符时只修正扩展名」处理：归档为 `.jpg`，未转码、未重采样、未抠图。若发布或装配需要透明底，需另行重出 PNG。
2. **三张 ICON 是不透明底**（墨绿／灰绿／米黄实色背景），不是透明图标；若平台要求透明底图标，需另出。
3. **「像素折叠徒步地图」比例约 2.70:1，不是 16:9**，不适合直接当封面（会被裁切）；本次仅作素材归档。

## 字节与校验

- 7 张图均以原始字节写入 ZIP（仅 deflate 压缩，无转码、无裁切、无重采样），解包后与原附件 SHA-256 逐张一致。
- `ZipFile.testzip()` 通过；解包后恰好 7 张图片，分类为 `icons/`（3）、`covers/`（2）、`source-assets/`（2）。
- 解包后逐张 SHA-256（与收到的原附件一致）：

```
e998e7f3be69bd7194d57336ed19632725e75e3bdffdaf7f25ef307f7e865a52  icons/kanshan-icon-mapwalk-1x1.png
32c6e3109cc31695b431ea7b38e8fe56c398305b5aeec49f6152d755f494e27a  icons/kanshan-icon-1x1.png
deb112fe71aa8a5c25c945ee6eba759469683f935e0964d2e17d897934bf1113  icons/kanshan-icon-door-1x1.png
1b1e07ec177e86b3376d28f76718d3c4122a3615edc5e65d179c0e0f5ee927c6  covers/kanshan-cover-walk-16x9.jpg
c3b5e5712381bd771f604415cc910943def3921bb18e1b1d3c8c7268e47d0f9e  covers/kanshan-cover-16x9.jpg
3c8b1ef4b2e8b7d79773b6d19e3d0d72655229de8d2614ec8e11d126357fb2ce  source-assets/folded-hiking-map.jpg
806743b7dd95ca76e2f3ea329481ffbc7542a05fe2437782fe3acc57baa3f48a  source-assets/kanshan-leaf-cape-sprite.jpg
```

## 基线

从 `origin/main` 的 `833fbd91f916cce2dafbc1c3db3faacb57876535` 新建分支 `e-publish-visuals-1205`，本目录为唯一提交内容。未改动产品代码，未推送 main。
