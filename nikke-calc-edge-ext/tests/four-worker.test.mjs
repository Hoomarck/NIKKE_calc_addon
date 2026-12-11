// SPDX-License-Identifier: GPL-3.0-or-later
// 外链四件规划 Worker（four-worker.js）协议与 CSP 合规性校验：
// 在 Node 里搭一个最小的 Worker 全局环境（self + postMessage + importScripts），
// 直接执行真实脚本，验证 ready / progress / seed / result / done / 中止链路。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { RUNTIME_FILES } from "../scripts/package-ext.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");
const ENGINE_JS_PATH = path.join(EXT_ROOT, "engine.js");
const WORKER_JS_PATH = path.join(EXT_ROOT, "four-worker.js");

const ENGINE_SOURCE = fs.readFileSync(ENGINE_JS_PATH, "utf8");
const WORKER_SOURCE = fs.readFileSync(WORKER_JS_PATH, "utf8");

function loadEngineFromSource(source, filename) {
  const context = {
    window: {},
    Math,
    Number,
    Array,
    Object,
    String,
    Boolean,
    JSON,
    Infinity,
    NaN,
    isFinite,
    parseFloat,
    parseInt,
    Date,
    console,
  };
  context.globalThis = context;
  vm.runInNewContext(source, context, { filename });
  return context.NIKKE_ENGINE;
}

/** 在宿主里跑一份引擎，用来构造输入并给出「直接调用」的对照结果 */
const engine = loadEngineFromSource(ENGINE_SOURCE, "engine.js");

/* Worker 上下文是独立的 vm 域：消息转成宿主对象后再断言（跨域原型不参与比较） */
function toHostValue(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v) || ArrayBuffer.isView(v)) return Array.from(v, toHostValue);
  const out = {};
  for (const k of Object.keys(v)) {
    if (typeof v[k] === "function") continue;
    out[k] = toHostValue(v[k]);
  }
  return out;
}

/**
 * 最小 Worker 全局：self === globalThis，postMessage 收集消息，
 * importScripts 把真实 engine.js 加载进同一上下文（与浏览器 Worker 行为一致）。
 */
function createWorkerHarness({ loadEngine = true } = {}) {
  const messages = [];
  const imported = [];
  const context = {
    console,
    Math,
    Number,
    Array,
    Object,
    String,
    Boolean,
    JSON,
    Infinity,
    NaN,
    isFinite,
    parseFloat,
    parseInt,
    Date,
    Atomics,
    SharedArrayBuffer,
    Int32Array,
    Uint8Array,
    Float64Array,
    postMessage: (msg) => messages.push(toHostValue(msg)),
  };
  vm.createContext(context);
  context.self = context;
  context.importScripts = (spec) => {
    imported.push(spec);
    if (loadEngine) vm.runInContext(ENGINE_SOURCE, context, { filename: spec });
  };
  vm.runInContext(WORKER_SOURCE, context, { filename: "four-worker.js" });
  return {
    messages,
    imported,
    context,
    send: (data) => context.onmessage({ data }),
  };
}

/** 小配置：只有 atk / elite 有权重、4 个可用阶位 → 四件规划在毫秒级收敛 */
function buildScenario() {
  const cfg = engine.defaultConfig();
  cfg.types = cfg.types.map((t) => ({
    ...t,
    weight: t.id === "atk" || t.id === "elite" ? 50 : 0,
  }));
  cfg.tierProbs = [25, 0, 0, 0, 25, 0, 0, 0, 0, 25, 0, 0, 0, 0, 25];
  return {
    cfg,
    starts: engine.defaultFourStarts(),
    targets: [{ type: "atk", count: 2, targetValue: 15 }],
  };
}

function directSolve({ cfg, starts, targets }, opts) {
  return engine.solveFourEquipments(
    structuredClone(cfg),
    structuredClone(starts),
    structuredClone(targets),
    { ...opts }
  );
}

