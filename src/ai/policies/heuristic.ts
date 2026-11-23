import type { HexId, PieceId } from '../../core/index.js';
import type { OcsMode } from '../../domain/piece/index.js';
import type { FeedSource, GameAction, RuleExplanation, RuleFact } from '../../rules/index.js';
import { FUEL_COSTS } from '../../rules/tables/ocs-4.3.js';
import { analyze, type ObjectiveView, type OwnUnit, type Situation } from '../analysis.js';
import { respondToDecision } from '../decisions.js';
import { hexesBetween, knowledgeOf, type BotGameFacts } from '../knowledge.js';
import type { BotDecision, BotDecisionContext, BotPolicy, BotScoreTerm } from '../model.js';
import { forecastBarrage, forecastCombat, forecastFacilityBarrage, type PublicFacilityTarget } from '../odds.js';
import { DEFAULT_HEURISTIC_WEIGHTS, type HeuristicWeights } from './heuristic-weights.js';
import { allocateTheater, nextTurnDiscount, type HqPlacement, type TruckPlacement } from './theater.js';

/**
 * heuristic@1: reads the position and plays to win on objectives (M9.2).
 *
 * Every player turn it sends each combat unit toward the objective worth most for the distance, garrisons threatened
 * objectives it holds, follows with HQs and artillery, hauls SP to the forward HQ, attacks and barrages where the
 * printed tables give a good expected result, and answers pending decisions in its own favour. Only legal actions
 * offered by the session are dispatched.
 */

const STACKING_LIMIT_RE = 10;

let debug: ((line: string) => void) | null = null;

interface Target {
  readonly hexId: HexId;
  readonly purpose: 'CAPTURE' | 'GARRISON' | 'HUNT' | 'FRONT' | 'RESUPPLY' | 'ASSAULT';
}

/** The main effort: one defended enemy objective, the group sent against it and where its support should stand. */
interface MainEffort {
  readonly hexId: HexId;
  readonly defenders: number;
  readonly unitIds: ReadonlySet<PieceId>;
  /** The group member nearest the objective: HQs and trucks follow it so supply keeps up (12.3b). */
  readonly lead: HexId;
}

/** Taking enemy VP changes both scores; taking neutral VP changes only ours.
 * A held point has the same two-score exposure if the opponent takes it. */
const contestedVp = (objective: ObjectiveView): number => objective.points * (objective.controllerId === null ? 1 : 2);

/**
 * Replays showed that defended objectives were never taken: both sides only picked up empty ones. Each step the
 * policy picks the defended enemy objective that is worth most for its distance and where enough friendly strength is
 * near, and sends the nearest units against it with HQs and SP following.
 */
const chooseMainEffort = (situation: Situation, w: HeuristicWeights): MainEffort | null => chooseEfforts(situation, w, 1)[0] ?? null;

/**
 * heuristic@11: up to `count` efforts, each against a different defended enemy objective with units not already given
 * to an earlier one. Replays of turn 1: the side moving first attacked one garrisoned objective with everything at
 * 24:1 while the units sent to the others, uncoordinated, stopped short of them.
 */
const chooseEfforts = (situation: Situation, w: HeuristicWeights, count: number): MainEffort[] => {
  // heuristic@85: the defender of an attack engagement forms none. From 49 positions where heuristic@79's defender sent
  // groups against objectives the attacker held, continued on common dice, the defender without them lost 2.5 ± 0.7 fewer
  // steps and ended 1.9 ± 0.9 VP better (docs/quality/evidence/ai-defender-assault-continuation-2026-10-18).
  if (situation.defending) return [];
  const efforts: MainEffort[] = [];
  const used = new Set<PieceId>();
  while (efforts.length < count) {
    const next = chooseEffort(situation, w, used, new Set(efforts.map(({ hexId }) => hexId)));
    if (!next) break;
    efforts.push(next);
    for (const unitId of next.unitIds) used.add(unitId);
  }
  return efforts;
};

/**
 * heuristic@86 (theaterAllocation, plan P11.8): the attacker of an attack engagement plans by theater. In 80 registered
 * Western Europe games against heuristic@85 it gained 2.70 [1.15, 4.25] VP a pair and 3.70 [2.31, 5.09] objective VP as
 * attacker in Game Turns 1-3 (docs/quality/evidence/ai-theater-untraced-games-2026-11-13). This step's allocation
 * (policies/theater.ts) gives the efforts, one per
 * defended objective in order of expected VP, and the captures of empty objectives; garrisons keep their objectives.
 * Groups reach their objective this step or the next; a group whose capture probability, discounted for waiting a
 * step, is below THEATER_MIN_PROBABILITY is dropped: its units keep the usual targets, which the allocation does not
 * value. The allocation also places HQs so that trace supply reaches each group's attack positions on its step; those
 * HQs move to their places (THEATER_HQ_ARRIVE, THEATER_HQ_PULL) instead of following the army, and the trucks feed them
 * as dry HQs; placed trucks unload at their drop, where a stager stops (the same pull). Effort slots it leaves go to the usual
 * multi-turn efforts with the remaining units. With the weight at 0 the attacker plays as heuristic@85.
 */
const THEATER_MIN_PROBABILITY = 0.25;
const THEATER_MOVE_BUDGET = 1500;
/** Score of a placed HQ ending where the allocation sends it this step, and per hex short of it: above the HQ's other terms. */
const THEATER_HQ_ARRIVE = 150;
const THEATER_HQ_PULL = 30;

/** defenderCut: hexes tried per step (each a rules query), cutting moves made per step, enemy stacks counted around a hex. */
const CUT_TRIES = 30;
const CUT_MOVES = 2;
const CUT_ENEMY_RADIUS = 4;

/**
 * defenderCut (bot-defender-counterattack): the defender of an attack engagement sends up to CUT_MOVES units no garrison
 * needs to hexes where their ZOC cuts the trace supply of at least w.defenderCut of the attacker's units, as far as it can
 * see them (`traceCut`, 4.9a). A hex is tried when the unit reaches it in Combat Mode this step, stays in its own trace
 * there, holds no enemy, has enemy stacks within CUT_ENEMY_RADIUS, and is no more exposed than the move scoring accepts
 * (threat at most its and its stack's strength times w.exposureSupport). Hexes near more enemy stacks are tried first,
 * no two adjacent (one unit's ZOC covers both), at most CUT_TRIES.
 */
const planCuts = (context: BotDecisionContext, situation: Situation, w: HeuristicWeights): { unitId: PieceId; hexId: HexId; cut: number }[] => {
  const garrisons = new Set(heldDefenders(situation, w).map(({ unit }) => unit.piece.id));
  const stacks = [...situation.enemy.values()].filter((stack) => stack.hasCombatUnit);
  const movers = situation.own.filter((unit) => situation.isCombatUnit(unit) && unit.piece.role === 'COMBAT' && !garrisons.has(unit.piece.id)
    && (unit.profile?.strength ?? 0) > 0
    && unit.piece.mode !== 'DG' && !unit.piece.statuses.includes('status:out-of-supply')
    && (context.actions.movementRange(unit.piece.id).length > 0 || context.actions.candidates('PAY_FUEL', unit.piece.id).length > 0))
    .sort((left, right) => String(left.piece.id).localeCompare(String(right.piece.id)));
  const options = new Map<string, { unit: OwnUnit; around: number }>();
  for (const unit of movers) {
    const traced = new Set(context.actions.traceCoverage(unit.piece.id).hexIds.map(String));
    const strength = Math.max(1, unit.profile?.strength ?? 1);
    for (const { hexId } of context.actions.projectedReach(unit.piece.id, unit.hexId, 'COMBAT')) {
      const hex = String(hexId);
      if (!traced.has(hex) || situation.enemy.has(hexId)) continue;
      const existing = options.get(hex);
      if (existing && (existing.unit.profile?.strength ?? 0) >= strength) continue;
      const around = stacks.filter((stack) => hexesBetween(stack.hexId, hexId) <= CUT_ENEMY_RADIUS).length;
      if (around === 0) continue;
      const support = situation.friendlyAt(hexId).reduce((total, other) => total + (other.profile?.strength ?? 0), 0);
      if (situation.threatAt(hexId) > (strength + support) * w.exposureSupport) continue;
      options.set(hex, { unit, around });
    }
  }
  const tried: { hexId: string; unit: OwnUnit; cut: number }[] = [];
  for (const [hexId, { unit }] of [...options].sort((left, right) => right[1].around - left[1].around || left[0].localeCompare(right[0]))) {
    if (tried.length >= CUT_TRIES) break;
    if (tried.some((other) => hexesBetween(other.hexId, hexId) <= 1)) continue;
    tried.push({ hexId, unit, cut: context.actions.traceCut(unit.piece.id, hexId as HexId, 'COMBAT').length });
  }
  const plan: { unitId: PieceId; hexId: HexId; cut: number }[] = [];
  for (const { hexId, unit, cut } of tried.filter(({ cut: count }) => count >= w.defenderCut).sort((left, right) => right.cut - left.cut || left.hexId.localeCompare(right.hexId))) {
    if (plan.length >= CUT_MOVES) break;
    if (plan.some((other) => other.unitId === unit.piece.id || hexesBetween(other.hexId, hexId) <= 2)) continue;
    plan.push({ unitId: unit.piece.id, hexId: hexId as HexId, cut });
  }
  return plan;
};

const theaterEfforts = (context: BotDecisionContext, situation: Situation, facts: BotGameFacts, w: HeuristicWeights, notes: StepNotes): MainEffort[] => {
  const garrisons = new Set(heldDefenders(situation, w).map(({ unit }) => unit.piece.id));
  const knowledge = knowledgeOf(facts);
  const discount = nextTurnDiscount(context.view.projection?.sequence.gameTurn ?? 1, situation.turnsLeft);
  // Trucks kept for this step's relief runs, the nearest one per cut-off group, are not the allocation's to send.
  notes.relief ??= { hexIds: reliefTargets(context, situation, w), sent: new Map(), delivered: new Set() };
  const reliefHexes = notes.relief.hexIds;
  const nearestRelief = (hexId: HexId) => Math.min(...reliefHexes.map((relief) => hexesBetween(hexId, relief)));
  // extenderPlan: the trucks gathering for the Extender are not the allocation's either.
  const forExtender = notes.extender?.truckIds ?? [];
  const reserved = reliefHexes.length === 0 ? [] : situation.own.filter(({ piece }) => piece.role === 'TRUCK' && !forExtender.includes(piece.id))
    .sort((left, right) => nearestRelief(left.hexId) - nearestRelief(right.hexId) || String(left.piece.id).localeCompare(String(right.piece.id)))
    .slice(0, reliefHexes.length).map(({ piece }) => piece.id);
  const canFuelUnit = new Map<PieceId, boolean>();
  const hasFuelFor = (unit: OwnUnit): boolean => {
    let value = canFuelUnit.get(unit.piece.id);
    if (value === undefined) {
      value = combatUnitHasFuel(context, facts, unit, context.actions.feedCoverage(unit.piece.id));
      canFuelUnit.set(unit.piece.id, value);
    }
    return value;
  };
  const plan = allocateTheater(situation, context.actions, new Set([...garrisons, ...reserved, ...forExtender]), (piece) => knowledge.profile(piece)?.actionRating ?? 0, discount,
    (unit, hexId, defended) => combatUnitMode(situation, facts, unit, { hexId, purpose: defended ? 'ASSAULT' : 'CAPTURE' }, w, hasFuelFor(unit)),
    (truck) => truckCapacityTokens(facts, truck), w.hqBridge > 0,
    // exploitationFixedLogistics: trucks and HQs do not move in the Exploitation Phase (11.0a), so nothing they would bring counts.
    !(w.exploitationFixedLogistics > 0 && context.view.projection?.sequence.phase !== 'MOVEMENT'),
    w.hqAdvanceTrace, THEATER_MIN_PROBABILITY,
    (unit, mode) => {
      const face: 'combat' | 'move' = mode === 'COMBAT' ? 'combat' : mode === 'MOVE' || mode === 'STRAT' ? 'move' : (unit.piece.currentFaceId === 'combat' ? 'combat' : 'move');
      return !needsFuelOnFace(facts, unit, face) || hasFuelFor(unit);
    });
  const groups = plan.groups.filter(({ chance }) => chance >= THEATER_MIN_PROBABILITY);
  const hqs = plan.hqs.filter(({ objective }) => groups.some(({ hexId }) => hexId === objective));
  const trucks = plan.trucks.filter(({ objective }) => groups.some(({ hexId }) => hexId === objective));
  // hqBridge: an HQ no group uses goes where it draws SP no front unit can draw and throws it on to the front.
  const bridges = plan.bridges.filter(({ hqId }) => !hqs.some((placement) => placement.hqId === hqId));
  // hqAdvanceTrace: an HQ no group or bridge uses moves where its throw brings uncovered open objectives into trace.
  const traceAdvances = plan.traceAdvances.filter(({ hqId }) => !hqs.some((placement) => placement.hqId === hqId) && !bridges.some((b) => b.hqId === hqId));
  notes.hqPlan = new Map([...hqs.map((placement) => [placement.hqId, placement] as const),
    ...bridges.map(({ hqId, hexId }) => [hqId, { hqId, objective: hexId, turn: 1, hexId, moveTo: hexId } as HqPlacement] as const),
    ...traceAdvances.map(({ hqId, hexId }) => [hqId, { hqId, objective: hexId, turn: 1, hexId, moveTo: hexId } as HqPlacement] as const)]);
  notes.truckPlan = new Map(trucks.map((placement) => [placement.truckId, placement]));
  notes.stagers = new Map(trucks.map(({ stagerId, drop }) => [stagerId, drop]));
  notes.theaterObjectives = new Map(groups.flatMap(({ hexId, unitIds }) => unitIds.map((id) => [id, hexId] as const)));
  // A stager outside its group (a unit no group uses) heads for the group's objective, so that it moves in the mode its reach was planned in.
  notes.stagerTargets = new Map(trucks.filter(({ stagerId }) => !notes.theaterObjectives!.has(stagerId))
    .map(({ stagerId, objective }) => [stagerId, { hexId: objective, purpose: situation.enemy.get(objective)?.hasCombatUnit ? 'ASSAULT' : 'CAPTURE' } as Target]));
  notes.theaterUnits = new Set([...groups.flatMap(({ unitIds }) => unitIds), ...notes.hqPlan.keys(), ...notes.stagers.keys()]);
  const efforts: MainEffort[] = groups.filter(({ defended }) => defended).slice(0, w.assaultMaxEfforts).map(({ hexId, unitIds }) => ({
    hexId, defenders: situation.enemy.get(hexId)?.strength ?? 0, unitIds: new Set(unitIds), lead: hexId,
  }));
  notes.captures = new Map(groups.filter(({ defended }) => !defended).flatMap(({ hexId, unitIds }) => unitIds.map((id) => [id, hexId] as const)));
  const used = new Set<PieceId>([...efforts.flatMap(({ unitIds }) => [...unitIds]), ...notes.captures.keys(), ...notes.stagers.keys()]);
  while (efforts.length < w.assaultMaxEfforts) {
    const next = chooseEffort(situation, w, used, new Set(efforts.map(({ hexId }) => hexId)));
    if (!next) break;
    efforts.push(next);
    for (const unitId of next.unitIds) used.add(unitId);
  }
  debug?.(`THEATER ${groups.map(({ hexId, unitIds, chance, turn, column }) => `${hexId}:${unitIds.length}u p${chance.toFixed(2)} t${turn}${column ? ` c${column.index}${column.line}` : ''}`).join(' ')}`
    + hqs.map(({ hqId, moveTo, hexId, objective, turn }) => ` HQ ${hqId}>${moveTo}>${hexId}@${objective}/t${turn}`).join('')
    + trucks.map(({ truckId, drop, objective, tokens, stagerId }) => ` TRUCK ${truckId}>${drop}@${objective}#${tokens}T/${stagerId}`).join('')
    + bridges.map(({ hqId, hexId, tokens }) => ` BRIDGE ${hqId}>${hexId}#${tokens}T`).join('')
    + traceAdvances.map(({ hqId, hexId, vp }) => ` ADVTRACE ${hqId}>${hexId}#${vp}VP`).join('')
    + plan.groups.filter((group) => !groups.includes(group)).map(({ hexId, unitIds, chance, turn }) => ` drop=${hexId}/${unitIds.length}u/p${chance.toFixed(2)}/t${turn}`).join(''));
  return efforts;
};

/** What a truck carries when full (13.2a: 4T a Transport Point), from its size on the map or its printed counter. */
const truckCapacityTokens = (facts: BotGameFacts, truck: OwnUnit): number => {
  const size = truck.piece.statusValues.find(({ statusDefinitionId }) => statusDefinitionId === 'status:transport-points')?.value;
  return Number(size ?? knowledgeOf(facts).definition(truck.piece)?.counter?.transportPoints ?? 0) * 4;
};

/** Enemy combat hexes with at least one adjacent friendly combat unit (targets about to be attacked). */
const engagedEnemyHexes = (situation: Situation): readonly HexId[] => {
  const combat = situation.own.filter((unit) => situation.isCombatUnit(unit));
  return [...situation.enemy.values()]
    .filter((stack) => stack.hasCombatUnit && combat.some((unit) => hexesBetween(unit.hexId, stack.hexId) === 1))
    .map(({ hexId }) => hexId);
};

/** 12.5a: whether `unit` needs fuel on its printed `faceId` (`combat` / `move`). */
const needsFuelOnFace = (facts: BotGameFacts, unit: OwnUnit, faceId: string): boolean => {
  const definition = knowledgeOf(facts).definition(unit.piece);
  const face = definition?.faces.find(({ id }) => id === faceId) ?? definition?.faces[0];
  return ['mobility:truck', 'mobility:tracked'].includes(String(face?.mobilityClassDefinitionId));
};

/**
 * OCS 5.4 / 10.1: Artillery has ~2x barrage strength on its Combat side (e.g. 25 vs 13 / 17 vs 9) but lower MA (3-5 vs 14).
 * Zero-regret mode selection: compare the best destination reachable in COMBAT mode vs MOVE mode using `scoreDestination`.
 * Switch to COMBAT mode ONLY when COMBAT mode achieves essentially the same tactical position as MOVE mode (within 2 pts,
 * so guns NEVER lag behind an advance or abandon the main front for a side skirmish) AND that position is a safe, escorted,
 * supplied firing hex in range of the enemy. Otherwise use MOVE mode (14 MP).
 */
const artilleryUnitMode = (
  context: BotDecisionContext, situation: Situation, facts: BotGameFacts, unit: OwnUnit,
  front: HexId | null, effort: MainEffort | null, engaged: readonly HexId[],
  reach: ReadonlySet<string>, direct: ReadonlySet<string>, feeds: readonly FeedSource[],
  notes: StepNotes, w: HeuristicWeights, opponentTurnRemains: boolean,
): OcsMode => {
  const range = Math.max(1, unit.profile?.range ?? 1);
  const safeFiringHex = (hexId: HexId): boolean => {
    const dist = situation.nearestEnemy(hexId).distance;
    if (dist < 2 || dist > range) return false;
    const escorted = situation.friendlyAt(hexId).some((other) => other.piece.id !== unit.piece.id && situation.isCombatUnit(other));
    if (!escorted && dist <= w.artilleryEscortDistance) return false;
    return reach.has(hexId) || feedSourceFor(notes, feeds, unit, hexId) !== null;
  };
  const currentFace = unit.piece.currentFaceId === 'combat' ? 'combat' : 'move';
  const currentNeedsFuel = needsFuelOnFace(facts, unit, currentFace);
  // On a motorized face, check actual movementRange or PAY_FUEL; on a free-moving Leg face, check whether a dump reaches
  // this hex so flipping to a motorized Move face will actually be able to pay fuel instead of stranding at 0 MP.
  const hasFuelOption = (currentNeedsFuel && context.actions.movementRange(unit.piece.id).length > 0)
    || context.actions.candidates('PAY_FUEL', unit.piece.id).length > 0
    || (!currentNeedsFuel && feeds.some(({ tokens, hexIds }) => tokens > 0 && hexIds.includes(unit.hexId)));
  const canMoveCombat = !needsFuelOnFace(facts, unit, 'combat') || hasFuelOption;
  const canMoveMove = !needsFuelOnFace(facts, unit, 'move') || hasFuelOption;
  // Never flip an unfueled towed gun off its free-moving Leg Combat face onto its immobile Truck Move face.
  if (!canMoveMove && canMoveCombat) return 'COMBAT';
  const scoreHex = (hexId: HexId): number => sum(scoreDestination(
    situation, unit, undefined, hexId === unit.hexId ? [unit.hexId] : [unit.hexId, hexId],
    notes, reach, direct, front, w, feeds, opponentTurnRemains, effort, engaged,
  ));
  const bestOf = (hexes: readonly HexId[]): { hexId: HexId; score: number } => {
    let best = { hexId: unit.hexId, score: scoreHex(unit.hexId) };
    for (const hexId of hexes) {
      if (hexId === unit.hexId) continue;
      const score = scoreHex(hexId);
      if (score > best.score) best = { hexId, score };
    }
    return best;
  };
  const combatBest = bestOf(canMoveCombat ? context.actions.projectedReach(unit.piece.id, unit.hexId, 'COMBAT').map(({ hexId }) => hexId) : []);
  if (!safeFiringHex(combatBest.hexId)) return 'MOVE';
  const moveBest = bestOf(canMoveMove ? context.actions.projectedReach(unit.piece.id, unit.hexId, 'MOVE').map(({ hexId }) => hexId) : []);
  return combatBest.score >= moveBest.score - 2 ? 'COMBAT' : 'MOVE';
};

/** Printed Movement Allowance (in whole MP) of `unit` on its Move face (5.4). */
const moveFaceMa = (facts: BotGameFacts, unit: OwnUnit): number => {
  const definition = knowledgeOf(facts).definition(unit.piece);
  const face = definition?.faces.find(({ id }) => id === 'move') ?? definition?.faces[0];
  const full = face?.steps.reduce((best, step) => step.remainingSteps > best.remainingSteps ? step : best);
  const step = unit.piece.remainingSteps === null ? full : face?.steps.find(({ remainingSteps }) => remainingSteps === unit.piece.remainingSteps) ?? full;
  return Number(step?.movementPointTicks ?? 0) / 4;
};

/** Whether `unit` is already fueled or can draw fuel for a motorized face this step (12.5a). */
const combatUnitHasFuel = (context: BotDecisionContext, facts: BotGameFacts, unit: OwnUnit, feeds: readonly FeedSource[]): boolean => {
  const currentFace = unit.piece.currentFaceId === 'combat' ? 'combat' : 'move';
  const currentNeedsFuel = needsFuelOnFace(facts, unit, currentFace);
  return (currentNeedsFuel && context.actions.movementRange(unit.piece.id).length > 0)
    || context.actions.candidates('PAY_FUEL', unit.piece.id).length > 0
    || (!currentNeedsFuel && feeds.some(({ tokens, hexIds }) => tokens > 0 && hexIds.includes(unit.hexId)));
};

/** The mode a combat unit takes as it begins to move (5.4): Combat near the enemy or its assault, Strat far behind. */
const combatUnitMode = (situation: Situation, facts: BotGameFacts, unit: OwnUnit, target: Target | undefined, w: HeuristicWeights, canFuel = true): OcsMode | null => {
  // Never flip an unfueled Leg-Combat / Truck-Move unit (e.g. US Inf Div, Ge PzGren) onto its immobile Truck face;
  // if already stranded on an unfueled Truck face, flip back to its free-moving Leg Combat face (12.5a).
  if (!canFuel && needsFuelOnFace(facts, unit, 'move') && !needsFuelOnFace(facts, unit, 'combat')) return 'COMBAT';
  const enemyDistance = situation.nearestEnemy(unit.hexId).distance;
  const assaultClose = target?.purpose === 'ASSAULT' && hexesBetween(unit.hexId, target.hexId) <= w.combatModeDistance + 1;
  const blockedCapture = target?.purpose === 'CAPTURE' && situation.enemy.get(target.hexId)?.hasCombatUnit
    && hexesBetween(unit.hexId, target.hexId) <= w.combatModeDistance;
  if (enemyDistance <= w.combatModeDistance || assaultClose || blockedCapture) return 'COMBAT';
  const motorized = needsFuelOnFace(facts, unit, 'move');
  const moveMa = moveFaceMa(facts, unit);
  const targetDist = target ? hexesBetween(unit.hexId, target.hexId) : 0;
  // Motorized/tracked units in Move Mode already cover ~1.5-2x MA along roads (15-25 hexes) with full defense strength;
  // entering Strat Mode within that range adds no useful reach while dropping defense to 0 (5.8b).
  const motorizedMoveSuffices = motorized && moveMa > 0 && (enemyDistance <= moveMa * 2 || targetDist <= moveMa * 1.5);
  if ((unit.profile?.movement ?? 0) > 0 && enemyDistance >= w.stratModeEnemyDistance && target
    && targetDist >= w.stratModeTargetDistance) return motorizedMoveSuffices ? 'MOVE' : 'STRAT';
  // Leave Strat Mode once closing on the enemy or target so the -60 strat-near-enemy penalty (<= 3)
  // cannot deadlock the unit at distance 4 with 0 combat strength and no ZOC.
  if (unit.piece.mode === 'STRAT' && (enemyDistance <= w.stratSafeDistance + 2
    || !target || targetDist < w.stratModeTargetDistance || motorizedMoveSuffices)) return 'MOVE';
  return null;
};

