# AI `heuristic@96` 證據（v95 重播診斷與五項結構性 bug 修正）

## 邊界與聲明

- **邊界**：headless `scripts/ai-match.mjs` 同引擎對戰、存檔重播統計、補給稽核（`scripts/ai-supply-study.mjs`）、前進稽核、`npm run check`。
- **UI 驗收聲明**：不改變 `docs/quality/03-product-operation-verification-plan.md` 任何 UI 驗收列的狀態。
- **批次性質**：開發批（40 局、新種子 `9830000–9830309`、已登錄於 `artifacts/ai-promotion/played-seeds.tsv`），不是升級流程的事先登記獨立批。
- **升級決策**：使用者決定（2026-11-23：「撤銷 Batch 2，以 Batch 1 v2 為準升級」），以本開發批直接升級為標準，未另跑獨立批。
- **基準**：`main` `7f5bce4`（`heuristic@95`）；對手為凍結的 `artifacts/ai-promotion/frozen-v95-standard`。

## 重播診斷（`heuristic@95` 40 局）

以 `artifacts/ai-v95-paired/` 的 40 局 `heuristic@95` 對局重播普查，發現五項高頻結構性 bug：

| 缺陷 | `heuristic@95` 觀測 | 根因 |
|---|---|---|
| 殘餘燃料浪費 | Exploitation 階段不可動 HQ 誤付 4T（`0.13/局`）、`negationLocked` 單位付 1T 後 0 移動、`bestProjected` 納入會被 `preservesFriendlySupply` 拒絕的離 trace 格，總可避免燃料 `4.55T/局` | `fuelOptions` 未排除 `negationLocked`／已完動／築壕單位；Exploitation 未跳過不可動單位；共享燃料未要求不含自己時 `saving >= 0`；`bestProjected` 未過濾被補給保護擋下的離 trace 終點 |
| 後方目標點 SP 黑洞 | 距敵 ≥ 8 格後方目標點終局殘留 `4.65T/局`（佔後方總 SP 的 45.1%） | `pickupFor`／`loadHere`／`placedPickup`／`railStep`／`seaStep` 與 `theater.ts` 一律排除 `!objectives.has(hexId)`，將連通 trace 的後方鐵路城鎮目標點多餘 SP 永久凍結 |
| `REPLACEMENT` 永遠不動與 HQ 重建準備過窄 | `repl-moves = 0.00`、`16.13` 可動補充-回合停在距 HQ > 2 格、`rebuild-steps` 僅 `2.33/局` | `movementStep` 將 `REPLACEMENT` 排在 `order = 9` 且 `railStep` 不運補充；HQ 重建準備僅於 `turnsLeft > 3` 且移動後才觸發 |
| 機動／履帶單位在道路可達範圍內誤進 0 防禦 `STRAT` | `attacked-in-STRAT` 達 `1.30/局` | `combatUnitMode` 對距敵 ≥ 10、距目標 ≥ 8 的機動／履帶單位一律切 `STRAT`（0 防禦，5.8b），但其在 `MOVE` 模式下沿道路本就可走 15–25 格並保留完整防禦戰力 |
| `ADVANCE_HEX` 最後回合或高分目標遭唯一守軍規則誤擋 | 最後玩家回合（無後續敵方回合）或能以低分點換高分點時，唯一守軍被擋在空的敵方目標點外 | `holdsObjective` 未檢查 `situation.opponentTurnRemains`，且進駐敵方目標點時未在無其他可進駐者時允許低 VP 守軍換取嚴格更高 VP 的目標 |

## 修正內容（相對 `heuristic@95`）

- **燃料（`src/rules/supply/fuel.ts`、`src/ai/policies/heuristic.ts`）**：`canSpendMpThisPhase` 排除 `negationLocked`／本階段已完動／本回合築壕單位；`wantsToMove` 與 `movementStep` 在 Exploitation 跳過不可動單位（HQ 僅於共付 `saving >= 0` 時才付）；`chooseFuel` 要求共付若不含自己須 `saving >= 0`；`bestProjected` 過濾始於 trace 但離 trace 且不屬允許例外的終點。
- **後方目標點 SP（`src/ai/policies/heuristic.ts`、`src/ai/policies/theater.ts`）**：允許卡車、鐵路、海運與戰區配置由距敵 ≥ 5 格且在己方 trace 內的非 `-stock-` 目標點前送多餘 SP；保留對 `-stock-`、前線目標點（< 5 格）與未連通 trace 目標點的保護。
- **補充與重建準備（`src/ai/policies/heuristic.ts`）**：剩餘 ≥ 1 回合時 `REPLACEMENT` 以 `order = 2.5` 主動移動或乘鐵路靠近安全 Combat Mode HQ（距離 ≤ 2、避開敵方 ZOC）；`hqNeedsRebuildMode` 條件放寬為 `turnsLeft > 3 || distToFront <= 8` 並於移動前／後檢查。
- **機動單位避免 0 防禦 `STRAT`（`src/ai/policies/heuristic.ts`）**：`combatUnitMode` 中機動／履帶單位於 `enemyDistance <= moveMa * 2 || targetDist <= moveMa * 1.5` 時改用 `MOVE` 而非 `STRAT`（維持 `stratSafeDistance = 3`）。
- **`ADVANCE_HEX`（`src/ai/decisions.ts`）**：`holdsObjective` 僅在 `situation.opponentTurnRemains` 為真時保護原守點；敵方目標點無非守軍可進駐時，允許原點 VP 嚴格較低的唯一守軍進駐換分。