test("four-worker.js is a packaged external script that loads engine.js via importScripts", () => {
  assert.ok(RUNTIME_FILES.includes("four-worker.js"), "打包清单必须包含 four-worker.js");

  /* MV3 CSP 为 script-src 'self'：Worker 必须是扩展内的外链脚本，不能是 blob: URL */
  const code = WORKER_SOURCE
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  assert.equal(/createObjectURL|new\s+Blob\s*\(|blob:/.test(code), false, "Worker 不得使用 blob: 脚本");
  assert.match(code, /importScripts\(\s*["']engine\.js["']\s*\)/);

  const harness = createWorkerHarness();
  assert.deepEqual(harness.imported, ["engine.js"], "必须且只应通过 importScripts 加载 engine.js");
  assert.deepEqual(harness.messages, [{ type: "ready" }], "脚本装载完成后应先回传 ready");
  assert.equal(typeof harness.context.NIKKE_ENGINE.solveFourEquipments, "function");
  assert.equal(harness.context.NIKKE_ENGINE.VERSION, engine.VERSION);
});

test("without SharedArrayBuffer: emits a seed:true baseline result before the final result", () => {
  const scenario = buildScenario();
  const harness = createWorkerHarness();
  const startedAt = Date.now();
  harness.send({
    type: "solve",
    id: 11,
    cfg: scenario.cfg,
    starts: scenario.starts,
    targets: scenario.targets,
    mode: "dynamic",
    effort: "fast",
    stages: ["fast"],
  });
  assert.ok(Date.now() - startedAt < 5000, "solve 应快速结束");

  assert.equal(harness.messages[0].type, "ready");
  assert.equal(harness.messages[harness.messages.length - 1].type, "done");
  assert.equal(harness.messages.some((m) => m.type === "error"), false);

  const results = harness.messages.filter((m) => m.type === "result");
  assert.equal(results.length, 2, "无 SAB 时应先回传 seed 基线、再回传正式结果");
  assert.equal(results[0].seed, true, "基线方案必须标记 seed: true");
  assert.equal(results[0].last, false);
  assert.equal(results[0].stage, "fast");
  assert.equal(results[0].res.ok, true);

  assert.equal(results[1].seed, undefined);
  assert.equal(results[1].last, true);
  assert.equal(results[1].res.ok, true);
  assert.equal(results[1].res.strategy, "dynamic-dp");

  const direct = directSolve(scenario, { mode: "dynamic", effort: "fast" });
  assert.ok(Math.abs(results[1].res.totals.stones - direct.totals.stones) < 1e-12,
    "Worker 结果应与直接调用引擎一致");
  assert.ok(Math.abs(results[0].res.totals.stones - results[1].res.totals.stones) < 1e-12,
    "小配置下基线方案与正式结果应收敛到同一期望值");

  const progress = harness.messages.filter((m) => m.type === "progress");
  assert.ok(progress.length >= 1, "应回传进度消息");
  for (const p of progress) {
    assert.equal(p.id, 11);
    assert.equal(p.stage, "fast");
    assert.ok(p.info && typeof p.info === "object");
  }
});

test("with SharedArrayBuffer: skips the seed fallback and returns one final result", () => {
  const scenario = buildScenario();
  const harness = createWorkerHarness();
  const stopBuf = new SharedArrayBuffer(4);

  harness.send({
    type: "solve",
    id: 21,
    cfg: scenario.cfg,
    starts: scenario.starts,
    targets: scenario.targets,
    mode: "dynamic",
    effort: "fast",
    stages: ["fast"],
    stopBuf,
  });

  const results = harness.messages.filter((m) => m.type === "result");
  assert.equal(results.length, 1, "有 SAB 时不应再跑 seed 基线方案");
  assert.equal(results[0].seed, undefined);
  assert.equal(results[0].last, true);
  assert.equal(results[0].res.ok, true);
  assert.equal(results[0].res.stoppedEarly, false);

  const direct = directSolve(scenario, { mode: "dynamic", effort: "fast" });
  assert.ok(Math.abs(results[0].res.totals.stones - direct.totals.stones) < 1e-12);
  assert.equal(harness.messages[harness.messages.length - 1].type, "done");
  assert.equal(harness.messages.some((m) => m.type === "error"), false);
});

test("SharedArrayBuffer abort is graceful: result carries stoppedEarly and done still follows", () => {
  const scenario = buildScenario();
  const harness = createWorkerHarness();
  const stopBuf = new SharedArrayBuffer(4);
  Atomics.store(new Int32Array(stopBuf), 0, 1);

  const startedAt = Date.now();
  harness.send({
    type: "solve",
    id: 31,
    cfg: scenario.cfg,
    starts: scenario.starts,
    targets: scenario.targets,
    mode: "dynamic",
    effort: "fast",
    stages: ["fast"],
    stopBuf,
  });
  assert.ok(Date.now() - startedAt < 5000, "中止请求应让引擎尽快优雅收手");

  const results = harness.messages.filter((m) => m.type === "result");
  assert.equal(results.length, 1);
  assert.equal(results[0].res.ok, true, "中止也要返回完整可行方案，而不是抛错");
  assert.equal(results[0].res.stoppedEarly, true);
  assert.equal(results[0].res.termination, "stopped");
  assert.equal(harness.messages[harness.messages.length - 1].type, "done");
  assert.equal(harness.messages.some((m) => m.type === "error"), false);
});

test("missing engine: worker stays alive and reports a clear error so the UI can fall back", () => {
  const harness = createWorkerHarness({ loadEngine: false });
  assert.deepEqual(harness.messages, [{ type: "ready" }]);

  harness.send({ type: "solve", id: 41, effort: "fast", stages: ["fast"] });

  const errors = harness.messages.filter((m) => m.type === "error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].id, 41);
  assert.match(errors[0].message, /NIKKE_ENGINE/);
  assert.equal(harness.messages[harness.messages.length - 1].type, "done");
});
