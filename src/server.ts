// 文件分享站 — Prisma Compute 免费档演示项目
// 文件本体存在 Prisma 的 S3 桶存储里，文件名/大小等信息存在 Postgres 里。
// 上传生成分享链接，别人点开就能下载。
import { SQL } from "bun";
import service from "./service.ts";

const { db, store } = service.load();
const sql = new SQL({ url: db.url, max: 1, idleTimeout: 10, prepare: false });
const s3 = new Bun.S3Client({
  endpoint: store.url,
  bucket: store.bucket,
  accessKeyId: store.accessKeyId,
  secretAccessKey: store.secretAccessKey,
});

const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 单个文件上限 1GB（流式传输，不占内存）

// 当前版本号：发版时和 package.json 的 version 一起改，首页右上角会显示，用来确认部署到底生效没有
const APP_VERSION = "1.2.8";
const APP_BUILD = "2026-11-29";
// 进程启动时间：GET /version 会返回它。部署后如果这个时间没变，说明服务根本没重启，代码也就没更新
const STARTED_AT = new Date().toISOString();

// 更新日志：新版本往数组最前面加，首页点版本号就能看到。只写用户能感知的变化
const CHANGELOG: { version: string; date: string; items: string[] }[] = [
  {
    version: "1.2.8",
    date: "2026-11-29",
    items: [
      "补上内容安全策略（CSP）：禁止加载站外脚本、禁止被外部页面嵌入、禁止表单提交到站外，即使将来再出现注入点也执行不了",
      "补上 HSTS 和 Permissions-Policy：强制走 HTTPS，并关掉摄像头/麦克风/定位等用不到的浏览器能力",
      "上传的文件类型改成白名单校验后再入库，畸形或超长的类型值一律退回 application/octet-stream，避免污染下载响应头",
      "直传登记接口收紧文件 ID 校验：只接受本站生成的 16 位 ID，重复登记返回 409 而不是报 500",
      "分享密码长度加了上限，防止超长内容撑大数据库",
      "文件解锁的密码比对改为恒定时间且不再泄露密码长度",
      "密码页和分享页也加上 no-store，避免带跳转参数的页面被缓存",
    ],
  },
  {
    version: "1.2.1",
    date: "2026-11-29",
    items: [
      "支持 HEAD 请求：之前用 HEAD 探测首页会返回 404，部分监控会把站点误判成挂掉",
    ],
  },
  {
    version: "1.2.0",
    date: "2026-11-29",
    items: [
      "安全加固：上传的文件不再按客户端声明的类型直接内联渲染，HTML/SVG 一律降级，堵住「传个网页就在本站执行脚本」的口子",
      "管理员登录改成随机会话：退出登录、改密码会立刻让旧会话失效；以前那个凭据可以由密码哈希推导出来，读到数据库就能伪造",
      "登录和文件解锁加了失败次数限制，5 分钟内超过 10 次会暂时拒绝",
      "管理员密码改用 Argon2id 存储，老的单轮 sha256 仍然认，登录一次后自动升级",
      "分享文件 ID 从 10 位加长到 16 位（新上传生效，老链接不受影响）",
      "页面补上防 MIME 嗅探、防 iframe 嵌入、不泄露来源地址的安全响应头",
      "文件响应的 Range 解析加了边界校验，非法区间不再触发 500",
    ],
  },
  {
    version: "1.1.0",
    date: "2026-11-29",
    items: [
      "新增直链下载 /d/<id>：点开就直接开始下载，不经过预览页",
      "文件卡片新增「复制直链」按钮，和原来的「复制链接」并排",
      "分享页的「下载文件」按钮改用直链地址",
      "有密码的文件走直链时，解锁后自动跳回直链开始下载，不用再点一次",
      "旧的 /f/<id>?dl=1 继续可用，之前发出去的链接不会失效",
      "首页右上角显示版本号，点开可以看这份更新日志",
      "新增 GET /version，返回版本号、构建日期和进程启动时间，用来确认部署是否真的生效",
      "登录页底部也显示版本号，不用登录就能确认部署；登录页和管理页都加了 no-store，不再被缓存",
    ],
  },
  {
    version: "1.0.0",
    date: "2026-11-28",
    items: [
      "上传文件生成分享链接，文件存桶存储，元数据存 Postgres",
      "分享页预览：图片/视频/音频/PDF/文本直接在页面里看，视频能拖进度条",
      "每个文件可单独设分享密码，之前传的旧文件也能补设",
      "网站登录密码：设置后管理区要登录，分享链接不受影响",
      "大文件直传桶存储，绕开平台 60 秒请求限制，失败自动退回服务器转发",
      "单文件上限 1GB，下载支持断点续传",
    ],
  },
];

await sql`
  CREATE TABLE IF NOT EXISTS file_meta (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT 'application/octet-stream',
    size BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )
`;
// 分享密码：每个文件单独设，在文件卡片上改；存明文方便点小眼睛查看（旧版存的哈希也认）
await sql`ALTER TABLE file_meta ADD COLUMN IF NOT EXISTS password TEXT`;

function sha256Hex(s: string): string {
  return new Bun.CryptoHasher("sha256").update(s).digest("hex");
}
// 恒定时间比较：避免按字符逐位比出来的时间差泄露密码信息
function timingSafeEq(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}
// 解锁后发给浏览器的通行证：由文件 id + 密码算出，改不了、猜不到
function unlockToken(id: string, pwHash: string): string {
  return sha256Hex(`${id}:${pwHash}`);
}

// 网站登录密码（可选）：存在数据库里，在首页就能设置/修改，不用改代码。
// 设置后只有输对密码的人能打开首页、上传、删除；分享链接照常给别人打开，不受影响。
await sql`CREATE TABLE IF NOT EXISTS site_config (key TEXT PRIMARY KEY, value TEXT)`;
let adminPwHash: string | null = null;
async function loadAdminPw() {
  const rows = (await sql`SELECT value FROM site_config WHERE key = 'admin_password'`) as { value: string }[];
  adminPwHash = rows.length ? rows[0]!.value : null;
}
await loadAdminPw();

// 管理员密码用 Argon2id（Bun 内置），老的单轮 sha256 仍然认，验证通过后顺手升级
const LEGACY_SHA256 = /^[a-f0-9]{64}$/;
async function verifyAdminPw(pw: string, stored: string): Promise<boolean> {
  if (LEGACY_SHA256.test(stored)) {
    if (!timingSafeEq(sha256Hex(pw), stored)) return false;
    // 顺手升级成 Argon2id；升级失败只影响下次，不该让这次登录挂掉
    try {
      const upgraded = await Bun.password.hash(pw);
      adminPwHash = upgraded;
      await sql`UPDATE site_config SET value = ${upgraded} WHERE key = 'admin_password'`;
    } catch {}
    return true;
  }
  try {
    return await Bun.password.verify(pw, stored);
  } catch {
    // 存的值格式异常时当作验证失败，别抛出去变成 500
    return false;
  }
}

// 管理员会话：随机 token 存在服务端，能过期、能一次全踢。
// 以前用的是「密码哈希的 sha256 派生值」，谁读到数据库就能直接算出 cookie，等于绕过密码。
const sessions = new Map<string, number>();
const SESSION_TTL = 7 * 864e5;
function issueSession(): string {
  const token = crypto.randomUUID().replace(/-/g, "");
  sessions.set(token, Date.now() + SESSION_TTL);
  // 顺手清掉过期会话，避免 Map 无限长
  if (sessions.size > 1000) for (const [k, exp] of sessions) if (exp < Date.now()) sessions.delete(k);
  return token;
}
function readSession(req: Request): string | null {
  const token = (req.headers.get("cookie") ?? "").match(/fs_admin=([a-f0-9]{32})/)?.[1];
  if (!token) return null;
  const exp = sessions.get(token);
  if (!exp || exp < Date.now()) {
    sessions.delete(token);
    return null;
  }
  return token;
}
function isAuthed(req: Request): boolean {
  if (!adminPwHash) return true;
  return readSession(req) !== null;
}

