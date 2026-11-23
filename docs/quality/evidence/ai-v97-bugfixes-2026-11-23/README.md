# AI `heuristic@97` 證據（12 項逐一實測篩選與 9 項 bug 修正合併確認）

## 邊界與聲明

- **邊界**：headless `scripts/ai-match.mjs` 同引擎對戰、存檔重播統計、補給稽核（`scripts/ai-supply-study.mjs`）、前進稽核（`scripts/ai-promotion/audit-advances.mjs`）、`npm run check`。
- **UI 驗收聲明**：不改變 `docs/quality/03-product-operation-verification-plan.md` 任何 UI 驗收列的狀態。
- **批次性質**：單項消融開發批（10 組對戰批，種子 `9860000–9960309`）＋合併確認開發批（40 局，種子 `9970000–9970309`，均登錄於 `artifacts/ai-promotion/played-seeds.tsv`），不是升級流程的事先登記獨立批。
- **升級決策**：使用者決定（2026-11-23），依逐一實測與 40 局合併確認批結果直接升級為 `heuristic@97`，未另跑 80 局獨立批。
- **基準**：`main` `8c0e81d`（`heuristic@96`）；對手為凍結的 `artifacts/ai-promotion/frozen-v96-standard`。

## 12 項逐一單項實測（各自獨立對戰凍結 `heuristic@96`）

參數：除 Bug #2 與 Bug #7 以 40 局攻擊戰驗證外，其餘皆為標準 40 局（20 對；西歐／東歐 × 攻擊戰／遭遇戰各 10 局）、`32×24`、每方 6 師（2 裝甲）、8 回合、`--air NONE --air-transport NONE --swap`。

| 測試序 | Bug # 與修正內容 | 種子 | VP ± SE（正/平/負） | Kill−Loss ± SE | Supply ± SE | 判定 |
|---|---|---|---:|---:|---:|---|
| 1 | Bug #5：`knowledge.ts` 納入 HQ (5/1) 與砲兵 (1) 防禦戰力 | `9860000–9860309` | −0.35 ± 0.90 (6/8/6; 遭遇 −1.50) | −0.82 ± 1.98 | −0.17 ± 0.33 | **剔除** |
| 2 | Bug #11：`reinforcementStep` 優先將到達 Repl 置於 `COMBAT` HQ 2 格內；`lifecycle.ts` 排除水域格 | `9870000–9870309` | **+0.40 ± 0.65** (5/13/2) | **+1.15 ± 1.23** | −0.15 ± 0.43 | **保留** |
| 3 | Bug #3：暴露 (`d≤2`) 或無補給來源 HQ 撤離前轉 `MOVE` 模式 | `9880000–9880309` | +0.50 ± 0.86 (遭遇 −0.10) | +0.20 ± 0.97 | **−0.70 ± 0.39** (斷補 66 vs 38) | **剔除** |
| 4 | Bug #1：未加油 Leg Combat／Truck Move 雙面戰鬥單位保持／切回免費 Leg `COMBAT` 面；`theater.ts` `canMoveInMode` | `9890000–9890309` | **+0.20 ± 0.14** (2/18/0, t=+1.45) | −0.23 ± 0.19 | −0.23 ± 0.21 | **保留** |
| 5 | Bug #6：`plannedAttack`／`chooseEffort`／`planCuts` 排除 `defensiveOnly` | `9900000–9900309` | +0.10 ± 0.98 (**攻擊 −1.70**, 0/6/4) | −1.02 ± 1.42 | −0.25 ± 0.43 | **剔除** |
| 6 | Bug #9：`chooseFuel` 移除過期整段 `notes.wouldMove` 快取 | `9910000–9910309` | 0.00 ± 0.00 (0/20/0) | +0.03 ± 0.02 | 0.00 ± 0.00 | **保留** |
| 7 | Bug #2：`queryHqThrow`（`src/rules/supply/supply.ts`）異地移動時以 Move 面投送計算（OCS 5.4） | `9920200–9920319` | 0.00（共用規則查詢） | 0.00 | 0.00 | **保留** |
| 8 | Bug #7：`theater.ts` `STRAT` 中繼格舊硬編碼 `distance > 5` 改為 `> 3`（對齊 `stratSafeDistance = 3`） | `9930200–9930319` | **+0.05 ± 0.05** (1/19/0) | +0.28 ± 0.27 | −0.03 ± 0.02 | **保留** |
| 9 | Bug #8：`RELIEF` 卸貨點改驗 `actions.drawReach(...).has(...)`（原誤用直線距離 `≤ 2`） | `9940000–9940309` | **+0.20 ± 0.20** (1/19/0) | **+0.53 ± 0.64** | 0.00 ± 0.00 | **保留** |
| 10 | Bug #4：`bestCombat` 取消對內部存量攻擊者重複計入 dump 消耗（僅計 12.10e 恢復 `2T`，最後回合 `0T`） | `9950000–9950309` | **+0.30 ± 0.30** (1/19/0) | **+0.23 ± 0.39** | **+0.33 ± 0.21** | **保留** |
| 11 | Bug #12：`ADVANCE_HEX` 僅在移動者原於 trace 內時才將 `advanceTraceLost === 1 && !advanceMoverHasTrace` 視為僅移動者自身離 trace | `9960000–9960309` | 0.00 ± 0.00 (0/20/0) | 0.00 ± 0.00 | 0.00 ± 0.00 | **保留** |
| 12 | Bug #10：`fuelOptions`（`src/rules/supply/fuel.ts`）依 `FORMATION` 覆蓋單位數排序 `sources` | `tests/rules/` 325/325 + 單測 | —（共用規則查詢） | — | — | **保留** |

