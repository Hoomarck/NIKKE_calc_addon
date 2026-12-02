// SPDX-License-Identifier: GPL-3.0-or-later
// 校验指定版本是否已提交到 AMO（addons.mozilla.org）。
//
// 用途：`web-ext sign --channel=listed` 在需要人工审核时不会返回已签名文件，
// 可能以非零码退出；本脚本改用 AMO v5 API 确认「版本确实已上传」，
// 从而把「已提交、等待审核」与「真的失败」区分开。
//
// 用法：
//   AMO_JWT_ISSUER=user:xxxxx:yyy AMO_JWT_SECRET=... \
//     node scripts/amo-verify-version.mjs --version 1.1.2
//
// 可选：--addon <GUID|slug>  默认取 Firefox manifest 的 gecko.id

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_ADDON_ID = "nikke-equip-calc@nikkelines.local";

function argValue(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

function base64url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/** 生成 AMO 要求的 HS256 JWT（iss=API key，有效期 60 秒）。 */
function createJwt(issuer, secret) {
  const header = { alg: "HS256", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: issuer,
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + 60,
  };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = crypto
    .createHmac("sha256", secret)
    .update(unsigned)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
  return `${unsigned}.${signature}`;
}

function readManifestVersion() {
  const manifestPath = path.join(rootDir, "nikke-calc-firefox-ext", "manifest.json");
  if (!fs.existsSync(manifestPath)) return null;
  return JSON.parse(fs.readFileSync(manifestPath, "utf8")).version ?? null;
}

async function main() {
  const issuer = process.env.AMO_JWT_ISSUER?.trim();
  const secret = process.env.AMO_JWT_SECRET?.trim();
  const version = argValue("--version", readManifestVersion());
  const addonId = argValue("--addon", DEFAULT_ADDON_ID);

  if (!issuer || !secret) {
    console.error("::error::缺少 AMO_JWT_ISSUER / AMO_JWT_SECRET 环境变量");
    process.exit(2);
  }
  if (!version) {
    console.error("::error::无法确定版本号，请传入 --version");
    process.exit(2);
  }

  const url = `https://addons.mozilla.org/api/v5/addons/addon/${encodeURIComponent(addonId)}/versions/${encodeURIComponent(version)}/`;
  console.log(`查询 AMO：${url}`);

  let res;
  try {
    res = await fetch(url, {
      headers: {
        Authorization: `JWT ${createJwt(issuer, secret)}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    console.error(`::error::请求 AMO 失败：${err?.message ?? err}`);
    process.exit(1);
  }

  if (res.status === 200) {
    const body = await res.json().catch(() => ({}));
    console.log(`✅ AMO 已存在版本 ${version}（file.status=${body?.file?.status ?? "未知"}）`);
    process.exit(0);
  }

  const text = (await res.text()).slice(0, 500);
  console.error(`::error::AMO 上未找到版本 ${version}（HTTP ${res.status}）`);
  console.error(text);
  process.exit(1);
}

await main();
