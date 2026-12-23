/*!
 * NIKKE T10 装备洗词条 —— 精确期望计算引擎 v1.0
 * ---------------------------------------------------------------------------
 * 纯 JS，无 DOM 依赖，可在浏览器 / Node 中直接运行。
 *
 * 【模型概述】
 *   两个阶段：
 *     阶段一「变更效果」：重掷未锁定槽位的 种类 + 阶数。
 *     阶段二「变更数值」：保留种类，重掷未锁定槽位的阶数。
 *   状态 = (已锁定槽位集合 mask, 已锁定槽位的词条标签 labels)
 *     词条标签 = (种类 type, 档位 band)，band = 该种类"满足了几条最低阶数要求"。
 *     band 天然区分了"低阶暂存词条"与"已达标词条"。
 *
 *   阶段一是一个有限状态马尔可夫链：动作 = 本次洗练要额外锁定哪些槽位。
 *   由于锁定只增不减（解锁后重锁不会带来任何信息优势），状态图是 DAG，
 *   按 |mask| 降序即可一次求解，得到精确期望。
 *
 *   阶段二在"达标槽位一律锁定、未达标槽位解锁重掷"的假设下也是 DAG，
 *   逐层精确求和。该假设与游戏常规打法一致（不会主动重刷已达标的词条）。
 *
 *   所有概率均为解析枚举：
 *     槽位出现概率 × 词条种类不放回加权的联合概率 × 各槽位独立的阶数分布
 *   不使用蒙特卡洛近似。
 *
 * 【成本向量】统一 5 分量，便于任意线性组合：
 *   [0] 阶段一洗练石头  [1] 阶段二洗练石头  [2] 锁定石头
 *   [3] 阶段一洗练次数  [4] 阶段二洗练次数
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); }
  else { root.NIKKE_ENGINE = factory(); }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* =========================================================================
   * 0. 常量
   * ========================================================================= */
  var VERSION = '1.0.0';
  var TIER_MAX = 15;
  var ABSENT = 0;                 // 槽位没有出现词条
  var JUNK = 145;                 // 非目标种类的合并标签
  var INF = 1e15;
  var NC = 5;

  function lab(type, band) { return 1 + type * 16 + band; }
  function labType(l) { return Math.floor((l - 1) / 16); }
  function labBand(l) { return (l - 1) % 16; }

  /* =========================================================================
   * 1. 默认数据
   * ========================================================================= */
  var TYPE_DEFS = [
    { id: 'elite', name: '优越代码伤害', abbr: '优', weight: 10,
      values: [9.54, 10.94, 12.34, 13.75, 15.15, 16.55, 17.95, 19.35, 20.75, 22.15, 23.56, 24.96, 26.36, 27.76, 29.16] },
    { id: 'hit', name: '命中率', abbr: '命', weight: 12,
      values: [4.77, 5.47, 6.18, 6.88, 7.59, 8.29, 8.99, 9.70, 10.40, 11.11, 11.81, 12.51, 13.22, 13.92, 14.63] },
    { id: 'ammo', name: '最大装弹数', abbr: '弹', weight: 12,
      values: [27.84, 31.93, 36.05, 40.16, 44.28, 48.39, 52.50, 56.60, 60.71, 64.82, 68.93, 73.04, 77.15, 81.26, 85.37] },
    { id: 'atk', name: '攻击力', abbr: '攻', weight: 10,
      values: [4.77, 5.47, 6.18, 6.88, 7.59, 8.29, 8.99, 9.70, 10.40, 11.11, 11.81, 12.51, 13.22, 13.92, 14.63] },
    { id: 'chg', name: '蓄力伤害', abbr: '蓄', weight: 12,
      values: [4.77, 5.47, 6.18, 6.88, 7.59, 8.29, 8.99, 9.70, 10.40, 11.11, 11.81, 12.51, 13.22, 13.92, 14.63] },
    { id: 'spd', name: '蓄力速度', abbr: '速', weight: 12,
      values: [1.98, 2.28, 2.57, 2.86, 3.16, 3.45, 3.75, 4.04, 4.33, 4.63, 4.92, 5.22, 5.51, 5.80, 6.09] },
    { id: 'cdmg', name: '暴击伤害', abbr: '伤', weight: 10,
      values: [6.64, 7.62, 8.60, 9.58, 10.56, 11.54, 12.52, 13.50, 14.48, 15.46, 16.44, 17.42, 18.40, 19.38, 20.36] },
    { id: 'crit', name: '暴击率', abbr: '率', weight: 12,
      values: [2.30, 2.64, 2.98, 3.32, 3.66, 4.00, 4.34, 4.68, 5.02, 5.34, 5.70, 6.04, 6.38, 6.72, 7.07] },
    { id: 'def', name: '防御力', abbr: '防', weight: 10,
      values: [4.77, 5.47, 6.18, 6.88, 7.59, 8.29, 8.99, 9.70, 10.40, 11.11, 11.81, 12.51, 13.22, 13.92, 14.63] }
  ];
  var DEFAULT_TIER_PROBS = [12, 12, 12, 12, 12, 7, 7, 7, 7, 7, 1, 1, 1, 1, 1];
  var DEFAULT_SLOT_PROBS = [100, 50, 30];

  function defaultConfig() {
    return {
      types: TYPE_DEFS.map(function (t) {
        return { id: t.id, name: t.name, abbr: t.abbr, weight: t.weight, values: t.values.slice() };
      }),
      tierProbs: DEFAULT_TIER_PROBS.slice(),
      slotProbs: DEFAULT_SLOT_PROBS.slice(),
      costs: { base: 1, lock1: 2, lock2: 3, lock3: 4, extra: 1 },
      reqs: [
        { cands: ['atk'], minTier: 1 },
        { cands: ['elite'], minTier: 1 },
        { cands: ['ammo'], minTier: 1 }
      ]
    };
  }

  function defaultStart() {
    return { slots: [
      { type: null, tier: 1, locked: false },
      { type: null, tier: 1, locked: false },
      { type: null, tier: 1, locked: false }
    ] };
  }

  /* =========================================================================
   * 2. 工具
   * ========================================================================= */
  function num(x, d) {
    var v = (typeof x === 'number') ? x : parseFloat(x);
    if (!isFinite(v)) return (d === undefined ? 0 : d);
    return v;
  }
  function isBad(x) {
    if (x === '' || x === null || x === undefined) return true;
    var v = parseFloat(x);
    return !isFinite(v);
  }
  function pc(x) { var c = 0; while (x) { c += x & 1; x >>= 1; } return c; }
  function rnd(n, d) { var p = Math.pow(10, d); return Math.round(n * p) / p; }
  function v0() { return [0, 0, 0, 0, 0]; }
  function vadd(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3], a[4] + b[4]]; }
  function vmul(a, k) { return [a[0] * k, a[1] * k, a[2] * k, a[3] * k, a[4] * k]; }
  function addTo(a, b, k) {
    a[0] += b[0] * k; a[1] += b[1] * k; a[2] += b[2] * k; a[3] += b[3] * k; a[4] += b[4] * k;
    return a;
  }
  function tot(v) { return v[0] + v[1] + v[2]; }
  function isInf(v) { return !isFinite(tot(v)) || tot(v) >= INF / 2; }

  /* =========================================================================
   * 3. 参数校验
   * ========================================================================= */
  function validateConfig(cfg) {
    var errors = [];
    if (!cfg || !cfg.types || !cfg.reqs) { return ['配置对象不完整。']; }
    var i, j;

    // --- 词条权重 ---
    var wsum = 0, badW = false;
    for (i = 0; i < cfg.types.length; i++) {
      if (isBad(cfg.types[i].weight)) badW = true;
      var w = num(cfg.types[i].weight, 0);
      if (w < 0) badW = true;
      wsum += w;
    }
    if (cfg.types.length !== 9) errors.push('词条种类必须为 9 种（游戏中固定 9 种词条）。');
    if (badW) errors.push('词条种类权重存在空值或负数。');
    if (Math.abs(wsum - 100) > 1e-6) errors.push('词条种类权重合计必须为 100%，当前为 ' + rnd(wsum, 3) + '%。');

    // --- 阶数概率 ---
    var tsum = 0, badT = false;
    if (!cfg.tierProbs || cfg.tierProbs.length !== TIER_MAX) {
      errors.push('阶数概率表必须包含 1~15 阶共 15 个数值。');
    } else {
      for (i = 0; i < TIER_MAX; i++) {
        if (isBad(cfg.tierProbs[i])) badT = true;
        var p = num(cfg.tierProbs[i], 0);
        if (p < 0) badT = true;
        tsum += p;
      }
      if (badT) errors.push('阶数概率存在空值或负数。');
      if (Math.abs(tsum - 100) > 1e-6) errors.push('阶数概率合计必须为 100%，当前为 ' + rnd(tsum, 3) + '%。');
    }

    // --- 槽位概率 ---
    if (!cfg.slotProbs || cfg.slotProbs.length !== 3) {
      errors.push('槽位出现概率必须为 3 个数值。');
    } else {
      for (i = 0; i < 3; i++) {
        if (isBad(cfg.slotProbs[i])) { errors.push('第 ' + (i + 1) + ' 槽位出现概率为空值。'); continue; }
        var sp = num(cfg.slotProbs[i], 0);
        if (sp < 0 || sp > 100) errors.push('第 ' + (i + 1) + ' 槽位出现概率必须位于 0%~100% 之间。');
      }
    }

    // --- 成本 ---
    var c = cfg.costs || {};
    var ckeys = [['base', '单次基础洗练消耗'], ['lock1', '第 1 个锁定消耗'], ['lock2', '第 2 个锁定消耗'],
                 ['lock3', '第 3 个锁定消耗'], ['extra', '锁定后每次额外消耗']];
    for (i = 0; i < ckeys.length; i++) {
      if (isBad(c[ckeys[i][0]])) { errors.push('成本参数「' + ckeys[i][1] + '」不能为空。'); continue; }
      if (num(c[ckeys[i][0]], 0) < 0) errors.push('成本参数「' + ckeys[i][1] + '」不能为负数。');
    }
    if (num(c.lock3, 0) < num(c.lock2, 0) || num(c.lock2, 0) < num(c.lock1, 0)) {
      errors.push('锁定成本应满足：第 1 个锁 ≤ 第 2 个锁 ≤ 第 3 个锁。');
    }

    // --- 目标 ---
    var reqs = cfg.reqs || [];
    var nameOf = function (id) {
      for (var k = 0; k < cfg.types.length; k++) if (cfg.types[k].id === id) return cfg.types[k].name;
      return id;
    };
    if (reqs.length < 1) errors.push('请至少设置 1 个目标词条条件。');
    if (reqs.length > 3) errors.push('目标条件最多 3 项（装备仅有 3 个槽位）。');
    for (i = 0; i < reqs.length; i++) {
      var r = reqs[i];
      if (!r.cands || !r.cands.length) { errors.push('第 ' + (i + 1) + ' 项目标未选择任何候选词条。'); continue; }
      var mt = num(r.minTier, 0);
      if (isBad(r.minTier) || mt < 1 || mt > TIER_MAX || Math.floor(mt) !== mt) {
        errors.push('第 ' + (i + 1) + ' 项目标的最低阶数必须为 1~15 的整数。');
      }
      for (j = 0; j < r.cands.length; j++) {
        var ti = -1;
        for (var k2 = 0; k2 < cfg.types.length; k2++) if (cfg.types[k2].id === r.cands[j]) ti = k2;
        if (ti < 0) errors.push('第 ' + (i + 1) + ' 项目标包含未知词条。');
        else if (num(cfg.types[ti].weight, 0) <= 0) {
          errors.push('第 ' + (i + 1) + ' 项目标包含「' + cfg.types[ti].name + '」，但该词条权重为 0，永远无法洗出。');
        }
      }
      if (!isBad(r.minTier) && mt >= 1 && mt <= TIER_MAX) {
        var pg = 0;
        for (var q = mt - 1; q < TIER_MAX; q++) pg += num((cfg.tierProbs || [])[q], 0);
        if (pg <= 0) errors.push('第 ' + (i + 1) + ' 项目标要求 ≥' + mt + ' 阶，但该阶数区间概率为 0，永远无法达成。');
      }
    }

    // --- 目标可行性（互斥）---
    if (errors.length === 0) {
      var idx = function (id) {
        for (var k = 0; k < cfg.types.length; k++) if (cfg.types[k].id === id) return k;
        return -1;
      };
      var reqTypes = [];
      for (i = 0; i < reqs.length; i++) {
        var arr = [];
        for (j = 0; j < reqs[i].cands.length; j++) {
          var t2 = idx(reqs[i].cands[j]);
          if (t2 >= 0) arr.push(t2);
        }
        reqTypes.push(arr);
      }
      if (!canAssignDistinct(reqTypes, 0, {})) {
        errors.push('目标条件无法同时满足：同件装备的词条种类互斥，请检查是否重复要求了同一种词条。');
      }
      var strictMap = {};
      for (i = 0; i < reqTypes.length; i++) {
        if (reqTypes[i].length === 1) {
          var key = reqTypes[i][0];
          if (strictMap[key] !== undefined) {
            errors.push('「' + nameOf(reqs[strictMap[key]].cands[0]) + '」被第 ' + (strictMap[key] + 1) +
              ' 项与第 ' + (i + 1) + ' 项重复要求，但同名词条不可能同时出现在两个槽位。');
          }
          strictMap[key] = i;
        }
      }

      /* --- 数值（阶数）唯一性：**新规则下不再限制** ---
         游戏内同一件装备的 3 个槽位可以互相独立地同时达到 15 阶（「三黑 15 阶」合法）。
         词条种类依然互斥，但数值不再是「互不相同、不放回」，
         而是各未锁定槽位每一轮都各自按 tierProbs 独立、有放回地抽取 1~15 阶。
         因此这里不再有「N 条目标最多占用 N 个不同阶数」的约束 ——
         单件 2 条 / 3 条目标同时要求 ≥15 阶是完全可行的。 */
    }
    return errors;
  }

  function canAssignDistinct(reqTypes, ri, used) {
    if (ri >= reqTypes.length) return true;
    var arr = reqTypes[ri];
    for (var i = 0; i < arr.length; i++) {
      var t = arr[i];
      if (used[t]) continue;
      used[t] = 1;
      if (canAssignDistinct(reqTypes, ri + 1, used)) { used[t] = 0; return true; }
      used[t] = 0;
    }
    return false;
  }

  /* =========================================================================
   * 4. 模型构建
   * ========================================================================= */
  function createModel(cfg) {
    var types = cfg.types;
    var n = types.length;
    var weights = [], wsum = 0, i, j, t;
    for (i = 0; i < n; i++) { weights.push(num(types[i].weight, 0)); wsum += weights[i]; }

    var tierRaw = [], tsum = 0;
    for (i = 0; i < TIER_MAX; i++) { tierRaw.push(num(cfg.tierProbs[i], 0)); tsum += tierRaw[i]; }
    if (tsum <= 0) tsum = 1;
    var tp = tierRaw.map(function (p) { return p / tsum; });

    var slotP = cfg.slotProbs.map(function (p) { return Math.max(0, Math.min(1, num(p, 0) / 100)); });

    var reqs = [];
    for (i = 0; i < cfg.reqs.length; i++) {
      var r = cfg.reqs[i], cands = [], cs = {};
      for (j = 0; j < r.cands.length; j++) {
        for (t = 0; t < n; t++) if (types[t].id === r.cands[j]) { cands.push(t); cs[t] = 1; }
      }
      reqs.push({ cands: cands, candSet: cs, minTier: Math.round(num(r.minTier, 1)), index: i });
    }

    // 每种词条的阶数阈值集合 → 档位（band）
    var thrByType = [];
    for (t = 0; t < n; t++) thrByType.push([]);
    for (i = 0; i < reqs.length; i++) {
      for (j = 0; j < reqs[i].cands.length; j++) {
        t = reqs[i].cands[j];
        if (thrByType[t].indexOf(reqs[i].minTier) < 0) thrByType[t].push(reqs[i].minTier);
      }
    }

    var bandTable = [], bandProbs = [], bandCount = [], reqNeed = [], isTarget = [], targetTypes = [];
    for (t = 0; t < n; t++) {
      thrByType[t].sort(function (a, b) { return a - b; });
      var thr = thrByType[t];
      var bt = [], bp = [];
      for (i = 0; i < TIER_MAX; i++) {
        var tier = i + 1, band = 0;
        for (var k = 0; k < thr.length; k++) if (tier >= thr[k]) band++;
        bt.push(band);
      }
      for (i = 0; i <= thr.length; i++) bp.push(0);
      for (i = 0; i < TIER_MAX; i++) bp[bt[i]] += tp[i];
      bandTable.push(bt);
      bandProbs.push(bp);
      bandCount.push(thr.length + 1);
      isTarget.push(thr.length > 0);
      if (thr.length > 0) targetTypes.push(t);
      var needArr = [];
      for (i = 0; i < reqs.length; i++) needArr.push(0);
      reqNeed.push(needArr);
    }
    for (i = 0; i < reqs.length; i++) {
      for (j = 0; j < reqs[i].cands.length; j++) {
        t = reqs[i].cands[j];
        reqNeed[t][i] = thrByType[t].indexOf(reqs[i].minTier) + 1;
      }
    }

    var costs = {
      base: num(cfg.costs.base, 1),
      lock: [num(cfg.costs.lock1, 2), num(cfg.costs.lock2, 3), num(cfg.costs.lock3, 4)],
      extra: num(cfg.costs.extra, 1)
    };

    var labelList = [];
    for (t = 0; t < n; t++) {
      var ls = [];
      if (isTarget[t]) for (var b = 0; b < bandCount[t]; b++) ls.push(lab(t, b));
      labelList.push(ls);
    }

    return {
      n: n, types: types, weights: weights, wsum: wsum, tp: tp, slotP: slotP,
      reqs: reqs, nReqs: reqs.length, thrByType: thrByType,
      bandTable: bandTable, bandProbs: bandProbs, bandCount: bandCount,
      reqNeed: reqNeed, isTarget: isTarget, targetTypes: targetTypes,
      labelList: labelList, costs: costs,
      // 每次建模独立缓存，避免不同配置之间串味
      _branchCache: (typeof Map !== 'undefined') ? new Map() : null,
      _p2Cache: (typeof Map !== 'undefined') ? new Map() : null,
      name: function (t) { return (t >= 0 && t < n) ? types[t].name : '—'; },
      abbr: function (t) { return (t >= 0 && t < n) ? types[t].abbr : '—'; }
    };
  }

  function probGE(model, minTier) {
    var m = Math.max(1, Math.min(TIER_MAX, Math.round(minTier)));
    var s = 0;
    for (var i = m - 1; i < TIER_MAX; i++) s += model.tp[i];
    return s;
  }
  function tierProb(model, tier) {
    var k = Math.max(1, Math.min(TIER_MAX, Math.round(tier))) - 1;
    return model.tp[k];
  }
  function bandOfTier(model, t, tier) {
    var k = Math.max(1, Math.min(TIER_MAX, Math.round(tier))) - 1;
    return model.bandTable[t][k];
  }
  function isTargetLabel(model, l) {
    if (l === ABSENT) return false;
    var t = labType(l);
    return t >= 0 && t < model.n && model.isTarget[t];
  }
  function typeSatisfies(model, l, r) {
    if (l === ABSENT) return false;
    var t = labType(l);
    if (t < 0 || t >= model.n) return false;
    return model.reqNeed[t][r] > 0;
  }
  function bandSatisfies(model, l, r) {
    if (l === ABSENT) return false;
    var t = labType(l);
    if (t < 0 || t >= model.n) return false;
    var need = model.reqNeed[t][r];
    return need > 0 && labBand(l) >= need;
  }
  function maxBandLabel(model, t) { return lab(t, model.bandCount[t] - 1); }

  /* =========================================================================
   * 5. 单次「变更效果」的精确联合分布
   * ========================================================================= */
  var branchCache = (typeof Map !== 'undefined') ? new Map() : null;

  /**
   * 枚举一次「变更效果」后，未锁定槽位的全部可能结果。
   * @param model
   * @param unlocked 未锁定槽位下标数组（升序）
   * @param excludedMask 已被锁定占用的种类位掩码
   * @returns [{p, labels:[...]}]  labels 顺序与 unlocked 一致
   */
  function buildBranches(model, unlocked, excludedMask) {
    var n = model.n;
    var L = unlocked.length;
    if (L === 0) return [{ p: 1, labels: [] }];

    var branchCache = model._branchCache;
    var cacheKey = unlocked.join(',') + '|' + excludedMask;
    if (branchCache && branchCache.has(cacheKey)) return branchCache.get(cacheKey);

    var remW = 0, t;
    for (t = 0; t < n; t++) {
      if (excludedMask & (1 << t)) continue;
      if (model.weights[t] <= 0) continue;
      remW += model.weights[t];
    }

    var map = {}, out = [];
    var labels = [];

    function pushLeaf(p) {
      var key = 0, i;
      for (i = 0; i < L; i++) key = key * 200 + labels[i];
      if (map[key] === undefined) { map[key] = out.length; out.push({ p: 0, labels: labels.slice() }); }
      out[map[key]].p += p;
    }

    function rec(i, drawn, wLeft, p) {
      if (i === L) { pushLeaf(p); return; }
      var s = unlocked[i];
      var ap = model.slotP[s];
      if (ap < 1 - 1e-12) {
        labels.push(ABSENT);
        rec(i + 1, drawn, wLeft, p * (1 - ap));
        labels.pop();
      }
      if (ap <= 0 || wLeft <= 0) return;
      for (var k = 0; k < n; k++) {
        if (excludedMask & (1 << k)) continue;
        if (drawn & (1 << k)) continue;
        var w = model.weights[k];
        if (w <= 0) continue;
        var pType = ap * (w / wLeft);
        var nextW = wLeft - w;
        var bp = model.bandProbs[k];
        var tg = model.isTarget[k];
        for (var b = 0; b < bp.length; b++) {
          if (bp[b] <= 0) continue;
          labels.push(tg ? lab(k, b) : JUNK);
          rec(i + 1, drawn | (1 << k), nextW, p * pType * bp[b]);
          labels.pop();
        }
      }
    }

    if (remW <= 0) {
      var res0 = [{ p: 1, labels: [] }];
      for (var z = 0; z < L; z++) res0[0].labels.push(ABSENT);
      return res0;
    }
    rec(0, 0, remW, 1);
    out.sort(function (a, b) { return b.p - a.p; });

    // 合并极端小概率分支，防止数值噪声
    var merged = [];
    for (var i2 = 0; i2 < out.length; i2++) {
      if (out[i2].p < 1e-13) continue;
      merged.push(out[i2]);
    }
    if (!merged.length) merged = out.slice(0, 1);

    if (branchCache) branchCache.set(cacheKey, merged);
    return merged;
  }

  /* =========================================================================
   * 6. 目标 ↔ 槽位 的可行分配
   * ========================================================================= */
  function completeAssignments(model, view) {
    var R = model.nReqs;
    var res = [], assign = [], used = [false, false, false];
    function rec(r) {
      if (r === R) { res.push(assign.slice()); return; }
      for (var s = 0; s < 3; s++) {
        if (used[s]) continue;
        if (!typeSatisfies(model, view[s], r)) continue;
        used[s] = true;
        assign.push({ req: r, slot: s });
        rec(r + 1);
        assign.pop();
        used[s] = false;
      }
    }
    rec(0);
    return res;
  }

  /* 判断一个"锁定标签 + 可用空槽"的组合是否还有解 */
  function statePossible(model, lockedLabelsBySlot, mask, availSlots) {
    var R = model.nReqs;
    var usedSlot = [false, false, false];
    var usedType = {};
    var s, i;
    for (s = 0; s < 3; s++) {
      if (!(mask & (1 << s))) continue;
      var l = lockedLabelsBySlot[s];
      if (l === ABSENT) continue;
      usedType[labType(l)] = 1;
    }
    function rec(r) {
      if (r === R) return true;
      for (var s2 = 0; s2 < 3; s2++) {
        if (usedSlot[s2]) continue;
        var ll = lockedLabelsBySlot[s2];
        if (!(mask & (1 << s2)) && !(availSlots & (1 << s2))) continue;
        if (!typeSatisfies(model, ll, r)) continue;
        usedSlot[s2] = true;
        var ok = rec(r + 1);
        usedSlot[s2] = false;
        if (ok) return true;
      }
      for (var t = 0; t < model.n; t++) {
        if (usedType[t]) continue;
        if (!(model.reqNeed[t][r] > 0)) continue;
        if (model.weights[t] <= 0) continue;
        // 至少存在一个"未锁定槽位"能洗出该种类
        var can = false;
        for (var s3 = 0; s3 < 3; s3++) {
          if (mask & (1 << s3)) continue;
          if (!(availSlots & (1 << s3))) continue;
          if (model.slotP[s3] <= 0) continue;
          can = true;
        }
        if (!can) continue;
        usedType[t] = 1;
        var ok2 = rec(r + 1);
        usedType[t] = 0;
        if (ok2) return true;
      }
      return false;
    }
    return rec(0);
  }

  /* =========================================================================
   * 7. 阶段二：变更数值（保留 / 应用 二选一 · 精确动态规划）
   * -------------------------------------------------------------------------
   * 规则（按玩家确认的真实游戏规则）：每次「变更数值」会先给出新数值，玩家可以
   *      「保留当前」或「应用更改」。
   *      · 所以不锁定也能一直保留当前词条（拒绝即保留），只是要付洗练费；
   *      · 各未锁定槽位**各自独立、有放回**地按 tierProbs 抽 1~15 阶，
   *        同一件装备的 3 个槽位可以同时是 15 阶（「三黑 15 阶」合法），
   *        当前数值不占池子、不影响其它槽位的概率；
   *      · 只有新数值达标时才「应用」并锁定，此刻才付锁定费。
   * 状态：已达标槽位掩码 S（2^n 个）→ S 只增不减，
   *      按 |S| 从大到小一次逆推即得精确期望。
   * 成本：每次 = base + (已达标锁定数 + 额外锁定数) × extra；应用新达标时付锁定费。
   * ========================================================================= */
  function lockDeltaCost(model, fromCount, toCount) {
    var s = 0;
    for (var k = fromCount; k < toCount; k++) {
      s += model.costs.lock[Math.min(k, model.costs.lock.length - 1)];
    }
    return s;
  }

  /* --- 跨调用共享缓存（无损） -------------------------------------------------
     阶段二表的数值只取决于：阶数分布 tp、成本 costs、门槛元组 m、额外锁定数
     extraLocked。同一组参数下重复建表是纯计算浪费。
     新模型下各槽位独立抽样，表对 m 的顺序本来就不敏感，但键仍保持 assignment
     原序（m0,m1,m2），只做完全相同键的复用，避免任何隐式语义变化。 */
  var P2_SHARED = { map: {}, states: 0 };
  var P2_SHARED_STATES_MAX = 48000;      /* 状态数已降到 2^n，这里只是内存护栏 */

  /* 单件成本表（四件规划用）：跨调用复用的默认内存池；传 opts.sharedCache 时改用调用方的 */
  var ITEM_MEMO = { map: {}, count: 0 };
  var ITEM_MEMO_MAX = 24000;
  /* 四件规划「极限档分支定界」的单件门槛组合表（键含 cfg 签名 / 初始态签名 /
     目标种类 / 数值签名）：同参数下重复计算直接复用，省掉 15^3 次单件求解。
     按选项条数计上限，超限整体清空（与 ITEM_MEMO 同策略）。 */
  var BNB_OPT_MEMO = { map: {}, count: 0 };
  var BNB_OPT_MEMO_MAX = 120000;

  function clearEngineCaches() {
    P2_SHARED.map = {};
    P2_SHARED.states = 0;
    ITEM_MEMO.map = {};
    ITEM_MEMO.count = 0;
    BNB_OPT_MEMO.map = {};
    BNB_OPT_MEMO.count = 0;
  }

  function p2ModelSig(model) {
    if (model._p2sig) return model._p2sig;
    var s = '', i;
    for (i = 0; i < TIER_MAX; i++) s += (i ? ',' : '') + model.tp[i];
    s += '|' + model.costs.base + ',' + model.costs.lock.join(',') + ',' + model.costs.extra;
    model._p2sig = s;
    return s;
  }

  /* 单次「变更数值」的抽样：**新规则**下每个未锁定槽位各自独立、有放回地
     按 tierProbs 抽取 1~15 阶（三黑 15 阶合法），不再从「15 阶 − 当前数值」
     的不放回池子里抽，因此这里只需要每个槽位自己的达标概率 probGE(m)。 */

  /* 实际建表：构造函数与原实现逐行等价（只换成"预计算 + 扁平循环"的等价写法，
     浮点累加顺序与原来完全一致，因此结果零偏差） */
  function buildPhase2Core(model, m, extraLocked) {
    var n = m.length;
    var full = (1 << n) - 1;
    var i, k;

    function toll(kLocked) { return model.costs.base + (kLocked + extraLocked) * model.costs.extra; }
    /* 锁定费只依赖 (fromCount, toCount) 两个 0..n 的整数 → 预先把原函数算好的值存表。
       注意：这里仍然调用原 lockDeltaCost，保证加法顺序与数值完全一致。 */
    var LP = [], a, b;
    for (a = 0; a <= n; a++) {
      var row = [];
      for (b = 0; b <= n; b++) row.push(lockDeltaCost(model, a + extraLocked, b + extraLocked));
      LP.push(row);
    }
    function lockPay(fromCount, toCount) { return LP[fromCount][toCount]; }

    /* ---- 新规则：各未锁定槽位每一轮都独立、有放回地按 tierProbs 抽 1~15 阶 ----
       所以「某个槽位单轮就达标」的概率恒为 pg[i] = P(阶数 >= m[i])，
       与其它槽位、与当前数值池都无关。三黑 15 阶（同一件 3 条都 >=15 阶）合法。 */
    var pg = [];
    for (i = 0; i < n; i++) pg.push(probGE(model, m[i]));

    /* ---- 状态 = 已达标槽位掩码 S（2^n 个，n <= 3 → 最多 8 个）----
       旧模型要枚举「n 个互不相同的当前阶数」，状态数 O(15^n)；
       独立有放回抽样后当前阶数不再影响未来，状态坍缩到 O(2^n)，精确且极快。 */
    var nS = 1 << n;
    var C2 = new Float64Array(nS);    // 洗练石
    var CL = new Float64Array(nS);    // 锁定石
    var CR = new Float64Array(nS);    // 洗数值次数

    var states = [];
    for (i = 0; i < nS; i++) states.push({ S: i, mask: i, pc: pc(i), code: i, vals: null });
    states.sort(function (x, y) { return y.pc - x.pc; });

    function satOfVals(vals) {
      var s = 0;
      for (var k2 = 0; k2 < n; k2++) {
        var v = Math.round((vals && vals[k2]) || 0);
        if (v >= m[k2]) s |= (1 << k2);
      }
      return s;
    }

    /* ---- 逆推：按 |S| 从大到小（S 只增不减 → DAG）---- */
    for (var oi = 0; oi < states.length; oi++) {
      var S = states[oi].S;
      if (S === full) { C2[S] = 0; CL[S] = 0; CR[S] = 0; continue; }
      var pcS = pc(S);
      var rollCost = toll(pcS);
      var accC2 = 0, accCL = 0, accR = 0;
      var un = [], q2;
      for (i = 0; i < n; i++) if (!(S & (1 << i))) un.push(i);
      var uu = un.length;
      /* 本轮一个都没提升的概率（各槽位独立 → 直接连乘） */
      var pReject = 1;
      for (q2 = 0; q2 < uu; q2++) pReject *= (1 - pg[un[q2]]);
      /* 枚举「哪些未达标槽位在本轮达标」的所有非空子集 */
      var nComb = 1 << uu;
      for (var c = 1; c < nComb; c++) {
        var p = 1, S2 = S;
        for (q2 = 0; q2 < uu; q2++) {
          var bit = (c >> q2) & 1, ri = un[q2];
          p *= bit ? pg[ri] : (1 - pg[ri]);
          if (bit) S2 |= (1 << ri);
        }
        if (!(p > 0)) continue;
        var fee = (S2 === full) ? 0 : LP[pcS][pc(S2)];
        accC2 += p * C2[S2];
        accCL += p * (fee + CL[S2]);
        /* 洗数值次数：R = 1 + Σ p_c·R[S2]（本轮自环已由 den 归一化掉），
           这里不能再给每个分支多加一次 1，否则报出的次数会系统性偏高。 */
        accR += p * CR[S2];
      }
      var den = 1 - pReject;
      if (den <= 1e-12) { C2[S] = INF; CL[S] = INF; CR[S] = INF; continue; }
      C2[S] = (rollCost + accC2) / den;
      CL[S] = accCL / den;
      CR[S] = (1 + accR) / den;
    }

    var core = {
      n: n, full: full, m: m.slice(), extraLocked: extraLocked,
      q: m.map(function (mm) { return probGE(model, mm); }),
      toll: toll,
      lockPay: lockPay,
      states: states,
      /* 从「当前已达标掩码」出发的阶段二期望（已达标槽位按已锁定计）。
         第二个参数 vals 只为兼容旧调用签名，新模型不再需要当前阶数。 */
      get: function (S0, vals) {
        var S = (typeof S0 === 'number' && S0 >= 0) ? (S0 & full) : satOfVals(vals);
        if (S === full) return [0, 0, 0, 0, 0];
        if (!isFinite(C2[S]) || C2[S] >= INF / 2) return [INF, INF, INF, INF, INF];
        return [0, C2[S], CL[S], 0, CR[S]];
      },
      lockSetOf: function (S0) { return S0; },
      stop: function (S0) { return S0 === full; },
      /* 报告用：给定当前已达标掩码，返回逐槽单轮达标率与「本轮至少提升一个」的概率 */
      stats: function (S0, vals) {
        var S = (typeof S0 === 'number' && S0 >= 0) ? (S0 & full) : satOfVals(vals);
        var per = [], k6, pNone = 1;
        for (k6 = 0; k6 < n; k6++) {
          if (S & (1 << k6)) { per.push(0); continue; }
          per.push(pg[k6]);
          pNone *= (1 - pg[k6]);
        }
        return { q: per, probImprove: 1 - pNone, S: S };
      }
    };
    return core;
  }

  function buildPhase2(model, assignment, extraLocked) {
    var n = assignment.length;
    var i;
    var m = [];
    for (i = 0; i < n; i++) {
      m.push(Math.max(1, Math.min(15, Math.round(model.reqs[assignment[i].req].minTier))));
    }

    /* 1) 同一次求解内：按 slot:req 组合的最快命中 */
    var p2Cache = model._p2Cache;
    var key = assignment.map(function (a) { return a.slot + ':' + a.req; }).join(',') + '|' + extraLocked;
    if (p2Cache && p2Cache.has(key)) return p2Cache.get(key);

    /* 2) 跨调用：按「保序门槛 + extraLocked + tp/costs 签名」复用整张表 */
    var sharedKey = p2ModelSig(model) + '#' + m.join(',') + '|' + extraLocked;
    var core = P2_SHARED.map[sharedKey];
    if (!core) {
      core = buildPhase2Core(model, m, extraLocked);
      if (P2_SHARED.states + core.states.length > P2_SHARED_STATES_MAX) {
        P2_SHARED.map = {};
        P2_SHARED.states = 0;
      }
      P2_SHARED.map[sharedKey] = core;
      P2_SHARED.states += core.states.length;
    }

    /* 3) 每次返回带正确 assignment 的薄壳（其它字段是同一批对象，只读使用） */
    var tbl = { assignment: assignment };
    for (var kk in core) {
      if (kk === 'assignment') continue;
      tbl[kk] = core[kk];
    }
    if (p2Cache) p2Cache.set(key, tbl);
    return tbl;
  }

  /* 高斯消元：A 为 n*n 行主序，B 为 n*k，返回解 */
  function solveLinear(A, B, n, k) {
    var i, j, p, c;
    for (i = 0; i < n; i++) {
      var maxv = Math.abs(A[i * n + i]), piv = i;
      for (j = i + 1; j < n; j++) {
        if (Math.abs(A[j * n + i]) > maxv) { maxv = Math.abs(A[j * n + i]); piv = j; }
      }
      if (maxv < 1e-14) continue;
      if (piv !== i) {
        for (c = 0; c < n; c++) { var t1 = A[i * n + c]; A[i * n + c] = A[piv * n + c]; A[piv * n + c] = t1; }
        for (c = 0; c < k; c++) { var t2 = B[i * k + c]; B[i * k + c] = B[piv * k + c]; B[piv * k + c] = t2; }
      }
      var d = A[i * n + i];
      for (j = i + 1; j < n; j++) {
        var f = A[j * n + i] / d;
        if (f === 0) continue;
        for (c = i; c < n; c++) A[j * n + c] -= f * A[i * n + c];
        for (c = 0; c < k; c++) B[j * k + c] -= f * B[i * k + c];
      }
    }
    for (i = n - 1; i >= 0; i--) {
      var dd = A[i * n + i];
      for (c = 0; c < k; c++) {
        var sum = B[i * k + c];
        for (j = i + 1; j < n; j++) sum -= A[i * n + j] * B[j * k + c];
        B[i * k + c] = Math.abs(dd) < 1e-14 ? 0 : sum / dd;
      }
    }
    return B;
  }

  /* 标签 → 该槽位当前阶数的最小一致取值（band 是按「最低阶数要求」切的档）
     阶段一的标签只保留档位，这里取「恰好落进该档的最小阶数」作为代表值。 */
  function labelTier(model, l) {
    if (!l || l === ABSENT || l === JUNK) return 0;
    var t = labType(l), b = labBand(l);
    if (t < 0 || t >= model.n) return 0;
    var thr = model.thrByType[t];
    if (!thr || !thr.length) return 0;
    if (b <= 0) return 1;                       // 未达任何门槛 → 取该档下界
    return thr[Math.min(b, thr.length) - 1];
  }

  /* 把「目标槽位视图」转成一组当前数值（用于展示与模拟起点）：
     已达标的槽位取恰好达标的阶数，未达标的槽位取门槛以下的值。
     新模型下各槽位独立、有放回抽样，不再要求互不相同。 */
  function tiersFromView(model, a, view) {
    var n = a.length, out = [], i;
    for (i = 0; i < n; i++) {
      var req = model.reqs[a[i].req];
      var mt = Math.max(1, Math.min(15, Math.round(req.minTier)));
      var sat = bandSatisfies(model, view[a[i].slot], a[i].req);
      out.push(sat ? Math.max(mt, labelTier(model, view[a[i].slot]) || mt) : Math.max(1, mt - 1));
    }
    return out;
  }

  /* 由"当前视图 + 当前锁定"求阶段二最优成本向量 */
  function phase2Entry(model, view, mask, fixedMask) {
    var asg = completeAssignments(model, view);
    if (!asg.length) return null;
    var best = null, bestInfo = null;
    for (var ai = 0; ai < asg.length; ai++) {
      var a = asg[ai];
      var S = 0, L = 0, used = 0, i;
      var vals = [0, 0, 0];
      for (i = 0; i < a.length; i++) {
        used |= (1 << a[i].slot);
        if (bandSatisfies(model, view[a[i].slot], a[i].req)) S |= (1 << i);
        if (mask & (1 << a[i].slot)) L |= (1 << i);
        vals[i] = labelTier(model, view[a[i].slot]);
      }
      L = L & S;   // 未达标却被锁定的槽位：免费解锁
      var extraLocked = 0;
      for (var s = 0; s < 3; s++) {
        if (fixedMask & (1 << s)) extraLocked++;
        else if ((mask & (1 << s)) && !(used & (1 << s))) extraLocked++;
      }
      var tbl = buildPhase2(model, a, extraLocked);
      var valsT = tiersFromView(model, a, view);
      var v = tbl.get(S, valsT);
      if (isInf(v)) continue;
      /* 阶段二要求「达标即锁定」：把当前已达标但还没锁的槽位补锁上 */
      var pay = (S === (1 << tbl.n) - 1) ? 0 : lockDeltaCost(model, pc(L) + extraLocked, pc(S) + extraLocked);
      v = [v[0], v[1], v[2] + pay, v[3], v[4]];
      if (best === null || tot(v) < tot(best)) {
        best = v;
        bestInfo = { tbl: tbl, S: S, L: L, asg: a, extraLocked: extraLocked, vals: vals, pay: pay };
      }
    }
    if (best && bestInfo) best._info = bestInfo;
    return best;
  }

  /* =========================================================================
   * 8. 阶段一：有限状态马尔可夫决策过程（DAG）
   * ========================================================================= */
  function keyOf(mask, labels) {
    var k = mask;
    for (var i = 0; i < labels.length; i++) k = k * 200 + labels[i];
    return k;
  }
  function labelsAt(mask, view) {
    var out = [];
    for (var s = 0; s < 3; s++) if (mask & (1 << s)) out.push(view[s]);
    return out;
  }
  function asView(mask, labels) {
    var view = [ABSENT, ABSENT, ABSENT], li = 0;
    for (var s = 0; s < 3; s++) if (mask & (1 << s)) view[s] = labels[li++];
    return view;
  }

  function createPhase1(model, fixedMask, fixedLabels, baseMask, baseLabels) {
    var fixedCount = pc(fixedMask);
    var maxLock = 3;                    // 理论上最多锁 3 个；实际由"可洗槽位≥1"约束
    baseMask = baseMask || 0;           // 玩家进入本阶段时已经锁住的槽位（不会被重洗）
    baseLabels = baseLabels || [];
    var states = [];
    var byKey = {};

    // 生成所有 mask：必须包含 baseMask（玩家的锁定是既定事实，不可被"清空"）
    var masks = [];
    for (var m = 0; m < 8; m++) {
      if (m & fixedMask) continue;
      if ((m & baseMask) !== baseMask) continue;           // 已锁定的槽位必须保持锁定
      var freeCnt = pc(m) + fixedCount;
      if (freeCnt > maxLock) continue;
      if (3 - freeCnt < 1) continue;                       // 至少要留 1 个可洗槽位
      masks.push(m);
    }
    masks.sort(function (a, b) { return pc(a) - pc(b); });

    masks.forEach(function (mask) {
      var slots = [], unlocked = [];
      for (var s = 0; s < 3; s++) {
        if (mask & (1 << s)) slots.push(s);
        else if (!(fixedMask & (1 << s))) unlocked.push(s);
      }
      // 玩家已有的锁定词条必须先占用组合位置，否则会与真实状态不一致
      var baseSlots = [];
      for (var bs = 0; bs < 3; bs++) if (baseMask & (1 << bs)) baseSlots.push(bs);
      var excl = 0;
      for (var s2 = 0; s2 < 3; s2++) if (fixedMask & (1 << s2)) excl |= (1 << labType(fixedLabels[s2]));

      // 枚举锁定的词条标签组合（种类互斥、升序）
      var combos = [];
      (function rec(i, acc, usedType) {
        if (i === slots.length) { combos.push(acc.slice()); return; }
        var thisSlot = slots[i];
        var bIdx = baseSlots.indexOf(thisSlot);
        if (bIdx >= 0) {                       // 该槽位是玩家已锁定的 → 标签固定
          acc.push(baseLabels[bIdx]);
          rec(i + 1, acc, usedType);
          acc.pop();
          return;
        }
        for (var ti = 0; ti < model.targetTypes.length; ti++) {
          var t = model.targetTypes[ti];
          if (usedType[t]) continue;
          usedType[t] = 1;
          var ls = model.labelList[t];
          for (var bi = 0; bi < ls.length; bi++) {
            acc.push(ls[bi]);
            rec(i + 1, acc, usedType);
            acc.pop();
          }
          usedType[t] = 0;
        }
      })(0, [], {});
      if (slots.length === 0) combos = [[]];

      var availMask = 0;
      for (var s3 = 0; s3 < 3; s3++) {
        if (mask & (1 << s3)) continue;
        if (fixedMask & (1 << s3)) continue;
        availMask |= (1 << s3);
      }

      combos.forEach(function (labels) {
        var key = keyOf(mask, labels);
        if (byKey[key]) return;
        // 排除集合 = 该状态真正锁定的种类 + 永久锁定的非目标种类
        var exclState = excl;
        for (var j = 0; j < labels.length; j++) exclState |= (1 << labType(labels[j]));
        var branches = buildBranches(model, unlocked, exclState);
        var st = {
          key: key, mask: mask, labels: labels, unlocked: unlocked,
          excl: exclState,
          branches: branches,
          acts: new Int32Array(branches.length).fill(mask),
          feasible: statePossible(model, asView(mask, labels), mask, availMask)
        };
        byKey[key] = st;
        states.push(st);
      });
    });

    // 按 |mask| 降序 → 拓扑序
    states.sort(function (a, b) {
      var d = pc(b.mask) - pc(a.mask);
      return d !== 0 ? d : (a.key - b.key);
    });

    var api = {
      states: states, fixedMask: fixedMask, fixedLabels: fixedLabels,
      fixedCount: fixedCount, maxLock: maxLock, model: model,
      stateOf: function (mask, labels) { return byKey[keyOf(mask, labels)] || null; },
      toll: function (mask) { return model.costs.base + (pc(mask) + fixedCount) * model.costs.extra; },
      lockDelta: function (from, to) {
        var c1 = pc(from) + fixedCount, c2 = pc(to) + fixedCount;
        var s = 0;
        for (var k = c1; k < c2; k++) s += model.costs.lock[Math.min(k, model.costs.lock.length - 1)];
        return s;
      },
      candidates: function (mask, view) {
        var res = [mask];
        var lockedNow = pc(mask) + fixedCount;
        if (lockedNow >= maxLock) return res;
        if (3 - lockedNow < 2) return res;      // 锁满 3 个就没法洗了
        var cs = [];
        for (var s = 0; s < 3; s++) {
          if (mask & (1 << s)) continue;
          if (fixedMask & (1 << s)) continue;
          if (!isTargetLabel(model, view[s])) continue;
          cs.push(s);
        }
        for (var a = 0; a < cs.length; a++) {
          res.push(mask | (1 << cs[a]));
          for (var b = a + 1; b < cs.length; b++) {
            if (lockedNow + 2 > 3 - 1) continue;   // 保证仍留 1 个可洗槽位
            res.push(mask | (1 << cs[a]) | (1 << cs[b]));
          }
        }
        return res;
      }
    };
    return api;
  }

  /* 给定状态，用当前动作策略求值 */
  function evalPolicy(p1, W, actOf) {
    var model = p1.model;
    var list = p1.states;
    for (var i = 0; i < list.length; i++) {
      var st = list[i];
      if (!st.feasible) { W[st.key] = [INF, INF, INF, INF, INF]; continue; }
      var acc = v0(), pSelf = 0, bad = false;
      for (var bi = 0; bi < st.branches.length; bi++) {
        var br = st.branches[bi];
        var view = asView(st.mask, st.labels);
        var ui = 0;
        for (var s = 0; s < 3; s++) {
          if (st.mask & (1 << s)) continue;
          if (p1.fixedMask & (1 << s)) continue;
          view[s] = br.labels[ui++];
        }
        var act = actOf(st, bi, view);
        if (act < 0) {
          var p2 = phase2Entry(model, view, st.mask, p1.fixedMask);
          if (p2 === null) { bad = true; break; }
          addTo(acc, [0, p2[1], p2[2], 0, p2[4]], br.p);
          continue;
        }
        if (act === st.mask) { pSelf += br.p; continue; }
        var nxt = p1.stateOf(act, labelsAt(act, view));
        if (!nxt || !nxt.feasible) { bad = true; break; }
        var v = vadd(W[nxt.key], [0, 0, p1.lockDelta(st.mask, act), 0, 0]);
        addTo(acc, v, br.p);
      }
      if (bad) { W[st.key] = [INF, INF, INF, INF, INF]; continue; }
      if (pSelf >= 1 - 1e-14) { W[st.key] = [INF, INF, INF, INF, INF]; continue; }
      var base = [p1.toll(st.mask), 0, 0, 1, 0];
      var out = v0();
      for (var c = 0; c < NC; c++) out[c] = (base[c] + acc[c]) / (1 - pSelf);
      W[st.key] = out;
    }
  }

  /* 策略改进 */
  function improvePolicy(p1, W) {
    var model = p1.model;
    var list = p1.states, changed = false;
    for (var i = 0; i < list.length; i++) {
      var st = list[i];
      if (!st.feasible) continue;
      for (var bi = 0; bi < st.branches.length; bi++) {
        var br = st.branches[bi];
        var view = asView(st.mask, st.labels);
        var ui = 0;
        for (var s = 0; s < 3; s++) {
          if (st.mask & (1 << s)) continue;
          if (p1.fixedMask & (1 << s)) continue;
          view[s] = br.labels[ui++];
        }
        var bestAct = st.acts[bi], bestCost = Infinity;
        // 选项 1：直接进入阶段二
        var p2 = phase2Entry(model, view, st.mask, p1.fixedMask);
        if (p2 !== null) { bestCost = tot([0, p2[1], p2[2], 0, p2[4]]); bestAct = -1; }
        // 选项 2：继续洗种类
        var cands = p1.candidates(st.mask, view);
        for (var ci = 0; ci < cands.length; ci++) {
          var act = cands[ci];
          if (act === st.mask) {
            var w0 = W[st.key];
            if (!isInf(w0) && tot(w0) < bestCost) { bestCost = tot(w0); bestAct = act; }
          } else {
            var nxt = p1.stateOf(act, labelsAt(act, view));
            if (!nxt || !nxt.feasible) continue;
            var wv = W[nxt.key];
            if (isInf(wv)) continue;
            var c1 = tot(wv) + p1.lockDelta(st.mask, act);
            if (c1 < bestCost) { bestCost = c1; bestAct = act; }
          }
        }
        if (bestAct !== st.acts[bi]) { st.acts[bi] = bestAct; changed = true; }
      }
    }
    return changed;
  }

  function runPolicyIteration(p1) {
    var W = {};
    for (var it = 0; it < 200; it++) {
      evalPolicy(p1, W, function (st, bi) { return st.acts[bi]; });
      if (!improvePolicy(p1, W)) break;
    }
    evalPolicy(p1, W, function (st, bi) { return st.acts[bi]; });
    return W;
  }

  /* 给定手动策略，仅求值 */
  function runManualPolicy(p1, policyFn) {
    var W = {};
    var acts = {};
    p1.states.forEach(function (st) {
      acts[st.key] = new Int32Array(st.branches.length);
      for (var bi = 0; bi < st.branches.length; bi++) {
        var view = asView(st.mask, st.labels);
        var ui = 0;
        for (var s = 0; s < 3; s++) {
          if (st.mask & (1 << s)) continue;
          if (p1.fixedMask & (1 << s)) continue;
          view[s] = st.branches[bi].labels[ui++];
        }
        acts[st.key][bi] = policyFn(st, view);
      }
    });
    evalPolicy(p1, W, function (st, bi) { return acts[st.key][bi]; });
    return { W: W, acts: acts };
  }

  /* 任意 (mask, view) 的最优决策（用于行动指南） */
  function makeDecider(p1, W) {
    var model = p1.model;
    return function (mask, view, extraVec) {
      var p2 = phase2Entry(model, view, mask, p1.fixedMask);
      var best = null;
      if (p2 !== null) best = { act: -1, vec: [0, p2[1], p2[2], 0, p2[4]] };
      var cands = p1.candidates(mask, view);
      for (var i = 0; i < cands.length; i++) {
        var act = cands[i];
        var vec;
        if (act === mask) {
          var w0 = W[keyOf(mask, labelsAt(mask, view))];
          if (!w0 || isInf(w0)) continue;
          vec = w0;
        } else {
          var nxt = p1.stateOf(act, labelsAt(act, view));
          if (!nxt || !nxt.feasible) continue;
          var wv = W[nxt.key];
          if (isInf(wv)) continue;
          vec = vadd(wv, [0, 0, p1.lockDelta(mask, act), 0, 0]);
        }
        if (!best || tot(vec) < tot(best.vec)) best = { act: act, vec: vec };
      }
      return best;
    };
  }

  /* =========================================================================
   * 9. 主求解入口
   * ========================================================================= */
  function solve(cfg, start, opts) { return solveInternal(cfg, start, opts, false); }

  /* 内部快速评估入口：跳过展示层（buildGuide / singleRollStats / 阶段二报告），
     成本数值与 solve() 完全一致 —— 四件规划内部大量调用，必须零精度损失。 */
  function solveFast(cfg, start, opts) { return solveInternal(cfg, start, opts, true); }

  function solveInternal(cfg, start, opts, fast) {
    opts = opts || {};
    var errors = validateConfig(cfg);
    if (errors.length) return { ok: false, errors: errors };

    var t0 = now();
    var model = createModel(cfg);

    start = start || defaultStart();
    var i, s;

    /* ---- 解析初始状态 ---- */
    var inLabels = [ABSENT, ABSENT, ABSENT];
    var inLocked = 0;
    var seen = {};
    for (i = 0; i < 3; i++) {
      var sl = (start.slots && start.slots[i]) || { type: null, tier: 1, locked: false };
      if (!sl.type) continue;
      var ti = -1;
      for (var k = 0; k < model.n; k++) if (model.types[k].id === sl.type) ti = k;
      if (ti < 0) { errors.push('第 ' + (i + 1) + ' 槽位词条无效。'); continue; }
      if (seen[ti] !== undefined) {
        errors.push('第 ' + (i + 1) + ' 槽位与第 ' + (seen[ti] + 1) + ' 槽位设置了相同词条「' +
          model.types[ti].name + '」，游戏中不可能同时存在。');
      }
      seen[ti] = i;
      var tier = Math.max(1, Math.min(TIER_MAX, Math.round(num(sl.tier, 1))));
      inLabels[i] = lab(ti, bandOfTier(model, ti, tier));
      if (sl.locked) inLocked |= (1 << i);
    }
    if (errors.length) return { ok: false, errors: errors };

    /* 初始视图 = 玩家当前真实的三个槽位。
       ⚠ 未锁定的词条同样是「已有的词条」：
          「变更效果」会把未锁定槽位重掷，但「变更数值」只重掷阶数、保留种类，
          所以「种类是否齐备」必须按真实视图判断 —— 否则会出现
          "种类已经齐备、只差阶数，却建议继续洗种类" 的错误结论。
       唯一例外：已锁定 + 非目标词条的槽位视为「永久占用」，不参与任何目标。 */
    var fixedMask = 0, fixedLabels = [ABSENT, ABSENT, ABSENT];
    var dynMask = 0;
    var effectiveLabels = [ABSENT, ABSENT, ABSENT];   // 真正参与求解的初始视图
    for (i = 0; i < 3; i++) {
      if (inLabels[i] === ABSENT) continue;
      effectiveLabels[i] = inLabels[i];
      if (!isTargetLabel(model, inLabels[i])) {
        if (inLocked & (1 << i)) { fixedMask |= (1 << i); fixedLabels[i] = inLabels[i]; }
        continue;
      }
      if (inLocked & (1 << i)) dynMask |= (1 << i);
    }
    var availForReqs = 3 - pc(fixedMask);
    if (model.nReqs > availForReqs) {
      return { ok: false, errors: ['目标条件有 ' + model.nReqs + ' 项，但当前只有 ' + availForReqs +
        ' 个可用槽位（存在已锁定的非目标词条），无法同时满足。'] };
    }

    var p1 = createPhase1(model, fixedMask, fixedLabels, inLocked & dynMask, (function () {
      var arr = [];
      for (var k2 = 0; k2 < 3; k2++) if ((inLocked & dynMask) & (1 << k2)) arr.push(effectiveLabels[k2]);
      return arr;
    })());
    var W = (opts.manual && opts.manual.enabled) ? runManualPolicyFixed(p1, opts.manual) : runPolicyIteration(p1);
    if (opts.manual && opts.manual.enabled) W = W.W;

    var decide = makeDecider(p1, W);

    /* ---- 起始决策：枚举所有可行的"起点锁定组合"方案 ----
       方案空间 = {起点锁哪几个槽}：
         · 视图固定为玩家当前的三个槽位（锁定与否都真实存在）
         · 锁定只影响「变更效果」是否重掷该槽，以及锁定费
       约束：至少要留 1 个未锁定槽位（否则点不了「变更效果」），
             除非三个槽位此刻已经全部达标（0 消耗终态）。 */
    var startViewAll = effectiveLabels.slice();
    var bestStart = null;
    var startOptions = [];

    /* 参与枚举的槽位：非永久锁定（非目标词条锁定）的槽位 */
    var candSlots = [];
    for (i = 0; i < 3; i++) {
      if (fixedMask & (1 << i)) continue;
      candSlots.push(i);
    }

    /* 起始视图与"锁哪几个"无关：当前词条都在场 */
    var startViewFull = (function () {
      var v = [ABSENT, ABSENT, ABSENT];
      for (var k = 0; k < 3; k++) {
        if (fixedMask & (1 << k)) { v[k] = fixedLabels[k]; continue; }
        v[k] = startViewAll[k];
      }
      return v;
    })();

    function viewOfKeep() {
      return startViewFull.slice();
    }

    /* 枚举 keepMask 的所有组合（起手锁哪几个槽，然后直接开洗或进阶段二） */
    var curDynLocked = inLocked & ~fixedMask;
    for (var bi = 0; bi < (1 << candSlots.length); bi++) {
      var keepMask = 0;
      for (var j = 0; j < candSlots.length; j++) if (bi & (1 << j)) keepMask |= (1 << candSlots[j]);
      var allSlotsLocked = (pc(keepMask) + pc(fixedMask) >= 3);
      var viewForState = viewOfKeep();
      var initLockSlots = keepMask & ~curDynLocked;
      var keptCount = pc(curDynLocked & keepMask) + pc(fixedMask);
      var targetCount = pc(keepMask) + pc(fixedMask);
      var initLockCost = lockDeltaCost(model, keptCount, targetCount);

      var bestOptDec = null;
      // 动作 A：种类已齐备时直接进入阶段二（洗数值）
      var p2Opt = phase2Entry(model, viewForState, keepMask, fixedMask);
      if (p2Opt !== null) {
        var p2Vec = vadd([0, p2Opt[1], p2Opt[2], 0, p2Opt[4]], [0, 0, initLockCost, 0, 0]);
        bestOptDec = { act: -1, vec: p2Vec };
      }
      // 动作 B：以 keepMask 作为锁定状态立即进入阶段一洗种类
      if (!allSlotsLocked) {
        var stKeep = p1.stateOf(keepMask, labelsAt(keepMask, viewForState));
        if (stKeep && stKeep.feasible && W[stKeep.key] && !isInf(W[stKeep.key])) {
          var p1Vec = vadd(W[stKeep.key], [0, 0, initLockCost, 0, 0]);
          if (!bestOptDec || tot(p1Vec) < tot(bestOptDec.vec)) {
            bestOptDec = { act: keepMask, vec: p1Vec };
          }
        }
      }
      if (!bestOptDec) continue;
      if (allSlotsLocked && tot(bestOptDec.vec) > 1e-9) continue;   // 全锁却还没达标 → 进不了洗练，丢弃
      var keepLabels = [];
      for (var kl = 0; kl < 3; kl++) if (keepMask & (1 << kl)) keepLabels.push(viewForState[kl]);
      var opt = {
        keepMask: keepMask,
        keepLabels: keepLabels,
        keepView: viewForState,
        act: bestOptDec.act,
        vec: bestOptDec.vec,
        cost: tot(bestOptDec.vec),
        unlockSlots: (function () {
          var arr = [];
          for (var u = 0; u < 3; u++) {
            if ((inLocked & (1 << u)) && !(keepMask & (1 << u))) arr.push(u);
          }
          return arr;
        })(),
        initLockSlots: initLockSlots,
        initLockCost: initLockCost,
        newlyLocked: bestOptDec.act >= 0 ? (bestOptDec.act & ~curDynLocked) : 0,
        locksCount: targetCount
      };
      startOptions.push(opt);
      if (!bestStart || opt.cost < bestStart.cost - 1e-9 ||
          (Math.abs(opt.cost - bestStart.cost) <= 1e-9 && opt.initLockCost < bestStart.initLockCost)) {
        bestStart = opt;
      }
    }
    if (!bestStart) {
      /* 三个槽位都被锁死时没有任何可洗槽位：这不是"目标无法达成"，而是需要先解锁 */
      if (pc(inLocked) >= 3) {
        return { ok: false, errors: ['三个槽位都已锁定，没有可洗槽位：请至少解锁一个槽位（解锁免费）后再计算。'] };
      }
      return { ok: false, errors: ['当前初始状态下无法达成目标：请检查槽位是否全部被锁定，或目标词条是否可用。'] };
    }

    /* ---- 单次洗练统计 ---- */
    var single = fast ? null : singleRollStats(model, effectiveLabels, inLocked, fixedMask);

    /* ---- 结果 ---- */
    var res = {
      ok: true,
      version: VERSION,
      model: model,
      startLabels: effectiveLabels,      // 参与求解的视图
      inputLabels: inLabels,             // 用户在界面里填写的原始词条
      startLocked: inLocked,
      fixedMask: fixedMask,
      fixedLabels: fixedLabels,
      p1Only: bestStart.act === -1,
      totals: vecTotals(bestStart.vec, model),
      vec: bestStart.vec,
      startOptions: startOptions,
      chosenStart: bestStart,
      single: single,
      elapsedMs: now() - t0,
      states: p1.states.length
    };

    if (!fast) {
      res.guide = buildGuide(model, p1, W, decide, bestStart, startViewAll, fixedMask, fixedLabels, inLocked);
      res.phase2 = buildPhase2Report(model);
    }
    res.elapsedMs = now() - t0;
    res._p1 = p1;
    res._W = W;
    res._decide = decide;
    return res;
  }

  function runManualPolicyFixed(p1, manual) {
    return runManualPolicy(p1, makeManualPolicy(p1, manual));
  }

  function makeManualPolicy(p1, manual) {
    var model = p1.model;
    var order = manual.slotPriority || [2, 1, 0];
    var maxLock = Math.max(0, Math.min(2, Math.round(num(manual.maxLocks, 2))));
    var minBand = Math.max(0, Math.round(num(manual.minBand, 0)));
    return function (st, view) {
      if (manual.enterPhase2 !== false && completeAssignments(model, view).length) return -1;
      var cands = [];
      for (var s = 0; s < 3; s++) {
        if (st.mask & (1 << s)) continue;
        if (p1.fixedMask & (1 << s)) continue;
        var l = view[s];
        if (!isTargetLabel(model, l)) continue;
        if (labBand(l) < minBand) continue;
        cands.push(s);
      }
      cands.sort(function (a, b) { return order.indexOf(a) - order.indexOf(b); });
      var mask = st.mask;
      var cnt = pc(mask) + p1.fixedCount;
      for (var i = 0; i < cands.length && cnt < maxLock; i++) {
        mask |= (1 << cands[i]);
        cnt++;
      }
      if (mask !== st.mask) {
        var nxt = p1.stateOf(mask, labelsAt(mask, view));
        if (!nxt || !nxt.feasible) return st.mask;
      }
      return mask;
    };
  }

  function vecTotals(v, model) {
    return {
      stones: v[0] + v[1] + v[2],
      phase1Stones: v[0],
      phase2Stones: v[1],
      lockStones: v[2],
      phase1Rolls: v[3],
      phase2Rolls: v[4],
      totalRolls: v[3] + v[4],
      raw: v
    };
  }

  /* 非目标词条：统一用 JUNK 表示（与求解器内部一致） */
  function JUNK_OR_UNKNOWN(model, typeIdx) {
    return JUNK;
  }

  function now() {
    if (typeof performance !== 'undefined' && performance.now) return performance.now();
    return Date.now();
  }

  /* =========================================================================
   * 10. 单次洗练统计
   * ========================================================================= */
  function singleRollStats(model, labels, lockedMask, fixedMask) {
    var unlocked = [], excl = 0, s;
    for (s = 0; s < 3; s++) {
      if (lockedMask & (1 << s)) excl |= (1 << labType(labels[s]));
      else unlocked.push(s);
    }
    // 非目标锁定槽也要排除（labelType 有效时）
    for (s = 0; s < 3; s++) {
      if ((fixedMask & (1 << s)) && labels[s] !== ABSENT) excl |= (1 << labType(labels[s]));
    }
    var branches = buildBranches(model, unlocked, excl);
    var pTypes = 0, pAll = 0;
    for (var bi = 0; bi < branches.length; bi++) {
      var br = branches[bi], view = labels.slice(), ui = 0;
      for (s = 0; s < 3; s++) {
        if (lockedMask & (1 << s)) continue;
        view[s] = br.labels[ui++];
      }
      var asg = completeAssignments(model, view);
      if (!asg.length) continue;
      pTypes += br.p;
      var done = false;
      for (var ai = 0; ai < asg.length && !done; ai++) {
        var ok = true;
        for (var k2 = 0; k2 < asg[ai].length; k2++) {
          if (!bandSatisfies(model, view[asg[ai][k2].slot], asg[ai][k2].req)) { ok = false; break; }
        }
        if (ok) done = true;
      }
      if (done) pAll += br.p;
    }
    return {
      pTypes: pTypes, pAll: pAll,
      rollCost: model.costs.base + pc(lockedMask) * model.costs.extra,
      unlocked: unlocked
    };
  }

  /* =========================================================================
   * 11. 行动指南
   * ========================================================================= */
  function describeMask(mask, model) {
    var out = [];
    for (var s = 0; s < 3; s++) if (mask & (1 << s)) out.push('第' + (s + 1) + '槽');
    return out.length ? out.join(' + ') : '无锁定';
  }
  function labelName(model, l) {
    if (l === ABSENT) return '空';
    if (l === JUNK) return '非目标词条';
    var t = labType(l);
    if (t < 0 || t >= model.n) return '非目标词条';
    return model.types[t].name;
  }
  function bandDesc(model, l) {
    if (l === ABSENT || l === JUNK) return '';
    var t = labType(l), b = labBand(l);
    var thr = model.thrByType[t];
    if (!thr.length) return '';
    if (b === 0) return '未达 ≥' + thr[0] + '阶';
    return '≥' + thr[b - 1] + '阶' + (b < thr.length ? '(未达≥' + thr[b] + '阶)' : '(达标)');
  }

  function buildGuide(model, p1, W, decide, bestStart, startView, fixedMask, fixedLabels, inLocked) {
    var guide = { start: null, levels: [], phase2: null };
    var s, s2, li, fs;
    W_REF = W;

    /* ---------- 起步 ---------- */
    var initLockSlots = bestStart.initLockSlots || 0;
    var initLockCost = bestStart.initLockCost || 0;
    var unlockList = bestStart.unlockSlots || [];
    var unlockDesc = unlockList.map(function (u) { return '第' + (u + 1) + '槽'; }).join(' + ');
    var startActionText;
    if (bestStart.act === -1 && tot(bestStart.vec) <= 1e-9) {
      startActionText = '目标已全部达成：不用再洗练';
    } else if (bestStart.act === -1) {
      startActionText = '词条种类已齐备，直接进入「变更数值」阶段';
    } else if (unlockList.length && initLockSlots) {
      startActionText = '先解锁 ' + unlockDesc + '，再锁定 ' + describeMask(initLockSlots, model) +
        '（花费 ' + initLockCost + ' 颗），然后点击「变更效果」洗种类';
    } else if (initLockSlots) {
      startActionText = '先锁定 ' + describeMask(initLockSlots, model) +
        '（花费 ' + initLockCost + ' 颗），再点击「变更效果」继续洗种类';
    } else if (unlockList.length) {
      startActionText = '先解锁 ' + unlockDesc + '（免费），再点击「变更效果」继续洗种类';
    } else {
      startActionText = (inLocked ? '保持当前锁定（不解锁），' : '不锁定任何槽位，') +
        '直接点击「变更效果」洗种类';
    }

    guide.start = {
      keepMask: bestStart.keepMask,
      unlock: unlockList,
      initLockSlots: initLockSlots,
      initLockCost: initLockCost,
      keepDesc: describeMask(bestStart.keepMask | fixedMask, model),
      lockedDesc: (function () {
        var arr = [];
        for (var k = 0; k < 3; k++) {
          if (inLocked & (1 << k)) arr.push('第' + (k + 1) + '槽');
        }
        return arr.length ? arr.join(' + ') : '无锁定';
      })(),
      act: bestStart.act,
      actionText: startActionText,
      vec: bestStart.vec,
      cost: tot(bestStart.vec)
    };

    /* 每种目标词条列入表格的档位（低阶暂存 / 已达最高档） */
    var labelRows = [];
    for (var ti = 0; ti < model.targetTypes.length; ti++) {
      var t = model.targetTypes[ti];
      for (var bb = 0; bb < model.bandCount[t]; bb++) {
        if (model.bandProbs[t][bb] > 1e-12) labelRows.push(lab(t, bb));
      }
    }

    function baseView() {
      var v = [ABSENT, ABSENT, ABSENT];
      for (var k = 0; k < 3; k++) if (fixedMask & (1 << k)) v[k] = fixedLabels[k];
      return v;
    }

    /* ---------- 第 1 层：让"当前锁定"作为起点走一次决策 ---------- */
    /* 起点的 mask 就是玩家此刻真实锁定的槽位，否则会给出与现状矛盾的建议 */
    var curMask = bestStart.keepMask;
    var curLabels = [];
    for (s = 0; s < 3; s++) if (curMask & (1 << s)) curLabels.push(startView[s]);
    var curBaseDesc = curMask ? describeMask(curMask, model) : '无';

    var lockedTypes0 = {};
    for (s = 0; s < 3; s++) {
      if ((curMask & (1 << s)) && startView[s] !== ABSENT) lockedTypes0[labType(startView[s])] = 1;
      if ((fixedMask & (1 << s)) && fixedLabels[s] !== ABSENT) lockedTypes0[labType(fixedLabels[s])] = 1;
    }

    var level0 = { level: 0, baseMask: curMask, baseLabels: curLabels, rows: [], started: [] };
    for (s = 0; s < 3; s++) {
      if (fixedMask & (1 << s)) continue;
      if (curMask & (1 << s)) continue;       // 已锁定槽位不作为"新出现"参与枚举
      for (li = 0; li < labelRows.length; li++) {
        if (lockedTypes0[labType(labelRows[li])]) continue;  // 已锁定槽位占用的词条种类不可能再次出现
        // 起点视图：已锁定槽位带着自己的词条，其余槽位只有本次枚举的那个有值
        var view = baseView();
        for (var lk = 0; lk < 3; lk++) {
          view[lk] = ABSENT;                       // 未锁定槽位一律从"空"开始
          if (curMask & (1 << lk)) view[lk] = startView[lk];
          if (fixedMask & (1 << lk)) view[lk] = fixedLabels[lk];
        }
        view[s] = labelRows[li];
        var dec = decide(curMask, view);
        if (!dec) continue;
        var row = makeRow(model, p1, 0, curLabels, s, labelRows[li], dec, view, curMask);
        row.baseDesc = curMask ? describeMask(curMask, model) : '';
        row.fromCurrent = true;
        level0.rows.push(row);
        if (dec.act !== -1 && dec.act !== curMask) {
          level0.started.push({ mask: dec.act, slot: s, label: row.label, fromMask: curMask, vec: dec.vec });
        }
      }
    }
    guide.levels.push(level0);

    /* ---------- 1 锁层：展开最优策略真正会进入的锁定状态 ---------- */
    var level1 = { level: 1, rows: [] };
    var emitted = {};                      // 以 (mask, 新出现槽, 词条标签) 三元组去重
    level0.started.sort(function (x, y) { return tot(x.vec) - tot(y.vec); });
    for (var si = 0; si < level0.started.length; si++) {
      var st0 = level0.started[si];
      var sm = st0.mask;
      // 只展开"恰好锁住本次出现的那一个槽位"的状态，且该状态确实是本分支的最优动作
      if (pc(sm) !== 1) continue;
      var smSlot = 0;
      for (s2 = 0; s2 < 3; s2++) if (sm & (1 << s2)) smSlot = s2;
      if (smSlot !== st0.slot) continue;
      var lockedTypes1 = {};
      lockedTypes1[labType(st0.label)] = 1;
      for (s2 = 0; s2 < 3; s2++) if ((fixedMask & (1 << s2)) && fixedLabels[s2] !== ABSENT) lockedTypes1[labType(fixedLabels[s2])] = 1;
      for (var s4 = 0; s4 < 3; s4++) {
        if (sm & (1 << s4)) continue;
        if (fixedMask & (1 << s4)) continue;
        for (var lj = 0; lj < labelRows.length; lj++) {
          if (lockedTypes1[labType(labelRows[lj])]) continue; // 互斥词条不可能再次出现
          var dk = sm + '|' + s4 + '|' + labelRows[lj];
          if (emitted[dk]) continue;
          var view1 = baseView();
          view1[smSlot] = st0.label;
          view1[s4] = labelRows[lj];
          var dec1 = decide(sm, view1);
          if (!dec1) continue;
          // 只有"该槽位在最优策略下仍需继续洗种类"才值得列入本层
          if (dec1.act === -1) continue;
          emitted[dk] = 1;
          var row1 = makeRow(model, p1, 1, [st0.label], s4, labelRows[lj], dec1, view1, sm);
          row1.baseDesc = '第' + (smSlot + 1) + '槽「' + labelName(model, st0.label) + '」';
          level1.rows.push(row1);
        }
      }
    }
    if (level1.rows.length) guide.levels.push(level1);

    /* ---------- 阶段二说明 ---------- */
    guide.phase2 = buildPhase2Report(model, startView, bestStart, fixedMask);
    return guide;
  }

  function makeRow(model, p1, level, baseLabels, slot, label, dec, view, baseMask) {
    baseMask = baseMask || 0;
    var lockCost = (dec.act >= 0 && dec.act !== baseMask) ? p1.lockDelta(baseMask, dec.act) : 0;
    // 不锁定（继续洗）的对照成本
    var noLockVec = W_get(p1, W_REF, baseMask, view);
    var row = {
      level: level,
      slot: slot,
      label: label,
      labelName: labelName(model, label),
      bandDesc: bandDesc(model, label),
      baseMask: baseMask,
      baseLabels: baseLabels,
      act: dec.act,
      lock: dec.act !== -1 && dec.act !== baseMask,
      lockSlots: dec.act >= 0 ? (dec.act & ~baseMask) : 0,
      enterPhase2: dec.act === -1,
      cost: tot(dec.vec),
      vec: dec.vec,
      lockCost: lockCost,
      actDesc: dec.act === -1 ? '进入「变更数值」' :
        (dec.act === baseMask ? '不锁定，继续洗种类'
          : '锁定' + describeMask(dec.act & ~baseMask, model) + '，继续洗种类')
    };
    row.delta = (noLockVec && isFinite(tot(noLockVec))) ? (row.cost - tot(noLockVec)) : null;
    return row;
  }

  var W_REF = null;
  function W_get(p1, W, mask, view) {
    if (!W) return null;
    var st = p1.stateOf(mask, labelsAt(mask, view));
    if (!st || !st.feasible) return null;
    var v = W[st.key];
    return (v && !isInf(v)) ? v : null;
  }

  /* 阶段二报告：与初始状态无关，直接按"目标结构"给出洗数值阶段的完整表 */
  function buildPhase2Report(model) {
    var out = { rows: [], assignment: null, applicable: false, n: 0 };

    /* 为每个目标条件挑一个候选种类，并分配到一个槽位（种类互斥） */
    var best = null;
    function pick(r, usedTypes, usedSlots, acc) {
      if (r === model.nReqs) {
        if (!best) best = acc.slice();
        return !!best;
      }
      for (var ci = 0; ci < model.reqs[r].cands.length; ci++) {
        var t = model.reqs[r].cands[ci];
        if (usedTypes[t]) continue;
        for (var s = 0; s < 3; s++) {
          if (usedSlots[s]) continue;
          usedTypes[t] = 1; usedSlots[s] = 1;
          acc.push({ req: r, slot: s, type: t });
          if (pick(r + 1, usedTypes, usedSlots, acc)) return true;
          acc.pop();
          usedTypes[t] = 0; usedSlots[s] = 0;
        }
      }
      return false;
    }
    if (!pick(0, {}, [false, false, false], []) || !best) return out;

    // 分配按 req 排序，与 buildPhase2 的索引约定一致
    best.sort(function (x, y) { return x.req - y.req; });
    var assignment = best.map(function (x) { return { req: x.req, slot: x.slot }; });

    var tbl = buildPhase2(model, assignment, 0);
    out.applicable = true;
    out.assignment = assignment;
    out.types = best.map(function (x) { return x.type; });
    out.n = tbl.n;
    out.full = tbl.full;
    out.entryS = 0;
    /* 报告以「已达标槽位恰好处于最低达标阶数」为基准：既符合单件引擎
       labelTier 的取值约定（已达标的槽位按恰好达标的阶数计），
       也让同一门槛的多个槽位取值稳定可复现。 */
    function valsOfS(S) {
      var v = [0, 0, 0], used = {}, k;
      for (k = 0; k < tbl.n; k++) {
        if (!(S & (1 << k))) continue;
        var tv = tbl.m[k];
        while (used[tv] && tv < 15) tv++;
        used[tv] = 1;
        v[k] = tv;
      }
      for (k = 0; k < tbl.n; k++) {
        if (S & (1 << k)) continue;
        var u = 1;
        while (u < 15 && (used[u] || u >= tbl.m[k])) u++;
        used[u] = 1;
        v[k] = u;
      }
      return v;
    }
    out.entry = tbl.get(0, [0, 0, 0]);
    out.extraLocked = 0;

    for (var S = 0; S <= tbl.full; S++) {
      var vals = valsOfS(S);
      var st = tbl.stats(S, vals);
      var lockNow = tbl.lockSetOf(S);
      var row = {
        S: S,
        L: lockNow,
        satisfied: pc(S),
        need: tbl.n - pc(S),
        perRoll: tbl.toll(pc(S)),
        vec: tbl.get(S, vals),
        probImprove: st.probImprove,
        lockSet: lockNow,
        qs: []
      };
      for (var k2 = 0; k2 < tbl.n; k2++) {
        row.qs.push({
          slot: assignment[k2].slot + 1,
          type: best[k2].type,
          typeName: model.types[best[k2].type].name,
          q: st.q[k2],
          req: assignment[k2].req,
          minTier: model.reqs[assignment[k2].req].minTier,
          inLockSet: !!(lockNow & (1 << k2))
        });
      }
      out.rows.push(row);
    }
    return out;
  }

  /* =========================================================================
   * 12. 蒙特卡洛校验 / 模拟器（仅用于验证，不作为主计算）
   * ========================================================================= */
  function simulate(cfg, start, trials, seed) {
    var errors = validateConfig(cfg);
    if (errors.length) return { ok: false, errors: errors };
    var model = createModel(cfg);
    var sol = solve(cfg, start, {});
    if (!sol.ok) return sol;

    var decide = sol._decide, p1 = sol._p1;
    var fixedMask = sol.fixedMask;
    var rng = mulberry32(seed || 20240607);
    var total = 0, p1stones = 0, p2stones = 0, lockstones = 0, rolls1 = 0, rolls2 = 0, wins = 0, done = 0;
    var T = Math.max(1, Math.min(200000, Math.round(trials || 2000)));
    var tStart = Date.now();

    for (var tt = 0; tt < T; tt++) {
      if (Date.now() - tStart > 2500) break;             // 总时间预算：保证页面不卡死
      var tTrial = Date.now();
      /* 起点必须与"被采纳的起始方案"完全一致：
         选用 keepMask 保留的槽位带着词条进入，先计入起手新增锁定消耗。 */
      var initLockCost = sol.chosenStart.initLockCost || 0;
      var mask = sol.chosenStart.keepMask;
      var view = (sol.chosenStart.keepView || sol.startLabels).slice();
      var guard = 0;
      /* 单次模拟先在局部累积，只有跑完的样本才计入统计 */
      var cTotal = initLockCost, cP1 = 0, cP2 = 0, cLock = initLockCost, cR1 = 0, cR2 = 0;

      /* ---------- 阶段一：严格按策略 —— 锁定 → 再洗 → 锁定 → ... ---------- */
      while (guard++ < 500) {
        if ((guard & 31) === 0 && Date.now() - tTrial > 200) break;   // 单样本时间预算
        var dec = decide(mask, view);
        if (!dec) break;
        if (dec.act === -1) break;                       // 决策：进入阶段二
        if (pc(mask) >= 3) break;                        // 全锁死：无法再洗，判为未收敛
        if (dec.act !== mask) {                          // 决策：立刻锁定
          var dcost = p1.lockDelta(mask, dec.act);
          cLock += dcost; cTotal += dcost;
          mask = dec.act;
          continue;                                      // 锁定不消耗洗练次数
        }
        var cost = p1.toll(mask);                        // 决策：不锁，洗一次
        cTotal += cost; cP1 += cost; cR1++;
        view = rollEffects(model, view, mask, fixedMask, rng);
      }
      if (guard >= 500) continue;                        // 该样本未收敛，丢弃

      /* ---------- 阶段二：各槽位独立、有放回抽数值（达标即锁定） ---------- */
      var asg = completeAssignments(model, view);
      if (!asg.length) continue;

      // 选让当前状态最优的 (分配, 额外锁) —— 与 phase2Entry 一致
      var bestKey = null, bestC = Infinity;
      for (var ai = 0; ai < asg.length; ai++) {
        var a0 = asg[ai], S0 = 0, L0 = 0, used0 = 0, i0;
        var vals0 = [1, 1, 1];
        for (i0 = 0; i0 < a0.length; i0++) {
          used0 |= (1 << a0[i0].slot);
          vals0[i0] = labelTier(model, view[a0[i0].slot]) || 1;
          if (vals0[i0] >= model.reqs[a0[i0].req].minTier) S0 |= (1 << i0);
          if (mask & (1 << a0[i0].slot)) L0 |= (1 << i0);
        }
        L0 = L0 & S0;
        var extra0 = 0;
        for (var s0 = 0; s0 < 3; s0++) if ((fixedMask & (1 << s0)) || ((mask & (1 << s0)) && !(used0 & (1 << s0)))) extra0++;
        var tbl0 = buildPhase2(model, a0, extra0);
        var v0 = tbl0.get(S0, vals0);
        if (isInf(v0)) continue;
        var pay0 = (S0 === (1 << tbl0.n) - 1) ? 0 : lockDeltaCost(model, pc(L0) + extra0, pc(S0) + extra0);
        if (tot(v0) + pay0 < bestC) { bestC = tot(v0) + pay0; bestKey = { asg: a0, tbl: tbl0, extra: extra0 }; }
      }
      if (!bestKey) continue;
      var asg2 = bestKey.asg, tbl2 = bestKey.tbl;

      var tiers = tiersFromView(model, asg2, view), Scur = 0, Lm = 0, slotOf = [];
      for (var i1 = 0; i1 < asg2.length; i1++) {
        slotOf.push(asg2[i1].slot);
        if (tiers[i1] >= tbl2.m[i1]) Scur |= (1 << i1);
      }
      /* 进入阶段二的标准动作：未达标的锁定槽免费解锁；已达标且已锁的沿用 */
      for (i1 = 0; i1 < asg2.length; i1++) {
        var sl0 = slotOf[i1];
        if (Scur & (1 << i1)) { if (mask & (1 << sl0)) Lm |= (1 << i1); }
        else if (mask & (1 << sl0)) mask &= ~(1 << sl0);
      }

      var guard2 = 0;
      while (guard2++ < 5000 && Scur !== tbl2.full) {
        if ((guard2 & 15) === 0 && Date.now() - tTrial > 200) break;  // 单样本时间预算
        // 1) 达标即锁定（按锁定顺序付费）
        for (var i2 = 0; i2 < asg2.length; i2++) {
          if (!(Scur & (1 << i2)) || (Lm & (1 << i2))) continue;
          if (mask & (1 << slotOf[i2])) { Lm |= (1 << i2); continue; }   // 阶段一已锁，无需再付费
          var cnt = 0, s2;
          for (s2 = 0; s2 < 3; s2++) if ((fixedMask & (1 << s2)) || (mask & (1 << s2))) cnt++;
          var lc = model.costs.lock[Math.min(cnt, model.costs.lock.length - 1)];
          cLock += lc; cTotal += lc;
          Lm |= (1 << i2);
          mask |= (1 << slotOf[i2]);
        }
        if (Scur === tbl2.full) break;

        // 2) 洗一次数值：各未锁定槽位各自独立、有放回地按 tierProbs 抽 1~15 阶
        //    （同一件装备的 3 个槽位可以同时是 15 阶，不再占用「不放回」数值池）
        var c3 = model.costs.base + (pc(mask) + pc(fixedMask)) * model.costs.extra;
        cTotal += c3; cP2 += c3; cR2++;
        var nv = tiers.slice(), S2 = Scur;
        for (var i4 = 0; i4 < asg2.length; i4++) {
          if (Lm & (1 << i4)) continue;
          var pick = rollTier(model, rng);
          nv[i4] = pick;
          if (pick >= tbl2.m[i4]) S2 |= (1 << i4);
        }
        /* 「应用更改」只在有新增达标时才划算，否则「保留当前」 */
        if (S2 !== Scur) {
          tiers = nv;
          Scur = S2;
          for (i4 = 0; i4 < asg2.length; i4++) {
            if (Lm & (1 << i4)) continue;
            view[slotOf[i4]] = lab(labType(view[slotOf[i4]]), bandOfTier(model, labType(view[slotOf[i4]]), tiers[i4]));
          }
        }
      }
      if (Scur !== tbl2.full) continue;                  // 该样本未收敛，丢弃
      total += cTotal; p1stones += cP1; p2stones += cP2;
      lockstones += cLock; rolls1 += cR1; rolls2 += cR2;
      wins++; done++;
    }
    return {
      ok: true, trials: T, wins: wins, done: done,
      avgStones: total / Math.max(1, done), avgPhase1: p1stones / Math.max(1, done), avgPhase2: p2stones / Math.max(1, done),
      avgLock: lockstones / Math.max(1, done), avgRolls1: rolls1 / Math.max(1, done), avgRolls2: rolls2 / Math.max(1, done),
      theory: sol.totals
    };
  }

  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  function rollTier(model, rng) {
    var r = rng(), acc = 0;
    for (var i = 0; i < TIER_MAX; i++) { acc += model.tp[i]; if (r <= acc + 1e-15) return i + 1; }
    return TIER_MAX;
  }

  /* 按真实规则重掷"变更效果" */
  function rollEffects(model, view, mask, fixedMask, rng) {
    var out = view.slice();
    var used = {};
    for (var s = 0; s < 3; s++) {
      if (mask & (1 << s)) { if (view[s] !== ABSENT) used[labType(view[s])] = 1; }
      else if (fixedMask & (1 << s)) { if (view[s] !== ABSENT) used[labType(view[s])] = 1; }
    }
    for (var s2 = 0; s2 < 3; s2++) {
      if (mask & (1 << s2)) continue;
      if (fixedMask & (1 << s2)) continue;
      if (rng() > model.slotP[s2]) { out[s2] = ABSENT; continue; }
      var pool = [], wsum = 0, t;
      for (t = 0; t < model.n; t++) {
        if (used[t]) continue;
        if (model.weights[t] <= 0) continue;
        pool.push(t); wsum += model.weights[t];
      }
      if (!pool.length) { out[s2] = ABSENT; continue; }
      var r = rng() * wsum, pick = pool[pool.length - 1];
      for (var k = 0; k < pool.length; k++) {
        r -= model.weights[pool[k]];
        if (r <= 0) { pick = pool[k]; break; }
      }
      used[pick] = 1;
      var tier = rollTier(model, rng);
      out[s2] = model.isTarget[pick] ? lab(pick, bandOfTier(model, pick, tier)) : JUNK;
    }
    return out;
  }

  /* =========================================================================
   * 13. 四件装备「全局选词条 + 指定件数 + 期望总数值」规划
   * -------------------------------------------------------------------------
   * 与单件 solve() 的分工：
   *   solve()              给定一件装备「要哪几条词条、各要几阶」，精确求该件的期望成本；
   *   solveFourEquipments  决定 4 件装备「一共要哪几条词条、每条落在哪几件上、
   *                        每件各要几阶」，约束是每条词条在指定件数上的数值总和 ≥ 目标总值。
   *
   * 数值一律换算成整数基点（value × 100）比较，避免浮点累加漂移。
   * 单件层成本始终由精确 MDP（solveFast / solve）给出，不使用任何近似。
   *
   * 【solveFourEquipments 返回结构】
   *   ok, errors
   *   totals / vec     4 件合计的期望石头（总计 / 阶段一 / 阶段二 / 锁定）与洗练次数
   *   targets: [{ type, typeName, count, targetValue, targetBp,
   *               currentTotal, currentTotalAll, guaranteeTotal, satisfied, items }]
   *   items:   [{ index, name, status, statusText, hasTargets, plan: [...],
   *               totals, vec, solve: {...单件完整 solve 摘要} }]
   *   assignment: [{ targetIndex, type, typeName, items, minTiers }]
   *   searchedAssignments, itemSolves, elapsedMs
   *   strategy / strategyNote / dynamic（双词条动态联动结果，无则 null）
   *   exact / approximate / budgetExhausted / stoppedEarly / termination
   *     termination：stopped=手动中止 / budget=预算用尽 / heuristic=候选未穷举或仍是
   *       启发式近似 / converged=候选已穷举且精确
   *   dynamicSearched / dynamicTruncated：单词条或双词条动态联动 DP 覆盖的分配数 / 截断标记
   *   bnbSearched / bnbTruncated / bnbNodes：3+ 数值目标的极限档分支定界进度与诊断
   * ========================================================================= */

  var FOUR_ITEM_NAMES = ['头', '胸', '手', '足'];

  /* 寻优档位（opts.effort）：精简为两档搜索深度，供 Web Worker 异步求解使用。
       fast      ≈ 5s    快速（默认档）：秒回反馈
       extreme   不限时   极限：持续穷举 / 精炼直到完整收敛，或用 opts.shouldStop() 主动中止
     兼容：旧调用方传入的 'standard' / 'deep' 会自动映射到 'fast'（不报错、不改变语义）；
     显式传入的 timeBudgetMs / maxItemSolves / maxAssignmentEvals / maxAssignments
     永远高于档位预设；timeBudgetMs 传 Infinity 或 0 也表示「不限时」。
     extreme 不设时间与求解次数上限（Infinity），只保留 maxAssignments 作为枚举内存护栏。 */
  var FOUR_EFFORT_PRESETS = {
    fast: { timeBudgetMs: 5000, maxItemSolves: 6000, maxAssignmentEvals: 3000, maxAssignments: 3000 },
    extreme: { timeBudgetMs: Infinity, maxItemSolves: Infinity, maxAssignmentEvals: Infinity, maxAssignments: 50000 }
  };
  /* 旧档位名 → 新档位的兼容映射（'standard' / 'deep' 一律按 fast 处理） */
  var FOUR_EFFORT_LEGACY = { standard: 'fast', deep: 'fast' };
  var FOUR_EFFORT_DEFAULT = 'fast';

  function defaultFourStarts() {
    var out = [];
    for (var i = 0; i < 4; i++) out.push(defaultStart());
    return out;
  }

  function typeIndexById(types, id) {
    for (var i = 0; i < types.length; i++) if (types[i].id === id) return i;
    return -1;
  }

  function tierUsable(cfg, tier) {
    var k = Math.max(1, Math.min(TIER_MAX, Math.round(num(tier, 1)))) - 1;
    return num((cfg.tierProbs || [])[k], 0) > 0;
  }

  function tierValueBp(cfg, tIdx, tier) {
    var arr = (cfg.types[tIdx].values || []);
    var k = Math.max(1, Math.min(TIER_MAX, Math.round(num(tier, 1)))) - 1;
    return Math.round(num(arr[k], 0) * 100);
  }

  function fmtBp(bp) { return (Math.round(num(bp, 0)) / 100).toFixed(2) + '%'; }

  /* 同件多条门槛的可行性：新规则下各槽位独立、有放回抽样，只要求每条门槛本身
     在 tierProbs 里可达即可 —— 同一件装备的 2 条 / 3 条目标同时要求 ≥15 阶合法。 */
  function tiersFeasible(cfg, thresholds) {
    for (var i = 0; i < thresholds.length; i++) {
      var m = Math.max(1, Math.min(TIER_MAX, Math.round(num(thresholds[i], 1))));
      if (!tierUsable(cfg, m)) return false;
    }
    return true;
  }

  /* 某词条在所有正概率阶数上的最小 / 最大数值（基点） */
  function typeValueBounds(cfg, tIdx) {
    var lo = null, hi = null;
    var arr = (cfg.types[tIdx].values || []);
    for (var t = 1; t <= TIER_MAX; t++) {
      if (!tierUsable(cfg, t)) continue;
      var v = Math.round(num(arr[t - 1], 0) * 100);
      if (lo === null || v < lo) lo = v;
      if (hi === null || v > hi) hi = v;
    }
    return { min: lo, max: hi };
  }

  /* -------------------------------------------------------------------------
   * 13.1 参数校验
   * ----------------------------------------------------------------------- */
  function validateFourEquipConfig(cfg, starts, targets) {
    var errors = [];
    if (!cfg || !cfg.types || !cfg.types.length) return ['配置对象不完整。'];
    var i, j;

    /* --- 基础配置：复用 validateConfig 的全部基础校验 --- */
    var probe = -1, bestW = -1;
    for (i = 0; i < cfg.types.length; i++) {
      var w = num(cfg.types[i].weight, 0);
      if (w > bestW) { bestW = w; probe = i; }
    }
    if (probe < 0 || !(bestW > 0)) return ['所有词条种类的权重都是 0，无法洗出任何词条。'];
    var baseErrors = validateConfig({
      types: cfg.types,
      tierProbs: cfg.tierProbs,
      slotProbs: cfg.slotProbs,
      costs: cfg.costs,
      reqs: [{ cands: [cfg.types[probe].id], minTier: 1 }]
    });
    if (baseErrors.length) return baseErrors;

    /* --- 4 件装备的初始状态 --- */
    if (!starts || typeof starts.length !== 'number' || starts.length !== 4) {
      errors.push('必须提供 4 件装备的初始状态（头 / 胸 / 手 / 足）。');
    } else {
      for (i = 0; i < 4; i++) {
        var st = starts[i] || {};
        var slots = st.slots || [];
        var itemName = '第 ' + (i + 1) + ' 件（' + FOUR_ITEM_NAMES[i] + '）';
        if (!slots || typeof slots.length !== 'number') { errors.push(itemName + '的槽位数据无效。'); continue; }
        if (slots.length > 3) errors.push(itemName + '的槽位不能超过 3 个。');
        var seen = {};
        for (j = 0; j < 3; j++) {
          var sl = slots[j];
          if (!sl) continue;
          if (!sl.type) continue;
          var ti2 = typeIndexById(cfg.types, sl.type);
          if (ti2 < 0) { errors.push(itemName + '第 ' + (j + 1) + ' 槽位的词条无效。'); continue; }
          if (seen[ti2] !== undefined) {
            errors.push(itemName + '的第 ' + (seen[ti2] + 1) + ' 槽位与第 ' + (j + 1) +
              ' 槽位设置了相同词条「' + cfg.types[ti2].name + '」，游戏中不可能同时存在。');
          }
          seen[ti2] = j;
          if (isBad(sl.tier)) { errors.push(itemName + '第 ' + (j + 1) + ' 槽位的阶数不能为空。'); continue; }
          var tr = num(sl.tier, 1);
          if (Math.round(tr) !== tr || tr < 1 || tr > TIER_MAX) {
            errors.push(itemName + '第 ' + (j + 1) + ' 槽位的阶数必须为 1~' + TIER_MAX + ' 的整数。');
          }
        }
      }
    }

    /* --- 全局目标列表 --- */
    if (!targets || typeof targets.length !== 'number' || !targets.length) {
      errors.push('请至少设置 1 个目标词条。');
    } else if (targets.length > 12) {
      errors.push('目标词条最多 12 条（4 件装备 × 每件 3 个槽位）。');
    } else {
      var totalCount = 0, usedType = {};
      for (i = 0; i < targets.length; i++) {
        var tg = targets[i] || {};
        var idxName = '第 ' + (i + 1) + ' 项目标';
        if (tg.type === undefined || tg.type === null || tg.type === '') { errors.push(idxName + '未选择词条。'); continue; }
        var ti3 = typeIndexById(cfg.types, tg.type);
        if (ti3 < 0) { errors.push(idxName + '包含未知词条「' + tg.type + '」。'); continue; }
        if (num(cfg.types[ti3].weight, 0) <= 0) {
          errors.push(idxName + '「' + cfg.types[ti3].name + '」的权重为 0，永远无法洗出。');
        }
        if (usedType[tg.type]) {
          errors.push('「' + cfg.types[ti3].name + '」被重复设为目标：同一条词条只需设置一次，用「件数」表示覆盖几件装备。');
        }
        usedType[tg.type] = 1;
        var c = num(tg.count, 0);
        if (isBad(tg.count) || Math.round(c) !== c || c < 1 || c > 4) {
          errors.push(idxName + '的件数必须为 1~4 的整数。');
        } else {
          totalCount += c;
        }
        if (!isBad(tg.targetValue) && num(tg.targetValue, 0) < 0) {
          errors.push(idxName + '的目标总值不能为负数。');
        }
      }
      if (totalCount > 12) {
        errors.push('目标件数合计为 ' + totalCount + ' 件，超过 4 件装备 × 每件 3 个槽位 = 12 个上限。');
      }
    }

    /* --- 理论可达区间 --- */
    if (errors.length === 0) {
      for (i = 0; i < targets.length; i++) {
        var tg2 = targets[i];
        var ti4 = typeIndexById(cfg.types, tg2.type);
        var bnd = typeValueBounds(cfg, ti4);
        var cnt = Math.round(num(tg2.count, 1));
        if (bnd.max === null) { errors.push('「' + cfg.types[ti4].name + '」没有任何可达阶数，无法作为目标。'); continue; }
        var wantBp = Math.round(num(tg2.targetValue, 0) * 100);
        var maxSum = cnt * bnd.max;
        if (wantBp > maxSum) {
          errors.push('「' + cfg.types[ti4].name + '」的目标总值 ' + fmtBp(wantBp) + ' 超出理论最大可达值：' +
            cnt + ' 件 × ' + fmtBp(bnd.max) + ' = ' + fmtBp(maxSum) + '。');
          continue;
        }
        var needTier = -1;
        for (var tt = 1; tt <= TIER_MAX; tt++) {
          if (!tierUsable(cfg, tt)) continue;
          if (tierValueBp(cfg, ti4, tt) * cnt >= wantBp) { needTier = tt; break; }
        }
        if (wantBp > 0 && needTier < 0) {
          errors.push('「' + cfg.types[ti4].name + '」的目标总值 ' + fmtBp(wantBp) +
            ' 无法由 ' + cnt + ' 件装备达成（可达阶数里凑不出足够的总值）。');
        }
      }
    }
    return errors;
  }

  /* -------------------------------------------------------------------------
   * 13.2 单件「目标词条最终阶数」精确分布
   *
   * 跨件动态联动 DP 需要知道「给定门槛 τ，这件洗完后目标词条停在第几阶」的精确
   * 分布，才可能在「前一件洗出高分 → 后一件可以放松要求」时算准期望。
   *
   * 语义与单件引擎完全一致（不引入任何近似）：
   *   · 阶段一：沿用 solveFast 已解出的最优策略（p1.states + 收敛后的 acts），
   *     按分支概率做前向质量传播，直到策略选择「进入阶段二」或直接停手；
   *   · 阶段二：沿用 phase2Entry 选出的同一套 assignment 与 buildPhase2 的
   *     各槽位独立、有放回抽阶的语义，算出目标槽位达标时的吸收分布。
   *   · 期望消耗向量 vec 直接取 solveFast 的结果，与 solve() 零偏差。
   * ----------------------------------------------------------------------- */

  /* 阶段二：目标槽位达标时的吸收分布 [{k, p}]；返回 null 表示该情形不支持 */
  /* 阶段二：目标槽位达标时的吸收分布 [{k, p}]。
     新规则下各未锁定槽位每一轮都独立、有放回地按 tierProbs 抽 1~15 阶，因此
     「该槽位第一次抽到 >= tau 时停在 k 阶」的分布就是 tp[k] / P(>= tau)，
     与其它槽位、与当前数值池完全无关 —— 这正是独立有放回模型才有的简洁结论。 */
  function phase2DistForReq(model, info, asg, vals, tReq, tau) {
    var iT = -1, i;
    for (i = 0; i < asg.length; i++) if (asg[i].req === tReq) { iT = i; break; }
    if (iT < 0) return null;
    if (info.S & (1 << iT)) return [{ k: vals[iT], p: 1 }];
    var start = Math.max(1, Math.min(TIER_MAX, Math.round(num(tau, 1))));
    var denom = 0, t;
    for (t = start; t <= TIER_MAX; t++) {
      if (model.tp[t - 1] <= 0) continue;
      denom += model.tp[t - 1];
    }
    if (!(denom > 0)) return null;
    var out = [];
    for (t = start; t <= TIER_MAX; t++) {
      if (model.tp[t - 1] <= 0) continue;
      out.push({ k: t, p: model.tp[t - 1] / denom });
    }
    return out;
  }

  function phase2TargetDist(model, view, mask, fixedMask, tReq, tau) {
    var p2 = phase2Entry(model, view, mask, fixedMask);
    if (!p2 || !p2._info) return null;
    var info = p2._info;
    var vals = tiersFromView(model, info.asg, view);
    return phase2DistForReq(model, info, info.asg, vals, tReq, tau);
  }

  /**
   * 单件精确「目标词条终止阶数分布」。
   * @param cfg        完整配置（types / tierProbs / slotProbs / costs）
   * @param start      该件初始状态 {slots:[{type,tier,locked} × 3]}
   * @param reqs       该件的需求 [{cands:[typeId], minTier}]
   * @param targetTypeIdx 目标词条在 cfg.types 中的下标
   * @returns {ok, vec, cost, dist: {k: p}, distArr: [{k, p}], curTier, tau, distSum}
   */
  /* 阶段一：按 solveFast 收敛后的最优策略做前向质量传播，
     返回所有「进入阶段二 / 直接停手」的终止项 [{prob, view, mask}]。
     evalItemWithDist 与 evalItemWithJointDist2 共用同一套传播，保证语义完全一致。 */
  function phase1Terminals(res) {
    var p1 = res._p1, fixedMask = res.fixedMask;
    var chosen = res.chosenStart;
    if (!chosen) return { ok: false, errors: ['起始决策缺失。'] };
    var enter = {}, terminals = [];
    if (chosen.act < 0) {
      terminals.push({ prob: 1, view: chosen.keepView, mask: chosen.keepMask });
    } else {
      var k0 = keyOf(chosen.act, labelsAt(chosen.act, chosen.keepView));
      enter[k0] = (enter[k0] || 0) + 1;
    }
    var stList = p1.states.slice();
    stList.sort(function (a2, b2) { return pc(a2.mask) - pc(b2.mask); });
    for (var si = 0; si < stList.length; si++) {
      var st = stList[si];
      var mass = enter[st.key];
      if (!(mass > 0)) continue;
      var pSelf = 0, bi;
      for (bi = 0; bi < st.branches.length; bi++) if (st.acts[bi] === st.mask) pSelf += st.branches[bi].p;
      var den = 1 - pSelf;
      if (den <= 1e-12) continue;
      for (bi = 0; bi < st.branches.length; bi++) {
        var br = st.branches[bi], act = st.acts[bi];
        if (act === st.mask) continue;
        var outMass = mass * br.p / den;
        if (!(outMass > 0)) continue;
        var view2 = asView(st.mask, st.labels);
        var ui = 0;
        for (var s3 = 0; s3 < 3; s3++) {
          if (st.mask & (1 << s3)) continue;
          if (fixedMask & (1 << s3)) continue;
          view2[s3] = br.labels[ui++];
        }
        if (act < 0) { terminals.push({ prob: outMass, view: view2, mask: st.mask }); continue; }
        var nk = keyOf(act, labelsAt(act, view2));
        enter[nk] = (enter[nk] || 0) + outMass;
      }
    }
    return { ok: true, terminals: terminals, fixedMask: fixedMask };
  }

  function evalItemWithDist(cfg, start, reqs, targetTypeIdx) {
    var cfgI = {
      types: cfg.types, tierProbs: cfg.tierProbs, slotProbs: cfg.slotProbs,
      costs: cfg.costs, reqs: reqs
    };
    var res = solveFast(cfgI, start, {});
    if (!res.ok) return { ok: false, errors: res.errors };

    var model = res.model, r, s;
    var tReq = -1;
    for (r = 0; r < model.reqs.length; r++) {
      if (model.reqs[r].cands.length === 1 && model.reqs[r].cands[0] === targetTypeIdx) { tReq = r; break; }
    }
    if (tReq < 0) return { ok: false, errors: ['目标词条不在该件的需求列表里。'] };

    var tau = model.reqs[tReq].minTier;
    var cost = tot(res.vec);

    var curTier = 0;
    if (start && start.slots) {
      for (s = 0; s < 3; s++) {
        var sl = start.slots[s];
        if (!sl || !sl.type) continue;
        if (sl.type !== cfg.types[targetTypeIdx].id) continue;
        curTier = Math.max(1, Math.min(TIER_MAX, Math.round(num(sl.tier, 1))));
        break;
      }
    }

    var dist = {}, keys = [], total = 0;
    function pushDist(k2, p2) {
      if (!(p2 > 1e-15)) return;
      if (dist[k2] === undefined) { dist[k2] = 0; keys.push(k2); }
      dist[k2] += p2; total += p2;
    }

    if (cost <= 1e-9) {
      /* 初始已达标：0 消耗停手，最终阶数就是当前阶数 */
      pushDist(curTier > 0 ? curTier : tau, 1);
    } else {
      var ph = phase1Terminals(res);
      if (!ph.ok) return { ok: false, errors: ph.errors };
      for (var ti = 0; ti < ph.terminals.length; ti++) {
        var tm = ph.terminals[ti];
        var dd = phase2TargetDist(model, tm.view, tm.mask, ph.fixedMask, tReq, tau);
        if (!dd) return { ok: false, errors: ['阶段二终止分布不可用（超出动态 DP 语义范围）。'] };
        for (var di = 0; di < dd.length; di++) pushDist(dd[di].k, tm.prob * dd[di].p);
      }
    }
    if (!(total > 0)) return { ok: false, errors: ['终止分布为空。'] };

    /* 归一化（消除浮点误差）+ 输出升序 [{k, p}] */
    keys.sort(function (a2, b2) { return a2 - b2; });
    var distArr = [];
    for (var ki = 0; ki < keys.length; ki++) {
      var kk = keys[ki];
      dist[kk] = dist[kk] / total;
      distArr.push({ k: kk, p: dist[kk] });
    }
    return {
      ok: true, vec: res.vec, cost: cost, dist: dist, distArr: distArr,
      curTier: curTier, tau: tau, distSum: total
    };
  }

  /**
   * 单件「双目标词条联合终止阶数分布」—— 精确解析，不含任何近似。
   *
   * 语义：给定该件的需求列表 reqs（目标 1 / 目标 2 各自带自己的门槛 tau1 / tau2），
   * 沿用 solveFast 收敛出的最优策略（阶段一前向质量传播 + 阶段二独立有放回抽样），
   * 求停手时两条目标词条分别停在哪一阶的联合分布 P(T1=k1, T2=k2)。
   *
   * 关键结论（独立有放回模型）：阶段二里两个槽位各自独立地掷到 >= tau 为止，
   * 因此 P(T1=k1, T2=k2) = P(k1|>=tau1) × P(k2|>=tau2)，
   * 概率和恒为 1；若某条目标在进入阶段二时已达标，则退化为该阶数上的点质量。
   * 若某条目标根本不在 reqs 里（该件不覆盖它），对应维度输出 k = 0 的点质量，
   * 供上层跨件 DP 当作「贡献 0」处理。
   *
   * @returns {ok, vec, cost, dist:{'k1|k2':p}, distArr:[{k1,k2,p}],
   *           curTier1, curTier2, tau1, tau2, distSum, has1, has2}
   */
  function evalItemWithJointDist2(cfg, start, reqs, t1Idx, t2Idx) {
    var cfgI = {
      types: cfg.types, tierProbs: cfg.tierProbs, slotProbs: cfg.slotProbs,
      costs: cfg.costs, reqs: reqs
    };
    var res = solveFast(cfgI, start, {});
    if (!res.ok) return { ok: false, errors: res.errors };

    var model = res.model, r, s;
    var r1 = -1, r2 = -1;
    for (r = 0; r < model.reqs.length; r++) {
      var cd = model.reqs[r].cands;
      if (cd.length !== 1) continue;
      if (cd[0] === t1Idx && r1 < 0) r1 = r;
      else if (cd[0] === t2Idx && r2 < 0) r2 = r;
    }
    if (r1 < 0 && r2 < 0) return { ok: false, errors: ['两个目标词条都不在该件的需求列表里。'] };

    var tau1 = r1 >= 0 ? model.reqs[r1].minTier : 0;
    var tau2 = r2 >= 0 ? model.reqs[r2].minTier : 0;
    var cost = tot(res.vec);

    var curTier1 = 0, curTier2 = 0;
    if (start && start.slots) {
      for (s = 0; s < 3; s++) {
        var sl = start.slots[s];
        if (!sl || !sl.type) continue;
        if (t1Idx >= 0 && curTier1 === 0 && sl.type === cfg.types[t1Idx].id) {
          curTier1 = Math.max(1, Math.min(TIER_MAX, Math.round(num(sl.tier, 1))));
        } else if (t2Idx >= 0 && curTier2 === 0 && sl.type === cfg.types[t2Idx].id) {
          curTier2 = Math.max(1, Math.min(TIER_MAX, Math.round(num(sl.tier, 1))));
        }
      }
    }

    var acc = {}, keys = [], total = 0;
    function push(k1, k2, p) {
      if (!(p > 1e-15)) return;
      var key = k1 + '|' + k2;
      if (acc[key] === undefined) { acc[key] = 0; keys.push(key); }
      acc[key] += p; total += p;
    }

    if (cost <= 1e-9) {
      /* 初始已全部达标：0 消耗停手（该件未覆盖的目标贡献为 0） */
      push(r1 >= 0 ? (curTier1 > 0 ? curTier1 : Math.max(1, tau1)) : 0,
        r2 >= 0 ? (curTier2 > 0 ? curTier2 : Math.max(1, tau2)) : 0, 1);
    } else {
      var ph = phase1Terminals(res);
      if (!ph.ok) return { ok: false, errors: ph.errors };
      for (var ti = 0; ti < ph.terminals.length; ti++) {
        var tm = ph.terminals[ti];
        var p2 = phase2Entry(model, tm.view, tm.mask, ph.fixedMask);
        if (!p2 || !p2._info) return { ok: false, errors: ['阶段二入口不可用。'] };
        var info = p2._info, asg = info.asg;
        var vals = tiersFromView(model, asg, tm.view);
        var d1 = r1 >= 0 ? phase2DistForReq(model, info, asg, vals, r1, tau1) : null;
        var d2 = r2 >= 0 ? phase2DistForReq(model, info, asg, vals, r2, tau2) : null;
        if (r1 >= 0 && !d1) return { ok: false, errors: ['目标 1 的阶段二分布不可用。'] };
        if (r2 >= 0 && !d2) return { ok: false, errors: ['目标 2 的阶段二分布不可用。'] };
        if (!d1) d1 = [{ k: 0, p: 1 }];
        if (!d2) d2 = [{ k: 0, p: 1 }];
        /* 两个槽位独立 → 联合分布 = 边缘分布之积 */
        for (var a1 = 0; a1 < d1.length; a1++) {
          for (var a2 = 0; a2 < d2.length; a2++) {
            push(d1[a1].k, d2[a2].k, tm.prob * d1[a1].p * d2[a2].p);
          }
        }
      }
    }
    if (!(total > 0)) return { ok: false, errors: ['联合终止分布为空。'] };

    var dist = {}, distArr = [];
    for (var ki = 0; ki < keys.length; ki++) {
      var parts = keys[ki].split('|');
      var k1v = parseInt(parts[0], 10), k2v = parseInt(parts[1], 10);
      var pv = acc[keys[ki]] / total;
      dist[keys[ki]] = pv;
      distArr.push({ k1: k1v, k2: k2v, p: pv });
    }
    distArr.sort(function (a2, b2) { return (a2.k1 - b2.k1) || (a2.k2 - b2.k2); });
    return {
      ok: true, vec: res.vec, cost: cost, dist: dist, distArr: distArr,
      curTier1: curTier1, curTier2: curTier2, tau1: tau1, tau2: tau2,
      distSum: total, has1: r1 >= 0, has2: r2 >= 0
    };
  }

  /* -------------------------------------------------------------------------
   * 13.3 四件规划主求解
   *
   * 三层结构：
   *   ① 部位分配：枚举「每个目标词条落到哪 count 件装备上」，每件最多 3 条目标；
   *   ② 阶数定档：静态分件（精确 DP / 多起点启发式）与跨件动态联动 DP 二选一；
   *   ③ 报告：用完整 solve() 复核最终方案并结构化输出。
   *
   * 保证语义（避免把"当前侥幸更高"当成保底）：
   *   件 a 对目标 t 的保底贡献 = 该词条落在阶数 τ[a][t] 上的数值，
   *   也就是 solve() 真正能兑付的数值下限。玩家当前已有的更高阶不会被凭空算成保底；
   *   若想保住当前高阶，把 τ 抬到当前阶即可 —— 已达标的要求不额外花钱（0 消耗），
   *   所以「已有该词条保留当前阶 0 消耗优先」在贪心里天然会被选中。
   *
   * 数值比较一律用整数基点（value × 100），避免浮点累加漂移。
   *
   * 搜索预算与中止（opts.effort）：
   *   fast 5s / standard 15s（默认）/ deep 60s / extreme 不限时；
   *   显式 timeBudgetMs / maxItemSolves / maxAssignmentEvals 优先于档位预设；
   *   opts.shouldStop() 一旦为真，当前这套方案算完整就立刻收手，返回已经找到的
   *   最优可行方案并标记 stoppedEarly = true —— 绝不返回半成品或抛错。
   * ----------------------------------------------------------------------- */
  function solveFourEquipments(cfg, starts, targets, opts) {
    opts = opts || {};
    var t0 = now();
    var i, j, s, t, q;

    var errors = validateFourEquipConfig(cfg, starts, targets);
    if (errors.length) return { ok: false, errors: errors };

    /* ---- 规范化目标：数值统一换算成整数基点 ---- */
    var norms = [];
    for (i = 0; i < targets.length; i++) {
      var tg = targets[i];
      var ti = typeIndexById(cfg.types, tg.type);
      norms.push({
        index: i,
        type: tg.type,
        typeIdx: ti,
        typeName: cfg.types[ti].name,
        count: Math.round(num(tg.count, 1)),
        targetBp: Math.max(0, Math.round(num(tg.targetValue, 0) * 100))
      });
    }
    var nT = norms.length;

    /* ---- 需要「总产值」约束的目标（其余只要求该词条存在） ---- */
    var activeTotal = [];
    for (t = 0; t < nT; t++) if (norms[t].targetBp > 0) activeTotal.push(t);

    /* ---- 搜索深度档位 + 预算护栏 ----
       档位只提供默认值：timeBudgetMs / maxItemSolves / maxAssignmentEvals /
       maxAssignments 只要显式传入就优先用调用方的值（Infinity 同样有效）。
       timeBudgetMs = Infinity 或 0 → 不限时：不因时间或求解次数提前截断，
       只在 opts.shouldStop() 返回 true 时优雅收手（extreme 档即此模式）。
       未指定档位时使用 fast（≈5s）；旧档位名 standard / deep 自动映射为 fast。 */
    var effortName = opts.effort || opts.preset || null;
    if (FOUR_EFFORT_LEGACY[effortName]) effortName = FOUR_EFFORT_LEGACY[effortName];
    if (!effortName || !FOUR_EFFORT_PRESETS[effortName]) effortName = FOUR_EFFORT_DEFAULT;
    var preset = FOUR_EFFORT_PRESETS[effortName];

    /* 显式值解析：undefined / null / '' / NaN 视为未传；Infinity 原样保留 */
    function optNum(key) {
      var raw = opts[key];
      if (raw === undefined || raw === null || raw === '') return null;
      var v = (typeof raw === 'number') ? raw : parseFloat(raw);
      return isNaN(v) ? null : v;
    }
    var explicitBudget = optNum('timeBudgetMs');
    var rawBudget = (explicitBudget === null) ? preset.timeBudgetMs : explicitBudget;
    var unlimited = (rawBudget === Infinity || rawBudget === 0);
    var timeBudget = unlimited ? Infinity : Math.max(60, rawBudget);
    var deadline = unlimited ? Infinity : t0 + timeBudget;
    function budgetCap(key, floor, dropWithUnlimited) {
      var v = optNum(key);
      if (v === null) v = (unlimited && dropWithUnlimited) ? Infinity : preset[key];
      if (v === Infinity) return Infinity;
      return Math.max(floor, Math.round(v));
    }
    var maxItemSolves = budgetCap('maxItemSolves', 12, true);
    var maxAssignmentEvals = budgetCap('maxAssignmentEvals', 1, true);
    /* maxAssignments 是「一次枚举出多少候选分配」的内存护栏：不限时档也不放开，
       否则 9~12 条目标会枚举出十万级候选，Worker 内存吃不消。 */
    var maxAssignments = budgetCap('maxAssignments', 1, false);
    var progressIntervalMs = Math.max(0, num(opts.progressIntervalMs, 120));
    var evalCount = 0;
    var budgetHit = false;
    var stoppedEarly = false;
    var stopRequested = false;
    var plansCompleted = 0;
    var lastProgressAt = -1e9;
    var lastStopPollAt = -1e9;
    /* 节流进度回调：默认 120ms 一次；phase 变化时立即回调 */
    function emitProgress(phase, force) {
      if (typeof opts.onProgress !== 'function') return;
      var tn = now();
      if (!force && tn - lastProgressAt < progressIntervalMs) return;
      lastProgressAt = tn;
      try {
        opts.onProgress({
          searchedAssignments: searched,
          totalAssignments: assignments ? assignments.length : 0,
          itemSolves: evalCount,
          bestStones: isFinite(bestStonesSoFar) ? bestStonesSoFar : null,
          elapsedMs: tn - t0,
          timeBudgetMs: timeBudget,
          unlimited: unlimited,
          effort: effortName,
          phase: phase,
          stoppedEarly: stoppedEarly,
          budgetHit: budgetHit,
          /* 双词条跨件动态联动 DP 的细粒度进度（单词条 / 静态路径恒为 0） */
          dynamicDimensions: wantDynamic2 ? 2 : 0,
          dynamicStates: dyn2States,
          dynamicStage: dyn2Stage,
          dynamicStages: dyn2Stages
        });
      } catch (e) { /* 回调异常绝不影响求解 */ }
    }
    function budgetOut() {
      if (budgetHit) return true;
      if (typeof opts.shouldStop === 'function' && !stopRequested) {
        /* 轮询节流：shouldStop 可能是跨线程通信，不能每次检查都调 */
        var tn0 = now();
        if (tn0 - lastStopPollAt >= 40) {
          lastStopPollAt = tn0;
          try { stopRequested = !!opts.shouldStop(); } catch (e) { stopRequested = false; }
        }
      }
      /* 早停：至少让手里这一套方案算完整（否则会返回半成品），之后再立即停 */
      if (stopRequested && plansCompleted > 0) {
        stoppedEarly = true;
        budgetHit = true;
        emitProgress('stopped', true);
        return true;
      }
      /* 不限时（extreme / timeBudgetMs = Infinity）：时间与求解次数都不设上限，
         只有调用方显式给出有限的 maxItemSolves（显式优先）或 shouldStop() 才停 */
      if ((!unlimited && now() >= deadline) || evalCount >= maxItemSolves) {
        budgetHit = true;
        emitProgress('budget', true);
      }
      return budgetHit;
    }

    var usableTiers = [];
    for (var ut = 1; ut <= TIER_MAX; ut++) if (tierUsable(cfg, ut)) usableTiers.push(ut);
    var vCache = {};
    function vOf(tIdx, tier) {
      var kk = tIdx + ':' + tier;
      if (vCache[kk] === undefined) vCache[kk] = tierValueBp(cfg, norms[tIdx].typeIdx, tier);
      return vCache[kk];
    }
    function tierOf(row, tIdx) {
      var v = Math.round(num(row[tIdx], 1));
      if (!(v >= 1)) v = 1;
      if (v > TIER_MAX) v = TIER_MAX;
      return v;
    }
    function minTierFor(tIdx, needBp) {
      if (needBp <= 0) return 1;
      for (var li = 0; li < usableTiers.length; li++) {
        if (vOf(tIdx, usableTiers[li]) >= needBp) return usableTiers[li];
      }
      return usableTiers.length ? usableTiers[usableTiers.length - 1] : TIER_MAX;
    }

    /* ---- 每件装备的初始状态：签名（对称性）× 各目标当前阶数 ---- */
    var itemSig = [], curTierOf = [];
    for (s = 0; s < 4; s++) {
      var slots = (starts[s] && starts[s].slots) || [];
      var sigParts = [], row = [];
      for (t = 0; t < nT; t++) {
        var ct = 0;
        for (j = 0; j < 3; j++) {
          var sl = slots[j];
          if (sl && sl.type === norms[t].type) {
            ct = Math.max(1, Math.min(TIER_MAX, Math.round(num(sl.tier, 1))));
            break;
          }
        }
        row.push(ct);
      }
      for (j = 0; j < 3; j++) {
        var sl2 = slots[j];
        if (!sl2 || !sl2.type) { sigParts.push('-'); continue; }
        sigParts.push(sl2.type + '@' + Math.max(1, Math.min(TIER_MAX, Math.round(num(sl2.tier, 1)))) +
          (sl2.locked ? 'L' : ''));
      }
      itemSig.push(sigParts.join('|'));
      curTierOf.push(row);
    }

    /* ---- 对称性分组：初始态完全相同的部位可互换，分配时去重 ---- */
    var groupItems = [], groupMap = {};
    for (s = 0; s < 4; s++) {
      if (!groupMap[itemSig[s]]) { groupMap[itemSig[s]] = []; groupItems.push(groupMap[itemSig[s]]); }
      groupMap[itemSig[s]].push(s);
    }

    /* ---- 单件成本：精确 MDP（solveFast），带记忆化 ----
       传了 opts.sharedCache 时，把这份「单件成本表」也放进去跨调用复用
       （键里带 cfg 签名，换配置不会串味）。 */
    var cfgEvalSig = (function () {
      var s = '';
      for (var i2 = 0; i2 < cfg.types.length; i2++) {
        s += (i2 ? ',' : '') + cfg.types[i2].id + ':' + num(cfg.types[i2].weight, 0);
      }
      s += '|' + (cfg.tierProbs || []).join(',');
      s += '|' + (cfg.slotProbs || []).join(',');
      s += '|' + cfg.costs.base + ',' + cfg.costs.lock1 + ',' + cfg.costs.lock2 + ',' + cfg.costs.lock3 + ',' + cfg.costs.extra;
      return s;
    })();
    var sharedItemCache = (opts.sharedCache && typeof opts.sharedCache === 'object')
      ? opts.sharedCache : null;
    if (sharedItemCache && !sharedItemCache.items) sharedItemCache.items = {};
    var cache = sharedItemCache ? sharedItemCache.items : ITEM_MEMO.map;
    function evalItem(itemIdx, tauRow, list) {
      var keyParts = [];
      /* 键里带目标「种类」：跨调用复用缓存时，同一目标下标可能指向不同词条 */
      for (q = 0; q < list.length; q++) keyParts.push(norms[list[q]].type + ':' + tierOf(tauRow, list[q]));
      var key = cfgEvalSig + '#' + itemSig[itemIdx] + '#' + keyParts.join(',');
      var hit = cache[key];
      if (hit) return hit;
      var reqs = [], ths = [];
      for (q = 0; q < list.length; q++) {
        var mt = tierOf(tauRow, list[q]);
        reqs.push({ cands: [norms[list[q]].type], minTier: mt });
        ths.push(mt);
      }
      var out;
      if (!tiersFeasible(cfg, ths)) {
        out = { ok: false, cost: Infinity, vec: null, infeasible: true };
      } else {
        var cfgI = {
          types: cfg.types, tierProbs: cfg.tierProbs,
          slotProbs: cfg.slotProbs, costs: cfg.costs, reqs: reqs
        };
        var res = solveFast(cfgI, starts[itemIdx], {});
        evalCount++;
        out = res.ok
          ? { ok: true, cost: tot(res.vec), vec: res.vec, p1Only: res.p1Only }
          : { ok: false, cost: Infinity, vec: null, errors: res.errors };
      }
      if (cache === ITEM_MEMO.map && ITEM_MEMO.count >= ITEM_MEMO_MAX) {
        ITEM_MEMO.map = {};
        cache = ITEM_MEMO.map;
        ITEM_MEMO.count = 0;
      }
      cache[key] = out;
      if (cache === ITEM_MEMO.map) ITEM_MEMO.count++;
      return out;
    }

    function newTau() {
      var out = [], a, b;
      for (a = 0; a < 4; a++) {
        var r = [];
        for (b = 0; b < nT; b++) r.push(1);
        out.push(r);
      }
      return out;
    }
    function rowBase() {
      var r = [];
      for (var b = 0; b < nT; b++) r.push(1);
      return r;
    }
    function cloneTau(tau) {
      var out = [], a, b;
      for (a = 0; a < 4; a++) {
        var r = [];
        for (b = 0; b < nT; b++) r.push(tau[a][b]);
        out.push(r);
      }
      return out;
    }
    function tauKey(tau, per) {
      var parts = [];
      for (var a = 0; a < 4; a++) {
        var p = [];
        for (var b = 0; b < per[a].length; b++) p.push(per[a][b] + ':' + tierOf(tau[a], per[a][b]));
        parts.push(itemSig[a] + '#' + p.join(','));
      }
      return parts.join('/');
    }
    function rowFeasible(a, tau, per) {
      var ths = [];
      for (var b = 0; b < per[a].length; b++) ths.push(tierOf(tau[a], per[a][b]));
      return tiersFeasible(cfg, ths);
    }
    /* 把某一件的某个目标临时改成 tier 后，该件的门槛组合是否仍然可行 */
    function rowFeasibleWith(a, tau, per, tIdx, tier) {
      var ths = [];
      for (var b = 0; b < per[a].length; b++) {
        ths.push(per[a][b] === tIdx ? tier : tierOf(tau[a], per[a][b]));
      }
      return tiersFeasible(cfg, ths);
    }

    function guaranteeOf(assign, tIdx, tau) {
      var g = 0;
      for (var a = 0; a < 4; a++) {
        if (!(assign[tIdx] & (1 << a))) continue;
        g += vOf(tIdx, tierOf(tau[a], tIdx));
      }
      return g;
    }
    function feasibleAll(assign, tau) {
      for (var tt = 0; tt < nT; tt++) if (guaranteeOf(assign, tt, tau) < norms[tt].targetBp) return false;
      return true;
    }
    function evalPlan(tau, per) {
      var total = 0, parts = [];
      for (var a = 0; a < 4; a++) {
        if (!per[a].length) { parts.push(null); continue; }
        var r = evalItem(a, tau[a], per[a]);
        if (!r.ok) return { ok: false, total: Infinity, parts: null };
        total += r.cost;
        parts.push(r);
      }
      return { ok: true, total: total, parts: parts };
    }

    /* 把门槛压到「仍然达标」的最低值（不改变可达性，只降成本） */
    function settleLower(assign, tau) {
      for (var pass = 0; pass < 2; pass++) {
        for (var tt = 0; tt < nT; tt++) {
          if (norms[tt].targetBp <= 0) continue;
          for (var a = 0; a < 4; a++) {
            if (!(assign[tt] & (1 << a))) continue;
            var others = 0;
            for (var s2 = 0; s2 < 4; s2++) {
              if (s2 === a || !(assign[tt] & (1 << s2))) continue;
              others += vOf(tt, tierOf(tau[s2], tt));
            }
            var mt = minTierFor(tt, norms[tt].targetBp - others);
            if (mt < tierOf(tau[a], tt)) tau[a][tt] = mt;
          }
        }
      }
      return tau;
    }

    /* ---- A. 所有目标都只要求"存在"：门槛全取 1 即可 ---- */
    function planExistence(assign, per) {
      var tau = newTau();
      var ev = evalPlan(tau, per);
      return ev.ok ? { ok: true, total: ev.total, tau: tau, parts: ev.parts, exact: true } : null;
    }

    /* ---- B. 只有一个权益总值目标：4 件之间做精确 DP ----
       每一件对目标的贡献 = v(τ)，成本 = 该件精确 MDP；DP 在截断到 Q 的累计贡献上取
       最小总成本，回溯得到各件门槛 —— 对「其他目标只需存在」的情形是全局最优。 */
    function planSingleTotal(assign, per, tStar) {
      var Q = norms[tStar].targetBp;
      var base = newTau();
      var parSums = [], parOpts = [], optsLayer = [];
      var cur = new Float64Array(Q + 1);
      for (q = 0; q <= Q; q++) cur[q] = Infinity;
      cur[0] = 0;

      for (var a = 0; a < 4; a++) {
        var next = new Float64Array(Q + 1);
        for (q = 0; q <= Q; q++) next[q] = Infinity;
        var parSum = new Int32Array(Q + 1), parOpt = new Int32Array(Q + 1);
        for (q = 0; q <= Q; q++) { parSum[q] = -1; parOpt[q] = -1; }
        var opts = null;

        if (!per[a].length) {
          for (q = 0; q <= Q; q++) { next[q] = cur[q]; parSum[q] = q; }
        } else if (per[a].indexOf(tStar) < 0) {
          var r0 = evalItem(a, base[a], per[a]);
          if (!r0.ok) return null;
          for (q = 0; q <= Q; q++) { if (!isFinite(cur[q])) continue; next[q] = cur[q] + r0.cost; parSum[q] = q; }
        } else {
          opts = [];
          var seen = {};
          for (var li = 0; li < usableTiers.length; li++) {
            var tr = usableTiers[li];
            var trial = cloneTau(base);
            trial[a][tStar] = tr;
            if (!rowFeasible(a, trial, per)) continue;
            var r2 = evalItem(a, trial[a], per[a]);
            if (!r2.ok) continue;
            var contrib = vOf(tStar, tr);
            if (seen[contrib] !== undefined) {
              if (opts[seen[contrib]].cost > r2.cost) {
                opts[seen[contrib]] = { tier: tr, contrib: contrib, cost: r2.cost };
              }
              continue;
            }
            seen[contrib] = opts.length;
            opts.push({ tier: tr, contrib: contrib, cost: r2.cost });
            if (budgetOut()) return null;
          }
          if (!opts.length) return null;
          for (q = 0; q <= Q; q++) {
            if (!isFinite(cur[q])) continue;
            for (var oi = 0; oi < opts.length; oi++) {
              var ns = q + opts[oi].contrib;
              if (ns > Q) ns = Q;
              var nc = cur[q] + opts[oi].cost;
              if (nc < next[ns]) { next[ns] = nc; parSum[ns] = q; parOpt[ns] = oi; }
            }
          }
        }
        parSums.push(parSum); parOpts.push(parOpt); optsLayer.push(opts);
        cur = next;
        if (budgetOut()) return null;
      }
      if (!isFinite(cur[Q])) return null;

      var tauOut = cloneTau(base);
      var sum = Q;
      for (a = 3; a >= 0; a--) {
        var ps = parSums[a][sum];
        var po = parOpts[a][sum];
        if (po >= 0 && optsLayer[a]) tauOut[a][tStar] = optsLayer[a][po].tier;
        sum = ps;
        if (sum < 0) return null;
      }
      var ev = evalPlan(tauOut, per);
      if (!ev.ok) return null;
      return { ok: true, total: ev.total, tau: tauOut, parts: ev.parts, exact: true };
    }

    /* ---- C. 多个带数值的目标：多起点 + 边际成本贪心 + 1-opt / 2-opt ---- */
    function planMultiTotal(assign, per, full) {
      var base = newTau();

      /* 贪心排序用的解析代理（只做排序，不参与最终成本）：
         抬一档门槛的边际成本 ≈ 1/P(≥tr) 的增量；目标词条已经在该件上时抬要求免费。
         这样「已有该词条、保留当前阶 0 消耗」天然排在最优位置。 */
      var tpNorm = [], tpSum = 0, tr0;
      for (tr0 = 0; tr0 < TIER_MAX; tr0++) {
        var pv = num((cfg.tierProbs || [])[tr0], 0);
        tpNorm.push(pv); tpSum += pv;
      }
      if (tpSum <= 0) tpSum = 1;
      for (tr0 = 0; tr0 < TIER_MAX; tr0++) tpNorm[tr0] = tpNorm[tr0] / tpSum;
      var pgCache = {};
      function pgOf(tier) {
        var m = Math.max(1, Math.min(TIER_MAX, Math.round(tier)));
        if (pgCache[m] !== undefined) return pgCache[m];
        var ssum = 0;
        for (var t2 = m - 1; t2 < TIER_MAX; t2++) ssum += tpNorm[t2];
        pgCache[m] = ssum;
        return ssum;
      }
      function marginalProxy(a, tIdx, tr) {
        var cur = curTierOf[a][tIdx];
        if (cur > 0 && tr <= cur) return 0;
        var eff = Math.max(tr, cur > 0 ? cur : 1);
        var prev = cur > 0 ? cur : 1;
        var d = 1 / Math.max(1e-9, pgOf(eff)) - 1 / Math.max(1e-9, pgOf(prev));
        return d > 0 ? d : 0;
      }

      function deficits(tau, out) {
        for (var tt = 0; tt < nT; tt++) out[tt] = norms[tt].targetBp - guaranteeOf(assign, tt, tau);
        return out;
      }
      var def = [];
      for (t = 0; t < nT; t++) def.push(0);

      /* 边际成本贪心：每 1 点保底数值的增量成本最低者先上 */
      function greedyFill(tau) {
        for (var iter = 0; iter < 96; iter++) {
          deficits(tau, def);
          var any = false;
          for (var tt = 0; tt < nT; tt++) if (def[tt] > 0) { any = true; break; }
          if (!any) return true;
          var best = null;
          for (var t2 = 0; t2 < nT; t2++) {
            if (def[t2] <= 0) continue;
            for (var a = 0; a < 4; a++) {
              if (!(assign[t2] & (1 << a))) continue;
              if (per[a].indexOf(t2) < 0) continue;
              var curT = tierOf(tau[a], t2);
              var curV = vOf(t2, curT);
              for (var li = 0; li < usableTiers.length; li++) {
                var tr = usableTiers[li];
                if (tr <= curT) continue;
                var gain = vOf(t2, tr) - curV;
                if (gain <= 0) continue;
                if (!rowFeasibleWith(a, tau, per, t2, tr)) continue;
                var dCost = marginalProxy(a, t2, tr);
                if (!isFinite(dCost)) continue;
                var ratio = dCost / Math.min(gain, def[t2]);
                if (best === null || ratio < best.ratio - 1e-12 ||
                    (Math.abs(ratio - best.ratio) <= 1e-12 && gain > best.gain)) {
                  best = { a: a, t: t2, tr: tr, ratio: ratio, gain: gain };
                }
              }
            }
          }
          if (best === null) return false;
          tau[best.a][best.t] = best.tr;
          if (budgetOut()) return false;
        }
        return false;
      }

      /* 局部精炼：1-opt 单件换档 + 2-opt 同一目标跨件搬动，全部用精确成本验收 */
      function refine(tau) {
        var cur = evalPlan(tau, per);
        if (!cur.ok) return null;
        var improved = true, rounds = 0;
        while (improved && rounds++ < 4 && !budgetOut()) {
          improved = false;

          /* --- 1-opt：单件单目标换档（只试「降到仍达标的最低档」与「再抬一档」两个候选，
                 真正的跨件搬运交给下面的 2-opt，避免把预算浪费在必然变贵的抬档上） --- */
          for (var a = 0; a < 4 && !budgetOut(); a++) {
            for (var qa = 0; qa < per[a].length; qa++) {
              var t3 = per[a][qa];
              var others = 0;
              for (var s2 = 0; s2 < 4; s2++) {
                if (s2 === a || !(assign[t3] & (1 << s2))) continue;
                others += vOf(t3, tierOf(tau[s2], t3));
              }
              var curT3 = tierOf(tau[a], t3);
              var cand1 = [];
              var lowT = minTierFor(t3, norms[t3].targetBp - others);
              if (lowT !== curT3) cand1.push(lowT);
              for (var li0 = 0; li0 < usableTiers.length; li0++) {
                if (usableTiers[li0] > curT3) { cand1.push(usableTiers[li0]); break; }
              }
              for (var ci3 = 0; ci3 < cand1.length; ci3++) {
                if (budgetOut()) break;
                var tr3 = cand1[ci3];
                if (tr3 === curT3) continue;
                if (others + vOf(t3, tr3) < norms[t3].targetBp) continue;
                var oldT = curT3;
                tau[a][t3] = tr3;
                if (!rowFeasible(a, tau, per)) { tau[a][t3] = oldT; continue; }
                var r = evalItem(a, tau[a], per[a]);
                if (!r.ok) { tau[a][t3] = oldT; continue; }
                var nt = cur.total - cur.parts[a].cost + r.cost;
                if (nt < cur.total - 1e-9) {
                  cur.total = nt; cur.parts[a] = r; improved = true; curT3 = tr3;
                } else {
                  tau[a][t3] = oldT;
                }
              }
            }
          }

          /* --- 2-opt：同一目标在两件之间搬动数值 --- */
          for (var t4 = 0; t4 < nT && !budgetOut(); t4++) {
            if (norms[t4].targetBp <= 0) continue;
            for (var a2 = 0; a2 < 4; a2++) {
              if (!(assign[t4] & (1 << a2))) continue;
              if (per[a2].indexOf(t4) < 0) continue;
              for (var b2 = a2 + 1; b2 < 4; b2++) {
                if (!(assign[t4] & (1 << b2))) continue;
                if (per[b2].indexOf(t4) < 0) continue;
                var others2 = 0;
                for (var s3 = 0; s3 < 4; s3++) {
                  if (s3 === a2 || s3 === b2) continue;
                  if (!(assign[t4] & (1 << s3))) continue;
                  others2 += vOf(t4, tierOf(tau[s3], t4));
                }
                var ta0 = tierOf(tau[a2], t4), tb0 = tierOf(tau[b2], t4);
                for (var l1 = 0; l1 < usableTiers.length; l1++) {
                  var ya = usableTiers[l1];
                  if (ya >= ta0) continue;
                  var needB = norms[t4].targetBp - others2 - vOf(t4, ya);
                  if (needB <= 0) continue;
                  var yb = minTierFor(t4, needB);
                  if (vOf(t4, ya) + vOf(t4, yb) < norms[t4].targetBp - others2) continue;
                  if (yb === tb0 && ya === ta0) continue;
                  var oa = tierOf(tau[a2], t4), ob = tierOf(tau[b2], t4);
                  if (budgetOut()) break;
                  tau[a2][t4] = ya; tau[b2][t4] = yb;
                  if (!rowFeasible(a2, tau, per) || !rowFeasible(b2, tau, per)) {
                    tau[a2][t4] = oa; tau[b2][t4] = ob; continue;
                  }
                  var ra = evalItem(a2, tau[a2], per[a2]);
                  var rb = evalItem(b2, tau[b2], per[b2]);
                  if (ra.ok && rb.ok) {
                    var nt2 = cur.total - cur.parts[a2].cost - cur.parts[b2].cost + ra.cost + rb.cost;
                    if (nt2 < cur.total - 1e-9) {
                      cur.total = nt2; cur.parts[a2] = ra; cur.parts[b2] = rb;
                      improved = true;
                      if (budgetOut()) break;
                      continue;
                    }
                  }
                  tau[a2][t4] = oa; tau[b2][t4] = ob;
                  if (budgetOut()) break;
                }
              }
            }
          }
        }
        return cur;
      }

      /* ---------- 多起点 ---------- */
      var seeds = [];
      seeds.push(newTau());   /* ① 保留当前：能不动就不动（0 消耗优先） */

      (function () {          /* ② 均衡分摊 */
        if (!full) return;
        var tau = newTau();
        for (var tt = 0; tt < nT; tt++) {
          var items = [];
          for (var a = 0; a < 4; a++) if (assign[tt] & (1 << a)) items.push(a);
          if (!items.length) continue;
          var Q = norms[tt].targetBp;
          var baseS = Math.floor(Q / items.length);
          var rem = Q - baseS * items.length;
          for (var q3 = 0; q3 < items.length; q3++) {
            tau[items[q3]][tt] = minTierFor(tt, baseS + (q3 < rem ? 1 : 0));
          }
        }
        seeds.push(tau);
      })();

      (function () {          /* ③ 集中：压到「已有该词条」的那一件（没有已有词条时不生成，必然退化） */
        if (!full) return;
        var anyCur = false, tau = newTau();
        for (var tt = 0; tt < nT; tt++) {
          var bestItem = -1, bestVal = -1;
          for (var a = 0; a < 4; a++) {
            if (!(assign[tt] & (1 << a))) continue;
            var val = curTierOf[a][tt] > 0 ? vOf(tt, curTierOf[a][tt]) : -1;
            if (val > bestVal) { bestVal = val; bestItem = a; }
          }
          if (bestItem < 0) continue;
          anyCur = true;
          tau[bestItem][tt] = minTierFor(tt, norms[tt].targetBp);
        }
        if (anyCur) seeds.push(tau);
      })();

      /* ④ 可行性修复起点：从全 1 出发，每次把「最容易抬档且不破坏同件数值唯一性」的
         那一件抬上去，直到产值凑够。保证只要问题本身可行就一定能给出可行方案，
         避免启发式在极端输入（如 4 件都要 3 条高数值）上误判为无解。 */
      (function () {
        var tau = newTau();
        for (var tt = 0; tt < nT; tt++) {
          if (norms[tt].targetBp <= 0) continue;
          for (var guard = 0; guard < 64; guard++) {
            if (guaranteeOf(assign, tt, tau) >= norms[tt].targetBp) break;
            var bestA = -1, bestTier = -1, bestGain = 0;
            for (var a = 0; a < 4; a++) {
              if (!(assign[tt] & (1 << a))) continue;
              if (per[a].indexOf(tt) < 0) continue;
              var curT = tierOf(tau[a], tt);
              var curV = vOf(tt, curT);
              for (var li = 0; li < usableTiers.length; li++) {
                var tr = usableTiers[li];
                if (tr <= curT) continue;
                if (!rowFeasibleWith(a, tau, per, tt, tr)) continue;
                var gain = vOf(tt, tr) - curV;
                if (gain > bestGain) { bestGain = gain; bestA = a; bestTier = tr; }
                break;
              }
            }
            if (bestA < 0) break;
            tau[bestA][tt] = bestTier;
          }
        }
        seeds.push(tau);
      })();

      /* 先用便宜的精确成本给各起点打分（不精炼），只对胜出的那个做 1-opt / 2-opt */
      var bestSeed = null, bestEv = null, seenKeys = {};
      for (var si = 0; si < seeds.length; si++) {
        var seed = seeds[si];
        settleLower(assign, seed);
        greedyFill(seed);
        settleLower(assign, seed);
        var key = tauKey(seed, per);
        if (seenKeys[key]) continue;
        seenKeys[key] = 1;
        if (!feasibleAll(assign, seed)) continue;
        if (budgetOut() && bestEv) break;
        var ev0 = evalPlan(seed, per);
        if (!ev0.ok) continue;
        if (!bestEv || ev0.total < bestEv.total - 1e-9) { bestEv = ev0; bestSeed = seed; }
      }
      if (!bestSeed) return null;
      if (!full || budgetOut() || !refine) {
        return { ok: true, total: bestEv.total, tau: bestSeed, parts: bestEv.parts, exact: false };
      }
      var fin = refine(bestSeed);
      if (!fin || !fin.ok) {
        return { ok: true, total: bestEv.total, tau: bestSeed, parts: bestEv.parts, exact: false };
      }
      return { ok: true, total: fin.total, tau: bestSeed, parts: fin.parts, exact: false };
    }

    /* ---- 分配枚举（含对称性去重） ---- */
    function keyStr(arr) {
      var out = [];
      for (var q = 0; q < arr.length; q++) out.push((arr[q] < 10 ? '0' : '') + arr[q]);
      return out.join(',');
    }
    var assignmentsTruncated = false;
    function enumerateAssignments() {
      var choices = [];
      var q2, msk;
      for (q2 = 0; q2 < nT; q2++) {
        var arr = [];
        for (msk = 1; msk < 16; msk++) if (pc(msk) === norms[q2].count) arr.push(msk);
        choices.push(arr);
      }
      var outA = [];
      var loads = [0, 0, 0, 0];
      var masks = [];
      var keys = [[], [], [], []];
      (function rec(ti2) {
        if (assignmentsTruncated) return;
        if (ti2 === nT) {
          for (var gi = 0; gi < groupItems.length; gi++) {
            var its = groupItems[gi];
            for (var q3 = 1; q3 < its.length; q3++) {
              if (keyStr(keys[its[q3 - 1]]) < keyStr(keys[its[q3]])) return;
            }
          }
          if (outA.length >= maxAssignments) { assignmentsTruncated = true; return; }
          var per = [[], [], [], []];
          for (var t2 = 0; t2 < nT; t2++) {
            for (var s2 = 0; s2 < 4; s2++) if (masks[t2] & (1 << s2)) per[s2].push(t2);
          }
          outA.push({ masks: masks.slice(), per: per });
          return;
        }
        var list = choices[ti2];
        var off = list.length ? (ti2 % list.length) : 0;
        for (var ci2 = 0; ci2 < list.length; ci2++) {
          var msk2 = list[(ci2 + off) % list.length], ok = true;
          for (var s3 = 0; s3 < 4; s3++) if ((msk2 & (1 << s3)) && loads[s3] + 1 > 3) { ok = false; break; }
          if (!ok) continue;
          masks.push(msk2);
          for (s3 = 0; s3 < 4; s3++) if (msk2 & (1 << s3)) { loads[s3]++; keys[s3].push(ti2); }
          rec(ti2 + 1);
          for (s3 = 0; s3 < 4; s3++) if (msk2 & (1 << s3)) { loads[s3]--; keys[s3].pop(); }
          masks.pop();
          if (assignmentsTruncated) return;
        }
      })(0);
      return outA;
    }

    var assignments = enumerateAssignments();
    if (!assignments.length) {
      return {
        ok: false,
        errors: ['无法把 ' + nT + ' 条目标词条分配到 4 件装备上（每件最多 3 个槽位）。']
      };
    }

    /* 分配优先级：先试「命中已有词条更多」且「负载更均衡」的分配 */
    (function () {
      for (var ai = 0; ai < assignments.length; ai++) {
        var asg = assignments[ai];
        var freeHits = 0, maxLoad = 0, spread = 0;
        for (var t5 = 0; t5 < nT; t5++) {
          var lc = 0;
          for (var s5 = 0; s5 < 4; s5++) {
            if (!(asg.masks[t5] & (1 << s5))) continue;
            lc++;
            if (curTierOf[s5][t5] > 0) freeHits++;
          }
          spread += norms[t5].count === 1 ? 1 : 0;
        }
        for (var s6 = 0; s6 < 4; s6++) maxLoad = Math.max(maxLoad, asg.per[s6].length);
        asg._rank = -(freeHits * 10) + maxLoad;
      }
      assignments.sort(function (a2, b2) { return a2._rank - b2._rank; });
    })();

    /* ---------------------------------------------------------------------
     * 13.3.1 跨件动态联动 DP
     *
     * 只有一个「带数值」的目标时，4 件之间可以真正联动：第 1 件洗出高分就
     * 能把后面几件的门槛放松，反之则要顶更高。
     *
     *   V_i(R) = min_τ { C_i(τ) + Σ_k P_i(T=k | τ) · V_{i+1}(max(0, R − v(k))) }
     *   V_m(0) = 0,  V_m(R > 0) = +∞
     *
     * 「指定件数」要求每件都必须带该词条，所以 R ≤ 0 时剩余件仍要按 τ = 1
     * 洗出词条种类（不能直接跳过）。
     * ------------------------------------------------------------------- */
    var dynItemCache = {};
    var dynItemSolves = 0;

    function dynItemData(itemIdx, tau, tStar, per) {
      var list = per[itemIdx];
      var key = itemSig[itemIdx] + '#' + list.join(',') + '@' + tau;
      if (dynItemCache[key] !== undefined) return dynItemCache[key];
      var reqs = [];
      for (var q = 0; q < list.length; q++) {
        reqs.push({ cands: [norms[list[q]].type], minTier: list[q] === tStar ? tau : 1 });
      }
      var r = evalItemWithDist(cfg, starts[itemIdx], reqs, norms[tStar].typeIdx);
      dynItemSolves++;
      dynItemCache[key] = r.ok ? r : null;
      return dynItemCache[key];
    }

    function dynSolveAssignment(assign, per, tStar) {
      var orderItems = [], a2;
      for (a2 = 0; a2 < 4; a2++) if (assign[tStar] & (1 << a2)) orderItems.push(a2);
      var m = orderItems.length;
      var Q = norms[tStar].targetBp;
      if (m === 0 || !(Q > 0)) return null;

      /* 洗练顺序：同初始态且同目标子集的部位做对称剪枝（全空且同目标时只剩 1 种） */
      var orders = [], seenOrder = {};
      (function perm(rest, cur) {
        if (!rest.length) {
          var sig = [];
          for (var q2 = 0; q2 < cur.length; q2++) sig.push(itemSig[cur[q2]] + '#' + per[cur[q2]].join(','));
          var key = sig.join('|');
          if (seenOrder[key]) return;
          seenOrder[key] = 1;
          orders.push(cur.slice());
          return;
        }
        for (var qi = 0; qi < rest.length; qi++) {
          var nx = rest.slice();
          var it = nx.splice(qi, 1)[0];
          cur.push(it); perm(nx, cur); cur.pop();
        }
      })(orderItems.slice(), []);

      /* 非 tStar 部位若背负了“仅要求存在”的目标，其固定期望消耗也必须计入总消耗 */
      var fixedOtherCost = 0, fixedOtherVec = [0, 0, 0, 0, 0], baseRow0 = rowBase();
      for (a2 = 0; a2 < 4; a2++) {
        if (assign[tStar] & (1 << a2)) continue;
        if (!per[a2].length) continue;
        var ro = evalItem(a2, baseRow0, per[a2]);
        if (!ro.ok) return null;
        fixedOtherCost += ro.cost;
        for (var co = 0; co < 5; co++) fixedOtherVec[co] += ro.vec[co];
      }

      var bestAll = null;
      for (var oi = 0; oi < orders.length; oi++) {
        var ord = orders[oi];
        var memo = {};
        var resolve = (function (mm) {
          return function (i2, R2) { return mm[i2 + '|' + R2]; };
        })(memo);

        function V(i2, R2) {
          var key2 = i2 + '|' + R2;
          if (memo[key2] !== undefined) return memo[key2];
          if (i2 >= m) {
            var fin = R2 <= 0 ? { cost: 0, vec: [0, 0, 0, 0, 0], tau: 1, dist: null } : null;
            memo[key2] = fin;
            return fin;
          }
          if (R2 <= 0) {
            /* 剩余件仍需「带住词条」：按 τ = 1 的最省成本累加 */
            var acc0 = { cost: 0, vec: [0, 0, 0, 0, 0], tau: 1, dist: null };
            for (var j = i2; j < m; j++) {
              var dj0 = dynItemData(ord[j], 1, tStar, per);
              if (!dj0) { memo[key2] = null; return null; }
              acc0.cost += dj0.cost;
              for (var c0 = 0; c0 < 5; c0++) acc0.vec[c0] += dj0.vec[c0];
            }
            memo[key2] = acc0;
            return acc0;
          }
          var bestLocal = null;
          for (var ci = 0; ci < usableTiers.length; ci++) {
            var tau = usableTiers[ci];
            var ths = [];
            for (var q3 = 0; q3 < per[ord[i2]].length; q3++) {
              ths.push(per[ord[i2]][q3] === tStar ? tau : 1);
            }
            if (!tiersFeasible(cfg, ths)) continue;
            var d = dynItemData(ord[i2], tau, tStar, per);
            if (!d) continue;
            var acc = { cost: d.cost, vec: d.vec.slice(), tau: tau, dist: d.distArr };
            var ok = true;
            for (var di = 0; di < d.distArr.length; di++) {
              var kk = d.distArr[di].k, pp = d.distArr[di].p;
              var R3 = R2 - vOf(tStar, kk);
              if (R3 < 0) R3 = 0;
              var sub = V(i2 + 1, R3);
              if (!sub) { ok = false; break; }
              acc.cost += pp * sub.cost;
              for (var c2 = 0; c2 < 5; c2++) acc.vec[c2] += pp * sub.vec[c2];
            }
            if (!ok) continue;
            if (!bestLocal || acc.cost < bestLocal.cost - 1e-12) bestLocal = acc;
          }
          memo[key2] = bestLocal;
          return bestLocal;
        }

        var root = V(0, Q);
        if (root) {
          var d0 = dynItemData(ord[0], root.tau, tStar, per);
          var totDynCost = root.cost + fixedOtherCost;
          if (d0 && (!bestAll || totDynCost < bestAll.cost - 1e-12)) {
            var totDynVec = root.vec.slice();
            for (var cv = 0; cv < 5; cv++) totDynVec[cv] += fixedOtherVec[cv];
            bestAll = {
              cost: totDynCost, vec: totDynVec, order: ord, m: m, Q: Q,
              tau0: root.tau, firstCost: d0.cost, firstDist: d0.distArr,
              firstCurTier: d0.curTier, memo: memo, resolve: resolve,
              dynTau: root.tau, dynDist: root.dist
            };
          }
        }
        if (budgetOut()) break;
      }
      return bestAll;
    }

    /* ---- 逐个分配求解 ---- */
    /* ---------------------------------------------------------------------
     * 13.3.2 双词条（2 个带数值的目标）精确跨件动态联动 DP
     *
     * 与单词条版本的区别：缺口变成二维 (R1, R2)，单件的终止结果是 (k1, k2) 的
     * 联合分布（由 evalItemWithJointDist2 精确给出；两个槽位独立抽样 →
     * 联合分布就是两条边缘分布之积）。
     *
     *   V_i(R1,R2) = min_{t1,t2} { C_i(t1,t2)
     *       + SUM_{k1,k2} P_i(k1,k2|t1,t2) * V_{i+1}(max(0,R1-v1(k1)), max(0,R2-v2(k2))) }
     *   V_m(0,0) = 0,  V_m(其它) = +inf
     *
     * 末件 i = m-1 走 O(1) 快路径：只要门槛本身的保底值就覆盖缺口，末件必定达标，
     * 于是直接取 (minTierFor(R1), minTierFor(R2)) 的精确单件成本。
     * 同一初始态的部位做对称顺序剪枝；非覆盖部位的固定消耗整体计入。
     * 全程细粒度回报 onProgress 并轮询 shouldStop()；触到状态/工作量护栏或用户中止
     * 时返回 null，由调用方优雅回退到已算出的静态最优可行方案。
     * ------------------------------------------------------------------- */
    var DYN2_STATE_MAX = unlimited ? Infinity : 400000; /* 有限预算下的二维状态表护栏；极限档放开并由 shouldStop() 控制 */
    var DYN2_WORK_MAX = unlimited ? Infinity : 6e8;     /* 有限预算下的支撑点展开护栏；极限档放开并由 shouldStop() 控制 */
    /* 本次分配是否因「状态表 / 支撑点展开次数 / 预算」护栏被截断：
       截断意味着该分配的二维 DP 不是完整精确解，调用方不能据此宣称精确收敛。 */
    var dyn2AbortFlag = false;

    function dynSolveAssignment2(assign2, per2, t1, t2) {
      dyn2AbortFlag = false;
      var orderItems = [], a2;
      for (a2 = 0; a2 < 4; a2++) {
        if ((assign2[t1] & (1 << a2)) || (assign2[t2] & (1 << a2))) orderItems.push(a2);
      }
      var m = orderItems.length;
      var Q1 = norms[t1].targetBp, Q2 = norms[t2].targetBp;
      if (m === 0 || !(Q1 > 0) || !(Q2 > 0)) return null;

      var topTier2 = usableTiers.length ? usableTiers[usableTiers.length - 1] : TIER_MAX;
      var v1Arr = new Int32Array(TIER_MAX + 1), v2Arr = new Int32Array(TIER_MAX + 1);
      for (var vt2 = 1; vt2 <= TIER_MAX; vt2++) { v1Arr[vt2] = vOf(t1, vt2); v2Arr[vt2] = vOf(t2, vt2); }
      var maxV1 = v1Arr[topTier2], maxV2 = v2Arr[topTier2];

      /* 洗练顺序：同初始态且同目标子集的部位做对称剪枝（全空且同目标时只剩 1 种） */
      var orders = [], seenOrder = {};
      (function perm(rest, cur) {
        if (!rest.length) {
          var sig = [];
          for (var q2 = 0; q2 < cur.length; q2++) sig.push(itemSig[cur[q2]] + '#' + per2[cur[q2]].join(','));
          var key = sig.join('|');
          if (seenOrder[key]) return;
          seenOrder[key] = 1;
          orders.push(cur.slice());
          return;
        }
        for (var qi = 0; qi < rest.length; qi++) {
          var nx = rest.slice();
          var it = nx.splice(qi, 1)[0];
          cur.push(it); perm(nx, cur); cur.pop();
        }
      })(orderItems.slice(), []);

      /* 非覆盖部位：若背负了「仅要求存在」的目标，其固定期望消耗整体计入 */
      var fixedOtherCost = 0, fixedOtherVec = [0, 0, 0, 0, 0], baseRow0 = rowBase();
      for (a2 = 0; a2 < 4; a2++) {
        if ((assign2[t1] & (1 << a2)) || (assign2[t2] & (1 << a2))) continue;
        if (!per2[a2].length) continue;
        var ro = evalItem(a2, baseRow0, per2[a2]);
        if (!ro.ok) return null;
        fixedOtherCost += ro.cost;
        for (var co = 0; co < 5; co++) fixedOtherVec[co] += ro.vec[co];
      }

      /* 单件双词条数据（记忆化）：{cost, vec, distArr:[{k1,k2,p}], _minV1, _minV2, ...} */
      var itemCache = {}, itemCount = 0;
      function itemData(itemIdx, tau1, tau2) {
        var list = per2[itemIdx];
        var has1 = list.indexOf(t1) >= 0, has2 = list.indexOf(t2) >= 0;
        var key = itemSig[itemIdx] + '#' + list.join(',') + '@' + (has1 ? tau1 : 0) + ',' + (has2 ? tau2 : 0);
        if (itemCache[key] !== undefined) return itemCache[key];
        var reqs = [], ths = [];
        for (var q = 0; q < list.length; q++) {
          var mt = 1;
          if (has1 && list[q] === t1) mt = tau1;
          else if (has2 && list[q] === t2) mt = tau2;
          reqs.push({ cands: [norms[list[q]].type], minTier: mt });
          ths.push(mt);
        }
        var out = null;
        if (tiersFeasible(cfg, ths)) {
          var r = evalItemWithJointDist2(cfg, starts[itemIdx], reqs, norms[t1].typeIdx, norms[t2].typeIdx);
          if (r && r.ok) {
            var mv1 = Infinity, mv2 = Infinity;
            for (var dmi = 0; dmi < r.distArr.length; dmi++) {
              var dp0 = r.distArr[dmi];
              var dv1 = dp0.k1 > 0 ? vOf(t1, dp0.k1) : 0;
              var dv2 = dp0.k2 > 0 ? vOf(t2, dp0.k2) : 0;
              if (dv1 < mv1) mv1 = dv1;
              if (dv2 < mv2) mv2 = dv2;
            }
            r._minV1 = isFinite(mv1) ? mv1 : 0;
            r._minV2 = isFinite(mv2) ? mv2 : 0;
            out = r;
          }
        }
        itemCache[key] = out;
        itemCount++;
        return out;
      }

      /* 每一套顺序一个独立的求解作用域（memo / 中止标志互不串味） */
      function makeOrderSolver(ord) {
        var st = { memo: new Map(), count: 0, hits: 0, work: 0, aborted: false };
        var EMPTY = { cost: 0, vec: [0, 0, 0, 0, 0], tau1: 1, tau2: 1 };
        var keyMul = Q2 + 1;
        function vkey(i2, R1, R2) { return (i2 * (Q1 + 1) + R1) * keyMul + R2; }
        /* 后缀最大可达基点 + 每阶段覆盖标记（用于 O(1) 无损不可达剪枝） */
        var cov1 = new Array(m), cov2 = new Array(m);
        var sufMax1 = new Array(m + 1), sufMax2 = new Array(m + 1);
        sufMax1[m] = 0; sufMax2[m] = 0;
        for (var si = m - 1; si >= 0; si--) {
          cov1[si] = per2[ord[si]].indexOf(t1) >= 0;
          cov2[si] = per2[ord[si]].indexOf(t2) >= 0;
          sufMax1[si] = sufMax1[si + 1] + (cov1[si] ? maxV1 : 0);
          sufMax2[si] = sufMax2[si + 1] + (cov2[si] ? maxV2 : 0);
        }
        /* 末件 O(1) 查表：minTier + 256 格结果缓存，避免热路径重复字符串拼接与对象分配 */
        var lastMt1 = new Int32Array(maxV1 + 2), lastMt2 = new Int32Array(maxV2 + 2);
        for (var lm1 = 0; lm1 <= maxV1; lm1++) lastMt1[lm1] = lm1 <= 0 ? 1 : minTierFor(t1, lm1);
        for (var lm2 = 0; lm2 <= maxV2; lm2++) lastMt2[lm2] = lm2 <= 0 ? 1 : minTierFor(t2, lm2);
        var lastCache = new Array(256);
        var stageCache = new Array(m);
        for (var sc0 = 0; sc0 < m; sc0++) stageCache[sc0] = new Array(256);
        function stageItemData(sIdx, ta1, ta2) {
          var slot = (ta1 << 4) | ta2;
          var cached = stageCache[sIdx][slot];
          if (cached !== undefined) return cached;
          var dRes = itemData(ord[sIdx], ta1, ta2);
          stageCache[sIdx][slot] = dRes;
          return dRes;
        }
        function lastFast(R1, R2) {
          var lIdx = m - 1;
          if ((R1 > 0 && !cov1[lIdx]) || (R2 > 0 && !cov2[lIdx])) return null;
          var lf1 = (R1 <= 0) ? 1 : lastMt1[R1];
          var lf2 = (R2 <= 0) ? 1 : lastMt2[R2];
          var lcKey = (lf1 << 4) | lf2;
          var lcHit = lastCache[lcKey];
          if (lcHit !== undefined) return lcHit;
          var ldf = stageItemData(lIdx, lf1, lf2);
          var lcVal = ldf ? { cost: ldf.cost, vec: ldf.vec.slice(), tau1: lf1, tau2: lf2, dist: ldf.distArr } : null;
          lastCache[lcKey] = lcVal;
          return lcVal;
        }

        function V2(i2, R1, R2) {
          if (st.aborted) return null;
          if (i2 >= m) return (R1 <= 0 && R2 <= 0) ? EMPTY : null;
          /* 无损不可达剪枝：剩余件全取最高阶也凑不够缺口 → 必定无解，直接返回 */
          if (R1 > sufMax1[i2] || R2 > sufMax2[i2]) return null;

          /* 末件 O(1) 快路径：门槛本身的保底值就覆盖缺口 → 必定达标。
             非调试模式下（且 i2 > 0）直接走 256 格结果表，不把数万基点对写进 memo。 */
          if (i2 === m - 1 && i2 > 0 && !opts.debug) {
            return lastFast(R1, R2);
          }

          var kk = vkey(i2, R1, R2);
          var hit = st.memo.get(kk);
          if (hit !== undefined) return hit;

          /* 细粒度进度 + 中止检查：每 64 个新状态回报一次
             （shouldStop 在 budgetOut 内部还有 40ms 节流，不会拖慢主循环） */
          st.hits++;
          if (st.hits > DYN2_STATE_MAX) { dyn2AbortFlag = true; st.aborted = true; return null; }
          if ((st.hits & 0x3f) === 0) {
            dyn2States = st.count; dyn2Stage = i2; dyn2Stages = m;
            emitProgress('dynamic');
            if (budgetOut()) { dyn2AbortFlag = true; st.aborted = true; return null; }
          }

          if (R1 <= 0 && R2 <= 0) {
            /* 数值目标已满足，剩余件仍需「带住词条」：按门槛 1 的最省成本累加 */
            var acc0 = { cost: 0, vec: [0, 0, 0, 0, 0], tau1: 1, tau2: 1 };
            for (var j = i2; j < m; j++) {
              var dj0 = stageItemData(j, 1, 1);
              if (!dj0) { st.memo.set(kk, null); st.count++; return null; }
              acc0.cost += dj0.cost;
              for (var c0 = 0; c0 < 5; c0++) acc0.vec[c0] += dj0.vec[c0];
            }
            st.memo.set(kk, acc0); st.count++;
            return acc0;
          }

          /* 末件 O(1) 快路径（仅 m===1 或 debug 导出策略表时走此分支并记入 memo） */
          if (i2 === m - 1) {
            var fastOut = lastFast(R1, R2);
            st.memo.set(kk, fastOut); st.count++;
            return fastOut;
          }

          var bestLocal = null;
          /* 未覆盖某维或该维缺口已清零时，该维门槛固定为 1（避免 15 倍冗余枚举） */
          var list1 = (!cov1[i2] || R1 <= 0) ? [1] : usableTiers;
          var list2 = (!cov2[i2] || R2 <= 0) ? [1] : usableTiers;
          var nextMax1 = sufMax1[i2 + 1], nextMax2 = sufMax2[i2 + 1];
          for (var i1 = 0; i1 < list1.length && !st.aborted; i1++) {
            var ta1 = list1[i1];
            for (var i2b = 0; i2b < list2.length; i2b++) {
              var ta2 = list2[i2b];
              var d = stageItemData(i2, ta1, ta2);
              if (!d) continue;
              /* 无损可行性预检：若该门槛下最低终止点已导致后续无解，则整条分布必然不可行 */
              if (R1 - d._minV1 > nextMax1 || R2 - d._minV2 > nextMax2) continue;
              var acc = { cost: d.cost, vec: d.vec.slice(), tau1: ta1, tau2: ta2, dist: d.distArr };
              var ok = true;
              for (var di = 0; di < d.distArr.length; di++) {
                var pt = d.distArr[di];
                var n1 = R1 - v1Arr[pt.k1]; if (n1 < 0) n1 = 0;
                var n2 = R2 - v2Arr[pt.k2]; if (n2 < 0) n2 = 0;
                var sub = V2(i2 + 1, n1, n2);
                st.work++;
                if ((st.work & 0xffff) === 0) {
                  dyn2States = st.count; dyn2Stage = i2; dyn2Stages = m;
                  emitProgress('dynamic');
                  if (budgetOut()) { dyn2AbortFlag = true; st.aborted = true; ok = false; break; }
                }
                if (!sub) { ok = false; break; }
                acc.cost += pt.p * sub.cost;
                for (var c2 = 0; c2 < 5; c2++) acc.vec[c2] += pt.p * sub.vec[c2];
              }
              if (!ok) continue;
              if (!bestLocal || acc.cost < bestLocal.cost - 1e-12) bestLocal = acc;
              if (st.work > DYN2_WORK_MAX) { dyn2AbortFlag = true; st.aborted = true; break; }
            }
          }
          st.memo.set(kk, bestLocal); st.count++;
          return bestLocal;
        }

        st.V2 = V2;
        return st;
      }

      var bestAll = null;
      for (var oi = 0; oi < orders.length; oi++) {
        var ord = orders[oi];
        var solver = makeOrderSolver(ord);
        dyn2Stage = 0; dyn2Stages = m;
        var root = solver.V2(0, Q1, Q2);
        dyn2States = solver.count;
        if (solver.aborted) { dyn2AbortFlag = true; return null; }
        if (!root) continue;
        var d0 = itemData(ord[0], root.tau1, root.tau2);
        if (!d0) continue;
        var totCost = root.cost + fixedOtherCost;
        if (!bestAll || totCost < bestAll.cost - 1e-12) {
          var totVec = root.vec.slice();
          for (var cv = 0; cv < 5; cv++) totVec[cv] += fixedOtherVec[cv];
          bestAll = {
            cost: totCost, vec: totVec, order: ord, m: m, Q1: Q1, Q2: Q2,
            tau1: root.tau1, tau2: root.tau2, firstCost: d0.cost, firstDist: d0.distArr,
            memo: solver.memo, resolve: solver.V2, memoCount: solver.count,
            workCount: solver.work, itemSolves: itemCount
          };
        }
        if (budgetOut()) break;
      }
      return bestAll;
    }

    var bestSol = null, bestAssign = null, searched = 0;
    var bestStonesSoFar = Infinity;
    /* 动态联动 DP 阶段的覆盖计数与截断标记（收尾判定 exact / termination 时使用）：
       dynSearched / dynTruncated   → 单词条跨件动态联动 DP
       dyn2Searched / dyn2Truncated → 双词条二维跨件动态联动 DP
       「覆盖」= 该候选分配已经被动态 DP 完整求解过（中途触发护栏 / 预算则记为截断）。 */
    var dynSearched = 0, dynTruncated = false;
    var dyn2Searched = 0, dyn2Truncated = false;
    var wantDynamic1 = (activeTotal.length === 1) && (opts.mode !== 'static');
    /* 双词条跨件动态联动 DP 只在「极限」（不限时）档启用；fast 档回退静态以保证响应速度 */
    var wantDynamic2 = (activeTotal.length === 2) && (opts.mode !== 'static') && (unlimited || effortName === 'extreme');
    var wantDynamic = wantDynamic1;
    var dyn2States = 0, dyn2Stage = 0, dyn2Stages = 0;
    var dynBest = null, dynBestAssign = null;
    var dyn2Best = null, dyn2BestAssign = null;
    emitProgress('start', true);
    for (i = 0; i < assignments.length; i++) {
      if (searched >= maxAssignmentEvals) break;
      if (budgetOut() && bestSol) break;
      var asg2 = assignments[i];
      searched++;
      emitProgress('assignment');
      var sol = null;
      if (activeTotal.length === 0) {
        sol = planExistence(asg2.masks, asg2.per);
      } else if (activeTotal.length === 1) {
        sol = planSingleTotal(asg2.masks, asg2.per, activeTotal[0]);
        if (!sol) sol = planMultiTotal(asg2.masks, asg2.per, false);
      } else {
        sol = planMultiTotal(asg2.masks, asg2.per, false);
      }
      if (!sol || !sol.ok) continue;
      plansCompleted++;
      if (!bestSol || sol.total < bestSol.total - 1e-9) {
        bestSol = sol; bestAssign = asg2;
        if (sol.total < bestStonesSoFar) { bestStonesSoFar = sol.total; emitProgress('improved', true); }
      }
    }
    if (!bestSol || !bestAssign) {
      return {
        ok: false,
        errors: ['当前初始状态与目标组合无法达成：请检查是否有件装备锁死了非目标词条，或目标数值要求过高。']
      };
    }

    /* ---- 收尾打磨：对胜出的分配补齐全部起点并做 1-opt / 2-opt ---- */
    if (!bestSol.exact && !budgetOut()) {
      emitProgress('polish');
      var polished = planMultiTotal(bestAssign.masks, bestAssign.per, true);
      if (polished && polished.ok && polished.total <= bestSol.total + 1e-9) {
        bestSol = polished;
        plansCompleted++;
        if (polished.total < bestStonesSoFar) { bestStonesSoFar = polished.total; emitProgress('improved', true); }
      }
    }

    /* ---------------------------------------------------------------------
     * 13.3.3 3+ 个带数值目标（8 词条以上 / 9~12 槽）· 极限档精确分支定界
     *
     * 这类输入每件最多背 3 个目标，单件门槛组合是 15^3 量级，静态路径只能给启发式。
     * 极限档（unlimited）在启发式给出可行上界之后，对「全部候选分配 × 每件门槛组合」
     * 做精确分支定界 —— 所有下界都无损，剪掉的枝一定不含更优解：
     *   ① 单件「该维门槛 ≥ τ」的精确后缀最小成本 lbD[b][j][τ]
     *     = min{ cost(o) | o ∈ 本件在当前分配下的完整组合表, o.j ≥ τ }。
     *     ⚠ 不能用「只求该目标的单目标成本」当下界：含预锁定词条的初始态下，
     *     锁定槽位在单目标模型里被当作 JUNK、在多目标模型里可能是已满足的目标，
     *     实测 [atk≥13] 成本 78.4516 > [atk≥13, elite≥10] 的 77.1936 —— 单目标成本
     *     会高估多目标成本、导致错剪最优解。直接由完整组合表取 min 后，按定义
     *     cost(o) ≥ lbD[j][tier(o)]，任意初始态下都不可能高估。
     *   ② 后缀最大贡献 sufMax[pos][t]：剩余缺口超过「本件及以后覆盖它的件」的最大贡献
     *     → 该枝判死；据此得到本件最低合法门槛 minTau。
     *   ③ 枚举上界：同一 bnbPer 下若 cost 对某一维门槛单调不减（运行时用组合表校验），
     *     该维压到 minTierFor(剩余缺口)（再抬档只是白花钱）；若校验发现非单调
     *     （预锁定/已满足词条会改变阶段一的 band 结构，确有反例），该维放开到最高可用阶，
     *     绝不丢更便宜的高档位；末覆盖件同理仅在单调时才 O(1) 定档。
     *   ④ 剩余件下界 = Σ 每件在 minTau 下的 max_j lbD[b][j][minTau_j]（无损）；
     *     另有拉格朗日界 = Σ_b min_o(cost − λ·v) + λ·剩余缺口（λ ≥ 0 的覆盖约束松弛，
     *     对任意 λ 都成立；λ 用坐标上升求，比 ④ 更紧、剪枝更强）；
     *   ⑤ 累计成本 + 剩余下界 ≥ 当前全局最好解 → 剪枝。
     * 完整搜索全部候选分配且未触发 shouldStop / 预算 / 护栏 → exact = true；
     * 中途被中止 → 保留已找到的最优可行方案，如实标记 stopped / 预算 / 近似。
     * 单件成本表按「初始态签名 + 目标列表」缓存，同初始态的件直接复用。
     * ------------------------------------------------------------------- */
    var bnbDone = false, bnbTruncated = false, bnbSearched = 0, bnbNodes = 0;
    /* 极限档（unlimited）精确分支定界适用范围：
       · 3+ 个带数值目标（无论全局计算还是单件逐个计算）；
       · 2 个带数值目标且指定 mode='static'（单件逐个计算）：此时不跑二维动态联动 DP，
         用精确分支定界即可求出静态分件定档的全局最优解，不再停留在启发式近似。 */
    var wantBnb = unlimited && (activeTotal.length >= 3 || (activeTotal.length === 2 && opts.mode === 'static'));
    if (wantBnb) {
      var BNB_C_GRID = [0, 0.02, 0.05, 0.1, 0.2, 0.35, 0.5, 0.7, 0.9, 1.2];
      /* 极限档（unlimited）不设人为的求解次数或节点硬上限，避免 4 件各异或 4+ 目标时
         静默截断回退近似；中止完全由 shouldStop() / 显式预算 budgetOut() 控制。 */
      var BNB_SOLVE_MAX = unlimited ? Infinity : 20000;
      var BNB_NODE_MAX = unlimited ? Infinity : 3e7;
      var bnbU = usableTiers.length;
      var bnbPow = [1, bnbU, bnbU * bnbU, bnbU * bnbU * bnbU];
      var bnbUidx = [];
      for (var bnbUi = 0; bnbUi <= TIER_MAX; bnbUi++) bnbUidx.push(-1);
      for (var bnbUj = 0; bnbUj < bnbU; bnbUj++) bnbUidx[usableTiers[bnbUj]] = bnbUj;
      var bnbTopTier = usableTiers[bnbU - 1];
      var bnbLowTier = usableTiers[0];

      /* 每个目标的阶数数值表 + 「至少 need 对应的最小可用门槛」表（热路径 O(1) 查表） */
      var bnbV = [], bnbMaxVT = [], bnbMt = [];
      for (t = 0; t < nT; t++) {
        var bnbVRow = [], bnbVMax = 0;
        for (var bnbTr = 1; bnbTr <= TIER_MAX; bnbTr++) {
          var bnbTv = vOf(t, bnbTr);
          bnbVRow.push(bnbTv);
          if (bnbTr === bnbTopTier) bnbVMax = bnbTv;
        }
        bnbV.push(bnbVRow);
        bnbMaxVT.push(bnbVMax);
        var bnbMtArr = new Int32Array(bnbVMax + 2);
        var bnbCand = bnbTopTier;
        for (var bnbNn = bnbVMax; bnbNn >= 0; bnbNn--) {
          var bnbCIdx = bnbUidx[bnbCand];
          while (bnbCIdx > 0) {
            var bnbPrevTier = usableTiers[bnbCIdx - 1];
            if (bnbVRow[bnbPrevTier - 1] >= bnbNn) { bnbCand = bnbPrevTier; bnbCIdx--; } else break;
          }
          bnbMtArr[bnbNn] = bnbCand;
        }
        bnbMt.push(bnbMtArr);
      }
      function bnbMinTier(tIdx, need) {
        if (!(need > 0)) return bnbLowTier;
        if (need > bnbMaxVT[tIdx]) return bnbTopTier;
        return bnbMt[tIdx][Math.round(need)];
      }

      /* 单件门槛组合表：索引 = Σ uidx(tier_i)·U^(m-1-i)；不可行组合占位 null。
         传了 opts.sharedCache 时放进调用方的缓存；否则默认放进引擎级 BNB_OPT_MEMO，
         这样同一页面/Worker 内换目标数值重算时不必再跑 15^3 次单件求解。 */
      var bnbShared = (opts.sharedCache && typeof opts.sharedCache === 'object') ? opts.sharedCache : null;
      if (bnbShared && !bnbShared.bnbOptions) bnbShared.bnbOptions = {};
      var bnbOptCache = bnbShared ? bnbShared.bnbOptions : BNB_OPT_MEMO.map;
      var bnbOptSolves = 0;
      function bnbOptionsOf(itemIdx, list) {
        /* 键里带上目标「种类」及该种类阶数数值签名，跨调用/换数值均不串味 */
        var bnbTypes = [], bnbValParts = [];
        for (var bnbTq = 0; bnbTq < list.length; bnbTq++) {
          var bnbTt = list[bnbTq];
          bnbTypes.push(norms[bnbTt].type);
          bnbValParts.push(bnbV[bnbTt].join(','));
        }
        var bnbK2 = cfgEvalSig + '#' + itemSig[itemIdx] + '#' + bnbTypes.join(',') + '#' + bnbValParts.join(';');
        if (bnbOptCache[bnbK2] !== undefined) return bnbOptCache[bnbK2];
        var bnbM2 = list.length, bnbOut = new Array(bnbPow[bnbM2]), bnbCur0 = [], bnbRow1 = rowBase();
        var bnbAb = false;
        (function recOpt(li, idx) {
          if (bnbAb) return;
          if (li === bnbM2) {
            for (var bnbQ1 = 0; bnbQ1 < bnbM2; bnbQ1++) bnbRow1[list[bnbQ1]] = bnbCur0[bnbQ1];
            var bnbR1 = evalItem(itemIdx, bnbRow1, list);
            bnbOptSolves++;
            if (bnbR1 && bnbR1.ok) {
              var bnbVV = [];
              for (var bnbQ2 = 0; bnbQ2 < bnbM2; bnbQ2++) bnbVV.push(bnbV[list[bnbQ2]][bnbCur0[bnbQ2] - 1]);
              bnbOut[idx] = { cost: bnbR1.cost, v: bnbVV };
            }
            if ((bnbOptSolves & 0x0f) === 0) {
              emitProgress('polish');
              if (budgetOut() || bnbOptSolves > BNB_SOLVE_MAX) bnbAb = true;
            }
            return;
          }
          for (var bnbQ3 = 0; bnbQ3 < bnbU; bnbQ3++) {
            bnbCur0.push(usableTiers[bnbQ3]);
            recOpt(li + 1, idx + bnbQ3 * bnbPow[bnbM2 - 1 - li]);
            bnbCur0.pop();
            if (bnbAb) return;
          }
        })(0, 0);
        if (bnbAb) return null;
        if (bnbOptCache === BNB_OPT_MEMO.map && BNB_OPT_MEMO.count + bnbOut.length >= BNB_OPT_MEMO_MAX) {
          BNB_OPT_MEMO.map = {};
          bnbOptCache = BNB_OPT_MEMO.map;
          BNB_OPT_MEMO.count = 0;
        }
        bnbOptCache[bnbK2] = bnbOut;
        if (bnbOptCache === BNB_OPT_MEMO.map) BNB_OPT_MEMO.count += bnbOut.length;
        return bnbOut;
      }

      var bnbBestTotal = bestSol.total;
      var bnbBestTau = bestSol.tau ? cloneTau(bestSol.tau) : newTau();
      var bnbBestAssign = bestAssign;
      var bnbMaxCost = 0;

      for (var bnbAi = 0; bnbAi < assignments.length; bnbAi++) {
        if (bnbTruncated) break;
        var bnbAsg = assignments[bnbAi];
        var bnbPer = bnbAsg.per;
        if (budgetOut()) { bnbTruncated = true; break; }

        /* ① 先用完整启发式（多起点 + 1-opt / 2-opt）给这一分配一个紧凑初始上界 */
        var bnbInc = planMultiTotal(bnbAsg.masks, bnbPer, true);
        if (bnbInc && bnbInc.ok) {
          plansCompleted++;
          if (bnbInc.total < bnbBestTotal - 1e-9) {
            bnbBestTotal = bnbInc.total;
            bnbBestTau = cloneTau(bnbInc.tau);
            bnbBestAssign = bnbAsg;
            if (bnbInc.total < bestStonesSoFar) { bestStonesSoFar = bnbInc.total; emitProgress('improved', true); }
          }
        }
        if (budgetOut()) { bnbTruncated = true; break; }

        /* ② 本分配的单件门槛组合表 */
        var bnbOpts = [], bnbInfeasible = false;
        for (var bnbA = 0; bnbA < 4; bnbA++) {
          var bnbListA = bnbPer[bnbA];
          if (!bnbListA.length) { bnbOpts.push(null); continue; }
          var bnbArrA = bnbOptionsOf(bnbA, bnbListA);
          if (bnbArrA === null) { bnbTruncated = true; break; }
          var bnbAny = false;
          for (var bnbCi = 0; bnbCi < bnbArrA.length; bnbCi++) {
            if (bnbArrA[bnbCi]) {
              bnbAny = true;
              if (bnbArrA[bnbCi].cost > bnbMaxCost) bnbMaxCost = bnbArrA[bnbCi].cost;
            }
          }
          if (!bnbAny) bnbInfeasible = true;
          bnbOpts.push(bnbArrA);
        }
        if (bnbTruncated) break;
        if (bnbInfeasible) { bnbSearched++; continue; }

        /* ③ 拉格朗日乘子：坐标上升最大化 L(λ) = Σ_b min_o(cost − λ·v) + λ·Q（λ ≥ 0） */
        var bnbK = activeTotal.length;
        var bnbLam = [];
        for (var bnbL0 = 0; bnbL0 < bnbK; bnbL0++) bnbLam.push(0);
        var bnbPosMap = [];
        for (var bnbA2 = 0; bnbA2 < 4; bnbA2++) {
          var bnbPmRow = [];
          for (var bnbK0 = 0; bnbK0 < bnbK; bnbK0++) bnbPmRow.push(bnbPer[bnbA2].indexOf(activeTotal[bnbK0]));
          bnbPosMap.push(bnbPmRow);
        }
        var bnbM = [0, 0, 0, 0];
        var bnbMOf = function (bIdx, lamV) {
          var arr = bnbOpts[bIdx];
          if (!arr) return 0;
          var mn = Infinity, pm = bnbPosMap[bIdx], kk = pm.length;
          for (var bi = 0; bi < arr.length; bi++) {
            var o = arr[bi];
            if (!o) continue;
            var rc = o.cost;
            for (var ki = 0; ki < kk; ki++) {
              var pi = pm[ki];
              if (pi >= 0) rc -= lamV[ki] * o.v[pi];
            }
            if (rc < mn) mn = rc;
          }
          return mn === Infinity ? 0 : mn;
        };
        var bnbLagrOf = function (lamV) {
          var sum = 0;
          for (var b5 = 0; b5 < 4; b5++) sum += bnbMOf(b5, lamV);
          for (var k5 = 0; k5 < bnbK; k5++) sum += lamV[k5] * norms[activeTotal[k5]].targetBp;
          return sum;
        };
        var bnbLagrBest = bnbLagrOf(bnbLam);
        for (var bnbRr = 0; bnbRr < 3; bnbRr++) {
          for (var bnbK1b = 0; bnbK1b < bnbK; bnbK1b++) {
            var bnbScale = (bnbMaxCost + 1) / Math.max(1, norms[activeTotal[bnbK1b]].targetBp);
            var bnbBestC = bnbLam[bnbK1b], bnbBestV = bnbLagrBest;
            for (var bnbG = 0; bnbG < BNB_C_GRID.length; bnbG++) {
              bnbLam[bnbK1b] = BNB_C_GRID[bnbG] * bnbScale;
              var bnbLv = bnbLagrOf(bnbLam);
              if (bnbLv > bnbBestV + 1e-12) { bnbBestV = bnbLv; bnbBestC = bnbLam[bnbK1b]; }
            }
            bnbLam[bnbK1b] = bnbBestC;
            bnbLagrBest = bnbLagrOf(bnbLam);
          }
          if (budgetOut()) { bnbTruncated = true; break; }
        }
        if (bnbTruncated) break;
        for (var bnbA3 = 0; bnbA3 < 4; bnbA3++) bnbM[bnbA3] = bnbMOf(bnbA3, bnbLam);

        /* ④ 单件「该维门槛 ≥ tier」的精确后缀最小成本下界（直接取自 bnbOpts 自身）
           + 同一 bnbPer 下 cost 对各维门槛的单调性检查（决定枚举上界能否安全收窄）。
           旧实现用「只求该目标的单目标成本」当下界，含预锁定词条时会高估（反例见 13.3.3
           注释），改为对完整组合表做 1 遍线性扫描 + 倒序后缀 min：零额外单件求解，
           且由定义 cost(o) ≥ lbD[j][tier(o)] 恒成立。 */
        var bnbLbD = [], bnbMono = [];
        for (var bnbA4 = 0; bnbA4 < 4; bnbA4++) {
          var bnbArr4 = bnbOpts[bnbA4];
          var bnbM4 = bnbPer[bnbA4].length;
          var bnbLd4 = [], bnbMo4 = [];
          for (var bnbJ4 = 0; bnbJ4 < bnbM4; bnbJ4++) {
            var bnbStep4 = bnbPow[bnbM4 - 1 - bnbJ4];
            var bnbExact4 = new Array(bnbU);
            for (var bnbUu4 = 0; bnbUu4 < bnbU; bnbUu4++) bnbExact4[bnbUu4] = Infinity;
            var bnbMono4 = true;
            for (var bnbIx4 = 0; bnbIx4 < bnbArr4.length; bnbIx4++) {
              var bnbO4 = bnbArr4[bnbIx4];
              var bnbUj4 = Math.floor(bnbIx4 / bnbStep4) % bnbU;
              if (!bnbO4) continue;
              if (bnbO4.cost < bnbExact4[bnbUj4]) bnbExact4[bnbUj4] = bnbO4.cost;
              if (bnbUj4 + 1 < bnbU) {
                var bnbO4n = bnbArr4[bnbIx4 + bnbStep4];
                if (bnbO4n && bnbO4n.cost < bnbO4.cost - 1e-12) bnbMono4 = false;
              }
            }
            var bnbLbArr4 = new Array(TIER_MAX + 1);
            var bnbRun4 = Infinity;
            for (var bnbUu5 = bnbU - 1; bnbUu5 >= 0; bnbUu5--) {
              if (bnbExact4[bnbUu5] < bnbRun4) bnbRun4 = bnbExact4[bnbUu5];
              bnbLbArr4[usableTiers[bnbUu5]] = bnbRun4;
            }
            for (var bnbTi5 = 0; bnbTi5 < bnbLowTier; bnbTi5++) bnbLbArr4[bnbTi5] = bnbLbArr4[bnbLowTier];
            bnbLd4.push(bnbLbArr4);
            bnbMo4.push(bnbMono4);
          }
          bnbLbD.push(bnbLd4);
          bnbMono.push(bnbMo4);
        }

        /* ⑤ 后缀最大贡献（remMax 剪枝 + 每件 minTau） */
        var bnbSuf = [];
        for (var bnbS0 = 0; bnbS0 <= 4; bnbS0++) {
          var bnbSRow = [];
          for (t = 0; t < nT; t++) bnbSRow.push(0);
          bnbSuf.push(bnbSRow);
        }
        for (var bnbS1 = 3; bnbS1 >= 0; bnbS1--) {
          for (t = 0; t < nT; t++) {
            bnbSuf[bnbS1][t] = bnbSuf[bnbS1 + 1][t] +
              (bnbPer[bnbS1].indexOf(t) >= 0 ? bnbMaxVT[t] : 0);
          }
        }

        var bnbRem = [];
        for (t = 0; t < nT; t++) bnbRem.push(norms[t].targetBp);
        var bnbTauRow = newTau();
        var bnbAbort = false;

        /* 剩余件无损下界：max(简单欠账下界, 拉格朗日界) */
        var bnbLower = function (pos2, rem2) {
          var simple = 0;
          for (var b6 = pos2; b6 <= 3; b6++) {
            var lbB = 0, lst6 = bnbPer[b6], lbd6 = bnbLbD[b6];
            for (var j6 = 0; j6 < lst6.length; j6++) {
              var t6 = lst6[j6];
              var maxOther = bnbSuf[pos2][t6] - bnbMaxVT[t6];
              var need6 = rem2[t6] - maxOther;
              if (need6 < 0) need6 = 0;
              var v6 = lbd6[j6][bnbMinTier(t6, need6)];
              if (v6 > lbB) lbB = v6;
            }
            simple += lbB;
          }
          var lagr = 0;
          for (var b7 = pos2; b7 <= 3; b7++) lagr += bnbM[b7];
          for (var k7 = 0; k7 < bnbK; k7++) lagr += bnbLam[k7] * rem2[activeTotal[k7]];
          return simple > lagr ? simple : lagr;
        };

        /* ⑥ 按件 a = 0..3 递归枚举门槛组合（末覆盖件 O(1) 定档） */
        var bnbRec = function (pos2, cost2) {
          if (bnbAbort) return;
          bnbNodes++;
          if ((bnbNodes & 0x3f) === 0) {
            emitProgress('polish');
            if (bnbNodes > BNB_NODE_MAX) { bnbAbort = true; bnbTruncated = true; return; }
            if (budgetOut()) { bnbAbort = true; bnbTruncated = true; return; }
          }
          for (var tf = 0; tf < nT; tf++) if (bnbRem[tf] > bnbSuf[pos2][tf]) return;
          var aB = pos2, listB = bnbPer[aB], nB = listB.length;
          if (!nB) {
            if (pos2 === 3) {
              var okL = true;
              for (var tz = 0; tz < nT; tz++) if (bnbRem[tz] > 0) { okL = false; break; }
              if (okL && cost2 < bnbBestTotal - 1e-9) {
                bnbBestTotal = cost2;
                bnbBestTau = cloneTau(bnbTauRow);
                bnbBestAssign = bnbAsg;
                if (cost2 < bestStonesSoFar) { bestStonesSoFar = cost2; emitProgress('improved', true); }
              }
              return;
            }
            bnbRec(pos2 + 1, cost2);
            return;
          }
          var bnbLo = [], bnbHi = [];
          for (var iB = 0; iB < nB; iB++) {
            var tB = listB[iB];
            var needB = bnbRem[tB] - bnbSuf[pos2 + 1][tB];
            if (needB < 0) needB = 0;
            var loB = bnbMinTier(tB, needB);
            /* 只有「cost 对该维门槛单调不减」时才能把上界压到 minTierFor(剩余缺口)；
               否则（预锁定/已满足词条会改变 band 结构，实测存在非单调反例）放开到最高可用阶，
               避免丢掉“更高档位反而更便宜”的解。 */
            var hiB = bnbMono[aB][iB] ? bnbMinTier(tB, bnbRem[tB]) : bnbTopTier;
            if (hiB < loB) hiB = loB;
            bnbLo.push(loB);
            bnbHi.push(hiB);
          }
          var bnbCur = [], bnbOptRow = bnbOpts[aB];
          var bnbEnum = function (iC, idxC) {
            if (bnbAbort) return;
            if (iC === nB) {
              var oC = bnbOptRow ? bnbOptRow[idxC] : null;
              if (!oC) return;
              for (var kC = 0; kC < nB; kC++) bnbTauRow[aB][listB[kC]] = bnbCur[kC];
              var ncC = cost2 + oC.cost;
              if (ncC >= bnbBestTotal - 1e-9) return;
              var bnbSaved = [];
              for (var kC2 = 0; kC2 < nB; kC2++) {
                var tC = listB[kC2];
                bnbSaved.push(bnbRem[tC]);
                bnbRem[tC] -= oC.v[kC2];
              }
              if (pos2 === 3) {
                var okC = true;
                for (var tz2 = 0; tz2 < nT; tz2++) if (bnbRem[tz2] > 0) { okC = false; break; }
                if (okC) {
                  bnbBestTotal = ncC;
                  bnbBestTau = cloneTau(bnbTauRow);
                  bnbBestAssign = bnbAsg;
                  if (ncC < bestStonesSoFar) { bestStonesSoFar = ncC; emitProgress('improved', true); }
                }
              } else if (ncC + bnbLower(pos2 + 1, bnbRem) < bnbBestTotal - 1e-9) {
                bnbRec(pos2 + 1, ncC);
              }
              for (var kC3 = 0; kC3 < nB; kC3++) bnbRem[listB[kC3]] = bnbSaved[kC3];
              return;
            }
            var uLo = bnbUidx[bnbLo[iC]], uHi = bnbUidx[bnbHi[iC]];
            for (var uC = uLo; uC <= uHi; uC++) {
              bnbCur.push(usableTiers[uC]);
              bnbEnum(iC + 1, idxC + uC * bnbPow[nB - 1 - iC]);
              bnbCur.pop();
              if (bnbAbort) return;
            }
          };
          bnbEnum(0, 0);
        };
        bnbRec(0, 0);
        if (bnbAbort) break;
        bnbSearched++;
      }

      /* 收尾：把分支定界的最好解接回主流程（中止时也是完整可行方案） */
      bnbDone = !bnbTruncated && bnbSearched === assignments.length;
      bestSol = { ok: true, total: bnbBestTotal, tau: bnbBestTau, parts: null, exact: bnbDone };
      bestAssign = bnbBestAssign;
    }

    /* ---- 跨件动态联动 DP：独立于静态搜索预算，避免互相挤占 ---- */
    if (wantDynamic) {
      var dynT0 = now();
      /* 极限档（不限时）不设分配数硬上限：精确收敛需要覆盖全部候选分配，
         只受 shouldStop() / 预算 / 时间护栏约束；fast 档仍保留
         8 个分配的上限，保证响应速度（此时候选未穷举，结果如实标记为近似）。 */
      var dynLimit = unlimited ? assignments.length : Math.min(assignments.length, 8);
      emitProgress('dynamic', true);
      for (var di2 = 0; di2 < dynLimit; di2++) {
        if (now() - dynT0 > Math.max(200, timeBudget * 0.5)) { dynTruncated = true; break; }
        if (budgetOut()) { dynTruncated = true; break; }
        emitProgress('dynamic');
        var asgD0 = assignments[di2];
        var dyn0 = dynSolveAssignment(asgD0.masks, asgD0.per, activeTotal[0]);
        dynSearched++;
        if (dyn0 && (!dynBest || dyn0.cost < dynBest.cost - 1e-12)) {
          dynBest = dyn0; dynBestAssign = asgD0;
          plansCompleted++;
          if (dyn0.cost < bestStonesSoFar) { bestStonesSoFar = dyn0.cost; emitProgress('improved', true); }
        }
      }
      if (dynSearched < dynLimit) dynTruncated = true;
    }

    /* ---- 求解策略标记 + 跨件动态联动 DP 结果 ---- */

    /* ---- 双词条跨件动态联动 DP（仅「极限」档）---- */
    if (wantDynamic2) {
      /* 极限档覆盖全部候选分配；显式传入有限时间预算时仍保守限制在 4 个分配 */
      var dyn2Limit = unlimited ? assignments.length : Math.min(assignments.length, 4);
      emitProgress('dynamic', true);
      for (var dj = 0; dj < dyn2Limit; dj++) {
        if (budgetOut()) { dyn2Truncated = true; break; }
        emitProgress('dynamic');
        var asgD2 = assignments[dj];
        var dyn2r = dynSolveAssignment2(asgD2.masks, asgD2.per, activeTotal[0], activeTotal[1]);
        /* 触到状态表 / 展开次数 / 预算护栏 → 该分配不是完整精确解，不能计入覆盖 */
        if (dyn2AbortFlag) { dyn2Truncated = true; break; }
        dyn2Searched++;
        if (dyn2r && (!dyn2Best || dyn2r.cost < dyn2Best.cost - 1e-12)) {
          dyn2Best = dyn2r; dyn2BestAssign = asgD2;
          plansCompleted++;
          if (dyn2r.cost < bestStonesSoFar) { bestStonesSoFar = dyn2r.cost; emitProgress('improved', true); }
        }
      }
      if (dyn2Searched < dyn2Limit) dyn2Truncated = true;
      dyn2States = dyn2Best ? dyn2Best.memoCount : dyn2States;
      dyn2Stage = dyn2Best ? dyn2Best.m : dyn2Stage;
      emitProgress('dynamic', true);
    }

    var strategy, strategyNote, dynamicOut = null;
    if (activeTotal.length === 0) {
      strategy = 'existence';
      strategyNote = '所有目标只要求洗出词条（目标总值为 0），按最省石头的部位分配即可。';
    } else if (activeTotal.length === 2 && wantDynamic2 && dyn2Best) {
      strategy = 'dynamic-dp';
      strategyNote = '双词条四件联动：先洗第 1 件，按实际洗出的两条阶数组合动态调整后面几件的门槛，' +
        '比四件各自定死目标更省石头。';
    } else if (activeTotal.length >= 2 && bnbDone) {
      strategy = 'branch-bound';
      strategyNote = '当前含 ' + activeTotal.length + ' 个数值目标：已完整比对全部部位分配与各件阶数组合，结果为最省石头的精确方案。';
    } else if (activeTotal.length === 2) {
      strategy = 'static-fallback';
      strategyNote = (opts.mode === 'static')
        ? (wantBnb
          ? '当前含 2 个数值目标（单件逐个计算）：「极限」模式已被中止或到达限制，下方为已算出方案中最省石头的一套。'
          : '当前为「单件逐个计算」（2 个数值目标）；切到「极限」模式可算出最省石头的精确分配。')
        : (wantDynamic2
          ? '当前含 2 个数值目标：四件联动计算被中止或到达限制，已改按单件分别定阶给出保证达标的方案。'
          : '当前含 2 个数值目标，「快速」模式按单件分别定阶来算（保证达标）；切到「极限」模式可开启四件联动，边洗边调更省石头。');
    } else if (activeTotal.length >= 3) {
      strategy = 'static-fallback';
      strategyNote = (bnbSearched > 0 || wantBnb)
        ? '当前含 ' + activeTotal.length + ' 个数值目标：「极限」模式被中止或到达限制，下方为已算出方案中最省石头的一套。'
        : '当前含 ' + activeTotal.length + ' 个数值目标，组合过多暂不支持边洗边调，已按每件单独定好保底阶数来算；切到「极限」模式可算出最省石头的精确分配。';
    } else if (wantDynamic && dynBest && dynBestAssign) {
      strategy = 'dynamic-dp';
      strategyNote = '单词条四件联动：先洗第 1 件，按实际洗出的阶数动态调整后面几件的门槛，比四件各自定死目标更省石头。';
    } else if (activeTotal.length === 1 && opts.mode === 'static') {
      strategy = 'static-exact';
      strategyNote = '单件逐个计算：为每件装备分别定好保底阶数，结果为当前方式下的精确最优。';
    } else {
      strategy = 'static-exact';
      strategyNote = '单件逐个计算：为每件装备分别定好保底阶数，结果为精确最优。';
    }

    if (strategy === 'dynamic-dp' && activeTotal.length === 1) {
      var dOrder = dynBest.order.slice();
      var dTau0 = dynBest.tau0;
      var dFirst = dOrder[0];
      var dBranches = [];
      for (var bri = 0; bri < dynBest.firstDist.length; bri++) {
        var bk = dynBest.firstDist[bri].k, bp2 = dynBest.firstDist[bri].p;
        var remBp = dynBest.Q - vOf(activeTotal[0], bk);
        if (remBp < 0) remBp = 0;
        var nxt = null;
        if (dynBest.m > 1) nxt = dynBest.resolve(1, remBp);
        dBranches.push({
          tier: bk,
          value: rnd(vOf(activeTotal[0], bk) / 100, 2),
          prob: bp2,
          remainingBp: remBp,
          remainingValue: rnd(remBp / 100, 2),
          nextItemIndex: (remBp > 0 && dynBest.m > 1) ? dOrder[1] : -1,
          nextItemName: (remBp > 0 && dynBest.m > 1) ? FOUR_ITEM_NAMES[dOrder[1]] : '',
          nextMinTier: nxt ? nxt.tau : 1,
          nextExpectedStones: nxt ? nxt.cost : 0,
          satisfied: remBp === 0
        });
      }
      dynamicOut = {
        expectedStones: dynBest.cost,
        expectedVec: dynBest.vec,
        expectedTotals: vecTotals(dynBest.vec, null),
        staticBaselineStones: bestSol.total,
        savedStones: Math.max(0, bestSol.total - dynBest.cost),
        savedPct: bestSol.total > 0
          ? Math.max(0, (bestSol.total - dynBest.cost) / bestSol.total * 100)
          : 0,
        order: dOrder,
        firstStep: {
          itemIndex: dFirst,
          itemName: FOUR_ITEM_NAMES[dFirst],
          minTier: dTau0,
          guaranteeValue: rnd(vOf(activeTotal[0], dTau0) / 100, 2),
          currentTier: curTierOf[dFirst][activeTotal[0]],
          keepCurrent: curTierOf[dFirst][activeTotal[0]] >= dTau0,
          expectedStones: dynBest.firstCost
        },
        branches: dBranches,
        assignment: (function () {
          var arr = [], asgD = dynBestAssign.masks;
          for (var tt2 = 0; tt2 < nT; tt2++) {
            var its2 = [], mins2 = [];
            for (var s9 = 0; s9 < 4; s9++) {
              if (!(asgD[tt2] & (1 << s9))) continue;
              its2.push(s9);
              mins2.push(tt2 === activeTotal[0] ? dTau0 : 1);
            }
            arr.push({
              targetIndex: tt2, type: norms[tt2].type, typeName: norms[tt2].typeName,
              items: its2, minTiers: mins2
            });
          }
          return arr;
        })(),
        itemSolves: dynItemSolves,
        exact: true
      };
      /* 调试 / 蒙特卡洛对拍用：导出完整的 (阶段 i, 剩余缺口 R) → 最优门槛策略表。
         默认不返回，避免正常调用返回体过大。 */
      if (opts.debug) {
        var pol = [], memoD = dynBest.memo, kkD;
        for (kkD in memoD) {
          if (!Object.prototype.hasOwnProperty.call(memoD, kkD)) continue;
          var en = memoD[kkD];
          if (!en) continue;
          var parts = kkD.split('|');
          pol.push({
            stage: parseInt(parts[0], 10), remainingBp: parseInt(parts[1], 10),
            minTier: en.tau, expectedStones: en.cost
          });
        }
        pol.sort(function (a2, b2) {
          return (a2.stage - b2.stage) || (b2.remainingBp - a2.remainingBp);
        });
        dynamicOut._policy = pol;
        dynamicOut._targetType = norms[activeTotal[0]].type;
        dynamicOut._targetBp = dynBest.Q;
      }
    }

    /* ---- 最终方案：4 件分别跑完整 solve()，给出结构化报告 ---- */
    /* ---- 双词条动态联动结果：第 1 件双门槛 + (k1,k2) 分支表 ---- */
    if (strategy === 'dynamic-dp' && activeTotal.length === 2 && dyn2Best && dyn2BestAssign) {
      var t1i = activeTotal[0], t2i = activeTotal[1];
      var perD2 = dyn2BestAssign.per;
      var dOrder2 = dyn2Best.order.slice();
      var dFirst2 = dOrder2[0];
      var firstList2 = perD2[dFirst2] || [];
      var firstTargets2 = [];
      if (firstList2.indexOf(t1i) >= 0) {
        firstTargets2.push({
          type: norms[t1i].type, typeName: norms[t1i].typeName,
          minTier: dyn2Best.tau1,
          guaranteeValue: rnd(vOf(t1i, dyn2Best.tau1) / 100, 2),
          currentTier: curTierOf[dFirst2][t1i],
          keepCurrent: curTierOf[dFirst2][t1i] >= dyn2Best.tau1
        });
      }
      if (firstList2.indexOf(t2i) >= 0) {
        firstTargets2.push({
          type: norms[t2i].type, typeName: norms[t2i].typeName,
          minTier: dyn2Best.tau2,
          guaranteeValue: rnd(vOf(t2i, dyn2Best.tau2) / 100, 2),
          currentTier: curTierOf[dFirst2][t2i],
          keepCurrent: curTierOf[dFirst2][t2i] >= dyn2Best.tau2
        });
      }

      var brs2 = dyn2Best.firstDist.slice();
      brs2.sort(function (a2, b2) { return b2.p - a2.p; });
      var shown2 = [], cum2 = 0;
      for (var bi2 = 0; bi2 < brs2.length && shown2.length < 14; bi2++) {
        shown2.push(brs2[bi2]); cum2 += brs2[bi2].p;
      }

      var nextItem2 = (dyn2Best.m > 1) ? dOrder2[1] : -1;
      var nextList2 = (nextItem2 >= 0) ? (perD2[nextItem2] || []) : [];
      var branches2 = [];
      for (var bj2 = 0; bj2 < shown2.length; bj2++) {
        var pt2 = shown2[bj2];
        var uu1 = pt2.k1 > 0 ? vOf(t1i, pt2.k1) : 0;
        var uu2 = pt2.k2 > 0 ? vOf(t2i, pt2.k2) : 0;
        var rm1 = dyn2Best.Q1 - uu1; if (rm1 < 0) rm1 = 0;
        var rm2 = dyn2Best.Q2 - uu2; if (rm2 < 0) rm2 = 0;
        var nxt2 = (nextItem2 >= 0) ? dyn2Best.resolve(1, rm1, rm2) : null;
        var nTg2 = [];
        if (nxt2) {
          if (nextList2.indexOf(t1i) >= 0) {
            nTg2.push({ type: norms[t1i].type, typeName: norms[t1i].typeName, minTier: nxt2.tau1,
              guaranteeValue: rnd(vOf(t1i, nxt2.tau1) / 100, 2) });
          }
          if (nextList2.indexOf(t2i) >= 0) {
            nTg2.push({ type: norms[t2i].type, typeName: norms[t2i].typeName, minTier: nxt2.tau2,
              guaranteeValue: rnd(vOf(t2i, nxt2.tau2) / 100, 2) });
          }
        }
        branches2.push({
          k1: pt2.k1, k2: pt2.k2,
          tier1: pt2.k1, tier2: pt2.k2,
          value1: rnd(uu1 / 100, 2), value2: rnd(uu2 / 100, 2),
          prob: pt2.p,
          remainingBp1: rm1, remainingBp2: rm2,
          remainingValue1: rnd(rm1 / 100, 2), remainingValue2: rnd(rm2 / 100, 2),
          satisfied: (rm1 === 0 && rm2 === 0),
          nextItemIndex: nxt2 ? nextItem2 : -1,
          nextItemName: nxt2 ? FOUR_ITEM_NAMES[nextItem2] : '',
          nextTargets: nTg2,
          nextExpectedStones: nxt2 ? nxt2.cost : 0,
          /* 兼容单词条 UI 的旧字段（只反映第 1 个目标维度） */
          tier: pt2.k1,
          value: rnd(uu1 / 100, 2),
          remainingValue: rnd(rm1 / 100, 2),
          nextMinTier: nTg2.length ? nTg2[0].minTier : 1
        });
      }

      dynamicOut = {
        dimensions: 2,
        targetTypes: [norms[t1i].type, norms[t2i].type],
        targetNames: [norms[t1i].typeName, norms[t2i].typeName],
        targetValues: [rnd(norms[t1i].targetBp / 100, 2), rnd(norms[t2i].targetBp / 100, 2)],
        targetBp: [dyn2Best.Q1, dyn2Best.Q2],
        expectedStones: dyn2Best.cost,
        expectedVec: dyn2Best.vec,
        expectedTotals: vecTotals(dyn2Best.vec, null),
        staticBaselineStones: bestSol.total,
        savedStones: Math.max(0, bestSol.total - dyn2Best.cost),
        savedPct: bestSol.total > 0
          ? Math.max(0, (bestSol.total - dyn2Best.cost) / bestSol.total * 100)
          : 0,
        order: dOrder2,
        firstStep: {
          itemIndex: dFirst2,
          itemName: FOUR_ITEM_NAMES[dFirst2],
          targets: firstTargets2,
          expectedStones: dyn2Best.firstCost,
          minTier: firstTargets2.length ? firstTargets2[0].minTier : 1,
          guaranteeValue: firstTargets2.length ? firstTargets2[0].guaranteeValue : 0,
          currentTier: firstTargets2.length ? firstTargets2[0].currentTier : 0,
          keepCurrent: firstTargets2.length ? firstTargets2[0].keepCurrent : false
        },
        branches: branches2,
        branchesShownPct: rnd(cum2 * 100, 2),
        assignment: (function () {
          var arr = [], asgD2 = dyn2BestAssign.masks;
          for (var tt2 = 0; tt2 < nT; tt2++) {
            var its2 = [], mins2 = [];
            for (var s9 = 0; s9 < 4; s9++) {
              if (!(asgD2[tt2] & (1 << s9))) continue;
              its2.push(s9);
              mins2.push(tt2 === t1i ? dyn2Best.tau1 : (tt2 === t2i ? dyn2Best.tau2 : 1));
            }
            arr.push({
              targetIndex: tt2, type: norms[tt2].type, typeName: norms[tt2].typeName,
              items: its2, minTiers: mins2
            });
          }
          return arr;
        })(),
        itemSolves: dyn2Best.itemSolves,
        dynamicStates: dyn2Best.memoCount,
        exact: true
      };
      /* 调试 / 蒙特卡洛对拍用：导出完整的 (阶段, R1, R2) -> 最优双门槛策略表 */
      if (opts.debug) {
        var pol2 = [], span2 = (dyn2Best.Q1 + 1) * (dyn2Best.Q2 + 1);
        dyn2Best.memo.forEach(function (ev2, kk2) {
          if (!ev2) return;
          pol2.push({
            key: kk2, stage: Math.floor(kk2 / span2),
            minTier1: ev2.tau1, minTier2: ev2.tau2, expectedStones: ev2.cost
          });
        });
        pol2.sort(function (a2, b2) { return a2.key - b2.key; });
        dynamicOut._policy = pol2;
        dynamicOut._targetTypes = [norms[t1i].type, norms[t2i].type];
      }
    }

    var assign = bestAssign.masks, per = bestAssign.per, tau = bestSol.tau;
    var itemResults = [];
    var sumVec = [0, 0, 0, 0, 0];

    for (s = 0; s < 4; s++) {
      var itemOut = {
        index: s,
        name: FOUR_ITEM_NAMES[s],
        hasTargets: per[s].length > 0,
        plan: [],
        totals: vecTotals([0, 0, 0, 0, 0], null),
        vec: [0, 0, 0, 0, 0],
        status: '无需目标词条',
        statusText: '这件装备不需要为目标词条做任何洗练。',
        solve: null
      };
      if (per[s].length) {
        var reqs2 = [];
        for (j = 0; j < per[s].length; j++) {
          reqs2.push({ cands: [norms[per[s][j]].type], minTier: tierOf(tau[s], per[s][j]) });
        }
        var cfgItem = {
          types: cfg.types, tierProbs: cfg.tierProbs,
          slotProbs: cfg.slotProbs, costs: cfg.costs, reqs: reqs2
        };
        var full = solve(cfgItem, starts[s], {});
        if (full.ok) {
          itemOut.vec = full.vec;
          itemOut.totals = vecTotals(full.vec, null);
          itemOut.p1Only = full.p1Only;
          itemOut.solve = {
            ok: true,
            p1Only: full.p1Only,
            totals: full.totals,
            vec: full.vec,
            states: full.states,
            elapsedMs: full.elapsedMs,
            keepMask: full.chosenStart ? full.chosenStart.keepMask : 0,
            initLockCost: full.chosenStart ? full.chosenStart.initLockCost : 0,
            unlockSlots: full.chosenStart ? (full.chosenStart.unlockSlots || []) : [],
            actionText: (full.guide && full.guide.start) ? full.guide.start.actionText : ''
          };
          addTo(sumVec, full.vec, 1);
          if (tot(full.vec) <= 1e-9) {
            itemOut.status = '保持不动';
            itemOut.statusText = '目标词条已经全部达标，不需要再洗练。';
          } else if (full.p1Only) {
            itemOut.status = '仅洗数值';
            itemOut.statusText = '词条种类已齐备，只需进入「变更数值」把阶数洗上去。';
          } else {
            itemOut.status = '洗种类+洗数值';
            itemOut.statusText = '需要先洗出目标词条种类，再洗数值。';
          }
        } else {
          itemOut.solve = { ok: false, errors: full.errors };
          itemOut.status = '无法达成';
          itemOut.statusText = (full.errors || []).join('；');
        }
        for (j = 0; j < per[s].length; j++) {
          var tidx = per[s][j];
          var need = tierOf(tau[s], tidx);
          var curT = curTierOf[s][tidx];
          itemOut.plan.push({
            targetIndex: tidx,
            type: norms[tidx].type,
            typeName: norms[tidx].typeName,
            minTier: need,
            currentTier: curT,
            guaranteeTier: need,
            guaranteeValue: rnd(vOf(tidx, need) / 100, 2),
            targetValue: rnd(norms[tidx].targetBp / 100, 2),
            keepCurrent: curT >= need
          });
        }
      }
      itemResults.push(itemOut);
    }

    /* ---- 目标总览 ---- */
    var targetOut = [];
    for (t = 0; t < nT; t++) {
      var curAll = 0, curAssigned = 0, guar = guaranteeOf(assign, t, tau);
      for (s = 0; s < 4; s++) {
        var c1 = curTierOf[s][t];
        if (c1 > 0) curAll += vOf(t, c1);
        if (assign[t] & (1 << s)) { if (c1 > 0) curAssigned += vOf(t, c1); }
      }
      targetOut.push({
        type: norms[t].type,
        typeName: norms[t].typeName,
        count: norms[t].count,
        targetValue: rnd(norms[t].targetBp / 100, 2),
        targetBp: norms[t].targetBp,
        currentTotal: rnd(curAssigned / 100, 2),
        currentTotalAll: rnd(curAll / 100, 2),
        guaranteeTotal: rnd(guar / 100, 2),
        guaranteeBp: guar,
        satisfied: guar >= norms[t].targetBp,
        items: (function () {
          var arr = [];
          for (var s7 = 0; s7 < 4; s7++) if (assign[t] & (1 << s7)) arr.push(s7);
          return arr;
        })()
      });
    }

    /* ---- 精确性 / 终止原因判定 ----
       静态启发式对象（planMultiTotal）的 exact 恒为 false，因此「双词条（或多目标）
       在极限档跑完整二维动态联动 DP」时不能只看 bestSol.exact —— 那会把已经精确
       收敛的动态 DP 结果误报成「近似最优 / 仍为启发式」。
       判定规则：
         · strategy === 'dynamic-dp' 且动态阶段完整覆盖全部候选分配、
           未触发 stoppedEarly / budgetHit / 状态护栏截断
           → 结果本身就是动态 DP 的全局最优：exact = true，termination = 'converged'；
         · 其它情况保持原逻辑（bestSol.exact === true && 静态候选穷举才算 converged）。 */
    var dynCovered = (activeTotal.length === 2) ? dyn2Searched : dynSearched;
    var dynTruncatedAny = (activeTotal.length === 2) ? dyn2Truncated : dynTruncated;
    var dynExhaustive = !!(strategy === 'dynamic-dp' && dynamicOut && dynamicOut.exact === true &&
      !stoppedEarly && !budgetHit && !dynTruncatedAny && !assignmentsTruncated && dynCovered >= assignments.length);
    var staticExact = !!(bestSol.exact === true && !stoppedEarly && !budgetHit && !assignmentsTruncated &&
      (bnbDone || searched >= assignments.length));
    var exactOut = (strategy === 'dynamic-dp') ? dynExhaustive : staticExact;

    /* 终态进度：中止时以 stopped 收尾，UI 可据此把进度条定格在停止时刻 */
    emitProgress(stoppedEarly ? 'stopped' : 'done', true);
    return {
      ok: true,
      version: VERSION,
      totals: vecTotals(sumVec, null),
      vec: sumVec,
      targets: targetOut,
      items: itemResults,
      assignment: (function () {
        var arr = [];
        for (var tt = 0; tt < nT; tt++) {
          var its = [], mins = [];
          for (var s8 = 0; s8 < 4; s8++) {
            if (!(assign[tt] & (1 << s8))) continue;
            its.push(s8);
            mins.push(tierOf(tau[s8], tt));
          }
          arr.push({
            targetIndex: tt, type: norms[tt].type, typeName: norms[tt].typeName,
            items: its, minTiers: mins
          });
        }
        return arr;
      })(),
      searchedAssignments: searched,
      itemSolves: evalCount,
      strategy: strategy,
      strategyNote: strategyNote,
      dynamic: dynamicOut,
      exact: exactOut,
      approximate: !exactOut,
      budgetExhausted: budgetHit,
      stoppedEarly: stoppedEarly,
      /* 终止原因：stopped=用户中止 / budget=预算用尽 /
         heuristic=候选未穷举或仍是启发式近似 / converged=候选穷举且精确 */
      termination: stoppedEarly ? 'stopped'
        : (budgetHit ? 'budget'
          : (exactOut ? 'converged' : 'heuristic')),
      effort: effortName,
      timeBudgetMs: timeBudget,
      unlimited: unlimited,
      maxItemSolves: maxItemSolves,
      maxAssignmentEvals: maxAssignmentEvals,
      totalAssignments: assignments.length,
      /* 动态联动 DP 的诊断字段：覆盖的候选分配数 / 是否被护栏或预算截断 */
      dynamicSearched: dynCovered,
      dynamicTruncated: dynTruncatedAny,
      /* 3+ 目标分支定界的诊断字段：已完整搜索的分配数 / 是否截断 / 搜索节点数 */
      bnbSearched: bnbSearched,
      bnbTruncated: bnbTruncated,
      bnbNodes: bnbNodes,
      elapsedMs: now() - t0
    };
  }


  /* =========================================================================
   * 14. 导出
   * ========================================================================= */
  return {
    VERSION: VERSION,
    TIER_MAX: TIER_MAX,
    ABSENT: ABSENT,
    JUNK: JUNK,
    TYPE_DEFS: TYPE_DEFS,
    DEFAULT_TIER_PROBS: DEFAULT_TIER_PROBS,
    DEFAULT_SLOT_PROBS: DEFAULT_SLOT_PROBS,
    defaultConfig: defaultConfig,
    defaultStart: defaultStart,
    validateConfig: validateConfig,
    createModel: createModel,
    solve: solve,
    solveFast: solveFast,
    simulate: simulate,
    defaultFourStarts: defaultFourStarts,
    validateFourEquipConfig: validateFourEquipConfig,
    solveFourEquipments: solveFourEquipments,
    evalItemWithDist: evalItemWithDist,
    evalItemWithJointDist2: evalItemWithJointDist2,
    FOUR_EFFORT_PRESETS: FOUR_EFFORT_PRESETS,
    FOUR_EFFORT_DEFAULT: FOUR_EFFORT_DEFAULT,
    /* 内存控制：清空跨调用共享缓存（阶段二表 / 抽取分布表 / 单件成本表） */
    clearCaches: clearEngineCaches,
    probGE: probGE,
    tierProb: tierProb,
    bandOfTier: bandOfTier,
    lab: lab,
    labType: labType,
    labBand: labBand,
    buildBranches: buildBranches,
    completeAssignments: completeAssignments,
    buildPhase2: buildPhase2,
    labelTier: labelTier,
    rollEffects: rollEffects,
    bandSatisfies: bandSatisfies,
    typeSatisfies: typeSatisfies,
    labelsAt: labelsAt,
    asView: asView,
    rnd: rnd,
    pc: pc
  };
});