const chooseEffort = (situation: Situation, w: HeuristicWeights, used: ReadonlySet<PieceId>, taken: ReadonlySet<HexId>): MainEffort | null => {
  const me = situation.playerId;
  const combat = situation.own.filter((unit) => situation.isCombatUnit(unit));
  const garrisons = new Set(heldDefenders(situation, w).map(({ unit }) => unit.piece.id));
  let best: { hexId: HexId; defenders: number; units: OwnUnit[]; value: number } | null = null;
  for (const objective of situation.objectives) {
    if (objective.controllerId === me || taken.has(objective.hexId)) continue;
    const enemy = situation.enemy.get(objective.hexId);
    if (!enemy?.hasCombatUnit || enemy.strength <= 0) continue;
    const available = combat.filter((unit) => !garrisons.has(unit.piece.id) && !used.has(unit.piece.id) && hexesBetween(unit.hexId, objective.hexId) <= w.assaultReach)
      .sort((left, right) => hexesBetween(left.hexId, objective.hexId) - hexesBetween(right.hexId, objective.hexId) || String(left.piece.id).localeCompare(String(right.piece.id)));
    const units: OwnUnit[] = [];
    let strength = 0;
    for (const unit of available) {
      if (strength >= enemy.strength * w.assaultRatio || units.length >= w.assaultMaxUnits) break;
      units.push(unit);
      strength += unit.profile?.strength ?? 0;
    }
    if (units.length === 0 || strength < enemy.strength * w.assaultRatio) continue;
    const distance = units.reduce((total, unit) => total + hexesBetween(unit.hexId, objective.hexId), 0) / units.length;
    const value = contestedVp(objective) / (1 + distance / 4);
    if (!best || value > best.value) best = { hexId: objective.hexId, defenders: enemy.strength, units, value };
  }
  if (!best) return null;
  const lead = [...best.units].sort((left, right) => hexesBetween(left.hexId, best!.hexId) - hexesBetween(right.hexId, best!.hexId))[0]!.hexId;
  return { hexId: best.hexId, defenders: best.defenders, unitIds: new Set(best.units.map(({ piece }) => piece.id)), lead };
};

interface StepNotes {
  readonly done: Set<PieceId>;
  readonly modeSet: Set<PieceId>;
  readonly fueled: Set<PieceId>;
  /** Each truck's leg this step; a truck with none plans one at its next decision. */
  readonly trucks: Map<PieceId, TruckLeg>;
  /** Tokens of each rear dump promised to a truck heading for it, and hexes where SP were unloaded this step (12.2a: not loadable again). */
  readonly claims: { readonly tokens: Map<HexId, number>; readonly unloaded: Set<HexId> };
  /** Tokens still unpromised in each friendly dump or truck cargo, by its id: units ending out of trace eat from them (12.6c). */
  feedBudget: Map<string, number> | null;
  targets: Map<PieceId, Target> | null;
  effort?: MainEffort | null;
  /** Further efforts beyond the main one (heuristic@11): their units assault, HQs and SP still follow the main one. */
  secondary?: readonly MainEffort[];
  /** Units of the theater allocation's groups: they get the full list of move candidates (theaterAllocation). */
  theaterUnits?: ReadonlySet<PieceId>;
  /** Empty objectives the theater allocation sends units to take this step (theaterAllocation). */
  captures?: ReadonlyMap<PieceId, HexId>;
  /** HQs the theater allocation sends to throw supply to its groups' attack positions, by HQ (theaterAllocation). */
  hqPlan?: ReadonlyMap<PieceId, HqPlacement>;
  /** Trucks the theater allocation sends to unload SP for its next-step groups, by truck (theaterAllocation). */
  truckPlan?: ReadonlyMap<PieceId, TruckPlacement>;
  /** Tokens railed into each hex this step: they cannot be loaded again this phase (12.2a; theaterAllocation reads it). */
  railedTo?: Map<HexId, number>;
  /** Placed trucks that have unloaded this step: they go back to the usual shuttle (theaterAllocation). */
  truckDelivered?: Set<PieceId>;
  /** Group members that stop at a planned truck drop this step, so the SP can be unloaded there (13.2f; theaterAllocation). */
  stagers?: ReadonlyMap<PieceId, HexId>;
  /** theaterAllocation: the target of a stager that belongs to no group. */
  stagerTargets?: ReadonlyMap<PieceId, Target>;
  /** theaterAllocation: Tokens last seen in each dump, so SP a placed truck unloads this step count for the units that move after it. */
  feedSeen?: Map<string, number>;
  /** defenderCut: the hex each defender unit sent to cut the attacker's supply stops in this step (bot-defender-counterattack). */
  cutPlan?: ReadonlyMap<PieceId, HexId>;
  /** The objective of each unit of a theater group: it may leave trace for its attack position there if it can eat (12.6c). */
  theaterObjectives?: ReadonlyMap<PieceId, HexId>;
  /** Cut-off groups that need a supply run this step, the trucks already sent to each, and the dedicated relief trucks (heuristic@7). */
  relief?: { readonly hexIds: readonly HexId[]; readonly sent: Map<HexId, PieceId>; readonly delivered: Set<HexId>; trucks?: Map<PieceId, HexId> };
  /** Nothing more is worth sending by rail this step (heuristic@12). */
  railDone?: boolean;
  /**
   * heuristic@79: combat units that want to move and need fuel (12.5a) but have no way to pay it: no dump draws to them and
   * no HQ backed by a dump throws to them. Trucks, which move last, unload beside them.
   */
  readonly stranded: Map<PieceId, HexId>;
  /** heuristic@79: hexes within draw range (12.3a) of a station SP can be railed to this step. */
  railDraw?: ReadonlySet<string>;
  /** Direct dump draw hexes (12.3a): where an HQ can draw SP itself to throw on (12.3b prohibits HQ daisy-chaining). */
  directDumpHexes?: ReadonlySet<string>;
  /** heuristic@79: HQs no dump reaches when the trucks move, by hex, with the front strength each would throw to. */
  dryHqs?: Map<HexId, number>;
  /** heuristic@79: units an HQ that has already moved this step will throw to (12.3b); the next HQ covers others. */
  readonly hqCovered: Set<PieceId>;
  /** Nothing more is worth shipping this step (19.0f). */
  seaDone?: boolean;
  /** extenderPlan: the site and trucks of the side's Extender this step (null: none planned). */
  extender?: ExtenderPlan | null;
  /** extenderPlan: the Extender was formed this step; its other trucks go back to hauling. */
  extenderFormed?: boolean;
}

/** What a truck is doing this Movement Segment (heuristic@78). Its actions run back to back (6.1g), leg after leg. */
type TruckLeg =
  /** Drive to a rear dump and fill up there; `claimed` Tokens of it are promised to this truck. */
  | { readonly kind: 'FETCH'; readonly pickup: HexId; readonly claimed: number }
  /** Loaded: drive to a drop it can reach with the MP to unload (`drop`, once chosen), and unload everything there. */
  | { readonly kind: 'DELIVER'; readonly drop: HexId | null }
  /** Loaded for a cut-off group (heuristic@7): drive beside it once, then unload or stop. */
  | { readonly kind: 'RELIEF'; readonly hexId: HexId; readonly driven: boolean }
  | { readonly kind: 'DONE' };

const notesOf = (context: BotDecisionContext): StepNotes => {
  let notes = context.memory.notes.get('heuristic') as StepNotes | undefined;
  if (!notes) {
    notes = { done: new Set(), modeSet: new Set(), fueled: new Set(), trucks: new Map(), claims: { tokens: new Map(), unloaded: new Set() }, feedBudget: null, targets: null, stranded: new Map(), hqCovered: new Set() };
    context.memory.notes.set('heuristic', notes);
  }
  return notes;
};

const decision = (action: GameAction, intent: string, breakdown: readonly BotScoreTerm[] = [], alternatives: readonly GameAction[] = []): BotDecision => ({
  action, intent, score: breakdown.reduce((total, { value }) => total + value, 0), breakdown,
  alternatives: alternatives.filter((other) => other !== action).slice(0, 3),
});

const advance = (context: BotDecisionContext, why: string): BotDecision | null => {
  const [end] = context.actions.candidates('ADVANCE_SEQUENCE');
  return end ? decision(end, `end step: ${why}`) : null;
};

const reOf = (unit: OwnUnit): number => unit.profile?.re ?? 0;

// ─── Operational plan: where each unit goes this step ──────────────────────────────────────────

const planTargets = (situation: Situation, coverage: ReadonlySet<string>, unitCoverage: (unit: OwnUnit) => ReadonlySet<string>, w: HeuristicWeights, efforts: readonly MainEffort[], fedAt: ReadonlySet<string>, protectedIds?: ReadonlySet<PieceId>): Map<PieceId, Target> => {
  const me = situation.playerId;
  const targets = new Map<PieceId, Target>();
  for (const { unit, hexId } of heldDefenders(situation, w)) targets.set(unit.piece.id, { hexId, purpose: 'GARRISON' });
  for (const effort of efforts) for (const unitId of effort.unitIds) targets.set(unitId, { hexId: effort.hexId, purpose: 'ASSAULT' });
  const combat = situation.own.filter((unit) => situation.isCombatUnit(unit));
  // Held objectives keep a garrison (an occupied hex cannot be entered without a fight); others are worth taking.
  const wanted: { readonly hexId: HexId; readonly value: number; readonly purpose: Target['purpose']; readonly limit: number }[] = situation.objectives.map((objective) => {
    const threat = situation.threatAt(objective.hexId);
    const mine = objective.controllerId === me;
    const garrisoned = situation.friendlyAt(objective.hexId).some((unit) => situation.isCombatUnit(unit));
    return {
      hexId: objective.hexId,
      // Holding is cheaper than retaking: an empty or threatened objective's garrison is worth more than a new capture.
      value: !mine ? contestedVp(objective)
        : contestedVp(objective) * (!garrisoned ? w.garrisonEmpty : threat > 0 || situation.turnsLeft <= 2 ? w.garrisonThreatened : w.garrisonCalm),
      purpose: mine ? 'GARRISON' : 'CAPTURE',
      // A garrison is one unit, two under threat; an attack brings enough to beat what is there.
      limit: mine ? holdLimit(situation, objective.hexId, threat, w) : w.captureBaseUnits + Math.ceil((situation.enemy.get(objective.hexId)?.strength ?? 0) / w.captureStrengthPerUnit),
    };
  });
  // Enemy stacks next to what we hold (objectives, HQs, dumps) cut supply and take empty objectives: hunt them.
  const anchors = [
    ...situation.objectives.filter(({ controllerId }) => controllerId === me).map(({ hexId }) => hexId),
    ...situation.own.filter(({ piece }) => piece.role === 'HQ' || piece.role === 'DUMP').map(({ hexId }) => hexId),
  ];
  for (const stack of situation.enemy.values()) {
    if (!stack.hasCombatUnit) continue;
    if (stack.strength === 0 && stack.pieces.some(p => p.role === 'REPLACEMENT')) continue;
    // A weak stack near our units (an objective garrison) blocks our trace with its ZOC: clear it first.
    if (stack.strength <= w.clearStrength && combat.some((unit) => hexesBetween(unit.hexId, stack.hexId) <= w.clearRadius)) {
      wanted.push({ hexId: stack.hexId, value: w.clearValue, purpose: 'HUNT', limit: 1 });
      continue;
    }
    // Behind our lines: inside our trace supply area with our combat units close by.
    const infiltrated = coverage.has(stack.hexId) && combat.some((unit) => hexesBetween(unit.hexId, stack.hexId) <= w.huntInfiltrationRadius);
    if (!infiltrated && !anchors.some((hexId) => hexesBetween(hexId, stack.hexId) <= w.huntAnchorRadius)) continue;
    wanted.push({ hexId: stack.hexId, value: w.huntValue, purpose: 'HUNT', limit: 1 + Math.ceil(stack.strength / w.huntStrengthPerUnit) });
  }
  const assigned = new Map<HexId, number>();
  for (const target of targets.values()) if (target.purpose === 'GARRISON') assigned.set(target.hexId, (assigned.get(target.hexId) ?? 0) + 1);
  // heuristic@11: the only garrison of a held objective stays on it. Replays of heuristic@10 games: 40 of 90 objectives
  // lost while empty had been left by their only garrison sent to hunt a weak enemy stack nearby.
  for (const objective of situation.objectives) {
    if (objective.controllerId !== me) continue;
    if (assigned.has(objective.hexId)) continue;
    const garrison = situation.friendlyAt(objective.hexId).filter((unit) => situation.isCombatUnit(unit) && !targets.has(unit.piece.id))
      .sort((left, right) => (left.profile?.strength ?? 0) - (right.profile?.strength ?? 0) || String(left.piece.id).localeCompare(String(right.piece.id)))[0];
    if (!garrison) continue;
    targets.set(garrison.piece.id, { hexId: objective.hexId, purpose: 'GARRISON' });
    assigned.set(objective.hexId, 1);
  }
  // A unit out of trace supply with no SP close by goes back to supply first (12.8 attrition), unless it holds an objective.
  const fed = (hexId: HexId) => fedAt.has(hexId);
  // Out of supply at the Supply Phase means an Attrition roll every turn (12.8b): only the last turns justify starving
  // on an objective; earlier even a garrison goes back to supply.
  if (situation.turnsLeft > 2) {
    for (const unit of combat) {
      const own = unitCoverage(unit);
      if (own.size === 0 || own.has(unit.hexId) || fed(unit.hexId)) continue;
      // The only unit on an objective we hold waits for a supply run rather than leave the objective empty (heuristic@8).
      if (holdsAlone(situation, unit) && situation.own.some(({ piece, hexId }) => piece.role === 'TRUCK' && (piece.carriedTokens ?? 0) > 0
        && hexesBetween(hexId, unit.hexId) <= w.holdTruckReach)) continue;
      // Units allocated by theaterAllocation (with HQ or truck supply) and stagers keep their theater target.
      if (protectedIds?.has(unit.piece.id)) continue;
      // The assault group stays forward while an HQ is close enough to throw supply to it (12.3b).
      if (efforts.some(({ unitIds }) => unitIds.has(unit.piece.id)) && situation.own.some(({ piece, hexId }) => piece.role === 'HQ' && hexesBetween(hexId, unit.hexId) <= 3)) continue;
      let back: HexId | null = null;
      let best = Number.POSITIVE_INFINITY;
      for (const hexId of own) {
        const distance = hexesBetween(unit.hexId, hexId);
        if (distance < best) { best = distance; back = hexId as HexId; }
      }
      if (back !== null) targets.set(unit.piece.id, { hexId: back, purpose: 'RESUPPLY' });
    }
  }
  // heuristic@75: a unit that cannot move (MA 0: garrisons, some engineers) only fills a slot in its own hex. Replays: an
  // MA 0 engineer took the one garrison slot of an empty 4 VP objective three hexes away, no mobile unit was sent, and
  // the enemy walked in.
  const reachable = (unit: OwnUnit, hexId: HexId) => (unit.profile?.movement ?? 1) > 0 || unit.hexId === hexId;
  const pairs = combat.flatMap((unit) => wanted.filter((entry) => reachable(unit, entry.hexId)).map((entry) => ({
    unit, entry, score: entry.value / (1 + hexesBetween(unit.hexId, entry.hexId) / Math.max(2, unit.profile?.movement ?? 4)),
  }))).sort((left, right) => right.score - left.score || String(left.unit.piece.id).localeCompare(String(right.unit.piece.id)));
  for (const { unit, entry } of pairs) {
    if (targets.has(unit.piece.id)) continue;
    const count = assigned.get(entry.hexId) ?? 0;
    if (count >= entry.limit) continue;
    targets.set(unit.piece.id, { hexId: entry.hexId, purpose: entry.purpose });
    assigned.set(entry.hexId, count + 1);
  }
  // In the last turn every spare unit goes for the nearest objective still to take, then the nearest held one.
  if (situation.turnsLeft <= 1) {
    for (const unit of combat) {
      if (targets.has(unit.piece.id)) continue;
      const nearest = [...situation.objectives].sort((left, right) =>
        Number(left.controllerId === me) - Number(right.controllerId === me) || hexesBetween(unit.hexId, left.hexId) - hexesBetween(unit.hexId, right.hexId))[0];
      if (nearest) targets.set(unit.piece.id, { hexId: nearest.hexId, purpose: nearest.controllerId === me ? 'GARRISON' : 'CAPTURE' });
    }
  }
  // Units with nothing to take or hold close with the nearest enemy.
  for (const unit of combat) {
    if (targets.has(unit.piece.id)) continue;
    const { stack } = situation.nearestEnemy(unit.hexId);
    if (stack) targets.set(unit.piece.id, { hexId: stack.hexId, purpose: 'FRONT' });
  }
  return targets;
};

/**
 * Units a held objective should have (heuristic@11): one, plus enough to bring the strength in the hex up to
 * `holdRatio` of the enemy strength that can reach it, at most `holdMaxExtra` more. Replays: the side's most attacked
 * stacks were the scenario's lone objective garrisons (MA 0, strength 1-2), attacked at high odds and the objective lost.
 */
const holdLimit = (situation: Situation, hexId: HexId, threat: number, w: HeuristicWeights): number => {
  const held = situation.friendlyAt(hexId).filter((unit) => situation.isCombatUnit(unit)).reduce((total, unit) => total + (unit.profile?.strength ?? 0), 0);
  const extra = Math.ceil(Math.max(0, threat * w.holdRatio - held) / w.holdStrengthPerUnit);
  return Math.max(threat > w.garrisonSecondUnitThreat ? 2 : 1, 1 + Math.min(w.holdMaxExtra, extra));
};

/** Reserve existing defenders before forming assaults, rather than sending them away and
 * asking distant units to replace them. Spare strength remains available for captures. */
const heldDefenders = (situation: Situation, w: HeuristicWeights): { readonly unit: OwnUnit; readonly hexId: HexId }[] => {
  const reserved: { unit: OwnUnit; hexId: HexId }[] = [];
  const enemyAnswer = situation.opponentTurnRemains;
  const empty: ObjectiveView[] = [];
  for (const objective of situation.objectives) {
    if (objective.controllerId !== situation.playerId) continue;
    const present = situation.friendlyAt(objective.hexId).filter(unit => situation.isCombatUnit(unit))
      .sort((a, b) => (a.profile?.strength ?? 0) - (b.profile?.strength ?? 0) || String(a.piece.id).localeCompare(String(b.piece.id)));
    const anchor = present.shift();
    if (!anchor) { empty.push(objective); continue; }
    reserved.push({ unit: anchor, hexId: objective.hexId });
    let strength = anchor.profile?.strength ?? 0;
    const required = enemyAnswer ? situation.threatAt(objective.hexId) * w.holdRatio : 0;
    for (const unit of present.reverse()) {
      if (strength >= required) break;
      reserved.push({ unit, hexId: objective.hexId });
      strength += unit.profile?.strength ?? 0;
    }
  }
  // heuristic@75: a held objective with nobody on it is taken by the first enemy unit that passes. Before efforts take
  // their units, the weakest mobile unit that can reach it this turn goes back. Replays: two divisions beside an empty
  // held 2 VP objective left for an assault, and the enemy walked in.
  if (enemyAnswer) {
    const taken = new Set(reserved.map(({ unit }) => unit.piece.id));
    for (const objective of empty.sort((a, b) => b.points - a.points || String(a.hexId).localeCompare(String(b.hexId)))) {
      if (situation.threatAt(objective.hexId) <= 0) continue;
      const unit = situation.own.filter(u => situation.isCombatUnit(u) && !taken.has(u.piece.id) && (u.profile?.movement ?? 0) > 0
        && hexesBetween(u.hexId, objective.hexId) <= u.profile!.movement)
        .sort((a, b) => (a.profile?.strength ?? 0) - (b.profile?.strength ?? 0) || hexesBetween(a.hexId, objective.hexId) - hexesBetween(b.hexId, objective.hexId)
          || String(a.piece.id).localeCompare(String(b.piece.id)))[0];
      if (!unit) continue;
      taken.add(unit.piece.id);
      reserved.push({ unit, hexId: objective.hexId });
    }
  }
  return reserved;
};

/**
 * Where the army is: the own combat unit with the most friendly combat strength within 3 hexes. HQs, dumps and
 * trucks head for it; their own scores keep them inside trace supply and away from the enemy, so an HQ that
 * follows a group that ran ahead of supply stops at the edge of trace and throws supply forward to it (12.3b).
 */
const armyCenter = (situation: Situation): HexId | null => {
  const combat = situation.own.filter((unit) => situation.isCombatUnit(unit));
  const scored = combat.map((unit) => ({
    unit,
    mass: combat.filter((other) => hexesBetween(other.hexId, unit.hexId) <= 3).reduce((total, other) => total + (other.profile?.strength ?? 0), 0),
  })).sort((left, right) => right.mass - left.mass || String(left.unit.piece.id).localeCompare(String(right.unit.piece.id)));
  return scored[0]?.unit.hexId ?? null;
};

/** Hex the front is at: the own combat unit nearest the enemy, near the main effort. */
const frontHex = (situation: Situation): HexId | null => {
  const combat = situation.own.filter((unit) => situation.isCombatUnit(unit));
  const sorted = [...combat].sort((left, right) => situation.nearestEnemy(left.hexId).distance - situation.nearestEnemy(right.hexId).distance
    || String(left.piece.id).localeCompare(String(right.piece.id)));
  return sorted[0]?.hexId ?? null;
};

// ─── Movement Segment ──────────────────────────────────────────────────────────────────────────

const destinationOf = (action: GameAction): HexId | null => action.kind === 'MOVE_PIECE' ? action.path.at(-1)! : null;

