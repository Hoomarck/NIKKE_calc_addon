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
// 说明：上传响应（202）的 Location 头实测只返回「操作 ID」（GUID），
//       不含完整路径，因此这里按文档拼接操作查询地址，并对候选路径做探测。
//
// 用法：node scripts/edge-submit.mjs --package <zip> [--notes "审核备注"]

import fs from "node:fs";
import process from "node:process";

const API_BASE = "https://api.addons.microsoftedge.microsoft.com/v1";
const POLL_INTERVAL_MS = 5_000;
const POLL_TIMEOUT_MS = 15 * 60 * 1000;
// 操作记录可能延迟可读；在此窗口内的 404 视为「尚未就绪」
const NOT_FOUND_GRACE_MS = 120 * 1000;

function argValue(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const productId = process.env.EDGE_PRODUCT_ID?.trim();
const clientId = process.env.EDGE_CLIENT_ID?.trim();
const apiKey = process.env.EDGE_API_KEY?.trim();
// 商店页 URL 末段的 crxId（公开信息，用于查询商店已发布版本；非密钥）
const crxId = process.env.EDGE_CRX_ID?.trim() || null;
const packagePath = argValue("--package", "nikke-calc-edge-ext/dist/nikke-calc-edge-ext.zip");

const SUBMIT_URL = `${API_BASE}/products/${productId}/submissions`;
const UPLOAD_URL = `${SUBMIT_URL}/draft/package`;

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

/** 去掉引号/空白，取最后一个路径段作为操作 ID（GUID 形式）。 */
function extractOperationId(location) {
  const raw = String(location ?? "").trim().replace(/^["']|["']$/g, "");
  if (!raw) return null;
  const path = raw.split("?")[0].replace(/\/+$/, "");
  const seg = path.split("/").pop() ?? "";
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) ? seg : null;
}

/** 上传操作的候选查询地址（按文档优先，其余为兼容探测）。 */
function uploadOperationCandidates(opId) {
  return [
    `${UPLOAD_URL}/operations/${opId}`,
    `${SUBMIT_URL}/operations/${opId}`,
    `${API_BASE}/operations/${opId}`,
  ];
}

/** 提交审核操作的候选查询地址。 */
function submitOperationCandidates(opId, submissionId) {
  const list = [];
  if (submissionId) list.push(`${SUBMIT_URL}/${submissionId}/operations/${opId}`);
  list.push(`${SUBMIT_URL}/operations/${opId}`, `${SUBMIT_URL}/draft/operations/${opId}`, `${API_BASE}/operations/${opId}`);
  return list;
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

/** 语义化版本比较（a > b 返回正数）。 */
function compareVersions(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * 读取 Edge 商店当前已发布的版本号（公开接口，无需认证）。
 * 需要商店页 URL 上的 crxId（例如 dkkmbpcdedjlbghehkacphjbbckiekkg）。
 */
async function publishedStoreVersion(crxId) {
  if (!crxId) return null;
  const url = `https://microsoftedge.microsoft.com/addons/getproductdetailsbycrxid/${crxId}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return null;
    const json = await res.json();
    return json?.version ?? null;
  } catch {
    return null;
  }
}

/** 从任意响应体中尽力提取版本号（兼容对象 / 数组 / 嵌套 submissions）。 */
function pickVersion(body) {
  if (!body) return null;
  const candidates = [];
  const push = (v) => {
    if (typeof v === "string" && /^\d+(\.\d+)+$/.test(v)) candidates.push(v);
  };
  const walk = (node, depth) => {
    if (!node || depth > 4) return;
    if (Array.isArray(node)) {
      node.forEach((n) => walk(n, depth + 1));
      return;
    }
    if (typeof node === "object") {
      push(node.version);
      Object.keys(node).forEach((k) => {
        if (k === "version") return;
        walk(node[k], depth + 1);
      });
    }
  };
  walk(body, 0);
  if (!candidates.length) return null;
  return candidates.sort(compareVersions).pop();
}

/**
 * 探测「商店当前已发布的版本」：
 *   1) 公开商店接口（需要 crxId；productId 若不是 crxId 会 404）
 *   2) 已认证的 GET /products/{productId}
 *   3) 已认证的 GET /products/{productId}/submissions
 * 任一处命中即返回，全部失败返回 null（调用方按「未知」继续提交）。
 */
async function detectPublishedVersion() {
  for (const id of [crxId, productId]) {
    const pub = await publishedStoreVersion(id);
    if (pub) {
      console.log(`  公开商店接口版本：${pub}（crxId=${id}）`);
      return { source: "public-store", version: pub };
    }
  }

  for (const path of [`/products/${productId}`, `/products/${productId}/submissions`]) {
    const res = await requestUrl("GET", `${API_BASE}${path}`);
    if (res.status !== 200) {
      console.log(`  ${path} 返回 HTTP ${res.status}，跳过`);
      continue;
    }
    const version = pickVersion(parseJson(res.text));
    if (version) {
      console.log(`  ${path} 解析到版本：${version}`);
      return { source: path, version };
    }
    console.log(`  ${path} 未解析到版本字段`);
  }
  return null;
}

/**
 * 轮询操作状态。
 * 每轮依次探测候选地址：返回 200 的地址会被「锁定」，后续只轮询它；
 * 全部 404 超过宽限期则判定失败，并把尝试过的地址打印出来便于排查。
 */
async function pollOperation(label, candidates, { onFailed } = {}) {
  const unique = [...new Set(candidates.filter(Boolean))];
  if (!unique.length) fail(`${label}：没有可用的操作查询地址`);

  console.log(`  ${label} 候选查询地址：`);
  unique.forEach((u) => console.log(`    - ${u}`));

  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let notFoundAt = 0;
  let locked = null;
  let last = "";

  while (Date.now() < deadline) {
    for (const url of locked ? [locked] : unique) {
      const res = await requestUrl("GET", url);

      if (res.status === 404) {
        if (!notFoundAt) notFoundAt = Date.now();
        continue;
      }

      if (res.status >= 400) {
        fail(`${label}：轮询失败（HTTP ${res.status}）`, res.text);
      }

      if (!locked) {
        locked = url;
        console.log(`  ${label} 使用地址：${url}`);
      }

      const body = parseJson(res.text) ?? {};
      const status = body.status ?? body.Status ?? "";
      if (status && status !== last) {
        console.log(`  ${label} 状态：${status}${body.message ? ` — ${body.message}` : ""}`);
        last = status;
      }
      if (/^succeeded$/i.test(status)) return body;
      if (/^failed$/i.test(status)) {
        if (onFailed && (await onFailed(body))) return body;
        fail(`${label}：平台返回失败${body.errorCode ? `（${body.errorCode}）` : ""}`, body.message ?? res.text);
      }
      break; // 已锁定地址，本轮结束
    }

    if (notFoundAt && !locked && Date.now() - notFoundAt > NOT_FOUND_GRACE_MS) {
      fail(`${label}：候选操作地址在 ${Math.round(NOT_FOUND_GRACE_MS / 1000)} 秒内均返回 404`, unique.join("\n"));
    }
    await sleep(POLL_INTERVAL_MS);
  }
  fail(`${label}：等待超时（${Math.round(POLL_TIMEOUT_MS / 60000)} 分钟）`);
}

/** 上传安装包；若该版本已有草稿（409），直接复用草稿继续提交审核。 */
async function uploadPackage(zip) {
  const res = await requestUrl("POST", UPLOAD_URL, {
    body: zip,
    headers: { "Content-Type": "application/zip" },
  });

  if (res.status === 202 || res.status === 200) {
    const location = res.headers.get("location");
    const opId = extractOperationId(location);
    console.log("已上传安装包，等待平台校验…");
    if (opId) {
      console.log(`  操作 ID：${opId}`);
      await pollOperation("上传校验", uploadOperationCandidates(opId));
    } else if (location) {
      console.log("  未能解析操作 ID，跳过上传轮询");
    } else {
      console.log("  响应未返回 Location，跳过上传轮询");
    }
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

  // 前置判断：商店已是同版本或更高版本时无需重复提交（重复提交会被判为校验失败）
  const detected = await detectPublishedVersion();
  if (detected && !process.argv.includes("--force") && compareVersions(detected.version, version) >= 0) {
    console.log(`::notice::商店已发布 ${detected.version}（来源 ${detected.source}，≥ ${version}），跳过提交审核`);
    return;
  }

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

  const body = parseJson(submitRes.text) ?? {};
  const submissionId = body.submissionId ?? body.id ?? null;
  const location = submitRes.headers.get("location");
  const opId = extractOperationId(location);

  if (opId) {
    console.log(`  提交操作 ID：${opId}${submissionId ? `（submissionId=${submissionId}）` : ""}`);
    await pollOperation("提交审核", submitOperationCandidates(opId, submissionId), {
      // 平台可能因「同版本已发布」而报校验失败：再探测一次，若商店已是该版本则视为完成
      onFailed: async (body) => {
        const again = await detectPublishedVersion();
        if (again && compareVersions(again.version, version) >= 0) {
          console.log(
            `::notice::平台反馈「${body?.errorCode ?? "validation failed"}」，但商店已发布 ${again.version}` +
              `（来源 ${again.source}），视为本版本已上线，无需重复提交`,
          );
          return true;
        }
        return false;
      },
    });
  } else {
    console.log("提交已受理（响应未返回可解析的操作 ID，跳过轮询）");
  }

  console.log(`✅ Edge 扩展 v${version} 已提交审核`);
}

await main();
