# Heuristic 策略（標準：heuristic@97）

## 範圍

標準電腦策略 `heuristic@97` 如何做決定：各階段做什麼、目標分配與移動評分、補給保護、戰鬥、重建與待決回應，
以及做過哪些嘗試、為什麼不採用。實作：`src/ai/policies/heuristic.ts`、權重 `src/ai/policies/heuristic-weights.ts`、
待決回應 `src/ai/decisions.ts`。介面與邊界見 [architecture.md](architecture.md)，強度量測見 [evaluation.md](evaluation.md)。

評估優先順序是 **VP > Kill > Loss**（使用者決定）：合法、完整打完與補給正確是前提，之後先看 VP，再看敵方損失與己方損失。
迫使敵方斷補是有效進攻手段；對局中出現斷補不代表策略有錯。

## 現行行為

### 每個階段

| 階段／segment | 行為 |
|---|---|
| Reinforcement | 先決定重建（見「重建與增援」），再放置增援 |
| Aircraft Refit | 選第一個合法 refit |
| Movement／Exploitation 的 Movement segment | 移動步驟（模式、燃料、HQ、卡車、鐵路、海運、一般移動）；Movement Phase 另可築 hedgehog |
| Barrage segment | Movement Phase 可派空中砲擊；地面砲兵在 Reaction、Combat、Exploitation Phase 的合法候選中選擇，對戰鬥單位的砲擊偏向主攻目標 |
| Combat segment | 從合法候選選期望值最高的攻擊（主攻目標加權） |
| Supply | 依價值排序餵養；用規則提供的共同口糧分組一次支付多個單位 |
| 任何時候有屬於自己的待決 | 由 `respondToDecision` 回答 |

沒有正分行動時才 `ADVANCE_SEQUENCE`，並在 trace 寫明理由。

### 目標分配（Movement segment 建立，存在當步驟的 `BotPhaseMemory`）

每次決策重新分析位置；主攻與任務分配於當 Movement segment 首次需要時建立，後續沿用當步驟記憶。每個單位得到一個任務：`CAPTURE`、`GARRISON`、`ASSAULT`、`HUNT`、`RESUPPLY` 或 `FRONT`。

- **分差價值**：取得中立目標點只讓己方 +VP；取得敵方持有的點同時讓己方 +VP、敵方 −VP，因此價值加倍。保護已持有的點同理。
  Trace 中把它標為 score-margin gain，不是實際取得的 VP。
- **敵方戰力估計**：看得到的單位用印刷戰力，並依公開狀態套用規則折損：DG（×0.5）、Strat Mode（×0.5）與斷補 `status:out-of-supply`（×0.5）；不可移動單位（MA 0）的威脅半徑限 1 格，DG 單位的威脅半徑減半（v92）。疊在頂部之下看不到的 counter，每個以對方公開戰鬥序列的平均值計
  （地面單位的全戰力總和 ÷ 全部 counter 數，飛機與設施除外）；頂部不是戰鬥單位的 stack 底下沒有戰鬥單位（投影一定把戰鬥
  單位放在頂部），隱藏 counter 不加戰力（v75）。
- **先留守軍**：已持有的點先保留至少一個現有守軍；對手仍有後續回合時，繼續保留直到戰力達估計威脅的 0.5 倍或無人可留，再分配剩下的部隊。空點或受威脅的點補防權重較高。
  唯一守軍不會被派去追擊。己方持有但沒有戰鬥單位、且受威脅的點，在主攻選兵之前先保留一個本回合到得了（距離 ≤ MA）的
  最弱機動單位回防（v75）。
- **不能移動的單位**（MA 0：駐軍、部分工兵）只佔自己所在格的任務名額，不佔別處的守點或奪點名額（v75）。
- **主攻**：選有敵軍守備的目標點，12 格內可集結的兵力須達守軍估計的 2.5 倍（v75 前為 8 格）；派最近的單位（最多 6 個）
  組成攻擊群，接近時轉 Combat Mode、在目標旁集結。HQ 與卡車跟隨主攻。**攻擊戰的守方不組主攻**，不反攻攻方持有的
  目標點（v85，權宜做法；應只在有優勢時反攻，見 `bot-defender-counterattack`）。攻擊戰的攻方不用這裡的選法，改用下面的戰區配置。
