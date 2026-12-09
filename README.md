# 角色卡小库（Card Deck）

给 TauriTavern / SillyTavern 用的一个本地角色卡小工具：

- 在里面写角色卡（名字 + 随便写的设定正文）
- 给角色卡配一张图片
- 导入现成的角色卡（PNG 卡、JSON 卡）
- 想玩的时候点一下，把角色卡直接发进当前聊天（不用自己复制粘贴）
- 可以选「带图发送」，把图片作为附件一起交给 AI

卡和图片都保存在本机，不上传、不联网同步。

## 安装

### TauriTavern（推荐）

TauriTavern 的扩展安装只接受匿名 HTTP(S) 的 Git 地址：

1. 打开 TauriTavern → 扩展抽屉 → **安装扩展**
2. 填入本仓库的 Git 地址（例如 `https://github.com/<你>/card-deck.git`），分支留空
3. 安装完成后刷新页面

如果只是自己用，也可以把整个文件夹放进数据目录：

```
<数据目录>/default-user/extensions/card-deck/
```

桌面端可以在「设置 → 数据目录」里看到数据目录的位置。手动放进去的扩展能正常加载，但因为没有 `.git`，不能在应用里检查更新。

### SillyTavern

把文件夹放进 `public/scripts/extensions/third-party/card-deck/`，刷新页面。

## 用法

1. 点输入框左边的 **角色卡** 图标（或扩展菜单里的「角色卡小库」）
2. 点右上角 **+** 写一张卡：名字、设定正文，点「选图」配图
3. 列表里每张卡有两个按钮：
   - **发送**：把卡作为一条用户消息发进当前聊天
   - **带图**：连图片一起发（这张卡得有图）
4. 默认发送后会自动让 AI 回复；可以在「扩展 → 角色卡小库」里关掉

## 关于图片和「AI 能不能看到图」

带图发送时，图片会作为附件挂在消息上：

- 聊天里能看到图片
- 如果模型支持看图，并且 Chat Completion 设置里的「媒体内联」开着（默认开），图片会一起进入模型上下文
- 如果模型不支持看图，图片只会显示在聊天里，模型看不到

## 数据存在哪

- TauriTavern：`<数据目录>/_tauritavern/extension-store/card-deck/`
  - `kv/main/cards.json` 卡片索引
  - `blobs/main/img_<id>.<ext>` 图片
- SillyTavern（没有扩展存储 API 时）：浏览器的 localStorage，只适合少量卡片

## 已知限制

- 不支持 `.charx`（CharX 压缩包），请先导出成 PNG 或 JSON
- 导入是单向的：不会把卡写回酒馆的角色列表，也不会修改酒馆里已有的角色
- 图片大于约 2.5 MB 时会自动缩到最长边 1024 px 再保存
- 发送是直接插入一条用户消息，不会走酒馆的「用户输入正则」处理

## 开发

```
card-deck/
├── manifest.json
├── index.js       # UI、存储、发送
├── lib.js         # PNG/JSON 卡解析、消息拼装（纯函数）
├── style.css
└── tests/lib.test.mjs
```

跑测试：

```bash
node --test tests/lib.test.mjs
```

版本：0.1.0
