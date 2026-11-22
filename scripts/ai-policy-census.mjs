#!/usr/bin/env node
// Per-policy supply spending and wasteful actions in ai-match runs with traces, by policy version and side role. Build first.
//
//   node scripts/ai-policy-census.mjs <match directory> [...]
//
// Each side's policy comes from its trace rows (heuristic@<version>, a frozen opponent's label dropped). Per side-game:
// - SP spent by purpose (fuel, combat supply, hedgehogs, eating out of trace, internal stock recovery, barrage, rebuild);
// - fuel tokens avoidable: a Single-Unit payment whose unit did not move that phase, and the part of a Formation or HQ
//   payment above 1T for each unit-phase move it fueled before it expired (12.5c);
// - units eliminated for overstacking (4.8a) and retreats taken separately;
// - Move-Mode moves of combat units ending next to an enemy combat unit that Combat Mode also reached (4.4b, 5.4);
// - attacks, those using internal stocks (12.10), hedgehog Levels built and those whose hex the enemy later attacked.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const m = await import(pathToFileURL(join(root, 'dist', 'index.js')).href);
const out = {}; const sideGames = {};
const bump = (policy, key, value = 1) => { const c = (out[policy] ??= {}); c[key] = (c[key] ?? 0) + value; };
for (const dir of process.argv.slice(2)) for (const file of readdirSync(dir).filter((f) => f.endsWith('.save.json')).sort()) {
  const save = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const policyOf = new Map();
  for (const line of readFileSync(join(dir, file.replace('.save.json', '.trace.jsonl')), 'utf8').split('\n')) {
    if (!line) continue;
    const row = JSON.parse(line);
    const playerId = save.bindings.find(({ seatId }) => seatId === row.seatId)?.playerId;
    if (playerId && !policyOf.has(playerId)) policyOf.set(playerId, `v${String(row.policy).replace(/^heuristic@/u, '').split('+')[0]}`);
  }
  let state = m.parseGameStateJson(save.initialSnapshot).value;
  const attackerId = state.configuration.attackVictory?.attackerId;
  const tag = (p) => `${policyOf.get(p) ?? '?'} ${attackerId === undefined ? 'meeting' : p === attackerId ? 'attacker' : 'defender'}`;
  for (const p of state.scenario.players) sideGames[tag(p.id)] = (sideGames[tag(p.id)] ?? 0) + 1;
  const open = [];
  const hogs = new Map();
  for (const a of save.acceptedActions) {
    const s = state.sequence; const phaseKey = `${s.gameTurn}:${s.playerTurnIndex}:${s.phase}`; const turnKey = `${s.gameTurn}:${s.playerTurnIndex}`;
    if (a.kind === 'PAY_FUEL') {
      const piece = state.pieceState.pieces.find((q) => q.id === a.pieceId);
      const option = m.fuelOptions(state, piece).find((o) => o.method === a.method);
      open.push({ owner: piece.ownerId, method: a.method, tokens: option?.tokens ?? 0, fueled: new Set(option?.fueledPieceIds ?? [a.pieceId]), phaseKey, turnKey, moves: new Set() });
    }
    if (a.kind === 'DECLARE_COMBAT') {
      const n = Number(m.ruleEngine.explain(state, a).facts.find((x) => x.key === 'combat.attackerInternalCount')?.value ?? 0);
      bump(tag(a.actorId), `attacks (${a.combatKind.toLowerCase()})`);
      if (n > 0) bump(tag(a.actorId), 'attacks using internal stocks');
      const h = hogs.get(String(a.targetHexId)); if (h && h.owner !== a.actorId) h.attacked = true;
    }
    if (a.kind === 'BUILD_HEDGEHOG') { bump(tag(a.actorId), 'hedgehog levels built'); const h = hogs.get(String(a.hexId)) ?? { owner: a.actorId, levels: 0, attacked: false }; h.levels += 1; hogs.set(String(a.hexId), h); }
    if (a.kind === 'RESPOND_DECISION' && state.pendingDecision?.kind === 'OVERSTACK_ELIMINATION') bump(tag(state.pendingDecision.ownerId), 'units eliminated by overstack');
    if (a.kind === 'RESPOND_DECISION' && state.pendingDecision?.kind === 'RETREAT_HEX' && a.choiceId === 'split') bump(tag(state.pendingDecision.ownerId), 'retreats split');
    if (a.kind === 'MOVE_PIECE' && s.phase === 'MOVEMENT') {
      const p = state.pieceState.pieces.find((q) => q.id === a.pieceId);
      const role = m.projectRuleState(state, p.ownerId).stacks.flatMap((st) => st.pieces).find((q) => q.id === p.id)?.role;
      const dest = a.path.at(-1);
      if (role === 'COMBAT' && p.mode === 'MOVE' && state.pieceState.pieces.some((q) => q.ownerId !== p.ownerId && q.location.kind === 'ON_MAP' && m.isOnMapCombatUnit(state, q) && m.hexesBetween(q.location.hexId, dest) === 1)) {
        const reach = m.ruleEngine.queryProjectedReach(state, p.ownerId, p.id, a.path[0], 'COMBAT').value ?? [];
        if (reach.some((h) => String(h.hexId) === String(dest))) bump(tag(p.ownerId), 'Move-Mode moves next to enemy that Combat Mode reached');
      }
    }
    const res = m.ruleEngine.applyAction(state, a); state = res.state;
    for (const e of res.events) {
      if (e.kind === 'PIECE_MOVED') for (const o of open) if (o.fueled.has(e.pieceId)) o.moves.add(`${e.pieceId}|${o.method === 'SINGLE_UNIT' ? '' : phaseKey}`);
      if (e.kind === 'SUPPLY_SPENT' || e.kind === 'RESOURCE_CONSUMED') {
        const id = e.resourcePieceId ?? e.reservation?.resourcePieceId; const q = e.tokens ?? e.quantity ?? e.reservation?.quantity ?? 0;
        const owner = state.pieceState.pieces.find((p) => p.id === id)?.ownerId;
        const purpose = a.kind === 'BUILD_HEDGEHOG' ? 'hedgehog' : a.kind === 'CHECK_SUPPLY' ? 'eat' : a.kind === 'RECOVER_INTERNALS' ? 'recover internals' : a.kind === 'DECLARE_BARRAGE' ? 'barrage' : a.kind === 'REBUILD_UNITS' ? 'rebuild' : a.kind === 'PAY_FUEL' ? 'fuel' : 'combat supply';
        if (owner && purpose !== 'fuel') bump(tag(owner), `SP: ${purpose}`, q);
      }
      if (e.kind === 'FUEL_PAID') { const owner = state.pieceState.pieces.find((p) => p.id === e.resourcePieceId)?.ownerId ?? open.at(-1)?.owner; bump(tag(owner), 'SP: fuel', e.tokens); }
    }
    const n = state.sequence; const nPhase = `${n.gameTurn}:${n.playerTurnIndex}:${n.phase}`; const nTurn = `${n.gameTurn}:${n.playerTurnIndex}`;
    for (let k = open.length - 1; k >= 0; k--) {
      const o = open[k];
      if (o.method === 'SINGLE_UNIT' ? o.phaseKey === nPhase : o.turnKey === nTurn) continue;
      open.splice(k, 1);
      const used = o.moves.size;
      bump(tag(o.owner), 'fuel: tokens avoidable (unused, or a shared payment above 1T a mover)', o.method === 'SINGLE_UNIT' ? (used === 0 ? o.tokens : 0) : Math.max(0, o.tokens - used));
    }
  }
  for (const h of hogs.values()) if (h.attacked) bump(tag(h.owner), 'hedgehog levels later attacked', h.levels);
}
const tags = Object.keys(sideGames).sort();
const keys = [...new Set(Object.values(out).flatMap((c) => Object.keys(c)))].sort();
console.log(['per side-game'.padEnd(64), ...tags.map((t) => `${t} (${sideGames[t]})`.padStart(22))].join(''));
for (const key of keys) console.log([key.padEnd(64), ...tags.map((t) => ((out[t]?.[key] ?? 0) / sideGames[t]).toFixed(2).padStart(22))].join(''));
