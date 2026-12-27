<div align="center">

<h1>☁️ Cloudflare Worker Nav</h1>

简体中文 | [English](README_EN.md)

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-F38020?style=for-the-badge&logo=Cloudflare&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?style=for-the-badge&logo=typescript&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-38B2AC?style=for-the-badge&logo=tailwind-css&logoColor=white)
![Hono](https://img.shields.io/badge/Hono-E36002?style=for-the-badge&logo=hono&logoColor=white)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge)](LICENSE)

一个开源、部署在 Cloudflare Workers + D1 上的个人书签导航站，支持公开/私有隔离、图标自动获取与网页端管理后台。

[核心亮点](#highlights) · [快速部署](#deploy) · [域名与安全配置](#cloudflare) · [使用说明](#usage) · [常见问题](#faq)

</div>

<a id="highlights"></a>

- **纯免费额度运行**：Workers + D1 免费计划即可承载，静态资源走 Static Assets 不计入 Worker 调用次数，支持本地首字母图标（0 图标请求），无需绑卡开 R2。
- **公开 / 私有隔离**：`/` 访客页隐藏后台入口，私有分类与链接不向访客返回，`/admin` 登录后管理。
- **免折腾图标与自动识别**：一键识别网页标题、描述与图标（子路径失败自动回退首页）；图标代理支持多级回退（DuckDuckGo → Google Favicon → 网页解析 → 安全父域名 → 首字母兜底）。
- **零本地环境部署**：Fork 仓库填 6 个 GitHub Secrets，点一次 Actions 自动建表上线。

<div align="center">
  <img width="1853" height="915" alt="Cloudflare Worker Nav 预览" src="https://github.com/user-attachments/assets/3aae9fbc-b383-4fbf-8717-91513233e81a" />
</div>

---

## ✨ 功能概览

- **两级分类**：支持顶级分类和子分类；桌面端悬停、手机端点击展开，登录后右键分类标签即可编辑或删除。
- **拖拽排序与多选整理**：按需加载 `SortableJS` 拖拽排序；多选模式支持批量移动分类、切换公开/私有、设为本地首字母图标或删除。
- **自动识别与图标管理**：添加/编辑链接可一键抓取元数据（仅填充空白字段）；无图标自建站可勾选「使用本地首字母图标」（或填 `letter`）实现零请求，IP / `localhost` 自动使用本地首字母图标；编辑弹窗支持单条刷新图标缓存。
- **常用推荐**：仅统计管理员登录后的点击次数（同设备 30 分钟防抖），登录后在顶部显示访问量前 24 条书签，支持单独清零计数。
- **搜索、主题与快捷键**：站内搜索（标题 > 描述 > 网址）与外链搜索引擎切换、暗色/亮色主题；`Ctrl/Cmd + K` 聚焦搜索、`Esc` 关闭弹窗或清空、`Enter` 打开第一条站内结果。
- **设置、导入导出与只读令牌**：支持修改标题与背景图、JSON 备份导入/导出、Chrome / Edge / Firefox HTML 书签导入（自动跳过非 `http/https` 与内联图标、合并超两级目录、分批上传）、只读 API Token 管理、分页安全日志与主屏幕添加（不做离线缓存，需联网使用）。

<details>
<summary><b>展开查看缓存策略与安全实现细节</b></summary>

### 缓存与请求数控制
- **静态资源免配额**：`public/` 下的 `output.css`、`client.min.js` 及站点图标由 Cloudflare Workers Static Assets 直接返回，不计入 Worker 调用次数；CSS/JS 构建时附加内容哈希 `?v=...` 并通过 [public/_headers](public/_headers) 设置 1 年缓存。
- **边缘缓存（`caches.default`）**：未登录访客首页 `/`（5 分钟）、`/manifest.json`（1 小时）、`/api/icon`（真实图标浏览器 24 小时 / 边缘 7 天，兜底 SVG 与失败回退 24 小时）；后台增删改或导入数据后自动清除公开页面缓存。
- **按分类懒加载**：首屏只加载当前可见分类的图标，其他分类切换后再加载。

### 隐私与安全
- **隐藏后台与隐身 404**：访问 `/` 不显示登录按钮，访问 `/admin`（或 `?admin`）才在 Dock 栏显示「登录」；未登录访问后台或私有接口统一返回 `404`。
- **登录与会话**：开启 CSP、CSRF 同源校验、`/api/*` 请求体 `50KB` 上限、常量时间密码比对、服务端 7 天有效期的签名会话（滑动续签）以及 D1 登录失败限流（连续错 5 次锁定 IP 15 分钟）。
- **图标代理防护**：`GET /api/icon` 校验单域名同源 `Sec-Fetch-Site` / `Referer` / `Origin`（外站盗链或无来源直刷返回 `403`），提前拒绝内网、保留域名及本站自身（返回 `400`）；对返回内容做文件头（Magic Bytes）校验，过滤 HTML 错误页与 Google 默认地球图。
- **自定义 URL 回退**：自定义图标抓取失败时自动回退域名探测，返回 24 小时 TTL 以便原地址恢复后重新拉取。
- **元数据抓取限制**：`POST /api/link/meta` 仅管理员可用，仅抓取公网 `http/https`（拦截内网、带账号密码链接和本站自身并返回 `400`），最多跟随 6 次跳转、8 秒超时、流式最多读取 `1.5MB` 并在命中标题后提前停止，兼容 UTF-8 与 GBK 等中文编码；子路径失败、缺标题或跳登录页时自动回退抓同域首页；DNS 解析到内网地址的情况由 Cloudflare 平台出站限制兜底。

</details>

---

<a id="deploy"></a>

## 🚀 快速部署

### 前置步骤：创建 D1 数据库
1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com)。
2. 进入 **Workers & Pages** → **D1 SQL Database**，创建名为 `nav-db` 的数据库（名称须保持为 `nav-db`，以匹配 `wrangler.toml.example` 和 GitHub Actions 自动建表命令）。
3. 复制页面上的 **Database ID**（UUID 格式）备用。

### 方式一：GitHub Actions 自动部署（推荐）
1. **Fork 本仓库**到你的 GitHub 账号下。
2. **准备 Cloudflare 凭证**：
   - **API Token**：在 [API Tokens](https://dash.cloudflare.com/profile/api-tokens) 使用 `Edit Cloudflare Workers` 模板创建，并点击 **添加更多权限** 补充一条 **`账户 (Account)` → `D1` → `编辑 (Edit)`**（模板默认不含 D1 权限，不加会导致首次自动建表无法执行）。
   - **Account ID**：在 Cloudflare Dashboard → **Workers & Pages** 页面右侧复制。
3. **配置 GitHub Secrets**：进入仓库 **Settings** → **Secrets and variables** → **Actions** → **New repository secret**，添加以下 **6 个密钥**：

| 密钥名称 | 说明 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账户 ID |
| `CLOUDFLARE_D1_ID` | 前置步骤创建的 D1 Database ID |
| `PASSWORD` | 自定义管理员登录密码（用于登录 `/admin`） |
| `COOKIE_SECRET` | 自定义随机字符串（32 位以上字母数字，用于签名登录 Cookie，无需记住） |
| `TOKEN_SALT` | 自定义随机字符串（32 位以上字母数字，与 `COOKIE_SECRET` 不同即可，用于加密只读 API 令牌，无需记住） |

> 提示：`PASSWORD`、`COOKIE_SECRET`、`TOKEN_SALT` 都是**你自己定**的，不是从 Cloudflare 后台复制的。后两项可用密码生成器随机生成，或在终端执行两次 `openssl rand -hex 32` 分别填入；日后若修改 `COOKIE_SECRET` 仅需重新登录，修改 `TOKEN_SALT` 会使之前生成的只读 API 令牌失效。

4. **触发部署**：
   - **首次部署**：在仓库 **Actions** → **Deploy Worker** → 点击 **Run workflow**（`init_db` 保持默认 `auto`，全新空库会自动执行 `migrations/0001_init.sql` 建表，已有数据不会覆盖）。
   - **后续更新**：推送代码到 `main` 分支即自动构建、类型检查、测试并部署。

### 方式二：本地 Wrangler CLI 部署
本地需安装 Node.js（建议 v20/v22+）：

```bash
# 1. 克隆并安装依赖
git clone https://github.com/<你的用户名>/cf-worker-nav.git
cd cf-worker-nav
npm install

# 2. 登录 Cloudflare
npx wrangler login

# 3. 创建本地配置并填入真实的 D1 Database ID
cp wrangler.toml.example wrangler.toml

# 4. 初始化远程数据库（仅全新空库执行，切勿对已有数据的库重复执行！）
npx wrangler d1 execute nav-db --remote --file=migrations/0001_init.sql

# 5. 构建并部署
npm run deploy
```

> 首次本地部署后，请在 Cloudflare Dashboard → Workers & Pages → `cf-worker-nav` → **Settings** → **Variables and Secrets** 中添加 `PASSWORD`、`COOKIE_SECRET` 和 `TOKEN_SALT`。

### 方式三：Cloudflare Pages 直连 GitHub 部署
适合习惯直接在 Cloudflare 控制台连接仓库的用户（构建产物输出到 `dist/pages`，含 `_worker.js` 与自动生成的 `_routes.json`，不影响 Workers 部署）：

1. **Fork 本仓库**到你的 GitHub 账号下。
2. 进入 Cloudflare Dashboard → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**，选择你的 Fork 仓库并填写构建配置：
   - **Build command**：`npm run build:pages`
   - **Build output directory**：`dist/pages`
3. 首次自动构建完成后，按顺序完成以下 4 步（缺一步会报 `500`）：
   1. 在项目 **Settings → Bindings** 添加 D1 数据库绑定：变量名填 **`DB`**，数据库选 `nav-db`。
   2. 在 **Settings → Variables and Secrets** 添加环境变量 / 密钥：`PASSWORD`、`COOKIE_SECRET`、`TOKEN_SALT`（均为自定义值，后两项随机生成 32 位以上字母数字即可，无需记住）。
   3. **仅全新空库执行一次建表**：打开 D1 控制台的 `nav-db` → **Console**，粘贴执行 [migrations/0001_init.sql](migrations/0001_init.sql)（或本地执行 `npx wrangler d1 execute nav-db --remote --file=migrations/0001_init.sql`）。
   4. 回到 Pages 项目 **Deployments**，点击最新记录右侧的 **Retry deployment（重试部署）**，让 D1 绑定与环境变量生效。

> 说明：也支持本地 CLI 部署（`npm run build:pages && npx wrangler pages deploy dist/pages`）。Pages Functions 与同账号 Workers 共享免费版每日 `100,000` 次请求额度（静态文件不限量不计入额度）；默认 `*.pages.dev` 域名不支持自定义 WAF 规则，绑定自定义域名后即可使用下方 WAF 模板。

---

<a id="cloudflare"></a>

## ⚙️ Cloudflare 域名配置建议

- **缓存配置**：在 **缓存（Caching）→ 配置（Configuration）** 中将 **浏览器缓存 TTL（Browser Cache TTL）** 设为 **`遵循现有标头（Respect Existing Headers）`**。无需额外配 Cache Rules 或 Page Rules，静态资源由 Workers Static Assets 返回，动态接口由代码内的 `caches.default` 处理。
- **HTTPS 强制跳转**：在 **SSL/TLS → 边缘证书** 中开启 **「始终使用 HTTPS（Always Use HTTPS）」**，避免明文 `http://` 请求打进 Worker。
- **可选：WAF 自定义规则模板**（**安全性 → WAF → 自定义规则**，操作选 **阻止 / Block**，将 `nav.yourdomain.com` 换成你自己的域名）：

```text
(http.host eq "nav.yourdomain.com") and (
  not (cf.edge.server_port in {80 443}) or
  not (
    (http.request.uri.path in {"/" "/admin" "/manifest.json" "/robots.txt" "/client.min.js" "/output.css"}) or
    (starts_with(http.request.uri.path, "/api/")) or
    (ends_with(http.request.uri.path, ".png")) or
    (ends_with(http.request.uri.path, ".jpg")) or
    (ends_with(http.request.uri.path, ".jpeg")) or
    (ends_with(http.request.uri.path, ".webp")) or
    (ends_with(http.request.uri.path, ".svg")) or
    (ends_with(http.request.uri.path, ".ico")) or
    (ends_with(http.request.uri.path, ".avif"))
  ) or (
    not (http.request.method in {"GET" "HEAD" "OPTIONS"}) and
    not (http.request.method eq "POST" and starts_with(http.request.uri.path, "/api/"))
  )
)
```

> 非 `80/443` 端口（如 `:8080`、`:8443`）、白名单之外的扫描路径（如 `/.env`、`/wp-login.php`）以及非 `GET/HEAD/OPTIONS` 且非 `POST /api/*` 的请求，均在 Cloudflare 边缘直接拦截，不消耗 Worker 请求数。

---

<a id="usage"></a>

## 📖 使用说明

1. 访问 `/` 只看到公开书签；访问 `/admin`（例如 `https://nav.yourdomain.com/admin`）后，底部 Dock 栏会出现 **「登录」** 按钮。
2. 输入 `PASSWORD` 登录后，底部 Dock 栏会展开全部管理按钮：

| 按钮 | 功能 |
|---|---|
| **添加 / 分类** | 新增书签（支持自动识别与勾选本地首字母图标）或新增一/二级分类 |
| **排序** | 开启拖拽排序，拖动后自动保存 |
| **多选** | 勾选多张卡片后批量移动分类、设私有/公开、设为本地首字母图标或删除 |
| **设置** | 修改站点标题、预览并保存背景图、导入 JSON / HTML 书签、导出 JSON、管理只读 API Token |
| **日志** | 分页查看登录与安全记录，或清空日志 |

---

<a id="dev"></a>

## 🛠️ 技术栈与本地开发

| 部分 | 使用技术 | 说明 |
|---|---|---|
| **运行平台** | Cloudflare Workers | 免费计划每日 `100,000` 次请求，单次 `10ms` CPU、`128 MB` 内存 |
| **后端框架** | Hono v4 | 路由、JSX 服务端渲染、安全头与 CSRF 中间件 |
| **数据库** | Cloudflare D1 | SQLite 数据库（免费计划每日 `500 万` 行读、`10 万` 行写，单库上限 `500 MB`） |
| **语言与校验** | TypeScript v5 + Zod v3 | 服务端与客户端分别做类型检查，接口参数使用 Zod 校验 |
| **前端与样式** | esbuild + Tailwind CSS v4 + DaisyUI v5 | `src/client/` 打包为 `public/client.min.js`，样式编译为 `public/output.css` |
| **测试** | Vitest + Miniflare | 本地 `workerd` + D1 单元测试与接口集成测试 |

```bash
# 1. 复制环境变量和 Wrangler 配置模板
cp .env.example .dev.vars
cp wrangler.toml.example wrangler.toml
# 编辑 wrangler.toml 填入你的 D1 Database ID

# 2. 初始化本地模拟数据库
npx wrangler d1 execute nav-db --local --file=migrations/0001_init.sql

# 3. 启动本地开发服务器
npm run dev

# 4. 运行类型检查和测试
npm run typecheck
npm test
```

---

<a id="faq"></a>

## ❓ 常见问题

**Q: 部署后提示 `"Database D1 is not bound"`？**
> 检查 `CLOUDFLARE_D1_ID`（或本地 `wrangler.toml` 的 `database_id`）是否填成了数据库名字 `nav-db`，这里需要填 UUID 格式的 Database ID。

**Q: 输错 5 次密码被锁了怎么解封？**
> 默认锁定 15 分钟自动解除；如果想立刻解封，可以在 Cloudflare D1 控制台执行 `DELETE FROM login_attempts;`。

**Q: 只读 API Token 怎么用？能不能给它写权限？**
> 登录后在 **「设置」→「只读 API 令牌」** 生成并复制（明文只显示一次）。请求时带请求头 `Authorization: Bearer <token>` 可调用 `GET /api/data` 读取全部书签（含私有书签），默认不能修改数据。如确实需要写权限，可修改 [src/middleware/auth.ts](src/middleware/auth.ts#L160) 后重新部署。

**Q: 某个网站抓不到图标或图标显示错了怎么办？**
> 编辑该链接时点 **「🔄 刷新图标缓存」** 重新抓取并立即重载，或填入稳定的图标 URL；如果该站点本身没有图标，勾选 **「使用本地首字母图标」**（或多选批量设置），之后不再发图标请求。

**Q: 同一个网址能加两次吗？**
> 同一个分类下不能添加重复网址，但可以把同一网址分别添加到不同分类里。

---

## 📄 开源协议

本项目基于 [MIT License](LICENSE) 开源，可自由使用、修改与分发，只需保留原版权与许可声明。
