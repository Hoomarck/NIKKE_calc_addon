// SPDX-License-Identifier: GPL-3.0-or-later
// 通过 Microsoft Edge Add-ons Publish API 上传新版本并提交审核。
//
// 凭据（全部来自 GitHub Secrets，脚本不读取任何文件、不落盘）：
//   EDGE_PRODUCT_ID  商店产品 ID（网址 /detail/<名称>/<PRODUCT_ID> 的最后一段）
//   EDGE_CLIENT_ID   Partner Center 的 Client ID（请求头 X-ClientID）
//   EDGE_API_KEY     Partner Center 的 API Key（请求头 Authorization: ApiKey <key>）
//
// 端点依据 Edge Add-ons Publish API v1.1：
//   POST /v1/products/{productID}/submissions/draft/package   上传安装包
//   POST /v1/products/{productID}/submissions                 提交审核
// 认证：Authorization: ApiKey <key> + X-ClientID: <clientId>
//
// 流程：上传包 -> 轮询上传结果 -> 提交审核 -> 轮询提交结果
// 用法：node scripts/edge-submit.mjs --package <zip> [--notes "审核备注"]

import fs from "node:fs";
import process from "node:process";

const API_BASE = "https://api.addons.microsoftedge.microsoft.com/v1";
const POLL_INTERVAL_MS = 5_000;
const POLL_TIMEOUT_MS = 15 * 60 * 1000;
// 上传返回 202 后，操作记录可能需要几秒才可读；404 在此窗口内视为「尚未就绪」
const NOT_FOUND_GRACE_MS = 90 * 1000;

function argValue(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const productId = process.env.EDGE_PRODUCT_ID?.trim();
const clientId = process.env.EDGE_CLIENT_ID?.trim();
const apiKey = process.env.EDGE_API_KEY?.trim();
const packagePath = argValue("--package", "nikke-calc-edge-ext/dist/nikke-calc-edge-ext.zip");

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

const SUBMIT_URL = `${API_BASE}/products/${productId}/submissions`;
const UPLOAD_URL = `${SUBMIT_URL}/draft/package`;

/**
 * 把服务端返回的 Location 规整成可直接请求的绝对地址。
 * Location 可能是绝对 URL，也可能是 "/v1/products/..."、"/products/..."、"products/..."。
 */
function normalizeUrl(location) {
  const raw = String(location ?? "").trim().replace(/^["']|["']$/g, "");
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  const cleaned = raw
    .replace(/^\/+/, "")
    .replace(/^v1\/+/i, "");
  return `${API_BASE}/${cleaned}`;
}

async function requestUrl(method, url, { body, headers } = {}) {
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

/**
 * 轮询操作状态。404 在 NOT_FOUND_GRACE_MS 内视为「操作记录尚未生成」，
 * 超过宽限期仍 404 才判定为真正的地址错误。
 */
async function pollOperation(location, label) {
  const url = normalizeUrl(location);
  if (!url) fail(`${label}：响应缺少 Location 头，无法跟踪操作状态`);
  console.log(`  ${label} 轮询地址：${url}`);

  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let notFoundAt = 0;
  let last = "";

  while (Date.now() < deadline) {
    const res = await requestUrl("GET", url);

    if (res.status === 404) {
      if (!notFoundAt) notFoundAt = Date.now();
      const waited = Date.now() - notFoundAt;
      if (waited > NOT_FOUND_GRACE_MS) {
        fail(`${label}：操作记录不存在（HTTP 404，已等待 ${Math.round(waited / 1000)} 秒）`, res.text);
      }
      console.log(`  ${label} 记录尚未就绪（404），${Math.round(POLL_INTERVAL_MS / 1000)} 秒后重试…`);
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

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

/** 上传安装包；若该版本已有草稿（409），直接复用已有草稿继续提交审核。 */
async function uploadPackage(zip) {
  const res = await requestUrl("POST", UPLOAD_URL, {
    body: zip,
    headers: { "Content-Type": "application/zip" },
  });

  if (res.status === 202 || res.status === 200) {
    console.log("已上传安装包，等待平台校验…");
    await pollOperation(res.headers.get("location"), "上传校验");
    return;
  }

  if (res.status === 409) {
    console.log("::warning::该版本已存在待提交的草稿（HTTP 409），跳过上传，直接提交审核");
    return;
  }

  if (res.status === 401 || res.status === 403) {
    fail("Edge API 认证失败，请检查 EDGE_CLIENT_ID / EDGE_API_KEY 是否有发布权限", res.text);
  }
  fail(`上传安装包失败（HTTP ${res.status}）`, res.text);
}

async function main() {
  const zip = fs.readFileSync(packagePath);
  const manifestPath = "nikke-calc-edge-ext/manifest.json";
  const version = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, "utf8")).version
    : "(未知)";

  console.log(`准备提交 Edge 扩展 v${version}（${(zip.length / 1024).toFixed(1)} KiB）`);
  console.log(`  ProductID：${productId}`);

  await uploadPackage(zip);

  // 提交审核：官方端点 POST /v1/products/{productID}/submissions
  const notes = argValue("--notes", "");
  const submitRes = await requestUrl("POST", SUBMIT_URL, {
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

  const location = submitRes.headers.get("location");
  if (location) {
    await pollOperation(location, "提交审核");
  } else {
    console.log("提交已受理（响应未返回 Location，跳过轮询）");
  }

  console.log(`✅ Edge 扩展 v${version} 已提交审核`);
}

await main();
