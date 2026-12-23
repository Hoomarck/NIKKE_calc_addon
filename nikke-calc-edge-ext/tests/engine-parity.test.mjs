// SPDX-License-Identifier: GPL-3.0-or-later
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");
const SOURCE_HTML_PATH = path.resolve(EXT_ROOT, "..", "NIKKE-装备洗词条期望计算器.html");
const ENGINE_JS_PATH = path.join(EXT_ROOT, "engine.js");

function extractHtmlEngineSource() {
  const html = fs.readFileSync(SOURCE_HTML_PATH, "utf8");
  const lines = html.split(/\r?\n/);
  const startIdx = lines.findIndex((l) => l.trim() === "/*!");
  const endIdx = lines.findIndex((l, i) => i > startIdx && l === "});");
  return lines.slice(startIdx, endIdx + 1).join("\n") + "\n";
}

function loadEngineFromSource(source, filename) {
  const context = {
    window: {},
    globalThis: {},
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
  return context.NIKKE_ENGINE || context.window.NIKKE_ENGINE;
}

/* 对拍两侧都在独立的 vm 域里执行：先把结果转成宿主普通对象，
   便于 assert.deepEqual 做跨域比较（不同 realm 的原型链不参与比较）。 */
function toHostValue(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    return Array.from(v, (item) => toHostValue(item));
  }
  const out = {};
  for (const k of Object.keys(v)) {
    const val = v[k];
    if (typeof val !== "function") out[k] = toHostValue(val);
  }
  return out;
}

/* 求解耗时（elapsedMs）每次运行都不同，只属于诊断展示，不参与算法对拍。 */
function stripVolatile(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(stripVolatile);
  const out = {};
  for (const k of Object.keys(v)) {
    if (k === "elapsedMs") continue;
    out[k] = stripVolatile(v[k]);
  }
  return out;
}

function plainResult(v) {
  return stripVolatile(toHostValue(v));
}

function loadHtmlEngine() {
  return loadEngineFromSource(extractHtmlEngineSource(), "orig-html-engine.js");
}

function loadExtEngine() {
  return loadEngineFromSource(fs.readFileSync(ENGINE_JS_PATH, "utf8"), "engine.js");
}

test("engine.js matches original HTML NIKKE_ENGINE source byte-for-byte (SHA-256)", () => {
  const expectedSrc = extractHtmlEngineSource();
  const actualSrc = fs.readFileSync(ENGINE_JS_PATH, "utf8").replace(/\r\n/g, "\n");

  const expectedHash = crypto.createHash("sha256").update(expectedSrc).digest("hex");
  const actualHash = crypto.createHash("sha256").update(actualSrc).digest("hex");

  assert.equal(actualHash, expectedHash);
  assert.equal(actualSrc, expectedSrc);
});

