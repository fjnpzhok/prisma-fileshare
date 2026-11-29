# 文件分享站（Prisma Compute 免费版）

一个跑在 [Prisma Compute](https://www.prisma.io/compute) 免费档上的文件分享站：上传文件生成分享链接，可以发预览页让人先看，也可以发直链让对方点开直接下载。文件存在 Prisma 桶存储（S3）里，文件名等信息存在自带的 Postgres 里，不用自己买服务器，不用绑卡。

免费档额度（每月重置）：100 万次请求、360 GB·小时内存、4 个活跃 vCPU·小时、10GB 出站流量；文件存在桶存储里（免费额度官方未公布），不占数据库 2GB。额度用完应用会暂停到下月，不会扣费。

## 部署步骤（全程点鼠标）

1. 点右上角 **Fork**，把这个仓库复制到你自己的 GitHub 账号下。
2. 打开 https://www.prisma.io/compute ，点 **Get Started**，用 GitHub 或 Google 账号注册（免费，不用绑卡）。
3. 进控制台后点 **New Project**，选手动方式（不要选模板），给项目起个名字。
4. 选地区：离你近的就行，国内用户选 **Singapore（新加坡）** 或 **Tokyo（东京）**。
5. 点 **Install Prisma on GitHub**，授权并选择你刚 Fork 的这个仓库。
6. 点 **Create project and continue** 开始构建；出现黄色提醒时点 **Finish setup**，把 Prisma 发来的合并请求合并掉。
7. 等状态变成 **Live**，点开访问链接，就是你的文件分享站。

之后每次 push 都会触发 `.github/workflows/prisma-deploy.yml` 自动部署。跑完在 Actions 的这次 run 页面下方会有一张「部署结果」表，列出 `outcome`、`build-id` 和**实际部署到的地址**——`outcome` 不是 `succeeded` 就说明这次没真正部署，线上不会更新（这个 action 拿不到凭据时会「跳过」但退出码仍是 0，容易误判成成功）。

### 部署机制（几个容易踩的点）

- **每次部署都是新进程，不是原地替换。** 服务身份（`<service-id>.sin.prisma.build`）不变，域名、环境变量、数据库和桶的绑定都挂在服务上；部署本身是不可变快照，新的建好、健康检查通过、切流量，旧的标记 `REMOVED` 退役。所以**进程内状态全丢**：管理员会话、限流计数都会清零，每次部署后要重新登录一次。
- **产物没变就不会产生新部署。** 空提交（`--allow-empty`）产出的 bundle 与上一版字节相同，Builds 页可能显示 `DEPLOYED`，但部署历史里不会多出一条，线上进程也不重启。
- **判断部署是否真生效，看 `/version` 的 `startedAt`。** 版本号可能因为缓存看着像旧的，但 `startedAt` 只有进程真的重启才会变。
- **`environment` 输入留空时，部署目标由项目里的「默认分支」决定**，不是由 GitHub 仓库的默认分支决定。项目里如果残留一个带 `DEFAULT` 标记的旧分支，main 的提交会被投递到那个分支的 compute 上，表现就是「CI 全绿但线上版本不动」。在控制台 Branches 页把 main 设为默认即可修正。
- **自定义域名的 CNAME 要指向「当前持有这条路由的那个服务」**，不一定是 `switchboard.sin.prisma.build`（报错文案里那句建议有误导性）。域名挂在 A 服务上而 CNAME 指向 B，就会 502 或报 `CnameTargetMismatch`。状态流转是 `WAITING FOR DNS → PROVISIONING CERTIFICATE → ACTIVE`，卡在第一步时点 **Check again** 立即重校验。

## 使用

- 把文件拖进页面（或点击选择），上传成功后列表里有两个复制按钮：
  - **复制链接**（`/f/<id>`）：对方点开先看到预览页（图片/视频/音频/PDF/文本能直接看），点「下载文件」按钮才下载。
  - **复制直链**（`/d/<id>`）：对方点开就直接开始下载，不经过任何页面；也能直接粘到 IDM、aria2、迅雷这类下载器里用（支持断点续传）。
- 图片、视频、音频、PDF、文本文件可以点「预览」直接在页面里看（视频能拖进度条），不用先下载。
- 每个文件可以单独设分享密码：在文件卡片上点「设密码」（之前传的旧文件也能补），别人打开链接要先输对密码才能下载/预览；点 👁 能看到密码原文，不怕忘；点「改密码」留空 = 取消。密码存明文，能进数据库后台的人能看到，保管好自己的 Prisma 账号。有密码的文件用直链分享时，对方会先看到输密码的页面，输对后自动跳回来开始下载，不会白输一遍密码。
- 可以给整个网站加登录密码：在首页「网站登录密码」一栏设置（部署完先自己打开设好）。设置后只有登录的人能打开首页、上传、删除；分享链接不受影响，别人照常打开。改密码要先输对旧密码，新密码留空 = 取消登录密码。密码同样加密存，忘了只能去数据库里删掉 site_config 表的 admin_password 那一行。
- 单个文件上限 1GB（建议 100MB 以内，传得更快更稳）；桶存储免费额度官方未公布；每月下载流量 10GB，超了当月暂停、下月恢复。
- 首页右上角有版本号徽标（如 `v1.2.8`），点它弹出更新日志。部署完先看一眼版本号，对上了就说明新代码已经生效，不用猜。
- 注意：知道链接的人都能上传和下载，别把网址到处公开。

## 链接格式

| 地址 | 作用 |
|---|---|
| `/f/<id>` | 分享页：先预览，页面里再点下载（适合发给要「先看一眼」的人） |
| `/d/<id>` | **直链**：直接返回文件，浏览器/下载器立刻开始下载，不渲染任何页面 |
| `/view/<id>` | 内联预览：图片/视频/音频/PDF 在页面里直接打开用，不触发下载 |
| `/version` | 版本探测，返回 `{"version","build","startedAt"}`，不用登录 |

直链返回的响应头带 `content-disposition: attachment; filename=...` 和 `accept-ranges: bytes`，所以文件名不会变成随机 id，断点续传也能用。有密码的文件访问 `/d/<id>` 会先跳到输密码页，解锁后自动回到直链开始下载。

## 版本与更新日志

当前版本 **v1.2.8**（2026-11-29 构建）。

## 同步上游更新

Fork 之后上游（`fjnpzhok/prisma-fileshare`）发了新版本，在你的 Fork 页面点 **Sync fork → Update branch** 把代码合进来。合并后推送会触发 workflow，自动重新部署。

结果分三种：

| 你的 Fork 状态 | 同步结果 |
|---|---|
| 没改过代码（绝大多数情况，配置都存数据库里） | 快进合并，无冲突，最干净 |
| 改过代码，但和上游改的不是同一处 | 生成一个合并提交，你的改动保留，上游改动也进来 |
| 改过代码，且和上游改了同一行 | 提示无法自动合并，要手动解决冲突：开 PR 在网页上改，或本地 `git merge` 后推上去 |

**同步不会丢数据**。文件和元数据都在 Prisma 项目的桶存储和 Postgres 里，跟仓库无关，同步代码不影响已上传的文件、分享密码、站点密码。

**数据库表结构会自动迁移**。建表用的是 `CREATE TABLE IF NOT EXISTS`，加字段用的是 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`，都是幂等的，上游新增字段时启动就会自动补上，不用手动跑 SQL。但如果上游做了破坏性改动（改列名、删列），旧数据可能对不上，这种情况先看更新日志里的说明。

唯一要留神的是**你自己改过的代码**：同步会覆盖或产生冲突。所以自定义改动尽量挑上游不怎么动的文件，或者干脆改完就不跟进上游了。

## 自定义域名（可选）

控制台左侧 **Apps → 你的项目 → Domains（Routing URLs）→ Add**，填你的域名（比如 `share.你的域名`），按提示在域名服务商处添加一条 TXT 记录和一条 CNAME 记录（用 Cloudflare 的话，代理状态先关掉选「仅 DNS」），回来刷新验证通过就能用自己的域名访问。每个服务最多绑 3 个域名。

## 项目结构

| 文件 | 作用 |
|---|---|
| `src/server.ts` | 全部后端逻辑都在这一个文件里：路由、SQL、S3 读写、以及所有页面的 HTML/CSS/JS 模板 |
| `src/service.ts` | 声明 compute 服务：用 node 构建，依赖注入 `db` 和 `store` |
| `module.ts` | `appRoot`，声明 `database`（Postgres）和 `uploads`（桶存储）两个节点 |
| `prisma.config.ts` | Prisma 配置，`entry` 指向 `module.ts` |
| `scripts/` | 加固断言脚本：`gen-hardening-module.cjs` 从 `server.ts` 抽出纯函数生成临时模块，`check-hardening.ts` 跑 23 项断言（MIME 净化、内联白名单、ID 熵）。改完安全相关代码可以复跑 |
| `.github/workflows/prisma-deploy.yml` | 推送到 GitHub 即触发部署 |

改代码基本只会动 `src/server.ts`。版本号、更新日志、所有路由和页面样式都在这个文件里，改完记得同步 README 的「版本与更新日志」。

## 本地运行（开发者）

```bash
npm install
npm run build
npx prisma dev
```

注意：`prisma dev` 目前**不支持 Windows**，会直接报 `DEV.PLATFORM_UNSUPPORTED: local dev is not supported on Windows yet`。要本地调试得用 macOS / Linux，或者推上去靠 GitHub Actions 部署后在线上验证。
