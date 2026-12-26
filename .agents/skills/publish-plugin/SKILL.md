---
name: publish-plugin
description: 把印记（blocknotes）插件发布出去——打包 package.zip、算 sha256、写集市 index.json 条目并开 PR 上架到插件市场、仓库地址直装、本机验证，以及把内置插件（plugin/bundled-plugins）迁出为市场分发。只要用户提到发布、上架、分发、打包插件，或提到插件市场、集市、bazaar、package.zip、仓库直装、「怎么让别人装我的插件」，就用这个技能，哪怕没出现「发布」二字。
---

# 发布印记插件

适用两类执行者：有 shell 的 agent（照命令逐步执行），和印记内置助手（只读得到这一页，见末节）。

## 开始前

- 工具：Node（跑打包脚本）；`gh` 且已 `gh auth login`（建仓库、发 Release、取 `assetId`、开 PR）。没装 `gh` 就在 GitHub 网页上做这几步的等价操作。
- 路线与仓库：路线不明、或不知道源码放哪个仓库（`owner/repo`）就先问用户。
- 推送、开 PR、建 Release 都是对外动作，执行前拿到用户同意。

## 先选路线

| 用户想要 | 路线 | 需要什么 |
| --- | --- | --- |
| 出现在「市场」列表里，别人能装、能收到更新 | 上架 | 源码仓库 + Release 附件 `package.zip` + 向集市仓库开一个 PR |
| 只给指定的人装，不进列表 | 仓库直装 | Release 里有 `package.zip`；对方在「市场」底部粘仓库地址 |

两条路都先把包在本机装一遍（第 3 步）再发出去。把源码放进 `plugin/bundled-plugins/`、在 `bazaar/index.json` 写 `local` 条目不算发布：内置副本只在空间首次创建时安装，已有空间里一直是旧副本，而且要随应用发版才生效。那是「随应用自带」的插件才走的路。

## 市场怎么运作

后面每一步都由这几条规则决定，出了错也靠它们定位：

- 市场目录是两份合并的：随应用发布的内置 `bazaar/index.json`，和远程 `https://howe1010.github.io/blocknotes-plugin/index.json`。远程目录带 ed25519 分离签名（`index.json.sig`），私钥只在集市仓库的 Actions secret 里——所以条目只能经集市仓库合并进目录，非回环的远程源验签不过就整份拒收。
- `package.type` 为 `local` 的条目只允许出现在内置目录。远程条目只能是 `url`（zip 地址）或 `asset`（GitHub Release 附件），两者都必须带 64 位十六进制 `sha256`，缺了这条就被静默丢弃。
- 集市仓库只放 `index.json`，插件包留在作者自己的仓库里，只引用不转载。
- 同名条目远程版本严格更高才顶替内置；相等或更低时列表里留的是内置那条。
- 目录条目的 `version` 必须与包内清单的一致，否则拒装（`BAZAAR_VERSION`）——抬版本时条目和 `plugin.json` 一起改。

规则的出处是 `rust/src/bazaar.rs`，拿不准的行为去读它。

## 第 1 步：对照远端约束自检

远程包比内置包多过几道闸，先自查，省得 PR 被打回或用户装不上：

1. 包根有 `plugin.json`（图标包是 `icon.json`）。外面多包一层只含单个子目录的包装目录也认。
2. `name` 匹配 `^[A-Za-z0-9_-]{1,128}$`，并且与目录条目的 `name` 完全一致。
3. `api` 为 `blocknotes` 时，`main` 与 `css` 指向的文件必须真的在包里。
4. 伴生服务只能是声明式的 `service: { runtime: "node" | "python", entry, … }`，且 `api` 必须是 `blocknotes`。`command` 形态和 `runtime: "binary"` 只有内置插件能用，远端一律拒收——它们等于放行任意 shell 命令和原生二进制。
5. 包里不能有可执行与脚本类文件（exe、dll、bat、cmd、sh、ps1、jar 等）、符号链接，也不能有绝对路径、上级目录、反斜杠、盘符、Windows 保留设备名这类不安全路径。
6. 体积上限：2000 个文件、单文件 32 MB、总计 64 MB。
7. `provides`、`hooks`、`agent` 的取值是闭集，写法见 `rust/src/extcatalog.rs`（有 `notes_extension_catalog` 工具时读它也是同一份）；`provides` 必须伴随 `service`。
8. `platforms`（端类型声明，2026-12-22）是闭集：`["desktop"]`、`["mobile"]` 或 `["desktop","mobile"]`，非空数组、不收 `"all"`，缺省 `["desktop"]`。各宿主按声明过滤页面加载；插件经 `ctx.platform`（`"desktop"` | `"mobile"`）感知当前宿主。非法声明一律拒收（`BAZAAR_PACKAGE`）。

