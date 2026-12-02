// SPDX-License-Identifier: GPL-3.0-or-later
// 通过 Microsoft Edge Add-ons Publish API 上传新版本并提交审核。
//
// 凭据（全部来自 GitHub Secrets，脚本不读取任何文件、不落盘）：
//   EDGE_PRODUCT_ID  商店产品 ID（网址 /detail/<名称>/<PRODUCT_ID> 的最后一段）
//   EDGE_CLIENT_ID   Partner Center 的 Client ID（请求头 X-ClientID）
//   EDGE_API_KEY     Partner Center 的 API Key（请求头 Authorization: ApiKey <key>）
//
// 流程：上传包（POST /submissions/draft/package）-> 轮询上传结果 -> 提交审核（POST /submissions）-> 轮询提交结果
// 端点依据 Edge Add-ons Publish API v1.1：
//   POST /v1/products/{productID}/submissions/draft/package   上传安装包
//   POST /v1/products/{productID}/submissions                 提交审核
// 认证：Authorization: ApiKey <key> + X-ClientID: <clientId>
//
// 用法：node scripts/edge-submit.mjs --package nikke-calc-edge-ext/dist/nikke-calc-edge-ext.zip [--notes "审核备注"]

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const API_BASE = "https://api.addons.microsoftedge.microsoft.com/v1";
const POLL_INTERVAL_MS = 5_000;
const POLL_TIMEOUT_MS = 15 * 60 * 1000;

function argValue(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const productId = process.env.EDGE_PRODUCT_ID?.trim();
const clientId = process.env.EDGE_CLIENT_ID?.trim();
const apiKey = process.env.EDGE_API_KEY?.trim();
const packagePath = path.resolve(argValue("--package", "nikke-calc-edge-ext/dist/nikke-calc-edge-ext.zip"));

function fail(message, detail) {
  console.error(`::error::${message}`);
  if (detail) console.error(String(detail).slice(0, 1000));
  process.exit(1);
}

if (!productId || !clientId || !apiKey) {
  fail("缺少 EDGE_PRODUCT_ID / EDGE_CLIENT_ID / EDGE_API_KEY 之一，请在仓库 Secrets 中配置");
}
if (!fs.existsSync(packagePath)) {
  fail(`找不到待上传的安装包：${packagePath}`);
}

/** location 可能是绝对地址或 "/products/..." 相对路径 */
function toRelativeUrl(location) {
  try {
    const url = new URL(location, API_BASE);
    return url.pathname.replace(/^\/v1/, "") + url.search;
  } catch {
    return location.startsWith("/") ? location.replace(/^\/v1/, "") : `/${location}`;
  }
}

async function request(method, relativePath, { body, headers } = {}) {
  const url = `${API_BASE}${relativePath.startsWith("/") ? "" : "/"}${relativePath}`;
  const res = await fetch(url, {
    method,
    body,
    headers: {
      Authorization: `ApiKey ${apiKey}`,
      "X-ClientID": clientId,
      ...headers,
    },
    signal: AbortSignal.timeout(300_000),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pollOperation(relativePath, label) {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let last = "";
  while (Date.now() < deadline) {
    const res = await request("GET", relativePath);
    if (res.status >= 400) {
      fail(`${label}：轮询失败（HTTP ${res.status}）`, res.text);
    }
    const body = parseJson(res.text) ?? {};
    const status = body.status ?? body.Status ?? "";
    if (status && status !== last) {
      console.log(`  ${label} 状态：${status}${body.message ? ` — ${body.message}` : ""}`);
      last = status;
    }
    if (/^succeeded$/i.test(status)) return body;
    if (/^failed$/i.test(status)) {
      fail(`${label}：平台返回失败${body.errorCode ? `（${body.errorCode}）` : ""}`, body.message ?? res.text);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  fail(`${label}：等待超时（${Math.round(POLL_TIMEOUT_MS / 60000)} 分钟）`);
}

async function main() {
  const zip = fs.readFileSync(packagePath);
  // 版本号以仓库内 manifest 为准（打包产物通常放在 assets/ 等目录，不能就地推断）
  const manifestPath = path.resolve("nikke-calc-edge-ext", "manifest.json");
  const version = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, "utf8")).version
    : "(未知)";
  console.log(`准备提交 Edge 扩展 v${version}（${(zip.length / 1024).toFixed(1)} KiB）`);
  console.log(`  产品 ID：${productId}`);

  // 1) 上传安装包
  const upload = await request("POST", `/products/${productId}/submissions/draft/package`, {
    body: zip,
    headers: { "Content-Type": "application/zip" },
  });
  if (upload.status !== 202 && upload.status !== 200) {
    if (upload.status === 401 || upload.status === 403) {
      fail("Edge API 认证失败，请检查 EDGE_CLIENT_ID / EDGE_API_KEY 是否有发布权限", upload.text);
    }
    if (upload.status === 409) {
      fail("Edge 已存在相同版本号或正在处理的提交，请先提升 manifest 版本号", upload.text);
    }
    fail(`上传安装包失败（HTTP ${upload.status}）`, upload.text);
  }
  const uploadLocation = upload.headers.get("location");
  if (!uploadLocation) fail("上传响应缺少 Location 头，无法跟踪操作状态", upload.text);
  console.log("已上传，等待平台校验…");
  await pollOperation(toRelativeUrl(uploadLocation), "上传校验");

  // 2) 提交审核：官方端点 POST /v1/products/{productId}/submissions
  const notes = argValue("--notes", "");
  const submitRes = await request("POST", `/products/${productId}/submissions`, {
    ...(notes
      ? { body: JSON.stringify({ notes }), headers: { "Content-Type": "application/json" } }
      : {}),
  });
  if (submitRes.status !== 202 && submitRes.status !== 200) {
    if (submitRes.status === 409) {
      fail("Edge 已存在相同版本号或已有待处理的提交，请先提升 manifest 版本号", submitRes.text);
    }
    if (submitRes.status === 401 || submitRes.status === 403) {
      fail("Edge API 认证失败，请检查 EDGE_CLIENT_ID / EDGE_API_KEY 是否有发布权限", submitRes.text);
    }
    fail(`提交审核失败（HTTP ${submitRes.status}）`, submitRes.text);
  }
  const submitLocation = submitRes.headers.get("location");
  if (submitLocation) {
    await pollOperation(toRelativeUrl(submitLocation), "提交审核");
  }
  console.log(`✅ Edge 扩展 v${version} 已提交审核`);
}

await main();