// 简单的进程内限流：只对登录/解锁这类需要猜密码的接口生效，上传下载完全不经过它。
// ip 为空（拿不到真实客户端地址）时直接放行——宁可少一层防护，也不能把所有人算成一个桶误锁。
const attempts = new Map<string, { n: number; until: number }>();
function rateLimited(key: string, max = 10, windowMs = 5 * 60_000): boolean {
  if (!key.includes(":") || key.split(":")[1] === "") return false;
  const now = Date.now();
  const rec = attempts.get(key);
  if (!rec || rec.until < now) {
    attempts.set(key, { n: 1, until: now + windowMs });
    if (attempts.size > 5000) for (const [k, v] of attempts) if (v.until < now) attempts.delete(k);
    return false;
  }
  rec.n += 1;
  return rec.n > max;
}
function clearRate(key: string) {
  attempts.delete(key);
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function fmtSize(n: number): string {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
  return (n / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

function newId(): string {
  // 32 个字符、长度 16 → 80 bit 熵。256 能被 32 整除，所以 b % 32 没有取模偏差
  // （原来 36 进制下 256 % 36 余 4，前几个字符出现概率高一截，等于白丢熵）
  const chars = "abcdefghijkmnpqrstuvwxyz23456789";
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  let id = "";
  for (const b of buf) id += chars[b % 32];
  return id;
}

// 按扩展名给文件分个类，页面上显示不同颜色的标签
function fileKind(name: string): { tag: string; cls: string } {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"].includes(ext)) return { tag: "IMG", cls: "img" };
  if (["mp4", "mov", "mkv", "webm", "avi"].includes(ext)) return { tag: "VID", cls: "vid" };
  if (["mp3", "wav", "flac", "ogg", "m4a"].includes(ext)) return { tag: "AUD", cls: "aud" };
  if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) return { tag: "ZIP", cls: "zip" };
  if (["pdf"].includes(ext)) return { tag: "PDF", cls: "pdf" };
  if (["doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md"].includes(ext)) return { tag: "DOC", cls: "doc" };
  if (["exe", "msi", "dmg", "apk"].includes(ext)) return { tag: "APP", cls: "app" };
  return { tag: "BIN", cls: "gen" };
}

// 内联展示白名单：只有这些类型允许浏览器在页面里直接渲染。
// 关键点：text/html 和 image/svg+xml 都能执行脚本，绝不能让客户端指定的 MIME 原样生效，
// 否则上传一个 .html/.svg 就能在本站同源下跑 JS，等于把管理员会话拱手让人。
const INLINE_OK = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp",
  "video/mp4", "video/webm", "audio/mpeg", "audio/ogg", "audio/wav",
  "application/pdf",
]);
function inlineMime(mime: string): string | null {
  const m = (mime || "").toLowerCase().split(";")[0]!.trim();
  if (INLINE_OK.has(m)) return m;
  // 文本一律强制纯文本，浏览器就不会把它当 HTML 解析
  if (m.startsWith("text/")) return "text/plain; charset=utf-8";
  return null;
}

// 入库和出库都过一遍：类型必须是标准的 type/subtype。
// 客户端声明什么就存什么的话，畸形值（含换行、超长）会被原样写进下载响应头。
const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
function sanitizeMime(raw: unknown): string {
  const m = String(raw ?? "").toLowerCase().split(";")[0]!.trim();
  return MIME_RE.test(m) ? m : "application/octet-stream";
}

// 直传桶的地址要进 CSP 的 connect-src，否则浏览器会拦掉预签名 PUT
const STORE_ORIGIN = (() => {
  try {
    return new URL(store.url).origin;
  } catch {
    // 拿不到就退成「所有 https」——比放行 http 安全，也不会因为配置差异把上传打死
    return "https:";
  }
})();

// 内容安全策略：脚本只认本站（页面确实用了内联脚本和 onclick，所以必须带 'unsafe-inline'），
// 但站外脚本源、被嵌入、表单外发、base 改写、插件嵌入全部禁掉。
const CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'unsafe-inline'",
  `connect-src 'self' ${STORE_ORIGIN}`,
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

// 所有 HTML 页面共用的安全头：禁止 MIME 嗅探、禁止被别的站嵌进 iframe（点击劫持）、不泄露来源地址
const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": CSP,
  "strict-transport-security": "max-age=31536000",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "x-robots-tag": "noindex, nofollow",
};
// 文件响应至少禁止嗅探，防止浏览器把未知类型猜成可执行的。
// 这里不加 CSP：/view/ 要能内联渲染 PDF，加 sandbox 反而会把预览弄坏。
const FILE_HEADERS = { "x-content-type-options": "nosniff" };

type FileRow = { id: string; name: string; mime: string; size: number; created_at: string; password: string | null };

async function listFiles(): Promise<FileRow[]> {
  return (await sql`
    SELECT id, name, mime, size, created_at, password FROM file_meta ORDER BY created_at DESC
  `) as FileRow[];
}