对话造出来的插件草稿天然满足大半，重点核对第 4、5 条。

## 第 2 步：打包

```bash
node .agents/skills/publish-plugin/scripts/package-plugin.mjs <插件目录> --entry <owner/repo> --out dist --market /tmp/bn-market
```

从内置迁出的插件再加 `--catalog bazaar/index.json`（见「从内置迁到市场」）。

插件目录可以是仓库里的 `plugin/bundled-plugins/<名>/`、`plugin/<名>/`，插件工坊的草稿 `<空间>/.plugin-studio/drafts/<名>/`，或已装副本 `<空间>/siyuan-plugins/<名>/`。

脚本先按第 1 步预检，再排除测试文件与版本库垃圾（名单用 `--dry-run` 看），把插件目录确定性地压成 `dist/package.zip`（`plugin.json` 在 zip 根），输出 sha256 与字节数，把目录条目写到 `dist/catalog-entry.json`，并在 `/tmp/bn-market` 生成一个本机验证用的集市目录。同样的输入每次压出同一个 zip。`dist/` 在本仓库没有被忽略，验证完删掉它，或用 `--out` 指到仓库外。

没有脚本可跑时：用会写正斜杠路径的 zip 工具手工压（PowerShell 的 `Compress-Archive` 会写反斜杠路径，内核拒收），再算 `sha256sum package.zip`。

## 第 3 步：本机验证

把包经真实的安装管线装一遍，别拿线上目录当测试场，也别发了版才发现装不上：

```bash
BUDDY_BLOCKNOTES_BAZAAR_URL=/tmp/bn-market bin/blocknotes.exe serve --port 6808 --data /tmp/bn-market-data
```

内核用仓库里的 `bin/blocknotes.exe`，或自己刚编的 `rust/target/debug/blocknotes.exe`，都不在 PATH 上。Windows PowerShell 的环境变量写成 `$env:BUDDY_BLOCKNOTES_BAZAAR_URL=…`。

内核没有 `--help`、`--version`，不认识的参数一律忽略并照常启动；不带 `--data` 时数据目录落到可执行文件上三级的 `data/blocknotes`，而且一启动就往里装默认插件。所以每次启动都显式带 `--data` 指向临时目录，验证完删掉。

打开后到「插件管理 → 市场」里能看到条目、装得上、启用后核心功能逐条过；带伴生服务的，装完还要在插件管理里批准才运行。实测结果记下来，开 PR 时要写。内核前台运行，验证完 Ctrl+C 停掉；端口被占就换一个（Git Bash 里放到后台时 `kill` 停不掉它，要用 `taskkill //PID <pid> //F`）。

插件名与某个内置条目相同、版本又不高于它时，条目在市场里被内置遮住，本机验证里也看不到。目录版本必须与包内清单一致，绕不开——把 `plugin.json` 的 `version` 抬到比那条内置条目高，重新打包再验（带了 `--catalog` 的脚本会提示）。

## 第 4 步：建仓库并发 Release

插件原来嵌在别的仓库里（比如 `plugin/bundled-plugins/`）时，先让它单独成一个仓库——别带上外层的 `.git`，仓库根目录就是干净的插件目录：

```bash
mkdir -p /tmp/my-plugin && cp -R <插件目录>/. /tmp/my-plugin/ && rm -rf /tmp/my-plugin/.git
cd /tmp/my-plugin && git init -b main && git add -A && git commit -m "init"
gh repo create <owner/repo> --public --source . --push
```

