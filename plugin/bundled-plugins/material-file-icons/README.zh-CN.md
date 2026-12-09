# Material 文件图标（彩色）

由 [material-icon](https://github.com/material-extensions/vscode-material-icon-theme) 的 SVG 文件库转换而来的思源笔记图标包。

## 概览

- **1052 个**彩色文件类型图标（含 43 个 light 变体）
- **199 个**思源 UI 图标 symbol，其中 **41 个**已映射到本库图标
- SVG 容器 id：`iconsMaterialFiles`
- 最低思源版本：**3.7.0**

## 安装

1. 将 `package.zip` 解压（或直接使用本目录）
2. 思源 **设置 → 外观 → 图标**
3. 点击 **...** 菜单 → **导入**，选择 `package.zip`
4. 在图标集中选择 **Material 文件图标（彩色）**

## 图标命名

文件图标 symbol id = `icon` + 文件名 PascalCase：

- `python.svg` → `#iconPython`
- `javascript-map.svg` → `#iconJavascriptMap`
- `folder-angular-open.svg` → `#iconFolderAngularOpen`
- `nodejs_alt.svg` → `#iconNodejsAlt`

可在自定义 CSS 或挂件中引用：

```html
<svg width="20" height="20"><use href="#iconPython"></use></svg>
```

## 已映射的 UI 图标

| 思源 symbol | 本库 SVG |
| --- | --- |
| `iconAccount` | `authors.svg` |
| `iconBug` | `sentry.svg` |
| `iconCheck` | `verified.svg` |
| `iconCode` | `javascript.svg` |
| `iconDark` | `moon.svg` |
| `iconDatabase` | `database.svg` |
| `iconDownload` | `folder-download.svg` |
| `iconEdit` | `editorconfig.svg` |
| `iconEmail` | `email.svg` |
| `iconFile` | `document.svg` |
| `iconFiles` | `document.svg` |
| `iconFilesRoot` | `folder-src.svg` |
| `iconFolder` | `folder-other.svg` |
| `iconFont` | `font.svg` |
| `iconGallery` | `image.svg` |
| `iconGit` | `git.svg` |
| `iconGraph` | `graphql.svg` |
| `iconHTML5` | `html.svg` |
| `iconHelp` | `readme.svg` |
| `iconImage` | `image.svg` |
| `iconInlineCode` | `typescript.svg` |
| `iconKey` | `key.svg` |
| `iconLanguage` | `i18n.svg` |
| `iconLock` | `lock.svg` |
| `iconMarkdown` | `markdown.svg` |
| `iconMath` | `mathematica.svg` |
| `iconPDF` | `pdf.svg` |
| `iconPlugin` | `robot.svg` |
| `iconPreview` | `mermaid.svg` |
| `iconRecord` | `audio.svg` |
| `iconRefresh` | `dependencies-update.svg` |
| `iconSearch` | `search.svg` |
| `iconSettings` | `settings.svg` |
| `iconSiYuan` | `siyuan.svg` |
| `iconTable` | `table.svg` |
| `iconTags` | `label.svg` |
| `iconTerminal` | `console.svg` |
| `iconTrashcan` | `folder-trash.svg` |
| `iconUpload` | `folder-upload.svg` |
| `iconUsers` | `authors.svg` |
| `iconVideo` | `video.svg` |

其余 UI 图标沿用思源 v3.6.5 经典 Material 图标（参考 `material_sy365`），安装后界面保持完整。

## 文件清单

- `icon.js` — symbol 注入脚本
- `icon.json` — 图标包元数据
- `icon.png` / `preview.png` — 封面与预览图
- `icons-preview.html` — 本地图标检索预览页
- `tools/generate.py` — 转换脚本（可重复生成）

## 来源与许可

图标素材来自 material-icon 项目（MIT），基础 UI 图标来自思源笔记 v3.6.5 Material 图标集（AGPL-3.0）。