const scoreDestination = (
  situation: Situation,
  unit: OwnUnit,
  target: Target | undefined,
  path: readonly HexId[],
  notes: StepNotes,
  coverage: ReadonlySet<string> | null,
  direct: ReadonlySet<string>,
  front: HexId | null,
  w: HeuristicWeights,
  feeds: readonly FeedSource[],
  opponentTurnRemains: boolean,
  effort: MainEffort | null = null,
  engaged: readonly HexId[] = [],
): BotScoreTerm[] => {
  const me = situation.playerId;
  const destination = path.at(-1)!;
  const terms: BotScoreTerm[] = [];
  const add = (term: string, value: number) => { if (value !== 0) terms.push({ term, value }); };
  const strength = Math.max(1, unit.profile?.strength ?? 1);
  const threat = situation.threatAt(destination);
  const support = situation.friendlyAt(destination).filter((other) => other.piece.id !== unit.piece.id)
    .reduce((total, other) => total + (other.profile?.strength ?? 0), 0);
  const adjacentEnemy = situation.nearestEnemy(destination).distance <= 1;
  // theaterAllocation: a member of a group stops where its truck unloads (13.2f: SP go only where a combat unit is).
  const stage = notes.stagers?.get(unit.piece.id);
  if (stage !== undefined) add('theater-stage', destination === stage ? THEATER_HQ_ARRIVE : -hexesBetween(destination, stage) * THEATER_HQ_PULL);
  const cut = notes.cutPlan?.get(unit.piece.id);
  if (cut !== undefined) add('defender-cut', destination === cut ? THEATER_HQ_ARRIVE : -hexesBetween(destination, cut) * THEATER_HQ_PULL);
  // Passing through or stopping on an objective takes its control.
  for (const hexId of path.slice(1)) {
    const objective = situation.objectives.find((entry) => entry.hexId === hexId);
    if (!objective || objective.controllerId === me) continue;
    // A capture only lasts if someone stays: passing through leaves it empty for the enemy to take back. Staying
    // out of supply is no better (attrition every turn, 12.8b) until the last turns, when only the final owner counts.
    const supplied = coverage === null || coverage.has(hexId) || situation.turnsLeft <= 2;
    const kept = (hexId === destination && supplied)
      || situation.friendlyAt(hexId).some((other) => other.piece.id !== unit.piece.id && situation.isCombatUnit(other));
    add('capture', contestedVp(objective) * w.capture * (kept || !opponentTurnRemains ? 1 : w.passThroughShare));
  }
  // The only garrison of a held objective walking away hands it to the next enemy unit that passes.
  const origin = situation.objectives.find((entry) => entry.hexId === path[0] && entry.controllerId === me);
  if (origin && path.length > 1 && unit.piece.role === 'COMBAT' && opponentTurnRemains && (coverage === null || coverage.has(origin.hexId) || situation.turnsLeft <= 2)
    && !situation.friendlyAt(origin.hexId).some((other) => other.piece.id !== unit.piece.id && situation.isCombatUnit(other))) {
    add('abandon-objective', -contestedVp(origin) * w.abandonObjective);
  }
  // A token garrison does not replace the departing main defender. Charge only the added
  // defence shortfall, so spare troops remain free and the final second player can still attack.
  if (origin && path.length > 1 && unit.piece.role === 'COMBAT' && opponentTurnRemains) {
    const others = situation.friendlyAt(origin.hexId).filter(u => u.piece.id !== unit.piece.id && situation.isCombatUnit(u));
    if (others.length > 0) {
      const remaining = others.reduce((total, u) => total + (u.profile?.strength ?? 0), 0);
      const required = Math.max(1, situation.threatAt(origin.hexId) * w.holdRatio);
      const addedRisk = Math.max(0, required - remaining) - Math.max(0, required - remaining - strength);
      add('weaken-objective', -contestedVp(origin) * w.abandonObjective * Math.min(1, addedRisk / required));
    }
  }
  // Near the end a captured objective must stay occupied: the enemy moves after us and walks into empty ones.
  const endObjective = situation.objectives.find((entry) => entry.hexId === destination);
  if (endObjective && situation.turnsLeft <= 2 && opponentTurnRemains && unit.piece.role === 'COMBAT'
    && situation.friendlyAt(destination).every((other) => other.piece.id === unit.piece.id || !situation.isCombatUnit(other))) {
    add('hold-at-end', contestedVp(endObjective) * w.holdAtEnd);
  }
  const presentRe = situation.friendlyAt(destination)
    .filter((other) => other.piece.id !== unit.piece.id)
    .reduce((total, other) => total + reOf(other), 0);
  if (presentRe + reOf(unit) > STACKING_LIMIT_RE) add('overstack', -1000);
  if (unit.piece.role === 'COMBAT') {
    // Strat Mode units defend at 0 strength and lose their ZOC: keep them away from the enemy (5.8b).
    if (unit.piece.mode === 'STRAT' && opponentTurnRemains && situation.nearestEnemy(destination).distance <= w.stratSafeDistance) {
      add('strat-near-enemy', -w.stratNearEnemy);
    }
    // approachAttack (error list E6): a unit of no theater group whose target is a defended hex closes in beside it this step
    // without the crowding and exposure penalties that held such units two or three hexes short. The attacker of an attack
    // engagement only: in meeting engagements it lowered VP on the Western maps and raised it on the Eastern ones (S4.8),
    // and for the defender it was -0.39 +/- 0.50 a game (S5.2b; -1.17 on the Western maps).
    const approaching = w.approachAttack > 0 && situation.attack && !situation.defending && target !== undefined && ['ASSAULT', 'HUNT', 'CAPTURE'].includes(target.purpose)
      && (situation.enemy.get(target.hexId)?.hasCombatUnit ?? false) && hexesBetween(destination, target.hexId) === 1
      && !(notes.theaterObjectives?.has(unit.piece.id) ?? false);
    // One stack per hex does the job; more units in the same hex only make a better barrage target.
    if (path.length > 1 && !approaching) add('crowding', -presentRe * w.crowding);
    // The assault group gathers around the defended objective instead of shying away from it.
    const assaulting = target?.purpose === 'ASSAULT' && hexesBetween(destination, target.hexId) === 1;
    if (assaulting) add('assault-position', w.assaultPosition);
    if (target) {
      const progress = hexesBetween(path[0]!, target.hexId) - hexesBetween(destination, target.hexId);
      const progressWeight = target.purpose === 'FRONT' ? w.progressFront
        : ['CAPTURE', 'GARRISON', 'ASSAULT'].includes(target.purpose) ? w.progressObjective : w.progressTarget;
      // Allocation knows a target's VP, but distance progress must value it too: one
      // hex toward a major objective is worth more than one toward a minor point.
      // Normalize by the public map mean, preserving the base scale on uniform maps.
      const objective = target.purpose === 'CAPTURE' || target.purpose === 'ASSAULT'
        ? situation.objectives.find(o => o.hexId === target.hexId) : undefined;
      const meanPoints = situation.objectives.reduce((total, o) => total + o.points, 0) / Math.max(1, situation.objectives.length);
      const valueScale = objective && meanPoints > 0 ? objective.points / meanPoints : 1;
      add('progress', progress * progressWeight * valueScale);
      // A hunter stops beside its quarry, ready to attack.
      if (target.purpose === 'HUNT' && hexesBetween(destination, target.hexId) === 1) add('hunt', w.huntAdjacent);
      if (target.purpose === 'GARRISON' && destination === target.hexId && opponentTurnRemains) add('garrison', w.garrisonStay);
    }
    if (adjacentEnemy && !assaulting) {
      const enemy = situation.nearestEnemy(destination).stack!;
      // Close in only where an attack has a chance; otherwise keep a hex away.
      add('contact', (strength + support) >= enemy.strength * w.contactRatio && unit.piece.mode === 'COMBAT'
        ? w.contactGood : -w.contactBad);
    }
    if (!approaching) add('exposure', -Math.max(0, threat - (strength + support) * w.exposureSupport));
    // Out of trace supply a unit must eat SP or suffer attrition (12.8): stay inside, except to grab VP at the end.
    // Beyond trace a unit can still eat from SP close by (12.3a, a dump or a loaded truck), if that SP is not already
    // promised to other units ending out of trace this step: only unfed ground is dangerous.
    if (coverage && !coverage.has(destination)) {
      // At its drop a stager eats what its truck unloads there this step.
      const fed = destination === stage || feedSourceFor(notes, feeds, unit, destination) !== null;
      // heuristic@11: only the last turn (not the last two) excuses starving: a unit out of supply on turn 7 rolls
      // Attrition on turns 7 and 8 (12.8b).
      add('out-of-supply', situation.turnsLeft <= 0 || fed ? -w.outOfSupplyFed : -w.outOfSupply);
    }
    // Supply that depends on an HQ's throw is lost when the HQ moves or falls: prefer direct trace.
    else if (!direct.has(destination) && situation.turnsLeft > 1) add('hq-dependent-supply', -w.hqDependentSupply);
  } else if (unit.piece.role === 'HQ') {
    const placed = notes.hqPlan?.get(unit.piece.id);
    if (placed) add('theater-hq', destination === placed.moveTo ? THEATER_HQ_ARRIVE : -hexesBetween(destination, placed.moveTo) * THEATER_HQ_PULL);
    else if (front) add('with-army', -hexesBetween(destination, front) * w.hqWithArmy);
    if (situation.nearestEnemy(destination).distance <= 2) add('hq-exposed', -w.hqExposed);
    if (coverage && !coverage.has(destination)) add('out-of-supply', -w.hqOutOfSupply);
    // heuristic@79: an HQ exists to throw supply (12.3b). It stays where SP can reach it directly this turn (12.3a/12.3b:
    // HQs cannot daisy-chain off another HQ's throw), or a station within draw range that Rail Cap fills after the HQs move (13.3c).
    const supplied = (notes.directDumpHexes?.has(String(destination))
        ?? feeds.some(({ tokens, hexIds }) => tokens > 0 && hexIds.includes(destination)))
      || (notes.railDraw?.has(String(destination)) ?? false);
    if (!supplied) add('off-rail-draw', -w.hqOffRail);
    // heuristic@79: each HQ throws to a part of the front the HQs before it do not reach, instead of all following one point;
    // half as much where no SP can reach the HQ.
    add('cover', uncoveredFrontStrength(situation, notes, unit, destination) * w.hqCover * (supplied ? 1 : 0.5));
    add('exposure', -threat * w.hqExposure);
  } else if (unit.piece.role === 'ARTILLERY') {
    const distance = situation.nearestEnemy(destination).distance;
    const range = Math.max(1, unit.profile?.range ?? 1);
    add('in-range', distance >= 2 && distance <= range ? w.artilleryInRange : -Math.max(0, distance - range) * w.artilleryBeyondRange);
    // Fire where the army fights, not at whatever enemy is nearest somewhere else on the map.
    if (front) add('with-army', -Math.max(0, hexesBetween(destination, front) - range - 1) * w.artilleryWithArmy);
    if (distance <= 1) add('artillery-exposed', -w.artilleryExposed);
    // Artillery defends poorly (13.4b: 1 strength): close to the enemy it must stand with friendly combat units.
    const escorted = situation.friendlyAt(destination).some((other) => other.piece.id !== unit.piece.id && situation.isCombatUnit(other));
    if (!escorted && distance <= w.artilleryEscortDistance) add('artillery-unescorted', -w.artilleryUnescorted);
    if (escorted && distance >= 2 && distance <= range) {
      if (effort !== null && hexesBetween(destination, effort.hexId) <= range) add('support-effort', 4);
      else if (engaged.some((hexId) => hexesBetween(destination, hexId) <= range)) add('support-attack', 2);
    }
    add('exposure', -threat * w.artilleryExposure);
    // heuristic@11: artillery is a combat unit for Attrition too (12.8); replays showed it the most starved role.
    if (coverage && !coverage.has(destination)) add('out-of-supply', feedSourceFor(notes, feeds, unit, destination) !== null ? -w.outOfSupplyFed : -w.outOfSupply);
  } else if (unit.piece.role === 'REPLACEMENT') {
    // 13.5a: Repls rebuild within 2 hexes of a Combat-Mode HQ and outside enemy ZOC. Move arrivals toward the nearest safe HQ.
    const hqs = situation.own.filter((other) => other.piece.role === 'HQ');
    const targetHq = [...hqs].sort((left, right) =>
      Number(right.piece.mode === 'COMBAT') - Number(left.piece.mode === 'COMBAT')
      || Number(situation.nearestEnemy(right.hexId).distance >= 3) - Number(situation.nearestEnemy(left.hexId).distance >= 3)
      || hexesBetween(path[0]!, left.hexId) - hexesBetween(path[0]!, right.hexId)
      || String(left.piece.id).localeCompare(String(right.piece.id)))[0];
    if (targetHq) {
      const distBefore = hexesBetween(path[0]!, targetHq.hexId);
      const distAfter = hexesBetween(destination, targetHq.hexId);
      add('repl-toward-hq', (distBefore - distAfter) * 10);
      if (distAfter <= 2 && !adjacentEnemy) add('repl-rebuild-range', targetHq.piece.mode === 'COMBAT' ? 40 : 30);
    }
    if (coverage && !coverage.has(destination)) add('out-of-supply', -w.outOfSupply);
    add('exposure', -threat * w.rearExposure);
    if (adjacentEnemy) add('rear-exposed', -w.rearExposed);
  } else {
    add('exposure', -threat * w.rearExposure);
    if (adjacentEnemy) add('rear-exposed', -w.rearExposed);
  }
  return terms;
};

const sum = (terms: readonly BotScoreTerm[]) => terms.reduce((total, { value }) => total + value, 0);

/** Tokens a unit eats off the map out of trace (12.6c): 1T per 2 RE, at least 1T. */
const eatingCost = (unit: OwnUnit): number => Math.max(1, Math.ceil((unit.profile?.re ?? 1) / 2));

/**
 * The friendly dump (or truck cargo) whose SP reaches `destination` for `unit` and still has Tokens for it this step,
 * or null. heuristic@11: the reach is the Rule Engine's draw and throw routes (12.3, 12.6c), not "SP within 2 hexes",
 * which sent units to starve beside dumps they could not draw from (replays: attrition was the largest step loss).
 */
const feedSourceFor = (notes: StepNotes, feeds: readonly FeedSource[], unit: OwnUnit, destination: HexId): string | null => {
  notes.feedBudget ??= new Map();
  notes.feedSeen ??= new Map();
  const cost = eatingCost(unit);
  for (const { dumpId, tokens, hexIds } of feeds) {
    if (!notes.feedBudget.has(dumpId)) notes.feedBudget.set(dumpId, tokens);
    else {
      const seen = notes.feedSeen.get(dumpId);
      // SP a placed truck added to this dump since it was last seen; clamp down if mid-phase fuel/rail/load spent SP.
      if (seen !== undefined && tokens > seen) notes.feedBudget.set(dumpId, notes.feedBudget.get(dumpId)! + tokens - seen);
      else if (tokens < notes.feedBudget.get(dumpId)!) notes.feedBudget.set(dumpId, tokens);
    }
    notes.feedSeen.set(dumpId, tokens);
    if (notes.feedBudget.get(dumpId)! >= cost && hexIds.includes(destination)) return dumpId;
  }
  return null;
};

/** Hexes where some friendly SP can be eaten (12.6c), for any unit. */
const fedHexes = (feeds: readonly FeedSource[]): ReadonlySet<string> => new Set(feeds.filter(({ tokens }) => tokens > 0).flatMap(({ hexIds }) => hexIds));

/** `unit` is the only friendly combat unit on an objective we hold. */
const holdsAlone = (situation: Situation, unit: OwnUnit): boolean =>
  situation.objectives.some(({ hexId, controllerId }) => hexId === unit.hexId && controllerId === situation.playerId)
  && situation.friendlyAt(unit.hexId).filter((other) => situation.isCombatUnit(other)).length === 1;

/**
 * Cut-off groups (heuristic@7): friendly combat units outside the side's trace with no SP close enough to eat or fuel
 * from (12.6c, 12.5), as the hex of the strongest such group, strongest first, when it is worth a supply run.
 */
const reliefTargets = (context: BotDecisionContext, situation: Situation, w: HeuristicWeights): readonly HexId[] => {
  const unfunded = new Set(context.view.projection?.unfundedRationPieceIds ?? []);
  const stranded = situation.own.filter((unit) => {
    if (!situation.isCombatUnit(unit) || context.actions.traceCoverage(unit.piece.id).hexIds.includes(unit.hexId)) return false;
    const feeds = context.actions.feedCoverage(unit.piece.id).filter(({ hexIds }) => hexIds.includes(unit.hexId));
    const cost = eatingCost(unit);
    // A nearby dump across prohibited terrain or a blocked road cannot feed this unit. Static
    // garrisons need relief before their one-use emergency stock is eaten, not a turn afterwards.
    return (unit.profile?.movement ?? 1) === 0
      ? unfunded.has(unit.piece.id)
        || !feeds.some(({ dumpId, tokens }) => !String(dumpId).includes('-stock-') && tokens >= 2 * cost)
      : !feeds.some(({ tokens }) => tokens >= cost);
  });
  // A unit holding an objective alone is worth a run whatever its strength (heuristic@8): its VP first. So is a garrison
  // (MA 0, it can never walk back to supply) with only its initial 1T emergency stock left.
  const objectivePoints = (hexId: HexId) => situation.objectives.find((entry) => entry.hexId === hexId && entry.controllerId === situation.playerId)?.points ?? 0;
  const groups = stranded.map((unit) => ({
    hexId: unit.hexId,
    points: holdsAlone(situation, unit) ? objectivePoints(unit.hexId) : (unit.profile?.movement ?? 1) === 0 ? 1 : 0,
    strength: stranded.filter((other) => hexesBetween(other.hexId, unit.hexId) <= w.reliefRadius).reduce((total, other) => total + (other.profile?.strength ?? 0), 0),
  })).filter(({ strength, points }) => points > 0 || strength >= w.reliefMinStrength)
    .sort((left, right) => right.points - left.points || right.strength - left.strength || String(left.hexId).localeCompare(String(right.hexId)));
  const chosen: HexId[] = [];
  for (const { hexId } of groups) if (!chosen.some((other) => hexesBetween(other, hexId) <= 2 * w.reliefRadius)) chosen.push(hexId);
  return chosen;
};

/** Pick at most one dedicated non-theater, non-extender truck per cut-off relief target (loaded first, then nearest). */
const assignReliefTrucks = (situation: Situation, notes: StepNotes, hexIds: readonly HexId[]): Map<PieceId, HexId> => {
  const trucks = new Map<PieceId, HexId>();
  if (hexIds.length === 0) return trucks;
  const extenderIds = new Set(!notes.extenderFormed ? (notes.extender?.truckIds ?? []) : []);
  const available = situation.own.filter((unit) => unit.piece.role === 'TRUCK'
    && !extenderIds.has(unit.piece.id) && !notes.truckPlan?.has(unit.piece.id));
  const used = new Set<PieceId>();
  for (const hexId of hexIds) {
    const chosen = available
      .filter((unit) => !used.has(unit.piece.id))
      .sort((left, right) =>
        Number((right.piece.carriedTokens ?? 0) > 0) - Number((left.piece.carriedTokens ?? 0) > 0)
        || hexesBetween(left.hexId, hexId) - hexesBetween(right.hexId, hexId)
        || String(left.piece.id).localeCompare(String(right.piece.id)))[0];
    if (!chosen) break;
    used.add(chosen.piece.id);
    trucks.set(chosen.piece.id, hexId);
  }
  return trucks;
};

/**
 * Logistics (heuristic@78): each truck shuttles. It fills up at a rear dump, drives the SP to a drop it can reach with
 * the MP to unload, unloads, and spends what MP it has left driving back to the next pickup, so the next step starts at
 * the dump. Replays of heuristic@75 showed 84 of 130 loaded truck-turns ending without unloading and the entry dump
 * growing every turn: a truck loaded one dump, left, and stopped after any move. First, though, one loaded truck runs
 * to each cut-off group and unloads beside it (heuristic@7).
 */
/** A truck load worth a trip: a full 5-point truck carries 20T; a pickup must offer at least this much. */
const PICKUP_MIN_TOKENS = 8;
/** What a full truck carries: a pickup claims this much of a dump for a truck heading there. */
const TRUCK_LOAD_TOKENS = 20;
/** A truck unloads where no enemy stands within two hexes. */
const DROP_SAFE_DISTANCE = 3;
/** A truck that cannot reach the best drop unloads short of it only this many hexes nearer the front than it stands. */
const RELAY_MIN_GAIN = 4;
/** A 45 MP truck reaches more hexes than the default candidate budget; its long runs must not be cut off. */
const TRUCK_MOVE_BUDGET = 3000;
/** Trucks fetch only from dumps at least this far from the enemy. */
const PICKUP_SAFE_DISTANCE = 5;
/** SP within this many hexes of the delivery point are delivered already; trucks do not fetch them. */
const DELIVERED_RADIUS = 3;

/**
 * heuristic@12, relay: an empty truck fetches from the rear dump that makes the shortest trip to the front and back,
 * counting only the Tokens other trucks have not already claimed this step. Rail lands SP at the railhead (the station
 * nearest the front, railStep), so trucks shuttle railhead → front instead of driving to the map edge where new SP
 * arrive; replays of heuristic@11 with Rail Cap showed every empty truck heading for the fullest dump at the map edge.
 * Emergency garrison stocks (1T at isolated objectives) are left alone, and so are SP unloaded this step (12.2a).
 */
const pickupFor = (situation: Situation, notes: StepNotes, truck: OwnUnit, front: HexId | null, reliefRun: boolean, deliverable: (hexId: HexId) => boolean, capacityTokens = TRUCK_LOAD_TOKENS, traced?: ReadonlySet<string>): TruckLeg => {
  const { claims } = notes;
  const capacity = Math.max(4, capacityTokens);
  const objectives = new Set(situation.objectives.map(({ hexId }) => hexId));
  const protectedObjective = (hexId: HexId) => objectives.has(hexId)
    && (!traced?.has(String(hexId)) || situation.nearestEnemy(hexId).distance < PICKUP_SAFE_DISTANCE);
  const left = (hexId: HexId, tokens: number): number =>
    tokens - (notes.railedTo?.get(hexId) ?? 0) - (claims.tokens.get(hexId) ?? 0);
  const dumps = situation.own.filter(({ piece, hexId }) => piece.role === 'DUMP' && (piece.resourceQuantity ?? 0) > 0
    && !String(piece.id).includes('-stock-') && !protectedObjective(hexId) && !claims.unloaded.has(hexId) && (reliefRun || deliverable(hexId))
    && (reliefRun || front === null || hexesBetween(hexId, front) > DELIVERED_RADIUS)
    // Only the rear: SP near the enemy feed the units beside them (a relief run's load, a cut-off group's stock).
    && situation.nearestEnemy(hexId).distance >= (reliefRun ? 2 : PICKUP_SAFE_DISTANCE));
  // Claims are counted per hex, so the stock is too (the rules merge a hex's dumps of one kind, but a truck's load is its own).
  const stock = new Map<HexId, number>();
  for (const dump of dumps) stock.set(dump.hexId, (stock.get(dump.hexId) ?? 0) + (dump.piece.resourceQuantity ?? 0));
  const scored = [...stock].map(([hexId, tokens]) => ({ hexId, tokens: left(hexId, tokens) })).map((dump) => ({
    hexId: dump.hexId,
    tokens: dump.tokens,
    // Hexes to drive empty plus hexes to drive loaded; a fuller load is worth a little more road.
    cost: hexesBetween(truck.hexId, dump.hexId) + (front === null ? 0 : hexesBetween(dump.hexId, front)),
  })).filter(({ tokens }) => tokens > 0);
  const worthwhile = scored.filter(({ tokens }) => tokens >= (reliefRun ? 1 : Math.min(PICKUP_MIN_TOKENS, capacity)));
  const best = (worthwhile.length > 0 ? worthwhile : scored)
    .sort((a, b) => a.cost - Math.min(a.tokens, capacity) / 4 - (b.cost - Math.min(b.tokens, capacity) / 4) || String(a.hexId).localeCompare(String(b.hexId)))[0];
  if (!best) { debug?.(`PICKUP none for ${truck.piece.id}: dumps ${JSON.stringify(situation.own.filter(({ piece }) => piece.role === 'DUMP').map(({ piece, hexId }) => [hexId, piece.resourceQuantity, String(piece.id).slice(0, 30), situation.nearestEnemy(hexId).distance]))} front ${front}`); return { kind: 'DONE' }; }
  const claimed = Math.min(best.tokens, Math.max(0, capacity - (truck.piece.carriedTokens ?? 0)));
  claims.tokens.set(best.hexId, (claims.tokens.get(best.hexId) ?? 0) + claimed);
  return { kind: 'FETCH', pickup: best.hexId, claimed };
};

/**
 * Hexes a loaded truck may deliver to, best first: a friendly combat unit or dump (13.2f: the only hexes SP may be
 * unloaded in) with no enemy within two hexes (a truck there is not left in reach of an overrun) and inside the side's
 * trace (a truck that runs ahead of supply is cut off with its load), nearest `center` first.
 */
const dropHexes = (context: BotDecisionContext, situation: Situation, center: HexId): HexId[] => {
  const traced = new Set(context.actions.traceCoverage().hexIds);
  return [...new Set(situation.own.filter((unit) => situation.isCombatUnit(unit) || unit.piece.role === 'DUMP').map(({ hexId }) => hexId))]
    .filter((hexId) => traced.has(hexId) && situation.nearestEnemy(hexId).distance >= DROP_SAFE_DISTANCE)
    .sort((left, right) => hexesBetween(left, center) - hexesBetween(right, center) || situation.threatAt(left) - situation.threatAt(right) || String(left).localeCompare(String(right)));
};

/** A drop this close to stranded units puts them in a dump's draw range (12.3a: 5 Truck MP) on most ground. */
const STRANDED_DROP_RADIUS = 3;

/** Units this close to the enemy fight and fuel at the front, so an HQ's throw (12.3b) should reach them. */
const HQ_COVER_FRONT_HEXES = 6;

/** Hexes an HQ's throw reaches on ordinary ground: three quarters of its printed range in Truck MP (12.3b), at least 3. */
const hqThrowHexes = (hq: OwnUnit): number => Math.max(3, Math.floor((hq.profile?.range ?? 0) * 0.75));

/** Strength of front units within `hq`'s throw from `hexId` that no HQ which already moved this step reaches. */
const uncoveredFrontStrength = (situation: Situation, notes: StepNotes, hq: OwnUnit, hexId: HexId): number =>
  frontUnitsInThrow(situation, notes, hq, hexId).reduce((total, unit) => total + Math.max(1, unit.profile?.strength ?? 0), 0);

