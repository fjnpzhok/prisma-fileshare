// 从真实源码抽出纯函数，生成一个临时 TS 模块供 bun 执行断言
const fs = require("fs");
const path = require("path");
const src = fs.readFileSync("src/server.ts", "utf8").replace(/\r\n/g, "\n");

function cut(startMark, endMark) {
  const i = src.indexOf(startMark);
  if (i < 0) throw new Error("找不到起点: " + startMark);
  const j = src.indexOf(endMark, i);
  if (j < 0) throw new Error("找不到终点: " + endMark);
  return src.slice(i, j);
}

const parts = [
  cut("const MIME_RE =", "// 直传桶的地址要进 CSP"),
  cut("const INLINE_OK = new Set([", "// 入库和出库都过一遍"),
  cut("function newId(): string {", "// 按扩展名给文件分个类"),
];

let body = parts.join("\n");
body = body
  .replace(/^const MIME_RE/m, "export const MIME_RE")
  .replace(/^function sanitizeMime/m, "export function sanitizeMime")
  .replace(/^const INLINE_OK/m, "export const INLINE_OK")
  .replace(/^function inlineMime/m, "export function inlineMime")
  .replace(/^function newId/m, "export function newId");

const dir = ".tmp";
fs.mkdirSync(dir, { recursive: true });
const out = path.join(dir, "hardening.ts");
fs.writeFileSync(out, body + "\n");
console.log("已生成 " + out + "（" + body.split("\n").length + " 行）");
