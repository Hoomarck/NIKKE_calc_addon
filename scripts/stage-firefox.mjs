// SPDX-License-Identifier: GPL-3.0-or-later
// 把 Firefox 扩展的运行时文件（RUNTIME_FILES）复制到 build/firefox-src，
// 供 `web-ext sign` 打包提交使用；自动排除测试、脚本、dist 等非运行时文件。
//
// 用法：node scripts/stage-firefox.mjs [--out build/firefox-src]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME_FILES } from "../nikke-calc-firefox-ext/scripts/package-ext.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = path.join(rootDir, "nikke-calc-firefox-ext");

function argValue(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const outDir = path.resolve(rootDir, argValue("--out", "build/firefox-src"));

fs.rmSync(outDir, { recursive: true, force: true });

let copied = 0;
for (const rel of RUNTIME_FILES) {
  const src = path.join(srcRoot, ...rel.split("/"));
  const dst = path.join(outDir, ...rel.split("/"));
  if (!fs.existsSync(src)) {
    throw new Error(`缺少运行时文件：${rel}`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  copied += 1;
}

const manifest = JSON.parse(fs.readFileSync(path.join(outDir, "manifest.json"), "utf8"));
console.log(`已暂存 ${copied} 个运行时文件 -> ${outDir}`);
console.log(`  name    : ${manifest.name}`);
console.log(`  version : ${manifest.version}`);
console.log(`  gecko.id: ${manifest.browser_specific_settings?.gecko?.id ?? "(未设置)"}`);
