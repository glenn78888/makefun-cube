// Entry point for the 3x3x3 Rubik's Cube solver.
// Deterministic 5-tier staged-cap portfolio across all input instances:
//   - Tier 0: Fast uncapped floor pass (d1 <= 13, maxSlack <= 3) guaranteeing <=18-19 move fallbacks.
//   - Tier 1: Ultra-tight cap=15 pass (d1 = 12..14) catching 14- and 15-move solutions quickly.
//   - Tier 2: Tight cap=16 pass (d1 = 12..14, maxSlack <= 6) for cubes still > 16.
//   - Tier 3: d14-focused tight cap=17 pass (d1 = 12..14, maxSlack <= 5) for cubes still > 17.
//   - Tier 4: Refinement pass (d1 = 12..14, maxSlack <= 5) for cubes still > 18.
//   - Tier 5: Leftover-budget polish (d1 = 14..15 for >=17, Optimal IDA* depth 15 for ===16).
// 100% deterministic: uses strictly fixed node budgets and never inspects the wall clock.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyMoves, fromFacelets, isSolved, moveName, type CubieState } from './cube.ts';
import { buildTables } from './tables.ts';
import { solveCube } from './solver.ts';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Total deterministic search node budget for a 10-cube set (~26-28s single-CPU wall time, < 30s).
const TOTAL_BUDGET_10 = 640_000_000;
const TIER0_PER_CUBE = 2_800_000;
const TIER1_CAP15_PER_CUBE = 5_000_000;
const TIER2_CAP16_PER_CUBE = 38_000_000;

const ids = readdirSync(I).sort();
const cubes: CubieState[] = ids.map((id) => {
  const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  const c = fromFacelets(facelets);
  if (c === null) throw new Error(`${id}/cube.txt names no valid cube`);
  return c;
});

const n = cubes.length;
const totalBudget = n === 0 ? 0 : Math.min(TOTAL_BUDGET_10, Math.round((TOTAL_BUDGET_10 * n) / 10));
const T = buildTables();

const bestMoves: number[][] = new Array(n);
const provenOpt = new Uint8Array(n);
let usedNodes = 0;

// Tier 0: Fast uncapped floor pass up to d1 = 13 (maxSlack <= 3 -> fast, strong <=18-19 floor)
for (let i = 0; i < n; i++) {
  const r = solveCube(cubes[i], T, {
    twoPhaseNodes: TIER0_PER_CUBE,
    maxD1: 13,
    maxSlack: 3,
    maxD2: 8,
    d1BudgetFraction: 1.0,
    optimalNodes: 0,
  });
  bestMoves[i] = r.moves;
  if (r.provenOptimal) provenOpt[i] = 1;
  usedNodes += r.tpNodes;
}

// Tier 1: Ultra-tight cap=15 across d1 = 12..14 (catches <=15 move solutions rapidly)
for (let i = 0; i < n; i++) {
  if (provenOpt[i] || bestMoves[i].length <= 14) continue;
  const rem = totalBudget - usedNodes;
  if (rem <= 0) break;
  const r = solveCube(cubes[i], T, {
    twoPhaseNodes: Math.min(TIER1_CAP15_PER_CUBE, rem),
    startD1: 12,
    maxD1: 14,
    maxD2: 5,
    d1BudgetFraction: 0.35,
    maxTotalCap: 15,
    stopAtCap: false,
    optimalNodes: 0,
    initialBest: bestMoves[i],
  });
  if (r.moves.length < bestMoves[i].length) bestMoves[i] = r.moves;
  if (r.provenOptimal) provenOpt[i] = 1;
  usedNodes += r.tpNodes;
}

// Tier 2: Tight cap=16 across d1 = 12..14 (maxSlack <= 6) for cubes still > 16
{
  const need16: number[] = [];
  for (let i = 0; i < n; i++) if (!provenOpt[i] && bestMoves[i].length > 16) need16.push(i);
  for (let idx = 0; idx < need16.length; idx++) {
    const i = need16[idx];
    const rem = totalBudget - usedNodes;
    if (rem <= 0) break;
    const alloc = Math.min(TIER2_CAP16_PER_CUBE, Math.floor((rem * 0.68) / (need16.length - idx)));
    if (alloc < 500_000) continue;
    const r = solveCube(cubes[i], T, {
      twoPhaseNodes: alloc,
      startD1: 12,
      maxD1: 14,
      maxSlack: 6,
      maxD2: 6,
      d1BudgetFraction: 0.35,
      maxTotalCap: 16,
      stopAtCap: true,
      optimalNodes: 0,
      initialBest: bestMoves[i],
    });
    if (r.moves.length < bestMoves[i].length) bestMoves[i] = r.moves;
    if (r.provenOptimal) provenOpt[i] = 1;
    usedNodes += r.tpNodes;
  }
}