test("engine.js produces identical solve() results to original HTML engine across all scenarios", () => {
  const origEngine = loadHtmlEngine();
  const extEngine = loadExtEngine();

  assert.equal(extEngine.VERSION, origEngine.VERSION);

  const byId = Object.fromEntries(extEngine.TYPE_DEFS.map((t) => [t.id, t]));
  assert.equal(byId.cdmg.weight, 10, "暴击伤害默认权重应为 10%");
  assert.equal(byId.crit.weight, 12, "暴击率默认权重应为 12%");
  assert.equal(extEngine.TYPE_DEFS.reduce((s, t) => s + t.weight, 0), 100, "默认词条权重总和应为 100%");

  const buildCfg = (reqs) => {
    const cfg = extEngine.defaultConfig();
    cfg.reqs = reqs;
    return cfg;
  };

  const scenarios = [
    {
      name: "Preset 1: 攻优弹 (empty start)",
      cfg: buildCfg([
        { cands: ["atk"], minTier: 1 },
        { cands: ["elite"], minTier: 1 },
        { cands: ["ammo"], minTier: 1 },
      ]),
      start: extEngine.defaultStart(),
      opts: {},
    },
    {
      name: "Preset 2: 攻优弹 (>=11 阶, empty start)",
      cfg: buildCfg([
        { cands: ["atk"], minTier: 11 },
        { cands: ["elite"], minTier: 11 },
        { cands: ["ammo"], minTier: 11 },
      ]),
      start: extEngine.defaultStart(),
      opts: {},
    },
    {
      name: "Preset 3: 攻优 + 三选一",
      cfg: buildCfg([
        { cands: ["atk"], minTier: 1 },
        { cands: ["elite"], minTier: 1 },
        { cands: ["cdmg", "crit", "ammo"], minTier: 1 },
      ]),
      start: extEngine.defaultStart(),
      opts: {},
    },
    {
      name: "Preset 4: 攻优 >=11 + 三选一 >=7",
      cfg: buildCfg([
        { cands: ["atk"], minTier: 11 },
        { cands: ["elite"], minTier: 11 },
        { cands: ["cdmg", "crit", "ammo"], minTier: 7 },
      ]),
      start: extEngine.defaultStart(),
      opts: {},
    },
    {
      name: "Sparse slots (S1 + S3 populated, S2 null) with pre-lock",
      cfg: buildCfg([
        { cands: ["atk"], minTier: 11 },
        { cands: ["elite"], minTier: 11 },
        { cands: ["ammo"], minTier: 8 },
      ]),
      start: {
        slots: [
          { type: "atk", tier: 12, locked: true },
          { type: null, tier: 1, locked: false },
          { type: "elite", tier: 6, locked: false },
        ],
      },
      opts: {},
    },
    {
      name: "Phase 2 only (p1Only / act === -1)",
      cfg: buildCfg([
        { cands: ["atk"], minTier: 11 },
        { cands: ["elite"], minTier: 11 },
        { cands: ["ammo"], minTier: 11 },
      ]),
      start: {
        slots: [
          { type: "atk", tier: 5, locked: false },
          { type: "elite", tier: 12, locked: false },
          { type: "ammo", tier: 3, locked: false },
        ],
      },
      opts: {},
    },
    {
      name: "All requirements already satisfied (0 stones)",
      cfg: buildCfg([
        { cands: ["atk"], minTier: 11 },
        { cands: ["elite"], minTier: 11 },
        { cands: ["ammo"], minTier: 7 },
      ]),
      start: {
        slots: [
          { type: "atk", tier: 12, locked: true },
          { type: "elite", tier: 11, locked: false },
          { type: "ammo", tier: 8, locked: false },
        ],
      },
      opts: {},
    },
    {
      name: "Manual strategy comparison enabled",
      cfg: buildCfg([
        { cands: ["atk"], minTier: 11 },
        { cands: ["elite"], minTier: 11 },
        { cands: ["ammo"], minTier: 7 },
      ]),
      start: {
        slots: [
          { type: "hit", tier: 4, locked: false },
          { type: "elite", tier: 9, locked: false },
          { type: "def", tier: 2, locked: false },
        ],
      },
      opts: {
        manual: {
          enabled: true,
          slotPriority: [2, 1, 0],
          maxLocks: 2,
          minBand: 1,
          enterPhase2: true,
        },
      },
    },
  ];

  for (const sc of scenarios) {
    const expected = toHostValue(origEngine.solve(
      structuredClone(sc.cfg),
      structuredClone(sc.start),
      structuredClone(sc.opts)
    ));
    const actual = toHostValue(extEngine.solve(
      structuredClone(sc.cfg),
      structuredClone(sc.start),
      structuredClone(sc.opts)
    ));

    assert.equal(actual.ok, expected.ok, `${sc.name}: ok mismatch`);
    assert.equal(actual.p1Only, expected.p1Only, `${sc.name}: p1Only mismatch`);
    assert.equal(actual.states, expected.states, `${sc.name}: states mismatch`);
    assert.equal(actual.startLocked, expected.startLocked, `${sc.name}: startLocked mismatch`);
    assert.deepEqual(actual.totals, expected.totals, `${sc.name}: totals mismatch`);
    assert.deepEqual(actual.chosenStart, expected.chosenStart, `${sc.name}: chosenStart mismatch`);
    assert.deepEqual(actual.startOptions, expected.startOptions, `${sc.name}: startOptions mismatch`);
    assert.deepEqual(actual.guide, expected.guide, `${sc.name}: guide mismatch`);
    assert.deepEqual(actual.phase2, expected.phase2, `${sc.name}: phase2 mismatch`);
  }
});

