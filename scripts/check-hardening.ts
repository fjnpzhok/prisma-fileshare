import { sanitizeMime, inlineMime, newId } from "../.tmp/hardening.ts";

let pass = 0;
let fail = 0;
function eq(actual: unknown, expected: unknown, label: string) {
  if (actual === expected) pass++;
  else {
    fail++;
    console.log(`FAIL ${label}: got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
  }
}

// ---- sanitizeMime ----
eq(sanitizeMime("text/html"), "text/html", "普通类型");
eq(sanitizeMime("IMAGE/PNG"), "image/png", "大写归一");
eq(sanitizeMime("image/png; charset=utf-8"), "image/png", "带参数截断");
eq(sanitizeMime("  text/plain  "), "text/plain", "去空白");
eq(sanitizeMime("text/html\r\nX-Evil: 1"), "application/octet-stream", "头注入被挡");
eq(sanitizeMime("text/html\nSet-Cookie: a=b"), "application/octet-stream", "换行注入被挡");
eq(sanitizeMime(""), "application/octet-stream", "空值兜底");
eq(sanitizeMime(null), "application/octet-stream", "null 兜底");
eq(sanitizeMime(undefined), "application/octet-stream", "undefined 兜底");
eq(sanitizeMime("foo"), "application/octet-stream", "缺斜杠被挡");
eq(sanitizeMime("a".repeat(300)), "application/octet-stream", "超长被挡");
eq(sanitizeMime("image/svg+xml"), "image/svg+xml", "svg 类型本身合法");
eq(
  sanitizeMime("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "docx 长类型放行",
);
eq(sanitizeMime("text/html<script>"), "application/octet-stream", "尖括号被挡");

// ---- inlineMime 回归 ----
eq(inlineMime("text/html"), "text/plain; charset=utf-8", "html 降级为纯文本");
eq(inlineMime("image/svg+xml"), null, "svg 不许内联");
eq(inlineMime("image/png"), "image/png", "png 可内联");
eq(inlineMime("application/pdf"), "application/pdf", "pdf 可内联");
eq(inlineMime("text/markdown"), "text/plain; charset=utf-8", "markdown 降级");
eq(inlineMime("application/x-shockwave-flash"), null, "未知类型不许内联");

// ---- newId ----
const seen = new Set<string>();
let bad = 0;
const chars = "abcdefghijkmnpqrstuvwxyz23456789";
for (let i = 0; i < 20000; i++) {
  const id = newId();
  if (!/^[a-z0-9]{16}$/.test(id)) bad++;
  seen.add(id);
}
eq(bad, 0, "newId 全部符合 16 位 [a-z0-9]");
eq(seen.size, 20000, "newId 2 万次无碰撞");

const counts = new Array(32).fill(0);
for (let i = 0; i < 20000; i++) counts[chars.indexOf(newId()[0]!)]++;
const min = Math.min(...counts);
const max = Math.max(...counts);
console.log(`首字符分布 min=${min} max=${max}（理想 625）`);
if (min < 450 || max > 800) {
  fail++;
  console.log("FAIL 分布偏差过大");
} else pass++;

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
if (fail) process.exit(1);
