# AI `heuristic@95` 證據（v94 錯誤動作統計與五項修正）

## 邊界與聲明

- **邊界**：headless `scripts/ai-match.mjs` 同引擎對戰、存檔重播統計、補給稽核（`scripts/ai-supply-study.mjs`）、前進稽核
  （`scripts/ai-promotion/audit-advances.mjs`）、`npm run check`。
- **UI 驗收聲明**：不改變 `docs/quality/03-product-operation-verification-plan.md` 任何 UI 驗收列的狀態。
- **批次性質**：開發批（40 局、新種子、已登錄於 `artifacts/ai-promotion/played-seeds.tsv`），不是升級流程的事先登記獨立批。
- **升級決策**：使用者決定（2026-11-22：「promote, commit and push」），以本開發批升級為標準，未另跑獨立批。
- **基準**：`main` `6890bdd`（`heuristic@94`）；候選以 `scripts/ai-promotion/freeze.py` 凍結（未提交的修改疊在 `6890bdd` 上，src／tests 與工作樹一致）；
  對手為凍結的 `artifacts/ai-promotion/frozen-v94-standard`。

## 錯誤動作統計（heuristic@94 自我對戰）

參數：`32×24`、每方 6 師（2 裝甲）、8 回合、`--air NONE --air-transport NONE --swap --trace`，四組（西歐／東歐 × 遭遇戰／攻擊戰）
各 10 局，種子 `9800000–9800309`，40/40 `FINISHED`、`replay=ok`。同策略換邊的兩局完全相同，統計以 20 局不同對局計
（攻擊戰 10 個攻方、10 個守方；遭遇戰 20 個 side-game）。程式碼對照規則後，以重播計算各項錯誤動作的頻率與代價：

| 缺陷 | 頻率與代價 | 機制 |
|---|---|---|
| 撤退進入友軍堆疊而超疊 | 20 局共消滅 23 個整單位（攻方每局 1.7 個）；例：10 個攻擊單位以 option 後退 1 格進入已有 8 RE 的 17,4，9 個被消滅 | `supply.retreatForcedLosses` 不含 4.8a 的超疊消滅，`safestHex` 偏好友軍多的格，`split`（9.12c）從不考慮 |
| 燃料付費方式不看成本、付了不動 | 攻擊戰每方每局可避免 ≈ 49T（燃料 119T 的 41%），遭遇戰 ≈ 34T（88T 的 39%）；攻擊戰 336 次 Formation 付費中 143 次只用於 1 次單位移動、41 次未用 | `fuelRank` 固定 Formation > HQ > Single-Unit；目標距離 > 0 就付，付後評分常決定原地不動（196 次未用的 Single-Unit 付費中 121 次是已貼敵的單位） |
| 刺蝟陣地沒有實際威脅也建 | 攻方每局 9.5 級、76T（攻方 SP 支出的 22%，高於戰鬥補給 69T），其所在格之後被攻擊的每局 0.1 級；178 級中被敵方下一回合攻擊的 8 級，建造時「威脅 ÷ 格內戰力」都 ≥ 2，比值 < 2 的 126 級無一被攻擊（`hedgehog-threat.mjs`） | 僅以離敵 3 格與全地圖 SP 總量 ≥ 40T 判斷，不看威脅、不看前線可取得的 SP、不看之後是否還有敵方回合 |
| Combat Mode 到得了卻以 Move Mode 貼敵 | 攻方 54 次以 Move Mode 停在敵軍旁，其中 14 次 Combat Mode 也到得了同一格 | 模式在移動前只依距離決定；Move Mode 沒有 ZOC（4.4b）且用較弱的一面 |
| 內部存量當成免費 | 攻方 174 次攻擊中 26 次（57 個單位）動用內部存量 | 攻擊評分只扣當下付的 SP，未計 12.10e 的恢復成本（Low 2T／單位） |

排除的疑點：戰鬥預估（Surprise 門檻、hedgehog DRM）與引擎一致；Reaction 砲擊需要 Reserve Mode 的砲兵（5.7b），屬既有缺口
`bot-reserve-reaction`；放棄已清空目標點的 5 例都是單一 1-step 攻擊單位（吃步損即全滅）；有 column 6 以上攻擊卻未打的 50 例中
48 例攻擊評分本身低於門檻。

## 修正內容（相對 `heuristic@94`）

- **撤退**：規則查詢新增撤退選項事實 `stacking.retreatOverstackedHexes`（撤退後新增的己方超疊格數，`overstackedHexes`，4.8a）；
  `RETREAT_HEX` 先比超疊，所有共同撤退格都超疊且有 `split` 時改為分別撤退。
- **燃料**：付費前以 `projectedReach`（假設已加油）與移動評分確認有終點高於原地；Bot 存取介面新增 `fuelPreview`，Formation／HQ
  Method 只在涵蓋單位中本階段會移動的數目 × 1T ≥ 4T 時採用，否則付 Single-Unit。
- **零後悔 Combat Mode**：Move Mode 的最佳終點鄰接敵軍且 Combat Mode 到得了同一格時先改 Combat Mode。
- **刺蝟陣地**：之後須還有敵方玩家回合；威脅 ≥ 2 × 格內戰力（`hedgehogThreatRatio`）；送得到該格的 SP 扣 8T 後仍 ≥ 8T（`hedgehogLocalReserve`）。
- **內部存量**：攻擊與 Overrun 評分扣 `combat.attackerInternalCount × 2T × combatSupply`。