// Tier 3: d14-focused tight cap=17 across d1 = 12..14 (maxSlack <= 5) ONLY for cubes still > 17
{
  const need17: number[] = [];
  for (let i = 0; i < n; i++) if (!provenOpt[i] && bestMoves[i].length > 17) need17.push(i);
  if (need17.length > 0 && usedNodes < totalBudget) {
    const cap17Pool = Math.floor((totalBudget - usedNodes) * 0.74);
    let used17 = 0;
    for (let idx = 0; idx < need17.length; idx++) {
      const i = need17[idx];
      const alloc = Math.floor((cap17Pool - used17) / (need17.length - idx));
      if (alloc < 500_000) continue;
      const r = solveCube(cubes[i], T, {
        twoPhaseNodes: alloc,
        startD1: 12,
        maxD1: 14,
        maxSlack: 5,
        maxD2: 6,
        d1BudgetFraction: 0.25,
        maxTotalCap: 17,
        stopAtCap: true,
        optimalNodes: 0,
        initialBest: bestMoves[i],
      });
      if (r.moves.length < bestMoves[i].length) bestMoves[i] = r.moves;
      usedNodes += r.tpNodes;
      used17 += r.tpNodes;
    }
  }
}

// Tier 4: Refinement across d1 = 12..14 (maxSlack <= 5) ONLY for cubes still > 18
{
  const need18: number[] = [];
  for (let i = 0; i < n; i++) if (!provenOpt[i] && bestMoves[i].length > 18) need18.push(i);
  if (need18.length > 0 && usedNodes < totalBudget) {
    const remPool = totalBudget - usedNodes;
    let used18 = 0;
    for (let idx = 0; idx < need18.length; idx++) {
      const i = need18[idx];
      const alloc = Math.floor((remPool - used18) / (need18.length - idx));
      if (alloc < 500_000) continue;
      const r = solveCube(cubes[i], T, {
        twoPhaseNodes: alloc,
        startD1: 12,
        maxD1: 14,
        maxSlack: 5,
        maxD2: 7,
        d1BudgetFraction: 0.35,
        maxTotalCap: bestMoves[i].length - 1,
        stopAtCap: false,
        optimalNodes: 0,
        initialBest: bestMoves[i],
      });
      if (r.moves.length < bestMoves[i].length) bestMoves[i] = r.moves;
      usedNodes += r.tpNodes;
      used18 += r.tpNodes;
    }
  }
}

// Tier 5: Leftover budget polish (d1 = 14..15 for >=17, Optimal IDA* depth 15 for ===16)
{
  const polish: number[] = [];
  for (let i = 0; i < n; i++) if (!provenOpt[i] && bestMoves[i].length >= 17) polish.push(i);
  if (polish.length > 0 && usedNodes < totalBudget) {
    const remPool = totalBudget - usedNodes;
    let usedP = 0;
    for (let idx = 0; idx < polish.length; idx++) {
      const i = polish[idx];
      const alloc = Math.floor((remPool - usedP) / (polish.length - idx));
      if (alloc < 500_000) continue;
      const r = solveCube(cubes[i], T, {
        twoPhaseNodes: alloc,
        startD1: 14,
        maxD1: 15,
        maxSlack: 6,
        maxD2: 4,
        d1BudgetFraction: 0.50,
        maxTotalCap: bestMoves[i].length - 1,
        stopAtCap: true,
        optimalNodes: 0,
        initialBest: bestMoves[i],
      });
      if (r.moves.length < bestMoves[i].length) bestMoves[i] = r.moves;
      usedNodes += r.tpNodes;
      usedP += r.tpNodes;
    }
  }
}
{
  const need15: number[] = [];
  for (let i = 0; i < n; i++) if (!provenOpt[i] && bestMoves[i].length === 16) need15.push(i);
  if (need15.length > 0 && usedNodes < totalBudget) {
    const remPool = totalBudget - usedNodes;
    let used15 = 0;
    for (let idx = 0; idx < need15.length; idx++) {
      const i = need15[idx];
      const alloc = Math.floor((remPool - used15) / (need15.length - idx));
      if (alloc < 500_000) continue;
      const r = solveCube(cubes[i], T, {
        twoPhaseNodes: 0,
        maxD1: 0,
        optimalNodes: alloc,
        optMaxDepth: 15,
        initialBest: bestMoves[i],
      });
      if (r.moves.length < bestMoves[i].length) bestMoves[i] = r.moves;
      if (r.provenOptimal) provenOpt[i] = 1;
      usedNodes += r.optNodes;
      used15 += r.optNodes;
    }
  }
}

// Verify and write outputs
for (let i = 0; i < n; i++) {
  const moves = bestMoves[i];
  if (!isSolved(applyMoves(cubes[i], moves))) {
    throw new Error(`Verification failed for ${ids[i]}`);
  }
  mkdirSync(join(O, ids[i]), { recursive: true });
  writeFileSync(join(O, ids[i], 'solution.txt'), moves.map(moveName).join(' ') + '\n');
}