## 9 項合併修正 40 局確認賽（候選 `heuristic@97` 對凍結 `heuristic@96`，種子 `9970000–9970309`）

參數：`32×24`、每方 6 師（2 裝甲）、8 回合、`--air NONE --air-transport NONE --swap --trace`，四組各 10 局。**40/40 `FINISHED`、`replay=ok`、`0` rejected**。

| 分組 | 局（對） | VP 差 ± SE（正/平/負） | Kill−Loss ± SE（正/平/負） | Supply ± SE（正/平/負） |
|---|---:|---|---|---|
| attack-western | 10 (5) | −0.20 (1/3/1) | +1.90 (3/1/1) | −0.70 (1/0/4) |
| attack-eastern | 10 (5) | +0.20 (1/2/2) | +1.40 (3/1/1) | +0.90 (2/1/2) |
| **攻擊戰合計** | **20 (10)** | **+0.00 ± 0.95 (2/5/3)** | **+1.65 ± 0.91 (6/2/2, t=+1.82)** | **+0.10 ± 0.82 (3/1/6)** |
| meeting-western | 10 (5) | +1.20 (2/3/0) | +0.90 (2/1/2) | −0.50 (2/2/1) |
| meeting-eastern | 10 (5) | −0.40 (0/3/2) | +0.10 (1/3/1) | +0.50 (3/2/0) |
| **遭遇戰合計** | **20 (10)** | **+0.40 ± 0.45 (2/6/2, t=+0.88)** | **+0.50 ± 1.61 (3/4/3)** | **+0.00 ± 0.65 (5/4/1)** |
| **全部合計** | **40 (20)** | **+0.20 ± 0.52 (4/11/5, t=+0.39)** | **+1.07 ± 0.91 (9/6/5, t=+1.18)** | **+0.05 ± 0.51 (8/5/7)** |

- **勝負與戰損**：W-L-D `21-18-1`、K/D `1.063`（`729 / 686`）、終局斷補單位 `46 vs 48`。

## 品質與稽核

- **`npm run check`**：`typecheck`、`vitest`（131 passed / 4 skipped，873 passed / 7 skipped）、`build`、`smoke` 全部通過。
- **補給稽核（`scripts/ai-supply-study.mjs`，40 局）**：`hqBreaks = 0`、`otherUnitTraceBreaks = 0`、`relocationTraceBreaks = 0`、`previewMismatches = 0`、`feedBreaks = 0`。
- **前進稽核（`scripts/ai-promotion/audit-advances.mjs`，40 局）**：355 次前進、19 次 Overrun，全部 `0` 無補給前進違例、`0` 未保護 Overrun、`0` 預判違例。
- **回歸測試**：`tests/ai/bugfixes-audit.test.ts` 新增 5 項回歸測試並更新 `internal-stocks-9800202` 以驗證正確 12.10e 扣費；`tests/ai/hq-advance-trace.test.ts` 同步更新以符合 OCS 5.4 HQ 異地移動改用 Move 面投送。