const frontUnitsInThrow = (situation: Situation, notes: StepNotes, hq: OwnUnit, hexId: HexId): OwnUnit[] =>
  situation.own.filter((unit) => situation.isCombatUnit(unit) && unit.piece.role !== 'HQ' && !notes.hqCovered.has(unit.piece.id)
    && situation.nearestEnemy(unit.hexId).distance <= HQ_COVER_FRONT_HEXES && hexesBetween(unit.hexId, hexId) <= hqThrowHexes(hq));

/** Marks the front units `hq` throws to from `hexId` as covered for the HQs that move after it. */
const markCovered = (situation: Situation, notes: StepNotes, hq: OwnUnit, hexId: HexId): void => {
  for (const unit of frontUnitsInThrow(situation, notes, hq, hexId)) notes.hqCovered.add(unit.piece.id);
};

/**
 * Hexes SP can detrain at this turn, as far as the bot can see: railroad villages, towns and cities, and railroad hexes
 * holding an own HQ in Combat Mode (13.3c, 13.8c), clear of the enemy and inside trace (a rough stand-in for a rail path to a
 * source free of enemy ZOC).
 */
const railStations = (situation: Situation, coverage: ReadonlySet<string> | null): HexId[] => {
  const hqStations = situation.own.filter((unit) => unit.piece.role === 'HQ' && unit.piece.mode === 'COMBAT' && situation.railHexes.has(String(unit.hexId)))
    .map(({ hexId }) => String(hexId));
  return [...new Set([...situation.stationHexes, ...hqStations])]
    .filter((hexId) => situation.nearestEnemy(hexId as HexId).distance >= RAIL_SAFE_DISTANCE && (!coverage || coverage.has(hexId))) as HexId[];
};

/** A railroad hex clear of the enemy's ZOC and first move, where an HQ in Combat Mode would make a station (13.8c, 13.3e). */
const railheadHex = (situation: Situation, hexId: HexId): boolean =>
  situation.railHexes.has(String(hexId)) && situation.nearestEnemy(hexId).distance >= RAIL_SAFE_DISTANCE;

/** 12.5a: combat units moving with Truck or Tracked MP need fuel; Leg units walk. */
const needsFuel = (facts: BotGameFacts, unit: OwnUnit): boolean => {
  const definition = knowledgeOf(facts).definition(unit.piece);
  const face = definition?.faces.find(({ id }) => id === unit.piece.currentFaceId) ?? definition?.faces[0];
  return ['mobility:truck', 'mobility:tracked'].includes(String(face?.mobilityClassDefinitionId));
};

/**
 * heuristic@79: the stranded units (StepNotes.stranded) a load should go to: the hex with the most stranded strength within
 * STRANDED_DROP_RADIUS that has a legal, safe drop that close. Replays of heuristic@78 attacks had a third of the units needing
 * fuel unable to pay it from Turn 3 on, 7 or more hexes from any dump while 30-40 SP stood in the rear.
 */
const strandedCenter = (context: BotDecisionContext, situation: Situation, notes: StepNotes): { hexId: HexId; drops: HexId[] } | null => {
  const stranded = (hexId: HexId) => situation.own.filter((unit) => notes.stranded.has(unit.piece.id) && hexesBetween(unit.hexId, hexId) <= STRANDED_DROP_RADIUS)
    .reduce((total, unit) => total + Math.max(1, unit.profile?.strength ?? 0), 0);
  // A dry HQ (no dump or loaded truck reaches it directly, 12.3a/12.3b) is worth the front strength it would throw to once a load arrives beside it.
  const directDumpReach = notes.directDumpHexes ?? new Set(situation.own
    .filter((unit) => (unit.piece.role === 'DUMP' && (unit.piece.resourceQuantity ?? 0) > 0)
      || (unit.piece.role === 'TRUCK' && (unit.piece.carriedTokens ?? 0) > 0))
    .flatMap((dump) => [...context.actions.drawReach(dump.hexId)]));
  notes.dryHqs ??= new Map(situation.own.filter((unit) => unit.piece.role === 'HQ'
    && !directDumpReach.has(String(unit.hexId)))
    .map((hq) => [hq.hexId, frontUnitsInThrow(situation, { ...notes, hqCovered: new Set() }, hq, hq.hexId)
      .reduce((total, unit) => total + Math.max(1, unit.profile?.strength ?? 0), 0)]));
  const worth = (hexId: HexId) => stranded(hexId) + (notes.dryHqs!.get(hexId) ?? 0);
  const hexes = [...new Set([...notes.stranded.values(), ...[...notes.dryHqs.entries()].filter(([, value]) => value > 0).map(([hexId]) => hexId)])];
  for (const hexId of hexes.sort((left, right) => worth(right) - worth(left) || String(left).localeCompare(String(right)))) {
    const drops = dropHexes(context, situation, hexId);
    if (drops[0] !== undefined && hexesBetween(drops[0], hexId) <= STRANDED_DROP_RADIUS) return { hexId, drops };
  }
  return null;
};

/** 13.2f: loading or unloading costs 10% of the printed MA, rounded normally (45 MA pays 5 MP). */
const loadTicksOf = (truck: OwnUnit): number => Math.round((truck.profile?.movement ?? 45) / 10) * 4;

const truckStep = (context: BotDecisionContext, situation: Situation, facts: BotGameFacts, unit: OwnUnit, notes: StepNotes, w: HeuristicWeights, effort: MainEffort | null): BotDecision | null => {
  const { actions } = context;
  const id = unit.piece.id;
  const carried = unit.piece.carriedTokens ?? 0;
  const relief = notes.relief ??= { hexIds: reliefTargets(context, situation, w), sent: new Map(), delivered: new Set() };
  const reliefTrucks = relief.trucks ??= assignReliefTrucks(situation, notes, relief.hexIds);
  // A truck the theater allocation sends to a next-step group loads and unloads where it was planned, and leaves
  // relief runs to the trucks kept for them, until it has unloaded (theaterAllocation).
  const assigned = notes.truckDelivered?.has(id) ? undefined : notes.truckPlan?.get(id);
  const isReliefTruck = !assigned && reliefTrucks.has(id);
  const unsentRelief = () => (isReliefTruck ? relief.hexIds.filter((hexId) => !relief.sent.has(hexId) && !relief.delivered.has(hexId)) : []);
  const isEarlyRelief = isReliefTruck && relief.hexIds.some((hexId) => !relief.delivered.has(hexId)
    && (!relief.sent.has(hexId) || relief.sent.get(hexId) === id));
  // SP is worth most where units cannot move for want of fuel (heuristic@79), then where the army can draw it (12.3a):
  // with a main effort at its lead units, otherwise the army's centre. Do not cache dryHqs during early relief (-1),
  // before HQs move (0) and rail delivers SP.
  const stranded = assigned || isEarlyRelief ? null : strandedCenter(context, situation, notes);
  const center = assigned?.drop ?? stranded?.hexId ?? effort?.lead ?? armyCenter(situation);
  const loadTicks = loadTicksOf(unit);
  const usual = stranded?.drops ?? (center === null ? [] : dropHexes(context, situation, center));
  // A placed truck's drop may lie outside trace: it counts once a combat unit (its stager) or a dump stands there (13.2f).
  const placedDrop = assigned && !usual.includes(assigned.drop) && situation.nearestEnemy(assigned.drop).distance >= DROP_SAFE_DISTANCE
    && situation.friendlyAt(assigned.drop).some((other) => situation.isCombatUnit(other) || other.piece.role === 'DUMP') ? [assigned.drop] : [];
  const drops = [...placedDrop, ...usual];
  /** SP here can go somewhere nearer the army: otherwise a load would only be unloaded where it was taken. */
  const deliverable = (hexId: HexId) => center !== null && drops.some((drop) => hexesBetween(drop, center) < hexesBetween(hexId, center));
  const moves = () => new Map(actions.candidates('MOVE_PIECE', id, TRUCK_MOVE_BUDGET).map((move) => [destinationOf(move)!, move]));

  const sideTraced = new Set(actions.traceCoverage().hexIds.map(String));
  const isProtectedObjective = (hexId: HexId) => situation.objectives.some(({ hexId: obj }) => obj === hexId)
    && (!sideTraced.has(String(hexId)) || situation.nearestEnemy(hexId).distance < PICKUP_SAFE_DISTANCE);
  /** The fullest legal load from the dumps in this hex, if this hex is a place to load (heuristic@12). */
  const loadHere = (rescue: boolean): GameAction | undefined => {
    if (isProtectedObjective(unit.hexId) || notes.claims.unloaded.has(unit.hexId)
      || situation.nearestEnemy(unit.hexId).distance < (rescue ? 2 : PICKUP_SAFE_DISTANCE)
      || (!rescue && (center === null || !deliverable(unit.hexId) || hexesBetween(unit.hexId, center) <= DELIVERED_RADIUS))) return undefined;
    const fullest = [...actions.candidates('LOAD_SUPPLY', id)]
      .filter((action) => action.kind === 'LOAD_SUPPLY' && !String(action.dumpId).includes('-stock-'))
      .sort((left, right) => (right.kind === 'LOAD_SUPPLY' ? right.tokens : 0) - (left.kind === 'LOAD_SUPPLY' ? left.tokens : 0))[0];
    // Relief is worth a small run. Leave most of a shared forward dump feeding the army.
    return rescue && fullest?.kind === 'LOAD_SUPPLY' ? { ...fullest, tokens: Math.min(fullest.tokens, 2) } : fullest;
  };

  /**
   * theaterAllocation: where a placed, empty truck loads. The dump, as it stands now (rail may have moved SP since the
   * plan), that gives the most of the Tokens planned, then the shortest run, among those it can drive to, load at, drive
   * on from to its drop and unload within its MA (13.2f).
   */
  const placedPickup = (drop: HexId, wanted: number): { hexId: HexId; claimed: number } | null => {
    const ma = (unit.profile?.movement ?? 45) * 4;
    const from = new Map(actions.movementRange(id).map(({ hexId, costTicks }) => [hexId, costTicks]));
    from.set(unit.hexId, 0);
    const stock = new Map<HexId, number>();
    for (const { piece, hexId } of situation.own) {
      if (piece.role !== 'DUMP' || String(piece.id).includes('-stock-') || isProtectedObjective(hexId) || notes.claims.unloaded.has(hexId)
        || situation.nearestEnemy(hexId).distance < PICKUP_SAFE_DISTANCE || hexesBetween(hexId, drop) <= DELIVERED_RADIUS) continue;
      stock.set(hexId, (stock.get(hexId) ?? 0) + (piece.resourceQuantity ?? 0));
    }
    const capacity = truckCapacityTokens(facts, unit);
    let best: { hexId: HexId; claimed: number; satisfies: number; cost: number } | null = null;
    for (const [hexId, tokens] of stock) {
      // SP railed in this step cannot be loaded again (12.2a); claim the full load that loadHere(false) will actually take.
      const available = tokens - (notes.railedTo?.get(hexId) ?? 0) - (notes.claims.tokens.get(hexId) ?? 0);
      const claimed = Math.min(available, capacity);
      const satisfies = Math.min(claimed, wanted);
      const reached = from.get(hexId);
      if (satisfies <= 0 || reached === undefined) continue;
      const onward = actions.projectedReach(id, hexId).find((entry) => entry.hexId === drop)?.costTicks;
      if (onward === undefined || reached + loadTicks + onward + loadTicks > ma) continue;
      const cost = reached + onward;
      if (best === null || satisfies > best.satisfies
        || (satisfies === best.satisfies && (claimed > best.claimed || (claimed === best.claimed && (cost < best.cost || (cost === best.cost && String(hexId) < String(best.hexId))))))) {
        best = { hexId, claimed, satisfies, cost };
      }
    }
    if (best) notes.claims.tokens.set(best.hexId, (notes.claims.tokens.get(best.hexId) ?? 0) + best.claimed);
    return best;
  };

  const plan = (): TruckLeg => {
    if (assigned && carried === 0) {
      const pickup = placedPickup(assigned.drop, assigned.tokens);
      if (pickup) return { kind: 'FETCH', pickup: pickup.hexId, claimed: pickup.claimed };
    }
    const unsent = unsentRelief();
    if (carried > 0 && unsent.length > 0) {
      const target = [...unsent].sort((left, right) => hexesBetween(unit.hexId, left) - hexesBetween(unit.hexId, right))[0]!;
      relief.sent.set(target, id);
      return { kind: 'RELIEF', hexId: target, driven: false };
    }
    if (loadHere(unsent.length > 0)) return { kind: 'FETCH', pickup: unit.hexId, claimed: 0 };
    if (carried > 0) return { kind: 'DELIVER', drop: null };
    return pickupFor(situation, notes, unit, unsent[0] ?? center, unsent.length > 0, deliverable, truckCapacityTokens(facts, unit), sideTraced);
  };

  /** The legal move that best closes on `goal` while staying out of enemy reach, if any gets nearer. */
  const driveToward = (goal: HexId): { action: GameAction; terms: BotScoreTerm[] } | undefined => {
    const scored = [...moves()].map(([destination, action]) => {
      const terms: BotScoreTerm[] = [{ term: 'toward-goal', value: (hexesBetween(unit.hexId, goal) - hexesBetween(destination, goal)) * w.truckTowardGoal }];
      if (situation.nearestEnemy(destination).distance <= 2) terms.push({ term: 'truck-exposed', value: -w.truckExposed });
      terms.push({ term: 'exposure', value: -situation.threatAt(destination) * w.truckExposure });
      return { action, terms };
    });
    return scored.sort((a, b) => sum(b.terms) - sum(a.terms)).find((candidate) => sum(candidate.terms) > 0 && preservesFriendlySupply(context, candidate.action));
  };

  const range = new Map(actions.movementRange(id).map(({ hexId, costTicks }) => [hexId, costTicks]));
  let remainingTicks: number | undefined;
  /** A move onto `hexId` that keeps friendly supply and leaves the MP to load or unload there (13.2f). */
  const driveTo = (hexId: HexId, all = moves()): GameAction | undefined => {
    const move = all.get(hexId);
    if (!move || (remainingTicks !== undefined && (range.get(hexId) ?? Infinity) + loadTicks > remainingTicks)) return undefined;
    const { explanation } = actions.explain(move);
    const fact = (key: string) => Number(explanation.facts.find((entry) => entry.key === key)?.value ?? 0);
    remainingTicks ??= fact('movement.remainingTicks') + fact('movement.totalTicks');
    return keepsFriendlySupply(explanation) && fact('movement.remainingTicks') >= loadTicks ? move : undefined;
  };

  const unloadAll = (why: string): { next: TruckLeg | null; decision?: BotDecision } => {
    const unload = actions.candidates('UNLOAD_SUPPLY', id)[0];
    if (!unload) return { next: { kind: 'DONE' } };
    notes.claims.unloaded.add(unit.hexId);
    if (assigned) (notes.truckDelivered ??= new Set()).add(id);
    for (const [strandedId, hexId] of notes.stranded) if (hexesBetween(hexId, unit.hexId) <= STRANDED_DROP_RADIUS) notes.stranded.delete(strandedId);
    const reach = actions.drawReach(unit.hexId);
    for (const hexId of notes.dryHqs?.keys() ?? []) if (reach.has(String(hexId))) notes.dryHqs!.delete(hexId);
    return { next: null, decision: decision(unload, `unload ${carried}T ${why}`, [{ term: 'deliver', value: carried }]) };
  };

  const release = (leg: Extract<TruckLeg, { kind: 'FETCH' }>) =>
    notes.claims.tokens.set(leg.pickup, Math.max(0, (notes.claims.tokens.get(leg.pickup) ?? 0) - leg.claimed));

  /** One leg's next action and the leg after it; `null` plans afresh at the truck's next decision. */
  const step = (leg: TruckLeg): { next: TruckLeg | null; decision?: BotDecision } => {
    switch (leg.kind) {
      case 'DONE': return { next: leg };
      case 'FETCH': {
        if (unit.hexId !== leg.pickup) {
          const exact = driveTo(leg.pickup);
          if (exact) return { next: leg, decision: decision(exact, `truck to the dump at ${leg.pickup}`, [{ term: 'fetch', value: leg.claimed }]) };
          // It will not load this step: leave the Tokens to a truck that can.
          release(leg);
          const toward = driveToward(leg.pickup);
          if (!toward) debug?.(`TRUCK ${id} at ${unit.hexId} cannot drive toward ${leg.pickup}: ${moves().size} moves`);
          return toward ? { next: { kind: 'DONE' }, decision: decision(toward.action, `truck toward ${leg.pickup}`, toward.terms) } : { next: { kind: 'DONE' } };
        }
        const rescue = unsentRelief().length > 0;
        const load = loadHere(rescue);
        if (load?.kind !== 'LOAD_SUPPLY') {
          release(leg);
          return { next: carried > 0 ? { kind: 'DELIVER', drop: null } : { kind: 'DONE' } };
        }
        // The load leaves the dump now: release this truck's claim so the Tokens are not counted off twice.
        release(leg);
        return { next: rescue ? null : { ...leg, claimed: 0 }, decision: decision(load, `load ${load.tokens}T for the front`, [{ term: 'haul', value: load.tokens }]) };
      }
      case 'DELIVER': {
        if (leg.drop === unit.hexId) return unloadAll(`at ${leg.drop}`);
        if (center === null) return { next: { kind: 'DONE' } };
        const best = drops[0];
        if (best !== undefined) {
          const all = moves();
          const here = hexesBetween(unit.hexId, center);
          for (const hexId of drops) {
            // Short of the best drop, unload only where it moves the SP well forward: a relay the next truck carries on.
            if (hexesBetween(hexId, center) > hexesBetween(best, center) && here - hexesBetween(hexId, center) < RELAY_MIN_GAIN) break;
            if (hexId === unit.hexId) return unloadAll(hexId === best ? 'beside the army' : 'as a relay toward the army');
            const move = driveTo(hexId, all);
            if (move) return { next: { kind: 'DELIVER', drop: hexId }, decision: decision(move, `truck ${carried}T to ${hexId}`, [{ term: 'deliver', value: carried }]) };
          }
        }
        const toward = driveToward(best ?? center);
        return toward ? { next: { kind: 'DONE' }, decision: decision(toward.action, `truck toward ${best ?? center}`, toward.terms) } : { next: { kind: 'DONE' } };
      }
      case 'RELIEF': {
        // Unload beside the cut-off units only where SP actually reaches them (12.3a/d: drawReach, not raw hex distance).
        if (hexesBetween(unit.hexId, leg.hexId) <= w.reliefRadius && actions.drawReach(unit.hexId).has(String(leg.hexId))) {
          const unload = [...actions.candidates('UNLOAD_SUPPLY', id)].sort((left, right) =>
            (right.kind === 'UNLOAD_SUPPLY' ? right.tokens : 0) - (left.kind === 'UNLOAD_SUPPLY' ? left.tokens : 0))[0];
          if (unload) {
            const stationary = situation.friendlyAt(leg.hexId).some((other) => situation.isCombatUnit(other) && other.profile?.movement === 0);
            const tokens = stationary && unsentRelief().length > 0 ? Math.min(carried, 1) : carried;
            relief.delivered.add(leg.hexId);
            notes.claims.unloaded.add(unit.hexId);
            const delivery = unload.kind === 'UNLOAD_SUPPLY' ? { ...unload, tokens } : unload;
            return { next: tokens < carried ? null : { kind: 'DONE' }, decision: decision(delivery, `unload ${tokens}T for the cut-off units at ${leg.hexId}`, [{ term: 'relief', value: tokens }]) };
          }
          // Being close does not make an empty hex a legal unloading site (13.2f). Keep
          // looking for a move onto the stranded stack instead of declaring this run finished.
        }
        if (leg.driven) return { next: { kind: 'DONE' } };
        const allMoves = moves();
        // Prefer a legal unloading site (13.2f: friendly combat unit or dump) whose SP reaches the cut-off hex (12.3a/d) and leaves MP to unload.
        const unloadSites = [...new Set(situation.own
          .filter((other) => (situation.isCombatUnit(other) || other.piece.role === 'DUMP')
            && hexesBetween(other.hexId, leg.hexId) <= w.reliefRadius
            && actions.drawReach(other.hexId).has(String(leg.hexId)))
          .map(({ hexId }) => hexId))]
          .sort((left, right) =>
            Number(situation.nearestEnemy(left).distance <= 1) - Number(situation.nearestEnemy(right).distance <= 1)
            || hexesBetween(left, leg.hexId) - hexesBetween(right, leg.hexId)
            || String(left).localeCompare(String(right)));
        for (const site of unloadSites) {
          const directMove = driveTo(site, allMoves);
          if (directMove) return { next: { ...leg, driven: true }, decision: decision(directMove, `truck to the cut-off units at ${leg.hexId}`, [{ term: 'toward-relief', value: carried }]) };
        }
        const scored = [...allMoves].map(([destination, action]) => {
          const terms: BotScoreTerm[] = [{ term: 'toward-relief', value: (hexesBetween(unit.hexId, leg.hexId) - hexesBetween(destination, leg.hexId)) * w.truckTowardGoal }];
          // A truck in an enemy-adjacent hex is easy prey (8.0); the rest of the danger is the price of the run.
          if (situation.nearestEnemy(destination).distance <= 1) terms.push({ term: 'truck-exposed', value: -w.truckExposed });
          return { action, terms };
        });
        const best = scored.sort((a, b) => sum(b.terms) - sum(a.terms))
          .find((candidate) => sum(candidate.terms) > 0 && preservesFriendlySupply(context, candidate.action));
        if (best) return { next: { ...leg, driven: true }, decision: decision(best.action, `truck to the cut-off units at ${leg.hexId}`, best.terms) };
        // Cannot get closer this step: release the relief assignment and deliver to the army as usual.
        if (relief.sent.get(leg.hexId) === id) relief.sent.delete(leg.hexId);
        if (reliefTrucks.get(id) === leg.hexId) reliefTrucks.delete(id);
        return { next: { kind: 'DELIVER', drop: null } };
      }
    }
  };

  let leg = notes.trucks.get(id) ?? plan();
  debug?.(`TRUCK ${id} at ${unit.hexId} carried ${carried} leg ${JSON.stringify(leg)}${assigned ? ` placed ${assigned.pickup ?? '-'}>${assigned.drop} drops ${drops.slice(0, 3).join(' ')}` : ''}`);
  // A leg that cannot act hands over to the next one at once (load → deliver, relief → deliver); each hand-over is final.
  for (let handovers = 0; handovers < 3; handovers++) {
    const { next, decision: chosen } = step(leg);
    if (next === null) notes.trucks.delete(id);
    else notes.trucks.set(id, next);
    if (chosen) return chosen;
    if (next === null || next.kind === 'DONE' || next === leg) return null;
    leg = next;
  }
  debug?.(`TRUCK ${id} at ${unit.hexId} carried ${carried} gave up in leg ${leg.kind}`);
  notes.trucks.set(id, { kind: 'DONE' });
  return null;
};

// ─── Extender (extenderPlan; bot-extender, S13) ───────────────────────────────────────────────

/** extenderPlan: an Extender stays this far from every seen enemy combat unit, beyond its ZOC (4.5). */
const EXTENDER_ENEMY_GAP = 3;
/** extenderPlan: linked hexes tried nearest each objective out of reach, looked for this far out from it. */
const EXTENDER_SITES_PER_OBJECTIVE = 3;
const EXTENDER_SCAN_RADIUS = 12;
/** 12.7, 13.2c: an Extender is one counter of exactly five Transport Points, and no counter is larger. */
const EXTENDER_POINTS = 5;
/** extenderPlan: trucks already gathered on a site keep it while it is worth this share of the best site. */
const EXTENDER_KEEP_SHARE = 0.75;

/** extenderPlan: where the side's one Extender is to stand this step, and the empty trucks that form it there. */
interface ExtenderPlan {
  readonly site: HexId;
  /** Nearest first, together at least five Transport Points. */
  readonly truckIds: readonly PieceId[];
  /** Objective VP the site brings within an HQ's throw of its draw. */
  readonly gain: number;
}

const transportPoints = (facts: BotGameFacts, truck: OwnUnit): number => truckCapacityTokens(facts, truck) / 4;