已经有仓库就直接发版。要上架（`asset` 条目）必须是 GitHub 仓库；只做直装的话 Gitee 或自部署 Gitea 也行。

```bash
gh release create <标签> dist/package.zip --title <标签> --notes "<发版说明>"
```

标签用 `v<版本>`，与 `plugin.json` 的 `version` 对应（打包脚本结尾打印的命令已经代好标签与路径）。每次发布都抬 `version`，条目与 `plugin.json` 一起改：版本不变，已装用户永远看不到「更新」。

## 第 5 步 A：上架到市场

1. 取附件的 `assetId` 与体积：

   ```bash
   gh api repos/<owner/repo>/releases/tags/<标签> --jq '.assets[] | select(.name=="package.zip") | "\(.id) \(.size)"'
   ```

2. 开 PR。对集市仓库没有推送权限就先 fork：

   ```bash
   gh repo fork howe1010/blocknotes-plugin --clone && cd blocknotes-plugin
   git checkout -b add-<插件名>
   ```

   往 `index.json` 的 `entries` 里只加一条，`updated` 改成当天（形如 `2026-12-19T00:00:00Z`），然后提交并开 PR：

   ```bash
   git commit -am "Add <插件名>" && git push -u origin add-<插件名>
   gh pr create --title "Add <插件名>" --body "<实测说明：哪台设备、哪个印记版本、核心功能逐条过>"
   ```

   `compat` 如实填：没实测就是 `unknown`，不要写 `verified`。PR 上集市的 `validate.yml` 会实下附件核对 sha256、体积与包内名称。

3. 条目长这样（`catalog-entry.json` 已按清单生成好，补上 `assetId` 即可）：

   ```json
   {
     "name": "my-plugin",
     "kind": "plugin",
     "displayName": { "default": "我的插件", "zh_CN": "我的插件", "en_US": "My Plugin" },
     "description": { "default": "一句话说清它做什么、从哪里进入" },
     "version": "1.0.0",
     "author": "<plugin.json 的 author>",
     "repo": "<owner>/my-plugin",
     "compat": "unknown",
     "package": { "type": "asset", "repo": "<owner>/my-plugin", "assetId": 123456789, "tag": "v1.0.0", "sha256": "<package.zip 的 sha256>", "size": 12345 }
   }
   ```

   包里声明了伴生服务时，条目必须再带一块 `service`，否则 `BAZAAR_SERVICE_MISMATCH`：

   ```json
   "service": { "runtime": "node", "minRuntimeVersion": "22", "entry": "service/index.mjs", "mcpTools": false }
   ```

   其中 `runtime`、`entry`、`mcpTools` 三项要与 `plugin.json` 逐字一致。条目里登记了 `provides`、`hooks`、`agent` 的话同样要与包内一致（`BAZAAR_BEHAVIOR_MISMATCH`），不登记也可以。

4. 合并后集市的 `publish.yml` 会校验全部条目、签名、发到 Pages。客户端最迟 6 小时看到，或让用户在「插件管理 → 市场」点「刷新目录」。

`category`、`keywords`、`homepage` 只是展示字段，可缺省（现有条目用过「官方」「精选」「图标」）。

改用 `url` 条目的两种情况：包放在 Pages 站点下（`"url": "packages/my-plugin/1.0.0.zip"`，相对基址），或放在任意可访问的 http(s) 地址（如 Gitee 附件，绝对地址）。`asset` 条目一律从 `api.github.com` 下载，与用户选的是哪个市场源无关，受众连 GitHub 不稳时改用 `url`。

## 第 5 步 B：不进目录，仓库直装

Release 里放好 `package.zip`（名字固定），让对方在「插件管理 → 市场」底部的输入框粘 `owner/repo@<标签>`。GitHub、Gitee、自部署 Gitea 都认；Release 没有附件时会退而装该标签的源码归档，所以仓库根目录要保持干净。