回歸測試：`tests/ai/bugfixes-audit.test.ts` 新增 4 項回歸測試，`tests/ai/movement-observation.test.ts` 納入 `'REPLACEMENT'` 角色。

## 配對對戰（候選 `heuristic@96` 對凍結 `heuristic@95`，種子 `9830000–9830309`）

參數：`32×24`、每方 6 師（2 裝甲）、8 回合、`--air NONE --air-transport NONE --swap --trace`，四組各 10 局。40/40 `FINISHED`、`replay=ok`、`0 rejected`。

| 分組 | 局（對） | W-L-D | VP 差 ± SE（正/平/負） | Kill−Loss ± SE | K/D | Supply ± SE |
|---|---:|---:|---|---|---:|---|
| attack-western | 10 (5) | 5-5-0 | +0.80 ± 0.97 (2/2/1, t=+0.83) | +1.40 ± 2.79 | 1.07 | −0.70 ± 0.64 |
| attack-eastern | 10 (5) | 6-4-0 | +2.00 ± 1.14 (3/2/0, t=+1.75) | +3.10 ± 3.17 | 1.16 | +1.20 ± 0.72 |
| **攻擊戰合計** | **20 (10)** | **11-9-0** | **+1.40 ± 0.73 (5/4/1, t=+1.91)** | **+2.25 ± 2.01** | **1.11** | **+0.25 ± 0.55** |
| meeting-western | 10 (5) | 6-4-0 | +4.60 ± 2.94 (3/1/1, t=+1.56) | +3.80 ± 3.83 | 1.29 | −0.10 ± 0.81 |
| meeting-eastern | 10 (5) | 3-5-2 | −1.00 ± 1.38 (1/0/4, t=−0.73) | +0.20 ± 4.48 | 1.01 | +0.40 ± 0.73 |
| **遭遇戰合計** | **20 (10)** | **9-9-2** | **+1.80 ± 1.79 (4/1/5, t=+1.00)** | **+2.00 ± 2.84** | **1.13** | **+0.15 ± 0.52** |
| **全部合計** | **40 (20)** | **20-18-2** | **+1.60 ± 0.94 (9/5/6, t=+1.69)** | **+2.13 ± 1.69** | **1.12** | **+0.20 ± 0.37** |

### 缺陷改善對照（同一批 40 局，每 side-game 平均）

| 指標 | `heuristic@95`（基準） | `heuristic@96`（候選） | 變化 |
|---|---:|---:|---:|
| `attacked-in-STRAT` | 1.30 | 0.05 | **−96%** |
| `end-rear-obj-sp`（T） | 4.65 | 0.50 | **−89%** |
| `exploit-hq-fuel` | 0.13 | 0.00 | **−100%** |
| `fuel-avoidable-total`（T） | 4.55 | 1.93 | **−58%** |
| `rebuild-steps` | 2.33 | 3.50 | **+50%** |
| `repl-moves` | 0.00 | 8.53 | — |

## 同週期淘汰實驗（已撤銷，未併入）

- **Batch 1 v1**（`9820000–9820309`，將 `stratSafeDistance` 由 3 調升為 5）：40 局 VP +0.00（9/6/5），拖慢第 1 回合機動節奏並產生 3 組重度負離群對（−27 pair-VP）；淘汰並改以機動單位 `MOVE` 道路可達範圍判斷取代。
- **Batch 2**（`9840000–9840309`，在 Batch 1 v2 上額外疊加單獨 `MOVE` 貼敵雙倍扣分、砲兵護衛 4 格／HQ 3 格未護衛／距敵 ≤ 6 格 HQ 轉 `COMBAT`、放寬地面砲擊門檻）：40 局 VP +1.35 ± 1.47（攻擊戰 −0.10），VP 劣於純 Batch 1 v2 且重踩砲兵護衛 4 格禁區；另測撤銷距敵 ≤ 6 格 HQ 轉 `COMBAT` 的 `HQfix`（`9850000–9850309`）VP 更跌至 −0.20。Batch 2 全數撤銷。

## 稽核

- **補給連續性稽核**（`scripts/ai-supply-study.mjs`，40 局）：`previewMismatches`、`otherUnitTraceBreaks`、`relocationTraceBreaks`、`feedBreaks` 皆為 0，`rationSpending` 全部保留；`own-action` attrition 候選 3 次對基準 8 次（−62%）。
- **前進稽核**（40 局）：候選方一般前進 192 次（189 次有下一份共同口糧，其餘 3 次皆為攻擊戰攻方進入剛打空的敵方目標點之 v91 `advanceUnfunded` 合法例外，`traceLost=0`、`feedLost=0`）；Overrun 19/19 全部有共同口糧；違例為 0。

## 品質

- `npm run check`：`typecheck` PASS、`vitest` 131 passed | 4 skipped (135)、868 passed | 7 skipped (875)、`build` PASS、`smoke` PASS。
- 原始存檔、trace 與稽核輸出保存在 gitignored `artifacts/ai-v96-batch1-v2-40/`。