/**
 * extenderPlan (bot-extender): the attacker of an attack engagement plans one Extender (12.7) in its Movement Phase. An
 * objective it does not hold counts when it lies beyond an HQ's throw from every hex its current Supply Sources reach
 * directly (12.3a: where an HQ would be fed); a hex where an Extender would link (12.7a) is worth the VP of those it would
 * bring within an HQ's throw of its own draw. Sites are the linked hexes nearest each such objective, at least
 * EXTENDER_ENEMY_GAP hexes from the enemy. Null when the weight is off, outside the Movement Phase (13.2d), with fewer
 * than two Game Turns left, once the side has an Extender, without five empty Transport Points (12.7d: a loaded one cannot
 * form), or when no site is worth the weight in VP.
 */
const planExtender = (context: BotDecisionContext, situation: Situation, facts: BotGameFacts, w: HeuristicWeights): ExtenderPlan | null => {
  const projection = context.view.projection;
  if (!(w.extenderPlan > 0) || !situation.attack || situation.defending || projection?.sequence.phase !== 'MOVEMENT'
    || situation.turnsLeft < 2) return null;
  // The situation leaves Extenders out (they do not move or carry): look for one in the projection.
  if (projection.stacks.some(({ pieces }) => pieces.some((piece) => piece.ownerId === situation.playerId
    && (piece.role === 'EXTENDER' || (piece.role === 'TRUCK' && piece.currentFaceId === 'extender'))))) return null;
  const empty = situation.own.filter((unit) => unit.piece.role === 'TRUCK' && (unit.piece.carriedTokens ?? 0) === 0);
  const pointsOf = (units: readonly OwnUnit[]) => units.reduce((total, unit) => total + transportPoints(facts, unit), 0);
  if (pointsOf(empty) < EXTENDER_POINTS) return null;
  const reach = 1 + Math.max(3, ...situation.own.filter((unit) => unit.piece.role === 'HQ').map(hqThrowHexes));
  const near = (hexIds: readonly (HexId | string)[], hexId: HexId) => hexIds.some((other) => hexesBetween(other as HexId, hexId) <= reach);
  const direct = context.actions.traceCoverage().directHexIds;
  const open = situation.objectives.filter((objective) => objective.controllerId !== situation.playerId && !near(direct, objective.hexId));
  if (open.length === 0) return null;
  const land = facts.scenario.mapDefinition.hexes
    .filter(({ id, terrainDefinitionIds }) => !terrainDefinitionIds.some((terrain) => String(terrain) === 'terrain:water')
      && situation.nearestEnemy(id).distance >= EXTENDER_ENEMY_GAP).map(({ id }) => id);
  const gainOf = new Map<HexId, number>();
  const tryHex = (hexId: HexId): boolean => {
    if (gainOf.has(hexId)) return true;
    const site = context.actions.extenderSite(hexId);
    if (!site.linked) return false;
    gainOf.set(hexId, open.filter((objective) => near(site.drawHexIds, objective.hexId)).reduce((total, { points }) => total + points, 0));
    return true;
  };
  for (const objective of open) {
    let found = 0;
    const around = land.filter((hexId) => hexesBetween(hexId, objective.hexId) <= EXTENDER_SCAN_RADIUS)
      .sort((left, right) => hexesBetween(left, objective.hexId) - hexesBetween(right, objective.hexId) || String(left).localeCompare(String(right)));
    for (const hexId of around) {
      if (found >= EXTENDER_SITES_PER_OBJECTIVE) break;
      if (tryHex(hexId)) found += 1;
    }
  }
  // Trucks already gathered with five points on a site that is still worth it form there instead of setting off again.
  const gathered = [...new Set(empty.map(({ hexId }) => hexId))].filter((hexId) => pointsOf(empty.filter((unit) => unit.hexId === hexId)) >= EXTENDER_POINTS
    && land.includes(hexId) && tryHex(hexId));
  const nearestTruck = (hexId: HexId) => Math.min(...empty.map((unit) => hexesBetween(unit.hexId, hexId)));
  const ranked = [...gainOf].sort(([left, a], [right, b]) => b - a || nearestTruck(left) - nearestTruck(right) || String(left).localeCompare(String(right)));
  const best = ranked[0];
  if (!best) return null;
  const kept = gathered.map((hexId) => [hexId, gainOf.get(hexId)!] as const).sort(([, a], [, b]) => b - a)
    .find(([, gain]) => gain >= w.extenderPlan && gain >= best[1] * EXTENDER_KEEP_SHARE);
  const [site, gain] = kept ?? best;
  if (gain < w.extenderPlan) return null;
  const truckIds: PieceId[] = [];
  let points = 0;
  for (const truck of [...empty].sort((left, right) => hexesBetween(left.hexId, site) - hexesBetween(right.hexId, site) || String(left.piece.id).localeCompare(String(right.piece.id)))) {
    if (points >= EXTENDER_POINTS) break;
    truckIds.push(truck.piece.id);
    points += transportPoints(facts, truck);
  }
  return { site, truckIds, gain };
};

/** Trucks of `units` whose points add up to exactly `target` (13.2c), fewest first; null when none do. */
const exactPoints = (facts: BotGameFacts, units: readonly OwnUnit[], target: number): OwnUnit[] | null => {
  const sorted = [...units].sort((left, right) => transportPoints(facts, right) - transportPoints(facts, left) || String(left.piece.id).localeCompare(String(right.piece.id)));
  const search = (from: number, left: number, chosen: OwnUnit[]): OwnUnit[] | null => {
    if (left === 0) return chosen;
    for (let index = from; index < sorted.length; index += 1) {
      const points = transportPoints(facts, sorted[index]!);
      if (points > left) continue;
      const found = search(index + 1, left - points, [...chosen, sorted[index]!]);
      if (found) return found;
    }
    return null;
  };
  return search(0, target, []);
};

/**
 * extenderPlan: one planned truck's next action. On the site the trucks there form the Extender: a five-point counter
 * forms (12.7d), else a set of exactly five points combines (13.2c), else the truck that overshoots five splits off the
 * excess first. Elsewhere the truck drives onto the site, or as far toward it as it safely can. A formation the rules
 * refuse (12.7d: half the MA is gone after the drive) waits on the site for the next Movement Phase.
 */
const extenderStep = (context: BotDecisionContext, situation: Situation, facts: BotGameFacts, unit: OwnUnit, notes: StepNotes, w: HeuristicWeights): BotDecision | null => {
  const plan = notes.extender!;
  const { actions } = context;
  const id = unit.piece.id;
  const revision = context.view.stateRevision;
  const envelope = (scope: string) => ({ actionId: `candidate:extender-${scope}:${revision}` as GameAction['actionId'], actorId: situation.playerId, expectedRevision: revision });
  const legal = (action: GameAction) => actions.explain(action).explanation.allowed;
  const terms = [{ term: 'extender', value: plan.gain }];
  if (unit.hexId === plan.site) {
    const here = situation.own.filter((other) => other.piece.role === 'TRUCK' && other.hexId === plan.site && plan.truckIds.includes(other.piece.id)
      && (other.piece.carriedTokens ?? 0) === 0);
    const five = here.find((other) => transportPoints(facts, other) === EXTENDER_POINTS);
    if (five) {
      const form = { ...envelope(`form:${five.piece.id}`), kind: 'FORM_EXTENDER', truckId: five.piece.id } as GameAction;
      if (legal(form)) {
        notes.extenderFormed = true;
        return decision(form, `form an Extender at ${plan.site} (${plan.gain} objective VP within an HQ's throw)`, terms);
      }
      for (const other of here) notes.done.add(other.piece.id);
      debug?.(`EXTENDER ${five.piece.id} at ${plan.site} cannot form yet: ${actions.explain(form).explanation.reasons.map(({ code }) => code).join(' ')}`);
      return null;
    }
    const set = exactPoints(facts, here, EXTENDER_POINTS);
    if (set && set.length > 1) {
      const combine = { ...envelope(`combine:${set.map(({ piece }) => piece.id).join('+')}`), kind: 'COMBINE_TRANSPORT', truckIds: set.map(({ piece }) => piece.id) } as GameAction;
      if (legal(combine)) return decision(combine, `combine ${EXTENDER_POINTS} Transport Points at ${plan.site} for an Extender`, terms);
    }
    if (!set && here.reduce((total, other) => total + transportPoints(facts, other), 0) >= EXTENDER_POINTS) {
      // Largest first until five are reached: the last truck taken carries the excess, split off and left out.
      let points = 0;
      for (const other of [...here].sort((left, right) => transportPoints(facts, right) - transportPoints(facts, left) || String(left.piece.id).localeCompare(String(right.piece.id)))) {
        points += transportPoints(facts, other);
        if (points < EXTENDER_POINTS) continue;
        const divide = { ...envelope(`divide:${other.piece.id}`), kind: 'DIVIDE_TRANSPORT', truckId: other.piece.id, points: points - EXTENDER_POINTS } as GameAction;
        if (points > EXTENDER_POINTS && legal(divide)) return decision(divide, `split ${points - EXTENDER_POINTS} Transport Point(s) off to leave ${EXTENDER_POINTS} for an Extender`, terms);
        break;
      }
    }
    // The other trucks have not arrived: wait here.
    notes.done.add(id);
    return null;
  }
  const moves = actions.candidates('MOVE_PIECE', id, TRUCK_MOVE_BUDGET);
  const onto = moves.find((move) => destinationOf(move) === plan.site);
  if (onto && preservesFriendlySupply(context, onto)) return decision(onto, `truck to the Extender site ${plan.site}`, terms);
  const toward = moves.map((move) => ({ move, gain: hexesBetween(unit.hexId, plan.site) - hexesBetween(destinationOf(move)!, plan.site) }))
    .filter(({ move, gain }) => gain > 0 && situation.nearestEnemy(destinationOf(move)!).distance > 2)
    .sort((left, right) => right.gain - left.gain || situation.threatAt(destinationOf(left.move)!) - situation.threatAt(destinationOf(right.move)!))
    .find(({ move }) => preservesFriendlySupply(context, move));
  notes.done.add(id);
  if (!toward) return null;
  return decision(toward.move, `truck toward the Extender site ${plan.site}`, [...terms, { term: 'toward-goal', value: toward.gain * w.truckTowardGoal }]);
};

/** Worth of each Token railed to an HQ, in hexes of progress toward the front. */
const RAIL_HQ_VALUE = 10;
/** Rail moves shorter than this many hexes toward the front are not worth the Rail Cap. */
const RAIL_MIN_GAIN_HEXES = 3;
/** SP detrain at a station at least this far from the enemy (13.3e keeps them out of enemy ZOC; this keeps them off the line). */
const RAIL_SAFE_DISTANCE = 3;

/**
 * heuristic@12, rail (13.3): before trucks move, Rail Cap ships SP and far-off units from stations in the rear to the
 * station nearest the front that is safe from the enemy, the largest gain toward the front first. Trucks then carry the
 * SP on from that railhead (they cannot load SP detrained this phase, 12.2a, so the haul continues next turn).
 */
const railStep = (context: BotDecisionContext, situation: Situation, facts: BotGameFacts, notes: StepNotes, front: HexId | null): BotDecision | null => {
  if (notes.railDone || front === null) return null;
  const sideTraced = new Set(context.actions.traceCoverage().hexIds.map(String));
  const hqs = situation.own.filter((unit) => unit.piece.role === 'HQ');
  const nearestHqDist = (hexId: HexId) => hqs.length === 0 ? Number.POSITIVE_INFINITY
    : Math.min(...hqs.map((hq) => hexesBetween(hexId, hq.hexId)));
  // theaterAllocation: a placed, empty truck loads where the plan counted its load; rail leaves that much there (a full
  // truck's worth each) and may move the rest. Leaving the whole hex instead stranded 50-130T at map-edge entries.
  const reserved = new Map<string, number>();
  for (const [truckId, placement] of notes.truckPlan ?? []) {
    const truck = situation.own.find(({ piece }) => piece.id === truckId);
    if (placement.pickup === null || notes.truckDelivered?.has(truckId) || !truck || (truck.piece.carriedTokens ?? 0) > 0) continue;
    reserved.set(String(placement.pickup), (reserved.get(String(placement.pickup)) ?? 0) + truckCapacityTokens(facts, truck));
  }
  const loadableAt = (hexId: HexId) => situation.own.filter((unit) => unit.piece.role === 'DUMP' && unit.hexId === hexId && !String(unit.piece.id).includes('-stock-'))
    .reduce((total, unit) => total + (unit.piece.resourceQuantity ?? 0), 0) - (notes.railedTo?.get(hexId) ?? 0);
  let best: { action: GameAction; value: number; gain: number } | null = null;
  for (const candidate of context.actions.candidates('RAIL_MOVE', null, 1000)) {
    if (candidate.kind !== 'RAIL_MOVE') continue;
    let action = candidate;
    const kept = reserved.get(String(candidate.fromHexId)) ?? 0;
    if (kept > 0 && candidate.supply.length > 0) {
      const allowed = Math.min(candidate.supply[0]!.tokens, loadableAt(candidate.fromHexId) - kept);
      if (allowed <= 0) continue;
      action = { ...candidate, supply: [{ ...candidate.supply[0]!, tokens: allowed }] };
    }
    if (situation.nearestEnemy(action.toHexId).distance < RAIL_SAFE_DISTANCE) continue;
    const gain = hexesBetween(action.fromHexId, front) - hexesBetween(action.toHexId, front);
    const tokens = action.supply.reduce((total, { tokens: quantity }) => total + quantity, 0);
    // heuristic@79: SP detrained where an HQ can draw it (12.3b) is thrown on to the units as fuel and trace.
    const feedsHq = tokens > 0 && situation.own.some((unit) => unit.piece.role === 'HQ'
      && context.actions.drawReach(action.toHexId).has(String(unit.hexId)) && !context.actions.drawReach(action.fromHexId).has(String(unit.hexId)));
    // A garrison's own stock and SP on front-line or untraced objectives stay where they are; rear traced rail-town objectives may forward surplus SP.
    const protectedObj = situation.objectives.some(({ hexId }) => hexId === action.fromHexId)
      && (!sideTraced.has(String(action.fromHexId)) || situation.nearestEnemy(action.fromHexId).distance < PICKUP_SAFE_DISTANCE);
    if (action.supply.some(({ sourcePieceId }) => String(sourcePieceId).includes('-stock-')) || (tokens > 0 && protectedObj)) continue;
    // Units ride when far from the front (COMBAT >= 10 hexes) or when a REPLACEMENT is > 2 hexes from any HQ and rail puts it within 2 hexes (or >= 3 hexes closer).
    const combatUnits = action.unitIds.filter((id) => {
      const unit = situation.own.find(({ piece }) => piece.id === id);
      return unit !== undefined && unit.piece.role === 'COMBAT' && hexesBetween(unit.hexId, front) >= 10;
    }).length;
    const replUnits = situation.turnsLeft < 1 || hqs.length === 0 ? 0 : action.unitIds.filter((id) => {
      const unit = situation.own.find(({ piece }) => piece.id === id);
      if (!unit || unit.piece.role !== 'REPLACEMENT') return false;
      const before = nearestHqDist(action.fromHexId);
      const after = nearestHqDist(action.toHexId);
      return before > 2 && sideTraced.has(String(action.toHexId)) && (after <= 2 || before - after >= RAIL_MIN_GAIN_HEXES);
    }).length;
    if (action.unitIds.length > 0 && combatUnits === 0 && replUnits === 0) continue;
    if (replUnits === 0 && gain < (feedsHq ? 1 : RAIL_MIN_GAIN_HEXES)) continue;
    const replGain = replUnits > 0 ? Math.max(1, nearestHqDist(action.fromHexId) - nearestHqDist(action.toHexId)) : 0;
    const value = Math.max(0, gain) * (tokens + combatUnits * 8) + (feedsHq ? tokens * RAIL_HQ_VALUE : 0) + replUnits * (replGain * 6 + (nearestHqDist(action.toHexId) <= 2 ? 24 : 0));
    if (value > 0 && (!best || value > best.value)) best = { action, value, gain: replUnits > 0 ? replGain : gain };
  }
  if (!best) { notes.railDone = true; return null; }
  if (best.action.kind === 'RAIL_MOVE') {
    const railed = best.action.supply.reduce((total, { tokens }) => total + tokens, 0);
    if (railed > 0) (notes.railedTo ??= new Map()).set(best.action.toHexId, (notes.railedTo.get(best.action.toHexId) ?? 0) + railed);
  }
  return decision(best.action, `rail ${best.gain} hexes toward the front`, [{ term: 'rail', value: best.value }]);
};

/** Ships land no closer than this to the enemy when a safer port is open. */
const SEA_SAFE_DISTANCE = 3;

/**
 * Shipping (19.0f): what waits in the reinforcement Box is landed first, combat units before SP (an SP shipment fills a port
 * to the last Token, which would leave the units waiting for ever), then SP, then Repls and trucks, at the open port nearest
 * the front that is safe from the enemy; then cargo in a port far behind the front moves by sea to a port nearer it, as rail
 * does. Sea Cap and port capacity decide how much lands each turn.
 */
const seaStep = (context: BotDecisionContext, situation: Situation, facts: BotGameFacts, notes: StepNotes, front: HexId | null): BotDecision | null => {
  if (notes.seaDone || front === null) return null;
  const sideTraced = new Set(context.actions.traceCoverage().hexIds.map(String));
  const roleOf = new Map((context.view.projection?.stacks ?? []).flatMap(({ pieces }) => pieces).map((piece) => [String(piece.id), piece.role]));
  const reserved = new Map<string, number>();
  for (const [truckId, placement] of notes.truckPlan ?? []) {
    const truck = situation.own.find(({ piece }) => piece.id === truckId);
    if (placement.pickup === null || notes.truckDelivered?.has(truckId) || !truck || (truck.piece.carriedTokens ?? 0) > 0) continue;
    reserved.set(String(placement.pickup), (reserved.get(String(placement.pickup)) ?? 0) + truckCapacityTokens(facts, truck));
  }
  const loadableAt = (hexId: HexId) => situation.own.filter((unit) => unit.piece.role === 'DUMP' && unit.hexId === hexId && !String(unit.piece.id).includes('-stock-'))
    .reduce((total, unit) => total + (unit.piece.resourceQuantity ?? 0), 0) - (notes.railedTo?.get(hexId) ?? 0);
  let best: { action: GameAction; value: number; why: string } | null = null;
  for (const candidate of context.actions.candidates('SEA_MOVE', null, 400)) {
    if (candidate.kind !== 'SEA_MOVE') continue;
    let action = candidate;
    if (action.fromHexId !== null) {
      const kept = reserved.get(String(action.fromHexId)) ?? 0;
      if (kept > 0 && action.supply.length > 0) {
        const allowed = Math.min(action.supply[0]!.tokens, loadableAt(action.fromHexId) - kept);
        if (allowed <= 0) continue;
        action = { ...action, supply: [{ ...action.supply[0]!, tokens: allowed }] };
      }
    }
    const tokens = action.supply.reduce((total, { tokens: quantity }) => total + quantity, 0);
    const safe = situation.nearestEnemy(action.toHexId).distance >= SEA_SAFE_DISTANCE;
    const closeness = 40 - hexesBetween(action.toHexId, front);
    let value: number;
    if (action.fromHexId === null) {
      const role = action.unitIds.length > 0 ? roleOf.get(String(action.unitIds[0])) : undefined;
      const combat = role === 'COMBAT' || role === 'ARTILLERY' || role === 'HQ';
      value = 1000 + (combat ? 400 : tokens > 0 ? 200 + tokens : 100) + closeness + (safe ? 50 : 0);
    } else {
      const gain = hexesBetween(action.fromHexId, front) - hexesBetween(action.toHexId, front);
      const protectedObj = situation.objectives.some(({ hexId }) => hexId === action.fromHexId)
        && (!sideTraced.has(String(action.fromHexId)) || situation.nearestEnemy(action.fromHexId).distance < PICKUP_SAFE_DISTANCE);
      if (gain < RAIL_MIN_GAIN_HEXES || !safe || action.supply.some(({ sourcePieceId }) => String(sourcePieceId).includes('-stock-'))
        || (tokens > 0 && protectedObj)) continue;
      // Only ship rear COMBAT units far from the front, matching railStep (never ship HQs/trucks/front-line units away).
      const units = action.unitIds.filter((id) => {
        const unit = situation.own.find(({ piece }) => piece.id === id);
        return unit !== undefined && unit.piece.role === 'COMBAT' && hexesBetween(unit.hexId, front) >= 10;
      }).length;
      if (action.unitIds.length > 0 && units === 0) continue;
      value = gain * (tokens + units * 8);
    }
    if (!best || value > best.value) best = { action, value, why: action.fromHexId === null ? `land ${tokens > 0 ? `${tokens}T` : 'a unit'} from the reinforcement Box at ${action.toHexId}` : `ship toward the front to ${action.toHexId}` };
  }
  if (!best) { notes.seaDone = true; return null; }
  if (best.action.kind === 'SEA_MOVE') {
    const shipped = best.action.supply.reduce((total, { tokens }) => total + tokens, 0);
    if (shipped > 0) (notes.railedTo ??= new Map()).set(best.action.toHexId, (notes.railedTo.get(best.action.toHexId) ?? 0) + shipped);
  }
  return decision(best.action, best.why, [{ term: 'sea', value: best.value }]);
};

/** Keep ordinary movement inside supply; funded combat advances have their own guard. */
const preservesFriendlySupply = (context: BotDecisionContext, action: GameAction,
  observe?: (explanation: RuleExplanation, preserved: boolean) => void): boolean => {
  const { explanation } = context.actions.explain(action);
  const preserved = keepsFriendlySupply(explanation);
  observe?.(explanation, preserved);
  return preserved;
};

/**
 * theaterAllocation: the move may cost the movers their trace (they eat, 12.6c), but no other unit its trace or rations.
 * With `eatsThere` the mover must have trace or SP in reach where it ends, as the rules see it after the move: the hex it
 * leaves may have kept an enemy ZOC off the draw path (heuristic@90; a stager's SP arrives later, so its drop is exempt).
 */
const preservesOtherSupply = (context: BotDecisionContext, action: GameAction, eatsThere: boolean, requiredRation = 1): boolean => {
  const { explanation } = context.actions.explain(action);
  const fact = (key: string) => explanation.facts.find((entry) => entry.key === key)?.value;
  return explanation.allowed && fact('supply.relocationOtherTraceLost') === 0 && fact('supply.relocationFeedLost') === 0
    && (!eatsThere || fact('supply.relocationMoverHasTrace') === true || Number(fact('supply.relocationMoverRation') ?? 0) >= requiredRation);
};

const keepsFriendlySupply = (explanation: RuleExplanation): boolean => {
  const lost = explanation.facts.find(({ key }) => key === 'supply.relocationTraceLost')?.value;
  const feedLost = explanation.facts.find(({ key }) => key === 'supply.relocationFeedLost')?.value;
  const otherLost = explanation.facts.find(f => f.key === 'supply.relocationOtherTraceLost')?.value;
  const safe = explanation.allowed && otherLost === 0 && feedLost === 0 && lost === 0;
  if (!safe) debug?.(`keep friendly supply: ${explanation.actionKind} lacks preserved trace or allocated rations`);
  return safe;
};

const preservesRations = (context: BotDecisionContext, action: GameAction): boolean => {
  const { explanation } = context.actions.explain(action);
  return explanation.allowed && explanation.facts.some(f => f.key === 'supply.rationCommitmentsPreserved' && f.value === true);
};

