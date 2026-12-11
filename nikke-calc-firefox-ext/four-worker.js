// SPDX-License-Identifier: GPL-3.0-or-later
/*!
 * NIKKE 装备洗词条 · 四件总值规划后台 Worker（外链脚本 · MV3 CSP 合规）
 * ---------------------------------------------------------------------------
 * 为什么是独立外链文件，而不是像独立 HTML 那样用 Blob URL 造 Worker：
 *   双端 MV3 的 CSP 固定为 `script-src 'self'; object-src 'self';`。
 *   Worker 脚本的取源按 worker-src → child-src → script-src 回退，`'self'` 只放行
 *   扩展自身 URL，`blob:` 会被直接拦截，因此必须把 Worker 代码放进本文件，
 *   由主线程用 `new Worker('four-worker.js')` 启动（经典 Worker，非 module）。
 *   引擎仍只有一份：本文件通过 importScripts('engine.js') 复用 NIKKE_ENGINE。
 *
 * 消息协议（与独立 HTML 内嵌 Blob Worker 完全一致，主线程可直接复用同一套处理）：
 *   主线程 → Worker
 *     { type:'solve', id, cfg, starts, targets, mode, effort, stages, stopBuf? }
 *       · stages 省略时等价于 [effort]，按顺序逐档求解；
 *       · mode 为 'dynamic'（默认）或 'static'；
 *       · stopBuf 是可选的 SharedArrayBuffer(4)，主线程 Atomics.store(.., 0, 1) 即请求中止；
 *     { type:'stop' }  请求中止（同时置位 stopBuf，二者任一命中都会优雅收手）
 *   Worker → 主线程
 *     { type:'ready' }                                   脚本装载完成，引擎可用
 *     { type:'progress', id, stage, info }               进度上报（节流由引擎负责）
 *     { type:'result', id, stage, seed?, last, res }     结果；seed=true 为无 SAB 基线方案
 *     { type:'error', id, message }                      求解异常（主线程据此提示并收尾）
 *     { type:'done', id }                                本轮全部结束
 *   过期请求的丢弃由主线程按 id 过滤，Worker 只负责按序回传。
 *
 * 无 SharedArrayBuffer 的兜底（非跨源隔离环境，例如直接以 file:// 打开）：
 *   Worker 忙碌期间主线程 postMessage 过来的「中止」会排队到本轮求解结束才送达，
 *   等于送不进去。因此先跑一个 timeBudgetMs=700 的极短基线方案并立即回传
 *   seed=true 的完整可行方案 —— 保证任何时刻界面上都有一份「本轮参数下算出的
 *   完整方案」，主线程硬停 Worker 时也能如实输出，而不是留空白。
 *
 * 平台无关：不引用 browser.* / globalThis.browser，Firefox 与 Edge 共用同一份脚本。
 */
importScripts('engine.js');

(function () {
  'use strict';

  var E = self.NIKKE_ENGINE || null;
  var stopFlag = null;

  /* 引擎没装载出来（打包漏文件 / importScripts 被拦）：任何求解请求都回错误，
     主线程收到 error 后可降级为同步计算，功能不至于整块失效。 */
  if (!E || typeof E.solveFourEquipments !== 'function') {
    self.onmessage = function (ev) {
      var m = ev.data || {};
      if (m.type !== 'solve') return;
      self.postMessage({
        type: 'error',
        id: m.id,
        message: '引擎未就绪：importScripts("engine.js") 未能加载 NIKKE_ENGINE。'
      });
      self.postMessage({ type: 'done', id: m.id });
    };
    self.postMessage({ type: 'ready' });
    return;
  }

  self.onmessage = function (ev) {
    var m = ev.data || {};
    if (m.type === 'stop') {
      self.__f4stop = true;
      if (stopFlag) { try { Atomics.store(stopFlag, 0, 1); } catch (e) {} }
      return;
    }
    if (m.type !== 'solve') return;

    stopFlag = m.stopBuf ? new Int32Array(m.stopBuf) : null;
    self.__f4stop = false;

    /* 单件成本表跨调用复用：基线方案与正式求解共享，避免重复做 MDP */
    var shared = { items: {} };
    var stages = m.stages || [m.effort];

    /* 无 SharedArrayBuffer 时的基线方案（见文件头说明），只回传一次 */
    if (!stopFlag) {
      var seed = null;
      try {
        seed = E.solveFourEquipments(m.cfg, m.starts, m.targets, {
          mode: m.mode,
          effort: 'fast',
          timeBudgetMs: 700,
          sharedCache: shared,
          shouldStop: function () { return self.__f4stop === true; }
        });
      } catch (e) { seed = null; }
      if (seed && seed.ok) {
        try {
          self.postMessage({ type: 'result', id: m.id, stage: m.effort, seed: true, last: false, res: seed });
        } catch (e) {}
      }
    }

    for (var i = 0; i < stages.length; i++) {
      if (self.__f4stop) break;
      var res = null, err = null;
      try {
        res = E.solveFourEquipments(m.cfg, m.starts, m.targets, {
          mode: m.mode,
          effort: stages[i],
          sharedCache: shared,
          onProgress: (function (st) {
            return function (info) { self.postMessage({ type: 'progress', id: m.id, stage: st, info: info }); };
          })(stages[i]),
          shouldStop: function () {
            if (self.__f4stop === true) return true;
            if (stopFlag) { try { return Atomics.load(stopFlag, 0) === 1; } catch (e) {} }
            return false;
          }
        });
      } catch (e) { err = String((e && e.message) || e); }
      if (err) { self.postMessage({ type: 'error', id: m.id, message: err }); return; }
      try {
        self.postMessage({ type: 'result', id: m.id, stage: stages[i], last: i === stages.length - 1, res: res });
      } catch (e2) {
        self.postMessage({ type: 'error', id: m.id, message: '结果无法回传：' + String((e2 && e2.message) || e2) });
        return;
      }
      if (!res || !res.ok) return;
    }
    self.postMessage({ type: 'done', id: m.id });
  };

  self.postMessage({ type: 'ready' });
})();