/* ===========================================================================
 * 阶段二「变更数值」：15 个阶位全部可用，每个未锁定槽位每轮独立、有放回地
 * 按 tierProbs 抽 1~15 阶（新规则）。因此「该槽位第一次抽到 >= τ 时停在哪一阶」
 * 与该槽位的历史、与其它槽位都无关：期望洗练次数恒为 1 / P(tier >= τ)。
 * 这里既做解析值校验，也做双端引擎逐字段对拍。
 * ======================================================================== */
test("phase 2 re-rolls tiers independently over all 15 tiers (analytic + HTML parity)", () => {
  const origEngine = loadHtmlEngine();
  const extEngine = loadExtEngine();

  const tierProbs = extEngine.DEFAULT_TIER_PROBS.slice();
  assert.equal(tierProbs.length, 15);
  assert.ok(tierProbs.every((p) => p > 0), "15 个阶位必须全部可用（新规则每一阶都可能出现）");

  const probGE = (minTier) =>
    tierProbs.slice(Math.max(0, minTier - 1)).reduce((a, b) => a + b, 0) / 100;

  for (let minTier = 2; minTier <= 15; minTier += 1) {
    const buildCfg = (engine) => {
      const cfg = engine.defaultConfig();
      cfg.reqs = [{ cands: ["atk"], minTier }];
      return cfg;
    };

    const expected = plainResult(origEngine.solve(
      buildCfg(origEngine),
      origEngine.defaultStart(),
      {}
    ));
    const actual = plainResult(extEngine.solve(
      buildCfg(extEngine),
      extEngine.defaultStart(),
      {}
    ));

    assert.deepEqual(actual, expected, `minTier=${minTier}: 双端结果必须逐字段一致`);
    assert.equal(actual.ok, true, `minTier=${minTier}: solve 应成功`);
    assert.ok(actual.phase2 && actual.phase2.entry, `minTier=${minTier}: 缺少阶段二报告`);

    /* phase2.entry[1] = 阶段二起点（目标槽位未达标）的期望洗练次数 */
    const expectedRolls = 1 / probGE(minTier);
    const actualRolls = actual.phase2.entry[1];
    assert.ok(
      Math.abs(actualRolls - expectedRolls) <= 1e-9 * expectedRolls,
      `minTier=${minTier}: 期望洗练次数 ${actualRolls} != 1/P(>=${minTier}) = ${expectedRolls}`
    );
  }

  /* 纯阶段二场景：目标词条已在第 1 阶、要求 >= 15 阶 —— 不需要任何阶段一洗练，
     只有 15 阶（概率 1%）的独立重掷，期望正好 100 次。 */
  const buildPureCfg = (engine) => {
    const cfg = engine.defaultConfig();
    cfg.reqs = [{ cands: ["atk"], minTier: 15 }];
    return cfg;
  };
  const pureStart = {
    slots: [
      { type: "atk", tier: 1, locked: false },
      { type: null, tier: 1, locked: false },
      { type: null, tier: 1, locked: false },
    ],
  };

  const pureExpected = plainResult(origEngine.solve(
    buildPureCfg(origEngine),
    structuredClone(pureStart),
    {}
  ));
  const pureActual = plainResult(extEngine.solve(
    buildPureCfg(extEngine),
    structuredClone(pureStart),
    {}
  ));

  assert.deepEqual(pureActual, pureExpected);
  assert.equal(pureActual.p1Only, true, "目标词条已在场时应当只走阶段二");
  assert.ok(Math.abs(pureActual.totals.phase1Stones) < 1e-12, "纯阶段二不应产生阶段一消耗");
  assert.ok(
    Math.abs(pureActual.phase2.entry[1] - 1 / probGE(15)) <= 1e-9 * (1 / probGE(15)),
    "15 阶独立重掷的期望次数应为 1 / P(tier >= 15) = 100"
  );
});