async function renderHome(url?: URL): Promise<Response> {
  const pwErr = url?.searchParams.has("pwerr") ?? false;
  const files = await listFiles();
  const total = files.reduce((s, f) => s + Number(f.size), 0);
  // 每个方块约 500MB，最多 20 格（约 10GB），只做视觉参考
  const blocks = Math.min(20, Math.round(total / (500 * 1024 * 1024)));
  const asciiBar = "█".repeat(blocks) + "░".repeat(20 - blocks);
  const cards = files
    .map((f) => {
      const k = fileKind(f.name);
      // 图片/视频/音频/PDF/文本可以在页面里直接预览
      const canPreview = ["IMG", "VID", "AUD", "PDF"].includes(k.tag) || f.mime.startsWith("text/");
      // 旧版密码存的是哈希（64 位十六进制），看不到原文；新版存明文，点小眼睛能看
      const legacyPw = f.password && /^[a-f0-9]{64}$/.test(f.password);
      const pwDisplay = legacyPw ? "（旧版加密存储，看不到原文，改一次就能看了）" : (f.password ?? "");
      return `<div class="card" data-id="${f.id}" data-locked="${f.password ? "1" : "0"}">
        <div class="tag ${k.cls}">[${k.tag}]</div>
        <div class="meta">
          <div class="fname" title="${esc(f.name)}">${esc(f.name)}</div>
          <div class="fsub">${fmtSize(Number(f.size))} · ${new Date(f.created_at).toLocaleString("zh-CN", { hour12: false })}${f.password ? " · 🔒 密码保护" : ""} <span class="pwshow" id="pw-${f.id}" style="display:none">密码：${esc(pwDisplay)}</span></div>
        </div>
        <div class="actions">
          ${canPreview ? `<button class="btn" onclick="preview('${f.id}','${k.tag}')">预览</button>` : ""}
          <button class="btn primary" onclick="copyLink('${f.id}','page')" title="复制预览页链接：点开先看预览，再点下载">复制链接</button>
          <button class="btn" onclick="copyLink('${f.id}','direct')" title="复制直链：对方点开就直接下载，不经过预览页${f.password ? "（有密码的文件会先要求输密码，解锁后自动开始下载）" : ""}">复制直链</button>
          <a href="/d/${f.id}"><button class="btn">下载</button></a>
          ${f.password
            ? `<button class="btn" onclick="togglePw('${f.id}')" title="查看密码">👁</button><button class="btn" onclick="setFilePassword('${f.id}', true)">改密码</button>`
            : `<button class="btn" onclick="setFilePassword('${f.id}', false)">设密码</button>`}
          <form method="post" action="/delete/${f.id}" style="display:inline" onsubmit="return confirm('删除这个文件？')">
            <button class="btn danger" type="submit">删除</button>
          </form>
        </div>
      </div>`;
    })
    .join("");
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>文件分享站 // FILESHARE</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  :root {
    --bg: #05080d;
    --panel: #0a0f16;
    --panel2: #0d141f;
    --line: #1c2b3a;
    --green: #00ff9d;
    --cyan: #00d4ff;
    --dim: #5f7a8c;
    --text: #c9e7d4;
    --red: #ff3860;
  }
  body {
    font-family: ui-monospace, "JetBrains Mono", "Cascadia Mono", Consolas, "PingFang SC", "Microsoft YaHei", monospace;
    background:
      linear-gradient(rgba(0,255,157,.035) 1px, transparent 1px),
      linear-gradient(90deg, rgba(0,255,157,.035) 1px, transparent 1px),
      radial-gradient(900px 500px at 50% -10%, rgba(0,212,255,.10), transparent 60%),
      var(--bg);
    background-size: 36px 36px, 36px 36px, 100% 100%, 100% 100%;
    color: var(--text);
    min-height: 100vh;
  }
  body::after {
    content: ""; position: fixed; inset: 0; pointer-events: none; z-index: 50;
    background: repeating-linear-gradient(0deg, rgba(0,0,0,.14) 0 1px, transparent 1px 3px);
    mix-blend-mode: overlay;
  }
  .wrap { max-width: 880px; margin: 0 auto; padding: 32px 16px 56px; position: relative; z-index: 1; }
  .term { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; box-shadow: 0 0 0 1px rgba(0,255,157,.06), 0 18px 50px rgba(0,0,0,.55); }
  .term-bar { display: flex; align-items: center; gap: 8px; padding: 10px 14px; background: var(--panel2); border-bottom: 1px solid var(--line); }
  .dot { width: 11px; height: 11px; border-radius: 50%; }
  .dot.r { background: #ff5f57; } .dot.y { background: #febc2e; } .dot.g { background: #28c840; }
  .term-title { margin-left: 8px; font-size: 12.5px; color: var(--dim); letter-spacing: .5px; }
  .bar-right { margin-left: auto; display: flex; align-items: center; gap: 8px; }
  .ver { font-family: inherit; font-size: 11.5px; letter-spacing: .5px; color: var(--green); background: rgba(0,255,157,.08); border: 1px solid rgba(0,255,157,.4); border-radius: 999px; padding: 3px 10px; cursor: pointer; transition: all .15s; }
  .ver:hover { background: rgba(0,255,157,.18); box-shadow: 0 0 12px rgba(0,255,157,.3); }
  .cl-body { overflow: auto; padding: 18px 22px 22px; width: 100%; }
  .cl-item { border: 1px solid var(--line); border-radius: 8px; padding: 13px 16px; margin-bottom: 12px; background: rgba(0,255,157,.02); }
  .cl-item:last-child { margin-bottom: 0; }
  .cl-item.now { border-color: rgba(0,255,157,.4); background: rgba(0,255,157,.05); }
  .cl-ver { font-size: 13.5px; font-weight: 700; color: var(--green); letter-spacing: .5px; }
  .cl-ver .d { font-weight: 400; font-size: 12px; color: var(--dim); margin-left: 9px; }
  .cl-ver .now-tag { font-size: 11px; font-weight: 400; color: var(--cyan); border: 1px solid rgba(0,212,255,.45); border-radius: 4px; padding: 1px 6px; margin-left: 9px; }
  .cl-item ul { list-style: none; margin-top: 9px; }
  .cl-item li { position: relative; padding-left: 15px; font-size: 12.5px; line-height: 1.8; color: var(--text); }
  .cl-item li::before { content: "-"; position: absolute; left: 0; color: var(--green); }
  .cl-foot { margin-top: 14px; font-size: 11.5px; color: var(--dim); line-height: 1.8; }
  .flink { color: var(--cyan); text-decoration: none; }
  .flink:hover { text-decoration: underline; }
  .term-body { padding: 22px 22px 8px; }
  .prompt { font-size: 13px; color: var(--dim); margin-bottom: 6px; }
  .prompt .user { color: var(--green); }
  .prompt .path { color: var(--cyan); }
  h1 { font-size: 30px; color: var(--green); text-shadow: 0 0 18px rgba(0,255,157,.45); letter-spacing: 1px; margin-bottom: 6px; }
  h1 .en { color: var(--cyan); font-size: 15px; letter-spacing: 3px; margin-left: 10px; text-shadow: 0 0 12px rgba(0,212,255,.5); }
  .tagline { color: var(--dim); font-size: 13.5px; margin-bottom: 18px; }
  .cursor { display: inline-block; width: 9px; height: 17px; background: var(--green); vertical-align: -3px; margin-left: 6px; animation: blink 1s steps(1) infinite; box-shadow: 0 0 8px rgba(0,255,157,.7); }
  @keyframes blink { 50% { opacity: 0; } }
  .usage { border: 1px solid var(--line); border-radius: 8px; padding: 12px 16px; margin-bottom: 16px; background: rgba(0,255,157,.03); font-size: 13px; }
  .usage-top { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 6px; color: var(--dim); margin-bottom: 8px; }
  .usage-top b { color: var(--green); }
  .ascii { color: var(--green); letter-spacing: 1px; font-size: 13px; text-shadow: 0 0 8px rgba(0,255,157,.5); white-space: nowrap; overflow: hidden; }
  #drop { border: 1.5px dashed rgba(0,255,157,.45); border-radius: 10px; background: rgba(0,255,157,.03); padding: 38px 20px 32px; text-align: center; cursor: pointer; transition: all .15s; margin-bottom: 18px; }
  #drop:hover, #drop.over { border-color: var(--green); background: rgba(0,255,157,.08); box-shadow: 0 0 24px rgba(0,255,157,.18) inset, 0 0 18px rgba(0,255,157,.12); }
  #drop .icon { width: 58px; height: 58px; margin: 0 auto 12px; border: 1px solid rgba(0,255,157,.4); border-radius: 12px; display: flex; align-items: center; justify-content: center; background: rgba(0,255,157,.06); }
  #drop .icon svg { width: 30px; height: 30px; }
  #drop .big { font-size: 17px; font-weight: 700; color: var(--green); margin-bottom: 6px; text-shadow: 0 0 10px rgba(0,255,157,.35); }
  #drop .small { color: var(--dim); font-size: 12.5px; }
  #progress { display: none; border: 1px solid var(--line); border-radius: 8px; padding: 12px 16px; margin-bottom: 18px; background: rgba(0,212,255,.04); font-size: 13px; }
  #progress .pname { color: var(--cyan); margin-bottom: 8px; word-break: break-all; }
  #pfill-wrap { height: 10px; background: #0d1a24; border: 1px solid var(--line); border-radius: 4px; overflow: hidden; }
  #pfill { height: 100%; width: 0%; background: repeating-linear-gradient(45deg, var(--green) 0 10px, #00cc7d 10px 20px); transition: width .2s; }
  .list-title { font-size: 13px; color: var(--cyan); letter-spacing: 1px; margin: 4px 2px 12px; }
  .list-title::before { content: "> "; color: var(--green); }
  .card { display: flex; align-items: center; gap: 14px; background: var(--panel2); border: 1px solid var(--line); border-left: 3px solid var(--green); border-radius: 8px; padding: 13px 16px; margin-bottom: 10px; transition: border-color .15s, box-shadow .15s; }
  .card:hover { border-color: rgba(0,255,157,.5); box-shadow: 0 0 16px rgba(0,255,157,.10); }
  .tag { flex-shrink: 0; font-size: 12px; font-weight: 700; letter-spacing: 1px; padding: 7px 9px; border: 1px solid; border-radius: 6px; }
  .tag.img { color: #ffb86b; border-color: rgba(255,184,107,.5); background: rgba(255,184,107,.07); }
  .tag.vid { color: #ff7edb; border-color: rgba(255,126,219,.5); background: rgba(255,126,219,.07); }
  .tag.aud { color: #7dd3fc; border-color: rgba(125,211,252,.5); background: rgba(125,211,252,.07); }
  .tag.zip { color: #cbd5e1; border-color: rgba(203,213,225,.4); background: rgba(203,213,225,.06); }
  .tag.pdf { color: #ff6b81; border-color: rgba(255,107,129,.5); background: rgba(255,107,129,.07); }
  .tag.doc { color: #6ea8ff; border-color: rgba(110,168,255,.5); background: rgba(110,168,255,.07); }
  .tag.app { color: #4ade80; border-color: rgba(74,222,128,.5); background: rgba(74,222,128,.07); }
  .tag.gen { color: #94a3b8; border-color: rgba(148,163,184,.4); background: rgba(148,163,184,.06); }
  .meta { flex: 1; min-width: 0; }
  .fname { font-size: 14.5px; font-weight: 600; color: #e6f5ec; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .fsub { font-size: 12px; color: var(--dim); margin-top: 3px; }
  .actions { display: flex; gap: 8px; flex-shrink: 0; }
  .btn { font-family: inherit; border: 1px solid var(--line); background: transparent; border-radius: 6px; padding: 6px 12px; font-size: 12.5px; cursor: pointer; color: var(--text); transition: all .15s; }
  .btn:hover { border-color: var(--cyan); color: var(--cyan); box-shadow: 0 0 10px rgba(0,212,255,.25); }
  .btn.primary { border-color: rgba(0,255,157,.6); color: var(--green); background: rgba(0,255,157,.08); }
  .btn.primary:hover { background: rgba(0,255,157,.16); box-shadow: 0 0 12px rgba(0,255,157,.35); color: var(--green); }
  .btn.danger { color: #ff7b93; }
  .btn.danger:hover { border-color: var(--red); color: var(--red); box-shadow: 0 0 10px rgba(255,56,96,.3); }
  .empty { text-align: center; color: var(--dim); padding: 34px 0 16px; font-size: 13.5px; }
  .empty .big { color: var(--green); font-size: 15px; margin-bottom: 6px; }
  footer { text-align: center; color: #3f5a6b; font-size: 12px; margin-top: 20px; line-height: 1.9; padding-bottom: 14px; }
  #toast { position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%) translateY(20px); background: #04140b; color: var(--green); border: 1px solid rgba(0,255,157,.55); padding: 10px 18px; border-radius: 6px; font-size: 13.5px; opacity: 0; pointer-events: none; transition: all .25s; max-width: 90vw; text-align: center; box-shadow: 0 0 20px rgba(0,255,157,.25); z-index: 60; }
  #toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
  .pv-overlay { position: fixed; inset: 0; background: rgba(2,6,10,.82); backdrop-filter: blur(3px); z-index: 70; display: flex; align-items: center; justify-content: center; padding: 18px; }
  .pv-win { width: min(880px, 100%); max-height: 92vh; display: flex; flex-direction: column; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; box-shadow: 0 0 0 1px rgba(0,255,157,.08), 0 24px 60px rgba(0,0,0,.6); }
  .pv-close { margin-left: auto; background: transparent; border: 1px solid var(--line); color: var(--text); width: 26px; height: 26px; border-radius: 6px; cursor: pointer; font-size: 15px; line-height: 1; }
  .pv-close:hover { border-color: var(--red); color: var(--red); }
  .pv-body { overflow: auto; display: flex; align-items: center; justify-content: center; background: #04070b; min-height: 200px; }
  .pv-body img { max-width: 100%; max-height: 78vh; display: block; }
  .pv-body video { width: 100%; max-height: 78vh; display: block; background: #000; }
  .pv-body audio { width: 92%; margin: 28px 0; }
  .pv-body iframe { width: 100%; height: 76vh; border: 0; background: #fff; }
  .pv-body pre { width: 100%; max-height: 76vh; overflow: auto; padding: 16px 18px; font-size: 12.5px; line-height: 1.6; color: var(--text); white-space: pre-wrap; word-break: break-word; text-align: left; }
  .pwrow { display: flex; align-items: center; gap: 10px; margin-top: 12px; padding: 10px 14px; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; font-size: 12.5px; color: var(--muted); }
  .pwshow { color: var(--green); }
  .pwrow input { flex: 1; background: #04070b; border: 1px solid var(--line); border-radius: 6px; color: var(--text); padding: 7px 10px; font: inherit; outline: none; min-width: 0; }
  .pwrow input:focus { border-color: var(--green); }
  .pv-lock { padding: 28px 20px; text-align: center; width: 100%; }
  .pv-lock .big { color: var(--green); font-size: 16px; margin-bottom: 6px; }
  .pv-lock .small { color: var(--muted); font-size: 12px; margin-bottom: 16px; }
  .pv-lock input { background: #04070b; border: 1px solid var(--line); border-radius: 6px; color: var(--text); padding: 9px 12px; font: inherit; outline: none; width: min(280px, 80%); text-align: center; }
  .pv-lock input:focus { border-color: var(--green); }
  .pv-lock .err { color: var(--red); font-size: 12px; min-height: 18px; margin-top: 10px; }
  @media (max-width: 640px) {
    .card { flex-wrap: wrap; }
    .actions { width: 100%; }
    .actions .btn { flex: 1; }
    h1 { font-size: 24px; }
    .term-body { padding: 18px 14px 6px; }
  }
</style>
</head>
<body>
<div class="wrap">
  <div class="term">
    <div class="term-bar">
      <span class="dot r"></span><span class="dot y"></span><span class="dot g"></span>
      <span class="term-title">guest@fileshare: ~/share — bash</span>
      <div class="bar-right">
        <button class="ver" type="button" onclick="toggleChangelog()" title="当前版本 v${APP_VERSION}（${APP_BUILD}），点击查看更新日志">v${APP_VERSION}</button>
        ${adminPwHash ? `<form method="post" action="/logout"><button class="btn" type="submit">退出登录</button></form>` : ""}
      </div>
    </div>
    <div class="term-body">
      <div class="prompt"><span class="user">guest@fileshare</span>:<span class="path">~/share</span>$ ./fileshare --serve</div>
      <h1>文件分享站<span class="en">FILESHARE</span><span class="cursor"></span></h1>
      <div class="tagline">// 上传文件生成分享链接：发预览页让人先看，或发直链直接下载</div>

      <div class="usage">
        <div class="usage-top"><span>[STORAGE] 桶存储</span><span>已用 <b>${fmtSize(total)}</b> · 共 ${files.length} 个文件</span></div>
        <div class="ascii">[${asciiBar}]</div>
      </div>

      <div id="drop">
        <div class="icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="#00ff9d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"/><path d="M12 12v9"/><path d="m16 16-4-4-4 4"/></svg>
        </div>
        <div class="big">[+] 把文件拖到这里，或点击选择文件</div>
        <div class="small">支持任意类型 · 单个文件上限 1GB（建议 100MB 以内，传得更快更稳）· 上传后自动生成分享链接</div>
        <input id="file" type="file" style="display:none">
      </div>

      <div class="pwrow">
        <span>[ADMIN] 网站登录密码</span>
        <form method="post" action="/set-password" style="display:flex;gap:8px;flex:1;min-width:0">
          ${adminPwHash ? `<input name="old" type="password" placeholder="当前密码">` : ""}
          <input name="new" type="password" placeholder="${adminPwHash ? "新密码（留空 = 取消登录密码）" : "设置后打开首页要先登录，部署完先自己设好"}">
          <button class="btn" type="submit">${adminPwHash ? "修改" : "设置"}</button>
        </form>
      </div>
      ${pwErr ? `<div class="pwrow" style="color:var(--red)">[ERROR] 当前密码不对，没改成</div>` : ""}

      <div id="progress">
        <div class="pname" id="pname"></div>
        <div id="pfill-wrap"><div id="pfill"></div></div>
      </div>

      ${files.length === 0 ? `
      <div class="empty">
        <div class="big">[ EMPTY ]</div>
        <div>还没有文件，先上传一个试试</div>
      </div>` : `
      <div class="list-title">ls ./files — 共 ${files.length} 个文件</div>
      ${cards}`}

      <footer>// 知道链接的人都能上传和下载，别把网址到处公开<br>// 免费档每月下载流量 10GB，超了当月暂停、下月恢复<br>// v${APP_VERSION} · ${APP_BUILD} 构建 · <a href="#" class="flink" onclick="toggleChangelog();return false">查看更新日志</a></footer>
    </div>
  </div>
</div>
<div id="toast"></div>
<div id="preview" class="pv-overlay" style="display:none">
  <div class="pv-win">
    <div class="term-bar">
      <span class="dot r"></span><span class="dot y"></span><span class="dot g"></span>
      <span class="term-title" id="pv-title">preview</span>
      <button class="pv-close" onclick="closePreview()" title="关闭">×</button>
    </div>
    <div class="pv-body" id="pv-body"></div>
  </div>
</div>
<div id="changelog" class="pv-overlay" style="display:none">
  <div class="pv-win">
    <div class="term-bar">
      <span class="dot r"></span><span class="dot y"></span><span class="dot g"></span>
      <span class="term-title">cat CHANGELOG.md</span>
      <button class="pv-close" onclick="toggleChangelog(false)" title="关闭">×</button>
    </div>
    <div class="cl-body">
      ${CHANGELOG.map(
        (c, i) => `<div class="cl-item${i === 0 ? " now" : ""}">
        <div class="cl-ver">v${esc(c.version)}<span class="d">${esc(c.date)}</span>${i === 0 ? `<span class="now-tag">当前版本</span>` : ""}</div>
        <ul>${c.items.map((it) => `<li>${esc(it)}</li>`).join("")}</ul>
      </div>`,
      ).join("")}
      <div class="cl-foot">// 上游仓库有新版本时，在 GitHub 的 Fork 页面点 Sync fork 同步代码，推送后会自动重新部署</div>
    </div>
  </div>
</div>
<script>
  const drop = document.getElementById('drop');
  const input = document.getElementById('file');
  const toast = document.getElementById('toast');
  const progress = document.getElementById('progress');
  const pname = document.getElementById('pname');
  const pfill = document.getElementById('pfill');
  let toastTimer;
  function showToast(text) {
    toast.textContent = text;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
  }
  drop.addEventListener('click', () => input.click());
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) upload(e.dataTransfer.files[0]); });
  input.addEventListener('change', () => { if (input.files[0]) upload(input.files[0]); });
  async function upload(file) {
    if (file.size > 1024 * 1024 * 1024) { showToast('[ERROR] 文件超过 1GB 上限，换个小一点的'); return; }
    if (file.size > 100 * 1024 * 1024) showToast('[WARN] 文件较大，上传可能较慢，请耐心等待');
    progress.style.display = 'block';
    pname.textContent = '> uploading ' + file.name + ' …';
    pfill.style.width = '0%';
    try {
      // 直传桶：先向服务器要临时通行证，再把文件直接传进桶，绕开平台 60 秒限制
      const r = await fetch('/upload-url', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: file.name, type: file.type, size: file.size }) });
      if (!r.ok) throw new Error('url');
      const { id, url } = await r.json();
      await putDirect(url, file);
      const c = await fetch('/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, name: file.name, type: file.type, size: file.size }) });
      if (!c.ok) throw new Error('complete');
      progress.style.display = 'none';
      showToast('[OK] 上传成功');
      setTimeout(() => location.reload(), 500);
    } catch (e) {
      // 直传不行（比如桶不允许浏览器直传）就走服务器转发
      uploadViaServer(file);
    }
  }
  function putDirect(url, file) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) pfill.style.width = Math.round(e.loaded / e.total * 100) + '%';
      };
      xhr.onload = () => { if (xhr.status >= 200 && xhr.status < 300) resolve(); else reject(new Error('put')); };
      xhr.onerror = () => reject(new Error('put'));
      xhr.send(file);
    });
  }
  function uploadViaServer(file) {
    pfill.style.width = '0%';
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/upload');
    xhr.setRequestHeader('x-file-name', encodeURIComponent(file.name));
    xhr.setRequestHeader('x-file-type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) pfill.style.width = Math.round(e.loaded / e.total * 100) + '%';
    };
    xhr.onload = () => {
      progress.style.display = 'none';
      if (xhr.status === 200) {
        showToast('[OK] 上传成功');
        setTimeout(() => location.reload(), 500);
      } else {
        let msg = '[ERROR] 上传失败';
        try { msg = '[ERROR] ' + (JSON.parse(xhr.responseText).error || '上传失败'); } catch {}
        showToast(msg);
      }
    };
    xhr.onerror = () => { progress.style.display = 'none'; showToast('[ERROR] 上传失败，检查网络后重试'); };
    xhr.send(file);
  }
  function copyLink(id, kind) {
    // page = 预览页链接（/f/），direct = 直链（/d/，点开/粘到下载器就直接下载）
    const url = location.origin + (kind === 'direct' ? '/d/' : '/f/') + id;
    navigator.clipboard.writeText(url).then(() => {
      showToast(kind === 'direct' ? '[OK] 直链已复制，对方点开就直接下载' : '[OK] 链接已复制，对方点开先看预览页');
    });
  }
  function togglePw(id) {
    const el = document.getElementById('pw-' + id);
    el.style.display = el.style.display === 'none' ? 'inline' : 'none';
  }
  async function setFilePassword(id, has) {
    const pw = prompt(has ? '输入新密码（留空 = 取消密码）：' : '给这个文件设置分享密码：');
    if (pw === null) return;
    const r = await fetch('/set-file-password/' + id, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: pw }) });
    if (r.ok) { showToast('[OK] 密码已更新'); setTimeout(() => location.reload(), 500); }
    else showToast('[ERROR] 设置失败');
  }
  function preview(id, tag) {
    const card = document.querySelector('[data-id="' + id + '"]');
    document.getElementById('pv-title').textContent = card ? card.querySelector('.fname').textContent : 'preview';
    document.getElementById('preview').style.display = 'flex';
    // 有密码的文件：先输密码，解锁后才能预览
    if (card && card.dataset.locked === '1') {
      const body = document.getElementById('pv-body');
      body.innerHTML = '<div class="pv-lock"><div class="big">[LOCKED] 这个文件有密码</div><div class="small">输入分享密码后按回车</div><input id="pv-pw" type="password" placeholder="分享密码"><div class="err" id="pv-err"></div></div>';
      const input = document.getElementById('pv-pw');
      input.focus();
      input.addEventListener('keydown', async (e) => {
        if (e.key !== 'Enter') return;
        const r = await fetch('/unlock/' + id, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: input.value }) });
        if (r.ok) loadPreview(id, tag);
        else document.getElementById('pv-err').textContent = '[ERROR] 密码不对，再试一次';
      });
      return;
    }
    loadPreview(id, tag);
  }
  function loadPreview(id, tag) {
    const body = document.getElementById('pv-body');
    const url = '/view/' + id;
    if (tag === 'IMG') body.innerHTML = '<img src="' + url + '">';
    else if (tag === 'VID') body.innerHTML = '<video src="' + url + '" controls></video>';
    else if (tag === 'AUD') body.innerHTML = '<audio src="' + url + '" controls></audio>';
    else if (tag === 'PDF') body.innerHTML = '<iframe src="' + url + '"></iframe>';
    else {
      body.innerHTML = '<pre>加载中…</pre>';
      fetch(url).then(r => r.text()).then(t => {
        body.innerHTML = '';
        const pre = document.createElement('pre');
        pre.textContent = t.slice(0, 100000) + (t.length > 100000 ? '\\n…（太长，只显示前 100KB）' : '');
        body.appendChild(pre);
      }).catch(() => { body.innerHTML = '<pre>[ERROR] 预览加载失败</pre>'; });
    }
  }
  function closePreview() {
    document.getElementById('preview').style.display = 'none';
    document.getElementById('pv-body').innerHTML = '';
  }
  document.getElementById('preview').addEventListener('click', (e) => { if (e.target.id === 'preview') closePreview(); });
  function toggleChangelog(force) {
    const el = document.getElementById('changelog');
    const show = force === undefined ? el.style.display === 'none' : force;
    el.style.display = show ? 'flex' : 'none';
  }
  document.getElementById('changelog').addEventListener('click', (e) => { if (e.target.id === 'changelog') toggleChangelog(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closePreview(); toggleChangelog(false); } });
</script>
</body>
</html>`;
  // 管理页带登录态、内容每次都变，绝不能被浏览器或 CDN 缓存（否则会把别人的管理页缓存出去，版本号也会看着是旧的）
  return new Response(html, { headers: { ...HTML_HEADERS, "cache-control": "no-store" } });
}

async function handleUpload(req: Request): Promise<Response> {
  // 前端把文件本身作为请求体发过来，文件名/类型放在请求头里。
  // 服务端把收到的内容流式转发到桶存储（预签名直传），不把整个文件读进内存，
  // 大文件也不会撑爆实例；转发时顺便数一下字节数，超上限就中断。
  const rawName = req.headers.get("x-file-name");
  if (!rawName || !req.body) {
    return Response.json({ error: "没有收到文件" }, { status: 400 });
  }
  // 文件名可能带 %xx，解不开就按原样用（以前非法序列会直接抛 500）；顺手截断，别让超长名字进数据库
  let name: string;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    name = rawName;
  }
  name = name.slice(0, 255);
  const mime = sanitizeMime(req.headers.get("x-file-type"));
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > MAX_FILE_SIZE) {
    return Response.json({ error: "文件超过 1GB 上限" }, { status: 413 });
  }
  const id = newId();
  let size = 0;
  let tooLarge = false;
  const counter = new TransformStream({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > MAX_FILE_SIZE) {
        tooLarge = true;
        throw new Error("too-large");
      }
      controller.enqueue(chunk);
    },
  });
  try {
    const putUrl = s3.presign(id, { method: "PUT", expiresIn: 3600 });
    const res = await fetch(putUrl, {
      method: "PUT",
      body: req.body.pipeThrough(counter),
      // 带上文件大小：有些存储端点不接受分块传输，会直接断开连接
      headers: declared > 0 ? { "content-length": String(declared) } : undefined,
      // @ts-ignore 流式请求体需要 duplex
      duplex: "half",
    });
    if (!res.ok) throw new Error("bucket PUT failed: " + res.status);
  } catch (e) {
    try { await s3.delete(id); } catch {}
    if (tooLarge) return Response.json({ error: "文件超过 1GB 上限" }, { status: 413 });
    throw e;
  }
  // 存完确认一次真的在桶里，避免悄悄丢文件
  if (!(await s3.file(id).exists())) {
    return Response.json({ error: "文件保存失败，请重试" }, { status: 500 });
  }
  await sql`
    INSERT INTO file_meta (id, name, mime, size)
    VALUES (${id}, ${name}, ${mime}, ${size})
  `;
  return Response.json({ id, url: "/f/" + id });
}

// 直传桶：浏览器先向服务器要一张临时通行证（预签名链接），然后把文件直接传进桶，
// 不经过服务器转发，绕开平台「60 秒内必须开始返回」的限制，大文件也能慢慢传完。
async function handleUploadUrl(req: Request): Promise<Response> {
  const body = (await req.json()) as { name?: string; type?: string; size?: number };
  const name = (body.name ?? "").trim().slice(0, 255);
  const size = Number(body.size ?? 0);
  if (!name || !(size > 0)) return Response.json({ error: "缺少文件信息" }, { status: 400 });
  if (size > MAX_FILE_SIZE) return Response.json({ error: `文件太大了，单个文件上限 ${fmtSize(MAX_FILE_SIZE)}` }, { status: 413 });
  const id = newId();
  const url = s3.presign(id, { method: "PUT", expiresIn: 3600 });
  return Response.json({ id, url });
}

// 直传完成后浏览器回来登记：确认文件真的在桶里，再把信息写进数据库
async function handleComplete(req: Request): Promise<Response> {
  const body = (await req.json()) as { id?: string; name?: string; type?: string; size?: number };
  const id = String(body.id ?? "").trim();
  const name = String(body.name ?? "").trim().slice(0, 255);
  // 只认本站生成的 16 位 ID：这个值会被直接当成桶里的对象键，
  // 放任客户端传任意字符串等于让它决定写哪个 key
  if (!/^[a-z0-9]{16}$/.test(id) || !name) {
    return Response.json({ error: "缺少文件信息" }, { status: 400 });
  }
  const obj = s3.file(id);
  if (!(await obj.exists())) return Response.json({ error: "文件还没传完" }, { status: 400 });
  // 重复登记会撞主键，提前判掉，别让它变成 500
  const dup = (await sql`SELECT 1 FROM file_meta WHERE id = ${id}`) as unknown[];
  if (dup.length > 0) return Response.json({ error: "这个文件已经登记过了" }, { status: 409 });
  const size = obj.size > 0 ? obj.size : Number(body.size ?? 0);
  await sql`INSERT INTO file_meta (id, name, mime, size) VALUES (${id}, ${name}, ${sanitizeMime(body.type)}, ${size})`;
  return Response.json({ id, url: `/f/${id}` });
}

// 网站登录页：设了登录密码后，没登录的人打开首页先看到这个
function renderLoginPage(wrong = false, msg?: string): Response {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>登录 · 文件分享站</title>
<style>
  body { margin:0; min-height:100vh; background:#04070b; color:#c8f7e3; font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; display:flex; align-items:center; justify-content:center; padding:18px; box-sizing:border-box; }
  .win { width:min(460px,100%); background:#08131a; border:1px solid #123527; border-radius:10px; overflow:hidden; box-shadow:0 24px 60px rgba(0,0,0,.6); }
  .bar { display:flex; align-items:center; gap:7px; padding:10px 14px; border-bottom:1px solid #123527; font-size:12px; color:#7fae9c; }
  .dot { width:11px; height:11px; border-radius:50%; } .r{background:#ff5f57}.y{background:#febc2e}.g{background:#28c840}
  .body { padding:26px 22px 30px; text-align:center; }
  .big { color:#00ff9d; font-size:17px; margin-bottom:8px; }
  .sub { color:#7fae9c; font-size:12.5px; margin-bottom:20px; }
  input { width:100%; box-sizing:border-box; background:#04070b; border:1px solid #123527; border-radius:6px; color:#c8f7e3; padding:11px 12px; font:inherit; text-align:center; outline:none; }
  input:focus { border-color:#00ff9d; }
  button { margin-top:14px; width:100%; background:#00ff9d; color:#04140c; border:0; border-radius:6px; padding:11px; font:inherit; font-weight:700; cursor:pointer; }
  .err { color:#ff6b6b; font-size:12px; margin-top:12px; min-height:16px; }
  .foot { padding:9px 14px; border-top:1px solid #123527; text-align:center; font-size:11.5px; color:#4d6b60; letter-spacing:.4px; }
  .foot b { color:#00ff9d; font-weight:400; }
</style>
</head>
<body>
<div class="win">
  <div class="bar"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span><span>guest@fileshare: ~/share — bash</span></div>
  <div class="body">
    <div class="big">[LOGIN] 文件分享站</div>
    <div class="sub">输入登录密码后才能管理文件</div>
    <form method="post" action="/login">
      <input type="password" name="password" placeholder="登录密码" autofocus>
      <button type="submit">登录</button>
    </form>
    <div class="err">${esc(msg ?? (wrong ? "[ERROR] 密码不对，再试一次" : ""))}</div>
  </div>
  <div class="foot">v<b>${APP_VERSION}</b> · ${APP_BUILD} 构建</div>
</div>
</body>
</html>`;
  // 登录页也带版本号，方便不进后台就能确认部署生效没有；同样不缓存，免得看到旧版本号
  return new Response(html, { headers: { ...HTML_HEADERS, "cache-control": "no-store" } });
}

