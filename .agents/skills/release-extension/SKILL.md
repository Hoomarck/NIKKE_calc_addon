---
name: release-extension
description: 为本仓库（NIKKE 装备洗词条期望计算器，Firefox + Edge MV3 扩展）发布新版本。当用户说「发版 / 发布新版本 / 出个 release / 升版本 / bump 版本 / 打标签发布 / release」时使用：检查工作区、按历史风格起草更新日志、同步双端 manifest 版本号、本地打包校验，并在强制人工确认后提交、打 vX.Y.Z 标签、推送触发 GitHub + AMO + Edge 三端自动发布。
---

# 发版流程（release-extension）

本仓库用「打一个 `v*` 标签」驱动三端发布：

| 渠道 | 触发方式 | 结果 |
| --- | --- | --- |
| GitHub Release | `.github/workflows/release.yml` | 附件：Firefox `.xpi`、Edge `.zip`、源码包 |
| Firefox AMO | 同上（`web-ext sign --channel=listed`） | 提交公开商店审核 |
| Microsoft Edge | 同上（Publish API，`scripts/edge-submit.mjs`） | 提交商店审核 |

> 凭据全部托管在仓库 Secrets：`AMO_JWT_ISSUER`、`AMO_JWT_SECRET`、`EDGE_PRODUCT_ID`、`EDGE_CLIENT_ID`、`EDGE_API_KEY`。
> **任何情况下都不得把密钥写进仓库、日志或 Release Notes；也不得用 `echo` 打印 Secret。**

---

## 步骤 0 · 前置检查

```powershell
git status --short          # 必须为空（或只有本次要发布的改动）
git fetch --tags
git tag -l                  # 确认目标版本号尚未被占用
git log --oneline -10
```

- 工作区有未提交改动时，先判断：属于本次发布 → 继续；与发布无关 → **停下来问用户**。
- 目标版本号必须 **大于** 最新的 `v*` 标签（语义化版本，例：`1.1.2` → `1.1.3`；有破坏性改动时提升次版本号）。

## 步骤 1 · 汇总自上个标签以来的改动

```powershell
$last = (git describe --tags --abbrev=0)
git log "$last..HEAD" --oneline --no-merges
git diff "$last..HEAD" --stat
```

归类为：新功能 / 修复 / 文档 / 构建与发布。**跳过** `chore: bump version` 之类的纯版本提交。

## 步骤 2 · 起草更新日志

在 `docs/releases/vX.Y.Z.md` 新建文件，**严格仿照历史风格**（参考 `docs/releases/v1.1.2.md`、v1.0.1）：

```markdown
## NIKKE 装备洗词条期望计算器 vX.Y.Z 《胜利女神：妮姬》

一句话概述本版重点。

### 更新内容

- **加粗小标题**：一句到两句说明，说明“为什么”而不只是“改了什么”。
- ...

### 附件说明与安装

| 文件 | 适用浏览器 | 扩展版本 | 安装方式 |
| --- | --- | --- | --- |
| `nikke-calc-firefox-ext.xpi` | Firefox | X.Y.Z | ... |
| `nikke-calc-edge-ext.zip` | Microsoft Edge | X.Y.Z | ... |
| `NIKKE_calc_addon-X.Y.Z-src.zip` | — | X.Y.Z | 完整源码快照 |
```

要求：
- 标题用 `##`，固定 `### 更新内容` + `### 附件说明与安装` 两个二级小节。
- 条目统一 `- **中文小标题**：说明`，中英文之间留空格，不使用表情符号。
- 安装方式中，**商店链接优先**，离线包标注为「仅供审查 / 开发旁加载」。
- 文件名里没写进 Release 的文件，不要出现在表格里。

#### 文风与写作规范（归纳自仓库 `README.md` 与历史 Release `v1.0.0` / `v1.0.1` / `v1.1.2`）

- **视角与语气**：面向玩家与商店审核者，直白、克制、信息密度高；说明「解决了什么问题 / 带来什么变化」，不写空泛宣传词（如「重磅推出」「全面升级」「极致体验」），也不堆砌内部实现细节（如 SHA-256 哈希、函数名、`SharedArrayBuffer`、`importScripts` 等代码级名词；仅在解释关键行为或构建机制时点到为止）。
- **导语**：标题下方只写 1 句（最多 2 句）概述本版重点，核心平台名可加粗（如 **Firefox Add-ons**、**Microsoft Edge**）。
- **条目组织**：单条 1–2 句；若某类细碎修复较多，可采用一级加粗条目配二级缩进子项（参考 `v1.0.1`）。
- **标点与排版**：
  - 界面文案、按钮、页签、模式名统一用中文直角引号 **「」**（如「全局计算」「纯手动模式」），不用英文双引号；
  - 路径、文件名、域名、浏览器内部地址用行内反引号（如 `` `blablalink.com` ``、`` `edge://extensions` ``）；
  - 操作路径用右箭头 **`→`** 连接（如 `edge://extensions` →「开发人员模式」→「加载解压缩的扩展」）；
  - 数值范围用短破折号 **`–`**（如 `1–7 个工作日`、`1–15 阶`），中英文及数字间留半角空格；
  - Release 说明 **严禁使用表情符号**（即使 `README.md` 中按钮复刻有少量图标，Release Notes 一律零 emoji）。