/* ===========================================================================
 * 四件总值规划：1 词条（跨件动态联动 DP）、2 词条 extreme（二维跨件动态 DP）、
 * 3+ 目标 extreme（精确分支定界）。两侧引擎必须逐字段一致，且确实走到了对应
 * 算法分支（不是回退成静态分件），保证扩展内 engine.js 与独立 HTML 同源同解。
 * 用 9 种词条中仅目标词条有权重 + 4 个可用阶位的小配置，让 extreme 档在秒级收敛。
 * ======================================================================== */
function buildFourEquipConfig(engine, activeTypeIds) {
  const cfg = engine.defaultConfig();
  const perType = Math.floor(100 / activeTypeIds.length);
  cfg.types = cfg.types.map((t) => ({
    ...t,
    weight: activeTypeIds.includes(t.id) ? perType : 0,
  }));
  const rest = 100 - perType * activeTypeIds.length;
  if (rest) {
    const last = cfg.types.find((t) => t.id === activeTypeIds[activeTypeIds.length - 1]);
    last.weight += rest;
  }
  cfg.tierProbs = [25, 0, 0, 0, 25, 0, 0, 0, 0, 25, 0, 0, 0, 0, 25];
  return cfg;
}

function compareFourEquipPlans({ activeTypeIds, targets, opts }) {
  const origEngine = loadHtmlEngine();
  const extEngine = loadExtEngine();

  const expected = plainResult(origEngine.solveFourEquipments(
    buildFourEquipConfig(origEngine, activeTypeIds),
    origEngine.defaultFourStarts(),
    structuredClone(targets),
    { ...opts }
  ));
  const actual = plainResult(extEngine.solveFourEquipments(
    buildFourEquipConfig(extEngine, activeTypeIds),
    extEngine.defaultFourStarts(),
    structuredClone(targets),
    { ...opts }
  ));

  assert.deepEqual(actual, expected, "双端 solveFourEquipments 结果必须逐字段一致");
  return { actual, expected };
}

test("four-equip planning: single value target uses the 1D cross-item dynamic DP (HTML parity)", () => {
  const { actual } = compareFourEquipPlans({
    activeTypeIds: ["atk", "elite"],
    targets: [{ type: "atk", count: 2, targetValue: 15 }],
    opts: { effort: "fast" },
  });

  assert.equal(actual.ok, true, JSON.stringify(actual.errors));
  assert.equal(actual.strategy, "dynamic-dp", "单数值目标应走跨件动态联动 DP");
  assert.equal(actual.exact, true);
  assert.ok(actual.dynamic, "缺少 dynamic 结果块");
  assert.ok(actual.dynamic.expectedStones <= actual.dynamic.staticBaselineStones + 1e-9,
    "动态联动不应比静态分件更贵");
  assert.ok(actual.dynamic.firstStep && actual.dynamic.firstStep.itemIndex >= 0);
  assert.ok(actual.dynamic.branches.length >= 1, "应给出第一件洗出不同阶数后的调整表");
  assert.ok(actual.targets.every((t) => t.satisfied), "每个目标都必须保底达标");
});

test("four-equip planning: two value targets in extreme effort use the 2D cross-item dynamic DP (HTML parity)", () => {
  const { actual } = compareFourEquipPlans({
    activeTypeIds: ["atk", "elite"],
    targets: [
      { type: "atk", count: 2, targetValue: 15 },
      { type: "elite", count: 2, targetValue: 30 },
    ],
    opts: { effort: "extreme", timeBudgetMs: 0 },
  });

  assert.equal(actual.ok, true, JSON.stringify(actual.errors));
  assert.equal(actual.strategy, "dynamic-dp", "双数值目标极限档应走二维跨件动态联动 DP");
  assert.equal(actual.exact, true);
  assert.equal(actual.unlimited, true);
  assert.ok(actual.dynamic, "缺少 dynamic 结果块");
  assert.equal(actual.dynamic.dimensions, 2);
  assert.ok(actual.dynamic.dynamicStates > 0, "二维 DP 应统计到状态数");
  assert.ok(actual.dynamic.branches.length > 0, "应给出第一件洗出不同双阶数组合后的调整表");
  for (const branch of actual.dynamic.branches) {
    assert.ok(branch.prob > 0 && branch.prob <= 1 + 1e-12, "分支概率必须落在 (0, 1]");
  }
  assert.equal(actual.dynamicSearched, actual.totalAssignments, "极限档应覆盖全部候选分配");
  assert.ok(actual.targets.every((t) => t.satisfied), "每个目标都必须保底达标");
});