// 会话 cookie：https 下带 Secure；HttpOnly 防 JS 读取；SameSite=Lax 挡住跨站表单提交
function sessionCookie(req: Request, token: string, maxAge = 604800): string {
  const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
  return `fs_admin=${token}; HttpOnly; Path=/; Max-Age=${maxAge}; SameSite=Lax${secure}`;
}

async function handleLogin(req: Request, ip: string): Promise<Response> {
  const key = `login:${ip}`;
  if (rateLimited(key)) return renderLoginPage(true, "尝试太频繁，请 5 分钟后再试");
  const form = await req.formData().catch(() => null);
  const pw = String(form?.get("password") ?? "");
  if (!adminPwHash || !(await verifyAdminPw(pw, adminPwHash))) return renderLoginPage(true);
  clearRate(key);
  return new Response(null, {
    status: 303,
    headers: { location: "/", "set-cookie": sessionCookie(req, issueSession()) },
  });
}

// 设置/修改网站登录密码：没设过就直接设（部署完先自己打开设好）；设过要先输对旧密码；新密码留空 = 取消
async function handleSetPassword(req: Request): Promise<Response> {
  if (adminPwHash && !isAuthed(req)) return Response.json({ error: "需要先登录" }, { status: 401 });
  // 还没设过密码时，这个接口对全世界开放。设了 SETUP_TOKEN 环境变量就必须带上，防止被人抢先设密码锁住站长
  if (!adminPwHash) {
    const expect = process.env.SETUP_TOKEN;
    if (expect) {
      const form0 = await req.clone().formData().catch(() => null);
      const got = req.headers.get("x-setup-token") ?? String(form0?.get("setup") ?? "");
      if (!timingSafeEq(got, expect)) return Response.json({ error: "首次设置需要 SETUP_TOKEN" }, { status: 403 });
    }
  }
  const form = await req.formData().catch(() => null);
  const oldPw = String(form?.get("old") ?? "");
  const newPw = String(form?.get("new") ?? "");
  if (adminPwHash && !(await verifyAdminPw(oldPw, adminPwHash))) {
    return Response.redirect(new URL("/?pwerr=1", req.url), 303);
  }
  if (newPw) {
    adminPwHash = await Bun.password.hash(newPw);
    await sql`INSERT INTO site_config (key, value) VALUES ('admin_password', ${adminPwHash}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    // 改了密码就把所有旧会话踢掉，只给当前这次发一张新的
    sessions.clear();
    return new Response(null, {
      status: 303,
      headers: { location: "/", "set-cookie": sessionCookie(req, issueSession()) },
    });
  }
  adminPwHash = null;
  await sql`DELETE FROM site_config WHERE key = 'admin_password'`;
  sessions.clear();
  return Response.redirect(new URL("/", req.url), 303);
}

function handleLogout(req: Request): Response {
  const token = readSession(req);
  if (token) sessions.delete(token);
  return new Response(null, {
    status: 303,
    headers: { location: "/", "set-cookie": sessionCookie(req, "", 0) },
  });
}

// 有密码的文件，打开链接先看到这个输密码的页面。
// next 是解锁后要跳回的地址（分享页 /f/ 或直链 /d/），只认本文件自己的路径，防止被拿来做跳转。
function renderPasswordPage(id: string, name: string, wrong = false, next?: string): Response {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>需要密码 · 文件分享站</title>
<style>
  body { margin:0; min-height:100vh; background:#04070b; color:#c8f7e3; font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; display:flex; align-items:center; justify-content:center; padding:18px; box-sizing:border-box; }
  .win { width:min(460px,100%); background:#08131a; border:1px solid #123527; border-radius:10px; overflow:hidden; box-shadow:0 24px 60px rgba(0,0,0,.6); }
  .bar { display:flex; align-items:center; gap:7px; padding:10px 14px; border-bottom:1px solid #123527; font-size:12px; color:#7fae9c; }
  .dot { width:11px; height:11px; border-radius:50%; } .r{background:#ff5f57}.y{background:#febc2e}.g{background:#28c840}
  .body { padding:26px 22px 30px; text-align:center; }
  .big { color:#00ff9d; font-size:17px; margin-bottom:8px; }
  .fname { color:#7fae9c; font-size:12.5px; word-break:break-all; margin-bottom:20px; }
  input { width:100%; box-sizing:border-box; background:#04070b; border:1px solid #123527; border-radius:6px; color:#c8f7e3; padding:11px 12px; font:inherit; text-align:center; outline:none; }
  input:focus { border-color:#00ff9d; }
  button { margin-top:14px; width:100%; background:#00ff9d; color:#04140c; border:0; border-radius:6px; padding:11px; font:inherit; font-weight:700; cursor:pointer; }
  .err { color:#ff6b6b; font-size:12px; margin-top:12px; min-height:16px; }
</style>
</head>
<body>
<div class="win">
  <div class="bar"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span><span>guest@fileshare: ~/share — bash</span></div>
  <div class="body">
    <div class="big">[LOCKED] 这个文件有密码</div>
    <div class="fname">${esc(name)}</div>
    <form method="post" action="/unlock/${id}">
      <input type="hidden" name="next" value="${esc(next ?? `/f/${id}`)}">
      <input type="password" name="password" placeholder="输入分享密码" autofocus>
      <button type="submit">解锁下载</button>
    </form>
    <div class="err">${wrong ? "[ERROR] 密码不对，再试一次" : ""}</div>
  </div>
</div>
</body>
</html>`;
  return new Response(html, { headers: { ...HTML_HEADERS, "cache-control": "no-store" } });
}

// 给某个文件设/改/取消分享密码（在文件卡片上操作；存明文，方便点小眼睛查看，忘了也能找回来）
async function handleSetFilePassword(id: string, req: Request): Promise<Response> {
  if (!isAuthed(req)) return Response.json({ error: "需要先登录" }, { status: 401 });
  const body = (await req.json().catch(() => ({}))) as { password?: string };
  const pw = String(body.password ?? "").trim().slice(0, 128);
  const rows = (await sql`UPDATE file_meta SET password = ${pw || null} WHERE id = ${id} RETURNING id`) as { id: string }[];
  if (rows.length === 0) return Response.json({ error: "文件不存在" }, { status: 404 });
  return Response.json({ ok: true });
}

// 输对密码后给浏览器发一张通行证（cookie），之后下载/预览就不再拦
async function handleUnlock(id: string, req: Request, ip: string): Promise<Response> {
  const rows = (await sql`SELECT name, password FROM file_meta WHERE id = ${id}`) as { name: string; password: string | null }[];
  if (rows.length === 0) return new Response("文件不存在", { status: 404 });
  const f = rows[0]!;
  const isJson = (req.headers.get("content-type") ?? "").includes("application/json");
  // 分享密码通常很短，不限流等于让人在线爆破
  const rateKey = `unlock:${ip}:${id}`;
  if (rateLimited(rateKey)) {
    if (isJson) return Response.json({ error: "尝试太频繁，请 5 分钟后再试" }, { status: 429 });
    return new Response("尝试太频繁，请 5 分钟后再试", {
      status: 429,
      headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
    });
  }
  let pw = "";
  let next = "";
  if (isJson) {
    const body = (await req.json().catch(() => ({}))) as { password?: string };
    pw = body.password ?? "";
  } else {
    const form = await req.formData().catch(() => null);
    pw = String(form?.get("password") ?? "");
    next = String(form?.get("next") ?? "");
  }
  // 新密码存明文直接比；旧版存的是哈希，也认（老文件不用重传）。
  // 两边都先取 sha256 再比：长度恒为 64，比较耗时不随密码长度变化，不会泄露密码长度
  const storedPw = f.password ?? "";
  const pwOk =
    storedPw !== "" &&
    (timingSafeEq(sha256Hex(pw), sha256Hex(storedPw)) || timingSafeEq(sha256Hex(pw), storedPw));
  if (!pwOk) {
    if (isJson) return Response.json({ error: "密码不对" }, { status: 401 });
    return renderPasswordPage(id, f.name, true, next);
  }
  clearRate(rateKey);
  const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
  const cookie = `fs_unlock_${id}=${unlockToken(id, storedPw)}; HttpOnly; Path=/; Max-Age=86400; SameSite=Lax${secure}`;
  if (isJson) return Response.json({ ok: true }, { headers: { "set-cookie": cookie } });
  // 只认这个文件自己的分享页或直链，其余一律回分享页（避免被当成任意跳转用）
  const target = next === `/d/${id}` || next === `/f/${id}` ? next : `/f/${id}`;
  return new Response(null, { status: 303, headers: { location: target, "set-cookie": cookie } });
}

// 分享链接打开的页面：先预览，再决定要不要下载（要直接下载请用直链 /d/<id>）
function renderSharePage(id: string, f: { name: string; mime: string; size: number; created_at: string }): Response {
  const k = fileKind(f.name);
  const canPreview = ["IMG", "VID", "AUD", "PDF"].includes(k.tag) || f.mime.startsWith("text/");
  const view = `/view/${id}`;
  let previewHtml: string;
  if (k.tag === "IMG") previewHtml = `<img src="${view}">`;
  else if (k.tag === "VID") previewHtml = `<video src="${view}" controls></video>`;
  else if (k.tag === "AUD") previewHtml = `<audio src="${view}" controls></audio>`;
  else if (k.tag === "PDF") previewHtml = `<iframe src="${view}"></iframe>`;
  else if (canPreview) previewHtml = `<pre id="txt">加载中…</pre><script>fetch('${view}').then(r=>r.text()).then(t=>{document.getElementById('txt').textContent=t.slice(0,100000)+(t.length>100000?'\\n…（太长，只显示前 100KB）':'')}).catch(()=>{document.getElementById('txt').textContent='[ERROR] 预览加载失败'})</script>`;
  else previewHtml = `<div class="noprev"><div class="tag ${k.cls}">[${k.tag}]</div><div>这个文件不能在线预览，点下面按钮下载</div></div>`;
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(f.name)} · 文件分享站</title>
<style>
  body { margin:0; min-height:100vh; background:#04070b; color:#c8f7e3; font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; display:flex; align-items:center; justify-content:center; padding:18px; box-sizing:border-box; }
  .win { width:min(880px,100%); background:#08131a; border:1px solid #123527; border-radius:10px; overflow:hidden; box-shadow:0 24px 60px rgba(0,0,0,.6); }
  .bar { display:flex; align-items:center; gap:7px; padding:10px 14px; border-bottom:1px solid #123527; font-size:12px; color:#7fae9c; }
  .dot { width:11px; height:11px; border-radius:50%; } .r{background:#ff5f57}.y{background:#febc2e}.g{background:#28c840}
  .body { padding:20px 22px 24px; }
  .fname { color:#00ff9d; font-size:16px; word-break:break-all; margin-bottom:6px; }
  .fsub { color:#7fae9c; font-size:12px; margin-bottom:16px; }
  .prev { background:#04070b; border:1px solid #123527; border-radius:8px; overflow:hidden; display:flex; align-items:center; justify-content:center; min-height:160px; }
  .prev img { max-width:100%; max-height:70vh; display:block; }
  .prev video { width:100%; max-height:70vh; display:block; background:#000; }
  .prev audio { width:92%; margin:24px 0; }
  .prev iframe { width:100%; height:68vh; border:0; background:#fff; }
  .prev pre { width:100%; max-height:68vh; overflow:auto; padding:14px 16px; font-size:12.5px; line-height:1.6; white-space:pre-wrap; word-break:break-word; text-align:left; box-sizing:border-box; }
  .noprev { text-align:center; color:#7fae9c; font-size:13px; padding:30px 16px; }
  .noprev .tag { display:inline-block; border:1px solid #123527; border-radius:6px; padding:6px 10px; color:#00ff9d; margin-bottom:12px; }
  .dl { display:block; margin-top:16px; background:#00ff9d; color:#04140c; text-align:center; text-decoration:none; border-radius:6px; padding:12px; font-weight:700; }
  .foot { text-align:center; color:#5b7d6f; font-size:11px; margin-top:14px; }
</style>
</head>
<body>
<div class="win">
  <div class="bar"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span><span>guest@fileshare: ~/share — bash</span></div>
  <div class="body">
    <div class="fname">${esc(f.name)}</div>
    <div class="fsub">${fmtSize(Number(f.size))} · ${new Date(f.created_at).toLocaleString("zh-CN", { hour12: false })}</div>
    <div class="prev">${previewHtml}</div>
    <a class="dl" href="/d/${id}">[↓] 下载文件</a>
    <div class="foot">// 由文件分享站提供 · 知道链接的人都能打开</div>
  </div>
</div>
</body>
</html>`;
  return new Response(html, { headers: { ...HTML_HEADERS, "cache-control": "no-store" } });
}

// 三种取文件的方式：
//   page     —— /f/<id>：打开预览页（带 ?dl=1 时退化成直接下载）
//   inline   —— /view/<id>：浏览器内直接打开，给预览用
//   download —— /d/<id>：直链，永远按附件下载，不经过任何页面
type ServeMode = "page" | "inline" | "download";

async function handleDownload(id: string, req: Request, mode: ServeMode): Promise<Response> {
  const rows = (await sql`SELECT name, mime, size, created_at, password FROM file_meta WHERE id = ${id}`) as {
    name: string;
    mime: string;
    size: number;
    created_at: string;
    password: string | null;
  }[];
  if (rows.length === 0) return new Response("文件不存在", { status: 404 });
  const f = rows[0]!;
  // 有密码的文件：先看浏览器有没有解锁通行证，没有就先让输密码
  if (f.password) {
    const cookie = req.headers.get("cookie") ?? "";
    const token = cookie.match(new RegExp(`fs_unlock_${id}=([a-f0-9]+)`))?.[1];
    if (token !== unlockToken(id, f.password)) {
      if (mode === "inline") return new Response("需要密码", { status: 401 });
      // 直链也要能输密码：解锁后跳回 /d/<id>，这样直链照样是一步到位的下载
      return renderPasswordPage(id, f.name, false, mode === "download" ? `/d/${id}` : `/f/${id}`);
    }
  }
  const obj = s3.file(id);
  if (!(await obj.exists())) return new Response("文件不存在", { status: 404 });
  // 分享链接（/f/ 不带 dl）打开的是预览页；带 ?dl=1、/d/ 或 /view/ 才真正传文件
  if (mode === "page" && !new URL(req.url).searchParams.has("dl")) return renderSharePage(id, f);
  const inline = mode === "inline";
  const total = Number(f.size);
  // 内联预览只放行白名单里的类型，其余一律当附件下载；这样 text/html、svg 就不可能在本站执行
  const inlineType = inline ? inlineMime(f.mime) : null;
  const useInline = inline && inlineType !== null;
  const contentType = useInline ? inlineType! : sanitizeMime(f.mime);
  // /f/ 和 /d/ 是下载（attachment），/view/ 命中白名单才是预览（inline）
  const disposition = `${useInline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`;
  // 视频预览要能拖进度条，浏览器会发 Range 请求，只返回请求的那一段
  const range = req.headers.get("range");
  const m = range?.match(/^bytes=(\d*)-(\d*)$/);
  if (m && total > 0) {
    let start = m[1] ? Number(m[1]) : 0;
    let end = m[2] ? Number(m[2]) : total - 1;
    if (m[1] === "" && m[2]) {
      start = Math.max(0, total - Number(m[2]));
      end = total - 1;
    }
    end = Math.min(end, total - 1);
    // NaN / Infinity（客户端传了超长数字）直接判无效，别让它进到 slice 里
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
      return new Response(null, { status: 416, headers: { ...FILE_HEADERS, "content-range": `bytes */${total}` } });
    }
    return new Response(obj.slice(start, end + 1).stream(), {
      status: 206,
      headers: {
        ...FILE_HEADERS,
        "content-type": contentType,
        "content-length": String(end - start + 1),
        "content-range": `bytes ${start}-${end}/${total}`,
        "accept-ranges": "bytes",
        "content-disposition": disposition,
      },
    });
  }
  // 流式下载：边从桶里读边发给浏览器，大文件不占内存
  return new Response(obj.stream(), {
    headers: {
      ...FILE_HEADERS,
      "content-type": contentType,
      "content-length": String(total),
      "accept-ranges": "bytes",
      "content-disposition": disposition,
    },
  });
}

Bun.serve({
  port: service.port(),
  hostname: "0.0.0.0",
  // 免费档闲置后数据库会休眠，首次查询可能要等十几秒唤醒，
  // 默认 10 秒超时会把请求掐掉（线上 502 的原因），放宽到 120 秒。
  idleTimeout: 120,
  // Bun 默认只接受 128MB 以内的请求体，放宽到 1GB 上限
  maxRequestBodySize: MAX_FILE_SIZE + 1024 * 1024,
  async fetch(req0) {
    // HEAD 只取头：内部按 GET 走一遍路由，最后把 body 丢掉。
    // 否则监控探针用 HEAD 探测会拿到 404，被误判成站点挂了。
    const isHead = req0.method === "HEAD";
    const res = await route(isHead ? new Request(req0.url, { method: "GET", headers: req0.headers }) : req0);
    if (!isHead) return res;
    return new Response(null, { status: res.status, headers: res.headers });
  },
});

// 路由本体：从 fetch 里拆出来，让 HEAD 能复用 GET 的处理逻辑
async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    // 限流用的客户端地址：只认边缘代理透传的头。拿不到就留空，
    // 限流会直接放行——宁可少一层，也不能把所有人当成同一个 IP 锁死
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]!.trim() || req.headers.get("x-real-ip")?.trim() || "";
    try {
      // 登录/退出/设密码不设防（设密码时函数内部会校验旧密码）；分享链接（/f/、/view/、/unlock/）也不设防，别人点开就能看
      if (req.method === "POST" && url.pathname === "/login") return await handleLogin(req, ip);
      if (req.method === "POST" && url.pathname === "/logout") return handleLogout(req);
      if (req.method === "POST" && url.pathname === "/set-password") return await handleSetPassword(req);
      // 版本探测：不用登录，返回版本号和进程启动时间，用来确认部署有没有真的生效
      if (req.method === "GET" && url.pathname === "/version") {
        return Response.json(
          { version: APP_VERSION, build: APP_BUILD, startedAt: STARTED_AT },
          { headers: { "cache-control": "no-store" } },
        );
      }
      // 管理区（首页、上传、删除）要先登录；没设登录密码时 isAuthed 直接放行
      if (req.method === "GET" && url.pathname === "/") return isAuthed(req) ? await renderHome(url) : renderLoginPage();
      if (req.method === "POST" && url.pathname === "/upload") return isAuthed(req) ? await handleUpload(req) : Response.json({ error: "需要先登录" }, { status: 401 });
      if (req.method === "POST" && url.pathname === "/upload-url") return isAuthed(req) ? await handleUploadUrl(req) : Response.json({ error: "需要先登录" }, { status: 401 });
      if (req.method === "POST" && url.pathname === "/complete") return isAuthed(req) ? await handleComplete(req) : Response.json({ error: "需要先登录" }, { status: 401 });
      if (req.method === "POST" && url.pathname.startsWith("/set-file-password/")) return await handleSetFilePassword(url.pathname.slice(19), req);
      if (req.method === "POST" && url.pathname.startsWith("/unlock/")) return await handleUnlock(url.pathname.slice(8), req, ip);
      if (req.method === "GET" && url.pathname.startsWith("/f/")) return await handleDownload(url.pathname.slice(3), req, "page");
      if (req.method === "GET" && url.pathname.startsWith("/d/")) return await handleDownload(url.pathname.slice(3), req, "download");
      if (req.method === "GET" && url.pathname.startsWith("/view/")) return await handleDownload(url.pathname.slice(6), req, "inline");
      if (req.method === "POST" && url.pathname.startsWith("/delete/")) {
        if (!isAuthed(req)) return Response.json({ error: "需要先登录" }, { status: 401 });
        const id = url.pathname.slice(8);
        await sql`DELETE FROM file_meta WHERE id = ${id}`;
        await s3.delete(id);
        return Response.redirect(new URL("/", req.url), 303);
      }
      return new Response("Not Found", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
      });
    } catch (e) {
      console.error(e);
      return new Response("服务器出错了，稍后再试", {
        status: 500,
        headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
      });
    }
}

console.log("文件分享站已启动，端口 " + service.port());