- **术语统一**：统一使用 `T10 企业装`、`妮姬`、`洗练`、`石头`、`阶`、`Blablalink`；部位简称统一为「头 / 胸 / 手 / 足」。
- **附件表与尾注**：固定 4 列 `文件 | 适用浏览器 | 扩展版本 | 安装方式`，商店链接加粗优先，离线包标注「仅供代码审查与开发旁加载」；表格下方保留一行引用尾注：`> 商店版本会在审核通过后自动替换；本页附件仅作为离线备份与源码审查用途。`
- **README 联动检查**：若本版引入新核心功能或界面术语变更（如部位名称），起草更新日志时顺手检查 `README.md` 是否需要同步更新。

## 步骤 3 · 同步双端版本号

两个文件必须**完全一致**，否则工作流会在「解析 Tag 与版本号」步骤直接失败：

- `nikke-calc-firefox-ext/manifest.json` → `"version"`
- `nikke-calc-edge-ext/manifest.json` → `"version"`

```powershell
node -e "for (const p of ['nikke-calc-firefox-ext','nikke-calc-edge-ext']) { const fs=require('fs'); const f=p+'/manifest.json'; const m=JSON.parse(fs.readFileSync(f,'utf8')); m.version='X.Y.Z'; fs.writeFileSync(f, JSON.stringify(m,null,2)+'\n'); console.log(f, m.version); }"
```

## 步骤 4 · 本地打包与结构校验

```powershell
node --test nikke-calc-firefox-ext/tests/*.test.mjs nikke-calc-edge-ext/tests/*.test.mjs

node nikke-calc-firefox-ext/scripts/package-ext.mjs
node nikke-calc-edge-ext/scripts/package-ext.mjs
node scripts/stage-firefox.mjs          # 生成 build/firefox-src，供 AMO 使用

# 确认 manifest.json 位于压缩包根目录（不是嵌套一层目录）
Add-Type -AssemblyName System.IO.Compression.FileSystem
foreach ($f in 'nikke-calc-firefox-ext/dist/nikke-calc-firefox-ext.xpi','nikke-calc-edge-ext/dist/nikke-calc-edge-ext.zip') {
  $zip = [System.IO.Compression.ZipFile]::OpenRead((Resolve-Path $f))
  $first = $zip.Entries[0].FullName
  $hasManifest = [bool]($zip.Entries | Where-Object FullName -eq 'manifest.json')
  $zip.Dispose()
  "{0} -> 首项={1}, 含根 manifest={2}" -f $f, $first, $hasManifest
}
```

**必须满足**：首项为 `manifest.json`，且根目录存在 `manifest.json`。
另外确认没有把 `dist/`、`build/`、根目录的 `.zip` / `.xpi` 误加入暂存区：

```powershell
git status --short
```

## 步骤 5 · 强制人工确认门禁（不可跳过）

向用户展示并在**收到明确回复「确认」/「确认发布」之前，禁止执行任何 `git commit` / `git tag` / `git push`**：

1. 目标版本号（`vX.Y.Z`）与上一版本对比；
2. `git diff --stat` 的改动摘要（哪些文件、多少行）；
3. `docs/releases/vX.Y.Z.md` 的完整草稿；
4. 双端 `manifest.json` 版本号已同步的确认；
5. 本地打包产物大小与结构校验结果。

若用户提出修改 → 改完后**重新展示**，再次等待确认。

## 步骤 6 · 提交、打标签、推送

仅在用户确认后执行：

```powershell
git add -A
git commit -m "release: vX.Y.Z"
git tag vX.Y.Z
git push --follow-tags
```

输出 Actions 链接并等待结果：

```powershell
gh run list -L 3
gh run watch <run-id> --exit-status
```

成功标志：`build` → `release` → `publish-stores` 三个 job 均通过，且：
- Release 页面出现 `nikke-calc-firefox-ext.xpi`、`nikke-calc-edge-ext.zip`、`NIKKE_calc_addon-X.Y.Z-src.zip`；
- AMO 与 Edge 均提示已提交审核。

---

## 常见问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `Tag (vX.Y.Z) 与 manifest 版本号 不匹配` | 标签和 manifest 不一致 | 修正 manifest 后重新打标签（`git tag -f` 仅在本地未推送时可用） |
| `两端 manifest 版本号不一致` | 只改了一端 | 同步两端后重跑 |
| AMO 步骤 `web-ext sign` 非零退出 | listed 渠道需人工审核，等待超时属预期 | 工作流会调用 `scripts/amo-verify-version.mjs` 复核；版本存在即视为成功 |
| AMO 报「版本已存在」 | 该版本已提交过 | 提升版本号；不要重复提交同一版本 |
| Edge 返回 409 | 同版本号已存在或上一提交未完成 | 提升版本号或在 Partner Center 处理后重试 |
| Edge 返回 `SubmissionValidationError` | 商店已发布同版本（重复提交） | 脚本会先查商店版本，`>=` 当前版本时自动跳过；确需强推加 `--force` |
| Edge 返回 401/403 | Client ID / API Key 无发布权限 | 到 Partner Center 检查 API 权限，更新 Secrets |

## 禁止事项

- 禁止跳过步骤 5 的人工确认门禁。
- 禁止在仓库、Release Notes、日志中写入任何 Secret 明文。
- 禁止把 `dist/`、`build/`、根目录 `.zip` / `.xpi` 提交进 Git（已在 `.gitignore` 中忽略）。
- 禁止对已推送的标签强推覆盖（`git push -f origin vX.Y.Z`），除非用户明确要求。