回歸測試（`tests/ai/bugfixes-audit.test.ts`「heuristic@94 census fixes」）用上述統計中的實際局面（`tests/ai/fixtures/*-98002*.state.json.gz`）；
每個局面先以凍結的 v94 與候選 v95 各下一步，確認兩者的決策不同：v94 撤到 17,4、v95 撤到不超疊的 17,3；v94 為單一單位付
Formation 燃料、v95 付 Single-Unit；v94 為貼敵且不會移動的戰車付燃料、v95 不付；v94 在 12,19 築 Level 1、v95 不築；
v94 以 Move Mode 走到 5,12、v95 先改 Combat Mode 再走到 5,12；v94 以兩個內部存量單位 4:1 攻擊 15,12、v95 不攻擊。

## 配對對戰（候選 `heuristic@95` 對凍結 `heuristic@94`，種子 `9810000–9810309`）

參數同上，`--allied heuristic --axis heuristic@<frozen-v94-standard/dist> --swap --trace`。40/40 `FINISHED`、`replay=ok`。

| 分組 | 局（對） | W-L-D | VP 差 ± SE（正/平/負） | Kill−Loss ± SE | K/D | Supply ± SE |
|---|---:|---:|---|---|---:|---|
| attack-western | 10 (5) | 5-5-0 | +2.00 ± 2.37 (2/2/1, t=+0.85) | +4.40 ± 2.11 | 1.23 | −0.20 ± 0.30 |
| attack-eastern | 10 (5) | 6-4-0 | +1.60 ± 0.93 (3/1/1, t=+1.73) | +3.90 ± 2.24 | 1.17 | −0.10 ± 1.28 |
| **攻擊戰合計** | **20 (10)** | **11-9-0** | **+1.80 ± 1.20 (5/3/2, t=+1.50)** | **+4.15 ± 1.45** | **1.20** | **−0.15 ± 0.62** |
| meeting-western | 10 (5) | 5-3-2 | +1.20 ± 2.24 (1/2/2, t=+0.53) | −1.90 ± 3.87 | 0.89 | +0.70 ± 0.94 |
| meeting-eastern | 10 (5) | 4-4-2 | −0.20 ± 0.49 (1/3/1, t=−0.41) | +2.10 ± 2.89 | 1.15 | −0.60 ± 0.86 |
| **遭遇戰合計** | **20 (10)** | **9-7-4** | **+0.50 ± 1.11 (2/5/3, t=+0.45)** | **+0.10 ± 2.37** | **1.01** | **+0.05 ± 0.64** |
| **全部合計** | **40 (20)** | **20-16-4** | **+1.15 ± 0.81 (7/8/5, t=+1.42)** | **+2.12 ± 1.43** | **1.12** | **−0.05 ± 0.43** |

VP 方向為正但未達顯著（t = +1.42）；攻擊戰 Kill − Loss +4.15 ± 1.45（t ≈ +2.9）。

### 行為（同一批對局，`scripts/ai-policy-census.mjs`，每 side-game 平均）

| 項目 | v94 攻方 | v95 攻方 | v94 守方 | v95 守方 | v94 遭遇戰 | v95 遭遇戰 |
|---|---:|---:|---:|---:|---:|---:|
| 超疊消滅的單位 | 0.70 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| 燃料 SP（T） | 201.2 | 133.8 | 40.0 | 30.9 | 77.0 | 58.7 |
| 可避免的燃料（T） | 77.0 | 6.8 | 12.7 | 1.7 | 28.3 | 4.9 |
| 刺蝟陣地 SP（T） | 73.6 | 19.2 | 15.2 | 11.2 | 31.2 | 20.4 |
| 刺蝟陣地級數／其後被攻擊 | 9.2／0.0 | 2.4／0.1 | 1.9／0.8 | 1.4／1.4 | 3.9／0.45 | 2.55／0.2 |
| Move Mode 貼敵（Combat Mode 也到得了） | 2.00 | 0.30 | 0.00 | 0.00 | 0.10 | 0.00 |
| 動用內部存量的攻擊 | 2.70 | 1.20 | 1.00 | 1.20 | 1.55 | 1.40 |
| 內部存量恢復 SP（T） | 14.9 | 2.5 | 10.2 | 8.2 | 5.9 | 5.6 |
| 戰鬥補給 SP（T） | 64.0 | 72.2 | 19.4 | 22.1 | 28.4 | 26.1 |
| 一般攻擊 | 15.2 | 16.0 | 4.4 | 4.8 | 7.3 | 7.6 |

## 稽核

- 補給稽核：40 局 `previewMismatches`、`otherUnitTraceBreaks`、`relocationTraceBreaks`、`feedBreaks` 皆為空，`rationSpending` 全部保留。
- 前進稽核：候選方前進 175 次（167 次有下一份口糧；其餘 8 次皆屬允許的例外：最後一回合，或攻方進入剛打空的目標點），
  Overrun 12 次全部預判有口糧，`previewViolations` 為 0。

## 品質

- `npm run check`：`typecheck` PASS、`vitest` 131 檔 passed | 4 skipped，864 passed | 7 skipped，0 failed、`build` PASS、`smoke` PASS。
- 原始存檔、trace 與稽核輸出在 `artifacts/ai-v95-audit/`（v94 自我對戰）與 `artifacts/ai-v95-paired/`（配對對戰），未提交。