- **戰區配置（v86；v92 修正順序與保護）**：攻擊戰的攻方（權重 `theaterAllocation` 預設 1；設為 0 時照 v85 下）在每個 Movement 步驟以戰區配置（`src/ai/policies/theater.ts`）決定主攻與奪點：以本步驟與下一步驟的可達範圍（`projectedReach`，以移動時的模式計算；這一步不能移動又沒有燃料可付的單位留在原地）、`attackStrength` 的規則戰力與地形線型、估計的敵軍戰力、雙方最高 AR（看不到的守方以 2 計）與凍結的奪點機率模型，把非守點單位分給未持有目標，最大化點數乘以奪點機率（下一步驟才能到位的組再乘依 Game Turn 凍結的折扣）；乘上折扣後低於門檻（0.25）的組在分配 HQ、卡車與集結者前即濾除（v92）；每個留下組員在攻擊的那一步都要有補給：trace、可吃的現有 SP、配置指派的 HQ 投送，或配置指派的卡車這一步卸下的 SP（卸貨點可在 trace 外）；卡車依容量（每個 Transport Point 4T）、補給堆存量與 MA 計算，一組可用多輛，這一步跑救援的卡車不列入。被指派的 HQ 走向指定格；一個單位（集結者：下一步驟的組的成員，或沒被用到的單位）先停在卸貨點，被指派的卡車接著移動、移動當下選補給堆裝貨、送到卸貨點，然後其他戰鬥單位才移動；鐵路在計畫算入的裝貨格只留下被指派空車要裝的量；組員可離開 trace 到有 SP 可吃的攻擊位置，由卡車供應的組的成員可到卸下的 SP 供得到的任何格子。戰區組目標與集結者不受 `RESUPPLY` 覆寫，且 `BARRAGE` 與 `COMBAT` 段的主攻目標與戰區配置一致（v92）。有守軍的組依期望 VP 依序成為主攻（沒被指派的 HQ 與卡車跟隨第一個主攻的領頭格），空目標的單位目標設為 CAPTURE，剩下的主攻名額沿用多回合的主攻選擇。設計與量測見[戰區補給配置](theater-supply-plan.md#策略上層)。
- **清除與追擊**：己方單位 5 格內戰力 ≤ 2 的敵方 stack（多為目標點駐軍，它的 ZOC 切斷 trace）列為清除目標；
  深入己方補給區或貼近己方目標點、HQ、補給堆的敵軍列為追擊目標。
- **撤回補給**：不在自己 trace 內、附近也沒有 SP 的戰鬥單位，除最後兩回合外撤回補給範圍；守著目標點的唯一單位在
  卡車可送補時留在原地。
- **最後一回合**：所有閒置單位改去奪取最近的未持有目標點，或守住最近的已持有點。

### 移動評分

每個（單位, 目的地）有分項分數；主要分項：

- **任務進度**：每格接近量 × 權重。目標點任務（CAPTURE／GARRISON／ASSAULT）用 15，其他任務用 10；CAPTURE／ASSAULT
  再乘上「目標 VP ÷ 地圖目標點平均 VP」（v66）。
- **當下可取得的 VP 優先**：能在目的地佔下目標點的移動先比 VP，再比其他分數（v17）。路過不停留只算 25%；
  最後一位玩家的最後一次移動沒有後續敵方回合，路過也算全額，並取消守點與離點的分項（v59）。
- **威脅**：一般以 4 格內敵方戰力估計。已持有的目標點另外加上可見敵軍沿公開道路、地形與目前天氣在下一次（若己方先動，
  則兩次）移動內可能到達的強度（規則投影的 `objectiveRaidThreats`）；不讀敵方燃料、隱藏單位或移動紀錄，
  未知的燃料與架橋採樂觀估計。
- **補給**：離開 trace −60；目的地 2 格內有可分配的 SP 時減為 −10；只靠 HQ 投送的格子 −8。
- **其他**：同格擁擠、砲兵需在 3 格內與戰鬥單位同格（否則 −40）、HQ 與砲兵暴露、卡車與後方單位暴露、Strat Mode 距敵距離。
- HQ 先移動，因為它的投送範圍決定其他單位哪裡有補給。急需的送補先於一般部隊移動。
- **HQ 的補給鏈**（heuristic@79，OCS 的 rail → HQ → 投送）：
  - 不離開鐵路的取用範圍（使用者決定：HQ 的核心目的就是提供補給）：目的地既沒有補給堆能供應它（自己的投送不算，12.3b），
    也不在任何車站的取用範圍（5 Truck MP 加相鄰格，12.3a、12.3c，規則層 `queryDrawReach`）內時 −80。車站是鐵路上的
    村鎮城市與站著 Combat Mode HQ 的鐵路格，離敵 3 格以上且在 trace 內；鐵路在 HQ 之後才動，把 SP 送到這些車站，HQ 就能取用。
    HQ 不必站在鐵路上。
  - 分區：每個 HQ 每多投送到一點前線戰力（離敵 6 格內、HQ 以外的戰鬥單位，投送距離取印刷射程的 3/4 格、至少 3 格）+1，
    但不算同一步驟中先移動的 HQ 已投送到的單位，所以各 HQ 分開照顧不同部隊，而不是都跟著同一點；不在取用範圍時只算一半。
  - 已經站在離敵 3 格以上鐵路格上、部隊在 6 格內的 HQ 開始移動時改為（或維持）Combat Mode 不動，該格成為車站（13.8c）。


### 後勤

- **卡車**（heuristic@78）：每輛卡車在 Movement Segment 內循環「取貨 → 送達 → 回程」，動作連續執行（6.1g），
  直到 MP 用完。
  - 取貨：前往離敵 5 格以上、非前線／未連通 trace 的目標點（v96 起，位於後方且在己方 trace 內的非 `-stock-` 目標點多餘 SP 可由卡車／鐵路／海運前送，不再凍結在後方鐵路城鎮目標點）、不是駐軍存量、本步驟沒有卸下或由鐵路／海運新運達 SP（12.2a，`notes.railedTo`，v93）的後方補給堆，
    依空車里程加載貨里程、扣掉依該車實際容量（每個 Transport Point 4T，v92）計算的載量估價；其他卡車已預約的 Token 不算（無法裝貨時即釋放預約，v93）。到達後從格內每個可裝的堆裝滿；
    部分載貨的卡車停在後方堆時先補滿。當步驟到不了取貨點（或到了沒有裝貨的 5 MP）的卡車放棄預約，留給到得了的卡車。
  - 只在有比所在格更靠近部隊中心的卸貨點時才裝貨：沒有可送的地方時，裝了也只能在原地卸下。
  - 送達：卸貨點要有己方戰鬥單位或補給堆（13.2f）、離敵 3 格以上、在己方 trace 範圍內（卡車不跑到補給線外被切斷）。
    以規則層的移動範圍與剩餘 MP 判斷能否到達並留下卸貨的 MP（印刷 MA 的 10%），選最靠近部隊中心
    （主攻的 lead，否則部隊重心）的點。最佳點到不了時，若到得了的點比所在格靠近中心至少 4 格就先卸在那裡（接力）；
    否則載貨朝最佳點前進並結束。
  - 回程：卸貨後用剩下的 MP 前往下一個取貨點，到得了就再裝一車，下一回合從補給堆出發。
  - 被切斷的單位群（戰力 ≥ 6）仍優先由每個目標指派最多 1 輛專用救援卡車（已載貨優先，其次最近）在 `order = -1` 送補（v93 修正：不把其餘非戰區卡車一併提前、不於 HQ 移動與鐵路前快取 `dryHqs`）；專用救援空車只裝 2T 送去並優先停在可卸貨格（13.2f），其餘卡車留在 `order = 3` 滿載運補。
  - **補缺口**（heuristic@79）：卡車最後移動。想移動、需要燃料（12.5a）卻沒有任何合法加油方式的戰鬥單位記為「受困」；
    沒有補給堆供應的 HQ 記為「乾 HQ」，價值是它能投送到的前線戰力。送貨中心改為受困戰力加乾 HQ 價值最大、3 格內有安全卸貨點的
    位置，卸在那裡後附近的受困單位與取用範圍內的乾 HQ 視為已補；都沒有時才送往主攻 lead 或部隊重心。
  - 狀態以每輛卡車一個「取貨／送達／救援／結束」的階段表示（`TruckLeg`），每個動作明確轉到下一個階段。
  - heuristic@75 及更早：每輛卡車每步驟最多裝一次、移動後只能卸貨、卸貨後不再移動，到不了卸貨點的卡車載貨停住，
    入場格的 SP 逐回合累積（[量測](evaluation.md#攻方運補-gate)）。
- **鐵路**（heuristic@12）：用 Rail Cap 把後方車站的 SP 與遠方單位送到離敵 3 格以上、最靠前線的車站，收益大的先送。
  heuristic@79：鐵路與海運等所有 HQ 動完才動（HQ 的 Combat Mode 先讓鐵路格成為車站）；卸到 HQ 取用範圍（`drawReach`）內、
  而出發地不在範圍內的 SP 每 SP 加 10 格的價值，即使朝前線不到 3 格也送。
- **新到的 SP 先放鐵路**（heuristic@79）：增援階段新到的 SP 優先放在有鐵路的入場格，當回合就能上火車（13.6b）；
  其他入場格只能由卡車從地圖邊緣拉。v78 攻方地圖上約 32 SP 中只有約 7 SP 在能上火車的格子。
- **海運**：Box 中等待的先上岸（戰鬥單位先於 SP），再把遠離前線港口的貨物移到較近的港口。
- **Hedgehog**（heuristic@10）：所有單位移動後，留在敵軍附近的單位築 hedgehog：先已持有的目標點，再其他鄰接敵軍的格；
  補給堆扣掉一級的 8T 後仍須保留儲備，且不破壞口糧承諾。v95 起只在之後還有敵方玩家回合、能到達該格的敵軍戰力（`threatAt`）
  至少是格內己方戰力的 2 倍（`hedgehogThreatRatio`），且能送到該格的 SP（`feedCoverage`）扣掉 8T 後仍有 8T（`hedgehogLocalReserve`）時才築。
- **空軍**：在所有合法的空中砲擊階段派 Air Barrage 打己方單位相鄰或主攻目標且尚未 DG 的戰鬥單位（v92），並在 Refit Phase refit；其他任務與空中待決見「已知缺口」。
- **設施砲擊**：砲兵把港口、機場與戰鬥單位的收益放在一起比較。設施使用獨立的 Facility Table 預測，規則見
  [artillery.md](../rule-engine/artillery.md)。

### 補給保護

補給預判由規則層計算（[architecture.md](architecture.md)）。保護的是目前位置與存量下的供補，不保證敵方之後不切斷路線，
也不預支未來到達的補給。

| 行動 | 限制 |
|---|---|
| 一般移動、切模式 | 不讓任何目前有 trace 的己方單位失去 trace，也不減少任何既有 SP 消費者的口糧（含卡車載運的影響）；沒有安全選項就留在原地 |
| 可選補給支出（燃料、hedgehog） | 支出後共同口糧計畫仍能履行既有承諾；強制的內部存量恢復先扣，且沒有 trace 的單位靠強制恢復達到的內部存量等級不能因支出而下降（`supply.recoveryLoweredUnits`）：否則它既不能恢復也不在口糧計畫中，Supply 時受 attrition（12.10e、12.6c；[錯誤清單 E2](policy-errors.md)） |
| 設施砲擊 | 第一位玩家回合的 Reaction 中，非主動方尚有同回合的 Supply，宣告與每次實際付款都保留共同口糧承諾；改選安全的合法補給來源，沒有安全路徑就不射擊。Combat、Exploitation 與第二位玩家回合的 Reaction 不重複預留已結束的當回合 Supply |
| 一般戰後前進 | 第一個進入敵方格的單位也檢查共同口糧與 trace（v91：攻擊戰的攻方前進進入剛打空的對方目標格時不要求下一份口糧，其他單位的 trace 與口糧仍不能受損）；奪點時選有補給的最強單位；補強已奪下且受威脅的點時只用不造成任何 trace／口糧損失，且自己仍有 trace、有共同口糧或在最後一回合的單位（v92） |
| Overrun | 以清空目標且進攻者存活為條件預判，計入宣告成本與內部存量消耗；不預支隨機俘獲的 SP |
| 最後一次補給階段之後 | 不為不存在的下一頓預留口糧，其他 trace 保護照常 |
| 撤退 | 依序比較：撤退後新增的己方超疊格數（`stacking.retreatOverstackedHexes`，4.8a：segment 結束時超過 10 RE 的格要由擁有者消滅單位）、必受損失、無口糧單位數、trace 中斷數，再比敵方威脅；所有共同撤退格都會超疊而規則提供 `split` 時，改為各單位分別撤退（9.12c，v95） |

- **共同口糧**：每個單位只由一個可達來源支付，同來源的 RE 合計後進位；Supply 階段送出群組 `CHECK_SUPPLY`。
  不足時依 HQ、戰鬥單位、其他的優先序。分配搜尋上限 50,000 個節點，超過時回報未知而不是無解。
- 下一次友方 Supply 的預判會清除已付的補給、已恢復的內部存量、空投豁免與已結束戰鬥的暫存承諾。

### 戰鬥與砲擊

- 以公開 Combat Table 計算 2d6 的結果分布，並以解析方式納入 OCS 9.8 Surprise（Regular 10+／5−、Overrun 9+／6−、Hedgehog −1 Surprise DRM 與 1d6 欄位偏移分布，v92）；攻擊門檻權重 4，Overrun 門檻是一般攻擊的兩倍。除最後一回合搶目標點外不打 1:1 以下或 Close／Very Close／Extremely Close 第 3 欄以下（v92）。
- **攻擊子集合（`combatSubsets`，v92；v93 修正資格與相鄰）**：`DECLARE_COMBAT` 候選預先濾除已攻擊、Exploitation 階段非 Exploit／未釋出預備隊與無法跨河邊／禁入地形的相鄰單位，除全相鄰單位外另提供僅可付費單位、排除孤立守點單位、依效率排序之前綴（1–4 個）與相鄰 1–2 格（9.13bC）保留 Exploitation 資格之群組；僅由新策略透過 `CandidateRequest.combatSubsets` 啟用，不影響凍結基準對手。
- **從持有點出擊的風險**（v75）：攻擊者站在己方持有的目標點上、且留下的戰力低於該點威脅 × holdRatio，而敵方之後還有
  回合時，扣分「攻擊者損失或 option 的期望值（上限 1）× 該點分差 VP × 25 × 0.25 × 出擊戰力占比」。
- **地面砲擊（`barrageGroupsByCost: 1`，v92 預設；v93 修正效能與 `[1/2]`）**：對戰鬥單位按每個可支付的砲擊表價位，提供結果欄位最高的合法砲組（同價同欄優先較少砲兵；設施砲擊在價位分組查詢時亦保留單砲子集）。目標可見地面戰鬥單位均已 DG 時不再重複計入 DG 收益。`forecastBarrage` 依 OCS 10.0c 區分 `[1/2]`（有正確觀測且非 L3+ 壕溝計 `0.5` 步，否則 `0` 步，v93）。改以期望值 `barrageCombatGain` 評估跟攻增益：`P(DG) × combatGain + E[steps] × 10 − costT × 2.5`（門檻 2）；`barrageFollowUp` 僅掃描該目標格並於 `(actorId, targetHexId)` 快取，消除 200 候選截斷與重複全圖計算（v93）。空中砲擊只打主攻目標或己方單位相鄰且未 DG 的敵軍；每格每階段仍只能受一次砲擊（10.0e）。
- **模式與燃料保護（v93；v96、v97 擴充）**：戰鬥單位於接近敵軍（≤ `stratSafeDistance + 2`）或接近目標（< `stratModeTargetDistance`）時主動由 `STRAT` 切回 `MOVE`，避免在距敵 4 格永久死鎖；v96 起機動／履帶單位在 `MOVE` 道路可達範圍內（距敵 ≤ `moveMa × 2` 或距目標 ≤ `moveMa × 1.5`）改用全防禦戰力的 `MOVE` 而非 0 防禦的 `STRAT`（5.8b）；v97 起未加油的「Leg Combat／Truck Move」雙面戰鬥單位保持或切回免費的 Leg `COMBAT` 面（不誤翻至無法移動的 Truck 面，`theater.ts` 同步以 `canMoveInMode` 判斷可動性，且 `STRAT` 中繼格距敵條件對齊 `stratSafeDistance = 3`）。單位（含戰鬥模式 `MA = 0` HQ）僅在目前面 `movement > 0` 時支付移動燃料；v96 規則查詢 `fuelOptions` 排除 `negationLocked`／本階段已完動／本回合築壕單位，v97 依 `FORMATION` 覆蓋單位數排序來源補給堆使預覽與預設來源一致，並移除 `chooseFuel` 過期的整段 `notes.wouldMove` 快取；Exploitation 跳過無法移動的單位（HQ 僅於共付能省 SP 時才付），且 `bestProjected` 濾除會被 `preservesFriendlySupply` 拒絕的離 trace 終點。
- **燃料只為會移動的單位付，並依使用者計價（v95）**：付燃料前先以 `projectedReach`（假設已加油）和移動評分找最佳終點，沒有任何終點的分數高於原地不動就不付。計費方式依實際受益單位計價（12.5c）：Formation／HQ Method 每次 1 SP（4T），只有它涵蓋的單位中（`fuelPreview` 的 `fueledPieceIds`）本階段會移動的數目 × 1T 不低於 4T 時才採用，否則付 Single-Unit 的 1T；同價時仍優先 Formation、HQ（燃料可用到本方 Clean Up）。
- **零後悔 Combat Mode（v95）**：戰鬥單位將以 Move Mode 移動、而 Move Mode 的最佳終點鄰接敵軍時，若 Combat Mode 也到得了同一格就先改為 Combat Mode（5.4：換模式免費；4.4b：只有 Combat Mode 有 ZOC；Combat 面戰力較高）。
- **內部存量的成本（v95；v97 修正重複計費）**：攻擊與 Overrun 評分對使用內部存量（12.10）的攻擊者不重複扣 dump 消耗，僅於之後尚有己方 Supply Phase（`turnsLeft > 0`）時依 12.10e 計入恢復成本 `2T × combatSupply`（最後一回合為 `0T`）。
- **砲兵 Combat／Move 模式控制（v92）**：採用零後悔 `artilleryUnitMode` 比較 `projectedReach(..., 'COMBAT')` 與 `projectedReach(..., 'MOVE')` 的最佳目的地評分：僅當 Combat 面最佳格不輸 Move 面超過 2 分且落在安全護衛射界內時轉／維持 `COMBAT`（取得約 2 倍砲擊戰力，且已在目標射界內原地展開時略過不必要的燃料支出），否則轉／維持 `MOVE`（保留 14 MP 機動跟上戰線）。護衛射界格另計 `support-effort (+4)`／`support-attack (+2)`。

設施砲擊逐一計算 Facility Table 的六個等機率結果，再扣除實際供補成本。港口收益包括四次損壞上限與取整後的
容量減少，乘上剩餘敵方海運回合；只有情境宣告為 Supply Source 的港口，跨過 4T 門檻才另計斷補收益。
機場收益包括最低 Level 1 以上可失去的 refit 容量，以及目前看得到的敵機之獨立檢定期望步損。
沒有後續敵方回合就不計容量收益。Air Strip 不計等級損失，隱藏 counter 不當作飛機，敵方 SP 餘額與未來骰值不參與評分。

`findBarragePaymentPlan` 重用實際付款選項與預留邏輯，搜尋完整的合法路徑。它只試扣己方資源，不結算目標、不擲骰。
失敗預留狀態會快取；已破壞共同口糧承諾的分支不再往下搜尋。宣告可行後，待決付款仍使用相同檢查選安全來源。
戰鬥單位砲擊沿用上游策略的結果預測與補給評分。設施砲擊的補給分項仍按實際全額成本計算，不宣稱一般策略強度提升。

### 重建與增援

- **重建**：每個合法重建位置比較：受威脅且守備不足的己方 VP 點優先，其次是補齊 formation 唯一的 HQ、可移動單位、
  印刷戰力的增量。已消滅的固定單位只在己方 VP 點或原位置重建；重建後無法由補給支付的固定單位會被移除（v19）。
  13.5d 成對列由規則計價。
- **補充與重建準備（v96 擴充）**：剩餘 ≥ 1 回合時，`REPLACEMENT` 單位以 `order = 2.5` 主動移動或乘鐵路靠近安全的 Combat Mode HQ（距離 ≤ 2、避開敵方 ZOC）。Move Mode 的 HQ 旁 2 格內有未用 Repl 且有可重建的機動單位或同格減員單位、且剩餘 > 3 回合或距前線 ≤ 8 格（v96）時，於移動前／後切回 Combat Mode 以便下回合重建（不破壞任何 trace）。
- **增援**：Combat／HQ／Artillery 優先放在自己有 trace 的入場格，再比距離目標與威脅；Repl 優先放在 `COMBAT` 模式 HQ 2 格內（v97，`reinforcementHexes` 同時排除水域格）。

### 待決回應（`src/ai/decisions.ts`）

| 待決 | 選擇 |
|---|---|
| FIRST_PLAYER | 最後一回合、或 VP 落後時（遭遇戰任何回合；攻擊戰只在倒數第二回合）選後手；其他選先手 |
| SUPPLY_SOURCE | 能付全額的最滿補給堆；沒有補給堆時用內部存量 |
| DEFENDER_LEAD／DEFENDER_TERRAIN | `DEFENDER_LEAD` 選對攻方 DRM 最低者（解析 `−`、`-`、`+`）；`DEFENDER_TERRAIN` 依 OCS 9.7a Combat Table 欄位索引選最低欄位（同欄再比原始賠率，v93） |
| STEP_LOSS／ATTRITION_LOSS／OVERSTACK_ELIMINATION | 價值最低的單位 |
| OPTION_SPLIT | 守目標點時僅在 `retreat === 0` 且吸收損失後仍有 step 存活（`combat.optionStepsLeft > 0`，v93）時少退優先，否則退卻保步；身為攻擊方而目標旁有己方持有、有戰鬥單位在上的目標點，且敵方之後還有回合時同理；攻擊戰的攻方（v88）與遭遇戰兩方（v91）攻擊對方持有的目標點、守方的損失加 option 不少於守方單位數、攻擊單位吸收後仍有 step 時，全以 step 損失吸收以保留前進資格；其他時候少損失優先 |
| RETREAT_HEX | 見「補給保護」的撤退順序（v95：先避免超疊，必要時 `split`） |
| DISPLACEMENT_HEX | 敵方威脅最低的格 |
| ADVANCE_HEX | 見「補給保護」；對手仍有後續回合時不讓持有點的唯一守軍前進，但在最後玩家回合（無後續敵方回合）或無其他可進駐者且目標格 VP 嚴格高於原守點時允許前進奪點（v96）；僅當移動者原本在 trace 內時才將 `advanceTraceLost === 1 && !advanceMoverHasTrace` 視為僅移動者自身離 trace（v97）；非目標點只在威脅 < 8 時前進 |
| BREAKDOWN_ABSORPTION | 每 step 價值最高的單位 |
| 空中待決與其他 | 第一個合法選項，trace 標 `first-option` |

## 決策

### 採用

- 以重播研究改策略，不以權重自我對戰調參（使用者決定）：四代訓練都沒有顯著改善，勝負差異落在雜訊內，
  而重播顯示輸的原因是結構性的（空目標點、斷補）。
- 先修電腦自己破壞補給的行為，再改進攻（使用者決定）。補給保護一律用規則層的真實預判，並以實際 reducer 核對。
- 目標點以分差計價（v61）；目標點任務的進度依目標 VP 加權（v66）。
- 隱藏 counter 以對方公開戰鬥序列估值（v75）：舊估計把每個隱藏 counter 當成一個平均可見戰鬥單位，但隱藏的多半是補給堆、
  卡車、HQ、砲兵與補充。對 10,214 個有隱藏 counter 的 stack 與真實戰力比較：舊估計平均高估 11.8、平均誤差 14.2，
  新估計平均低估 0.7、平均誤差 5.0。高估讓攻擊方在有守軍的目標點前兩格停下、主攻從第 3 回合起不再成立。
- 主攻集結範圍 12 格（v75）：目標點常在敵軍防線後 10–20 格，8 格內湊不出攻擊群，單位只能各自前進。
- 卡車循環運補（v78）：v75 的卡車卸貨後不再移動，入場格的 SP 逐回合累積，攻方的補給短缺來自電腦而不是運輸能力。
  v78 未達 VP 升級門檻，由使用者破例升級，理由見 [evaluation.md 決策](evaluation.md#決策)。
- 補給鏈 rail → HQ → 投送（v79）：v78 的 SP 多半不在能上火車的格子、HQ 都跟著同一點，攻方約四分之一需要燃料的單位加不到油。
  HQ 不必站在鐵路上，但不能離開車站的取用範圍（使用者：HQ 的核心目的就是提供補給）；取用範圍用規則層的 `queryDrawReach`，
  不用格數估計（2 格估計只把無法加油降到每局 16.4，規則的 5 Truck MP 降到 5.9）。v79 未跑獨立批，由使用者決定直接升級。

- 攻擊戰的守方不反攻（v85，使用者決定直接升級，未跑獨立批）：v79 的守方不分有無優勢都反攻，[局面接續測試](../quality/evidence/ai-defender-assault-continuation-2026-10-18/README.md)
  中拿掉反攻，守方每局少損失 2.5 ± 0.7 step、VP 差 +1.9 ± 0.9；代價是攻方斷補的單位變少。這是權宜做法，只在有優勢時反攻是
  `bot-defender-counterattack`。v85 同時帶有對港口與機場的砲擊（`7990052`，沒有 VP 對戰量測）。v81–v83 的分角色主攻規劃已刪除
  （理由見下表；刪除後的 v84 對凍結 v79 的每一對兩局終局 hash 都相同）。[升級證據](../quality/evidence/ai-defender-no-effort-v85-promotion-2026-10-18/README.md)
- 攻擊戰的攻方以戰區配置規劃（v86，使用者決定例外升級，2026-11-13；只用西歐攻擊戰的事先登記觀測，未跑升級流程的獨立批，
  兩個攻方補給 gate 未通過，理由見 [evaluation.md 決策](evaluation.md#決策)）：
  把單位、HQ 位置與卡車載運的 SP 一起分給目標，攻擊位置必須在該組攻擊的那一步有補給。80 局西歐攻擊戰對 v85，VP 每對
  +2.70 [+1.15, +4.25]，攻方前 3 回合多取得目標 VP 3.70 [2.31, 5.09]，attrition 與終局斷補單位沒有增加
  （[觀測](../quality/evidence/ai-theater-untraced-games-2026-11-13/README.md)）。遭遇戰與攻擊戰的守方不受影響；東歐攻擊戰只做過
  正確性檢查（[升級紀錄](../quality/evidence/ai-theater-v86-promotion-2026-11-13/README.md)）。前線取用不到的 SP 仍比 v85 多
  （[補給 gate 與鐵路修正](../quality/evidence/ai-theater-supply-gates-2026-11-13/README.md)）。
- 攻擊戰的五項（v88，使用者決定例外升級，2026-11-17）：攻方在 option 中保留前進資格、守方斷補、入場修正與 HQ 接力、攻方的非組單位
  貼近目標。量測與例外的內容見下一節。
- Exploitation 階段的戰區配置不計卡車與 HQ 的移動（v89，使用者決定直接修正，2026-11-17：「這樣明確的bug可以直接修正」，沒有跑升級流程）：
  heuristic@88 在 Exploitation 仍安排卡車運補與集結者，但卡車在那個階段不能移動（11.0a），集結者走到沒有補給的卸貨點。內容見下一節末段。
- 離開 trace 走到攻擊位置的單位，以移動後的狀態確認吃得到 SP（v90，直接修正）：v89 以前用移動前的補給查詢判斷，單位離開原格後
  經過原格的補給路徑可能被敵方 ZOC 切斷。規則查詢提供 `supply.relocationMoverRation`（移動後移動者吃得到的口糧）；集結者的卸貨點
  仍例外（SP 稍後才由卡車送到）。把 heuristic@88 獨立批的 10 個局面重下該移動段，段末無補給由 1 次降為 0；回歸測試在
  `tests/ai/exploitation-logistics.test.ts`（2800337）。
- 兩項事件型改動（v91，使用者決定直接採用，2026-11-18）：攻擊戰攻方沒有下一份口糧也進駐剛打空的目標格（`advanceUnfunded`），
  遭遇戰兩方在 option 中保留前進資格（`meetingOptionAdvance`）。內容見下一節末段。
- 結構性缺陷修正、期望值地面砲擊與零後悔砲兵模式控制（v92，使用者決定直接升級，2026-11-19：「Promote arty-v3」）：修復 10 項 AI／查詢缺陷（OCS 9.8 Surprise、敵方 DG／Strat／OOS 折損與不可動單位威脅半徑、攻擊子集合 `combatSubsets`、戰區配置 `minProbability` 先濾除後分配後勤、解除 `incomingRe` 重複計算與 `reOf` 預設、`RESUPPLY` 不覆寫戰區目標／集結者、`BARRAGE`/`COMBAT` 主攻對齊、`pickupFor` 實際卡車容量、`planCuts` 留強與 `railStep`/`moveBudget` 預算、全合法階段空中砲擊、`columnIndex < 3` 防呆與 `ADVANCE_HEX` `reinforce-vp` 條件），預設開啟 `barrageGroupsByCost: 1` 搭配 `barrageCombatGain` 期望值評分，並加入零後悔 `artilleryUnitMode`。40 局配對對戰凍結 `heuristic@91`：VP 每對 +1.45 ± 0.99（攻擊戰 +2.40 ± 1.10、遭遇戰 +0.50 ± 1.66，四格全正）、Kill − Loss +4.55 ± 2.02（t = 2.25，K/D 1.23 對 0.81）、Supply +0.03 ± 0.28（[證據](../quality/evidence/ai-v92-bugfix-artillery-2026-11-19/README.md)）。
- Tier 1 缺陷修正與 BARRAGE 效能／正確性修正（v93，使用者決定直接升級，2026-11-20：「先promote目前的fix」）：修正 7 項 Tier 1 高頻缺陷（戰鬥模式 `MA = 0` HQ 不再付燃料、`DEFENDER_TERRAIN` 改比 Combat Table 欄位索引、`STRAT` 接近敵軍／目標主動切回 `MOVE`、`OPTION_SPLIT` 守點前確認 `optionStepsLeft > 0`、`pickupFor`/`seaStep` 落實 12.2a 與釋放失敗預約、孤立駐軍改為專用救援卡車避免綁架全隊卡車與提前快取 `dryHqs`、規則層 `RESOLVING` 期間 `availableTokens` 停止重複扣除戰鬥補給）以及 5 項 BARRAGE 與戰鬥候選修正（移除 `combat.ts` `reserveInto` 造成之 `traceScopeCache` 失效與 $O(N^2)$ 重算、`barrageFollowUp` 改為單目標掃描消除 200 候選截斷並將最慢決策由 11.3 秒降至 42–179 ms、`combatCandidatesFor` 濾除無資格鄰接單位與檢查 2 格相鄰、`forecastBarrage` 依 10.0c 計算 `[1/2]`、`DECLARE_AIR_MISSION` 預覽改用 `airLaunchHex`）。40 局配對對戰凍結 `heuristic@92`：VP 每對 +1.10 ± 0.90（攻擊戰 +1.30、遭遇戰 +0.90）、Kill − Loss +1.93 ± 1.72、Supply +0.28 ± 0.35（[證據](../quality/evidence/ai-v93-tier1-barrage-2026-11-20/README.md)）。
- 錯誤動作統計的五項修正（v95，使用者決定升級，2026-11-22：「promote, commit and push」；40 局開發批，未跑事先登記的獨立批）：v94 自我對戰 40 局的重播統計找到撤退進入友軍堆疊而超疊（20 局消滅 23 個整單位）、燃料付費方式不看成本與付了不動（約 40% 的燃料）、攻方刺蝟陣地幾乎都不會被攻擊（攻方 SP 支出的 22%）、Combat Mode 到得了卻以 Move Mode 貼敵、內部存量當成免費。修正見「補給保護」「後勤」與「戰鬥與砲擊」各節的 v95 標記。40 局配對對戰凍結 `heuristic@94`：VP 每對 +1.15 ± 0.81（攻擊戰 +1.80 ± 1.20、遭遇戰 +0.50 ± 1.11）、Kill − Loss +2.12 ± 1.43（攻擊戰 +4.15 ± 1.45）、Supply −0.05 ± 0.43；攻方每局燃料 201T → 134T、刺蝟陣地 74T → 19T、超疊消滅 0.7 → 0（[證據](../quality/evidence/ai-v95-census-fixes-2026-11-20/README.md)）。
- 五項結構性缺陷修正（v96，使用者決定直接升級，2026-11-23：「撤銷 Batch 2，以 Batch 1 v2 為準升級」；40 局開發批，未跑事先登記的獨立批）：以 `heuristic@95` 40 局重播診斷找出並修正五項結構性 bug——（1）殘餘燃料浪費（`fuelOptions` 排除 `negationLocked`／已完動／築壕單位、Exploitation 跳過不可動單位、共付不含自己須 `saving >= 0`、`bestProjected` 過濾會被拒絕的離 trace 格）；（2）後方目標點 SP 黑洞（後方且在己方 trace 內的非 `-stock-` 目標點多餘 SP 開放卡車／鐵路／海運前送）；（3）`REPLACEMENT` 永遠不動（`order = 2.5` 移動與鐵路靠近 HQ，並將 HQ 重建準備放寬至 `turnsLeft > 3 || distToFront <= 8`）；（4）機動／履帶單位在 `MOVE` 道路可達範圍內誤進 0 防禦 `STRAT` 模式遭殲滅；（5）`ADVANCE_HEX` 最後玩家回合或無其他進駐者可換取更高 VP 時放行唯一守軍進駐敵方目標點。40 局配對對戰凍結 `heuristic@95`：VP 每對 +1.60 ± 0.94（t = +1.69；攻擊戰 +1.40 ± 0.73［t = +1.91］、遭遇戰 +1.80 ± 1.79）、Kill − Loss +2.13 ± 1.69（K/D 1.12 對 0.89）、Supply +0.20；`attacked-in-STRAT` −96%、`end-rear-obj-sp` −89%、`exploit-hq-fuel` −100%、`fuel-avoidable-total` −58%、`rebuild-steps` +50%（[證據](../quality/evidence/ai-v96-census-fixes-2026-11-23/README.md)）。
- 九項逐一實測驗證的 bug 修正（v97，使用者決定直接升級，2026-11-23；12 項逐一單項對戰篩選保留 9 項、剔除 3 項，另跑 40 局合併確認批，未跑事先登記的獨立批）：（1）`reinforcementStep` 優先將到達補充置於 `COMBAT` 模式 HQ 2 格內且 `lifecycle.ts` 排除水域格；（2）`bestCombat` 取消內部存量攻擊者重複計入 dump 消耗（僅計 12.10e 恢復 `2T`，最後回合 `0T`）；（3）未加油的 Leg Combat／Truck Move 雙面戰鬥單位保持／切回免費 Leg `COMBAT` 面並於 `theater.ts` 以 `canMoveInMode` 判定可動性；（4）`RELIEF` 卸貨點改驗 `actions.drawReach(...).has(...)` 取代直線距離 `<= 2`；（5）`theater.ts` `STRAT` 中繼格舊硬編碼 `distance > 5` 對齊 `stratSafeDistance = 3`；（6）`chooseFuel` 移除過期整段 `notes.wouldMove` 快取；（7）`ADVANCE_HEX` 僅在移動者原於 trace 內時才將 `advanceTraceLost === 1 && !advanceMoverHasTrace` 視為僅移動者自身離 trace；（8）規則查詢 `queryHqThrow` 在 HQ 異地移動時改用 Move 面投送距離（OCS 5.4）；（9）規則查詢 `fuelOptions` 依 `FORMATION` 覆蓋單位數排序 `sources`。40 局合併確認批（種子 `9970000–9970309`）對凍結 `heuristic@96`：W-L-D 21-18-1、VP +0.20 ± 0.52（攻擊戰 +0.00、遭遇戰 +0.40）、Kill − Loss +1.07 ± 0.91（四組全正，K/D 1.063，攻擊戰 +1.65 ± 0.91［t = +1.82］）、Supply +0.05 ± 0.51（終局斷補 46 對 48），40 局補給與前進稽核皆 0 違例（[證據](../quality/evidence/ai-v97-bugfixes-2026-11-23/README.md)）。

### heuristic@88 採用的五項（攻擊戰）

heuristic@88 = heuristic@86 加下列五個權重的預設值（使用者決定例外升級，2026-11-17：「先升級88」）。五項都只在攻擊戰生效，
遭遇戰與 heuristic@86 逐局相同（開發批 8 對每對兩局終局 hash 相同）。獨立批 160 局（80 個攻擊戰對）對凍結 v86：VP 每對
+2.04 [+1.10, +2.98]（西歐 +2.65、東歐 +1.43），Kill − Loss +3.09 [+1.27, +4.92]，Supply +0.16 [−0.39, +0.71]，兩個攻方補給
gate 通過（[獨立批](../quality/evidence/ai-s5-v88-independent-2026-11-17/README.md)）。例外在於補給稽核：16 次 Exploitation
中往主攻目標的移動，段結束時無 trace 且無 SP 可吃（v86 當攻方 6 次、v88 當攻方 10 次）；這種移動是否算錯誤尚未判定
（`bot-exploitation-untraced-move`）。各項單獨的量測在下面各段。

| 權重（v88 預設） | 作用的角色 | 單獨對 v86 的 VP（每個攻擊戰對，[S5.2b](../quality/evidence/ai-s5-parts-2026-11-16/README.md)） |
|---|---|---|
| `optionAdvance` 1 | 攻方 | +0.58 ± 0.14 |
| `defenderCut` 2 | 守方 | +0.49 ± 0.17 |
| `arrivalRailForward` 1、`hqBridge` 1 | 兩方、攻方 | +0.29 ± 0.13（合計） |
| `approachAttack` 1 | 攻方 | 攻方每局 +0.54 ± 0.51 |


非組單位貼近有守軍的目標（權重 `approachAttack`，v88 起預設 1；錯誤清單 E6）：不屬於戰區組的戰鬥單位，目標（ASSAULT、HUNT、CAPTURE）格有敵軍時，移到它旁邊不扣 crowding 與 exposure。接續測試 VP 差 +2.00 ± 0.59；開發局面目標點數 +1.43，檢查局面 +0.00 [−1.48, +1.48] 未通過不劣化門檻，使用者決定例外帶進候選 heuristic@87（見下）。只給攻擊戰的攻方：heuristic@87 沒有交戰條件，在遭遇戰依地圖風格方向相反（見下，S5.1 改為只在攻擊戰）；單獨量時守方 VP 每局 −0.39 ± 0.50（西歐 −1.17 ± 0.70，[S5.2b](../quality/evidence/ai-s5-parts-2026-11-16/README.md)），所以之後再改為只給攻方。S3 只量過攻擊戰的攻方（[紀錄](../quality/evidence/ai-s3-e6-approach-2026-11-15/README.md)、[檢查](../quality/evidence/ai-s3-check-2026-11-15/README.md)）。回歸測試 `tests/ai/approach-attack.test.ts`：攻擊戰攻方的非組單位在權重 0 時停在目標 2 格外、權重 1 時移到目標旁；攻擊戰的守方與遭遇戰中，兩種權重的決策相同（heuristic@87 在這兩個局面都把單位移到目標旁）。

攻擊戰的守方切斷攻方補給（權重 `defenderCut`，v88 起預設 2）：每個 Movement 步驟開頭，最多派 2 個不負責守點的單位，以 Combat Mode 移到能切斷至少 `defenderCut` 個攻方單位 trace 的格子；只用守方看得到的敵方棋子估算（規則查詢 `queryTraceCut`，4.9a），格子要仍在自己的 trace 內，暴露程度不超過移動評分接受的範圍。登記的局面接續測試（對凍結 v86，239 個分支）：攻方終局斷補單位 +1.57 ± 0.42、守方 Kill − Loss +3.66 ± 0.77、VP 差 +0.85 ± 0.46（[紀錄](../quality/evidence/ai-s2-defender-cut-2026-11-14/README.md)）。併入候選 heuristic@87（見下）。

到達的 SP 只在這一回合鐵路能從入場格往前送時才偏好鐵路入場格（權重 `arrivalRailForward`，v88 起預設 1；規則查詢 `queryRailArrivalReach`，13.6b）。修正 `bot-sp-entry-rail`；開發局面推演中讓 heuristic@86 的兩個攻方補給 gate 對 heuristic@85 通過（後方剩餘 4.8 對 4.9、前線取用不到 1.3 對 1.5），目標點數只在 4 張地圖改變、都變好（[紀錄](../quality/evidence/ai-s1-development-2026-11-14/README.md)）。在沒用於開發的檢查局面上兩個 gate 仍未通過，並在一張地圖適得其反（鐵路把 SP 送到前線取用不到的車站，[S1 檢查](../quality/evidence/ai-s1-check-2026-11-14/README.md)）；之後加上「目的車站要有前線單位或 HQ 取用得到」的條件；只在攻擊戰生效（兩方都套用，S5.1），遭遇戰沿用 heuristic@86 的入場格（`tests/ai/sp-entry-rail.test.ts` 的遭遇戰局面，heuristic@87 在那裡改放到 20,22）。另一項是 `hqBridge`（v88 起預設 1）：攻擊戰攻方沒被戰區組用到、這一步能移動的 HQ，站到取用得到前線取用不到的 SP、又投送得到前線的格子（[紀錄](../quality/evidence/ai-s1-supply-diagnosis-2026-11-14/README.md)）。兩項合用時 80 張開發地圖的兩個補給 gate 仍高於 heuristic@85（前線取用不到 1.6 對 1.2），S1 未完成；使用者決定維持例外，兩項帶進候選 heuristic@87（見下）。

攻方在 option 中保留前進資格（權重 `optionAdvance`，v88 起預設 1；v91 起遭遇戰兩方也套用，見 `meetingOptionAdvance`；`bot-option-retreat-advance`）：攻擊戰的攻方攻擊對方持有的目標格，戰鬥結果的 option 在守方的損失加 option 不少於守方單位數（每個單位至少一個 step，結果可能清空目標格）時，改選「全部以 step 損失吸收」而不退後，前提是攻擊單位吸收後還留有 step；退後會失去戰後前進資格（9.11）。規則查詢對攻方的每個 option 答案提供只有自己看得到的事實 `combat.optionStepsLeft`（吸收這個答案的損失後，這次攻擊的單位還剩幾個 step）；守方的 step 數攻方看不到，所以只用單位數。[S5.4a 普查](../quality/evidence/ai-s5-advance-census-2026-11-15/README.md)：v86 攻方打空目標卻沒進駐的事件，三分之二是攻方自己選了退後，到下一個己方回合仍未持有的目標 VP 每局 1.46 ± 0.31（上限）。回歸測試 `tests/ai/option-advance.test.ts`。登記的局面接續（564 個分支，[S5.4d](../quality/evidence/ai-s5-parts-2026-11-16/README.md)）：單獨開啟時攻方 VP 每局 +1.17 ± 0.27（西歐 +1.35、東歐 +0.98），目標點 +0.49、Kill − Loss −1.22。加進只改攻擊戰的候選後（cand2），每個攻擊戰對 VP +1.24 ± 0.38；再讓 `approachAttack` 只給攻方（cand3）為 +1.53 ± 0.32（[紀錄](../quality/evidence/ai-s5-cand3-2026-11-16/README.md)），80 對獨立批通過機率 0.78～0.89；cand3 是 S5.3 的候選 heuristic@88。獨立批的結果與例外升級見本節開頭。

前一個候選 heuristic@87（四項，`arrivalRailForward` 1、`hqBridge` 1、`defenderCut` 2、`approachAttack` 1）**以 VP 判定未通過升級**（主要量測是 VP，使用者，2026-11-15）：獨立 80 局對凍結 v86，VP 每對 +0.73 [−1.01, +2.46]，遭遇戰 −0.80、攻擊戰 +2.25（西歐遭遇戰 −3.20，10 對）；Kill − Loss +5.64 [+2.60, +8.67]、Supply +1.34 [+0.32, +2.35]；攻方的兩個補給 gate 通過（前線取用不到的後方 SP 2.8 對 6.3、前線取用不到的 SP 3.2 對 6.5）（[獨立批](../quality/evidence/ai-s4-v87-independent-2026-11-15/README.md)）。遭遇戰沒有戰區配置、HQ 接力與守方斷補，候選在那裡的差異只能來自 `approachAttack` 與 `arrivalRailForward`，heuristic@87 的這兩項沒有交戰類型的條件（S5.1 起只在攻擊戰生效）。[VP 診斷](../quality/evidence/ai-s4-vp-diagnosis-2026-11-15/README.md)：遭遇戰的 −0.80 ± 1.37 與 0 分不開；攻擊戰的增益（+2.25 ± 0.82）來自守方（候選當守方，攻方 VP margin 每局 +3.60 ± 1.03；當攻方 +0.90 ± 1.63）。從 Game Turn 2 起的局面接續中，四項沒有一項單獨確立 VP 的變化（每分支 VP 差的標準差 5.3～6.6）；它們明顯改變殺傷、接觸與 SP，目標點卻幾乎不動：`defenderCut` 的 Kill − Loss +3.07 ± 1.28，VP −0.18 ± 0.58。[複核](../quality/evidence/ai-s4-vp-review-2026-11-15/README.md)（事後分析）：四項中只有兩項量過 VP（攻方的 `approachAttack` +2.00 ± 0.59、`defenderCut` +0.85 ± 0.46），合起來預測每個攻擊戰對 +1.43、遭遇戰 0，即兩種交戰合計每對 +0.71，獨立批量到 +0.73；兩種交戰都被改到時，gate 需要觀察值高於 1.74。`approachAttack` 在遭遇戰依地圖風格方向相反：東歐 +1.86 ± 0.92（攻擊與殺傷增加），西歐 −1.77 ± 0.99（攻擊次數反而減少 0.66），合併的 −0.43 蓋住了這一點；所以「用目標點換殺傷」的說法不成立。`defenderCut` 的 VP 兩次接續合併為 +0.45 ± 0.36。整個候選的 VP 每局估計：當攻方 +1.21 ± 0.83、當守方 +2.47 ± 0.71，每個攻擊戰對 +1.84 ± 0.54。S5.1 起兩項只在攻擊戰生效後，以 564 個 Game Turn 2 分支（西歐 120 張、東歐 18 張地圖）事先登記的接續量候選對 v86（[S5.2](../quality/evidence/ai-s5-vp-check-2026-11-15/README.md)）：每個攻擊戰對 VP +0.75 ± 0.38（西歐攻方 +1.62 ± 0.79、守方 +0.26 ± 0.76；東歐攻方 +0.04 ± 0.71、守方 +1.08 ± 0.76），上一批的守方增益沒有重現；40 個攻擊戰對的獨立批通過機率 0.18～0.25，依登記建議不登記獨立批。Kill − Loss +2.56 ± 0.89、目標點 +0.27 ± 0.16。

Exploitation 階段的戰區配置不計卡車與 HQ 的移動（權重 `exploitationFixedLogistics`，v89 起預設 1；0 是 heuristic@88 的算法，留作比較）：heuristic@89 = heuristic@88 加這項修正，由使用者決定直接修正、不跑升級流程。戰區配置在 Movement 與 Exploitation 用同一套算法，安排卡車運補、集結者與 HQ 位置；但 Exploitation 只有 Exploit Mode 的單位與釋出的 Reserve 能移動（11.0a），卡車不會來。heuristic@88 的獨立批中，集結者因此 16 次走到沒有 trace 也沒有 SP 可吃的卸貨點（Movement 階段同樣的移動 993 次全部有補給），之後幾乎不參與攻擊、目標下一回合一個也沒拿下（[S6](../quality/evidence/ai-s6-exploitation-moves-2026-11-17/README.md)）。權重開啟時，Movement 以外的階段不安排卡車、集結者與 HQ 移動，各組只靠已在場的 trace、HQ 投送與 SP。在發生這種移動的 10 個局面把該 Exploitation 移動段重下一次：heuristic@88 的算法 10 次段末無補給，修正後 1 次（另一個原因，已在 heuristic@90 修正）。回歸測試 `tests/ai/exploitation-logistics.test.ts`。

heuristic@91 = heuristic@90 加下面兩項（使用者決定直接採用，2026-11-18：「一起採用」）。兩項都只在事件發生時作用，每局效果小（攻擊戰每對約 +0.23、遭遇戰每對約 +1.06），獨立批測不出，所以以事件局面的登記接續為證據、沒有跑升級流程；`advanceUnfunded` 是放寬補給安全規則的取捨，升級流程的前進稽核為它加了窄範圍的例外（[evaluation.md](evaluation.md#正確性要求每一局)）。

遭遇戰的 option 保留前進（權重 `meetingOptionAdvance`，v91 起預設 1）：`optionAdvance` 的規則用到遭遇戰的兩方。登記的接續（32 個事件 × 8 組骰子，[S8.3](../quality/evidence/ai-s8-meeting-option-2026-11-18/README.md)）：VP 每個事件 +3.12 ± 1.20（確立），目標點 +1.16，以 step 換目標；每方每局約 +1 VP。回歸測試在 `tests/ai/option-advance.test.ts`。

沒有下一份口糧的前進（權重 `advanceUnfunded`，v91 起預設 1；[改進 WBS](../roadmap/19-ai-strategy-improvement-wbs.md) S8.1）：攻擊戰的攻方打空對方持有的目標格時，前進不再要求 `supply.advanceFunded`（其他單位的 trace 與口糧仍不能受損）。heuristic@88 獨立批中這種事件每局 0.43 次，目標格都在攻方 trace 之外；下一次 Supply 之前還有一個 Movement 可以把補給送上去。登記的接續（68 個事件 × 4 組骰子，[S8.1](../quality/evidence/ai-s8-advance-2026-11-17/README.md)）：VP 每個事件 +1.06 ± 0.32（確立），目標點 +0.41、Kill − Loss +0.85，沒有看到代價；採用時升級流程的前進稽核要改。回歸測試 `tests/ai/advance-unfunded.test.ts`。

### 尚未升級的候選

最後一位玩家的最後回合，攻擊未持有的 VP 點、且承受全部 option 損失後仍有攻擊者存活時，候選 v77 改選損失以保留前進資格；其餘情況沿用 v75。候選 patch 以只供攻擊方查看的剩餘步數支援這項判斷，前進仍受既有補給限制。v77 以 v75 為基底，不含 v78 的卡車後勤與 v79 的補給鏈，尚未完成獨立 80 場驗收；[量測結果與證據](evaluation.md#候選策略量測)。


### 試過但不採用（不要再以相同方式重試）

| 嘗試 | 結果 | 原因 |
|---|---|---|
| 「避免落單」扣分 | 被逐一擊破的比例不變 | 需要戰線規劃，不是單一扣分 |
| 攻堅集結加分（無補給支撐） | 對 v2 6:10 | 部隊被斷補撤回拉回；攻堅要 HQ、補給與攻擊群一起推進 |
| 砲兵護衛 4 格 | 砲兵退到射程外，砲擊減少 | 改為 3 格 |
| 運補依共同口糧缺口排序（v20） | 可救援的駐軍改為吃不到 | 運補要同時規劃駐軍與機動部隊 |
| 戰鬥先比 VP 再比分數（v21） | 24 場 −44 VP | 非 VP 戰鬥常在保護已持有的點或補給線 |
| 西歐攻方普通戰鬥段的低欄位目標加分減半 | 52 個歷史決策改選 31 次。終局 VP 每張地圖的單步效果加總後平均 −0.225，95% 重抽區間 [−1.550, +0.925] | 步數交換改善，VP 未達登記的整場驗證門檻。[配對接續紀錄](../quality/evidence/ai-western-low-column-fork/README.md) |
| 只在最後回合先比 VP（v22）、增援先選有 trace 的格（v23） | VP 持平 | 無改善 |
| Pax／Eq 入場以 HQ 2 格為條件（v24） | 獨立批 −18 VP | 距離不代表當下能重建 |
| 調高 VP 任務進度到 20（v39）或降到 12（v41、v42） | −20 VP；獨立批 −22 VP | 太激進／太保守 |
| 所有移動都套用遠距道路威脅（v43） | −28 VP | 進攻過度保守；只用在已持有的點 |
| 最後三回合限制追擊（v48） | −18 VP | 遠方切補給的機會也影響 VP |
| 只檢查移動者 trace、放寬一般移動（v49） | 駐軍送補失敗 | 恢復零 trace／零口糧損失的限制 |
| 攻擊戰改用 v47 的守點分配（v56） | 同種子 −16 VP | 不能把不同批次的增益相加推論 |
| 前五回合不因落後改選後手（v62） | 同種子 −66 VP | 保留 v61 的先後手 |
| 主攻名額扣除 ASSAULT／GARRISON（v63、v64） | 同種子少 50 VP | 名額正確不代表打得更好 |
| 主攻選兵改以「戰力 ÷ 到達時間」排序（v65） | 同種子少 38 VP | 恢復最近優先 |
| 只按奪點任務價值排移動順序（v66 基底候選 v67） | [量測結果](evaluation.md#候選策略量測) | 立即可執行且通過補給檢查的 Overrun 被一般移動延後；保留原執行順序 |
| 立即 Overrun 後再按任務 VP／距離排移動順序（v66 基底候選 v68） | [量測結果](evaluation.md#候選策略量測) | 任務 VP／距離的執行排序未帶來 VP 增益；不採用 |
| 只把立即 Overrun 排前（v66 基底候選 v69） | [量測結果](evaluation.md#候選策略量測) | 單獨提前 Overrun 仍無 VP 增益；不採用 |
| VP 權重連戰後立即補強門檻一起降低（v66 基底候選 v70） | [量測結果](evaluation.md#候選策略量測) | 新奪點在合格補強仍可用時提前停止；保留戰後立即補強原條件 |
| Movement 守備需求隨 VP 比例無上限提高（v66 基底候選 v71） | [量測結果](evaluation.md#候選策略量測) | 已觀察到高 VP 點額外補防取代推進的決策分歧；不提高原守備需求 |
| 只折減低 VP 的 Movement 守備需求（v66 基底候選 v72） | [量測結果](evaluation.md#候選策略量測) | 攻擊戰與成對區間未達預登記門檻；不採用低 VP 折減 |
| 補防到實際已指派戰力達原需求就停止（v66 基底候選 v73） | [量測結果](evaluation.md#候選策略量測) | 實際指派戰力的提早停止條件未帶來 VP 增益；保留原補防規劃 |
| v75 開發中：主攻倍率 2.0 或 3.5（只改權重） | 與未改相同（80 對 +2.05／40 對 +2.2，對照 +2.0） | 權重小改在雜訊內 |
| v75 開發中：holdRatio 0.75 | 80 對 +1.9，對照 +2.6 | 守點保留過多，進攻兵力不足 |
| v75 開發中：從持有點出擊的風險係數 0.5 | 開發批 VP 與 0.25 在同一範圍（0.5：+3.2～+4.5；0.25：新種子 +3.65），但擋下了消滅敵方 HQ 的有補給 Overrun（`combat-advance-supply` 回歸） | 改用 0.25 |
| 所有回合都為保留 VP 前進而承受可存活的攻方 option 損失（v76） | [量測結果](evaluation.md#候選策略量測) | 所有回合支付攻方 option 損失未帶來 VP 增益；另測沒有後續敵方回合的情境 |
| 守方目標點挖壕上限由 Level 3 降為 Level 2（`hedgehogObjectiveLevel`，2026-10-16） | 開局 hedgehog 減為一半目標點後，8 局同種子中被攻擊格只有 3 次 Level 3；加上限後攻方 VP、攻擊次數、3:1 機會全部相同 | 沒有可量到的效果，不值得走升級流程（使用者決定不做） |
| 攻擊戰守方的主攻依戰鬥段會出手的欄位組成、配砲、SP 依存量打折（候選 v81–v83） | [全新開發種子 40 對](../quality/evidence/ai-defender-efforts-development-2026-10-18/README.md)每局守方效果 −2.4 ± 1.25；v82 獨立批攻擊戰 +0.7 | 開發增益來自它少打 v79 的反攻，不是規劃本身；守方完全不組主攻比它好 3.8 ± 1.0。程式碼已刪除（v84） |
| 遭遇戰雙方也用守方的主攻規劃、配砲與 SP 計價（候選 v82） | [獨立 80 場](../quality/evidence/ai-assault-v82-independent-2026-10-17/README.md)遭遇戰 −34（西歐 −50、東歐 +16）；開發種子 −1.38、重複使用的寬種子 +5.10 一對 | 寬種子的增益沒有重現；遭遇戰改回 v79（v83） |
| HQ 與卡車跟著兵力最多的主攻（候選 v81） | 卸貨點每局 8.4 格（v79 5.4），相鄰回合的卸貨點相距 6 格以上 32/66 次（v79 13/38）；鐵路送到車站的 SP 沒人運（[證據](../quality/evidence/ai-assault-v82-development-2026-10-17/README.md)） | 兵力最多的主攻每回合換人，後勤跟著換地方；改回跟第一個選出的主攻 |
| 攻擊戰攻方也配砲、主攻成員不扣 `crowding`、SP 依存量打折（候選 v81） | 開發種子攻方對 v79 自我對戰 −7.0 ± 3.4，只去掉排序 −4.5、再去掉計價 −2.0 | 攻方完全照 v79 下（v82） |
| 砲兵在射程 + 1 格內無條件轉 Combat Mode（候選 v80） | 開發 32 場 VP 差 −0.06；砲兵多在 Combat Mode，但砲擊由每階段 0.5 次降為 0.3 次（[證據](../quality/evidence/ai-artillery-mode-v80-development-2026-10-16/README.md)） | Barrage Table 依戰力欄位收 SP，舊版無條件展開讓 Combat 面被補給項擋下且跟不上戰線；`heuristic@92` 改由零後悔 `artilleryUnitMode` 搭配 `barrageGroupsByCost` + `barrageCombatGain` 解決 |
| 攻方主攻依目標地形換算欄位：固定 Open 3:1、戰鬥段會出手的欄位、或清空目標格機率 ≥ 50%（v81 開發） | 對 v79 自我對戰基準，攻方的 margin 每局 −4.6 至 −11.0（[證據](../quality/evidence/ai-assault-v81-development-2026-10-17/README.md)） | 以戰鬥段會出手的欄位計時，目標點 VP 項讓 1:1–2:1 也成立：攻擊有守軍的目標點多一倍、欄位 4.6 對 6.9，空目標點少拿三分之二；更嚴格的欄位則湊不到主攻而變被動 |
| 主攻群在目標 2 格外集結，到得了的單位夠了才一起上（v81 開發） | 守方攻擊集結中的單位每局 3.6 次（v79 1.4）、攻擊主攻單位 2.8 次（0.8） | 集結的部隊數回合貼著敵線，被逐一擊破 |
| 主攻成員以整群戰力判斷 `exposure`、`contact`（v81 開發） | 同上 | 守方一次打一個 stack，不是整群；改回以 stack 判斷 |
| 攻擊戰攻方不再派零散奪點單位去有守軍的目標點（v81 開發） | 攻方 margin 未改善，空目標點更少 | 單位被綁在主攻裡 |
| 戰鬥段所有主攻目標的 VP 都加倍（v81 開發） | 攻方攻擊目標點每局 6.0 次（只加倍主攻目標時 5.6） | 低賠率攻擊目標點變多 |
| 攻方組一個 Extender 前推補給源（`extenderPlan`，S13） | 登記的接續未確立、估計偏負：終局 VP 東歐 −0.74 ± 0.50、西歐 −1.41 ± 1.23 | 攻方只有 6～7 點卡車，組 Extender 用掉 5 點；trace 前推了，但 SP 到不了前線，攻擊與目標點變少。使用者 2026-11-19 決定關閉這條線；行為見下方，權重保留、預設 0 |
| 攻方閒置 HQ 改往覆蓋未持有目標的格子前推（`hqAdvanceTrace`，S15） | 登記的接續未確立：合併終局 VP +0.17 ± 0.48（東歐 +0.94 ± 0.81、西歐 −0.60 ± 0.52）；西歐 Kill − Loss −2.43 ± 0.76、損失 +1.37 ± 0.43 | 把原本以 `with-army`＋`cover` 支援交戰主力的 HQ 抽往未持有目標，在西歐反而增加前線損失；東歐偏正但未確立。權重保留、預設 0（[紀錄](../quality/evidence/ai-s15-hq-placement-2026-11-19/README.md)） |
| 修復 bug 後重測 v81–v82 三項策略（`combatSupplyPrice`、`terrainEffort`、`assaultStacking`） | 72 局配對消融（各 24 局／12 對，同種子對照 `heuristic@92` 基線 VP +1.92、K/D 1.36）：三項全負——`combatSupplyPrice` −0.25 ± 0.18（K/D 1.17）、`terrainEffort` −0.67 ± 1.32（K/D 1.18）、`assaultStacking` −0.83 ± 1.13（K/D 1.23） | 即使修復底層缺陷後，放寬戰鬥補給定價、按地形加碼主攻與解除主攻擁擠懲罰仍誘發低效攻堅或過度堆疊；全部移除，不納入標準策略（[紀錄](../quality/evidence/ai-v92-bugfix-artillery-2026-11-19/README.md)） |
| 提高 `stratSafeDistance`（3 → 5）搭配漸進懲罰（v96 開發 Batch 1 v1） | 40 局對凍結 v95：VP +0.00（9/6/5），三個嚴重負離群對合計 −27 pair-VP（`9820006/7 −13`、`9820302/3 −8`、`9820306/7 −6`） | 拖慢第 1 回合機動節奏，且距敵 6 格的機動單位仍會被敵軍追上殲滅；改維持 `stratSafeDistance = 3`，並在 `MOVE` 道路可達範圍內直接不進 `STRAT`（v96） |
| 未拆解消融即合併套用三項行為調整（v96 開發 Batch 2：單獨 `MOVE` 貼敵雙倍扣分、砲兵護衛 4 格＋HQ 3 格未護衛＋距敵 ≤ 6 格 HQ 轉 `COMBAT`、放寬地面砲擊門檻） | 40 局對凍結 v95：VP +1.35 ± 1.47（攻擊戰 −0.10），VP 劣於純 Batch 1 v2（+1.60 ± 0.94、攻擊戰 +1.40）；再試撤銷距敵 ≤ 6 格 HQ 轉 `COMBAT` 的 40 局更跌至 −0.20（總斷補損耗 +108%） | 重踩已禁用的「砲兵護衛 4 格」，且將多項行為取捨與 bugfix 綁在一起；已撤銷，後續改以單項 bugfix 逐項驗證 |
| `knowledge.ts` 納入 HQ（5/1）與砲兵（1）印刷防禦戰力（v97 單項測試 Bug #5） | 40 局對凍結 v96（`9860000–9860309`）：VP −0.35 ± 0.90（遭遇戰 −1.50、攻擊戰 +0.80）、Kill − Loss −0.82 ± 1.98（K/D 0.84 對 1.19） | 膨脹 `hiddenCounterStrength` 對所有隱藏堆的估計，並使 `planTargets`/`contact` 停止追殺與清除無 ZOC 的敵方 HQ；已撤銷（[證據](../quality/evidence/ai-v97-bugfixes-2026-11-23/README.md)） |
| 暴露（`d ≤ 2`）或無補給來源的 HQ 撤離前先切回 `MOVE` 模式（v97 單項測試 Bug #3） | 40 局對凍結 v96（`9880000–9880309`）：VP +0.50 ± 0.86（遭遇戰 −0.10），但 Supply −0.70 ± 0.39（t = −1.78；終局斷補 66 對 38 [+74%]、陣亡 HQ 42 對 37） | 剝奪受困 HQ 的 5 倍防禦與長距投送，導致更多 HQ 被擊毀與大量友軍斷補；已撤銷（[證據](../quality/evidence/ai-v97-bugfixes-2026-11-23/README.md)） |
| `plannedAttack`／`chooseEffort`／`planCuts` 排除 `defensiveOnly` 單位（v97 單項測試 Bug #6） | 40 局對凍結 v96（`9900000–9900309`）：VP +0.10 ± 0.98，但**攻擊戰 −1.70**（`0/6/4`，0 勝對）、Kill − Loss −1.02 ± 1.42 | 使軸心戰區群奪點機率跌破 `THEATER_MIN_PROBABILITY = 0.25` 並讓反戰車／工兵單位留在後方無法跟進前線；已撤銷（[證據](../quality/evidence/ai-v97-bugfixes-2026-11-23/README.md)） |
| `hedgehogStep` 限縮至已持有目標點（v97 後續探索 Cand #1） | 40 局對凍結 v97（`9980000–9980309`）：VP −0.55 ± 0.51（攻擊戰 −1.20）、Kill − Loss −0.38 ± 0.38 | 非目標前線刺蝟格具實際防線嚇阻作用，先前的 0/33 被攻擊普查屬倖存者偏差；移除後易遭突破（[證據](../quality/evidence/ai-v98-exploration-2026-11-29/README.md)） |
| `bestProjected` 濾除未在 trace 卻降減口糧的移動並移除 `distance <= 1` 例外（Cand #2） | 單項 40 局 VP +0.20 ± 0.37，但併入組合後在東歐攻擊戰造成 `PAY_FUEL −294 / MOVE −473` 與補給崩壞（15 對 Supply −0.93）；移去後 4 分組補給全轉正（+0.97 ± 0.36，t = +2.71） | 以移動前靜態覆蓋濾除敵鄰格會誤拒靠抵消 ZOC 重開補給線的機動付油；若要收緊預判須搭配移動後實際 trace 修正（[證據](../quality/evidence/ai-v98-exploration-2026-11-29/README.md)） |
| `isUnloadHost` 擴展至無護衛 HQ 與砲兵（OCS 13.2f，Cand #4） | 單項 40 局 VP +1.30 ± 0.95、Supply +0.75，但含 `#4` 的 5 批組合（200 局）東歐全負（−1.30 至 −1.60） | 在開闊的東歐地形於 Turn 1 把 8T–16T 卸在無戰鬥單位護衛的 HQ 上，HQ 次回合移走後留下無守備補給堆遭敵俘獲或 28:1 突擊（`10110100/101`）；未加護衛或防棄置條件前不可直接放寬（[證據](../quality/evidence/ai-v98-exploration-2026-11-29/README.md)） |
| 移動後立即檢查 Overrun（OCS 8.0，`notes.moved`，Cand #6）及其 9.11c/e 豁免版（Ref #1）、`minColumn = 7` 版（`#6-v2`） | 純 `#6` 80 局確認（`1003` + `1012`）：VP −0.07 ± 0.59（9/22/9；攻擊戰 −0.60、`attack-eastern` −1.60）、Kill − Loss +1.02、Supply +0.34；Ref #1 +0.20 / KL −0.78；`#4+#6-v2` −1.70 ± 1.12 | 未建模「移動段單單位搶先超車 vs 等待戰鬥段多格合擊」的機會成本，東歐開闊地頻繁發動 1:1–3:1 單挑超車破壞後續合擊；強制 `minColumn = 7` 則連有效超車一併壓制（[證據](../quality/evidence/ai-v98-exploration-2026-11-29/README.md)） |
| `barrageCombatGain` 移除 `− w.attackThreshold`（Cand #3）、`STEP_LOSS`/`ATTRITION_LOSS` OCS 9.11d 邊際戰力（Cand #5）、`railStep` 側向 `gain === 0` 乾 HQ 鐵運（Cand #8）、`strandedCenter` 即時重算乾 HQ（Cand #9） | 各 40 局對凍結 v97：VP 皆 0.00 ± 0.00（Cand #5 0.00 ± 0.44），其中 Cand #8 觸發 0 次、Cand #9 僅 1 次 | 在 `heuristic@97` 下觸發率極低或無淨 VP 效益，不值得增加複雜度（[證據](../quality/evidence/ai-v98-exploration-2026-11-29/README.md)） |
| `bestCombat` 的 `objective` 項以單回合精確戰表奪點機率 `p1`（OCS 9.11c/9.12）全面取代線性 `vacate`（Cand #10） | 40 局對凍結 v97（`10130000–10130309`）：**VP −2.70 ± 1.18（t = −2.29，1/9/10，四分組全負；西歐 −4.60）**、Kill − Loss −1.30、Supply +0.90（攻擊 −18%、砲擊 −94%） | 雖將單回合奪點校準 Brier 誤差由 0.2432 降至 0.1749，但將 3–5 step 要塞的多回合磨血進度與前置砲擊誘因歸零，導致部隊在堅城前停攻；若要運用精確 `p1` 僅適合最後一回合（`turnsLeft === 0`）或與多回合磨血價值並行（[證據](../quality/evidence/ai-v98-exploration-2026-11-29/README.md)） |

**Extender 計畫（試過但不採用）**（權重 `extenderPlan`，保留、預設 0；`bot-extender`，[改進 WBS](../roadmap/19-ai-strategy-improvement-wbs.md) S13）：攻擊戰的攻方在 Movement Phase 規劃全場唯一的一個 Extender（12.7）。
- **何時規劃**：有攻方未持有的目標，從現有補給源直接取得補給的每一格（HQ 站在那裡才有補給）都在 HQ 投送範圍外，而且攻方有至少 5 點空卡車（載貨的不能組，12.7d）時。剩不到兩個 Game Turn、或已有 Extender 時不規劃。
- **選格**：候選格是離這些目標最近的、能接上補給源的格子（規則查詢 `queryExtenderSite`，12.7a A），每個目標各取 3 格。格子要離看得到的敵方戰鬥單位至少 3 格，最遠找到離目標 12 格。每格的價值是組在那裡後，落在它直接補給範圍加一個 HQ 投送距離內的目標 VP；取價值最高的一格。卡車已在某格湊足 5 點、且那格仍有最佳格四分之三的價值時，留在原格。價值低於權重（VP）時不規劃。
- **執行**：選中的空卡車由近到遠湊滿 5 點，不參加戰區配置與救援。它們在其他單位之前行動：開到選定格；到齊後合併成剛好 5 點（13.2c：每個卡車 counter 最多 5 點），多出的點數先拆出去；再組成 Extender（12.7d：要剩一半 MA，開到當回合不夠時，留在原格等下一個 Movement Phase）。組成後其餘卡車回到一般運補。
- **組成後**：Extender 是補給源（12.7a），trace 與 HQ 的供應判斷都由規則查詢自動納入；策略本身不再移動它。

東歐 2800303 第 3 回合的推演：3 輛卡車（3＋1＋1 點）當回合開到 -1,17，第 4 回合開頭合併並組成 Extender。攻方 Movement 結束時，trace 到五個未持有目標的距離由 8～11 格降為 1～5 格。局面接續（S13.4，[紀錄](../quality/evidence/ai-s13-extender-2026-11-18/README.md)）未確立、估計偏負：終局 VP 東歐 −0.74 ± 0.50、西歐 −1.41 ± 1.23。trace 確實前推，但卡車沒了，SP 到不了前線，攻擊變少、目標點變少（東歐 −0.65 ± 0.27）。使用者決定關閉這條線（2026-11-19）；只有不犧牲前線 SP 的不同設計才值得再試。

各次嘗試的種子與數據在 git 歷史的舊報告與 `docs/quality/evidence/ai-*` 的文字紀錄中。

## 已知缺口

以下 TODO 的缺少行為、影響與關閉證據見 [05-todo-inventory.md](../quality/05-todo-inventory.md)：

- `bot-air`：只派 Air Barrage 與 refit；其他任務、空運、空降、建 Air Base 不做，空中待決選第一個選項。
- `bot-stack-move`：一般移動仍逐一進行，沒有規劃 `companionIds`；Overrun 已可使用同格合法群組。
- `consolidation-bot`：不合併單位。
- `bot-ration-search`：共同口糧搜尋有節點上限。
- `GS-AI`：完整對局中仍有可救援的駐軍餓死。
- `bot-rebuild-plan`：重建準備與補充再分配尚未計畫到達 VP 的時間。
- `bot-sp-entry-rail`：到達的 SP 放在鐵路格的入場格，不看這一回合鐵路能否從那裡往前送。
- `bot-trace-gain-scan`：動作後 trace 修正只查前 12 個候選。
- `bot-advance-first-entry`：有敵方運輸單位的首次前進與成功 Overrun 強制進駐仍有補給預判缺口。
- `bot-relocation-coverage`：`DISPLACEMENT_HEX`、鐵路、海運與 breakdown 的補給預判未涵蓋。
- `bot-hq-logistics-plan`：HQ 與卡車缺少協同前推的接力計畫。
- `bot-extender`：不合併卡車、不組 Extender（12.7），補給源只隨鐵路前移；東歐攻擊戰中這是 trace 跟不上的主因（[S13.1](../quality/evidence/ai-s13-trace-front-2026-11-18/README.md)）。
- `bot-reserve-reaction`：沒有 Reserve、Reaction 反擊、Breakout 規劃（戰鬥預估已於 `heuristic@92` 納入 OCS 9.8 Surprise）。
- `bot-defender-counterattack`：守方不反攻是權宜做法，應只在有優勢時反攻（見 [TODO 清單](../quality/05-todo-inventory.md)）。
- `bot-force-concentration`：攻方不集中兵力。主攻群以守軍原始戰力的 2.5 倍組成、不看地形欄位；每個單位只以自己和目的地同格友軍判斷 `exposure`、`contact`，所以停在敵前 2–3 格；戰鬥補給項讓多數攻擊低於門檻（[研究](../quality/evidence/ai-force-concentration-v79-2026-10-16/README.md)）。候選 v81 試過的攻方集中方式都比 v79 差，v81–v83 的分角色規劃已刪除，v84 照 v79 下（[v81 開發量測](../quality/evidence/ai-assault-v81-development-2026-10-17/README.md)、[v82](../quality/evidence/ai-assault-v82-development-2026-10-17/README.md)）。

## 驗證

- 補給、戰鬥與 VP 行為回歸：`tests/ai/` 的 `hidden-strength`、`combat-advance-supply`、`vp-advance`、`vp-capture`、`vp-threat`、`hq-supply`、
  `movement-trace-gain`、`ration-allocation`、`rebuild-strategy`、`reinforcement-supply`、`garrison-supply`、`barrage-groups`、`bugfixes-audit`，
  多數以真實對局存檔接續到 Supply 或終局。
- 強度與正確性的對戰證據見 [evaluation.md](evaluation.md)。
- 設施預測、公開資訊、共同口糧與真實 Session 的付款／存讀檔／重播行為見 `tests/ai/facility-barrage.test.ts`。
  實際 UI 操作由 [BOT-12](../quality/03-product-operation-verification-plan.md) 驗收，紀錄見
  [設施砲擊驗收證據](../quality/evidence/artillery-main-2026-10-17/README.md)。
