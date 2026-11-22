// Bot-built hedgehog Levels in ai-match saves: threat, strength in the hex, objective, enemy distance and the SP that reach the
// hex when each was built, and whether the enemy attacked the hex in its next player turn. Build first.
//   node docs/quality/evidence/ai-v95-census-fixes-2026-11-20/hedgehog-threat.mjs <match directory> [...]
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const m = await import(pathToFileURL(join(root, 'dist', 'index.js')).href);
const rows = [];
for (const dir of process.argv.slice(2)) for (const file of readdirSync(dir).filter((f) => f.endsWith('.save.json')).sort()) {
  // Self-play with --swap repeats each game with the seats exchanged (identical play): each game is counted once.
  if (Number(file.split('-')[1].split('.')[0]) % 2 === 1) continue;
  const save = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  let state = m.parseGameStateJson(save.initialSnapshot).value;
  const facts = { scenario: state.scenario, turnLimit: state.configuration.turnLimit };
  const attackerId = state.configuration.attackVictory?.attackerId;
  const open = [];
  for (const a of save.acceptedActions) {
    const s = state.sequence;
    if (a.kind === 'BUILD_HEDGEHOG') {
      const sit = m.analyze(m.projectRuleState(state, a.actorId), a.actorId, facts);
      const defense = sit.friendlyAt(a.hexId).filter((u) => sit.isCombatUnit(u)).reduce((t, u) => t + (u.profile?.strength ?? 0), 0);
      const obj = sit.objectives.find((o) => o.hexId === a.hexId);
      const local = m.ruleEngine.queryFeedCoverage(state, a.actorId, null).value.filter((f) => f.hexIds.includes(a.hexId)).reduce((t, f) => t + f.tokens, 0);
      open.push({ role: attackerId === undefined ? 'meeting' : a.actorId === attackerId ? 'attacker' : 'defender', owner: a.actorId, hex: String(a.hexId), turn: s.gameTurn, pti: s.playerTurnIndex,
        threat: sit.threatAt(a.hexId), defense, objective: obj ? obj.points : 0, enemyD: sit.nearestEnemy(a.hexId).distance, local, attacked: false, closesAt: null });
    }
    if (a.kind === 'DECLARE_COMBAT') for (const r of open) if (r.hex === String(a.targetHexId) && a.actorId !== r.owner && r.closesAt === null) r.attacked = true;
    const before = s;
    state = m.ruleEngine.applyAction(state, a).state;
    // A build's window is the enemy's next player turn: it closes when the owner's next player turn starts.
    const n = state.sequence;
    for (const r of open) if (r.closesAt === null && n.phasingPlayerId === r.owner && (n.gameTurn > r.turn || n.playerTurnIndex !== r.pti) && n.phase === 'MOVEMENT') r.closesAt = n.gameTurn;
  }
  rows.push(...open);
}
const by = (f) => { const g = {}; for (const r of rows) { const k = f(r); (g[k] ??= { n: 0, hit: 0 }); g[k].n++; g[k].hit += r.attacked; } return g; };
console.log('levels', rows.length, 'attacked next enemy turn', rows.filter((r) => r.attacked).length);
console.log('by role', by((r) => r.role));
console.log('by objective', by((r) => `${r.role} obj=${r.objective > 0}`));
console.log('by threat/defense', by((r) => `${r.role} ratio ${r.defense > 0 ? (r.threat / r.defense < 0.5 ? '<0.5' : r.threat / r.defense < 1 ? '0.5-1' : r.threat / r.defense < 2 ? '1-2' : '2+') : 'nodef'}`));
console.log('by enemy distance', by((r) => `${r.role} d=${r.enemyD}`));
console.log('attacked rows', rows.filter((r) => r.attacked).map((r) => `${r.role} T${r.turn} obj${r.objective} thr${r.threat.toFixed(1)} def${r.defense} d${r.enemyD}`).join(' | '));
console.log('attacked local SP', rows.filter((r) => r.attacked).map((r) => r.local).join(' '));
const q = (xs) => { const s = [...xs].sort((a, b) => a - b); return [0.1, 0.25, 0.5, 0.75, 0.9].map((p) => s[Math.floor(p * (s.length - 1))]); };
for (const role of ['attacker', 'defender', 'meeting']) console.log(role, 'local SP quantiles', q(rows.filter((r) => r.role === role).map((r) => r.local)), 'ratio>=2 & opp turn:', rows.filter((r) => r.role === role && r.defense > 0 && r.threat >= 2 * r.defense).length);
console.log('last-turn builds (turn 8)', by((r) => `${r.role} T8=${r.turn === 8}`));