const movementStep = (context: BotDecisionContext, situation: Situation, facts: BotGameFacts, w: HeuristicWeights): BotDecision | null => {
  const { actions } = context;
  const notes = notesOf(context);
  const traced = context.actions.traceCoverage();
  const coverage = new Set(traced.hexIds);
  const direct = new Set(traced.directHexIds);
  // For HQs, use directHexIds (12.3b: an HQ throws only from a direct source draw, never daisy-chained off another HQ).
  const unitCoverage = (unit: OwnUnit): ReadonlySet<string> => {
    const cov = context.actions.traceCoverage(unit.piece.id);
    return new Set(unit.piece.role === 'HQ' ? cov.directHexIds : cov.hexIds);
  };
  const unitFeeds = (unit: OwnUnit): readonly FeedSource[] => context.actions.feedCoverage(unit.piece.id);
  const sideFeeds = context.actions.feedCoverage();
  if (notes.extender === undefined) {
    notes.extender = planExtender(context, situation, facts, w);
    if (notes.extender) debug?.(`EXTENDER ${notes.extender.site} +${notes.extender.gain}VP trucks ${notes.extender.truckIds.join(' ')}`);
  }
  if (notes.effort === undefined) {
    const efforts = w.theaterAllocation > 0 && situation.attack && !situation.defending
      ? theaterEfforts(context, situation, facts, w, notes) : chooseEfforts(situation, w, w.assaultMaxEfforts);
    notes.effort = efforts[0] ?? null;
    notes.secondary = efforts.slice(1);
    if (w.defenderCut > 0 && situation.defending && context.view.projection?.sequence.phase === 'MOVEMENT') {
      const cuts = planCuts(context, situation, w);
      notes.cutPlan = new Map(cuts.map(({ unitId, hexId }) => [unitId, hexId]));
      notes.theaterUnits = new Set([...(notes.theaterUnits ?? []), ...notes.cutPlan.keys()]);
      if (cuts.length > 0) debug?.(`CUT ${cuts.map(({ unitId, hexId, cut }) => `${unitId}>${hexId}#${cut}`).join(' ')}`);
    }
  }
  notes.directDumpHexes = new Set([
    ...situation.own
      .filter((unit) => (unit.piece.role === 'DUMP' && (unit.piece.resourceQuantity ?? 0) > 0)
        || (unit.piece.role === 'TRUCK' && (unit.piece.carriedTokens ?? 0) > 0))
      .flatMap((dump) => [...context.actions.drawReach(dump.hexId)]),
    ...[...(notes.truckPlan?.values() ?? [])].flatMap(({ drop }) => [...context.actions.drawReach(drop)]),
  ]);
  const effort = notes.effort;
  if (effort) debug?.(`MAIN EFFORT ${effort.hexId} vs ${effort.defenders.toFixed(1)} with ${effort.unitIds.size} unit(s), lead ${effort.lead}`);
  if (!notes.targets) {
    const theaterProtected = new Set<PieceId>([...(notes.theaterObjectives?.keys() ?? []), ...(notes.stagers?.keys() ?? [])]);
    notes.targets = planTargets(situation, coverage, unitCoverage, w, [...(effort ? [effort] : []), ...(notes.secondary ?? [])], fedHexes(sideFeeds), theaterProtected);
    for (const [unitId, hexId] of notes.captures ?? []) notes.targets.set(unitId, { hexId, purpose: 'CAPTURE' });
    for (const [unitId, target] of notes.stagerTargets ?? []) notes.targets.set(unitId, target);
  }
  // heuristic@79: where an HQ can stand and draw SP that Rail Cap brings to a station this step (12.3a, 13.3c).
  const hasRailCap = context.view.projection?.sequence.phase === 'MOVEMENT'
    && (context.view.projection?.railCap?.[0]?.remainingQuarters ?? 0) > 0;
  notes.railDraw ??= hasRailCap
    ? new Set(railStations(situation, coverage).flatMap((station) => [...context.actions.drawReach(station)]))
    : new Set();
  // HQs follow the main effort's lead (their own scores keep them in supply and away from the enemy), else the army.
  const front = effort?.lead ?? armyCenter(situation);
  // HQs move first: their throw range decides where the rest is in trace supply (12.3b).
  notes.relief ??= { hexIds: reliefTargets(context, situation, w), sent: new Map(), delivered: new Set() };
  const reliefTrucks = notes.relief.trucks ??= assignReliefTrucks(situation, notes, notes.relief.hexIds);
  // Deliver an urgent ration before field units move away from the route's ZOC-negating
  // hexes. Otherwise a legal rescue available at the start of the phase can disappear.
  // Only the dedicated relief truck(s) run early (-1); other trucks run at order 3 after HQs, rail, and combat units.
  // theaterAllocation: a stager moves to its drop right after the HQs, then the trucks placed there unload beside it
  // (13.2f), before the other combat units move: these see the SP on the map when they leave trace for their attack positions.
  // extenderPlan: the Extender forms first, so the HQs and units that move after it see its draw as trace (12.7a).
  const forExtender = (unit: OwnUnit) => unit.piece.role === 'TRUCK' && !notes.extenderFormed && (notes.extender?.truckIds.includes(unit.piece.id) ?? false);
  const forRelief = (unit: OwnUnit) => unit.piece.role === 'TRUCK' && reliefTrucks.has(unit.piece.id)
    && notes.relief!.hexIds.some((hexId) => !notes.relief!.delivered.has(hexId)
      && (!notes.relief!.sent.has(hexId) || notes.relief!.sent.get(hexId) === unit.piece.id));
  const inMovementPhase = context.view.projection?.sequence.phase === 'MOVEMENT';
  const order = (unit: OwnUnit) => forExtender(unit) ? -2 : forRelief(unit) ? -1
    : unit.piece.role === 'HQ' ? 0 : notes.stagers?.has(unit.piece.id) ? 0.4 : notes.truckPlan?.has(unit.piece.id) && !notes.truckDelivered?.has(unit.piece.id) ? 0.6 : unit.piece.role === 'COMBAT' ? 1 : unit.piece.role === 'ARTILLERY' ? 2 : unit.piece.role === 'REPLACEMENT' && inMovementPhase && situation.turnsLeft >= 1 ? 2.5 : unit.piece.role === 'TRUCK' ? 3 : 9;
  const units = situation.own.filter((unit) => order(unit) < 9 && !notes.done.has(unit.piece.id))
    .sort((left, right) => order(left) - order(right) || String(left.piece.id).localeCompare(String(right.piece.id)));
  // heuristic@79: rail and sea wait for the HQs. An HQ in Combat Mode on a railroad hex makes it a station (13.8c), and SP
  // railed to it or beside it is what the HQ throws to the units as fuel and trace (12.3b, 12.5c), before they move.
  if (inMovementPhase && !units.some((unit) => unit.piece.role === 'HQ')) {
    const shipped = seaStep(context, situation, facts, notes, front);
    if (shipped) return shipped;
    const railed = railStep(context, situation, facts, notes, front);
    if (railed) return railed;
  }
  let engagedCache: readonly HexId[] | null = null;
  const engaged = () => engagedCache ??= engagedEnemyHexes(situation);
  const opponentTurnRemains = situation.turnsLeft > 0 || context.view.projection!.sequence.playerTurnIndex === 0;
  const knowledge = knowledgeOf(facts);
  const ownAllPieces = context.view.projection!.stacks.flatMap((s) => s.pieces).filter((p) => p.ownerId === situation.playerId);
  const hasMobileDead = ownAllPieces.some((p) => p.location.kind === 'ELIMINATED' && ['COMBAT', 'ARTILLERY'].includes(p.role)
    && knowledge.definition(p)?.counter?.rebuildable
    && knowledge.definition(p)?.faces.some((f) => f.steps.some((s) => Number(s.movementPointTicks ?? 0) > 0)));
  const hqNeedsRebuildMode = (hq: OwnUnit): boolean => {
    if (situation.turnsLeft < 1) return false;
    const repls = situation.own.filter((u) => u.piece.role === 'REPLACEMENT' && (u.piece.resourceQuantity ?? 0) > 0
      && hexesBetween(u.hexId, hq.hexId) <= 2 && situation.nearestEnemy(u.hexId).distance >= 2);
    if (repls.length === 0) return false;
    // Skip if another friendly HQ already in Combat Mode covers all these Repls.
    const uncoveredRepls = repls.filter((r) => !situation.own.some((other) => other.piece.role === 'HQ'
      && other.piece.id !== hq.piece.id && other.piece.mode === 'COMBAT' && hexesBetween(other.hexId, r.hexId) <= 2));
    if (uncoveredRepls.length === 0) return false;
    const reducedHere = uncoveredRepls.some((r) => situation.friendlyAt(r.hexId).some((u) => ['COMBAT', 'ARTILLERY'].includes(u.piece.role)
      && knowledge.definition(u.piece)?.counter?.rebuildable
      && knowledge.definition(u.piece)!.faces.some((f) => f.steps.some((s) => s.remainingSteps > (u.piece.remainingSteps ?? 0)))));
    if (!reducedHere && !hasMobileDead) return false;
    return situation.turnsLeft > 3 || (front !== null && hexesBetween(hq.hexId, front) <= 8);
  };
  // A combat unit's own trace applies 12.6f (the formation's common route) and 13.1d; others use the side's trace.
  // heuristic@11: HQs and artillery too: an HQ's own throw does not supply itself (12.3b), and an HQ only supplies its
  // own division (13.1d). An HQ's own throw does not feed itself either (12.3b): it needs a dump that reaches it directly.
  const scoringInputs = (unit: OwnUnit) => ({
    reach: unit.piece.role === 'COMBAT' || unit.piece.role === 'HQ' || unit.piece.role === 'ARTILLERY' || unit.piece.role === 'REPLACEMENT' ? unitCoverage(unit) : coverage,
    feeds: unit.piece.role === 'COMBAT' || unit.piece.role === 'ARTILLERY' ? unitFeeds(unit) : unit.piece.role === 'HQ' ? context.actions.feedCoverage(unit.piece.id) : sideFeeds,
    engaged: unit.piece.role === 'ARTILLERY' ? engaged() : [] as readonly HexId[],
  });
  /**
   * heuristic@95: the best end of a move begun where the unit stands, in `mode` (its own when omitted), as if fueled
   * (12.5a: projectedReach), scored as `scored` would be (the unit itself unless another mode is weighed); null when no
   * hex scores above staying. It decides whether fuel is worth paying and whether Combat Mode reaches the same end.
   */
  const bestProjected = (unit: OwnUnit, mode?: OcsMode, scored: OwnUnit = unit): { hexId: HexId; score: number } | null => {
    const { reach, feeds, engaged: near } = scoringInputs(unit);
    const target = notes.targets!.get(unit.piece.id);
    const score = (path: readonly HexId[]) => sum(scoreDestination(situation, scored, target, path, notes, reach, direct, front, w, feeds, opponentTurnRemains, effort, near));
    const stay = score([unit.hexId]);
    const originTraced = reach.has(unit.hexId);
    const stage = notes.stagers?.get(unit.piece.id);
    const objective = notes.theaterObjectives?.get(unit.piece.id);
    const trucked = objective !== undefined && [...(notes.truckPlan?.values() ?? [])].some((placement) => placement.objective === objective);
    const attackPos = (hexId: HexId) => objective !== undefined
      && (situation.enemy.get(objective)?.hasCombatUnit ? hexesBetween(hexId, objective) === 1 : hexId === objective);
    let best: { hexId: HexId; score: number } | null = null;
    for (const { hexId } of context.actions.projectedReach(unit.piece.id, unit.hexId, mode)) {
      if (hexId === unit.hexId) continue;
      // Skip out-of-trace destinations that preservesFriendlySupply will reject when the unit starts in trace.
      if (originTraced && !reach.has(hexId)) {
        const allowedOut = hexId === stage
          || ((trucked || attackPos(hexId)) && feedSourceFor(notes, feeds, unit, hexId) !== null)
          || situation.nearestEnemy(hexId).distance <= 1;
        if (!allowedOut) continue;
      }
      const value = score([unit.hexId, hexId]);
      if (value > stay && (best === null || value > best.score)) best = { hexId, score: value };
    }
    return best;
  };
  /** Whether a unit with fuel paid would want to move this phase: Combat units toward their target, HQs and artillery unless deployed in place. */
  const wantsToMove = (unit: OwnUnit): boolean => {
    if (!((unit.profile?.movement ?? 0) > 0)) return false;
    // Outside Movement Phase (Exploitation), only units that can actually move this phase want to move (11.0a).
    if (!inMovementPhase && unit.piece.mode !== 'EXPLOITATION' && actions.movementRange(unit.piece.id).length === 0
      && !actions.fuelPreview(unit.piece.id).some(({ fueledPieceIds }) => fueledPieceIds.includes(unit.piece.id))) return false;
    const target = notes.targets!.get(unit.piece.id);
    if (unit.piece.role === 'COMBAT') return target !== undefined && hexesBetween(unit.hexId, target.hexId) > 0;
    if (unit.piece.role === 'REPLACEMENT') {
      if (situation.turnsLeft < 1) return false;
      const hqs = situation.own.filter((other) => other.piece.role === 'HQ');
      if (hqs.length === 0) return false;
      const combatHqs = hqs.filter((hq) => hq.piece.mode === 'COMBAT');
      const preferredHqs = combatHqs.length > 0 ? combatHqs : hqs;
      const alreadyPlaced = unitCoverage(unit).has(unit.hexId) && situation.nearestEnemy(unit.hexId).distance >= 2
        && preferredHqs.some((hq) => hexesBetween(unit.hexId, hq.hexId) <= 2);
      if (alreadyPlaced) return false;
      // Only spend fuel on EQ Repls when there is rebuild demand or >= 2 turns remain to use them.
      if (needsFuel(facts, unit) && !hasMobileDead && situation.turnsLeft < 2) return false;
      return true;
    }
    if (unit.piece.role !== 'ARTILLERY' || unit.piece.mode !== 'COMBAT') return true;
    // Artillery already deployed in Combat Mode on a safe, escorted, supplied firing hex covering the effort/engaged target
    // does not need to burn fuel just to stand still.
    const enemyDistance = situation.nearestEnemy(unit.hexId).distance;
    const range = Math.max(1, unit.profile?.range ?? 1);
    const deployedInPlace = enemyDistance >= 2 && enemyDistance <= range
      && (enemyDistance > w.artilleryEscortDistance || situation.friendlyAt(unit.hexId).some((other) => other.piece.id !== unit.piece.id && situation.isCombatUnit(other)))
      && unitCoverage(unit).has(unit.hexId)
      && ((effort !== null && hexesBetween(unit.hexId, effort.hexId) <= range)
        || (effort === null && engaged().some((hexId) => hexesBetween(unit.hexId, hexId) <= range)));
    return !deployedInPlace;
  };
  /**
   * heuristic@95: the fuel payment for `unit` (12.5c), priced by the units it serves. The Formation and HQ Methods cost 1 SP
   * and fuel every unit they cover; the Single-Unit Method costs 1T a unit. A shared payment is worth its price only for
   * the covered units that would move this phase; otherwise the unit pays for itself. heuristic@1-94 always took the
   * Formation, then HQ Method: in a v94 census 143 of 336 Formation payments in attack games moved one unit and 41 none.
   */
  const chooseFuel = (unit: OwnUnit): GameAction | undefined => {
    const preview = context.actions.fuelPreview(unit.piece.id);
    const single = preview.find(({ method }) => method === 'SINGLE_UNIT')?.tokens ?? FUEL_COSTS.singleUnit;
    const wouldMoveCache = new Map<PieceId, boolean>();
    const wouldMove = (pieceId: PieceId): boolean => {
      let value = wouldMoveCache.get(pieceId);
      if (value === undefined) {
        const other = situation.own.find(({ piece }) => piece.id === pieceId);
        value = other !== undefined && !notes.done.has(pieceId) && wantsToMove(other) && bestProjected(other) !== null;
        wouldMoveCache.set(pieceId, value);
      }
      return value;
    };
    const saving = (action: GameAction): number => {
      if (action.kind !== 'PAY_FUEL' || action.method === 'SINGLE_UNIT') return 0;
      const option = preview.find(({ method }) => method === action.method);
      return option === undefined ? Number.NEGATIVE_INFINITY : option.fueledPieceIds.filter(wouldMove).length * single - option.tokens;
    };
    return [...context.actions.candidates('PAY_FUEL', unit.piece.id)]
      .filter((action) => {
        if (action.kind !== 'PAY_FUEL' || action.method === 'SINGLE_UNIT') return true;
        const option = preview.find(({ method }) => method === action.method);
        if (!option) return false;
        // If this shared payment does not fuel `unit` itself (e.g. an immobile HQ in Exploitation), only pay when it saves SP.
        return option.fueledPieceIds.includes(unit.piece.id) || saving(action) >= 0;
      })
      .map((action) => ({ action, saving: saving(action) }))
      .sort((left, right) => right.saving - left.saving || fuelRank(left.action) - fuelRank(right.action))
      .find(({ action }) => preservesRations(context, action))?.action;
  };
  for (const unit of units) {
    const id = unit.piece.id;
    if (unit.piece.role === 'TRUCK') {
      const step = forExtender(unit) ? extenderStep(context, situation, facts, unit, notes, w) : truckStep(context, situation, facts, unit, notes, w, effort);
      if (step) return step;
      continue;
    }
    // In Exploitation Phase, skip units that cannot move this phase (unless an HQ can save SP via HQ fuel for 4+ exploiting movers).
    if (!inMovementPhase && unit.piece.mode !== 'EXPLOITATION' && actions.movementRange(id).length === 0) {
      const preview = actions.fuelPreview(id);
      const canFuelSelf = preview.some(({ fueledPieceIds }) => fueledPieceIds.includes(id));
      if (!canFuelSelf) {
        if (unit.piece.role === 'HQ' && !notes.fueled.has(id)) {
          notes.fueled.add(id);
          const sharedFuel = chooseFuel(unit);
          if (sharedFuel) return decision(sharedFuel, `fuel to move (${sharedFuel.kind === 'PAY_FUEL' ? sharedFuel.method : ''})`, [{ term: 'fuel', value: 1 }]);
        }
        notes.done.add(id);
        continue;
      }
    }
    const target = notes.targets.get(id);
    const enemyDistance = situation.nearestEnemy(unit.hexId).distance;
    const artilleryEngaged = unit.piece.role === 'ARTILLERY' ? engaged() : [];
    // Mode first (5.4): Combat Mode near the enemy for strength and ZOC, Strat Mode far behind the lines.
    if (!notes.modeSet.has(id)) {
      notes.modeSet.add(id);
      // defenderCut: a cutting unit moves in Combat Mode, as its reach was planned, and exerts its ZOC there (4.5).
      let wanted: OcsMode | null = unit.piece.role === 'COMBAT' && notes.cutPlan?.has(id) ? 'COMBAT'
        : unit.piece.role === 'COMBAT' ? combatUnitMode(situation, facts, unit, target, w, combatUnitHasFuel(context, facts, unit, unitFeeds(unit)))
        : unit.piece.role === 'ARTILLERY' ? artilleryUnitMode(context, situation, facts, unit, front, effort, artilleryEngaged, unitCoverage(unit), direct, unitFeeds(unit), notes, w, situation.turnsLeft > 0 || context.view.projection!.sequence.playerTurnIndex === 0)
        // An HQ with the army stays in Combat Mode to rebuild units (13.5a); one far behind moves up in Move Mode.
        // A placed HQ moves in Move Mode, as its reach was planned; it throws in either (12.6e).
        : unit.piece.role === 'HQ' && notes.hqPlan?.has(id) && notes.hqPlan.get(id)!.moveTo !== unit.hexId ? 'MOVE'
        : unit.piece.role === 'HQ' ? (hqNeedsRebuildMode(unit) || (front !== null && (hexesBetween(unit.hexId, front) <= w.hqCombatModeRadius
            // heuristic@79: on a railroad hex an HQ in Combat Mode is a station (13.8c); it stays there while the army is near.
            || (railheadHex(situation, unit.hexId) && hexesBetween(unit.hexId, front) <= w.hqRailheadReach))) ? 'COMBAT' : 'MOVE') : null;
      // heuristic@95, zero regret: a combat unit about to move in Move Mode to a hex next to the enemy changes to Combat
      // Mode when Combat Mode reaches the same hex (5.4: free; 4.4b: Combat Mode exerts ZOC and has higher strength).
      if (unit.piece.role === 'COMBAT' && (wanted ?? unit.piece.mode) === 'MOVE' && wantsToMove(unit)) {
        const best = bestProjected(unit, 'MOVE', unit.piece.mode === 'MOVE' ? unit : { ...unit, piece: { ...unit.piece, mode: 'MOVE' } });
        if (best !== null && situation.nearestEnemy(best.hexId).distance <= 1
          && actions.projectedReach(id, unit.hexId, 'COMBAT').some(({ hexId }) => hexId === best.hexId)) wanted = 'COMBAT';
      }
      if (wanted !== null && unit.piece.mode !== wanted
        && !(unit.piece.mode === 'DG' && unit.piece.currentFaceId === wanted.toLowerCase())) {
        const change = actions.candidates('CHANGE_MODE', id).find((action) => action.kind === 'CHANGE_MODE' && action.mode === wanted);
        if (change && preservesFriendlySupply(context, change)) {
          return decision(change, `${wanted} mode (${enemyDistance} hexes from the enemy)`, [{ term: 'mode', value: 1 }]);
        }
      }
    }
    // Overrun what is in the way when the table promises a clear result (8.0).
    if (unit.piece.role === 'COMBAT') {
      const overrun = bestCombat(context, situation, facts, w, actions.candidates('DECLARE_COMBAT', id, 20), w.attackThreshold * w.overrunThresholdFactor);
      if (overrun) return overrun;
    }
    // Fast mobile units (recon, mechanized, HQs, Strat mode) can reach 400+ hexes; do not truncate their destinations.
    const moveBudget = THEATER_MOVE_BUDGET;
    let moves = actions.candidates('MOVE_PIECE', id, moveBudget);
    if (moves.length === 0 && !notes.fueled.has(id)) {
      notes.fueled.add(id);
      // Combat units fuel to reach their target; HQs and moving artillery fuel only when their current face can actually move (MA > 0).
      // heuristic@95: and only when, fueled, some move would score above staying. heuristic@1-94 paid first and then often
      // stayed: in a v94 census 196 Single-Unit payments went unused, 121 of them by units already next to the enemy.
      const fuel = wantsToMove(unit) && bestProjected(unit) !== null ? chooseFuel(unit) : undefined;
      if (fuel) return decision(fuel, `fuel to move (${fuel.kind === 'PAY_FUEL' ? fuel.method : ''})`, [{ term: 'fuel', value: 1 }]);
    }
    notes.done.add(id);
    moves = actions.candidates('MOVE_PIECE', id, moveBudget);
    if (moves.length === 0) {
      if (unit.piece.role === 'COMBAT' && target !== undefined && hexesBetween(unit.hexId, target.hexId) > 0 && needsFuel(facts, unit)
        && actions.candidates('PAY_FUEL', id).length === 0) notes.stranded.set(id, unit.hexId);
      if (unit.piece.role === 'HQ') markCovered(situation, notes, unit, unit.hexId);
      debug?.(`${unit.piece.role} ${id} at ${unit.hexId} mode ${unit.piece.mode} ${unitCoverage(unit).has(unit.hexId) ? 'in-trace' : 'OUT-OF-TRACE'} target ${target?.purpose ?? '-'} ${target?.hexId ?? ''} enemy ${enemyDistance}: no moves `
        + `(fuel offers ${actions.candidates('PAY_FUEL', id).length})`);
      continue;
    }
    const { reach, feeds } = scoringInputs(unit);
    const stayTerms = scoreDestination(situation, unit, target, [unit.hexId], notes, reach, direct, front, w, feeds, opponentTurnRemains, effort, artilleryEngaged);
    const stay = sum(stayTerms);
    let best: { action: GameAction; terms: BotScoreTerm[] } | null = null;
    const scored: { action: GameAction; terms: BotScoreTerm[] }[] = [];
    for (const move of moves) {
      if (move.kind !== 'MOVE_PIECE') continue;
      const terms = scoreDestination(situation, unit, target, move.path, notes, reach, direct, front, w, feeds, opponentTurnRemains, effort, artilleryEngaged);
      scored.push({ action: move, terms });
    }
    const movementObservation = context.observation?.movement({ pieceId: id, role: unit.piece.role, assignedTarget: target ?? null,
      stay: { origin: unit.hexId, terms: stayTerms, score: stay }, scored });
    // A profitable, supplied capture beats merely approaching a hunt/assault target (VP > Kill > Loss).
    // While an opposing turn remains, prefer captures ending on a VP. In the final second
    // turn, control from passing through counts too; retaining an army there has no later-turn benefit.
    const captureSwing = (action: GameAction): number => {
      if (unit.piece.role !== 'COMBAT' || action.kind !== 'MOVE_PIECE'
        || opponentTurnRemains && !situation.objectives.some(o => o.controllerId !== situation.playerId && o.hexId === action.path.at(-1))) return 0;
      return situation.objectives.filter(o => o.controllerId !== situation.playerId && action.path.slice(1).includes(o.hexId))
        .reduce((total, o) => total + contestedVp(o), 0);
    };
    // A move can negate enemy ZOC or open a captured rail/port route. Pre-move coverage then
    // understates supply at the destination. Check promising moves against the real relocation preview.
    const actuallyTraced = new Set<GameAction>();
    const correctionEligible = scored.filter(c => c.terms.some(t => t.term === 'out-of-supply')
      && (unit.piece.role === 'COMBAT' || unit.piece.role === 'ARTILLERY' || unit.piece.role === 'HQ')
      && sum(c.terms.filter(t => t.term !== 'out-of-supply')) > stay)
      .sort((a, b) => captureSwing(b.action) - captureSwing(a.action)
        || sum(b.terms.filter(t => t.term !== 'out-of-supply')) - sum(a.terms.filter(t => t.term !== 'out-of-supply')));
    const corrections = correctionEligible.slice(0, 12);
    movementObservation?.corrections(correctionEligible.map(candidate => candidate.action), corrections.map(candidate => candidate.action), 12);
    for (const candidate of corrections) {
      const { explanation } = actions.explain(candidate.action);
      const value = (key: string) => explanation.facts.find(f => f.key === key)?.value;
      if (!explanation.allowed || value('supply.relocationMoverHasTrace') !== true
        || value('supply.relocationTraceLost') !== 0 || value('supply.relocationFeedLost') !== 0) {
        movementObservation?.correction(candidate.action, explanation, false, candidate.terms);
        continue;
      }
      actuallyTraced.add(candidate.action);
      candidate.terms = candidate.terms.filter(t => t.term !== 'out-of-supply');
      if (unit.piece.role === 'COMBAT' && situation.turnsLeft > 1 && !direct.has(destinationOf(candidate.action)!)) {
        candidate.terms.push({ term: 'hq-dependent-supply', value: -w.hqDependentSupply });
      }
      movementObservation?.correction(candidate.action, explanation, true, candidate.terms);
    }
    const improving = scored.filter(candidate => sum(candidate.terms) > stay)
      .sort((left, right) => captureSwing(right.action) - captureSwing(left.action) || sum(right.terms) - sum(left.terms));
    movementObservation?.improving(improving.map(candidate => candidate.action));
    // A theater group's unit may leave trace for an attack position at its objective where it can eat (12.6c).
    const objective = notes.theaterObjectives?.get(id);
    const attackPosition = (action: GameAction) => objective !== undefined && action.kind === 'MOVE_PIECE'
      && (situation.enemy.get(objective)?.hasCombatUnit ? hexesBetween(destinationOf(action)!, objective) === 1 : destinationOf(action) === objective);
    // A stager may leave trace for its drop: its truck brings what it eats there this step. So may the other members
    // of a group that trucks supply, to any hex where the SP unloaded for the group feed them (they move after the trucks).
    const stage = notes.stagers?.get(id);
    const trucked = objective !== undefined && [...(notes.truckPlan?.values() ?? [])].some((placement) => placement.objective === objective);
    for (const candidate of improving) {
      const atStage = stage !== undefined && destinationOf(candidate.action) === stage;
      const fedThere = atStage
        || ((trucked || attackPosition(candidate.action)) && feedSourceFor(notes, feeds, unit, destinationOf(candidate.action)!) !== null);
      if (!(fedThere ? preservesOtherSupply(context, candidate.action, !atStage, eatingCost(unit)) : preservesFriendlySupply(context, candidate.action, movementObservation
        ? (explanation, preserved) => movementObservation.supply(candidate.action, explanation, preserved) : undefined))) continue;
      best = candidate;
      break;
    }
    if (stage !== undefined && debug && (!best || destinationOf(best.action) !== stage)) {
      const toStage = scored.find((candidate) => destinationOf(candidate.action) === stage);
      const explained = toStage ? actions.explain(toStage.action).explanation : null;
      debug(`STAGER ${id} stage ${stage} from ${unit.hexId}: ${toStage ? `score ${sum(toStage.terms).toFixed(1)} stay ${stay.toFixed(1)} allowed ${explained!.allowed} `
        + JSON.stringify(explained!.facts.filter(({ key }) => key.startsWith('supply.relocation')).map(({ key, value }) => [key.slice(18), value])) : `not among ${moves.length} moves`}`);
    }
    movementObservation?.finish(best?.action ?? null);
    debug?.(`${unit.piece.role} ${id} at ${unit.hexId} mode ${unit.piece.mode} ${reach.has(unit.hexId) ? 'in-trace' : 'OUT-OF-TRACE'} target ${target?.purpose ?? '-'} ${target?.hexId ?? ''} `
      + `enemy ${enemyDistance} moves ${moves.length} stay ${stay.toFixed(1)} best ${best ? `${sum(best.terms).toFixed(1)} to ${destinationOf(best.action)} ${JSON.stringify(best.terms)}` : '-'}`);
    if (best && sum(best.terms) > stay) {
      const destination = destinationOf(best.action)!;
      if (unit.piece.role === 'HQ') markCovered(situation, notes, unit, destination);
      // A unit ending out of trace counts on eating: promise it the SP it will need.
      if ((unit.piece.role === 'COMBAT' || unit.piece.role === 'ARTILLERY') && !reach.has(destination) && !actuallyTraced.has(best.action)) {
        const source = feedSourceFor(notes, feeds, unit, destination);
        if (source !== null) notes.feedBudget!.set(source, notes.feedBudget!.get(source)! - eatingCost(unit));
      }
      const gain = captureSwing(best.action);
      return decision(best.action, gain > 0 ? `take VP along this route (+${gain} score margin), preserving friendly supply`
        : `${unit.piece.role.toLowerCase()} to ${destination}${target ? ` (${target.purpose.toLowerCase()} ${target.hexId})` : ''}`, best.terms);
    }
    if (unit.piece.role === 'HQ') markCovered(situation, notes, unit, unit.hexId);
  }
  // An HQ that could not advance must not spend the following Reinforcement phase in Move Mode
  // beside unused replacements. Restore its rebuild role after movement, without breaking trace.
  if (inMovementPhase) {
    for (const hq of situation.own.filter((u) => u.piece.role === 'HQ' && u.piece.mode === 'MOVE')) {
      if (!hqNeedsRebuildMode(hq)) continue;
      const change = actions.candidates('CHANGE_MODE', hq.piece.id).find((a) => a.kind === 'CHANGE_MODE' && a.mode === 'COMBAT');
      if (change && preservesFriendlySupply(context, change)) return decision(change, 'HQ Combat Mode to use nearby replacements next turn', [{ term: 'rebuild-readiness', value: 1 }]);
    }
  }
  return null;
};

/** Hexes already dug in (or refused) this step, so each is considered once. */
const DUG_HEXES = 'heuristic.hedgehogs';
const HEDGEHOG_LEVEL_TOKENS = 8;

/**
 * heuristic@10: once every unit has moved, the ones that stayed dig in where the enemy is close (16.0b): held objectives
 * first, then other hexes next to the enemy, a crew in the hex before an engineer, while the dumps keep a reserve.
 * heuristic@95: only while an enemy player turn follows, where the enemy can reach the hex in strength (hedgehogThreatRatio)
 * and the SP that reach the hex keep hedgehogLocalReserve.
 */
const hedgehogStep = (context: BotDecisionContext, situation: Situation, w: HeuristicWeights): BotDecision | null => {
  if (!context.actions.families().includes('BUILD_HEDGEHOG')) return null;
  // heuristic@95: a hedgehog only aids defense (16.0d): none when no enemy player turn follows.
  if (!situation.opponentTurnRemains) return null;
  const dug = (context.memory.notes.get(DUG_HEXES) as Set<HexId> | undefined) ?? new Set<HexId>();
  context.memory.notes.set(DUG_HEXES, dug);
  const tokens = situation.own.reduce((total, { piece }) => total + (piece.role === 'DUMP' ? piece.resourceQuantity ?? 0 : 0), 0);
  if (tokens - HEDGEHOG_LEVEL_TOKENS < w.hedgehogSupplyReserve) return null;
  const levelAt = (hexId: HexId): number => {
    const value = situation.friendlyAt(hexId).find(({ piece }) => piece.role === 'HEDGEHOG')?.piece.statusValues
      .find(({ statusDefinitionId }) => statusDefinitionId === 'status:hedgehog-level')?.value;
    return typeof value === 'number' ? value : situation.friendlyAt(hexId).some(({ piece }) => piece.role === 'HEDGEHOG') ? 1 : 0;
  };
  let best: { action: GameAction; score: number; hexId: HexId; wanted: number } | null = null;
  for (const action of context.actions.candidates('BUILD_HEDGEHOG', null, 200)) {
    if (action.kind !== 'BUILD_HEDGEHOG' || dug.has(action.hexId)) continue;
    const distance = situation.nearestEnemy(action.hexId).distance;
    if (distance > w.hedgehogThreatRadius) continue;
    const objective = situation.objectives.find(({ hexId, controllerId }) => hexId === action.hexId && controllerId === situation.playerId);
    const wanted = objective ? w.hedgehogObjectiveLevel : distance <= 1 ? w.hedgehogFrontLevel : 0;
    if (levelAt(action.hexId) >= wanted) continue;
    // heuristic@95: only where an attack is a real prospect, the enemy strength that can reach the hex at least
    // hedgehogThreatRatio times the strength in it. In a v94 census of 178 bot-built Levels, the 8 the enemy attacked in
    // its next turn were all at a ratio of 2 or more and none of the 126 below; the attacker spent 76T a game on hedgehogs.
    const defense = situation.friendlyAt(action.hexId).filter((unit) => situation.isCombatUnit(unit)).reduce((total, unit) => total + (unit.profile?.strength ?? 0), 0);
    if (situation.threatAt(action.hexId) < w.hedgehogThreatRatio * Math.max(1, defense)) continue;
    // heuristic@95: the 2 SP come from dumps that reach the hex (12.9): those must keep a reserve for the front, not the map's total.
    const local = context.actions.feedCoverage().filter(({ hexIds }) => hexIds.includes(action.hexId)).reduce((total, { tokens }) => total + tokens, 0);
    if (local - HEDGEHOG_LEVEL_TOKENS < w.hedgehogLocalReserve) continue;
    if (!preservesRations(context, action)) continue;
    const score = (objective ? 10 * objective.points : 0) + situation.threatAt(action.hexId) + (action.engineerId === null ? 1 : 0);
    if (!best || score > best.score) best = { action, score, hexId: action.hexId, wanted };
  }
  if (!best) return null;
  dug.add(best.hexId);
  return decision(best.action, `dig in at ${best.hexId} (hedgehog toward Level ${best.wanted})`, [{ term: 'hedgehog', value: best.score }]);
};

const fuelRank = (action: GameAction): number => action.kind !== 'PAY_FUEL' ? 9 : action.method === 'FORMATION' ? 0 : action.method === 'HQ' ? 1 : 2;

// ─── Combat and barrage ────────────────────────────────────────────────────────────────────────

/** 12.10e: Tokens to recover one unit's internal stocks from Low in the Supply Phase (twice that from Exhausted). */
const INTERNAL_RECOVERY_TOKENS = 2;

/** The declared combat with the best expected value on the printed table, if any clears the threshold. */
const bestCombat = (context: BotDecisionContext, situation: Situation, facts: BotGameFacts, w: HeuristicWeights,
  candidates: readonly GameAction[], threshold: number, effort: MainEffort | null = null,
  previewFacts?: ReadonlyMap<GameAction, readonly RuleFact[]>): BotDecision | null => {
  let best: { action: GameAction; terms: BotScoreTerm[]; odds: string } | null = null;
  for (const action of candidates) {
    if (action.kind !== 'DECLARE_COMBAT') continue;
    const explained = previewFacts === undefined ? context.actions.explain(action).explanation : null;
    const combatFacts = explained?.allowed ? explained.facts : previewFacts?.get(action);
    if (!combatFacts) continue;
    const noRationRemains = situation.turnsLeft <= 0 && context.view.projection?.sequence.phase === 'EXPLOITATION';
    if (action.combatKind === 'OVERRUN' && ((!noRationRemains && combatFacts.find(f => f.key === 'supply.overrunAdvanceFunded')?.value !== true)
      || combatFacts.find(f => f.key === 'supply.overrunOtherTraceLost')?.value !== 0)) continue;
    const forecast = forecastCombat(combatFacts, action.combatKind);
    if (!forecast) continue;
    const objective = situation.objectives.find(({ hexId }) => hexId === action.targetHexId);
    // Below 1:1 (or below column 3 on Close/Very Close/Extremely Close lines) the attacker loses more than it gains;
    // only a last-turn grab for an objective justifies it.
    const [oddsFor = 0, oddsAgainst = 1] = forecast.odds.split(':').map(Number);
    const lastGrab = situation.turnsLeft <= 0 && objective !== undefined && objective.controllerId !== situation.playerId;
    const belowMinimum = oddsFor / Math.max(1e-9, oddsAgainst) < w.minimumOdds
      || (w.minimumOdds >= 1 && forecast.columnIndex < 3);
    if (belowMinimum && !lastGrab) continue;
    const enemy = situation.enemy.get(action.targetHexId);
    // Steps the defender can lose before the hex empties: printed steps of the visible counters, two per hidden one.
    const defenderSteps = Math.max(1, (enemy?.pieces ?? []).filter(({ role }) => role === 'COMBAT' || role === 'ARTILLERY' || role === 'HQ')
      .reduce((total, piece) => total + (knowledgeOf(facts).profile(piece)?.steps ?? 1), 0) + (enemy?.hidden ?? 0) * 2);
    const vacate = Math.min(1, (forecast.defenderLosses + forecast.defenderOptions * w.vacateOptionShare) / defenderSteps);
    const ownById = new Map(situation.own.map((u) => [String(u.piece.id), u]));
    const internalDeclaredTokens = action.attackerSupply
      .filter((choice) => choice.method === 'INTERNAL')
      .reduce((total, choice) => total + (ownById.get(String(choice.pieceId))?.piece.remainingSteps ?? 0), 0);
    const dumpSupplyTokens = Math.max(0, forecast.supplyTokens - internalDeclaredTokens);
    const terms: BotScoreTerm[] = [
      { term: 'defender-steps', value: forecast.defenderLosses * w.defenderLoss + forecast.defenderOptions * w.defenderOption },
      { term: 'attacker-steps', value: -(forecast.attackerLosses * w.attackerLoss + forecast.attackerOptions * w.attackerOption) },
      { term: 'supply', value: -dumpSupplyTokens * w.combatSupply },
    ];
    // 12.10e: combat supply from internal stocks (12.10) is not drawn from a dump now; recovering a Low unit costs
    // 2T in a later Supply Phase (0T on the final turn when no friendly Supply Phase remains).
    const internal = Number(combatFacts.find((entry) => entry.key === 'combat.attackerInternalCount')?.value ?? 0);
    if (internal > 0 && situation.turnsLeft > 0) terms.push({ term: 'internal-stocks', value: -internal * INTERNAL_RECOVERY_TOKENS * w.combatSupply });
    const effortTarget = effort?.hexId === action.targetHexId;
    if (objective && objective.controllerId !== situation.playerId) {
      terms.push({ term: 'objective', value: vacate * contestedVp(objective) * w.objectiveTaken * (effortTarget ? w.assaultObjective : 1) });
    }
    // Enemy units behind the front cut trace supply and pick up empty objectives: clear them.
    const nearHeld = situation.objectives.some(({ hexId, controllerId }) => controllerId === situation.playerId && hexesBetween(hexId, action.targetHexId) <= 1);
    if (nearHeld) terms.push({ term: 'protect-objective', value: vacate * w.protectObjective });
    // A weak stack's ZOC cuts our supply paths: removing it is worth more than its steps.
    if (enemy !== undefined && enemy.strength <= w.clearStrength) terms.push({ term: 'clear-zoc', value: vacate * w.clearCombat });
    if (forecast.defenderDisorganized > 0) terms.push({ term: 'disorganize', value: forecast.defenderDisorganized * w.disorganize });
    // heuristic@75: attackers that stand on an objective we hold and carry its defence weaken it whenever they lose a step,
    // and the enemy moves next. A recorded final turn: an attack out of a held 4 VP point cost its 1-step unit and the
    // point fell on the enemy's last move.
    if (situation.opponentTurnRemains) {
      const attackerIds = new Set(action.attackerIds.map(String));
      const risk = Math.min(1, forecast.attackerLosses + forecast.attackerOptions);
      for (const held of situation.objectives) {
        if (held.controllerId !== situation.playerId) continue;
        const here = situation.friendlyAt(held.hexId).filter(u => situation.isCombatUnit(u));
        const attacking = here.filter(u => attackerIds.has(String(u.piece.id))).reduce((total, u) => total + (u.profile?.strength ?? 0), 0);
        if (attacking === 0) continue;
        const staying = here.filter(u => !attackerIds.has(String(u.piece.id))).reduce((total, u) => total + (u.profile?.strength ?? 0), 0);
        if (staying >= situation.threatAt(held.hexId) * w.holdRatio) continue;
        terms.push({ term: 'objective-at-risk', value: -risk * contestedVp(held) * w.objectiveTaken * 0.25 * attacking / (attacking + staying) });
      }
    }
    if (!best || sum(terms) > sum(best.terms)) best = { action, terms, odds: forecast.odds };
  }
  if (!previewFacts) {
    if (best) debug?.(`combat best ${best.odds} on ${best.action.kind === 'DECLARE_COMBAT' ? best.action.targetHexId : ''} score ${sum(best.terms).toFixed(1)} ${JSON.stringify(best.terms)} of ${candidates.length}`);
    else debug?.(`combat: none of ${candidates.length} candidates could be forecast`);
  }
  if (!best || sum(best.terms) < threshold) return null;
  const kind = best.action.kind === 'DECLARE_COMBAT' ? best.action.combatKind.toLowerCase() : 'combat';
  return decision(best.action, `${kind} at ${best.odds} on ${best.action.kind === 'DECLARE_COMBAT' ? best.action.targetHexId : ''}`, best.terms, candidates);
};

const publicFacilityTarget = (context: BotDecisionContext, facts: BotGameFacts, action: Extract<GameAction, { readonly kind: 'DECLARE_BARRAGE' }>): PublicFacilityTarget | null => {
  if (action.target === 'PORT') {
    const port = context.view.projection?.ports?.find(({ hexId }) => hexId === action.targetHexId);
    return port && port.controllerId !== null && port.controllerId !== context.playerId
      ? { kind: 'PORT', printedTokens: port.printedTokens, hits: port.hits } : null;
  }
  if (action.target !== 'AIR_BASE') return null;
  const pieces = context.view.projection?.stacks.find(({ location }) => location.kind === 'ON_MAP' && location.hexId === action.targetHexId)?.pieces ?? [];
  const base = pieces.find(({ role, ownerId }) => role === 'AIR_BASE' && ownerId !== context.playerId);
  if (!base) return null;
  const strip = knowledgeOf(facts).definition(base)?.facility?.facilityTypeDefinitionId === 'facility:air-strip';
  const level = base.statusValues.find(({ statusDefinitionId }) => statusDefinitionId === 'status:air-base-level')?.value;
  return { kind: 'AIR_BASE', strip, level: strip ? 0 : typeof level === 'number' ? level : 1,
    visibleAircraft: pieces.filter(({ role, ownerId }) => role === 'AIRCRAFT' && ownerId !== context.playerId).length };
};

const projectionEnemyTurnRemains = (context: BotDecisionContext): boolean => {
  const sequence = context.view.projection!.sequence;
  return sequence.phase !== 'REACTION' && sequence.playerTurnIndex === 0;
};

/** Selective ground barrage supply cost per Token (2.5/T = 10/SP ≈ 1 combat step). */
const SELECTIVE_BARRAGE_TOKEN_COST = 2.5;

/**
 * Expected follow-up combat score gain if `target` becomes DG after paying for this barrage.
 * Returns 0 unless the target is hard before DG (low hit chance, heavy attacker losses, or no viable attack)
 * AND DG enables a meaningfully better legal attack that clears `w.attackThreshold`.
 */
const barrageCombatGain = (
  context: BotDecisionContext, situation: Situation, facts: BotGameFacts, w: HeuristicWeights, effort: MainEffort | null,
  target: HexId, preview: RuleExplanation['barrageFollowUp'],
  beforeChoice: BotDecision | null, beforeForecast: ReturnType<typeof forecastCombat>,
): number => {
  const targetAfter = preview?.after.filter(({ action }) => action.targetHexId === target) ?? [];
  if (targetAfter.length === 0) return 0;
  const after = new Map(targetAfter.map((entry) => [entry.action, entry.facts]));
  const afterChoice = bestCombat(context, situation, facts, w, [...after.keys()], w.attackThreshold, effort, after);
  if (afterChoice?.action.kind !== 'DECLARE_COMBAT' || afterChoice.action.targetHexId !== target) return 0;
  const withDg = forecastCombat(after.get(afterChoice.action) ?? [], afterChoice.action.combatKind);
  if (!withDg) return 0;
  if (beforeChoice?.action.kind === 'DECLARE_COMBAT') {
    if (!beforeForecast) return 0;
    const meaningful = withDg.defenderHit - beforeForecast.defenderHit >= 0.15
      || beforeForecast.attackerLosses - withDg.attackerLosses >= 0.45;
    if (!meaningful) return 0;
    return Math.max(0, afterChoice.score - beforeChoice.score);
  }
  const targetBefore = preview!.before.filter(({ action }) => action.targetHexId === target);
  const bestPrior = targetBefore
    .map(({ action, facts: combatFacts }) => forecastCombat(combatFacts, action.combatKind))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((left, right) => right.defenderHit - left.defenderHit || left.attackerLosses - right.attackerLosses)[0];
  if (!bestPrior) return 0;
  const meaningful = withDg.defenderHit - bestPrior.defenderHit >= 0.15
    || bestPrior.attackerLosses - withDg.attackerLosses >= 0.45;
  if (!meaningful) return 0;
  return Math.max(0, afterChoice.score - w.attackThreshold);
};

const bestBarrage = (context: BotDecisionContext, situation: Situation, facts: BotGameFacts, w: HeuristicWeights, effort: MainEffort | null = null): BotDecision | null => {
  const selective = w.barrageGroupsByCost > 0;
  const candidates = selective
    ? context.actions.candidates('DECLARE_BARRAGE', null, undefined, { groundBarrageGroupsByCost: true })
    : context.actions.candidates('DECLARE_BARRAGE', null, 60);
  let best: { action: Extract<GameAction, { readonly kind: 'DECLARE_BARRAGE' }>; terms: BotScoreTerm[] } | null = null;
  const beforeCache = new Map<HexId, { beforeChoice: BotDecision | null; beforeForecast: ReturnType<typeof forecastCombat>; hardBefore: boolean }>();
  const hasAdjacentAttacker = (hexId: HexId): boolean =>
    situation.own.some((unit) => situation.isCombatUnit(unit) && hexesBetween(unit.hexId, hexId) === 1);
  for (const action of candidates) {
    if (action.kind !== 'DECLARE_BARRAGE') continue;
    const defenders = situation.enemy.get(action.targetHexId)?.pieces.filter(({ role }) => ['COMBAT', 'ARTILLERY', 'HQ'].includes(role)) ?? [];
    const alreadyDg = selective && defenders.length > 0 && defenders.every(({ mode }) => mode === 'DG');
    const ground = (action.target ?? 'COMBAT_UNITS') === 'COMBAT_UNITS';
    const checkFollowUp = selective && ground && !alreadyDg && hasAdjacentAttacker(action.targetHexId);
    const { explanation } = context.actions.explain(action, checkFollowUp && !beforeCache.has(action.targetHexId) ? 'BEFORE_PAYMENT' : undefined);
    if (!explanation.allowed) continue;
    if ((action.target ?? 'COMBAT_UNITS') !== 'COMBAT_UNITS') {
      if (!explanation.facts.some(({ key, value }) => key === 'supply.rationCommitmentsPreserved' && value === true)) continue;
      const target = publicFacilityTarget(context, facts, action);
      const forecast = target ? forecastFacilityBarrage(explanation.facts, target) : null;
      if (!forecast) continue;
      const enemyTurns = situation.turnsLeft + Number(projectionEnemyTurnRemains(context));
      const portOwner = context.view.projection?.ports?.find(({ hexId }) => hexId === action.targetHexId)?.controllerId;
      const portSide = facts.scenario.players.find(({ id }) => id === portOwner)?.sideDefinitionId;
      const portIsSource = facts.scenario.sources.some(({ hexId, sideDefinitionId }) => hexId === action.targetHexId
        && (sideDefinitionId === null || sideDefinitionId === portSide));
      const terms: BotScoreTerm[] = [
        { term: 'port-capacity', value: forecast.expectedPortCapacityTokensLost * enemyTurns * w.barrageSupply },
        { term: 'port-supply-source', value: portIsSource && enemyTurns > 0 ? forecast.expectedPortSourceLoss * w.barrageDisruptBeforeAttack : 0 },
        { term: 'base-refit-capacity', value: enemyTurns > 0 ? forecast.expectedBaseLevelsLost * 2 * w.barrageDisrupt : 0 },
        { term: 'visible-aircraft-steps', value: forecast.expectedAircraftSteps * w.barrageSteps },
        { term: 'supply', value: -forecast.supplyTokens * w.barrageSupply },
      ];
      if (!best || sum(terms) > sum(best.terms)) best = { action, terms };
      continue;
    }
    const forecast = forecastBarrage(explanation.facts);
    if (!forecast) continue;
    if (selective) {
      let combatGain = 0;
      if (checkFollowUp) {
        let cached = beforeCache.get(action.targetHexId);
        if (!cached) {
          const priorAttacks = explanation.barrageFollowUp?.before.filter((entry) => entry.action.targetHexId === action.targetHexId) ?? [];
          if (priorAttacks.length === 0) {
            cached = { beforeChoice: null, beforeForecast: null, hardBefore: false };
          } else {
            const beforeMap = new Map(priorAttacks.map((entry) => [entry.action, entry.facts]));
            const beforeChoice = bestCombat(context, situation, facts, w, [...beforeMap.keys()], w.attackThreshold, effort, beforeMap);
            const beforeForecast = beforeChoice?.action.kind === 'DECLARE_COMBAT'
              ? forecastCombat(beforeMap.get(beforeChoice.action) ?? [], beforeChoice.action.combatKind) : null;
            const hardBefore = beforeChoice === null
              || (beforeForecast !== null && (beforeForecast.defenderHit <= 0.75 || beforeForecast.attackerLosses >= 0.5));
            cached = { beforeChoice, beforeForecast, hardBefore };
          }
          beforeCache.set(action.targetHexId, cached);
        }
        if (cached.hardBefore) {
          combatGain = barrageCombatGain(context, situation, facts, w, effort, action.targetHexId,
            context.actions.explain(action, 'AFTER_PAYMENT_AND_DG').explanation.barrageFollowUp, cached.beforeChoice, cached.beforeForecast);
        }
      }
      const terms: BotScoreTerm[] = [
        { term: 'disrupt', value: combatGain > 0 ? forecast.disrupt * combatGain : 0 },
        { term: 'steps', value: forecast.expectedSteps * w.barrageSteps },
        { term: 'supply', value: -forecast.supplyTokens * SELECTIVE_BARRAGE_TOKEN_COST },
      ];
      if (!best || sum(terms) > sum(best.terms)) best = { action, terms };
      continue;
    }
    // Worth most against hexes our units are about to attack or that threaten an objective.
    const adjacentOwn = situation.own.some((unit) => situation.isCombatUnit(unit) && hexesBetween(unit.hexId, action.targetHexId) <= 1);
    const nearObjective = situation.objectives.some(({ hexId }) => hexesBetween(hexId, action.targetHexId) <= 1);
    const terms: BotScoreTerm[] = [
      { term: 'disrupt', value: forecast.disrupt * (adjacentOwn ? w.barrageDisruptBeforeAttack : w.barrageDisrupt) },
      { term: 'steps', value: forecast.expectedSteps * w.barrageSteps },
      { term: 'supply', value: -forecast.supplyTokens * w.barrageSupply },
    ];
    if (nearObjective) terms.push({ term: 'objective', value: w.barrageNearObjective });
    if (effort?.hexId === action.targetHexId) terms.push({ term: 'main-effort', value: w.barrageMainEffort });
    if (!best || sum(terms) > sum(best.terms)) best = { action, terms };
  }
  if (!best || sum(best.terms) < w.barrageThreshold) return null;
  const target = best.action.target ?? 'COMBAT_UNITS';
  const subject = target === 'COMBAT_UNITS' ? best.action.targetHexId : `${target} at ${best.action.targetHexId}`;
  const alternatives = target === 'COMBAT_UNITS' && !selective
    ? candidates.filter(action => action.kind === 'DECLARE_BARRAGE' && (action.target ?? 'COMBAT_UNITS') === 'COMBAT_UNITS') : [];
  return decision(best.action, `barrage ${subject}`, best.terms, alternatives);
};

/**
 * Air barrage (14.7, heuristic@6): before the ground barrages, the bombers and their fighter escort hit the stack the
 * main effort will attack, else a stack our units stand next to; an objective under it counts extra. A target that no
 * friendly unit is about to attack is not worth risking aircraft on. The mission flies as many aircraft as it can (4).
 */
const bestAirBarrage = (context: BotDecisionContext, situation: Situation, w: HeuristicWeights, effort: MainEffort | null): BotDecision | null => {
  const missions = context.actions.candidates('DECLARE_AIR_MISSION', null, 400)
    .filter((action) => action.kind === 'DECLARE_AIR_MISSION' && action.mission === 'BARRAGE' && action.target === 'COMBAT_UNITS');
  let best: { action: GameAction; terms: BotScoreTerm[] } | null = null;
  for (const action of missions) {
    if (action.kind !== 'DECLARE_AIR_MISSION') continue;
    const defenders = situation.enemy.get(action.targetHexId)?.pieces.filter(({ role }) => ['COMBAT', 'ARTILLERY', 'HQ'].includes(role)) ?? [];
    if (defenders.length > 0 && defenders.every(({ mode }) => mode === 'DG')) continue;
    const adjacentOwn = situation.own.some((unit) => situation.isCombatUnit(unit) && hexesBetween(unit.hexId, action.targetHexId) <= 1);
    const isEffort = effort?.hexId === action.targetHexId;
    if (!adjacentOwn && !isEffort) continue;
    const terms: BotScoreTerm[] = [
      { term: 'before-attack', value: w.barrageDisruptBeforeAttack },
      { term: 'aircraft', value: action.aircraftIds.length },
      { term: 'strength', value: (situation.enemy.get(action.targetHexId)?.strength ?? 0) / 4 },
    ];
    if (isEffort) terms.push({ term: 'main-effort', value: w.barrageMainEffort * 2 });
    if (situation.objectives.some(({ hexId }) => hexesBetween(hexId, action.targetHexId) <= 1)) terms.push({ term: 'objective', value: w.barrageNearObjective });
    if (!best || sum(terms) > sum(best.terms)) best = { action, terms };
  }
  return best ? decision(best.action, `air barrage ${best.action.kind === 'DECLARE_AIR_MISSION' ? best.action.targetHexId : ''}`, best.terms, missions) : null;
};

// ─── Other steps ───────────────────────────────────────────────────────────────────────────────

interface RebuildOptions {
  readonly pax: number; readonly eq: number; readonly truckPoints: number;
  readonly units: readonly { readonly pieceId: PieceId; readonly price: { readonly row: string; readonly pax: number; readonly eq: number; readonly pairs: boolean }; readonly missing: number;
    readonly modes: readonly OcsMode[]; readonly eliminated: boolean; readonly fixed: boolean; readonly originalHexId: HexId | null }[];
}

/** Spend replacements on defenders of VP and troops able to return to the front, using actual printed strength. */
const chooseRebuild = (context: BotDecisionContext, situation: Situation, facts: BotGameFacts): BotDecision | null => {
  const pieces = new Map(context.view.projection!.stacks.flatMap(s => s.pieces).filter(p => p.ownerId === situation.playerId).map(p => [p.id, p]));
  let best: { action: GameAction; vp: number; strength: number } | null = null;
  for (const candidate of context.actions.candidates('REBUILD_UNITS', null, 40)) {
    if (candidate.kind !== 'REBUILD_UNITS') continue;
    const encoded = context.actions.explain(candidate).explanation.facts.find(f => f.key === 'replacement.rebuildOptions')?.value;
    if (typeof encoded !== 'string') continue;
    const options = JSON.parse(encoded) as RebuildOptions;
    const objective = situation.objectives.find(o => o.hexId === candidate.hexId && o.controllerId === situation.playerId);
    const defenders = situation.friendlyAt(candidate.hexId).filter(u => situation.isCombatUnit(u)).reduce((sum, u) => sum + (u.profile?.strength ?? 0), 0);
    const defenceVp = objective && defenders < Math.max(1, situation.threatAt(candidate.hexId)) ? objective.points : 0;
    const left = { PAX: options.pax, EQ: options.eq };
    const selected = new Map<PieceId, { steps: number; mode: OcsMode | null }>();
    // 13.5d: a pairs row whose last unit was paid for rebuilds one more unit free.
    const openPair = new Set<string>();
    const usable = options.units.filter(u => !u.fixed || !u.eliminated || objective !== undefined || u.originalHexId === candidate.hexId);
    for (;;) {
      const choices = usable.flatMap(u => {
        const allocated = selected.get(u.pieceId)?.steps ?? 0;
        const free = u.price.pairs && openPair.has(u.price.row);
        if (allocated >= u.missing || (!free && (left.PAX < u.price.pax || left.EQ < u.price.eq))) return [];
        const piece = pieces.get(u.pieceId);
        if (!piece) return [];
        const definition = knowledgeOf(facts).definition(piece);
        const mode = u.eliminated ? (u.modes.includes('COMBAT') ? 'COMBAT' : u.modes[0]!) : null;
        const face = definition?.faces.find(f => f.id === (mode?.toLowerCase() ?? piece.currentFaceId)) ?? definition?.faces[0];
        const before = (u.eliminated ? 0 : piece.remainingSteps ?? 0) + allocated;
        const maxSteps = Math.max(1, ...(face?.steps.map(s => s.remainingSteps) ?? [1]));
        const effectiveAt = (steps: number): number => {
          if (steps <= 0) return 0;
          const printed = face?.steps.find(s => s.remainingSteps === steps)?.combatStrength ?? face?.steps[0]?.combatStrength ?? 0;
          if (printed <= 0 || maxSteps <= 1 || steps >= maxSteps) return printed;
          const defenseFactor = (maxSteps - steps) * 2 >= maxSteps ? 0.5 : 1;
          return printed * ((0.5 + defenseFactor) / 2) * (0.5 + 0.5 * (steps / maxSteps));
        };
        const formId = definition?.ownership.formationDefinitionId ?? null;
        return [{ u, mode, gain: effectiveAt(before + 1) - effectiveAt(before), vp: piece.role === 'COMBAT' ? defenceVp : 0,
          hq: Number(piece.role === 'HQ' && !situation.own.some(other => other.piece.role === 'HQ'
            && (knowledgeOf(facts).definition(other.piece)?.ownership.formationDefinitionId ?? null) === formId)), mobile: Number(!u.fixed) }];
      }).sort((a, b) => b.vp - a.vp || b.hq - a.hq || b.mobile - a.mobile || b.gain - a.gain || a.u.pieceId.localeCompare(b.u.pieceId));
      const next = choices[0];
      if (!next) break;
      if (next.u.price.pairs && openPair.has(next.u.price.row)) openPair.delete(next.u.price.row);
      else {
        left.PAX -= next.u.price.pax;
        left.EQ -= next.u.price.eq;
        if (next.u.price.pairs) openPair.add(next.u.price.row);
      }
      selected.set(next.u.pieceId, { steps: (selected.get(next.u.pieceId)?.steps ?? 0) + 1, mode: next.mode });
    }
    let action: Extract<GameAction, { kind: 'REBUILD_UNITS' }> = { ...candidate,
      units: [...selected].map(([pieceId, u]) => ({ pieceId, ...u })), truckPoints: Math.min(options.truckPoints, left.EQ) };
    if (!action.units.length && !action.truckPoints) continue;
    // A fixed unit cannot move to supply after rebuilding: remove it if mandatory recovery and joint rations cannot pay.
    const preview = context.actions.explain(action).explanation;
    if (!preview.allowed) continue;
    const unsupported = preview.facts.find(f => f.key === 'replacement.unsupportedFixedIds')?.value;
    const unfed = new Set(typeof unsupported === 'string' ? JSON.parse(unsupported) as PieceId[] : []);
    action = { ...action, units: action.units.filter(u => !unfed.has(u.pieceId)) };
    if (!action.units.length && !action.truckPoints) continue;
    const final = context.actions.explain(action).explanation;
    if (!final.allowed) continue;
    const strength = Number(final.facts.find(f => f.key === 'replacement.addedCombatStrength')?.value ?? 0);
    const vp = defenceVp && action.units.some(u => pieces.get(u.pieceId)?.role === 'COMBAT') ? defenceVp : 0;
    if (!best || vp > best.vp || (vp === best.vp && strength > best.strength)) best = { action, vp, strength };
  }
  return best ? decision(best.action, `rebuild for ${best.vp > 0 ? 'VP defence' : 'usable combat strength'} (${rebuildSize(best.action)} step(s))`,
    [{ term: 'rebuild-vp', value: best.vp }, { term: 'rebuild-strength', value: best.strength }]) : null;
};

/**
 * A station that SP arriving in `hexId` could reach by rail this turn, at least RAIL_MIN_GAIN_HEXES nearer the front, safe
 * from the enemy, and within draw range (12.3a) of a combat unit near the enemy or of an HQ that throws it on (12.3b): SP
 * railed where neither draws it stay out of the army's reach (S1 check, 2100112).
 */
const railForwardFromArrival = (context: BotDecisionContext, situation: Situation, hexId: HexId, front: HexId | null): boolean => {
  if (front === null) return false;
  const drawers = situation.own.filter((unit) => unit.piece.role === 'HQ'
    || (situation.isCombatUnit(unit) && situation.nearestEnemy(unit.hexId).distance <= HQ_COVER_FRONT_HEXES)).map(({ hexId: at }) => String(at));
  return context.actions.railArrivalReach(hexId).some((station) => situation.nearestEnemy(station).distance >= RAIL_SAFE_DISTANCE
    && hexesBetween(hexId, front) - hexesBetween(station, front) >= RAIL_MIN_GAIN_HEXES
    && drawers.some((at) => context.actions.drawReach(station).has(at)));
};

const reinforcementStep = (context: BotDecisionContext, situation: Situation, facts: BotGameFacts, w: HeuristicWeights): BotDecision | null => {
  const rebuild = chooseRebuild(context, situation, facts);
  if (rebuild) return rebuild;
  const placements = context.actions.candidates('PLACE_REINFORCEMENT', null, 400);
  if (placements.length === 0) return null;
  const goals = situation.objectives.filter(({ controllerId }) => controllerId !== situation.playerId).map(({ hexId }) => hexId);
  const front = frontHex(situation);
  const aim = goals.length > 0 ? goals : front ? [front] : [];
  const projection = context.view.projection!;
  const roleOf = new Map(projection.stacks.flatMap(({ pieces }) => pieces).map((piece) => [String(piece.id), piece.role]));
  const allHqs = situation.own.filter(({ piece }) => piece.role === 'HQ');
  const combatHqs = allHqs.filter(({ piece }) => piece.mode === 'COMBAT' || (piece.mode === 'DG' && piece.currentFaceId === 'combat'));
  // 13.5a: only a Combat-Mode HQ can rebuild units this Reinforcement Phase; prefer placing Repls within 2 hexes of one.
  const hqs = (combatHqs.length > 0 ? combatHqs : allHqs).map(({ hexId }) => hexId);
  const traces = new Map<PieceId, ReadonlySet<string>>();
  const scored = placements.map((action) => {
    const hexId = action.kind === 'PLACE_REINFORCEMENT' ? action.hexId : ('' as HexId);
    const isRepl = action.kind === 'PLACE_REINFORCEMENT' && roleOf.get(String(action.pieceId)) === 'REPLACEMENT';
    // Repls rebuild only near an HQ (13.5a); everything else arrives as close to the objectives as it may.
    const goalsFor = isRepl && hqs.length > 0 ? hqs : aim;
    const distance = goalsFor.length > 0 ? Math.min(...goalsFor.map((goal) => hexesBetween(hexId, goal))) : 0;
    let traced = 0;
    if (action.kind === 'PLACE_REINFORCEMENT' && ['COMBAT', 'HQ', 'ARTILLERY', 'REPLACEMENT'].includes(roleOf.get(String(action.pieceId)) ?? '')
      && (!isRepl || distance <= 2)) {
      if (!traces.has(action.pieceId)) traces.set(action.pieceId, new Set(context.actions.traceCoverage(action.pieceId).hexIds));
      traced = Number(traces.get(action.pieceId)!.has(hexId));
    }
    // 13.5a: Repls cannot be used in enemy ZOC; penalize enemy-adjacent hexes so Repls land where they can rebuild.
    const zocPenalty = isRepl && situation.nearestEnemy(hexId).distance <= 1 ? 20 : 0;
    // heuristic@79: arriving SP on a railroad entry hex can entrain this turn (13.6b) and ride Rail Cap to the station nearest
    // the front; anywhere else trucks must haul it from the map edge. Replays of heuristic@78 attacks left 25 of 32 SP on the
    // map where rail could not take it.
    let rail = action.kind === 'PLACE_REINFORCEMENT' && roleOf.get(String(action.pieceId)) === 'DUMP' && knowledgeOf(facts).railHexes.has(String(hexId)) ? 1 : 0;
    // arrivalRailForward (bot-sp-entry-rail): only when rail can carry it forward from there this turn. An entry hex whose
    // line out is cut by enemy units or ZOC kept up to 20 SP at the map edge, where only trucks reached it. Attack
    // engagements only (either side), where it was measured; meeting engagements keep heuristic@86's choice.
    if (rail > 0 && w.arrivalRailForward > 0 && situation.attack) rail = railForwardFromArrival(context, situation, hexId, front) ? 1 : 0;
    return { action, traced, rail, score: -distance - situation.threatAt(hexId) - zocPenalty };
  }).sort((left, right) => right.traced - left.traced || right.rail - left.rail || right.score - left.score);
  return decision(scored[0]!.action, scored[0]!.traced ? 'place a supplied arrival toward its mission' : scored[0]!.rail ? 'place arriving SP on the railroad' : 'place the arrival nearest its mission',
    [{ term: 'placement-trace', value: scored[0]!.traced }, { term: 'placement-rail', value: scored[0]!.rail }, { term: 'placement', value: scored[0]!.score }]);
};

const rebuildSize = (action: GameAction): number => action.kind !== 'REBUILD_UNITS' ? 0
  : action.units.reduce((total, { steps }) => total + steps, 0) + action.truckPoints;

/** Worth feeding first when SP run short (12.6c): HQs, then the units with most combat strength left. */
const feedValue = (situation: Situation, pieceId: PieceId): number => {
  const unit = situation.own.find(({ piece }) => piece.id === pieceId);
  if (!unit) return 0;
  const strength = (unit.profile?.strength ?? 0) * Math.max(1, unit.profile?.steps ?? 1);
  return unit.piece.role === 'HQ' ? 1000 + strength : unit.piece.role === 'COMBAT' ? 100 + strength : strength;
};

const supplyStep = (context: BotDecisionContext, situation: Situation): BotDecision | null => {
  const checks = [...context.actions.candidates('CHECK_SUPPLY', null, 200)].sort((left, right) =>
    (right.kind === 'CHECK_SUPPLY' ? feedValue(situation, right.pieceIds[0]!) : 0) - (left.kind === 'CHECK_SUPPLY' ? feedValue(situation, left.pieceIds[0]!) : 0));
  if (checks[0]?.kind === 'CHECK_SUPPLY') {
    const { explanation } = context.actions.explain(checks[0]);
    const encoded = explanation.facts.find(f => f.key === 'supply.rationGroups')?.value;
    if (typeof encoded === 'string') {
      const groups = JSON.parse(encoded) as readonly { sourcePieceId: PieceId; pieceIds: readonly PieceId[]; tokens: number }[];
      const first = groups[0];
      if (first) {
        const action: GameAction = { ...checks[0], sourcePieceId: first.sourcePieceId, pieceIds: first.pieceIds };
        if (context.actions.explain(action).explanation.allowed) {
          return decision(action, `supply: feed ${first.pieceIds.length} unit(s) together for ${first.tokens}T, preserving shared commitments`, [{ term: 'feed', value: first.pieceIds.length }]);
        }
      }
    }
    return decision(checks[0], 'supply: feed the most valuable unit out of trace', [{ term: 'feed', value: feedValue(situation, checks[0].pieceIds[0]!) }]);
  }
  for (const kind of ['CHOOSE_FORMATION_TRACE', 'RECOVER_INTERNALS'] as const) {
    const [first] = context.actions.candidates(kind, null, 20);
    if (first) return decision(first, `supply: ${kind.toLowerCase().replaceAll('_', ' ')}`, [{ term: 'supply', value: 1 }]);
  }
  return null;
};

const refitStep = (context: BotDecisionContext): BotDecision | null => {
  const [refit] = context.actions.candidates('REFIT_AIRCRAFT', null, 20);
  return refit ? decision(refit, 'refit aircraft', [{ term: 'refit', value: 1 }]) : null;
};

/** Main effort for Barrage and Combat segments: align with theaterAllocation's engaged objectives when active. */
const segmentMainEffort = (situation: Situation, w: HeuristicWeights): MainEffort | null => {
  if (w.theaterAllocation > 0 && situation.attack && !situation.defending) {
    const combat = situation.own.filter((unit) => situation.isCombatUnit(unit));
    let best: { hexId: HexId; defenders: number; unitIds: Set<PieceId>; vp: number; strength: number } | null = null;
    for (const objective of situation.objectives) {
      if (objective.controllerId === situation.playerId) continue;
      const enemy = situation.enemy.get(objective.hexId);
      if (!enemy?.hasCombatUnit || enemy.strength <= 0) continue;
      const adjacent = combat.filter((unit) => hexesBetween(unit.hexId, objective.hexId) === 1);
      if (adjacent.length === 0) continue;
      const vp = contestedVp(objective);
      const strength = adjacent.reduce((total, unit) => total + (unit.profile?.strength ?? 0), 0);
      if (!best || vp > best.vp || (vp === best.vp && strength > best.strength)
        || (vp === best.vp && strength === best.strength && String(objective.hexId).localeCompare(String(best.hexId)) < 0)) {
        best = { hexId: objective.hexId, defenders: enemy.strength, unitIds: new Set(adjacent.map(({ piece }) => piece.id)), vp, strength };
      }
    }
    if (best) return { hexId: best.hexId, defenders: best.defenders, unitIds: best.unitIds, lead: best.hexId };
  }
  return chooseMainEffort(situation, w);
};

const decide = (facts: BotGameFacts, w: HeuristicWeights) => (context: BotDecisionContext): BotDecision | null => {
  const projection = context.view.projection;
  if (!projection) return null;
  const situation = analyze(projection, context.playerId, facts);
  if (context.view.pendingDecision !== null) return respondToDecision(context, situation, w.holdRatio, w.advanceThreatLimit, w.optionAdvance, w.advanceUnfunded, w.meetingOptionAdvance);
  const { phase, segment } = projection.sequence;
  let chosen: BotDecision | null = null;
  if (phase === 'REINFORCEMENT') chosen = reinforcementStep(context, situation, facts, w);
  else if (phase === 'AIRCRAFT_REFIT') chosen = refitStep(context);
  else if (phase === 'SUPPLY') chosen = supplyStep(context, situation);
  else if (segment === 'MOVEMENT' && (phase === 'MOVEMENT' || phase === 'EXPLOITATION')) {
    chosen = movementStep(context, situation, facts, w) ?? (phase === 'MOVEMENT' ? hedgehogStep(context, situation, w) : null);
  }
  else if (segment === 'BARRAGE') {
    const effort = segmentMainEffort(situation, w);
    // Aircraft first: they take the main effort's hex (one barrage per hex, 10.0e) and the guns the next one.
    chosen = bestAirBarrage(context, situation, w, effort) ?? bestBarrage(context, situation, facts, w, effort);
  }
  else if (segment === 'COMBAT') chosen = bestCombat(context, situation, facts, w, context.actions.candidates('DECLARE_COMBAT', null, 200, { combatSubsets: true }), w.attackThreshold, segmentMainEffort(situation, w));
  return chosen ?? advance(context, `nothing worth doing in ${phase.toLowerCase()} ${segment.toLowerCase()}`);
};

export interface HeuristicPolicyOptions {
  /** Receives one line per unit the movement planner weighs; for diagnosing behavior. */
  readonly debug?: (line: string) => void;
  /** Tuned weights (self-play training); the defaults are heuristic@1. */
  readonly weights?: HeuristicWeights;
  /** Names the weights in traces and results, e.g. a training generation. */
  readonly label?: string;
}

export const createHeuristicPolicy = (facts: BotGameFacts, options: HeuristicPolicyOptions = {}): BotPolicy => {
  const choose = decide(facts, options.weights ?? DEFAULT_HEURISTIC_WEIGHTS);
  return {
    id: 'heuristic',
    version: options.label === undefined ? '97' : `97+${options.label}`,
    decide: (context) => {
      const sink = options.debug;
      debug = sink ? (line) => sink(`${context.memory.stepKey} ${String(context.playerId).split(':').at(-1)} ${line}`) : null;
      try { return choose(context); } finally { debug = null; }
    },
  };
};