只有 GitHub 资产自带摘要时才有哈希校验；其余情形（Gitee、Gitea、退到源码归档）没有哈希可钉，任务结果里标 `pinned: false`，要提醒对方确认来源可信。直装的插件不在目录里，发新版不会出「更新」，得让对方重新装一次。

## 上线后核对

上架后核对 `https://howe1010.github.io/blocknotes-plugin/index.json` 里有这条，应用内 `GET /api/bazaar/catalog` 的 `source.remote.signature` 为 `verified`。

## 从内置迁到市场

先看它随应用发出过没有：

```bash
git show HEAD:bazaar/index.json | grep '"name"'
git log --oneline -- plugin/bundled-plugins/<名>
```

- **没发过版**：不存在迁移。内置登记（`bazaar/index.json` 的条目、`rust/src/bazaar.rs` 的 `DEFAULT_PLUGIN_NAMES`）别提交，工作区里的那两处改动撤掉，直接走上面的流程，版本号不用抬。
- **发过版**才要处理这几件：
  - 从 `bazaar/index.json` 删掉内置条目，并把名字从 `DEFAULT_PLUGIN_NAMES` 里拿掉——数组长度 `[&str; N]` 同步减一，否则编译不过；README 里「默认安装」的清单一并改。不删条目的话，远程版本不严格更高就被内置遮住；名单里留着名字不报错，只是静默跳过。
  - 首个市场版本要严格高于任何已发出去的内置版本：相等或更低时被内置条目遮住，已装用户也看不到「更新」。
  - 展示字段要搬：`category`、`keywords`、`homepage` 只存在内置条目里，打包时带 `--catalog bazaar/index.json` 会自动搬；`compat` 从 `unknown` 重新挣。
  - 带 `command` 形态伴生服务的，改成声明式再上架，目录条目要补 `service` 摘要。
  - 老空间里留着旧副本，远程版本更高时才在「更新」页签出现。

## 出错了怎么对

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `BAZAAR_NAME` | 包内 `plugin.json` 的 `name` 与条目 `name` 不一致 | 改成一致 |
| `BAZAAR_PACKAGE` | 禁用文件、符号链接、不安全路径、`main`/`css` 不存在、`service` 声明非法或是 `command`/`binary` 形态 | 按第 1 步逐条查 |
| `BAZAAR_SERVICE_MISMATCH` | 包声明了 `service` 而条目没登记，或 `runtime`/`entry`/`mcpTools` 对不上 | 条目补 `service` 块并改齐 |
| `BAZAAR_BEHAVIOR_MISMATCH` | 条目的 `provides`/`hooks`/`agent` 与包内不一致 | 改齐，或从条目里删掉 |
| `BAZAAR_SIZE` | 文件数或体积超限 | 瘦身，测试文件与大资源别进包 |
| `BAZAAR_VERSION` | 目录条目的 `version` 与包内清单不一致 | 两处改成同一个版本 |
| 条目在市场里根本不出现 | 缺 `sha256`、`name`/`version` 不合规，整条被丢弃；或被同名内置条目遮住 | 看 `GET /api/bazaar/catalog` 的 `source.remote.invalid` 计数与同名条目 |
| `BAZAAR_SIGNATURE` | 远程源没带签名或签名不符 | 镜像必须原样搬运 `index.json` 与 `.sig`；自定义源只能做镜像，放不了自己的条目 |

## 没有 shell 的执行环境（印记内置助手）

你读得到这一页和用户的笔记，但压不了 zip、算不了哈希、推不了代码，也起不了内核。照下面做，照样帮得上：

- 核对。插件是你经插件工坊写的草稿时，按第 1 步逐条检查清单与文件构成，有问题先改草稿再谈发布。
- 产出。把第 2–5 步整理成用户可以直接粘贴执行的命令，`owner/repo`、版本、路径都替换好；条目 JSON 里的 `sha256`、`size`、`assetId` 留成占位符，并说明各自从哪一步的输出里取。提醒用户启动内核必须带 `--data`。
- 说实话。讲清哪几步要用户自己执行。想全程代劳，就换有 shell 的 agent（如 ZCode）读同一个技能。

无论哪种环境，对外发布前都先征得用户同意。
