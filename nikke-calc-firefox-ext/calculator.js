// SPDX-License-Identifier: GPL-3.0-or-later
// 计算器界面交互 + Blablalink 角色装备导入与四装备词条汇总联动
// 界面骨架与独立 HTML v1.2.0 一致；四件规划的后台 Worker 改为外链 four-worker.js（MV3 CSP 禁用 blob: URL）

import {
  EQUIP_PARTS,
  STORAGE_KEYS,
  openBlablalinkLoginTab,
  storageGet,
  storageSet,
  summarizeCharacterEquipments,
} from "./blablalink-api.js";

(function () {
  'use strict';

  var E = window.NIKKE_ENGINE;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  /* ==================================================================
   * 扩展增强：Blablalink 角色装备导入 / 部位记忆 / 四件规划联动
   * ================================================================== */
  var ext = globalThis.browser ?? globalThis.chrome;
  var extState = {
    snapshot: null,
    partMemory: {},
    selectedNameCode: '',
    activePartIndex: 0,
    searchQuery: '',
    onlyWithAffix: true,
    hideZeroSummary: true,
    manualMode: false,
    collapsed: false,
    /* 四件规划：选择角色时是否自动把该角色四件企业装带入「四件装备初始状态」 */
    fourAutoSync: true
  };

  /* 部位展示文案统一为「头 / 胸 / 手 / 足」（与四件规划的 F4_NAMES / F4_FULL 一致）；
     数据层仍按 EQUIP_PARTS 0..3 的下标一一对应，不改动 blablalink-api.js。 */
  function partShortName(i) {
    return F4_NAMES[i] || (EQUIP_PARTS[i] && EQUIP_PARTS[i].shortName) || '';
  }
  function partFullName(i) {
    return F4_FULL[i] || (EQUIP_PARTS[i] && EQUIP_PARTS[i].name) || '';
  }

  function getTypeDef(typeId) {
    for (var k = 0; k < state.cfg.types.length; k++) {
      if (state.cfg.types[k].id === typeId) return state.cfg.types[k];
    }
    return null;
  }

  function cloneReqs(reqs) {
    return (Array.isArray(reqs) ? reqs : []).map(function (r) {
      return {
        cands: Array.isArray(r.cands) ? r.cands.slice() : [],
        minTier: Math.max(1, Math.min(15, Number(r.minTier) || 1))
      };
    });
  }

  function formatSyncTime(ts) {
    if (!ts) return '';
    try {
      var d = new Date(ts);
      var pad = function (n) { return String(n).padStart(2, '0'); };
      return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    } catch (e) { return ''; }
  }

  /* ---------- 角色 / 部位 / 记忆 ---------- */
  function isCharacterBound() {
    return Boolean(extState.snapshot && extState.selectedNameCode && !extState.manualMode);
  }

  function memoryKey(nameCode, partIndex) {
    return nameCode + ':' + partIndex;
  }

  function getAllCharacters() {
    return (extState.snapshot && Array.isArray(extState.snapshot.characters)) ? extState.snapshot.characters : [];
  }

  function getSelectedCharacter() {
    var code = String(extState.selectedNameCode || '');
    if (!code) return null;
    var list = getAllCharacters();
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].nameCode) === code) return list[i];
    }
    return null;
  }

  function getFilteredCharacters() {
    var list = getAllCharacters();
    var q = String(extState.searchQuery || '').trim().toLowerCase();
    return list.filter(function (c) {
      if (extState.onlyWithAffix && !(c.affixCount > 0)) return false;
      if (!q) return true;
      return String(c.nameCn || '').toLowerCase().indexOf(q) >= 0
        || String(c.nameTw || '').toLowerCase().indexOf(q) >= 0
        || String(c.nameEn || '').toLowerCase().indexOf(q) >= 0
        || String(c.nameCode || '').toLowerCase().indexOf(q) >= 0;
    });
  }

  function partHasMemory(nameCode, partIndex) {
    var mem = extState.partMemory ? extState.partMemory[memoryKey(nameCode, partIndex)] : null;
    if (!mem) return false;
    var hasLocked = Array.isArray(mem.slotsLocked) && mem.slotsLocked.some(Boolean);
    var hasReqs = Array.isArray(mem.reqs) && mem.reqs.length > 0;
    return hasLocked || hasReqs;
  }

  var memorySaveTimer = null;
  function captureCurrentPartMemory() {
    if (!isCharacterBound()) return;
    var char = getSelectedCharacter();
    var equip = char && char.equipments ? char.equipments[extState.activePartIndex] : null;
    if (!char || !equip) return;

    extState.partMemory[memoryKey(char.nameCode, extState.activePartIndex)] = {
      slotsLocked: state.start.slots.map(function (s) { return Boolean(s.type && s.locked); }),
      slotTypes: (equip.slots || []).map(function (s) { return (s && s.type) || null; }),
      reqs: cloneReqs(state.cfg.reqs),
      updatedAt: Date.now()
    };
  }

  function scheduleMemorySave() {
    if (!isCharacterBound()) return;
    captureCurrentPartMemory();
    renderImportHeaderAndCardsOnly();
    if (memorySaveTimer) clearTimeout(memorySaveTimer);
    memorySaveTimer = setTimeout(function () {
      void storageSet({ [STORAGE_KEYS.PART_MEMORY]: extState.partMemory }, ext);
    }, 180);
  }

  function saveUiPrefs() {
    void storageSet({
      [STORAGE_KEYS.UI_PREFS]: {
        selectedNameCode: extState.selectedNameCode,
        activePartIndex: extState.activePartIndex,
        onlyWithAffix: extState.onlyWithAffix,
        hideZeroSummary: extState.hideZeroSummary,
        manualMode: extState.manualMode,
        collapsed: extState.collapsed,
        fourAutoSync: extState.fourAutoSync
      }
    }, ext);
  }

  function applySelectedPartToCalculator(opts) {
    var restoreMemory = !opts || opts.restoreMemory !== false;
    var char = getSelectedCharacter();
    if (!char || extState.manualMode) return false;
    var partIdx = Math.max(0, Math.min(3, Number(extState.activePartIndex) || 0));
    extState.activePartIndex = partIdx;
    var equip = char.equipments ? char.equipments[partIdx] : null;
    var syncedSlots = (equip && Array.isArray(equip.slots)) ? equip.slots : [];

    var key = memoryKey(char.nameCode, partIdx);
    var mem = restoreMemory && extState.partMemory ? extState.partMemory[key] : null;
    var currentTypes = [0, 1, 2].map(function (i) { return (syncedSlots[i] && syncedSlots[i].type) || null; });
    var typesMatch = Boolean(mem) && (!Array.isArray(mem.slotTypes)
      || mem.slotTypes.every(function (t, i) { return (t || null) === currentTypes[i]; }));

    for (var i = 0; i < 3; i++) {
      var src = syncedSlots[i];
      if (!src || !src.type) {
        state.start.slots[i] = { type: null, tier: 1, locked: false };
      } else {
        state.start.slots[i] = {
          type: src.type,
          tier: Math.max(1, Math.min(15, Number(src.tier) || 1)),
          locked: Boolean(typesMatch && mem && mem.slotsLocked && mem.slotsLocked[i])
        };
      }
    }

    if (typesMatch && mem && Array.isArray(mem.reqs) && mem.reqs.length > 0) {
      state.cfg.reqs = cloneReqs(mem.reqs);
      state.presetIndex = null;      // 目标条件来自部位记忆：取消预设高亮
    }
    return true;
  }

  /* ---------- 四件规划 ← 角色四件企业装 ---------- */
  function f4SyncFromCharacter() {
    var char = getSelectedCharacter();
    if (!char || extState.manualMode) return false;
    var eqs = Array.isArray(char.equipments) ? char.equipments : [];
    for (var i = 0; i < 4; i++) {
      var eq = eqs[i] || {};
      var slots = Array.isArray(eq.slots) ? eq.slots : [];
      var next = [];
      for (var s = 0; s < 3; s++) {
        var src = slots[s];
        if (!src || !src.type) {
          next.push({ type: null, tier: 1, locked: false });
        } else {
          next.push({
            type: src.type,
            tier: Math.max(1, Math.min(15, Math.round(numOf(src.tier, 1)))),
            locked: Boolean(src.locked)
          });
        }
      }
      state.four.starts[i] = { slots: next };
    }
    /* 四件面板的 DOM 始终同步重绘（不依赖当前处于哪个模式），
       这样在「单件」模式下换角色后切到「四件」不会看到过期内容。 */
    renderFourBindBar();
    renderFourItems();
    renderFourTargets();
    renderFourSummary();
    f4Refresh(false);
    return true;
  }

  function renderFourBindBar() {
    var bar = $('#f4BindBar');
    if (!bar) return;
    var txt = $('#f4BindText');
    var btn = $('#btnF4Resync');
    var chk = $('#f4AutoSync');
    if (chk) chk.checked = Boolean(extState.fourAutoSync);

    var char = getSelectedCharacter();
    if (!char) {
      bar.setAttribute('hidden', '');
      return;
    }
    bar.removeAttribute('hidden');
    if (extState.manualMode) {
      if (txt) txt.textContent = '纯手动模式：四件初始装备未与角色联动';
      if (btn) btn.disabled = true;
      return;
    }
    if (txt) txt.textContent = '已绑定角色：' + char.nameCn + ' · 四件企业装（' +
      F4_NAMES.join(' / ') + '）各 3 槽当前词条与阶数';
    if (btn) btn.disabled = false;
  }

  /* ---------- 角色选择 ---------- */
  function selectCharacter(nameCode, opts) {
    opts = opts || {};
    var partIndex = opts.partIndex == null ? 0 : opts.partIndex;
    if (isCharacterBound() && extState.selectedNameCode !== String(nameCode)) {
      captureCurrentPartMemory();
      void storageSet({ [STORAGE_KEYS.PART_MEMORY]: extState.partMemory }, ext);
    }
    extState.selectedNameCode = String(nameCode || '');
    extState.activePartIndex = Math.max(0, Math.min(3, Number(partIndex) || 0));
    if (!extState.manualMode) {
      applySelectedPartToCalculator({ restoreMemory: true });
      if (extState.fourAutoSync) f4SyncFromCharacter();
    }
    saveUiPrefs();
    renderImportPanel();
    renderFourBindBar();
    if (opts.recalculate !== false) recalc(true);
  }

  function selectEquipmentPart(partIndex) {
    if (!getSelectedCharacter()) return;
    if (isCharacterBound()) {
      captureCurrentPartMemory();
      void storageSet({ [STORAGE_KEYS.PART_MEMORY]: extState.partMemory }, ext);
    }
    extState.activePartIndex = Math.max(0, Math.min(3, Number(partIndex) || 0));
    if (extState.manualMode) extState.manualMode = false;
    applySelectedPartToCalculator({ restoreMemory: true });
    saveUiPrefs();
    renderImportPanel();
    renderFourBindBar();
    recalc(true);
  }

  /* ---------- 渲染：导入面板 ---------- */
  function renderImportHeaderAndCardsOnly() {
    var card = $('#importCard');
    var sub = $('#importSub');
    var btnReset = $('#btnResetPart');
    var btnManual = $('#btnManualMode');
    var btnToggle = $('#btnToggleImport');
    var toggleLbl = $('#importToggleLabel');
    var body = $('#importBody');

    if (card) card.classList.toggle('is-collapsed', extState.collapsed);
    if (body) body.hidden = extState.collapsed;
    if (btnToggle) btnToggle.setAttribute('aria-expanded', extState.collapsed ? 'false' : 'true');
    if (toggleLbl) toggleLbl.textContent = extState.collapsed ? '展开' : '收起';

    if (btnManual) {
      btnManual.setAttribute('aria-pressed', extState.manualMode ? 'true' : 'false');
      btnManual.classList.toggle('is-active', extState.manualMode);
    }

    var chars = getAllCharacters();
    var char = getSelectedCharacter();
    var hasSnapshot = chars.length > 0;

    if (btnReset) btnReset.hidden = !(hasSnapshot && char && !extState.manualMode);

    if (!hasSnapshot) {
      if (sub) sub.textContent = extState.manualMode ? '纯手动模式（未同步）' : '尚未同步角色数据';
      return;
    }

    if (extState.manualMode) {
      if (sub) sub.textContent = '纯手动模式（已暂停角色联动）';
    } else if (char) {
      if (sub) sub.textContent = '当前联动：' + char.nameCn + ' · ' + partFullName(extState.activePartIndex);
    } else {
      if (sub) sub.textContent = '已同步 ' + chars.length + ' 名角色';
    }
  }

  function renderImportPanel() {
    var emptyEl = $('#importEmpty');
    var contentEl = $('#importContent');
    var manualBanner = $('#manualModeBanner');
    var accountMeta = $('#accountMeta');
    var charSelect = $('#charSelect');
    var onlyChk = $('#onlyAffixChars');
    var equip4Grid = $('#equip4Grid');
    var affixSummaryGrid = $('#affixSummaryGrid');
    var summaryHint = $('#affixSummaryHint');
    var hideZeroChk = $('#hideZeroSummary');

    renderImportHeaderAndCardsOnly();

    var chars = getAllCharacters();
    if (!chars.length) {
      if (emptyEl) emptyEl.hidden = false;
      if (contentEl) contentEl.hidden = true;
      return;
    }

    if (emptyEl) emptyEl.hidden = true;
    if (contentEl) contentEl.hidden = false;
    if (manualBanner) manualBanner.hidden = !extState.manualMode;
    if (onlyChk) onlyChk.checked = Boolean(extState.onlyWithAffix);
    if (hideZeroChk) hideZeroChk.checked = Boolean(extState.hideZeroSummary);

    var acc = (extState.snapshot && extState.snapshot.account) || {};
    var who = acc.roleName ? String(acc.roleName) : '已同步账号';
    var areaTxt = acc.areaId ? 'area:' + acc.areaId : '';
    var timeTxt = formatSyncTime(extState.snapshot && extState.snapshot.updatedAt);
    var metaParts = [who, areaTxt, chars.length + ' 名', timeTxt].filter(Boolean);
    if (accountMeta) accountMeta.textContent = metaParts.join(' · ');

    var filtered = getFilteredCharacters();
    if (charSelect) {
      if (filtered.length === 0) {
        charSelect.innerHTML = '<option value="">未找到匹配的妮姬</option>';
        charSelect.disabled = true;
      } else {
        charSelect.disabled = false;
        var selectedStillInFiltered = filtered.some(function (c) {
          return String(c.nameCode) === String(extState.selectedNameCode);
        });
        if (!selectedStillInFiltered && extState.selectedNameCode) {
          var exact = getSelectedCharacter();
          if (exact) filtered.unshift(exact);
        }
        charSelect.innerHTML = filtered.map(function (c) {
          var label = c.nameCn + (c.affixCount ? ' (' + c.affixCount + '词条)' : ' (0词条)');
          var sel = String(c.nameCode) === String(extState.selectedNameCode) ? ' selected' : '';
          return '<option value="' + esc(c.nameCode) + '"' + sel + '>' + esc(label) + '</option>';
        }).join('');
      }
    }

    var char = getSelectedCharacter();
    if (!char) {
      if (equip4Grid) equip4Grid.innerHTML = '';
      if (affixSummaryGrid) affixSummaryGrid.innerHTML = '';
      return;
    }

    if (equip4Grid) {
      equip4Grid.innerHTML = EQUIP_PARTS.map(function (part) {
        var equip = (char.equipments && char.equipments[part.index]) || {};
        var slots = Array.isArray(equip.slots) ? equip.slots : [];
        var isActive = !extState.manualMode && extState.activePartIndex === part.index;
        var hasMem = partHasMemory(char.nameCode, part.index);
        var lvTxt = equip.equipLv != null ? 'Lv.' + equip.equipLv : '';

        var linesHtml = [0, 1, 2].map(function (si) {
          var sl = slots[si];
          if (!sl || !sl.type) {
            return '<div class="equip4-line is-empty">' +
              '<span class="equip4-slot-tag">S' + (si + 1) + '</span>' +
              '<span class="equip4-line-name">— 空 —</span>' +
              '</div>';
          }
          var def = getTypeDef(sl.type);
          var tier = Math.max(1, Math.min(15, Number(sl.tier) || 1));
          var val = (def && def.values) ? def.values[tier - 1] : 0;
          return '<div class="equip4-line">' +
            '<span class="equip4-slot-tag">S' + (si + 1) + '</span>' +
            '<span class="equip4-line-name">' + esc((def && def.name) || sl.type) + '</span>' +
            '<span class="tier-pill ' + tierClass(tier) + '">' + tier + '阶</span>' +
            '<span class="equip4-line-val">' + fmt(val, 2) + '%</span>' +
            '</div>';
        }).join('');

        return '<button type="button" class="equip4-card' + (isActive ? ' is-active' : '') + '" data-part="' + part.index + '" aria-pressed="' + (isActive ? 'true' : 'false') + '">' +
          '<div class="equip4-card-h">' +
          '<span class="equip4-part-name">' + esc(partFullName(part.index)) + '</span>' +
          (lvTxt ? '<span class="equip4-lv">' + esc(lvTxt) + '</span>' : '') +
          '<span class="equip4-badges">' +
          (hasMem ? '<span class="equip4-badge mem" title="已记忆锁定状态或目标条件">已记忆</span>' : '') +
          (isActive ? '<span class="equip4-badge active">计算中</span>' : '') +
          '</span>' +
          '</div>' +
          '<div class="equip4-lines">' + linesHtml + '</div>' +
          '</button>';
      }).join('');

      $$('[data-part]', equip4Grid).forEach(function (btn) {
        btn.addEventListener('click', function () {
          selectEquipmentPart(Number(btn.getAttribute('data-part')));
        });
      });
    }

    var activeIdxForSummary = extState.manualMode ? -1 : extState.activePartIndex;
    if (summaryHint) {
      summaryHint.textContent = extState.manualMode
        ? '纯手动模式（显示四部位总计）'
        : '高亮 = 当前部位（' + partFullName(extState.activePartIndex) + '）';
    }

    if (affixSummaryGrid) {
      var summary = summarizeCharacterEquipments(char.equipments, state.cfg.types, activeIdxForSummary);
      var visibleSummary = extState.hideZeroSummary
        ? summary.filter(function (item) { return item.count > 0; })
        : summary;

      if (visibleSummary.length === 0) {
        affixSummaryGrid.innerHTML =
          '<div class="affix-sum-empty">四件装备暂无词条（取消勾选「隐藏未命中」可查看全部 9 项）</div>';
      } else {
        affixSummaryGrid.innerHTML = visibleSummary.map(function (item) {
          var hasAffix = item.count > 0;
          var partChips = EQUIP_PARTS.map(function (p, pi) {
            var t = item.partTiers[pi];
            var isCur = activeIdxForSummary === pi;
            var cls = ['affix-part-chip', t === null ? 'is-empty' : '', isCur ? 'is-cur' : '']
              .filter(Boolean).join(' ');
            return '<span class="' + cls + '" title="' + esc(partFullName(pi)) + '">' + esc(partShortName(pi)) + (t === null ? '—' : t) + '</span>';
          }).join('');

          var itemCls = ['affix-sum-item', hasAffix ? 'has-affix' : 'is-zero', item.inActivePart ? 'in-active' : '']
            .filter(Boolean).join(' ');

          return '<div class="' + itemCls + '">' +
            '<div class="affix-sum-top">' +
            '<span class="affix-sum-name">' + esc(item.name) + '</span>' +
            '<span class="affix-sum-count">' + item.count + ' 条</span>' +
            '</div>' +
            '<div class="affix-sum-val">' + (hasAffix ? '+' + fmt(item.totalVal, 2) + '%' : '0.00%') + '</div>' +
            '<div class="affix-sum-parts">' + partChips + '</div>' +
            '</div>';
        }).join('');
      }
    }
  }

  /* ---------- 侧边栏 ---------- */
  function openSyncSidebarSync() {
    if (ext && ext.sidebarAction && ext.sidebarAction.open) {
      try {
        Promise.resolve(ext.sidebarAction.open()).catch(function () {});
      } catch (e) {
        /* 忽略不支持或受限调用 */
      }
      return;
    }
    if (ext && ext.tabs && ext.tabs.create && ext.runtime && ext.runtime.getURL) {
      void ext.tabs.create({ url: ext.runtime.getURL('sidebar.html?mode=sidebar'), active: true });
    }
  }

  function bindImportEvents() {
    var on = function (sel, ev, fn) {
      var el = $(sel);
      if (el) el.addEventListener(ev, fn);
    };

    on('#btnOpenSidebar', 'click', openSyncSidebarSync);
    on('#btnEmptyOpenSidebar', 'click', openSyncSidebarSync);

    on('#btnEmptyOpenLogin', 'click', function () {
      void openBlablalinkLoginTab(ext);
    });

    on('#btnEmptyManual', 'click', function () {
      extState.manualMode = true;
      extState.collapsed = true;
      saveUiPrefs();
      renderImportPanel();
      renderFourBindBar();
    });

    on('#btnToggleImport', 'click', function () {
      extState.collapsed = !extState.collapsed;
      saveUiPrefs();
      renderImportHeaderAndCardsOnly();
    });

    var toggleManualMode = function () {
      extState.manualMode = !extState.manualMode;
      if (!extState.manualMode && getSelectedCharacter()) {
        applySelectedPartToCalculator({ restoreMemory: true });
        if (extState.fourAutoSync) f4SyncFromCharacter();
        recalc(true);
      }
      saveUiPrefs();
      renderImportPanel();
      renderFourBindBar();
    };
    on('#btnManualMode', 'click', toggleManualMode);
    on('#btnResumeImport', 'click', function () {
      if (!extState.manualMode) return;
      toggleManualMode();
    });

    on('#btnResetPart', 'click', function () {
      var char = getSelectedCharacter();
      if (!char) return;
      delete extState.partMemory[memoryKey(char.nameCode, extState.activePartIndex)];
      void storageSet({ [STORAGE_KEYS.PART_MEMORY]: extState.partMemory }, ext);
      applySelectedPartToCalculator({ restoreMemory: false });
      renderImportPanel();
      recalc(true);
    });

    on('#charSearch', 'input', function (ev) {
      extState.searchQuery = String((ev.target && ev.target.value) || '');
      renderImportPanel();
    });

    on('#onlyAffixChars', 'change', function (ev) {
      extState.onlyWithAffix = Boolean(ev.target && ev.target.checked);
      saveUiPrefs();
      renderImportPanel();
    });

    on('#hideZeroSummary', 'change', function (ev) {
      extState.hideZeroSummary = Boolean(ev.target && ev.target.checked);
      saveUiPrefs();
      renderImportPanel();
    });

    on('#charSelect', 'change', function (ev) {
      var code = String((ev.target && ev.target.value) || '');
      if (!code) return;
      selectCharacter(code, { partIndex: 0, recalculate: true });
    });

    /* 四件规划：自动同步开关 + 「重新从角色同步四件」 */
    on('#f4AutoSync', 'change', function (ev) {
      extState.fourAutoSync = Boolean(ev.target && ev.target.checked);
      saveUiPrefs();
      if (extState.fourAutoSync && getSelectedCharacter() && !extState.manualMode) {
        f4SyncFromCharacter();
      }
      renderFourBindBar();
    });

    on('#btnF4Resync', 'click', function () {
      if (!getSelectedCharacter() || extState.manualMode) return;
      f4SyncFromCharacter();
    });

    if (ext && ext.storage && ext.storage.onChanged && ext.storage.onChanged.addListener) {
      ext.storage.onChanged.addListener(function (changes, areaName) {
        if (areaName !== 'local') return;
        if (changes[STORAGE_KEYS.SNAPSHOT]) {
          extState.snapshot = changes[STORAGE_KEYS.SNAPSHOT].newValue || null;
          var chars = getAllCharacters();
          if (chars.length > 0) {
            if (extState.onlyWithAffix && !chars.some(function (c) { return c.affixCount > 0; })) {
              extState.onlyWithAffix = false;
            }
            var keepCurrent = chars.some(function (c) {
              return String(c.nameCode) === String(extState.selectedNameCode);
            });
            if (!keepCurrent) {
              var firstPool = extState.onlyWithAffix
                ? chars.filter(function (c) { return c.affixCount > 0; })
                : chars;
              extState.selectedNameCode = String((firstPool[0] || chars[0]).nameCode);
              extState.activePartIndex = 0;
            }
            if (!extState.manualMode) {
              applySelectedPartToCalculator({ restoreMemory: true });
              if (extState.fourAutoSync) f4SyncFromCharacter();
              recalc(true);
            }
          }
          renderImportPanel();
          renderFourBindBar();
        }
        if (changes[STORAGE_KEYS.PART_MEMORY]) {
          extState.partMemory = changes[STORAGE_KEYS.PART_MEMORY].newValue || {};
          renderImportHeaderAndCardsOnly();
        }
      });
    }
  }

  async function hydrateFromStorage() {
    var hashParams = new URLSearchParams(String(window.location.hash || '').replace(/^#/, ''));
    var hashCode = hashParams.get('nameCode');
    var hashPart = hashParams.get('part');

    var data = await storageGet(
      [STORAGE_KEYS.SNAPSHOT, STORAGE_KEYS.PART_MEMORY, STORAGE_KEYS.UI_PREFS],
      ext
    ).catch(function () { return {}; });

    extState.snapshot = (data && data[STORAGE_KEYS.SNAPSHOT]) || null;
    extState.partMemory = (data && data[STORAGE_KEYS.PART_MEMORY] && typeof data[STORAGE_KEYS.PART_MEMORY] === 'object')
      ? data[STORAGE_KEYS.PART_MEMORY]
      : {};

    var prefs = (data && data[STORAGE_KEYS.UI_PREFS]) || {};
    if (typeof prefs.onlyWithAffix === 'boolean') extState.onlyWithAffix = prefs.onlyWithAffix;
    if (typeof prefs.hideZeroSummary === 'boolean') extState.hideZeroSummary = prefs.hideZeroSummary;
    if (typeof prefs.manualMode === 'boolean') extState.manualMode = prefs.manualMode;
    if (typeof prefs.collapsed === 'boolean') extState.collapsed = prefs.collapsed;
    if (typeof prefs.fourAutoSync === 'boolean') extState.fourAutoSync = prefs.fourAutoSync;

    var chars = getAllCharacters();
    if (chars.length > 0) {
      if (extState.onlyWithAffix && !chars.some(function (c) { return c.affixCount > 0; })) {
        extState.onlyWithAffix = false;
      }
      var preferredCode = hashCode || prefs.selectedNameCode || '';
      var hasPreferred = preferredCode && chars.some(function (c) {
        return String(c.nameCode) === String(preferredCode);
      });
      if (hasPreferred) {
        extState.selectedNameCode = String(preferredCode);
      } else {
        var pool = extState.onlyWithAffix ? chars.filter(function (c) { return c.affixCount > 0; }) : chars;
        extState.selectedNameCode = String((pool[0] || chars[0]).nameCode);
      }
      var rawPart = hashPart !== null ? Number(hashPart) : Number(prefs.activePartIndex == null ? 0 : prefs.activePartIndex);
      extState.activePartIndex = Number.isInteger(rawPart) ? Math.max(0, Math.min(3, rawPart)) : 0;

      if (!extState.manualMode) {
        applySelectedPartToCalculator({ restoreMemory: true });
        if (extState.fourAutoSync) f4SyncFromCharacter();
      }
    }

    renderImportPanel();
    renderFourBindBar();
    renderAll();
    recalc(true);
  }


  /* ------------------------------------------------------------------
   * 状态
   * ------------------------------------------------------------------ */
  var state = {
    cfg: E.defaultConfig(),
    start: E.defaultStart(),
    manual: { enabled: false, priority: [2, 1, 0], maxLocks: 2, minBand: 0 },
    result: null,
    manualResult: null,
    tab: 'pane-guide',
    /* 当前高亮的预设序号（null = 用户手动改过目标条件） */
    presetIndex: null,
    /* 计算模式：'single' 单件洗练计算 / 'four' 四件总值规划 */
    mode: 'single',
    /* 四件规划：各自独立留存输入状态，切换模式不会丢失 */
    four: {
      starts: E.defaultFourStarts(),
      targets: [
        { type: 'atk', count: 2, targetValue: '' },
        { type: 'elite', count: 2, targetValue: '' },
        { type: 'ammo', count: 1, targetValue: '' }
      ],
      result: null,
      /* 计算方式：'dynamic' 全局计算（默认）| 'static' 单件逐个计算 */
      viewMode: 'dynamic',
      /* 搜索深度 2 档：'fast' 快速（5s 内，默认）| 'extreme' 极限（无时长限制 · 全局最优） */
      effort: 'fast',
      /* 参数已更新但尚未重新计算（非空时在操作区下方提示） */
      dirty: false,
      /* 手动中止后的标注文案（非空时在结果顶部提示） */
      stopNote: '',
      /* 同步降级提示（非空时在结果顶部提示） */
      syncNote: ''
    }
  };

  var COST_KEYS = [
    ['base', '基础洗练消耗'],
    ['lock1', '锁第 1 个'],
    ['lock2', '锁第 2 个'],
    ['lock3', '锁第 3 个'],
    ['extra', '每锁 +1/次']
  ];

  function fmt(n, d) {
    if (n === null || n === undefined || !isFinite(n)) return '—';
    var v = Number(n);
    if (Math.abs(v) >= 10000) return v.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return v.toFixed(d === undefined ? 2 : d);
  }
  function pct(n, d) {
    if (!isFinite(n)) return '—';
    var v = n * 100;
    if (v > 0 && v < 0.01) return '<0.01%';
    return v.toFixed(d === undefined ? 2 : d) + '%';
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ------------------------------------------------------------------
   * 渲染：槽位
   * ------------------------------------------------------------------ */
  function typeOptions(sel) {
    var out = '<option value="">— 空 / 无词条 —</option>';
    state.cfg.types.forEach(function (t) {
      out += '<option value="' + t.id + '"' + (t.id === sel ? ' selected' : '') + '>' + esc(t.name) + '</option>';
    });
    return out;
  }

  function renderSlots() {
    var area = $('#slotArea');
    var html = '';
    for (var i = 0; i < 3; i++) {
      var s = state.start.slots[i];
      var hasType = !!s.type;
      var tl = 1;
      for (var k = 0; k < state.cfg.types.length; k++) {
        if (state.cfg.types[k].id === s.type) tl = state.cfg.types[k].values.length;
      }
      var tier = Math.max(1, Math.min(tl, s.tier || 1));
      var val = 0;
      for (var k2 = 0; k2 < state.cfg.types.length; k2++) {
        if (state.cfg.types[k2].id === s.type) val = state.cfg.types[k2].values[tier - 1];
      }
      var achieved = null, isTarget = false;
      if (hasType) {
        achieved = false;
        state.cfg.reqs.forEach(function (r) {
          if (r.cands.indexOf(s.type) >= 0) {
            isTarget = true;
            if (tier >= (r.minTier || 1)) achieved = true;
          }
        });
      }
      html += '<div class="slot ' + (s.locked ? 'locked' : 'empty') + '">' +
        '<div class="slot-h">' +
          '<span class="slot-tag">SLOT ' + (i + 1) + '</span>' +
          '<span class="slot-chance">出现率 ' + fmt(state.cfg.slotProbs[i], 0) + '%</span>' +
          '<div class="right">' +
            (hasType ? '<span class="lock-label">锁定</span>' +
              '<label class="switch"><input type="checkbox" data-lock="' + i + '"' + (s.locked ? ' checked' : '') + '><span class="slider"></span></label>'
              : '') +
          '</div>' +
        '</div>' +
        '<div class="slot-grid">' +
          '<div>' +
            '<select data-type="' + i + '">' + typeOptions(s.type) + '</select>' +
          '</div>' +
          '<div class="slot-tier">' +
            '<select data-tier="' + i + '"' + (hasType ? '' : ' disabled') + '>' +
              (function () {
                var o = '';
                for (var t2 = 1; t2 <= tl; t2++) o += '<option value="' + t2 + '"' + (t2 === tier ? ' selected' : '') + '>' + t2 + ' 阶</option>';
                return o;
              })() +
            '</select>' +
            (hasType ? '<div class="tier-val">' + fmt(val, 2) + '%</div>' : '<div class="tier-val">—</div>') +
          '</div>' +
        '</div>' +
        (hasType ?
          '<div style="margin-top:8px;display:flex;gap:6px;align-items:center;flex-wrap:wrap">' +
            '<span class="slot-badge ' + (achieved ? 'ok' : 'no') + '">' +
              (achieved ? '当前阶数已满足目标' : (isTarget ? '未达目标阶数' : '非目标词条')) + '</span>' +
            '<span style="font-size:calc(10.5px + var(--fs-bump));color:var(--txt-3)">' +
              (s.locked ? '已锁定：不会被「变更效果」重掷' : '未锁定：「变更效果」会重掷它，「变更数值」只换阶数') + '</span>' +
          '</div>' : '') +
      '</div>';
    }
    area.innerHTML = html;

    $$('[data-type]', area).forEach(function (el) {
      el.addEventListener('change', function () {
        var i = +el.getAttribute('data-type');
        var old = state.start.slots[i];
        if (!el.value) {
          state.start.slots[i] = { type: null, tier: 1, locked: false };
        } else {
          state.start.slots[i] = { type: el.value, tier: old.tier || 1, locked: old.locked || false };
        }
        scheduleMemorySave();
        recalc();
      });
    });
    $$('[data-tier]', area).forEach(function (el) {
      el.addEventListener('change', function () {
        var i = +el.getAttribute('data-tier');
        state.start.slots[i].tier = +el.value;
        scheduleMemorySave();
        recalc();
      });
    });
    $$('[data-lock]', area).forEach(function (el) {
      el.addEventListener('change', function () {
        var i = +el.getAttribute('data-lock');
        state.start.slots[i].locked = el.checked;
        scheduleMemorySave();
        recalc();
      });
    });
  }

  /* ------------------------------------------------------------------
   * 渲染：目标条件
   * ------------------------------------------------------------------ */
  function renderReqs() {
    var area = $('#reqArea');
    var reqs = state.cfg.reqs;
    var html = '';
    reqs.forEach(function (r, i) {
      var tl = 1;
      r.cands.forEach(function (cid) {
        for (var k = 0; k < state.cfg.types.length; k++) {
          if (state.cfg.types[k].id === cid) tl = state.cfg.types[k].values.length;
        }
      });
      if (!r.cands.length) tl = 15;
      var minT = Math.max(1, Math.min(15, r.minTier || 1));
      html += '<div class="req" data-req="' + i + '">' +
        '<div class="req-h">' +
          '<div class="req-idx" title="目标序号，与槽位无关">目标 ' + (i + 1) + '</div>' +
          '<span class="ttl">' + (r.cands.length > 1 ? '多选一（OR）目标' : '固定目标') + '</span>' +
          '<div class="right">' +
            (reqs.length > 1 ? '<button class="btn ghost sm" data-delreq="' + i + '">删除</button>' : '') +
          '</div>' +
        '</div>' +
        (r.cands.length > 1 ? multiNote(r) : '') +
        '<div class="cands">' +
          state.cfg.types.map(function (t) {
            var on = r.cands.indexOf(t.id) >= 0;
            /* 3 列 × 3 行紧凑排布：窄列里用「缩写 + 完整名悬停」保证不截断 */
            return '<label class="cand ' + (on ? 'on' : '') + '" title="' + esc(t.name) + '">' +
              '<input type="checkbox" data-cand="' + i + '" data-cid="' + t.id + '"' + (on ? ' checked' : '') + '>' +
              '<span class="dot">' + (on ? '✓' : '') + '</span>' +
              '<span class="nm">' + esc(t.name) + '</span>' +
              (t.abbr ? '<span class="ab">' + esc(t.abbr) + '</span>' : '') +
              '</label>';
          }).join('') +
        '</div>' +
        '<div class="req-tier">' +
          '<select data-mintier="' + i + '">' +
            (function () {
              var o = '';
              for (var t2 = 1; t2 <= 15; t2++) {
                o += '<option value="' + t2 + '"' + (t2 === minT ? ' selected' : '') + '>' +
                  (t2 === 1 ? '1 阶（不限）' : '≥ ' + t2 + ' 阶') + '</option>';
              }
              return o;
            })() +
          '</select>' +
          '<span class="tier-preview" id="tprev-' + i + '">' + tierPreview(r, minT) + '</span>' +
        '</div>' +
      '</div>';
    });
    area.innerHTML = html;

    $$('[data-cand]', area).forEach(function (el) {
      el.parentNode.addEventListener('click', function (ev) {
        ev.preventDefault();
        var i = +el.getAttribute('data-cand');
        var cid = el.getAttribute('data-cid');
        var arr = state.cfg.reqs[i].cands;
        var pos = arr.indexOf(cid);
        if (pos >= 0) arr.splice(pos, 1); else arr.push(cid);
        state.presetIndex = null;      // 手动改过目标条件：取消预设高亮
        scheduleMemorySave();
        recalc();
      });
    });
    $$('[data-mintier]', area).forEach(function (el) {
      el.addEventListener('change', function () {
        var i = +el.getAttribute('data-mintier');
        state.cfg.reqs[i].minTier = +el.value;
        state.presetIndex = null;      // 手动改过目标条件：取消预设高亮
        var pv = $('#tprev-' + i);
        if (pv) pv.innerHTML = tierPreview(state.cfg.reqs[i], +el.value);
        scheduleMemorySave();
        recalc();
      });
    });
    $$('[data-delreq]', area).forEach(function (el) {
      el.addEventListener('click', function () {
        state.cfg.reqs.splice(+el.getAttribute('data-delreq'), 1);
        state.presetIndex = null;      // 手动改过目标条件：取消预设高亮
        scheduleMemorySave();
        recalc();
      });
    });
  }

  /* 多选一目标的说明小字 */
  function multiNote(r) {
    var names = r.cands.map(function (cid) {
      for (var k = 0; k < state.cfg.types.length; k++) {
        if (state.cfg.types[k].id === cid) return state.cfg.types[k].name;
      }
      return cid;
    });
    return '<div class="req-multi-note">' +
      '<span class="k">多选一：</span>' +
      '<span class="v">' + esc(names.join(' / ')) + '</span>' +
      '<span>（已选 ' + r.cands.length + ' 项，命中任意一项即可）</span>' +
      '</div>';
  }

  function tierPreview(r, minTier) {
    if (!r.cands.length) return '<span class="p">未选择词条</span>';
    var out = [];
    r.cands.forEach(function (cid) {
      for (var k = 0; k < state.cfg.types.length; k++) {
        if (state.cfg.types[k].id === cid) {
          out.push('<span class="p">' + esc(state.cfg.types[k].name) + '</span> ' +
            fmt(state.cfg.types[k].values[Math.max(0, Math.min(14, minTier - 1))], 2) + '%');
        }
      }
    });
    return out.join(' &nbsp;|&nbsp; ');
  }

  /* ------------------------------------------------------------------
   * 渲染：高级参数
   * ------------------------------------------------------------------ */
  function renderParams() {
    var sp = $('#slotProbArea');
    sp.innerHTML = [0, 1, 2].map(function (i) {
      return '<div>' +
        '<label class="lbl" style="font-size:calc(10.5px + var(--fs-bump))">槽位 ' + (i + 1) + '</label>' +
        '<input type="number" data-slotp="' + i + '" step="1" min="0" max="100" value="' + state.cfg.slotProbs[i] + '">' +
      '</div>';
    }).join('');

    var ca = $('#costArea');
    ca.innerHTML = COST_KEYS.map(function (kv) {
      return '<div>' +
        '<label class="lbl" style="font-size:calc(10.5px + var(--fs-bump))">' + kv[1] + '</label>' +
        '<input type="number" data-cost="' + kv[0] + '" step="1" min="0" value="' + state.cfg.costs[kv[0]] + '">' +
      '</div>';
    }).join('');

    var wa = $('#weightArea');
    wa.innerHTML = state.cfg.types.map(function (t) {
      return '<label style="display:flex;align-items:center;gap:6px;font-size:calc(11.5px + var(--fs-bump))">' +
        '<span style="flex:0 0 88px;color:var(--txt-2)">' + esc(t.name) + '</span>' +
        '<input type="number" data-weight="' + t.id + '" step="1" min="0" max="100" value="' + t.weight + '" style="padding:4px 6px;font-size:calc(11px + var(--fs-bump))">' +
      '</label>';
    }).join('');

    var ta = $('#tierProbArea');
    ta.innerHTML = state.cfg.tierProbs.map(function (p, i) {
      return '<div>' +
        '<label class="lbl" style="font-size:calc(10px + var(--fs-bump));margin-bottom:2px">' + (i + 1) + ' 阶</label>' +
        '<input type="number" data-tierp="' + i + '" step="1" min="0" max="100" value="' + p + '" style="padding:4px 6px;font-size:calc(11px + var(--fs-bump))">' +
      '</div>';
    }).join('');

    $$('[data-slotp]').forEach(function (el) {
      el.addEventListener('input', function () {
        state.cfg.slotProbs[+el.getAttribute('data-slotp')] = el.value === '' ? '' : +el.value;
        recalc();
      });
    });
    $$('[data-cost]').forEach(function (el) {
      el.addEventListener('input', function () {
        state.cfg.costs[el.getAttribute('data-cost')] = el.value === '' ? '' : +el.value;
        recalc();
      });
    });
    $$('[data-weight]').forEach(function (el) {
      el.addEventListener('input', function () {
        var id = el.getAttribute('data-weight');
        state.cfg.types.forEach(function (t) { if (t.id === id) t.weight = el.value === '' ? '' : +el.value; });
        recalc();
      });
    });
    $$('[data-tierp]').forEach(function (el) {
      el.addEventListener('input', function () {
        state.cfg.tierProbs[+el.getAttribute('data-tierp')] = el.value === '' ? '' : +el.value;
        recalc();
      });
    });
    updateSums();
  }

  function updateSums() {
    var ws = 0, badW = false;
    state.cfg.types.forEach(function (t) { if (t.weight === '' || !isFinite(t.weight)) badW = true; else ws += +t.weight; });
    var ts = 0, badT = false;
    state.cfg.tierProbs.forEach(function (p) { if (p === '' || !isFinite(p)) badT = true; else ts += +p; });
    var we = $('#weightSum');
    var te = $('#tierSum');
    if (we) we.innerHTML = '当前合计：<b style="color:' + (Math.abs(ws - 100) < 1e-6 && !badW ? 'var(--green)' : 'var(--red)') + '">' +
      fmt(ws, 2) + '%</b>' + (badW ? ' · 存在空值或非法值' : '');
    if (te) te.innerHTML = '当前合计：<b style="color:' + (Math.abs(ts - 100) < 1e-6 && !badT ? 'var(--green)' : 'var(--red)') + '">' +
      fmt(ts, 2) + '%</b>' + (badT ? ' · 存在空值或非法值' : '');
  }

  /* ------------------------------------------------------------------
   * 渲染：手动策略
   * ------------------------------------------------------------------ */
  function renderManual() {
    var pa = $('#prioArea');
    pa.innerHTML = [0, 1, 2].map(function (slot) {
      var pos = state.manual.priority.indexOf(slot);
      return '<div style="flex:1;min-width:0">' +
        '<label class="lbl" style="font-size:calc(10.5px + var(--fs-bump))">槽位 ' + (slot + 1) + '</label>' +
        '<input type="number" data-prio="' + slot + '" min="0" max="2" step="1" value="' + (pos < 0 ? 2 : pos) + '" style="text-align:center">' +
      '</div>';
    }).join('') +
      '<div style="flex:0 0 auto;align-self:flex-end"><span style="font-size:calc(10.5px + var(--fs-bump));color:var(--txt-3)">0 = 最优先</span></div>';

    var mb = $('#manMinBand');
    var opts = '<option value="0">0（低阶也锁）</option>';
    for (var b = 1; b <= 3; b++) opts += '<option value="' + b + '"' + (b === state.manual.minBand ? ' selected' : '') + '>' + b + ' 级档位</option>';
    mb.innerHTML = opts;
    mb.value = String(state.manual.minBand);
    mb.addEventListener('change', function () { state.manual.minBand = +mb.value; recalc(); });

    $$('[data-prio]').forEach(function (el) {
      el.addEventListener('change', function () {
        var slot = +el.getAttribute('data-prio');
        var v = Math.max(0, Math.min(2, +el.value || 0));
        var order = state.manual.priority.slice();
        var old = order.indexOf(slot);
        order.splice(old, 1);
        order.splice(v, 0, slot);
        state.manual.priority = order;
        renderManual();
        recalc();
      });
    });

    $('#manMaxLock').value = String(state.manual.maxLocks);
  }

  /* ------------------------------------------------------------------
   * 校验
   * ------------------------------------------------------------------ */
  function collectErrors() {
    return E.validateConfig(state.cfg);
  }

  function showErrors(errors) {
    var box = $('#globalError');
    if (!errors || !errors.length) { box.innerHTML = ''; return; }
    box.innerHTML = '<div class="notice err">' +
      '<span class="ic">⚠</span><div><strong>参数存在错误，已停止计算</strong>' +
      '<ul>' + errors.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul></div></div>';
  }

  /* ------------------------------------------------------------------
   * 计算
   * ------------------------------------------------------------------ */
  var calcTimer = null;
  function recalc(immediate) {
    if (calcTimer) clearTimeout(calcTimer);
    var run = function () {
      /* 高级参数（权重 / 阶数概率 / 槽位概率 / 石头成本）两个模式共享 */
      if (state.mode === 'four') {
        renderFourItems();
        renderFourTargets();
        renderFourSummary();
        /* 参数变动只刷新校验与汇总并提示，不打断当前查看的结果 */
        f4SetDirty(true, state.four.result
          ? '高级参数已更新，点击「开始计算」按当前设置重新求解（下方结果对应旧参数）'
          : '高级参数已更新，点击「开始计算」');
        if (!state.four.result && !f4Running) f4Solve();
        return;
      }
      renderSlots();
      renderReqs();
      renderPresets();
      updateSums();
      doCalc();
    };
    if (immediate) run(); else calcTimer = setTimeout(run, 220);
  }

  function doCalc() {
    var errors = collectErrors();
    showErrors(errors);
    if (errors.length) {
      state.result = null;
      state.manualResult = null;
      $('#detailCard').style.display = 'none';
      $('#resultArea').innerHTML = '<div class="empty"><div class="big">⚠</div>请先修正上方参数错误</div>';
      $('#resultSub').textContent = '参数错误';
      return;
    }

    var res = null, man = null;
    try {
      res = E.solve(state.cfg, state.start, {});
    } catch (err) {
      $('#resultArea').innerHTML = '<div class="notice err"><span class="ic">⚠</span><div><strong>求解异常</strong>' + esc(err.message) + '</div></div>';
      return;
    }
    if (!res.ok) {
      state.result = null;
      $('#detailCard').style.display = 'none';
      $('#resultArea').innerHTML = '<div class="notice err"><span class="ic">⚠</span><div><strong>无法求解</strong><ul>' +
        res.errors.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul></div></div>';
      return;
    }

    if (state.manual.enabled) {
      try {
        man = E.solve(state.cfg, state.start, {
          manual: {
            enabled: true,
            slotPriority: state.manual.priority,
            maxLocks: state.manual.maxLocks,
            minBand: state.manual.minBand,
            enterPhase2: true
          }
        });
      } catch (e) { man = null; }
    }

    state.result = res;
    state.manualResult = man && man.ok ? man : null;
    $('#resultSub').textContent = '最优策略 · ' + res.states + ' 个状态';

    renderResult(res, state.manualResult);
    $('#detailCard').style.display = '';
    renderGuide(res);
    renderPhase2(res);
    renderManualCompare(res, state.manualResult);
    renderDataTable();
    renderSimulator();
    switchTab(state.tab);
  }

  /* ------------------------------------------------------------------
   * 结果卡片
   * ------------------------------------------------------------------ */
  function renderResult(res, man) {
    var t = res.totals;
    var area = $('#resultArea');
    var total = t.stones || 1;
    var p1w = (t.phase1Stones / total) * 100;
    var p2w = (t.phase2Stones / total) * 100;
    var lkw = (t.lockStones / total) * 100;

    var html = '';

    if (t.stones <= 1e-9) {
      html += '<div class="notice info"><span class="ic">✓</span><div>当前初始状态已满足全部目标条件（词条种类与阶数均达标），<b>无需任何洗练</b>。</div></div>';
    } else if (res.p1Only) {
      html += '<div class="notice info"><span class="ic">ℹ</span><div>三个槽位的<b>词条种类已经覆盖全部目标</b>，只差阶数：' +
        '<b>不需要再点「变更效果」</b>，直接进入「变更数值」阶段把阶数刷上去即可。</div></div>';
    }

    html += '<div class="metrics">' +
      '<div class="metric">' +
        '<div class="k">期望总消耗</div>' +
        '<div class="v">' + fmt(t.stones, 1) + '<span class="u">颗石头</span></div>' +
        '<div class="x">约 ' + fmt(t.totalRolls, 1) + ' 次洗练</div>' +
        '<div class="bar">' +
          '<i style="width:' + p1w + '%;background:linear-gradient(90deg,#0052D9,#4582E6)"></i>' +
          '<i style="width:' + p2w + '%;background:linear-gradient(90deg,#E37318,#F0A96B)"></i>' +
          '<i style="width:' + lkw + '%;background:linear-gradient(90deg,#8C8C8C,#BDBDBD)"></i>' +
        '</div>' +
      '</div>' +
      '<div class="metric blue">' +
        '<div class="k">第一阶段 · 洗种类</div>' +
        '<div class="v">' + fmt(t.phase1Stones, 1) + '<span class="u">颗</span></div>' +
        '<div class="x">' + fmt(t.phase1Rolls, 1) + ' 次「变更效果」</div>' +
      '</div>' +
      '<div class="metric gold">' +
        '<div class="k">第二阶段 · 洗数值</div>' +
        '<div class="v">' + fmt(t.phase2Stones, 1) + '<span class="u">颗</span></div>' +
        '<div class="x">' + fmt(t.phase2Rolls, 1) + ' 次「变更数值」</div>' +
      '</div>' +
      '<div class="metric">' +
        '<div class="k">锁定消耗</div>' +
        '<div class="v">' + fmt(t.lockStones, 1) + '<span class="u">颗</span></div>' +
        '<div class="x">摊到 ' + fmt(t.totalRolls, 1) + ' 次洗练</div>' +
      '</div>' +
    '</div>';

    // 初始状态分析
    html += '<div class="panel"><h3>初始状态处置 <span class="tag gd">第一步</span></h3>';
    var actions = [];
    (res.chosenStart.unlockSlots || []).forEach(function (s) {
      actions.push('解锁第 ' + (s + 1) + ' 槽');
    });
    var initAdd = res.chosenStart.initLockSlots || 0;
    if (res.chosenStart.act !== -1 && initAdd) {
      for (var s2 = 0; s2 < 3; s2++) if (initAdd & (1 << s2)) actions.push('锁定第 ' + (s2 + 1) + ' 槽');
    }
    /* 建议动作 = 这一步真正的操作：
       · 已达标 → 什么都不用做
       · 种类已齐备（act === -1）→ 直接洗数值；即使有解锁需求也由阶段二免费处理
       · 否则才是「洗种类」 */
    var actText;
    if (t.stones <= 1e-9) actText = '无需操作：目标已全部达成';
    else if (res.chosenStart.act === -1) actText = '直接进入「变更数值」阶段（洗阶数）';
    else if (actions.length) actText = actions.join(' → ') + ' → 点击「变更效果」洗种类';
    else actText = res.startLocked ? '保持当前锁定，洗种类' : '不锁定，直接洗种类';
    html += '<div class="kv"><span class="k">建议动作</span><span class="v cy">' + esc(actText) + '</span></div>';
    if (res.p1Only && t.stones > 1e-9) {
      html += '<div class="kv"><span class="k">词条种类</span><span class="v cy">已全部命中目标，无需洗种类</span></div>';
    }
    html += '<div class="kv"><span class="k">初始已满足的目标</span><span class="v">' + countSatisfied(res) + ' / ' + state.cfg.reqs.length + '</span></div>';

    /* ---- 可选锁定方案枚举 ---- */
    var seenPlan = {};
    var opts = (res.startOptions || []).slice()
      .sort(function (a, b) { return a.cost - b.cost; })
      .filter(function (o) {
        var key = o.act + '|' + o.keepMask + '|' + o.cost.toFixed(2);
        if (seenPlan[key]) return false;
        seenPlan[key] = 1;
        return true;
      });
    if (opts.length) {
      html += '<div class="tbl-wrap" style="margin-top:10px;margin-bottom:0"><table class="opts"><thead><tr>' +
        '<th style="width:24px"></th>' +
        '<th>起手方案</th><th>起手锁定</th>' +
        '<th style="text-align:right">期望总消耗</th>' +
        '<th style="text-align:right">洗种类</th>' +
        '<th style="text-align:right">洗数值</th>' +
        '<th style="text-align:right">锁定</th>' +
        '</tr></thead><tbody>';
      opts.forEach(function (o, oi) {
        var isBest = (oi === 0);
        var diff = o.cost - opts[0].cost;
        html += '<tr' + (isBest ? ' class="best"' : '') + '>' +
          '<td class="mid">' + (isBest ? '<span style="color:var(--green);font-weight:900">★</span>' : '') + '</td>' +
          '<td>' + planLabel(o) +
            (isBest ? ' <span class="tag-lock ok">当前最优</span>' : '') +
            (diff > 0.01 ? ' <span style="color:var(--txt-3);font-size:calc(10.5px + var(--fs-bump))">+' + fmt(diff, 1) + '</span>' : '') +
          '</td>' +
          '<td style="font-size:calc(11px + var(--fs-bump))">' + slotEntryDesc(o, res.model) + '</td>' +
          '<td class="num" style="color:' + (isBest ? 'var(--cyan-2)' : 'var(--txt)') + ';font-weight:800">' + fmt(o.cost, 1) + '</td>' +
          '<td class="num" style="color:var(--txt-2)">' + fmt(o.vec[0], 1) + '</td>' +
          '<td class="num" style="color:var(--txt-2)">' + fmt(o.vec[1], 1) + '</td>' +
          '<td class="num" style="color:var(--txt-2)">' + fmt(o.vec[2], 1) + '</td>' +
          '</tr>';
      });
      html += '</tbody></table></div>';
      html += '<div class="mini-note">' +
        '上表按「起手锁哪几个槽」枚举方案：<b>锁得越多，单次洗练越贵，但已有词条不会被重掷</b>，' +
        '取舍由精确解析解给出。' +
        '</div>';
    }
    html += '</div>';

    // 手动策略对比
    if (man) {
      var diff = man.totals.stones - t.stones;
      var pctDiff = t.stones > 0 ? (diff / t.stones) * 100 : 0;
      html += '<div class="notice ' + (diff > 0.01 ? 'warn' : 'info') + '"><span class="ic">' + (diff > 0.01 ? '⚠' : '✓') + '</span><div>' +
        '<b>手动策略：' + fmt(man.totals.stones, 1) + ' 颗</b>　vs　最优策略：' + fmt(t.stones, 1) + ' 颗<br>' +
        (diff > 0.01
          ? '你指定的手动策略比最优策略多花 <b style="color:var(--gold-2)">' + fmt(diff, 1) + ' 颗石头</b>（+' + fmt(pctDiff, 1) + '%）'
          : (diff < -0.01 ? '手动策略反而更省 ' + fmt(-diff, 1) + ' 颗（可能最优策略的约束更严格）'
            : '手动策略与最优策略一致')) +
        '</div></div>';
    }

    area.innerHTML = html;
  }

  /* 把方案的锁定槽位 + 词条 + 阶数写成可读文本 */
  function slotEntryDesc(opt, model) {
    if (!opt.keepMask) return '<span style="color:var(--txt-3)">不锁任何槽位</span>';
    var parts = [];
    for (var k = 0; k < 3; k++) {
      if (!(opt.keepMask & (1 << k))) continue;
      var lb = (opt.keepView || [])[k];
      var nm = '—', tierTxt = '';
      if (lb && model) {
        var t = Math.floor((lb - 1) / 16);
        if (t >= 0 && t < model.n) nm = model.types[t].name;
        var sl = state.start.slots[k];
        if (sl && sl.type && model.types[t] && model.types[t].id === sl.type) tierTxt = ' ' + (sl.tier || 1) + '阶';
      }
      parts.push('第' + (k + 1) + '槽「' + nm + tierTxt + '」');
    }
    return '锁定 ' + parts.join(' + ') +
      (pcOf(opt.keepMask) >= 3 ? ' → <b style="color:var(--green)">三槽全锁</b>'
        : ' <span style="color:var(--txt-3)">（另 ' + (3 - pcOf(opt.keepMask)) + ' 槽可洗）</span>');
  }

  /* 起手方案的一句话标签：这一步到底做什么 */
  function planLabel(o) {
    if (o.cost <= 1e-9) return '无需操作（目标已达成）';
    if (o.act === -1) return o.initLockSlots ? '先锁住词条，再洗数值' : '直接进入「变更数值」';
    if (o.initLockSlots) return '锁住词条，继续洗种类';
    if (o.unlockSlots && o.unlockSlots.length) return '解锁后继续洗种类';
    return o.keepMask ? '保持锁定，继续洗种类' : '不锁定，直接洗种类';
  }

  /* 初始状态里「已满足的目标数」。
     目标与槽位之间做最大二分匹配：只要存在一种「目标 ↔ 槽位」的一一对应关系即可，
     与目标的先后顺序无关（同一槽位只能满足一个目标，同一词条也只能出现在一个槽位里）。
     未锁定的词条同样算数 —— 它此刻真实存在于装备上（「变更数值」会保留种类）。 */
  function countSatisfied(res) {
    var slots = [];
    for (var s = 0; s < 3; s++) slots.push(s);
    var reqs = state.cfg.reqs;
    var cand = [];
    for (var r = 0; r < reqs.length; r++) {
      var arr = [];
      for (var i = 0; i < slots.length; i++) {
        var sl = state.start.slots[slots[i]];
        if (!sl || !sl.type) continue;
        if (reqs[r].cands.indexOf(sl.type) >= 0 && (sl.tier || 1) >= (reqs[r].minTier || 1)) arr.push(i);
      }
      cand.push(arr);
    }
    var matchSlot = {}, matched = 0;
    function tryAssign(ri, seen) {
      var a = cand[ri];
      for (var k = 0; k < a.length; k++) {
        var si = a[k];
        if (seen[si]) continue;
        seen[si] = 1;
        if (matchSlot[si] === undefined || tryAssign(matchSlot[si], seen)) {
          matchSlot[si] = ri;
          return true;
        }
      }
      return false;
    }
    for (var r2 = 0; r2 < reqs.length; r2++) if (tryAssign(r2, {})) matched++;
    return matched;
  }

  /* ------------------------------------------------------------------
   * 分步行动指南
   * ------------------------------------------------------------------ */
  function slotName(s) { return '第 ' + (s + 1) + ' 槽'; }

  function pcOf(m) { var c = 0; while (m) { c += m & 1; m >>= 1; } return c; }

  /* 把"本次要新锁哪些槽位"翻译成可读文本 */
  function lockTargets(row) {
    if (!row.lockSlots) return '';
    var parts = [];
    for (var i = 0; i < 3; i++) {
      if (!(row.lockSlots & (1 << i))) continue;
      parts.push(slotName(i));
    }
    return parts.join(' + ');
  }

  /* 描述指定 mask 的槽位及其词条（来自用户输入） */
  function describeMaskSlots(mask) {
    var out = [];
    for (var i = 0; i < 3; i++) {
      if (!(mask & (1 << i))) continue;
      var sl = state.start.slots[i];
      if (!sl || !sl.type) continue;
      var nm = '';
      state.cfg.types.forEach(function (t) { if (t.id === sl.type) nm = t.name; });
      if (!nm) continue;
      out.push('第' + (i + 1) + '槽「' + nm + ' ' + (sl.tier || 1) + '阶」');
    }
    return out.join('、');
  }

  /* 描述当前实际锁定的槽位及其词条（来自用户输入） */
  function describeLockedSlots(res) {
    return describeMaskSlots(res.startLocked);
  }

  function renderGuide(res) {
    var area = $('#pane-guide');
    var g = res.guide;
    var html = '';

    // 概览三步
    html += '<div class="panel" style="margin-bottom:14px"><h3>策略总览</h3>';
    var step = 1;
    var afterStartMask = (g.start.keepMask | res.fixedMask);
    var startLockChanged = (g.start.act !== -1 && afterStartMask !== res.startLocked);
    html += '<div class="step"><div class="step-n">' + (step++) + '</div><div class="step-c">' +
      '<div class="t">起步：' + esc(g.start.actionText) + '</div>' +
      '<div class="d">当前锁定：<b>' + esc(g.start.lockedDesc || g.start.keepDesc) + '</b>' +
      (startLockChanged ? ' → 起手锁定：<b>' + esc(g.start.keepDesc) + '</b>' : '') +
      '　剩余期望：<b>' + fmt(g.start.cost, 1) + '</b> 颗石头</div>' +
      '</div></div>';

    var lv0 = g.levels[0];
    var lockRows0 = lv0.rows.filter(function (r) { return r.lock; });
    var keepRows0 = lv0.rows.filter(function (r) { return !r.lock && !r.enterPhase2; });
    var doneRows0 = lv0.rows.filter(function (r) { return r.enterPhase2; });
    var lockedDesc0 = describeLockedSlots(res);
    var activeMask0 = (lv0.baseMask | res.fixedMask);
    var activeDesc0 = describeMaskSlots(activeMask0);
    /* 最优策略第一步就直接进阶段二 → 种类已经齐备，阶段一整体跳过 */
    var skipPhase1 = (g.start.act === -1);
    var allDone = (res.totals.stones <= 1e-9);

    html += '<div class="step"><div class="step-n">' + (step++) + '</div><div class="step-c">' +
      '<div class="t">阶段一：洗词条种类' + (skipPhase1 ? '（跳过）' : '') + '</div><div class="d">';
    if (allDone) {
      html += '<b>目标已全部达成</b>，阶段一不需要任何操作。<br>';
    } else if (skipPhase1) {
      html += '<b>不需要洗种类</b>：三个槽位当前已经覆盖全部目标种类' +
        (lockedDesc0 ? '（已锁：<b>' + esc(lockedDesc0) + '</b>）' : '（均未锁定，但种类都在场）') +
        '，此时点「变更效果」只会把已经凑齐的种类重掷掉。<br>' +
        '<span style="color:var(--txt-3)">直接跳到阶段二洗阶数即可。</span>';
    } else {
      if (activeDesc0) {
        html += (activeMask0 !== res.startLocked ? '起手已锁：' : '当前已锁：') +
          '<b>' + esc(activeDesc0) + '</b>，这些槽位不会被重洗。<br>';
      }
      if (lockRows0.length) {
        html += '当出现下列目标词条时<b>立即锁定</b>，其余情况继续洗：<br>';
        var bySlot = {};
        lockRows0.forEach(function (r) {
          var k = r.slot + '|' + r.labelName;
          bySlot[k] = r;
        });
        Object.keys(bySlot).forEach(function (k) {
          var r = bySlot[k];
          var lockTxt = lockTargets(r);
          html += '· 在 ' + slotName(r.slot) + ' 出现「' + esc(r.labelName) + '」' + (r.bandDesc ? '（' + esc(r.bandDesc) + '）' : '') +
            ' → <b>锁定 ' + esc(lockTxt) + '</b>（花费 ' + fmt(r.lockCost, 0) + ' 颗），之后剩余期望 <b>' + fmt(r.cost, 1) + '</b> 颗<br>';
        });
      } else if (activeMask0 === 0) {
        html += '在 0 锁状态下，<b>不锁定任何词条</b>直接反复洗练直到种类齐备。<br>';
      } else {
        html += '在其余未锁定槽位上，<b>不需要再追加锁定</b>，继续洗练直到种类齐备即可。<br>';
      }
      if (keepRows0.length) {
        var seenKeep = {};
        var keepTxt = [];
        keepRows0.forEach(function (r) {
          var k = r.slot + '|' + r.labelName + '|' + r.bandDesc;
          if (seenKeep[k]) return;
          seenKeep[k] = 1;
          keepTxt.push(slotName(r.slot) + '「' + esc(r.labelName) + '」' +
            (r.bandDesc ? '<span style="opacity:.75"> ' + esc(r.bandDesc) + '</span>' : ''));
        });
        html += '<span style="color:var(--txt-3)">不锁定（' + keepTxt.length + ' 种情形）：' +
          keepTxt.slice(0, 4).join('、') + (keepTxt.length > 4 ? ' 等' : '') + '</span>';
      }
    }
    html += '</div></div></div>';

    var needPhase2 = (res.totals.phase2Rolls > 1e-9 || res.totals.phase2Stones > 1e-9);
    html += '<div class="step"><div class="step-n">' + (step++) + '</div><div class="step-c">' +
      '<div class="t">阶段二：单独洗数值' + (skipPhase1 && !allDone ? '（现在就能开始）' : (!needPhase2 && !allDone ? '（无需）' : '')) + '</div>' +
      '<div class="d">' + (allDone
        ? '目标已达成，<b>无需再洗数值</b>。'
        : (skipPhase1
          ? '种类齐备，<b>直接反复点「变更数值」</b>：每次可选择「保留当前」或「应用更改」，仅在出现新达标槽位时应用并锁定。' +
            '该阶段期望共花 <b>' + fmt(res.totals.phase2Stones + res.totals.lockStones, 1) + '</b> 颗石头。'
          : (needPhase2
            ? '种类齐备后，先解锁阶数未达标的槽位，反复点击「变更数值」；每次可「保留当前」以保留低阶数值占位，仅在出现新达标槽位时「应用更改」并锁定。' +
              '洗数值本身期望消耗 <b>' + fmt(res.totals.phase2Stones, 1) + '</b> 颗石头（约 ' + fmt(res.totals.phase2Rolls, 1) + ' 次，补锁已计入总锁定消耗）。'
            : '所有目标均为 ≥1 阶（不限阶数），词条种类齐备即达成目标，<b>无需进入「变更数值」阶段</b>。'))) +
      '</div></div></div>';
    html += '</div>';

    // 详细表：只有"确实要洗种类"时才有意义，否则会出现与结论矛盾的锁定建议
    if (skipPhase1) {
      html += '<div class="mini-note">阶段一被跳过，因此没有「该锁哪个词条」的表格 —— ' +
        '你要做的只有一件事：<b>反复点「变更数值」</b>，直到三个槽位的阶数都达标。' +
        '每次可先选「保留当前」保留低阶占位，仅在出现新达标槽位时「应用更改」并锁定，具体取舍见「数值洗练阶段」页。</div>';
      area.innerHTML = html;
      return;
    }

    g.levels.forEach(function (lv) {
      var rows = lv.rows;
      if (!rows.length) return;
      var lockRows = rows.filter(function (r) { return r.lock || r.enterPhase2; });
      var show = lockRows.length ? lockRows : rows;
      var everyDone = rows.length > 0 && rows.every(function (r) { return r.cost <= 1e-9; });
      var lv0Mask = (lv.baseMask | res.fixedMask);
      var lv0Title = lv0Mask
        ? ((lv0Mask !== res.startLocked ? '第 1 步 · 起手锁定后（已锁 ' : '第 1 步 · 当前状态（已锁 ') + pcOf(lv0Mask) + ' 个）')
        : '第 1 步 · 0 锁状态';
      var lv0Badge = (lv.level === 0 && lv0Mask) ? describeMaskSlots(lv0Mask) : '';
      html += '<div class="panel" style="margin-bottom:14px">' +
        '<h3>' + (lv.level === 0
          ? lv0Title
          : '第 2 步 · 已锁 ' + lv.level + ' 个目标词条') +
        ' <span class="tag">该锁就锁</span>' +
        (lv.level === 0 && lv0Badge ? ' <span style="color:var(--gold-2);font-size:calc(11px + var(--fs-bump));font-weight:600">已锁：' + esc(lv0Badge) + '</span>' : '') +
        (lv.level > 0 && lv.rows[0] && lv.rows[0].baseDesc ? ' <span style="color:var(--gold-2);font-size:calc(11px + var(--fs-bump));font-weight:600">当前已锁：' + esc(lv.rows[0].baseDesc) + '</span>' : '') +
        '</h3>' +
        '<div class="tbl-wrap"><table><thead><tr>' +
        '<th>出现位置</th><th>出现的词条</th><th>阶数状态</th><th>建议动作</th><th style="text-align:right">锁定花费</th><th style="text-align:right">该步后期望剩余</th>' +
        '</tr></thead><tbody>';

      var sorted = show.slice().sort(function (a, b) {
        if (a.slot !== b.slot) return a.slot - b.slot;
        return a.cost - b.cost;
      });
      sorted.forEach(function (r) {
        html += '<tr>' +
          '<td><b style="color:var(--cyan-2)">' + slotName(r.slot) + '</b></td>' +
          '<td>' + esc(r.labelName) + '</td>' +
          '<td style="color:var(--txt-2);font-size:calc(11px + var(--fs-bump) + 1px)">' + esc(r.bandDesc || '—') + '</td>' +
          '<td><span class="tag-lock ' + (r.cost <= 1e-9 ? 'ok' : (r.enterPhase2 ? 'p2' : (r.lock ? 'yes' : 'no'))) + '">' +
            (r.cost <= 1e-9 ? '目标已达成' : (r.enterPhase2 ? '进入数值阶段' : (r.lock ? '锁定' : '不锁，继续洗'))) + '</span>' +
            (r.lockSlots ? ' <span style="color:var(--txt-2);font-size:calc(11px + var(--fs-bump))">→ ' +
              esc(lockTargets(r)) + '</span>' : '') +
          '</td>' +
          '<td class="num" style="color:var(--gold-2)">' + (r.lockCost ? fmt(r.lockCost, 0) : '—') + '</td>' +
          '<td class="num" style="color:var(--cyan-2)">' + fmt(r.cost, 1) + '</td>' +
          '</tr>';
      });
      html += '</tbody></table></div>';
      var nLockActual = rows.filter(function (r) { return r.lock; }).length;
      if (everyDone) {
        html += '<div class="mini-note"><b style="color:var(--green)">该状态下目标已全部达成</b>，' +
          '无需继续洗练，因此这里没有可执行的锁定动作。</div>';
      } else if (!nLockActual) {
        html += '<div class="mini-note"><b style="color:var(--gold-2)">为什么这里没有「锁定」建议？</b> ' +
          '在这个状态下，把新洗出的词条锁住要额外付锁定费，而锁定后并不能减少剩余的洗练次数，' +
          '所以<b>不锁、直接继续洗</b>反而更省石头。只有当锁定能显著提高达成概率时才值得锁。</div>';
      } else if (lockRows.length < rows.length) {
        html += '<div class="mini-note">表中仅列出需要「锁定」或「进入数值阶段」的关键情形；其余 ' +
          (rows.length - lockRows.length) + ' 种情形均<b>不锁定</b>、直接继续洗练。</div>';
      }
      html += '</div>';
    });

    area.innerHTML = html;
  }

  /* ------------------------------------------------------------------
   * 数值洗练阶段
   * ------------------------------------------------------------------ */
  function renderPhase2(res) {
    var area = $('#pane-p2');
    var p2 = res.phase2;
    var html = '';

    html += '<div class="panel" style="margin-bottom:14px"><h3>阶段二规则 <span class="tag gd">变更数值</span></h3>' +
      '<div class="step"><div class="step-n">1</div><div class="step-c">' +
        '<div class="t">词条种类与槽位全部保留</div>' +
        '<div class="d">每次「变更数值」<b>不会改变种类、也不会让槽位消失</b>，只会重掷<b>未锁定</b>槽位的阶数。' +
        '因此为保种类而锁住的低阶目标词条，在这里要<b>先解锁</b>才能重刷。</div>' +
      '</div></div>' +
      '<div class="step"><div class="step-n">2</div><div class="step-c">' +
        '<div class="t">保留当前 / 应用更改：低阶数值会一直占着池子</div>' +
        '<div class="d">每次「变更数值」会先给出新数值，你可以<b>保留当前</b>（什么都不变，只付一次洗练费）' +
        '或<b>应用更改</b>。同一件装备上<b>不会出现两个相同数值</b>，所以当前这 3 个数值始终把对应档位挡在池外，' +
        '未锁定槽位只能从剩下的 12 个阶数里不放回抽取。<br>' +
        '由此得到一条反直觉但确实更省的打法：<b>先留着低阶（出现率 12% 等）的数值不换</b>，' +
        '等于把最常见的高概率档位永久移出池子，其余槽位抽到高阶的概率随之变高；' +
        '而占着一个 15 阶（1%）反而会把稀有的高阶挡掉。</div>' +
      '</div></div>' +
      '<div class="step"><div class="step-n">3</div><div class="step-c">' +
        '<div class="t">只在「出现目标阶数」时才应用并锁定</div>' +
        '<div class="d">保留当前<b>不需要付锁定费</b>；只有当新数值带来新的达标槽位时才「应用更改」，' +
        '此时才按顺序支付锁定石头把达标槽位锁住，之后它不再参与重掷、并继续占用数值池。</div>' +
      '</div></div>' +
      '<div class="step"><div class="step-n">4</div><div class="step-c">' +
        '<div class="t">每次成本 = 基础消耗 + 已锁定数 × 额外消耗</div>' +
        '<div class="d">锁 0 个每次 ' + fmt(state.cfg.costs.base, 0) + ' 颗，锁 1 个每次 ' +
        fmt(+state.cfg.costs.base + +state.cfg.costs.extra, 0) + ' 颗，锁 2 个每次 ' +
        fmt(+state.cfg.costs.base + 2 * +state.cfg.costs.extra, 0) + ' 颗。</div>' +
      '</div></div>' +
      '</div>';

    if (p2 && p2.applicable && p2.rows.length) {
      html += '<div class="panel" style="margin-bottom:14px"><h3>你的目标在「变更数值」阶段 <span class="tag">精确解析解</span></h3>' +
        '<div class="mini-note" style="margin-bottom:9px">' +
        '阶段二只看「词条种类 + 阶数」，与它出现在第几槽无关。你的目标对应：' +
        p2.rows[0].qs.map(function (q) {
          return '目标 ' + (q.req + 1) + '「' + esc(q.typeName) + '」需 ≥' + q.minTier + ' 阶（单次达标率 ' + pct(q.q, 2) + '）';
        }).join('，') + '。</div>' +
        '<div class="tbl-wrap"><table><thead><tr>' +
        '<th>已达标槽位数</th><th>仍需达标</th><th>本轮至少提升一个的概率</th><th>单次成本</th>' +
        '<th style="text-align:right">剩余期望（洗数值）</th><th style="text-align:right">剩余期望（含补锁）</th>' +
        '</tr></thead><tbody>';
      p2.rows.slice().sort(function (x, y) { return y.satisfied - x.satisfied; }).forEach(function (r) {
        if (r.need === 0) return;
        html += '<tr>' +
          '<td class="mid"><span class="tier-pill ' + tierClass(r.satisfied + 1) + '">' + r.satisfied + ' / ' + p2.n + '</span></td>' +
          '<td class="mid">' + r.need + '</td>' +
          '<td class="num">' + (r.need > 0 ? pct(r.probImprove, 2) : '—') + '</td>' +
          '<td class="num">' + (r.need > 0 ? fmt(r.perRoll, 0) + ' 颗' : '—') + '</td>' +
          '<td class="num" style="color:var(--cyan-2)">' + (r.need > 0 ? fmt(r.vec[1], 1) : '0') + '</td>' +
          '<td class="num" style="color:var(--gold-2)">' + (r.need > 0 ? fmt(r.vec[1] + r.vec[2], 1) : '0') + '</td>' +
          '</tr>';
      });
      html += '</tbody></table></div>' +
        '<div class="mini-note">「已达标槽位数」指该槽位阶数已满足最低要求；表内按<b>已达标槽位恰好停在其最低达标阶数</b>估算' +
        '（这既是新规则下最想保留的低数值状态，也让数值池的占用效果最好）。' +
        '锁住的数值会退出抽取池，所以「先留存低数值词条」在这里会直接体现在剩余期望上。</div></div>';
    }

    html += buildSingleSlotTierTable(res.model);

    area.innerHTML = html;
  }

  function tierClass(t) {
    if (t >= 15) return 'tier-top';
    if (t >= 13) return 'tier-5';
    if (t >= 12) return 'tier-4';
    if (t >= 8) return 'tier-3';
    if (t >= 4) return 'tier-2';
    return 'tier-1';
  }

  /* 单槽洗数值达标概率速查表（1~15 阶） */
  function buildSingleSlotTierTable(model) {
    var html = '<div class="panel"><h3>单槽洗数值达标概率 <span class="tag gd">通用速查</span></h3>' +
      '<div class="tbl-wrap"><table><thead><tr><th>最低阶数要求</th><th>单次洗练达标概率</th><th>期望洗练次数</th>' +
      '<th>1 个槽位</th><th>2 个槽位</th><th>3 个槽位</th></tr></thead><tbody>';
    for (var t = 1; t <= 15; t++) {
      var q = E.probGE(model, t);
      var e1 = q > 0 ? 1 / q : Infinity;
      var p2 = 1 - Math.pow(1 - q, 2);
      var p3 = 1 - Math.pow(1 - q, 3);
      var e2 = p2 > 0 ? 1 / p2 : Infinity;
      var e3 = p3 > 0 ? 1 / p3 : Infinity;
      html += '<tr>' +
        '<td class="mid"><span class="tier-pill ' + tierClass(t) + '">≥ ' + t + ' 阶</span></td>' +
        '<td class="num">' + pct(q, 2) + '</td>' +
        '<td class="num">' + (q > 0 ? fmt(1 / q, 2) : '∞') + '</td>' +
        '<td class="num" style="color:var(--cyan-2)">' + (q > 0 ? fmt(e1, 2) : '∞') + '</td>' +
        '<td class="num" style="color:var(--cyan-2)">' + (p2 > 0 ? fmt(e2, 2) : '∞') + '</td>' +
        '<td class="num" style="color:var(--cyan-2)">' + (p3 > 0 ? fmt(e3, 2) : '∞') + '</td>' +
        '</tr>';
    }
    html += '</tbody></table></div>' +
      '<div class="mini-note">右三列为「n 个独立槽位同时洗，直到<b>至少 1 个</b>达标」的期望次数：' +
      'E = 1 / (1 − (1−q)^n)（单槽独立近似，未计同装备数值唯一性；完整多槽精确解析解见上方表格）。</div></div>';
    return html;
  }

  /* ------------------------------------------------------------------
   * 手动策略对比
   * ------------------------------------------------------------------ */
  function renderManualCompare(opt, man) {
    var area = $('#pane-manual');
    if (!state.manual.enabled) {
      area.innerHTML = '<div class="notice info"><span class="ic">ℹ</span><div>' +
        '左侧「手动策略对比」开关尚未启用。启用后可以指定槽位锁定优先级，' +
        '并看到该策略与最优策略的石头消耗差距。</div></div>' +
        '<div class="panel"><h3>最优策略基准</h3>' +
        '<div class="kv"><span class="k">期望总消耗</span><span class="v cy">' + fmt(opt.totals.stones, 1) + ' 颗</span></div>' +
        '<div class="kv"><span class="k">第一阶段</span><span class="v">' + fmt(opt.totals.phase1Stones, 1) + ' 颗 / ' + fmt(opt.totals.phase1Rolls, 1) + ' 次</span></div>' +
        '<div class="kv"><span class="k">第二阶段</span><span class="v">' + fmt(opt.totals.phase2Stones, 1) + ' 颗 / ' + fmt(opt.totals.phase2Rolls, 1) + ' 次</span></div>' +
        '<div class="kv"><span class="k">锁定消耗</span><span class="v">' + fmt(opt.totals.lockStones, 1) + ' 颗</span></div>' +
        '</div>';
      return;
    }
    if (!man) {
      area.innerHTML = '<div class="notice warn"><span class="ic">⚠</span><div>当前手动策略设置无法达成目标，或求解失败。</div></div>';
      return;
    }
    var diff = man.totals.stones - opt.totals.stones;
    var pctD = opt.totals.stones > 0 ? (diff / opt.totals.stones) * 100 : 0;
    var html = '<div class="metrics" style="margin-bottom:14px">' +
      '<div class="metric"><div class="k">最优策略</div><div class="v">' + fmt(opt.totals.stones, 1) +
        '<span class="u">颗</span></div><div class="x">' + fmt(opt.totals.totalRolls, 1) + ' 次洗练</div></div>' +
      '<div class="metric ' + (diff > 0.01 ? 'gold' : 'blue') + '"><div class="k">手动策略</div><div class="v">' + fmt(man.totals.stones, 1) +
        '<span class="u">颗</span></div><div class="x">' + fmt(man.totals.totalRolls, 1) + ' 次洗练</div></div>' +
      '<div class="metric ' + (diff > 0.01 ? 'gold' : 'blue') + '"><div class="k">差值</div><div class="v">' +
        (diff > 0.01 ? '+' : '') + fmt(diff, 1) + '<span class="u">颗</span></div><div class="x">' +
        (diff > 0.01 ? '+' : '') + fmt(pctD, 1) + '%</div></div>' +
      '</div>';

    html += '<div class="panel"><h3>分项对比</h3><div class="tbl-wrap"><table><thead><tr>' +
      '<th>项目</th><th style="text-align:right">最优策略</th><th style="text-align:right">手动策略</th><th style="text-align:right">差值</th>' +
      '</tr></thead><tbody>';
    var rows = [
      ['第一阶段洗种类', opt.totals.phase1Stones, man.totals.phase1Stones, '颗'],
      ['第二阶段洗数值', opt.totals.phase2Stones, man.totals.phase2Stones, '颗'],
      ['锁定消耗', opt.totals.lockStones, man.totals.lockStones, '颗'],
      ['洗练次数（阶段一）', opt.totals.phase1Rolls, man.totals.phase1Rolls, '次'],
      ['洗练次数（阶段二）', opt.totals.phase2Rolls, man.totals.phase2Rolls, '次'],
      ['<b>总石头</b>', opt.totals.stones, man.totals.stones, '颗']
    ];
    rows.forEach(function (r) {
      var d = r[2] - r[1];
      html += '<tr><td>' + r[0] + '</td>' +
        '<td class="num" style="color:var(--cyan-2)">' + fmt(r[1], 2) + '</td>' +
        '<td class="num" style="color:var(--gold-2)">' + fmt(r[2], 2) + '</td>' +
        '<td class="num" style="color:' + (d > 0.01 ? 'var(--red)' : (d < -0.01 ? 'var(--green)' : 'var(--txt-3)')) + '">' +
        (d > 0.01 ? '+' : '') + fmt(d, 2) + ' ' + r[3] + '</td></tr>';
    });
    html += '</tbody></table></div></div>';

    var prio = state.manual.priority.map(function (x) { return '槽位' + (x + 1); }).join(' > ');
    html += '<div class="panel" style="margin-top:14px"><h3>当前手动规则</h3>' +
      '<div class="kv"><span class="k">锁定优先级</span><span class="v">' + esc(prio) + '</span></div>' +
      '<div class="kv"><span class="k">最多同时锁定</span><span class="v">' + state.manual.maxLocks + ' 个</span></div>' +
      '<div class="kv"><span class="k">最低锁定档位</span><span class="v">' +
        (state.manual.minBand === 0 ? '低阶也锁' : '需达到 ' + state.manual.minBand + ' 级档位') + '</span></div>' +
      '</div>';

    area.innerHTML = html;
  }

  /* ------------------------------------------------------------------
   * 数值总表（1~15 阶 × 9 词条）
   * ------------------------------------------------------------------ */
  function renderDataTable() {
    var area = $('#pane-data');
    var html = '<div class="panel"><h3>词条数值总表 <span class="tag">1 ~ 15 阶</span></h3>' +
      '<div class="mini-note" style="margin-bottom:9px">12 阶以上以蓝/黑底色高亮。表格第一列为出现权重，最下方为各阶出现概率。</div>' +
      '<div class="tbl-wrap"><table class="matrix"><thead><tr><th style="text-align:left">词条 \\ 阶数</th>' +
      '<th>权重</th>';
    for (var t = 1; t <= 15; t++) html += '<th>' + t + '</th>';
    html += '</tr></thead><tbody>';
    state.cfg.types.forEach(function (ty) {
      var high = 0;
      html += '<tr><td class="nm">' + esc(ty.name) + '</td>' +
        '<td class="mid" style="color:var(--gold-2);font-family:var(--mono)">' + fmt(ty.weight, 0) + '%</td>';
      ty.values.forEach(function (v, i) {
        var tier = i + 1;
        var cls = tier >= 15 ? 'tier-top' : (tier >= 13 ? 'tier-5' : (tier >= 12 ? 'tier-4' : ''));
        html += '<td class="mid"><span class="' + (cls ? 'tier-pill ' + cls : '') + '" style="' +
          (cls ? '' : 'color:var(--txt-2)') + '">' + fmt(v, 2) + '</span></td>';
      });
      html += '</tr>';
    });
    html += '<tr><td class="nm" style="color:var(--cyan-2)">出现概率</td><td class="mid">100%</td>';
    for (var t2 = 0; t2 < 15; t2++) {
      html += '<td class="mid" style="font-family:var(--mono);color:var(--txt-2)">' + fmt(state.cfg.tierProbs[t2], 0) + '%</td>';
    }
    html += '</tr></tbody></table></div></div>';

    // 单槽洗数值达标概率（与「数值洗练阶段」页共用）
    html += (state.result ? buildSingleSlotTierTable(state.result.model) : '');
    area.innerHTML = html;
  }

  /* ------------------------------------------------------------------
   * 模拟器
   * ------------------------------------------------------------------ */
  function renderSimulator() {
    var area = $('#pane-sim');
    // 只构建一次结构；重复调用仅重置输出区
    if (!document.getElementById('simRun')) {
      area.innerHTML = '<div class="panel"><h3>模拟洗练测试器 <span class="tag gd">仅供娱乐 / 交叉验证</span></h3>' +
        '<div class="mini-note" style="margin-bottom:10px">' +
        '用你当前的参数和<b>最优策略</b>真实跑一遍随机洗练，观察实付石头是否贴近理论期望。' +
        '随机模拟有波动，多跑几次取平均；<b>核心结果仍以上方精确解析解为准</b>。</div>' +
        '<div class="row" style="margin-bottom:10px">' +
          '<select id="simRuns" style="width:auto">' +
            '<option value="1000">1,000 次</option>' +
            '<option value="5000" selected>5,000 次</option>' +
            '<option value="20000">20,000 次</option>' +
            '<option value="50000">50,000 次</option>' +
          '</select>' +
          '<button class="btn primary" id="simRun">▶ 开始模拟</button>' +
        '</div>' +
        '<div class="progress"><i id="simBar"></i></div>' +
        '<div class="sim-out" id="simOut"><span class="dim">尚未模拟。点击上方按钮开始。</span></div>' +
        '</div>';

      $('#simRun').addEventListener('click', function () {
        var btn = this;
        var runs = +$('#simRuns').value;
        btn.disabled = true;
        btn.innerHTML = '<span class="spin"></span> 模拟中…';
        $('#simOut').innerHTML = '<span class="dim">正在跑 ' + runs.toLocaleString() + ' 次模拟…</span>';
        var bar = $('#simBar');
        bar.style.width = '8%';
        setTimeout(function () {
          var t0 = performance.now();
          var out;
          try {
            out = E.simulate(state.cfg, state.start, runs, (Date.now() % 100000) | 1);
          } catch (e) {
            out = { ok: false, errors: [e.message] };
          }
          var ms = performance.now() - t0;
          bar.style.width = '100%';
          btn.disabled = false;
          btn.textContent = '▶ 再次模拟';
          if (!out.ok) {
            $('#simOut').innerHTML = '<span class="warn">模拟失败：' + esc((out.errors || []).join('；')) + '</span>';
            return;
          }
          var th = out.theory;
          var sim = out.avgStones;
          var dev = th.stones > 0 ? ((sim / th.stones - 1) * 100) : 0;
          var lines = [];
          lines.push('<span class="cy">模拟 ' + out.trials.toLocaleString() + ' 次</span> <span class="dim">耗时 ' + ms.toFixed(0) + ' ms</span>');
          lines.push('');
          lines.push('平均总石头      : <span class="ok">' + sim.toFixed(2) + '</span>   <span class="dim">理论 ' + th.stones.toFixed(2) + '</span>');
          lines.push('  阶段洗种类    : ' + out.avgPhase1.toFixed(2) + '   <span class="dim">理论 ' + th.phase1Stones.toFixed(2) + '</span>');
          lines.push('  阶段洗数值    : ' + out.avgPhase2.toFixed(2) + '   <span class="dim">理论 ' + th.phase2Stones.toFixed(2) + '</span>');
          lines.push('  锁定消耗      : ' + out.avgLock.toFixed(2) + '   <span class="dim">理论 ' + th.lockStones.toFixed(2) + '</span>');
          lines.push('');
          lines.push('平均洗练次数    : ' + (out.avgRolls1 + out.avgRolls2).toFixed(2) + '   <span class="dim">理论 ' + th.totalRolls.toFixed(2) + '</span>');
          lines.push('  阶段一        : ' + out.avgRolls1.toFixed(2) + '   <span class="dim">理论 ' + th.phase1Rolls.toFixed(2) + '</span>');
          lines.push('  阶段二        : ' + out.avgRolls2.toFixed(2) + '   <span class="dim">理论 ' + th.phase2Rolls.toFixed(2) + '</span>');
          lines.push('');
          var good = Math.abs(dev) < 3;
          lines.push('偏差           : <span class="' + (good ? 'ok' : 'warn') + '">' + (dev > 0 ? '+' : '') + dev.toFixed(2) + '%</span>' +
            (good ? '  <span class="ok">✓ 与解析解吻合</span>' : '  <span class="dim">（随机波动，可多跑几次）</span>'));
          $('#simOut').innerHTML = lines.join('\n');
        }, 40);
      });
      return;
    }
    // 已存在：保留结构，仅标记需要重置
    var out = $('#simOut');
    if (out && /正在跑/.test(out.textContent)) return;
  }

  /* ------------------------------------------------------------------
   * Tab 切换
   * ------------------------------------------------------------------ */
  function switchTab(id) {
    state.tab = id;
    $$('#tabs .tab').forEach(function (t) {
      t.classList.toggle('on', t.getAttribute('data-pane') === id);
    });
    $$('.tabpane').forEach(function (p) {
      p.classList.toggle('on', p.id === id);
    });
  }

  /* ------------------------------------------------------------------
   * 预设
   * ------------------------------------------------------------------ */
  /* 预设只覆盖「目标条件」这一项自己的默认设置。
     ⚠ 它绝不改动以下用户输入：
        · 初始状态（当前装备）state.start —— 已填的槽位词条 / 阶数 / 锁定开关原样保留
        · 高级参数（词条种类权重、1~15 阶概率、槽位出现概率、洗练与锁定成本）
        · 手动策略对比设置（锁定优先级、最大锁定数、阶数阈值）
     另外：目标不绑定槽位，每条目标都可以由任意一个槽位命中，
     所以预设只描述「需要什么词条 + 最低阶数」，不写「第几槽」。 */
  function applyPresetReqs(rawReqs) {
    state.cfg.reqs = rawReqs.map(function (r) {
      return { cands: r.cands.slice(), minTier: r.minTier };
    });
  }

  var PRESETS = [
    {
      name: '攻优弹',
      short: '攻优弹',
      desc: '攻击力 + 优越代码伤害 + 最大装弹数（任意槽位命中即算）',
      icon: '⚔',
      reqs: [
        { cands: ['atk'], minTier: 1 },
        { cands: ['elite'], minTier: 1 },
        { cands: ['ammo'], minTier: 1 }
      ]
    },
    {
      name: '攻优弹（≥11 阶）',
      short: '攻优弹 ≥11',
      desc: '三条都要求 ≥11 阶，会大量进入洗数值阶段（任意槽位命中即算）',
      icon: '▲',
      reqs: [
        { cands: ['atk'], minTier: 11 },
        { cands: ['elite'], minTier: 11 },
        { cands: ['ammo'], minTier: 11 }
      ]
    },
    {
      name: '攻优 + 三选一',
      short: '攻优 + 三选一',
      desc: '攻击 + 优；第三条接受 暴伤/暴击/弹容 任一，出现在任意槽位都算',
      icon: '✦',
      reqs: [
        { cands: ['atk'], minTier: 1 },
        { cands: ['elite'], minTier: 1 },
        { cands: ['cdmg', 'crit', 'ammo'], minTier: 1 }
      ]
    },
    {
      name: '攻优（≥11 阶）+ 三选一（≥7 阶）',
      short: '攻优 ≥11 + 三选一 ≥7',
      desc: '攻/优需 ≥11 阶；暴伤/暴击/弹容 任一 ≥7 阶，出现在任意槽位都算',
      icon: '◆',
      reqs: [
        { cands: ['atk'], minTier: 11 },
        { cands: ['elite'], minTier: 11 },
        { cands: ['cdmg', 'crit', 'ammo'], minTier: 7 }
      ]
    }
  ];

  /* 开屏默认选中「攻优 + 三选一」：在 UI 初始化阶段套用（不改 NIKKE_ENGINE.defaultConfig()） */
  var DEFAULT_PRESET_INDEX = 2;
  function applyPreset(i) {
    var p = PRESETS[i];
    if (!p) return false;
    applyPresetReqs(p.reqs);
    state.presetIndex = i;
    return true;
  }

  function renderPresets() {
    var area = $('#presetArea');
    area.innerHTML = PRESETS.map(function (p, i) {
      var on = (state.presetIndex === i);
      return '<button type="button" class="preset chip-preset' + (on ? ' on' : '') + '" data-preset="' + i + '"' +
        ' aria-pressed="' + (on ? 'true' : 'false') + '" title="' + esc(p.desc) + '">' +
        '<span class="ico">' + p.icon + '</span>' +
        '<span class="nm">' + esc(p.short || p.name) + '</span>' +
        '</button>';
    }).join('');
    $$('[data-preset]', area).forEach(function (el) {
      el.addEventListener('click', function () {
        applyPreset(+el.getAttribute('data-preset'));
        scheduleMemorySave();
        renderAll();
        recalc(true);
      });
    });
  }

  /* ==================================================================
   * 四件装备「全局选词条 + 指定件数 + 期望总数值」规划
   * ================================================================== */
  var F4_NAMES = ['头', '胸', '手', '足'];
  var F4_FULL = ['头部', '胸部', '手部', '足部'];

  function f4Type(id) {
    for (var k = 0; k < state.cfg.types.length; k++) if (state.cfg.types[k].id === id) return state.cfg.types[k];
    return null;
  }
  function f4TypeIndex(id) {
    for (var k = 0; k < state.cfg.types.length; k++) if (state.cfg.types[k].id === id) return k;
    return -1;
  }
  function f4Val(id, tier) {
    var t = f4Type(id);
    if (!t) return 0;
    var k = Math.max(1, Math.min(t.values.length, Math.round(numOf(tier, 1)))) - 1;
    return numOf(t.values[k], 0);
  }
  function numOf(x, d) {
    var v = (typeof x === 'number') ? x : parseFloat(x);
    if (!isFinite(v)) return (d === undefined ? 0 : d);
    return v;
  }
  function f4TierUsable(tier) {
    var k = Math.max(1, Math.min(15, Math.round(numOf(tier, 1)))) - 1;
    return numOf(state.cfg.tierProbs[k], 0) > 0;
  }
  function f4Bp(v) { return Math.round(numOf(v, 0) * 100); }
  function f4BpTxt(bp) { return (Math.round(bp) / 100).toFixed(2) + '%'; }

  /* 某个词条在所有「正概率阶数」上的最小 / 最大数值（基点） */
  function f4Bounds(id) {
    var lo = null, hi = null;
    for (var t = 1; t <= 15; t++) {
      if (!f4TierUsable(t)) continue;
      var v = f4Bp(f4Val(id, t));
      if (lo === null || v < lo) lo = v;
      if (hi === null || v > hi) hi = v;
    }
    return { min: lo, max: hi };
  }

  /* 四件装备当前各词条的真实数值合计（基点）与覆盖件数 */
  function f4CurrentTotals() {
    var map = {};
    state.cfg.types.forEach(function (t) { map[t.id] = { id: t.id, name: t.name, bp: 0, items: 0, slots: 0 }; });
    state.four.starts.forEach(function (it) {
      var seen = {};
      (it.slots || []).forEach(function (sl) {
        if (!sl || !sl.type) return;
        var rec = map[sl.type];
        if (!rec) return;
        rec.bp += f4Bp(f4Val(sl.type, sl.tier));
        rec.slots++;
        if (!seen[sl.type]) { seen[sl.type] = 1; rec.items++; }
      });
    });
    return map;
  }

  /* 每条目标行的实时参考信息：当前值 / 可达上下限 / 快捷值 / 错误 */
  function f4TargetInfo(tg) {
    var info = { errors: [], curBp: 0, curAllBp: 0, curItems: 0, lo: null, hi: null, quick: {}, hasType: false };
    if (!tg || !tg.type) { info.errors.push('未选择词条'); return info; }
    var ty = f4Type(tg.type);
    if (!ty) { info.errors.push('词条无效'); return info; }
    info.hasType = true;
    var cnt = Math.round(numOf(tg.count, 0));
    if (!(cnt >= 1 && cnt <= 4)) { info.errors.push('件数必须为 1~4 的整数'); cnt = 0; }
    var b = f4Bounds(tg.type);
    var totals = f4CurrentTotals();
    var rec = totals[tg.type];
    info.curAllBp = rec ? rec.bp : 0;
    info.curItems = rec ? rec.items : 0;
    info.curBp = Math.min(info.curAllBp, cnt > 0 ? cnt * b.max : 0);
    if (b.max === null) { info.errors.push('该词条没有任何可达阶数（阶数概率全为 0）'); return info; }
    info.lo = cnt * b.min;
    info.hi = cnt * b.max;
    info.quick.cur = info.curAllBp;
    info.quick.t11 = cnt * f4Bp(f4Val(tg.type, 11));
    info.quick.t12 = cnt * f4Bp(f4Val(tg.type, 12));
    info.quick.max = cnt * b.max;
    if (numOf(ty.weight, 0) <= 0) info.errors.push('「' + ty.name + '」权重为 0，永远无法洗出');
    /* 目标行自身的问题：未选词条 / 件数越界（这两项按行高亮） */
    var raw = tg.targetValue;
    if (raw !== '' && raw !== null && raw !== undefined) {
      var v = parseFloat(raw);
      if (!isFinite(v)) info.errors.push('目标总值不是有效数字');
      else if (v < 0) info.errors.push('目标总值不能为负数');
      else if (cnt > 0 && b.max !== null) {
        var want = f4Bp(v);
        if (want > info.hi) info.errors.push('目标 ' + f4BpTxt(want) + ' 超出理论上限 ' + f4BpTxt(info.hi));
        else if (want > 0 && !f4Reachable(tg.type, cnt, want)) info.errors.push('目标 ' + f4BpTxt(want) + ' 无法由 ' + cnt + ' 件凑出');
      }
    }
    return info;
  }

  /* cnt 件装备能否凑出 ≥ want 基点 —— 与引擎 validateFourEquipConfig 的判定完全一致 */
  function f4Reachable(id, cnt, want) {
    for (var t = 1; t <= 15; t++) {
      if (!f4TierUsable(t)) continue;
      if (f4Bp(f4Val(id, t)) * cnt >= want) return true;
    }
    return false;
  }

  /* ---------- 渲染：四件初始状态 ---------- */
  function f4TierOptions(id, sel) {
    var ty = f4Type(id);
    var n = ty ? ty.values.length : 15;
    var o = '';
    for (var t = 1; t <= n; t++) o += '<option value="' + t + '"' + (t === sel ? ' selected' : '') + '>' + t + ' 阶</option>';
    return o;
  }

  function renderFourItems() {
    var area = $('#f4ItemArea');
    if (!area) return;
    var html = '';
    state.four.starts.forEach(function (it, i) {
      var filled = 0;
      (it.slots || []).forEach(function (s) { if (s && s.type) filled++; });
      html += '<div class="f4-item">' +
        '<div class="f4-item-h">' +
          '<span class="f4-item-name">' + F4_NAMES[i] + '</span>' +
          '<span class="f4-item-sub">' + F4_FULL[i] + ' · 已填 ' + filled + ' / 3 槽</span>' +
          '<div class="right">' +
            '<button class="btn ghost sm" data-f4-import="' + i + '" title="把「单件洗练计算」里当前装备的初始状态复制到该部位">从单件导入</button>' +
            '<button class="btn ghost sm" data-f4-clear="' + i + '">清空</button>' +
          '</div>' +
        '</div>' +
        '<div class="f4-slots">';
      for (var s = 0; s < 3; s++) {
        var sl = it.slots[s] || { type: null, tier: 1, locked: false };
        var has = !!sl.type;
        var tier = Math.max(1, Math.min(15, Math.round(numOf(sl.tier, 1))));
        html += '<div class="f4-slot' + (has && sl.locked ? ' locked' : '') + '">' +
          '<div class="f4-slot-h">' +
            '<span class="slot-tag" style="font-size:calc(11px + var(--fs-bump));padding:1px 6px">槽 ' + (s + 1) + '</span>' +
            '<span class="hint">' + fmt(state.cfg.slotProbs[s], 0) + '%</span>' +
            '<div class="right">' +
              (has ? '<span class="lock-label">锁定</span><label class="switch"><input type="checkbox" data-f4-lock="' + i + ',' + s + '"' +
                (sl.locked ? ' checked' : '') + '><span class="slider"></span></label>' : '') +
            '</div>' +
          '</div>' +
          '<select data-f4-type="' + i + ',' + s + '">' + typeOptions(sl.type) + '</select>' +
          '<select data-f4-tier="' + i + ',' + s + '"' + (has ? '' : ' disabled') + '>' + f4TierOptions(sl.type, tier) + '</select>' +
          '<div class="f4-slot-val"><span>当前数值</span><b>' + (has ? fmt(f4Val(sl.type, tier), 2) + '%' : '—') + '</b></div>' +
        '</div>';
      }
      html += '</div></div>';
    });
    area.innerHTML = html;

    $$('[data-f4-type]', area).forEach(function (el) {
      el.addEventListener('change', function () {
        var p = el.getAttribute('data-f4-type').split(',');
        var i = +p[0], s = +p[1], old = state.four.starts[i].slots[s] || {};
        state.four.starts[i].slots[s] = el.value
          ? { type: el.value, tier: Math.max(1, Math.round(numOf(old.tier, 1))), locked: !!old.locked }
          : { type: null, tier: 1, locked: false };
        f4Refresh(true);
      });
    });
    $$('[data-f4-tier]', area).forEach(function (el) {
      el.addEventListener('change', function () {
        var p = el.getAttribute('data-f4-tier').split(',');
        state.four.starts[+p[0]].slots[+p[1]].tier = +el.value;
        f4Refresh(true);
      });
    });
    $$('[data-f4-lock]', area).forEach(function (el) {
      el.addEventListener('change', function () {
        var p = el.getAttribute('data-f4-lock').split(',');
        state.four.starts[+p[0]].slots[+p[1]].locked = el.checked;
        f4Refresh(true);
      });
    });
    $$('[data-f4-clear]', area).forEach(function (el) {
      el.addEventListener('click', function () {
        state.four.starts[+el.getAttribute('data-f4-clear')] = E.defaultStart();
        f4Refresh(true);
      });
    });
    $$('[data-f4-import]', area).forEach(function (el) {
      el.addEventListener('click', function () {
        var i = +el.getAttribute('data-f4-import');
        state.four.starts[i] = {
          slots: state.start.slots.map(function (s) {
            return { type: s.type || null, tier: Math.max(1, Math.round(numOf(s.tier, 1))), locked: !!s.locked };
          })
        };
        f4Refresh(true);
      });
    });
  }

  /* ---------- 渲染：全局目标行 ---------- */
  function f4InfoHtml(info) {
    return (info.hasType
      ? '当前值 <b>' + f4BpTxt(info.curAllBp) + '</b>（四件合计，覆盖 ' + info.curItems + ' 件）　·　' +
        '可达下限 <b>' + f4BpTxt(info.lo) + '</b>　·　可达上限 <b>' + f4BpTxt(info.hi) + '</b>' +
        (info.curAllBp >= info.hi && info.hi > 0 ? '　·　<span style="color:var(--green)">当前已达上限</span>' : '')
      : '请选择目标词条') +
      (info.errors.length ? '<br><span class="err">⚠ ' + info.errors.map(esc).join('；') + '</span>' : '');
  }

  /* 只刷新单行的提示与错误高亮，避免重建 DOM 导致输入框失焦 */
  function f4UpdateRowInfo(i) {
    var tg = state.four.targets[i];
    if (!tg) return;
    var info = f4TargetInfo(tg);
    var box = document.getElementById('f4info-' + i);
    if (box) box.innerHTML = f4InfoHtml(info);
    var row = document.getElementById('f4row-' + i);
    if (row) row.classList.toggle('bad', info.errors.length > 0);
    var inp = document.querySelector('[data-f4-tgval="' + i + '"]');
    if (inp) inp.classList.toggle('bad', info.errors.length > 0);
    var sub = $('#f4TargetSub');
    if (sub) {
      var sum = 0;
      state.four.targets.forEach(function (t) { sum += Math.max(0, Math.round(numOf(t.count, 0))); });
      sub.innerHTML = state.four.targets.length + ' / 9 种 · 件数合计 <b style="color:' +
        (sum > 12 ? 'var(--red)' : 'var(--td-text-primary)') + '">' + sum + '</b> / 12';
    }
  }

  function renderFourTargets() {
    var area = $('#f4TargetArea');
    if (!area) return;
    var tgs = state.four.targets;
    var used = {};
    tgs.forEach(function (t) { if (t.type) used[t.type] = 1; });
    var sumCount = 0;
    tgs.forEach(function (t) { sumCount += Math.max(0, Math.round(numOf(t.count, 0))); });

    var sub = $('#f4TargetSub');
    if (sub) {
      sub.innerHTML = tgs.length + ' / 9 种 · 件数合计 <b style="color:' +
        (sumCount > 12 ? 'var(--red)' : 'var(--td-text-primary)') + '">' + sumCount + '</b> / 12';
    }

    var html = '';
    tgs.forEach(function (tg, i) {
      var info = f4TargetInfo(tg);
      var opts = '<option value="">— 选择词条 —</option>';
      state.cfg.types.forEach(function (t) {
        var dis = used[t.id] && t.id !== tg.type;
        opts += '<option value="' + t.id + '"' + (t.id === tg.type ? ' selected' : '') +
          (dis ? ' disabled' : '') + '>' + esc(t.name) + (dis ? '（已选）' : '') + '</option>';
      });
      var cnt = Math.round(numOf(tg.count, 1));
      var cntOpts = '';
      for (var c = 1; c <= 4; c++) cntOpts += '<option value="' + c + '"' + (c === cnt ? ' selected' : '') + '>' + c + ' 件</option>';

      html += '<div class="f4-target' + (info.errors.length ? ' bad' : '') + '" id="f4row-' + i + '">' +
        '<div class="f4-target-h">' +
          '<div class="req-idx">目标 ' + (i + 1) + '</div>' +
          '<span class="ttl">' + (tg.type ? esc(f4Type(tg.type).name) : '未选择词条') + '</span>' +
          '<div class="right">' +
            (tgs.length > 1 ? '<button class="btn ghost sm" data-f4-del="' + i + '">删除</button>' : '') +
          '</div>' +
        '</div>' +
        '<div class="f4-target-grid">' +
          '<div><label class="lbl">目标词条</label><select data-f4-tgtype="' + i + '">' + opts + '</select></div>' +
          '<div><label class="lbl">指定件数</label><select data-f4-tgcount="' + i + '">' + cntOpts + '</select></div>' +
          '<div><label class="lbl">期望总数值 %</label>' +
            '<input type="number" data-f4-tgval="' + i + '" step="0.01" min="0" placeholder="0 = 仅存在" value="' +
            esc(tg.targetValue === '' || tg.targetValue === null || tg.targetValue === undefined ? '' : tg.targetValue) + '"' +
            (info.errors.length ? ' class="bad"' : '') + '></div>' +
        '</div>' +
        '<div class="f4-quick">' +
          '<button class="btn ghost sm" data-f4-quick="' + i + ',cur" title="把目标值设为当前四件已有总值">当前值</button>' +
          '<button class="btn ghost sm" data-f4-quick="' + i + ',t11" title="' + cnt + ' 件全部 ≥11 阶时的总值">' + cnt + '×11阶</button>' +
          '<button class="btn ghost sm" data-f4-quick="' + i + ',t12" title="' + cnt + ' 件全部 ≥12 阶时的总值">' + cnt + '×12阶</button>' +
          '<button class="btn ghost sm" data-f4-quick="' + i + ',max" title="' + cnt + ' 件全部取最高可达阶数时的总值">理论上限</button>' +
          '<span class="hint">点击填入目标总值</span>' +
        '</div>' +
        '<div class="f4-info" id="f4info-' + i + '">' + f4InfoHtml(info) + '</div>' +
      '</div>';
    });
    area.innerHTML = html;

    $$('[data-f4-tgtype]', area).forEach(function (el) {
      el.addEventListener('change', function () {
        state.four.targets[+el.getAttribute('data-f4-tgtype')].type = el.value || '';
        f4Refresh(true);
      });
    });
    $$('[data-f4-tgcount]', area).forEach(function (el) {
      el.addEventListener('change', function () {
        state.four.targets[+el.getAttribute('data-f4-tgcount')].count = +el.value;
        f4Refresh(true);
      });
    });
    $$('[data-f4-tgval]', area).forEach(function (el) {
      el.addEventListener('input', function () {
        var i = +el.getAttribute('data-f4-tgval');
        state.four.targets[i].targetValue = el.value;
        f4UpdateRowInfo(i);
        f4Refresh(false);
      });
    });
    $$('[data-f4-del]', area).forEach(function (el) {
      el.addEventListener('click', function () {
        state.four.targets.splice(+el.getAttribute('data-f4-del'), 1);
        f4Refresh(true);
      });
    });
    $$('[data-f4-quick]', area).forEach(function (el) {
      el.addEventListener('click', function () {
        var p = el.getAttribute('data-f4-quick').split(',');
        var tg = state.four.targets[+p[0]];
        var info = f4TargetInfo(tg);
        if (!info.hasType) return;
        var bp = info.quick[p[1]];
        if (bp === undefined || bp === null) return;
        tg.targetValue = (Math.round(bp) / 100).toFixed(2);
        f4Refresh(true);
      });
    });

    var addBtn = $('#f4AddTarget');
    if (addBtn) {
      var canAdd = tgs.length < 9 && tgs.every(function (t) { return !!t.type; });
      addBtn.disabled = !canAdd;
      addBtn.title = tgs.length >= 9 ? '最多 9 种词条（游戏内固定 9 种）'
        : (canAdd ? '' : '请先为现有目标选择词条');
    }
  }

  /* ---------- 渲染：当前四件词条数值汇总 ---------- */
  function renderFourSummary() {
    var area = $('#f4Summary');
    if (!area) return;
    var map = f4CurrentTotals();
    var any = false, html = '';
    state.cfg.types.forEach(function (t) {
      var r = map[t.id];
      if (!r || r.slots === 0) return;
      any = true;
      html += '<span class="f4-chip"><span class="n">' + esc(t.name) + '</span>' +
        '<span class="c">' + r.items + ' 件</span>' +
        '<span class="v">' + f4BpTxt(r.bp) + '</span></span>';
    });
    area.innerHTML = any ? html : '<span class="hint">四件装备都还没有填入任何词条。</span>';
  }

  /* ---------- 求解 ---------- */
  function f4NormalizedTargets() {
    return state.four.targets.map(function (t) {
      var raw = t.targetValue;
      var v = (raw === '' || raw === null || raw === undefined) ? 0 : parseFloat(raw);
      return { type: t.type, count: Math.round(numOf(t.count, 1)), targetValue: isFinite(v) ? v : 0 };
    });
  }

  function f4CollectErrors() {
    var errs = [];
    var sum = 0;
    state.four.targets.forEach(function (t, i) {
      var info = f4TargetInfo(t);
      info.errors.forEach(function (e) { errs.push('目标 ' + (i + 1) + '：' + e); });
      sum += Math.max(0, Math.round(numOf(t.count, 0)));
    });
    if (sum > 12) errs.push('目标件数合计 ' + sum + ' 件，超过 4 件 × 3 槽 = 12 个上限。');
    return errs;
  }

  /* ==================================================================
   * 搜索深度 2 档 + 「开始计算」/ 进度条 / 「中止」 + 内联 Web Worker 异步求解
   * ------------------------------------------------------------------
   * · 每次求解只跑一档（stages = [effort]）：引擎单次调用已带细粒度 onProgress
   *   与 shouldStop。
   * · 档位：fast 快速（5s 内，默认）/ extreme 极限（不限时 · 全局最优）。
   * · 参数变动只刷新校验与汇总并提示「参数已更新，点击开始计算」，
   *   不打断当前正在查看的结果；真正的求解由「开始计算」触发。
   * · 中止：SharedArrayBuffer 可用时走 shouldStop 优雅早停（引擎会把手头这套
   *   方案算完整再返回完整可行方案）；否则 / 超时则硬停 Worker，
   *   保留最后一次已渲染的完整方案并明确标注「已手动中止」。
   * ================================================================== */
  var F4_EFFORTS = ['fast', 'extreme'];
  var F4_EFFORT_DEFAULT = 'fast';
  var F4_EFFORT_TEXT = { fast: '快速', extreme: '极限' };
  var F4_EFFORT_HINT = { fast: '5s 内', extreme: '无时长限制 · 全局最优' };
  var F4_PHASE_TEXT = {
    start: '准备中',
    assignment: '评估部位分配',
    improved: '找到更优方案',
    polish: '精确分支定界',
    dynamic: '跨件动态联动',
    budget: '预算用尽',
    stopped: '已中止',
    done: '完成'
  };
  var F4_TERMINATION_TEXT = {
    converged: '候选分配已穷举，精确最优。',
    budget: '搜索预算已用尽，当前给出的是已搜索范围内的最优方案，不保证全局最优。',
    heuristic: '候选分配未穷举 / 仍为启发式近似，当前给出的是已搜索范围内的最优可行方案，不保证全局最优。',
    stopped: '已手动中止，按当前已搜索最优结果输出。'
  };

  var f4W = null;            // { w, url }
  var f4ReqSeq = 0;
  var f4CurReq = 0;
  var f4ReqStart = 0;
  var f4StopFlag = null;     // Int32Array(SharedArrayBuffer)，不可用时为 null
  var f4StopAsked = false;
  var f4Running = false;
  var f4Tick = null;
  var f4StopTimer = null;
  var f4WorkerOK = null;     // null=未探测；true/false
  /* 参数版本号：每次参数变动自增；本轮求解记下开跑时的版本。
     结果回来时只有「参数自开跑后没再变过」才清掉「参数已更新」提示，
     否则求解期间改过的参数会在结果落地时被误标为已同步。 */
  var f4ParamRev = 0;
  var f4SolveRev = 0;

  /* ------------------------------------------------------------------
   * 后台 Worker：外链 four-worker.js
   *   · 双端 MV3 的 CSP 固定为 script-src 'self'，blob: URL 会被直接拦截，
   *     因此 Worker 必须是扩展内的外链脚本（相对 calculator.html 解析）；
   *   · 引擎仍只有一份：four-worker.js 内部 importScripts('engine.js')；
   *   · 消息协议与独立 HTML 内嵌 Blob Worker 完全一致，主线程处理逻辑不变。
   * ------------------------------------------------------------------ */
  var F4_WORKER_URL = 'four-worker.js';

  function f4EnsureWorker() {
    if (f4W) return f4W;
    if (f4WorkerOK === false) return null;
    try {
      if (typeof Worker === 'undefined') { f4WorkerOK = false; return null; }
      var w = new Worker(F4_WORKER_URL);
      f4W = { w: w };
      w.onmessage = f4OnWorkerMessage;
      /* 脚本加载/执行失败（CSP 拦截、打包漏文件等）：标记不可用并让本轮降级为同步 */
      w.onerror = function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        var wasRunning = f4Running;
        var req = f4CurReq;
        f4WorkerOK = false;
        f4KillWorker();
        if (wasRunning && req === f4CurReq) f4FallbackFromWorker();
      };
      f4WorkerOK = true;
      return f4W;
    } catch (e) {
      f4WorkerOK = false;
      f4W = null;
      return null;
    }
  }

  /* 终结当前 Worker（下次求解会重新创建外链 Worker） */
  function f4KillWorker() {
    if (!f4W) return;
    try { f4W.w.terminate(); } catch (e) {}
    f4W = null;
  }

  function f4MakeStopFlag() {
    try {
      if (typeof SharedArrayBuffer === 'undefined' || typeof Atomics === 'undefined') return null;
      return new Int32Array(new SharedArrayBuffer(4));
    } catch (e) { return null; }
  }

  /* ---------- 进度面板 ---------- */
  function f4SetBarMode(stream) {
    var wrap = $('#f4ProgBarWrap');
    if (wrap) wrap.classList.toggle('stream', !!stream);
    var bar = $('#f4ProgBar');
    if (bar && stream) bar.style.width = '';
  }

  function f4ShowProgress(on) {
    var p = $('#f4Progress');
    if (!p) return;
    if (on) p.removeAttribute('hidden');
    else p.setAttribute('hidden', '');
    if (f4Tick) { clearInterval(f4Tick); f4Tick = null; }
    if (on) {
      f4Tick = setInterval(function () {
        var el = $('#f4ProgElapsed');
        if (el) el.textContent = ((Date.now() - f4ReqStart) / 1000).toFixed(1);
      }, 100);
    }
    f4SyncControls();
  }

  /* 档位按钮 / 开始计算按钮：计算进行中一律禁用，避免中途改档造成竞态 */
  function f4SyncControls() {
    $$('[data-f4-effort]').forEach(function (b) {
      b.disabled = !!f4Running;
      b.setAttribute('aria-pressed', b.getAttribute('data-f4-effort') === state.four.effort ? 'true' : 'false');
    });
    var start = $('#f4Start');
    if (start) {
      start.disabled = !!f4Running;
      start.textContent = f4Running ? '计算中…' : '开始计算';
    }
    var abort = $('#f4Abort');
    if (abort) {
      abort.disabled = !f4Running || !!f4StopAsked;
      abort.textContent = (f4Running && f4StopAsked) ? '正在中止…' : '中止';
    }
    var dirty = $('#f4Dirty');
    if (dirty) {
      if (state.four.dirty && !f4Running) dirty.removeAttribute('hidden');
      else dirty.setAttribute('hidden', '');
    }
    f4SyncViewSwitch();
  }

  function f4SetDirty(on, text) {
    state.four.dirty = !!on;
    if (on) f4ParamRev++;
    var t = $('#f4DirtyText');
    if (t && text) t.textContent = text;
    f4SyncControls();
  }

  function f4RenderProgress(stage, info) {
    if (!info) return;
    var effort = info.effort || stage || state.four.effort;
    var unlimited = !!info.unlimited || effort === 'extreme' ||
      info.timeBudgetMs === Infinity || info.timeBudgetMs === 0;
    /* 进度条一律按 searchedAssignments / totalAssignments 计算，
       绝不用 timeBudgetMs 做分母（extreme 下是 Infinity，会产生 NaN）。 */
    var frac = (info.totalAssignments > 0)
      ? Math.max(0, Math.min(1, (info.searchedAssignments || 0) / info.totalAssignments)) : 0;
    f4SetBarMode(unlimited);
    var bar = $('#f4ProgBar');
    if (bar && !unlimited) bar.style.width = Math.round(frac * 100) + '%';
    var set = function (id, v) { var el = $(id); if (el) el.textContent = v; };
    set('#f4ProgPhase', (F4_EFFORT_TEXT[effort] || effort) + ' 档 · ' +
      (F4_PHASE_TEXT[info.phase] || info.phase) + (unlimited ? ' · 不限时' : ''));
    set('#f4ProgSearched', String(info.searchedAssignments || 0));
    set('#f4ProgTotal', info.totalAssignments ? String(info.totalAssignments) : '—');
    set('#f4ProgSolves', String(info.itemSolves || 0));
    set('#f4ProgBest', (info.bestStones === null || info.bestStones === undefined || !isFinite(info.bestStones))
      ? '—' : fmt(info.bestStones, 1));
    var el = $('#f4ProgElapsed');
    var elapsedMs = (info.elapsedMs !== undefined && info.elapsedMs !== null && isFinite(info.elapsedMs))
      ? info.elapsedMs : (Date.now() - f4ReqStart);
    if (el) el.textContent = (elapsedMs / 1000).toFixed(1);
    /* 剩余时间：仅定时档可算；不限时档直接显示「不限时 / ∞」 */
    var remainWrap = $('#f4ProgRemainWrap');
    var remain = $('#f4ProgRemain');
    if (remainWrap) {
      if (unlimited) {
        remainWrap.removeAttribute('hidden');
        if (remain) remain.textContent = '不限时 / ∞';
      } else if (info.timeBudgetMs && isFinite(info.timeBudgetMs)) {
        remainWrap.removeAttribute('hidden');
        if (remain) remain.textContent = Math.max(0, (info.timeBudgetMs - elapsedMs) / 1000).toFixed(1) + ' s';
      } else {
        remainWrap.setAttribute('hidden', '');
      }
    }
  }

  function f4WorkerStateText() {
    var el = $('#f4WorkerState');
    if (!el) return;
    /* null = 尚未探测：先不表态，等真正尝试创建 Worker 之后再写，避免误报 */
    el.textContent = (f4WorkerOK === false)
      ? '当前环境不支持 Web Worker，已降级为同步计算'
      : (f4WorkerOK === true ? '后台 Worker 异步执行 · 主线程保持流畅' : '首次计算时探测 Worker 支持');
  }

  /* ---------- 结果落地 ---------- */
  function f4RenderAll(res) {
    var sub = $('#f4ResultSub');
    var planCard = $('#f4PlanCard');
    if (sub) {
      var bits = [F4_EFFORT_TEXT[res.effort] ? F4_EFFORT_TEXT[res.effort] + '档' : '已搜索',
        '已搜索 ' + res.searchedAssignments + ' 种分配', res.itemSolves + ' 次单件求解'];
      /* 3+ 目标极限档的精确分支定界：额外给出已完整搜索的分配数与节点数 */
      if (res.strategy === 'branch-bound' && typeof res.bnbSearched === 'number') {
        bits.push('分支定界 ' + res.bnbSearched + ' / ' + (res.totalAssignments || res.bnbSearched) + ' 种分配');
        if (typeof res.bnbNodes === 'number' && res.bnbNodes > 0) bits.push(res.bnbNodes + ' 个搜索节点');
      }
      bits.push(fmt(res.elapsedMs, 0) + ' ms', res.exact ? '精确最优' : '近似最优');
      sub.textContent = bits.join(' · ');
    }
    renderFourResult(res);
    renderFourPlan(res);
    if (planCard) planCard.style.display = '';
  }

  function f4ShowErrors(errors, title) {
    var area = $('#f4ResultArea');
    var sub = $('#f4ResultSub');
    var planCard = $('#f4PlanCard');
    if (!area) return;
    state.four.result = null;
    if (planCard) planCard.style.display = 'none';
    if (sub) sub.textContent = title;
    area.innerHTML = '<div class="notice err"><span class="ic">⚠</span><div><strong>' + esc(title) + '</strong><ul>' +
      (errors || []).map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul></div></div>';
  }

  function f4FinishRun() {
    f4Running = false;
    f4ShowProgress(false);
    if (f4StopTimer) { clearTimeout(f4StopTimer); f4StopTimer = null; }
    f4SyncControls();
  }

  /* 取消上一轮：先让旧 id 失效（即使 Worker 已在终止途中，残余消息也会被丢弃） */
  function f4AbortRun() {
    if (f4StopTimer) { clearTimeout(f4StopTimer); f4StopTimer = null; }
    f4CurReq = -1;                               // 立即作废旧请求 id
    if (f4Running) { f4KillWorker(); f4Running = false; }
    f4ShowProgress(false);
  }

  function f4OnWorkerMessage(ev) {
    var m = ev.data || {};
    if (m.type === 'ready') return;
    if (m.id !== f4CurReq) return;              // 丢弃过期请求，杜绝竞态乱序覆盖
    if (m.type === 'progress') { f4RenderProgress(m.stage, m.info); return; }
    if (m.type === 'error') { f4FinishRun(); f4ShowErrors([m.message], '求解异常'); return; }
    if (m.type === 'result') {
      var res = m.res;
      if (!res || !res.ok) {
        f4FinishRun();
        f4ShowErrors((res && res.errors) || ['未知错误'], '无法求解');
        return;
      }
      /* seed=true：无 SharedArrayBuffer 环境下的保底基线方案，本轮求解仍在继续，
         因此既不清提示、也不收尾，只把这份完整可行方案先渲染出来。 */
      var isSeed = m.seed === true;
      /* 手动中止标注：仅当本轮确实是因中止而收尾（引擎优雅早停）时才打标；
         中止请求发出后引擎恰好自然算完的，按真实终止原因展示，不误标。 */
      var aborted = res.stoppedEarly === true || res.termination === 'stopped';
      if (isSeed) {
        if (f4StopAsked) state.four.stopNote = F4_TERMINATION_TEXT.stopped;
      } else {
        state.four.stopNote = aborted
          ? F4_TERMINATION_TEXT.stopped
          : (f4StopAsked ? '中止请求发出时计算恰好已自然完成，以下为完整结果。' : '');
        /* 只有开跑后参数没再变过，才认为「结果与当前参数同步」 */
        if (f4ParamRev === f4SolveRev) f4SetDirty(false);
        else f4SyncControls();
      }
      state.four.result = res;
      f4RenderAll(res);
      if (m.last) f4FinishRun();
      return;
    }
    if (m.type === 'done') { f4FinishRun(); return; }
  }

  /* ---------- 中止 ---------- */
  function f4RequestStop() {
    if (!f4Running || f4StopAsked) return;
    f4StopAsked = true;
    f4SyncControls();
    if (f4StopFlag && f4W) {
      /* 优雅早停：引擎会把手头这套方案算完整再返回完整结果 */
      try { Atomics.store(f4StopFlag, 0, 1); } catch (e) {}
      try { f4W.w.postMessage({ type: 'stop' }); } catch (e2) {}
      f4StopTimer = setTimeout(function () { if (f4Running) f4HardStop(); }, 1500);
    } else {
      /* 没有 SharedArrayBuffer（file:// 等环境）：Worker 忙碌时 postMessage 送不进去，
         只能硬停。硬停前先给 Worker 一次把结果回传的机会（60ms），
         若已收到本轮的保底基线方案就按它输出，否则保留友好提示。 */
      f4StopTimer = setTimeout(function () { if (f4Running) f4HardStop(); }, 60);
    }
  }

  function f4HardStop() {
    if (f4StopTimer) { clearTimeout(f4StopTimer); f4StopTimer = null; }
    f4KillWorker();
    f4Running = false;
    f4ShowProgress(false);
    var has = !!state.four.result;
    state.four.stopNote = has
      ? '展示中止前最近一次算完的完整方案（' + (F4_EFFORT_TEXT[state.four.effort] || '当前') + '档）。'
      : '尚未算出任何完整方案，请稍后重试或改用「快速」档。';
    if (has) f4RenderAll(state.four.result);
    else f4ShowErrors([state.four.stopNote], '已手动中止');
    f4SyncControls();
  }

  /* Worker 跑不起来时的兜底：终止本轮并改用同步求解，保证功能始终可用 */
  function f4FallbackFromWorker() {
    if (f4StopTimer) { clearTimeout(f4StopTimer); f4StopTimer = null; }
    f4Running = false;
    f4ShowProgress(false);
    f4WorkerStateText();
    f4SolveSync(f4NormalizedTargets(),
      state.four.viewMode === 'static' ? 'static' : 'dynamic',
      state.four.effort);
  }

  /* ---------- 同步降级 ---------- */
  /* Worker 不可用时主线程会被阻塞：极限档（不限时）可能长时间冻结页面，
     因此同步路径强制降档为 fast 并如实提示用户。 */
  function f4SolveSync(targets, mode, effort) {
    var used = 'fast';
    var res;
    try {
      res = E.solveFourEquipments(state.cfg, state.four.starts, targets, { mode: mode, effort: used });
    } catch (err) {
      f4ShowErrors([err.message], '求解异常');
      return;
    }
    if (!res || !res.ok) { f4ShowErrors((res && res.errors) || ['未知错误'], '无法求解'); return; }
    state.four.stopNote = '';
    state.four.syncNote = (effort !== used)
      ? '当前环境不支持 Web Worker，已降级为同步计算：为避免长时间冻结页面，已强制改用「快速」档（原选「' +
        (F4_EFFORT_TEXT[effort] || effort) + '」档）。'
      : '当前环境不支持 Web Worker，已降级为同步计算（「快速」档，会短暂占用主线程）。';
    state.four.result = res;
    if (f4ParamRev === f4SolveRev) f4SetDirty(false);
    else f4SyncControls();
    /* 双词条动态联动 DP 与 3+ 目标精确分支定界都只在「极限」档启用：同步降级被强制
       降到「快速」档时，实际跑的是静态回退方案，此时若结果仍标记 dynamic-dp（双词条）/
       branch-bound 就会渲染出与本次求解不符的内容 —— 因此以本次实际档位为准。
       ⚠ 单词条 dynamic-dp 在「快速」档同样启用，不在此列。 */
    var onlyExtreme = res && (
      res.strategy === 'branch-bound' ||
      (res.strategy === 'dynamic-dp' && res.dynamic && res.dynamic.dimensions === 2));
    if (used !== 'extreme' && onlyExtreme) {
      var wasBnb = res.strategy === 'branch-bound';
      res.strategy = 'static-fallback';
      res.strategyNote = '当前环境不支持 Web Worker，已降级为同步计算并强制改用「快速」档：' +
        (wasBnb
          ? '3 个以上数值目标的精确分支定界仅在「极限」档启用，本次已回退为单件逐个计算（结果保证达标）。'
          : '全局计算的双词条跨件联动仅在「极限」档启用，本次已回退为单件逐个计算（结果保证达标）。');
      res.dynamic = null;
      res.exact = false;
      res.approximate = true;
      res.termination = 'heuristic';
    }
    f4RenderAll(res);
  }

  /* ---------- 求解入口（仅由「开始计算」触发） ---------- */
  function f4Solve() {
    var errors = f4CollectErrors();
    if (!$('#f4ResultArea')) return;
    f4AbortRun();                              // 新请求作废旧请求，杜绝竞态覆盖
    f4SolveRev = f4ParamRev;                   // 记下开跑时的参数版本
    if (errors.length) { f4SetDirty(false); f4ShowErrors(errors, '参数存在错误，无法开始计算'); return; }

    var targets = f4NormalizedTargets();
    var effort = (F4_EFFORTS.indexOf(state.four.effort) >= 0) ? state.four.effort : F4_EFFORT_DEFAULT;
    var mode = state.four.viewMode === 'static' ? 'static' : 'dynamic';
    var stages = [effort];                      // 单档单次求解

    var worker = f4EnsureWorker();
    f4WorkerStateText();                        // 探测之后再刷新 Worker 状态提示
    if (!worker) { f4SolveSync(targets, mode, effort); return; }

    f4CurReq = ++f4ReqSeq;
    f4ReqStart = Date.now();
    f4StopAsked = false;
    f4Running = true;
    /* 上一份方案对应的是旧配置：立即作废，避免「中止」时把过期方案当成当前最优。
       （结果区 DOM 保留到本轮算完再替换，界面上不会闪空） */
    state.four.result = null;
    state.four.stopNote = '';
    state.four.syncNote = '';
    f4StopFlag = f4MakeStopFlag();
    if (f4StopFlag) { try { Atomics.store(f4StopFlag, 0, 0); } catch (e) {} }

    f4SetBarMode(effort === 'extreme');
    var bar = $('#f4ProgBar');
    if (bar) bar.style.width = '0%';
    f4ShowProgress(true);
    f4RenderProgress(effort, {
      searchedAssignments: 0, totalAssignments: 0, itemSolves: 0, bestStones: null,
      phase: 'start', effort: effort, unlimited: effort === 'extreme',
      timeBudgetMs: effort === 'extreme' ? Infinity : null
    });

    var payload = {
      type: 'solve', id: f4CurReq, cfg: state.cfg, starts: state.four.starts,
      targets: targets, mode: mode, effort: effort, stages: stages
    };
    try {
      if (f4StopFlag) payload.stopBuf = f4StopFlag.buffer;
      worker.w.postMessage(payload);
    } catch (e) {
      /* SharedArrayBuffer 传递失败：去掉停止标志重试 */
      f4StopFlag = null;
      delete payload.stopBuf;
      try { worker.w.postMessage(payload); }
      catch (e2) {
        f4KillWorker(); f4WorkerOK = false; f4Running = false; f4ShowProgress(false);
        f4WorkerStateText();
        f4SolveSync(targets, mode, effort);
      }
    }
  }

  /* ---------- 渲染：汇总结果 ---------- */
  /* 计算方式切换块常驻「★ 四件总值规划结果」标题行（不随结果区重绘） */
  function f4SyncViewSwitch() {
    var box = $('#f4ViewSwitch');
    if (!box) return;
    var vm = state.four.viewMode;
    $$('[data-f4-view]', box).forEach(function (el) {
      el.setAttribute('aria-pressed', el.getAttribute('data-f4-view') === vm ? 'true' : 'false');
    });
  }

  function f4BindViewSwitch() {
    var box = $('#f4ViewSwitch');
    if (!box) return;
    $$('[data-f4-view]', box).forEach(function (el) {
      el.addEventListener('click', function () {
        var m = el.getAttribute('data-f4-view');
        if (m === state.four.viewMode) return;
        state.four.viewMode = m;
        f4SyncViewSwitch();
        f4Solve();
      });
    });
  }

  /* ---------- 动态联动结果渲染辅助 ---------- */
  function f4Is2D(dyn) { return !!(dyn && dyn.dimensions === 2); }

  /* 一组「词条名 + 推荐门槛 + 保底数值」胶囊 */
  function f4TargetPills(targets, withValue) {
    return (targets || []).map(function (t) {
      return '<span class="f4-tg"><span class="nm">' + esc(t.typeName) + '</span>' +
        '<span class="tier-pill ' + tierClass(t.minTier) + '">≥ ' + t.minTier + ' 阶</span>' +
        (withValue && t.guaranteeValue !== undefined && t.guaranteeValue !== null
          ? '<span class="gv">' + fmt(t.guaranteeValue, 2) + '%</span>' : '') +
        '</span>';
    }).join('');
  }

  /* 洗练顺序 + 第一步即时行动建议 */
  function f4OrderHtml(dyn) {
    var order = dyn.order || [];
    var steps = '';
    order.forEach(function (idx, k) {
      if (k > 0) steps += '<span class="f4-order-arrow">→</span>';
      steps += '<span class="f4-order-step' + (k === 0 ? ' first' : '') + '"><span class="n">' + (k + 1) + '</span>' +
        F4_FULL[idx] + '</span>';
    });
    var fs = dyn.firstStep || {};
    var firstName = esc(F4_FULL[fs.itemIndex] || ('第 ' + ((fs.itemIndex || 0) + 1) + ' 件'));
    var first = '';

    if (f4Is2D(dyn)) {
      /* 双词条：第 1 步同时给出两条目标各自的推荐门槛 */
      var tg = fs.targets || [];
      first = '<div class="f4-first">' +
        '<b>第 1 步 · ' + firstName + '</b>：' +
        (tg.length
          ? '先把它洗到双词条门槛 ' + f4TargetPills(tg, true) + '，'
          : '这一件不承担带数值的目标词条，') +
        '这一件自身期望 <b>' + fmt(fs.expectedStones, 1) + '</b> 颗石头。';
      tg.forEach(function (t) {
        first += '<br>　·　<b>' + esc(t.typeName) + '</b>：' +
          (t.currentTier > 0
            ? '当前已有 ' + t.currentTier + ' 阶' +
              (t.keepCurrent ? '，<span class="keep">✓ 已达标，建议直接保留当前阶（0 消耗）</span>' : '，尚未达标，需要继续洗')
            : '当前该件还没有这个目标词条');
      });
      first += '<br><span style="color:var(--td-text-secondary)">洗出结果后，按下方「动态调整表」重新查后面几件的<b>新双门槛</b> —— ' +
        '不需要一开始就按最终门槛去洗每一件。</span>' +
      '</div>';
    } else {
      first = '<div class="f4-first">' +
        '<b>第 1 步 · ' + firstName + '</b>：' +
        '先把它洗到 <b>≥ ' + fmt(fs.minTier, 0) + ' 阶</b>（该阶数值 <b>' + fmt(fs.guaranteeValue, 2) + '%</b>），' +
        '这一件自身期望 <b>' + fmt(fs.expectedStones, 1) + '</b> 颗石头。' +
        (fs.currentTier > 0
          ? '　当前已有 ' + fs.currentTier + ' 阶' +
            (fs.keepCurrent ? '，<span class="keep">✓ 已达标，建议直接保留当前阶（0 消耗）</span>' : '，尚未达标，需要继续洗')
          : '　当前该件还没有这个目标词条') +
        '<br><span style="color:var(--td-text-secondary)">洗出结果后，按下方「动态调整表」重新查后面几件的新门槛 —— ' +
        '不需要一开始就按最终门槛去洗每一件。</span>' +
      '</div>';
    }

    return '<div class="panel" style="margin-bottom:16px"><h3>推荐洗练顺序 <span class="tag">边洗边调整</span></h3>' +
      '<div class="f4-order">' + steps + '</div>' +
      first +
    '</div>';
  }

  /* 双词条动态调整表（dimensions === 2）：高概率分支默认展示，其余可展开 / 收起 */
  function f4BranchTable2Html(dyn) {
    var branches = dyn.branches || [];
    if (!branches.length) return '';
    var names = dyn.targetNames || [];
    var n1 = names[0] || '目标 1', n2 = names[1] || '目标 2';
    var maxP = 0;
    branches.forEach(function (b) { if (b.prob > maxP) maxP = b.prob; });

    /* 默认只展示高概率分支：累计概率 ≥ 90%（至少 4 条、最多 8 条），其余折叠 */
    var shownCount = 0, cum = 0;
    while (shownCount < branches.length) {
      cum += branches[shownCount].prob;
      shownCount++;
      if (cum >= 0.9 && shownCount >= 4) break;
      if (shownCount >= 8) break;
    }
    if (branches.length <= shownCount) shownCount = branches.length;

    var html = '<div class="panel" style="margin-bottom:16px"><h3>洗出不同阶数组合后的动态调整表 ' +
      '<span class="tag gd">双词条 · 边洗边查</span></h3>' +
      '<div class="tbl-wrap" style="margin-bottom:0"><table><thead><tr>' +
      '<th>第 1 件洗出（' + esc(n1) + ' / ' + esc(n2) + '）</th><th>对应数值</th>' +
      '<th style="min-width:120px">命中概率</th>' +
      '<th style="text-align:right">剩余总数值缺口</th><th>下一件推荐门槛</th>' +
      '<th style="text-align:right">剩余期望石头</th>' +
      '</tr></thead><tbody>';

    branches.forEach(function (b, bi) {
      var p = b.prob * 100;
      var w = maxP > 0 ? Math.max(2, Math.round(b.prob / maxP * 100)) : 0;
      var extra = bi >= shownCount;
      html += '<tr class="' + (b.satisfied ? 'br-done' : '') + (extra ? ' br-extra off' : '') + '">' +
        '<td>' +
          '<span class="f4-tg"><span class="nm">' + esc(n1) + '</span>' +
            (b.k1 > 0 ? '<span class="tier-pill ' + tierClass(b.k1) + '">' + b.k1 + ' 阶</span>'
              : '<span class="f4-br-none">—</span>') + '</span>' +
          '<span class="f4-tg"><span class="nm">' + esc(n2) + '</span>' +
            (b.k2 > 0 ? '<span class="tier-pill ' + tierClass(b.k2) + '">' + b.k2 + ' 阶</span>'
              : '<span class="f4-br-none">—</span>') + '</span>' +
        '</td>' +
        '<td class="num">' + fmt(b.value1, 2) + '%<br>' + fmt(b.value2, 2) + '%</td>' +
        '<td><span class="f4-branch-prob"><i style="width:' + w + '%"></i><span>' +
          (p > 0 && p < 0.01 ? '&lt;0.01%' : p.toFixed(2) + '%') + '</span></span></td>' +
        '<td class="num">' +
          (b.remainingValue1 > 0 ? fmt(b.remainingValue1, 2) + '%' : '<span style="color:var(--green)">已满足</span>') +
          '<br>' +
          (b.remainingValue2 > 0 ? fmt(b.remainingValue2, 2) + '%' : '<span style="color:var(--green)">已满足</span>') +
        '</td>' +
        '<td>' + (b.satisfied
          ? '<span class="f4-badge keep">双目标均已满足 · 剩余件仅需满足存在</span>'
          : (b.nextItemIndex >= 0
            ? esc(F4_FULL[b.nextItemIndex] || '') + ' ' + (f4TargetPills(b.nextTargets, true) || '—')
            : '<span class="f4-br-none">—</span>')) + '</td>' +
        '<td class="num" style="color:var(--cyan-2);font-weight:600">' + fmt(b.nextExpectedStones, 1) + ' 颗</td>' +
        '</tr>';
    });

    html += '</tbody></table></div>';
    if (branches.length > shownCount) {
      html += '<button type="button" class="btn ghost sm f4-br-toggle" data-f4-br-toggle="1" aria-expanded="false">' +
        '展开其余 ' + (branches.length - shownCount) + ' 条低概率分支</button>';
    }
    var shownPct = (typeof dyn.branchesShownPct === 'number' && isFinite(dyn.branchesShownPct))
      ? dyn.branchesShownPct : 100;
    var covNote = (shownPct < 99.95)
      ? '（当前展示概率最高的 ' + branches.length + ' 种组合，累计覆盖 <b>' + fmt(shownPct, 1) + '%</b> 概率）'
      : '（合计 100%）';
    html += '<div class="mini-note">「命中概率」是第 1 件最终停在各（' + esc(n1) + ' 阶, ' + esc(n2) +
      ' 阶）组合上的精确联合概率' + covNote + '。' +
      '「下一件推荐门槛」是<b>按该组合实际洗出的结果重新给出的双门槛</b>，' +
      '「剩余期望石头」是<b>按新门槛继续洗后面几件</b>的总期望，不是全局总数 —— ' +
      '两者与第 1 件实际洗出的阶数组合一起构成了「边洗边调整」的效果。</div></div>';
    return html;
  }

  /* 第 1 件洗出各阶数后的动态调整表（单词条） */
  function f4BranchTableHtml(dyn) {
    if (f4Is2D(dyn)) return f4BranchTable2Html(dyn);
    var branches = dyn.branches || [];
    if (!branches.length) return '';
    var maxP = 0;
    branches.forEach(function (b) { if (b.prob > maxP) maxP = b.prob; });
    var html = '<div class="panel" style="margin-bottom:16px"><h3>洗出不同阶数后的动态调整表 <span class="tag gd">边洗边查</span></h3>' +
      '<div class="tbl-wrap" style="margin-bottom:0"><table><thead><tr>' +
      '<th>第 1 件洗出</th><th>对应数值</th><th style="min-width:120px">命中概率</th>' +
      '<th style="text-align:right">剩余总数值缺口</th><th>下一件推荐门槛</th>' +
      '<th style="text-align:right">剩余期望石头</th>' +
      '</tr></thead><tbody>';
    branches.forEach(function (b) {
      var p = b.prob * 100;
      var w = maxP > 0 ? Math.max(2, Math.round(b.prob / maxP * 100)) : 0;
      html += '<tr' + (b.satisfied ? ' class="br-done"' : '') + '>' +
        '<td class="mid"><span class="tier-pill ' + tierClass(b.tier) + '">' + b.tier + ' 阶</span></td>' +
        '<td class="num">' + fmt(b.value, 2) + '%</td>' +
        '<td><span class="f4-branch-prob"><i style="width:' + w + '%"></i><span>' +
          (p > 0 && p < 0.01 ? '&lt;0.01%' : p.toFixed(2) + '%') + '</span></span></td>' +
        '<td class="num">' + (b.satisfied
          ? '<span style="color:var(--green)">已满足</span>'
          : fmt(b.remainingValue, 2) + '%') + '</td>' +
        '<td>' + (b.satisfied
          ? '<span class="f4-badge keep">剩余件仅需满足存在 / 无需再追数值</span>'
          : (b.nextItemIndex >= 0
            ? esc(F4_FULL[b.nextItemIndex]) + ' <span class="tier-pill ' + tierClass(b.nextMinTier) + '">≥ ' +
              b.nextMinTier + ' 阶</span>'
            : '—')) + '</td>' +
        '<td class="num" style="color:var(--cyan-2);font-weight:600">' + fmt(b.nextExpectedStones, 1) + ' 颗</td>' +
        '</tr>';
    });
    html += '</tbody></table></div>' +
      '<div class="mini-note">「命中概率」是第 1 件最终停在各阶数上的精确概率（合计 100%）。' +
      '「剩余期望石头」是<b>按新门槛继续洗后面几件</b>的总期望，不是全局总数 —— ' +
      '所以它与第 1 件实际洗出的阶数一起构成了「边洗边调整」的效果。</div></div>';
    return html;
  }

  function renderFourResult(res) {
    var area = $('#f4ResultArea');
    var dyn = (res.strategy === 'dynamic-dp') ? res.dynamic : null;
    var t = dyn ? (dyn.expectedTotals || res.totals) : res.totals;
    var total = t.stones || 1;
    var html = '';
    /* ---- 求解策略说明横条已按需求整体移除（标题行仅保留计算方式切换） ---- */

    /* ---- 手动中止标注（标题已含结论，正文只补一句来源说明，避免重复） ---- */
    if (state.four.stopNote) {
      html += '<div class="f4-stopped"><span>⏹</span><div><b>已手动中止，按当前已搜索最优结果输出。</b>' +
        (state.four.stopNote === F4_TERMINATION_TEXT.stopped ? '' : ' ' + esc(state.four.stopNote)) +
        '</div></div>';
    }
    /* ---- 同步降级提示 ---- */
    if (state.four.syncNote) {
      html += '<div class="notice warn"><span class="ic">⚠</span><div>' + esc(state.four.syncNote) + '</div></div>';
    }

    var allDone = t.stones <= 1e-9;
    var term = res.termination ||
      (res.stoppedEarly ? 'stopped' : (res.budgetExhausted ? 'budget' : (res.exact ? 'converged' : 'heuristic')));
    /* 手动中止时只保留上面那条中止标注：基线/旧方案的终止原因不再叠加展示，避免自相矛盾 */
    var userAborted = !!state.four.stopNote;
    /* 「极限」档已是最高档：绝不能再说「可改用更深档位后重新计算」，改为客观描述 */
    var isTopEffort = res.effort === 'extreme' || res.unlimited === true;
    /* 3+ 数值目标：引擎在 extreme 档走精确分支定界（strategy='branch-bound'） */
    var nTotal = (res.targets || []).filter(function (x) { return x.targetBp > 0; }).length;
    var isBnb = res.strategy === 'branch-bound';
    if (allDone) {
      html += '<div class="notice info"><span class="ic">✓</span><div>四件装备的当前状态<b>已经满足全部目标</b>，无需任何洗练。</div></div>';
    } else if (userAborted) {
      /* 已由中止标注重复说明，这里不再追加终止原因提示 */
    } else if (term === 'converged') {
      html += '<div class="notice info"><span class="ic">✓</span><div>' +
        (isBnb
          ? '已用<b>精确分支定界</b>遍历全部候选分配与每件的门槛组合，结果为<b>全局最优</b>（无损下界剪枝，不是启发式近似）。'
          : esc(F4_TERMINATION_TEXT.converged)) + '</div></div>';
    } else if (term === 'budget') {
      html += '<div class="notice warn"><span class="ic">⚠</span><div>' + esc(F4_TERMINATION_TEXT.budget) +
        (isTopEffort
          ? '（极限档 · 不限时，已按护栏上限停止搜索）当前多目标组合采用启发式寻优，已输出已搜索范围内的最优可行方案。'
          : '（' + (res.unlimited ? '不限时' : '时间预算 ' + fmt(res.timeBudgetMs / 1000, 0) + 's') +
            ' / 分配上限）可减少目标条数或件数，或切换至「极限」档进行全局最优搜索。') + '</div></div>';
    } else if (term === 'heuristic') {
      html += '<div class="notice warn"><span class="ic">⚠</span><div>' + esc(F4_TERMINATION_TEXT.heuristic) +
        (isTopEffort
          ? ' 当前已是「极限」档（最高档）：该多目标组合采用启发式寻优，已输出已搜索范围内的最优可行方案。'
          : ' 可切换至「极限」档进行全局最优搜索。') + '</div></div>';
    }

    /* ---- 全局计算 vs 单件逐个计算：省石对比（卡片本身保留） ---- */
    if (dyn) {
      var saved = dyn.savedStones || 0;
      if (saved > 0.005) {
        html += '<div class="f4-save"><span>较单件逐个计算</span><b>省 ' + fmt(saved, 1) + ' 颗（' +
          fmt(dyn.savedPct, 1) + '%）</b>' +
          '<span style="color:var(--td-text-placeholder)">单件逐个计算 ' + fmt(dyn.staticBaselineStones, 1) +
          ' 颗 → 全局计算 ' + fmt(dyn.expectedStones, 1) + ' 颗</span></div>';
      } else {
        html += '<div class="f4-save none"><span>全局计算与单件逐个计算一致</span><b>' +
          fmt(dyn.expectedStones, 1) + ' 颗</b><span style="color:var(--td-text-placeholder)">' +
          '当前场景下「边洗边调整」没有额外收益</span></div>';
      }
    }

    html += '<div class="metrics">' +
      '<div class="metric">' +
        '<div class="k">' + (dyn ? '四件总期望石头 · 全局计算' : '四件总期望石头') + '</div>' +
        '<div class="v">' + fmt(t.stones, 1) + '<span class="u">颗</span></div>' +
        '<div class="x">约 ' + fmt(t.totalRolls, 1) + ' 次洗练</div>' +
        '<div class="bar">' +
          '<i style="width:' + (t.phase1Stones / total) * 100 + '%;background:linear-gradient(90deg,#0052D9,#4582E6)"></i>' +
          '<i style="width:' + (t.phase2Stones / total) * 100 + '%;background:linear-gradient(90deg,#E37318,#F0A96B)"></i>' +
          '<i style="width:' + (t.lockStones / total) * 100 + '%;background:linear-gradient(90deg,#8C8C8C,#BDBDBD)"></i>' +
        '</div>' +
      '</div>' +
      '<div class="metric blue"><div class="k">阶段一 · 洗种类</div><div class="v">' + fmt(t.phase1Stones, 1) +
        '<span class="u">颗</span></div><div class="x">' + fmt(t.phase1Rolls, 1) + ' 次「变更效果」</div></div>' +
      '<div class="metric gold"><div class="k">阶段二 · 洗数值</div><div class="v">' + fmt(t.phase2Stones, 1) +
        '<span class="u">颗</span></div><div class="x">' + fmt(t.phase2Rolls, 1) + ' 次「变更数值」</div></div>' +
      '<div class="metric"><div class="k">锁定消耗</div><div class="v">' + fmt(t.lockStones, 1) +
        '<span class="u">颗</span></div><div class="x">摊到 ' + fmt(t.totalRolls, 1) + ' 次洗练</div></div>' +
      '<div class="metric"><div class="k">总期望洗练次数</div><div class="v">' + fmt(t.totalRolls, 1) +
        '<span class="u">次</span></div><div class="x">阶段一 ' + fmt(t.phase1Rolls, 1) + ' + 阶段二 ' + fmt(t.phase2Rolls, 1) + '</div></div>' +
    '</div>';

    if (dyn) {
      html += f4OrderHtml(dyn);
      html += f4BranchTableHtml(dyn);
    } else if (res.strategy === 'static-fallback') {
      html += '<div class="notice info"><span class="ic">ℹ</span><div>' +
        (nTotal === 2
          ? '当前含 <b>2 个带数值的目标词条</b>，本次未启用<b>全局计算</b>的双词条跨件联动，已回退为<b>单件逐个计算</b>' +
            '（每件独立给定目标阶数，结果保证达标）。切换到「极限」档位后重新计算，可尝试全局计算的双词条跨件联动。'
          : (isTopEffort
            ? '当前含 <b>' + nTotal + ' 个带数值的目标词条</b>：极限档的精确分支定界被中止或触及护栏，已回退为<b>单件逐个计算</b>' +
              ' —— 下方仍是保证达标的完整可行方案。'
            : '当前含 <b>' + nTotal + ' 个带数值的目标词条</b>：多维联合缺口的状态空间会爆炸，已回退为<b>单件逐个计算</b>' +
              '（每件独立给定目标阶数，结果保证达标）。可切换至「极限」档进行全局最优搜索（精确分支定界）。')) +
        '</div></div>';
    }

    html += '<div class="panel"><h3>目标达成进度 <span class="tag">当前值 → 方案保底总值 vs 目标值</span></h3>' +
      '<div class="tbl-wrap" style="margin-bottom:0"><table><thead><tr>' +
      '<th>目标词条</th><th>件数</th><th>落在部位</th>' +
      '<th style="text-align:right">当前总值</th><th style="text-align:right">方案保底总值</th>' +
      '<th style="text-align:right">目标值</th><th style="min-width:110px">达成进度</th><th>状态</th>' +
      '</tr></thead><tbody>';
    res.targets.forEach(function (tg) {
      var items = (tg.items || []).map(function (i) { return F4_NAMES[i]; }).join(' / ');
      /* 注意单位：currentTotalAll / guaranteeTotal / targetValue 都是「百分比数值」，
         而 targetBp 是整数基点（×100），不能混用 */
      var base = Math.max(tg.targetValue, 0.01);
      var pCur = Math.min(100, Math.round(tg.currentTotalAll / base * 100));
      var pGuar = Math.min(100, Math.round(tg.guaranteeTotal / base * 100));
      var ok = tg.satisfied;
      html += '<tr>' +
        '<td class="nm">' + esc(tg.typeName) + '</td>' +
        '<td class="mid">' + tg.count + ' 件</td>' +
        '<td>' + (items || '—') + '</td>' +
        '<td class="num">' + fmt(tg.currentTotalAll, 2) + '%' +
          (tg.currentTotal !== tg.currentTotalAll ? '<span class="hint"> （分配件 ' + fmt(tg.currentTotal, 2) + '%）</span>' : '') + '</td>' +
        '<td class="num" style="color:' + (ok ? 'var(--green)' : 'var(--gold-2)') + ';font-weight:600">' + fmt(tg.guaranteeTotal, 2) + '%</td>' +
        '<td class="num">' + (tg.targetBp > 0 ? fmt(tg.targetValue, 2) + '%' : '仅存在') + '</td>' +
        '<td><div class="f4-prog" title="当前 ' + pCur + '% · 保底 ' + pGuar + '%"><i class="cur" style="width:' + pCur + '%"></i>' +
          '<i style="width:' + pGuar + '%;opacity:.85"></i></div>' +
          '<div class="hint" style="margin-top:2px">' + pCur + '% → ' + pGuar + '%</div></td>' +
        '<td><span class="f4-badge ' + (ok ? 'keep' : 'p2') + '">' + (ok ? '可达成' : '保底不足') + '</span></td>' +
        '</tr>';
    });
    html += '</tbody></table></div>' +
      '<div class="mini-note">「方案保底总值」= 各件在<b>推荐最低达标阶数</b>处的数值之和，是引擎能兑付的下限；' +
      '玩家当前侥幸更高的阶数不会被凭空算进保底。「当前总值」为四件装备上该词条的真实合计。</div></div>';

    area.innerHTML = html;

    /* 计算方式切换块常驻标题行（见 f4BindViewSwitch），结果区不再重复绑定 */

    /* 双词条动态调整表：低概率分支展开 / 收起 */
    $$('[data-f4-br-toggle]', area).forEach(function (btn) {
      btn.addEventListener('click', function () {
        var open = btn.getAttribute('aria-expanded') === 'true';
        var next = !open;
        $$('tr.br-extra', area).forEach(function (tr) { tr.classList.toggle('off', !next); });
        btn.setAttribute('aria-expanded', next ? 'true' : 'false');
        btn.textContent = next
          ? '收起低概率分支'
          : '展开其余 ' + $$('tr.br-extra', area).length + ' 条低概率分支';
      });
    });
  }

  /* ---------- 渲染：四部位推荐方案 ---------- */
  function f4BadgeClass(status) {
    if (status === '保持不动') return 'keep';
    if (status === '仅洗数值') return 'p2';
    if (status === '洗种类+洗数值') return 'both';
    if (status === '无法达成') return 'fail';
    return 'none';
  }

  function renderFourPlan(res) {
    var area = $('#f4PlanArea');
    if (!area) return;
    /* 通栏下采用 2×2 网格：四张部位卡并列，分配明细表单独占满一行 */
    var html = '<div class="f4-plangrid">';
    res.items.forEach(function (it) {
      var tt = it.totals || {};
      html += '<div class="panel">' +
        '<div class="f4-cardhead">' +
          '<span class="f4-item-name">' + it.name + '</span>' +
          '<span class="ttl">' + F4_FULL[it.index] + '</span>' +
          '<span class="sub">期望 ' + fmt(tt.stones, 1) + ' 颗 · ' + fmt(tt.totalRolls, 1) + ' 次洗练</span>' +
          '<div class="right">' +
            '<span class="f4-badge ' + f4BadgeClass(it.status) + '">' + esc(it.status) + '</span>' +
            '<button class="btn primary sm" data-f4-drill="' + it.index + '">带入单件查看详细指南</button>' +
          '</div>' +
        '</div>' +
        '<div class="f4-status">' + esc(it.statusText || '') + '</div>';

      if (it.plan && it.plan.length) {
        html += '<div class="f4-plan">';
        it.plan.forEach(function (p) {
          html += '<div class="f4-plan-row">' +
            '<span class="nm">' + esc(p.typeName) + '</span>' +
            '<span class="arrow">推荐最低</span>' +
            '<span class="tier-pill ' + tierClass(p.minTier) + '">≥ ' + p.minTier + ' 阶</span>' +
            '<span class="num">' + fmt(p.guaranteeValue, 2) + '%</span>' +
            (p.currentTier > 0
              ? '<span class="arrow">当前 ' + p.currentTier + ' 阶</span>' +
                (p.keepCurrent ? '<span class="keep">✓ 已达标，保留当前阶（0 消耗）</span>' : '')
              : '<span class="arrow">当前无此词条</span>') +
          '</div>';
        });
        html += '</div>';
      } else {
        html += '<div class="f4-plan"><div class="f4-plan-row"><span>该部位没有被分配任何目标词条。</span></div></div>';
      }

      var sv = it.solve;
      html += '<div class="kv"><span class="k">单件期望石头</span><span class="v cy">' + fmt(tt.stones, 1) + ' 颗</span></div>' +
        '<div class="kv"><span class="k">阶段一 / 阶段二 / 锁定</span><span class="v">' +
          fmt(tt.phase1Stones, 1) + ' / ' + fmt(tt.phase2Stones, 1) + ' / ' + fmt(tt.lockStones, 1) + ' 颗</span></div>' +
        '<div class="kv"><span class="k">期望洗练次数</span><span class="v">' + fmt(tt.totalRolls, 1) + ' 次</span></div>' +
        '<div class="kv"><span class="k">起步建议</span><span class="v cy" style="font-family:var(--sans);text-align:right;max-width:70%">' +
          esc((sv && sv.actionText) ? sv.actionText : (it.status === '无需目标词条' ? '无需操作' : '—')) + '</span></div>';

      if (sv && sv.ok === false) {
        html += '<div class="notice err" style="margin-top:10px;margin-bottom:0"><span class="ic">⚠</span><div>' +
          esc((sv.errors || []).join('；')) + '</div></div>';
      }
      html += '</div>';
    });
    /* 全局目标 vs 分配明细（通栏占满一行） */
    html += '<div class="panel full"><h3>词条 → 部位分配明细</h3><div class="tbl-wrap" style="margin-bottom:0"><table><thead><tr>' +
      '<th>目标词条</th><th>件数</th><th>落在部位（推荐最低阶数）</th></tr></thead><tbody>';
    (res.assignment || []).forEach(function (a) {
      var parts = (a.items || []).map(function (i, k) {
        return F4_NAMES[i] + ' ≥' + (a.minTiers ? a.minTiers[k] : '?') + '阶';
      });
      html += '<tr><td class="nm">' + esc(a.typeName) + '</td>' +
        '<td class="mid">' + (a.items || []).length + ' 件</td>' +
        '<td>' + esc(parts.join('　·　') || '—') + '</td></tr>';
    });
    html += '</tbody></table></div></div>';
    html += '</div><!-- /f4-plangrid -->';

    area.innerHTML = html;

    $$('[data-f4-drill]', area).forEach(function (el) {
      el.addEventListener('click', function () {
        f4DrillToSingle(+el.getAttribute('data-f4-drill'));
      });
    });
  }

  /* ---------- 跨模式钻取：把某部位的初始状态 + 推荐目标带入单件模式 ---------- */
  function f4DrillToSingle(idx) {
    var res = state.four.result;
    if (!res || !res.items || !res.items[idx]) return;
    var it = res.items[idx];
    var src = state.four.starts[idx];

    /* 初始状态（含预锁定）原样复制 */
    state.start = {
      slots: (src.slots || []).map(function (s) {
        return { type: s.type || null, tier: Math.max(1, Math.round(numOf(s.tier, 1))), locked: !!s.locked };
      })
    };

    /* 目标条件 = 引擎分配给该部位的目标词条与最低达标阶数 */
    var reqs = (it.plan || []).map(function (p) {
      return { cands: [p.type], minTier: Math.max(1, Math.min(15, Math.round(numOf(p.minTier, 1)))) };
    });
    if (!reqs.length) reqs = [{ cands: ['atk'], minTier: 1 }];
    state.cfg.reqs = reqs;
    state.presetIndex = null;      // 目标条件来自四件方案：取消预设高亮

    /* 切回单件模式并立即计算，展示完整分步行动指南 */
    state.result = null;
    state.manualResult = null;
    state.tab = 'pane-guide';
    setMode('single', false);
    recalc(true);
    var det = $('#detailCard');
    if (det) det.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* ---------- 模式切换 ---------- */
  var MODE_PANES = [
    { id: 'paneSingle', mode: 'single' },
    { id: 'paneFour', mode: 'four' }
  ];

  function setMode(mode, forceCalc) {
    if (mode !== 'single' && mode !== 'four') mode = 'single';
    state.mode = mode;
    $$('[data-mode-set]').forEach(function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-mode-set') === mode ? 'true' : 'false');
    });
    /* 双保险：.on 类（配 `.stack > .mode-pane` CSS）与 hidden 属性同步维护，
       确保两套界面严格互斥，绝不同时堆叠（hidden 不依赖任何选择器，窄屏同样生效） */
    MODE_PANES.forEach(function (p) {
      var el = document.getElementById(p.id);
      if (!el) return;
      var on = (p.mode === mode);
      el.classList.toggle('on', on);
      if (on) el.removeAttribute('hidden');
      else el.setAttribute('hidden', '');
    });
    /* 离开四件模式时终止仍在后台跑的寻优与待触发的防抖重算，避免白白占用 CPU */
    if (mode !== 'four') {
      if (f4Timer) { clearTimeout(f4Timer); f4Timer = null; }
      if (f4Running) f4AbortRun();
      f4SyncControls();
    }
    if (mode === 'four') {
      renderFourItems();
      renderFourTargets();
      renderFourSummary();
      /* 首次进入四件模式：若还没有任何结果，自动按默认档算一次，避免空白 */
      if (!state.four.result && !f4Running && !state.four.dirty) f4Solve();
      else f4SyncControls();
    } else if (forceCalc) {
      renderSlots();
      renderReqs();
      renderPresets();
      updateSums();
      doCalc();
    }
  }

  var f4Timer = null;
  /* full=true：整块重绘（会重建 DOM）；false：只刷新单行提示，输入框不失焦。
     参数变动不再自动重算：只实时刷新校验与汇总，并提示「参数已更新，点击开始计算」，
     不打断当前正在查看的结果。 */
  function f4Refresh(full) {
    if (full) {
      renderFourItems();
      renderFourTargets();
      renderFourSummary();
    }
    f4SetDirty(true, state.four.result
      ? '参数已更新，点击「开始计算」按当前设置重新求解（下方结果对应旧参数）'
      : '参数已更新，点击「开始计算」');
    if (f4Timer) clearTimeout(f4Timer);
    f4Timer = setTimeout(function () {
      f4Timer = null;
      if (state.mode !== 'four') return;      // 已切走：丢弃这次刷新
      if (!full) { renderFourSummary(); }
      /* 若当前还没有任何结果（首屏 / 错误态），直接按新参数求解一次，省去多余点击 */
      if (!state.four.result && !f4Running) f4Solve();
    }, full ? 260 : 380);
  }

  /* ------------------------------------------------------------------
   * 事件绑定
   * ------------------------------------------------------------------ */
  /* 高级参数折叠：默认收起，点击标题或回车/空格切换 */
  function setupAdvToggle() {
    var head = $('#advHead');
    var body = $('#advBody');
    if (!head || !body) return;
    function setOpen(open) {
      head.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) body.removeAttribute('hidden');
      else body.setAttribute('hidden', '');
      var sub = head.querySelector('.sub');
      if (sub) sub.textContent = open ? '两模式共用 · 可编辑 · 点击标题收起' : '两模式共用 · 可编辑 · 默认收起';
    }
    head.addEventListener('click', function () {
      setOpen(head.getAttribute('aria-expanded') !== 'true');
    });
    head.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'Spacebar') {
        ev.preventDefault();
        setOpen(head.getAttribute('aria-expanded') !== 'true');
      }
    });
    setOpen(false);   // 默认收起
  }

  function bind() {
    setupAdvToggle();
    bindImportEvents();

    /* 「★ 四件总值规划结果」标题行内的计算方式切换：全局计算 / 单件逐个计算 */
    f4BindViewSwitch();

    /* 模式切换：单件 / 四件（各自输入状态独立留存） */
    $$('[data-mode-set]').forEach(function (b) {
      b.addEventListener('click', function () {
        var m = b.getAttribute('data-mode-set');
        if (m === state.mode) return;
        setMode(m, false);
      });
    });

    var addF4 = $('#f4AddTarget');
    if (addF4) {
      addF4.addEventListener('click', function () {
        var tgs = state.four.targets;
        if (tgs.length >= 9) return;
        var used = {};
        tgs.forEach(function (t) { if (t.type) used[t.type] = 1; });
        var next = '';
        for (var k = 0; k < state.cfg.types.length; k++) {
          if (!used[state.cfg.types[k].id]) { next = state.cfg.types[k].id; break; }
        }
        if (!next) return;
        tgs.push({ type: next, count: 1, targetValue: '' });
        f4Refresh(true);
      });
    }

    var clearAll = $('#f4ClearAll');
    if (clearAll) {
      clearAll.addEventListener('click', function () {
        state.four.starts = E.defaultFourStarts();
        f4Refresh(true);
      });
    }

    /* 搜索深度 2 档：只切换档位并提示，不自动重算（不打断当前查看的结果） */
    $$('[data-f4-effort]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (f4Running) return;
        var e = b.getAttribute('data-f4-effort');
        if (F4_EFFORTS.indexOf(e) < 0 || e === state.four.effort) return;
        state.four.effort = e;
        f4SyncControls();
        f4SetDirty(true, '搜索深度已切换为「' + (F4_EFFORT_TEXT[e] || e) + '」（' +
          (F4_EFFORT_HINT[e] || '') + '），点击「开始计算」生效');
      });
    });

    var startBtn = $('#f4Start');
    if (startBtn) {
      startBtn.addEventListener('click', function () {
        if (f4Running) return;
        f4Solve();
      });
    }

    var abortBtn = $('#f4Abort');
    if (abortBtn) abortBtn.addEventListener('click', function () { f4RequestStop(); });

    $('#addReq').addEventListener('click', function () {
      if (state.cfg.reqs.length >= 3) return;
      state.cfg.reqs.push({ cands: ['atk'], minTier: 1 });
      state.presetIndex = null;      // 手动改过目标条件：取消预设高亮
      scheduleMemorySave();
      recalc();
    });

    $('#manualOn').addEventListener('change', function () {
      state.manual.enabled = this.checked;
      $('#manualArea').style.display = this.checked ? '' : 'none';
      recalc();
    });

    $('#manMaxLock').addEventListener('change', function () {
      state.manual.maxLocks = +this.value;
      recalc();
    });

    $('#resetParams').addEventListener('click', function () {
      var d = E.defaultConfig();
      state.cfg.slotProbs = d.slotProbs.slice();
      state.cfg.tierProbs = d.tierProbs.slice();
      state.cfg.costs = d.costs;
      state.cfg.types.forEach(function (t, i) {
        t.weight = d.types[i].weight;
        t.values = d.types[i].values.slice();
      });
      renderAll();
      recalc(true);
    });

    $('#exportCfg').addEventListener('click', function () {
      var json = JSON.stringify({ cfg: state.cfg, start: state.start, manual: state.manual }, null, 2);
      var ta = document.createElement('textarea');
      ta.value = json;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (e) {}
      document.body.removeChild(ta);
      var btn = this;
      var old = btn.textContent;
      btn.textContent = '已复制 ✓';
      setTimeout(function () { btn.textContent = old; }, 1400);
    });

    $$('#tabs .tab').forEach(function (t) {
      t.addEventListener('click', function () {
        switchTab(t.getAttribute('data-pane'));
      });
    });
  }

  /* ------------------------------------------------------------------
   * 启动
   * ------------------------------------------------------------------ */
  function renderAll() {
    renderSlots();
    renderReqs();
    renderParams();
    renderManual();
    renderPresets();
  }

  function init() {
    /* 单件模式开屏默认选中预设「攻优 + 三选一」（UI 层套用，不改 NIKKE_ENGINE.defaultConfig()） */
    applyPreset(DEFAULT_PRESET_INDEX);
    bind();
    renderAll();
    doCalc();
    /* 显式初始化模式：保证首屏两个模式面板的 .on / hidden 与按钮 aria-pressed 严格一致 */
    setMode('single', false);
    /* 同步一次档位按钮、开始/中止按钮、计算方式切换块与 Worker 状态提示 */
    f4SyncControls();
    f4SyncViewSwitch();
    f4WorkerStateText();
    renderImportPanel();
    renderFourBindBar();
    void hydrateFromStorage();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();