test("four-equip planning: 3+ value targets in extreme effort use exact branch-and-bound (HTML parity)", () => {
  const { actual } = compareFourEquipPlans({
    activeTypeIds: ["atk", "elite", "ammo"],
    targets: [
      { type: "atk", count: 1, targetValue: 10 },
      { type: "elite", count: 1, targetValue: 20 },
      { type: "ammo", count: 1, targetValue: 20 },
    ],
    opts: { effort: "extreme", timeBudgetMs: 0 },
  });

  assert.equal(actual.ok, true, JSON.stringify(actual.errors));
  assert.equal(actual.strategy, "branch-bound", "3+ 数值目标极限档应走精确分支定界");
  assert.equal(actual.exact, true);
  assert.equal(actual.bnbTruncated, false);
  assert.ok(actual.totalAssignments > 0);
  assert.equal(actual.bnbSearched, actual.totalAssignments, "分支定界应完整搜索全部候选分配");
  assert.ok(actual.bnbNodes > 0, "应统计到分支定界搜索节点数");
  assert.equal(actual.dynamic, null, "分支定界路径不应返回动态联动结果块");
  assert.ok(actual.targets.every((t) => t.satisfied), "每个目标都必须保底达标");
});

test("four-equip planning: static mode in extreme effort uses exact branch-and-bound for 2 and 3+ targets (oracle + HTML parity)", () => {
  const origEngine = loadHtmlEngine();
  const extEngine = loadExtEngine();
  const cfg = buildFourEquipConfig(extEngine, ["atk", "elite", "ammo"]);
  const starts = [
    { slots: [{ type: "atk", tier: 10, locked: true }, { type: "elite", tier: 5, locked: false }, { type: null, tier: 1, locked: false }] },
    { slots: [{ type: "elite", tier: 10, locked: false }, { type: "ammo", tier: 5, locked: false }, { type: null, tier: 1, locked: false }] },
    { slots: [{ type: "def", tier: 5, locked: true }, { type: "atk", tier: 1, locked: false }, { type: null, tier: 1, locked: false }] },
    { slots: [{ type: null, tier: 1, locked: false }, { type: null, tier: 1, locked: false }, { type: null, tier: 1, locked: false }] },
  ];

  const usable = [1, 5, 10, 15];
  const bruteForce = (targets) => {
    const typeIdx = Object.fromEntries(cfg.types.map((t, i) => [t.id, i]));
    const vOf = (ti, tr) => Math.round(cfg.types[typeIdx[targets[ti].type]].values[tr - 1] * 100);
    const qOf = targets.map((tg) => Math.round(tg.targetValue * 100));
    const memo = new Map();
    const costOf = (a, list, tiers) => {
      if (!list.length) return 0;
      const k = a + "#" + list.map((t, i) => targets[t].type + ":" + tiers[i]).join(",");
      if (memo.has(k)) return memo.get(k);
      const reqs = list.map((t, i) => ({ cands: [targets[t].type], minTier: tiers[i] }));
      const r = extEngine.solveFast({ ...cfg, reqs }, starts[a], {});
      const c = r.ok ? r.vec[0] + r.vec[1] + r.vec[2] : Infinity;
      memo.set(k, c);
      return c;
    };
    const choices = targets.map((tg) => {
      const arr = [];
      for (let m = 1; m < 16; m++) {
        let cnt = 0;
        for (let b = 0; b < 4; b++) if (m & (1 << b)) cnt++;
        if (cnt === tg.count) arr.push(m);
      }
      return arr;
    });
    let best = Infinity;
    const masks = [];
    const loads = [0, 0, 0, 0];
    const recAsg = (ti) => {
      if (ti === targets.length) {
        const per = [[], [], [], []];
        for (let t = 0; t < targets.length; t++) for (let a = 0; a < 4; a++) if (masks[t] & (1 << a)) per[a].push(t);
        const sums = new Array(targets.length).fill(0);
        const recItem = (a, acc) => {
          if (a === 4) {
            for (let t = 0; t < targets.length; t++) if (sums[t] < qOf[t]) return;
            if (acc < best) best = acc;
            return;
          }
          const list = per[a];
          if (!list.length) { recItem(a + 1, acc); return; }
          const tiers = [];
          const recT = (idx) => {
            if (idx === list.length) {
              const c = costOf(a, list, tiers);
              if (!isFinite(c)) return;
              for (let j = 0; j < list.length; j++) sums[list[j]] += vOf(list[j], tiers[j]);
              recItem(a + 1, acc + c);
              for (let j = 0; j < list.length; j++) sums[list[j]] -= vOf(list[j], tiers[j]);
              return;
            }
            for (const tr of usable) { tiers.push(tr); recT(idx + 1); tiers.pop(); }
          };
          recT(0);
        };
        recItem(0, 0);
        return;
      }
      for (const m of choices[ti]) {
        let ok = true;
        for (let a = 0; a < 4; a++) if ((m & (1 << a)) && loads[a] + 1 > 3) ok = false;
        if (!ok) continue;
        masks.push(m);
        for (let a = 0; a < 4; a++) if (m & (1 << a)) loads[a]++;
        recAsg(ti + 1);
        for (let a = 0; a < 4; a++) if (m & (1 << a)) loads[a]--;
        masks.pop();
      }
    };
    recAsg(0);
    return best;
  };

  const cases = [
    {
      label: "2-target static extreme",
      targets: [
        { type: "atk", count: 2, targetValue: 22 },
        { type: "elite", count: 2, targetValue: 45 },
      ],
    },
    {
      label: "3-target static extreme",
      targets: [
        { type: "atk", count: 2, targetValue: 22 },
        { type: "elite", count: 2, targetValue: 45 },
        { type: "ammo", count: 1, targetValue: 65 },
      ],
    },
  ];

  for (const c of cases) {
    const expected = plainResult(origEngine.solveFourEquipments(
      structuredClone(cfg),
      structuredClone(starts),
      structuredClone(c.targets),
      { effort: "extreme", mode: "static" }
    ));
    const actual = plainResult(extEngine.solveFourEquipments(
      structuredClone(cfg),
      structuredClone(starts),
      structuredClone(c.targets),
      { effort: "extreme", mode: "static" }
    ));
    assert.deepEqual(actual, expected, `${c.label}: 双端结果必须逐字段一致`);
    assert.equal(actual.ok, true);
    assert.equal(actual.strategy, "branch-bound", `${c.label}: 极限档静态模式应走精确分支定界`);
    assert.equal(actual.exact, true);
    assert.equal(actual.approximate, false);
    assert.equal(actual.termination, "converged");
    assert.equal(actual.bnbTruncated, false);
    assert.equal(actual.bnbSearched, actual.totalAssignments);
    assert.equal(actual.dynamic, null);

    const oracle = bruteForce(c.targets);
    assert.ok(oracle > 0, `${c.label}: 预言机应为非平凡正成本`);
    assert.ok(
      Math.abs(actual.totals.stones - oracle) < 1e-12,
      `${c.label}: 精确分支定界 ${actual.totals.stones} 应与无剪枝暴力解 ${oracle} 一致`
    );
  }
});

test("four-equip planning: 2-target dynamic extreme supports unlimited timeBudgetMs and partial item coverage", () => {
  const { actual } = compareFourEquipPlans({
    activeTypeIds: ["atk", "elite", "ammo"],
    targets: [
      { type: "atk", count: 2, targetValue: 20 },
      { type: "elite", count: 2, targetValue: 45 },
      { type: "ammo", count: 1, targetValue: 0 },
    ],
    opts: { timeBudgetMs: 0, mode: "dynamic" },
  });

  assert.equal(actual.ok, true, JSON.stringify(actual.errors));
  assert.equal(actual.strategy, "dynamic-dp");
  assert.equal(actual.exact, true);
  assert.equal(actual.approximate, false);
  assert.equal(actual.termination, "converged");
  assert.equal(actual.dynamicTruncated, false);
  assert.equal(actual.dynamicSearched, actual.totalAssignments);
  assert.ok(actual.dynamic && actual.dynamic.dimensions === 2);
});
