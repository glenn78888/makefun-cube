// Hybrid 3x3x3 Rubik's Cube Solver:
//   Stage 0: Instant Two-Phase grab for a guaranteed valid upper bound (< 5 ms).
//   Stage 1: 6-way (3 axes x normal/inverse) 4-Heuristic Total-Length-Pruned Two-Phase,
//            with L1-cache 1D pre-pruning (sliceMin/flipMin/twistMin/cpMin),
//            L1-only leaf check, sorted-view fair budgets, lazy Phase 1->2 updates,
//            and 4 Phase 2 pruning tables (with ALL Phase 2 nodes strictly budgeted).
//   Stage 2: Optimal IDA* refiner using 3-axis exact Phase 1 + 8-Corner PDB
//            with L1 pre-pruning and dynamic tightest-heuristic-first lazy evaluation.
// 100% deterministic: controlled strictly by fixed node budgets, never wall-clock time.

import {
  applyMoves,
  conjugateCube,
  getCP,
  getEdge4Sorted,
  getFlip,
  getSlice,
  getTwist,
  inverseCube,
  invertMoveList,
  isSolved,
  symInv,
  symMove,
  type CubieState,
} from './cube.ts';
import {
  getPhase1Exact,
  MOVE_TO_P2,
  N_COMB,
  N_MPERM,
  N_TWIST,
  NEXT_H3,
  P2_MOVES,
  type SolverTables,
} from './tables.ts';

// Precomputed legal next moves for Phase 1 (18 moves) and Phase 2 (10 moves).
// Canonical rule: forbid same face (f === lastFace) and redundant opposite order (lastFace === f + 3).
// lastFace = 6 means root (no previous move).
const P1_NEXT_MOVES: Uint8Array[] = [];
const P1_LAST_NON_P2_MOVES: Uint8Array[] = [];
for (let lastFace = 0; lastFace <= 6; lastFace++) {
  const all: number[] = [];
  const nonP2: number[] = [];
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (lastFace < 6 && (face === lastFace || lastFace === face + 3)) continue;
    all.push(m);
    if (MOVE_TO_P2[m] === -1) nonP2.push(m);
  }
  P1_NEXT_MOVES.push(new Uint8Array(all));
  P1_LAST_NON_P2_MOVES.push(new Uint8Array(nonP2));
}

// Phase 2 legal next moves (indices 0..9 into P2_MOVES).
// 0..5: standard within-Phase-2; 6: root; 7..12: seam after Phase 1 lastFace = idx - 7 (forbid only same face).
const P2_NEXT_MOVES: Uint8Array[] = [];
for (let lastFace = 0; lastFace <= 6; lastFace++) {
  const arr: number[] = [];
  for (let p2 = 0; p2 < 10; p2++) {
    const face = (P2_MOVES[p2] / 3) | 0;
    if (lastFace < 6 && (face === lastFace || lastFace === face + 3)) continue;
    arr.push(p2);
  }
  P2_NEXT_MOVES.push(new Uint8Array(arr));
}
for (let seamFace = 0; seamFace < 6; seamFace++) {
  const arr: number[] = [];
  for (let p2 = 0; p2 < 10; p2++) {
    const face = (P2_MOVES[p2] / 3) | 0;
    if (face === seamFace) continue;
    arr.push(p2);
  }
  P2_NEXT_MOVES.push(new Uint8Array(arr));
}

const MOVE_FACE = new Uint8Array(18);
for (let m = 0; m < 18; m++) MOVE_FACE[m] = (m / 3) | 0;
const P2_FACE = new Uint8Array(10);
for (let p2 = 0; p2 < 10; p2++) P2_FACE[p2] = (P2_MOVES[p2] / 3) | 0;

export interface SolveOptions {
  /** Max total nodes (Phase 1 + Phase 2) for Engine 1 (6-way 4H Two-Phase). */
  twoPhaseNodes: number;
  /** Max Phase 1 depth in Engine 1. */
  maxD1: number;
  /** Max Phase 2 depth allowed during refinement (default 8). */
  maxD2?: number;
  /** Fraction of remaining Engine 1 budget per d1 >= 12 level (default 0.45). */
  d1BudgetFraction?: number;
  /** Optional explicit total-length ceiling (searches only solutions of length <= maxTotalCap). */
  maxTotalCap?: number;
  /** Stop immediately upon finding any solution of length <= maxTotalCap. */
  stopAtCap?: boolean;
  /** Max nodes for Engine 2 (Optimal IDA* refiner up to min(optMaxDepth, bestLen-1)). */
  optimalNodes: number;
  /** Max depth for Engine 2 Optimal IDA* (default 15). */
  optMaxDepth?: number;
  /** Optional starting best solution from an earlier pass. */
  initialBest?: number[];
  /** Starting Phase 1 depth (for continuing a deeper pass without repeating small d1). */
  startD1?: number;
}

export interface SolveStats {
  moves: number[];
  twoPhaseLen: number;
  tpNodes: number;
  optNodes: number;
  provenOptimal: boolean;
  initLowerBound: number;
}

interface ViewInit {
  idx: number;
  sym: number; // 0, 16, or 32
  isInv: boolean;
  twist: number;
  flip: number;
  slice: number;
  slice4: number;
  u4: number;
  d4: number;
  cp: number;
  initP1: number;
}

export function solveCube(cube: CubieState, T: SolverTables, opts: SolveOptions): SolveStats {
  if (isSolved(cube)) {
    return {
      moves: [],
      twoPhaseLen: 0,
      tpNodes: 0,
      optNodes: 0,
      provenOptimal: true,
      initLowerBound: 0,
    };
  }

  const {
    twistMove,
    flipMove,
    sliceMove,
    slice4Move,
    u4Move,
    d4Move,
    mergeUD,
    cpMove,
    cpMoveP2,
    udEdgeMoveP2,
    mPermMoveP2,
    twistConj,
    flipSliceToSym,
    cpToSym,
    udToSym,
    cCombOfCP,
    eCombOfUD,
    cCombConj,
    eCombConj,
    phase1Prun2,
    cornerPrun,
    sliceMin,
    flipMin,
    twistMin,
    cpMin,
    cpMPrun,
    udMPrun,
    cCombUdPrun,
    eCombCpPrun,
  } = T;

  const inv = inverseCube(cube);
  const views: ViewInit[] = [];
  const syms = [0, 16, 32];
  for (let invIdx = 0; invIdx < 2; invIdx++) {
    const base = invIdx === 0 ? cube : inv;
    for (let ax = 0; ax < 3; ax++) {
      const s = syms[ax];
      const vc = conjugateCube(base, s);
      const tw = getTwist(vc);
      const fl = getFlip(vc);
      const sl = getSlice(vc);
      const initP1 = getPhase1Exact(T, tw, fl, sl);
      views.push({
        idx: invIdx * 3 + ax,
        sym: s,
        isInv: invIdx === 1,
        twist: tw,
        flip: fl,
        slice: sl,
        slice4: getEdge4Sorted(vc, 8, true),
        u4: getEdge4Sorted(vc, 0, false),
        d4: getEdge4Sorted(vc, 4, false),
        cp: getCP(vc),
        initP1,
      });
    }
  }

  const cpSym0 = cpToSym[views[0].cp];
  const initCornerH = cornerPrun[(cpSym0 >>> 4) * N_TWIST + twistConj[views[0].twist * 16 + (cpSym0 & 15)]];
  let initLowerBound = initCornerH;
  for (let v = 0; v < 6; v++) {
    if (views[v].initP1 > initLowerBound) initLowerBound = views[v].initP1;
  }

  const viewsAsc = [0, 1, 2, 3, 4, 5].sort((a, b) => views[a].initP1 - views[b].initP1 || a - b);
  const viewsDesc = [0, 1, 2, 3, 4, 5].sort((a, b) => views[b].initP1 - views[a].initP1 || a - b);

  let bestMoves: number[] = opts.initialBest ? opts.initialBest.slice() : [];
  let bestLen = opts.initialBest ? opts.initialBest.length : 99;
  const maxD2Refine = opts.maxD2 ?? 8;
  const explicitCap = opts.maxTotalCap ?? 98;
  const stopAtCap = opts.stopAtCap ?? false;
  let effectiveCap = 98;

  function mapViewMoves(view: ViewInit, rawMoves: number[]): number[] {
    const invS = symInv[view.sym];
    const base = invS * 18;
    const mapped = new Array<number>(rawMoves.length);
    for (let i = 0; i < rawMoves.length; i++) {
      mapped[i] = symMove[base + rawMoves[i]];
    }
    return view.isInv ? invertMoveList(mapped) : mapped;
  }

  function recordCandidate(mapped: number[]): void {
    if (mapped.length >= bestLen) return;
    if (!isSolved(applyMoves(cube, mapped))) {
      throw new Error(`Invalid solution of len ${mapped.length}`);
    }
    bestMoves = mapped;
    bestLen = mapped.length;
  }

  // ------------------------------------------------------------------ Engine 1: 6-Way 4H Two-Phase

  const p1Moves = new Uint8Array(32);
  const p2Moves = new Uint8Array(32);
  const u4Stack = new Uint16Array(32);
  const d4Stack = new Uint16Array(32);
  const s4Stack = new Uint16Array(32);

  const symM1 = symMove.subarray(16 * 18, 17 * 18);
  const symM2 = symMove.subarray(32 * 18, 33 * 18);

  let tpNodes = 0;
  let sliceNodes = 0;
  let sliceLimit = 0;
  let totalLimit = 0;
  let valid1 = 0;
  let curView!: ViewInit;
  let curD1 = 0;
  let curMaxD2 = maxD2Refine;
  let stopOnFirst = false;

  function p2Prun(cp: number, ud: number, mp: number): number {
    let h = cpMPrun[cp * N_MPERM + mp];
    const h2 = udMPrun[ud * N_MPERM + mp];
    if (h2 > h) h = h2;
    const uds = udToSym[ud];
    const h3 = cCombUdPrun[(uds >>> 4) * N_COMB + cCombConj[cCombOfCP[cp] * 16 + (uds & 15)]];
    if (h3 > h) h = h3;
    const cps = cpToSym[cp];
    const h4 = eCombCpPrun[(cps >>> 4) * N_COMB + eCombConj[eCombOfUD[ud] * 16 + (cps & 15)]];
    if (h4 > h) h = h4;
    return h;
  }

  function searchP2(cp: number, ud: number, mp: number, rem: number, nextIdx: number, depth: number): boolean {
    if (rem === 0) {
      return cp === 0 && ud === 0 && mp === 0;
    }
    if (sliceNodes >= sliceLimit || tpNodes >= totalLimit) return false;
    const moves = P2_NEXT_MOVES[nextIdx];
    const cpBase = cp * 10;
    const udBase = ud * 10;
    const mpBase = mp * 10;
    const nRem = rem - 1;
    for (let i = 0; i < moves.length; i++) {
      sliceNodes++;
      tpNodes++;
      const p2 = moves[i];
      const ncp = cpMoveP2[cpBase + p2];
      const nmp = mPermMoveP2[mpBase + p2];
      if (cpMPrun[ncp * N_MPERM + nmp] > nRem) continue;
      const nud = udEdgeMoveP2[udBase + p2];
      if (udMPrun[nud * N_MPERM + nmp] > nRem) continue;
      if (nRem > 0) {
        const uds = udToSym[nud];
        if (cCombUdPrun[(uds >>> 4) * N_COMB + cCombConj[cCombOfCP[ncp] * 16 + (uds & 15)]] > nRem) continue;
        const cps = cpToSym[ncp];
        if (eCombCpPrun[(cps >>> 4) * N_COMB + eCombConj[eCombOfUD[nud] * 16 + (cps & 15)]] > nRem) continue;
      }
      p2Moves[depth] = P2_MOVES[p2];
      if (searchP2(ncp, nud, nmp, nRem, P2_FACE[p2], depth + 1)) {
        return true;
      }
      if (sliceNodes >= sliceLimit || tpNodes >= totalLimit) return false;
    }
    return false;
  }

  function tryPhase2(cp: number): boolean {
    const cap = bestLen - 1 < effectiveCap ? bestLen - 1 : effectiveCap;
    let maxD2 = cap - curD1;
    if (maxD2 > curMaxD2) maxD2 = curMaxD2;
    if (maxD2 < 0) return false;

    for (let d = valid1; d < curD1; d++) {
      const m = p1Moves[d];
      u4Stack[d + 1] = u4Move[u4Stack[d] * 18 + m];
      d4Stack[d + 1] = d4Move[d4Stack[d] * 18 + m];
      s4Stack[d + 1] = slice4Move[s4Stack[d] * 18 + m];
    }
    valid1 = curD1;

    const mp = s4Stack[curD1];
    if (cpMPrun[cp * N_MPERM + mp] > maxD2) return false;

    const ud = mergeUD[u4Stack[curD1] * 24 + (d4Stack[curD1] % 24)];
    const h = p2Prun(cp, ud, mp);
    if (h > maxD2) return false;

    const startNextIdx = curD1 === 0 ? 6 : 7 + MOVE_FACE[p1Moves[curD1 - 1]];
    for (let d2 = h; d2 <= maxD2; d2++) {
      if (searchP2(cp, ud, mp, d2, startNextIdx, 0)) {
        const raw = new Array<number>(curD1 + d2);
        for (let i = 0; i < curD1; i++) raw[i] = p1Moves[i];
        for (let i = 0; i < d2; i++) raw[curD1 + i] = p2Moves[i];
        recordCandidate(mapViewMoves(curView, raw));
        return true;
      }
      if (sliceNodes >= sliceLimit || tpNodes >= totalLimit) return false;
    }
    return false;
  }

  function searchP1(
    tw0: number, fl0: number, sl0: number, h0: number,
    tw1: number, fl1: number, sl1: number, h1: number,
    tw2: number, fl2: number, sl2: number, h2: number,
    cp0: number,
    rem: number,
    lastFace: number,
    depth: number,
  ): void {
    if (rem === 0) {
      tryPhase2(cp0);
      return;
    }

    // Specialized L1-only leaf check for rem === 1 (zero DRAM misses!)
    if (rem === 1) {
      const moves = P1_LAST_NON_P2_MOVES[lastFace];
      const sl0B = sl0 * 18, fl0B = fl0 * 18, tw0B = tw0 * 18, cp0B = cp0 * 18;
      for (let i = 0; i < moves.length; i++) {
        const m = moves[i];
        sliceNodes++;
        tpNodes++;
        if (sliceMove[sl0B + m] !== 0) continue;
        if (flipMove[fl0B + m] !== 0) continue;
        if (twistMove[tw0B + m] !== 0) continue;
        p1Moves[depth] = m;
        if (valid1 > depth) valid1 = depth;
        if (tryPhase2(cpMove[cp0B + m]) && stopOnFirst) return;
        if (stopAtCap && bestLen <= effectiveCap) return;
        if (bestLen <= initLowerBound || curD1 >= bestLen || curD1 > effectiveCap || sliceNodes >= sliceLimit || tpNodes >= totalLimit) return;
      }
      return;
    }

    if (sliceNodes >= sliceLimit || tpNodes >= totalLimit || bestLen <= initLowerBound || curD1 >= bestLen) {
      return;
    }

    const moves = P1_NEXT_MOVES[lastFace];
    const tw0B = tw0 * 18, fl0B = fl0 * 18, sl0B = sl0 * 18;
    const tw1B = tw1 * 18, fl1B = fl1 * 18, sl1B = sl1 * 18;
    const tw2B = tw2 * 18, fl2B = fl2 * 18, sl2B = sl2 * 18;
    const cp0B = cp0 * 18;
    const nRem = rem - 1;
    const h0Sh = h0 << 2;
    const h1Sh = h1 << 2;
    const h2Sh = h2 << 2;

    for (let i = 0; i < moves.length; i++) {
      const m = moves[i];
      sliceNodes++;
      tpNodes++;

      // Ultra-fast L1-cache 1D pre-pruning before touching 4MB/33MB tables!
      const nsl0 = sliceMove[sl0B + m];
      if (sliceMin[nsl0] > nRem) continue;
      const nfl0 = flipMove[fl0B + m];
      if (flipMin[nfl0] > nRem) continue;
      const ntw0 = twistMove[tw0B + m];
      if (twistMin[ntw0] > nRem) continue;

      const fs0 = flipSliceToSym[(nsl0 << 11) | nfl0];
      const idx0 = (fs0 >>> 4) * N_TWIST + twistConj[ntw0 * 16 + (fs0 & 15)];
      const nh0 = NEXT_H3[h0Sh | ((phase1Prun2[idx0 >>> 4] >>> ((idx0 & 15) << 1)) & 3)];
      if (nh0 > nRem) continue;

      const cap = bestLen - 1 < effectiveCap ? bestLen - 1 : effectiveCap;
      const remTotal = cap - 1 - depth;
      const ncp0 = cpMove[cp0B + m];
      if (remTotal <= 9) {
        if (cpMin[ncp0] > remTotal) continue;
        const cs = cpToSym[ncp0];
        if (cornerPrun[(cs >>> 4) * N_TWIST + twistConj[ntw0 * 16 + (cs & 15)]] > remTotal) continue;
      }

      const m1 = symM1[m];
      const nsl1 = sliceMove[sl1B + m1];
      if (sliceMin[nsl1] > remTotal) continue;
      const nfl1 = flipMove[fl1B + m1];
      if (flipMin[nfl1] > remTotal) continue;
      const ntw1 = twistMove[tw1B + m1];
      if (twistMin[ntw1] > remTotal) continue;
      const fs1 = flipSliceToSym[(nsl1 << 11) | nfl1];
      const idx1 = (fs1 >>> 4) * N_TWIST + twistConj[ntw1 * 16 + (fs1 & 15)];
      const nh1 = NEXT_H3[h1Sh | ((phase1Prun2[idx1 >>> 4] >>> ((idx1 & 15) << 1)) & 3)];
      if (nh1 > remTotal) continue;

      const m2 = symM2[m];
      const nsl2 = sliceMove[sl2B + m2];
      if (sliceMin[nsl2] > remTotal) continue;
      const nfl2 = flipMove[fl2B + m2];
      if (flipMin[nfl2] > remTotal) continue;
      const ntw2 = twistMove[tw2B + m2];
      if (twistMin[ntw2] > remTotal) continue;
      const fs2 = flipSliceToSym[(nsl2 << 11) | nfl2];
      const idx2 = (fs2 >>> 4) * N_TWIST + twistConj[ntw2 * 16 + (fs2 & 15)];
      const nh2 = NEXT_H3[h2Sh | ((phase1Prun2[idx2 >>> 4] >>> ((idx2 & 15) << 1)) & 3)];
      if (nh2 > remTotal) continue;

      p1Moves[depth] = m;
      if (valid1 > depth) valid1 = depth;
      searchP1(
        ntw0, nfl0, nsl0, nh0,
        ntw1, nfl1, nsl1, nh1,
        ntw2, nfl2, nsl2, nh2,
        ncp0,
        nRem, MOVE_FACE[m], depth + 1,
      );
      if (stopOnFirst && bestLen < 99) return;
      if (stopAtCap && bestLen <= effectiveCap) return;
      if (sliceNodes >= sliceLimit || tpNodes >= totalLimit || bestLen <= initLowerBound || curD1 >= bestLen || curD1 > effectiveCap) {
        return;
      }
    }
  }

  function runView(v: number, d1: number, sLim: number, tLim: number, maxD2: number, firstOnly: boolean): void {
    const view = views[v];
    const baseOff = v < 3 ? 0 : 3;
    const ax = v % 3;
    const view1 = views[baseOff + ((ax + 1) % 3)];
    const view2 = views[baseOff + ((ax + 2) % 3)];
    curView = view;
    curD1 = d1;
    curMaxD2 = maxD2;
    stopOnFirst = firstOnly;
    sliceNodes = 0;
    sliceLimit = sLim;
    totalLimit = tLim;
    u4Stack[0] = view.u4;
    d4Stack[0] = view.d4;
    s4Stack[0] = view.slice4;
    valid1 = 0;
    searchP1(
      view.twist, view.flip, view.slice, view.initP1,
      view1.twist, view1.flip, view1.slice, view1.initP1,
      view2.twist, view2.flip, view2.slice, view2.initP1,
      view.cp,
      d1, 6, 0,
    );
  }

  // Stage 0: Guarantee an initial valid solution immediately if none provided (< 3 ms)
  if (bestLen === 99) {
    effectiveCap = 98;
    for (let d1 = 0; d1 <= 12 && bestLen === 99; d1++) {
      for (let i = 0; i < 6 && bestLen === 99; i++) {
        const v = viewsAsc[i];
        if (d1 < views[v].initP1) continue;
        runView(v, d1, 1e9, 1e9, 14, true);
      }
    }
  }

  // Stage 1: Budgeted 6-way 4H Two-Phase across d1 = startD1 .. maxD1
  effectiveCap = explicitCap;
  const d1Frac = opts.d1BudgetFraction ?? 0.45;
  const startD1 = opts.startD1 ?? 0;
  for (
    let d1 = startD1;
    d1 <= opts.maxD1 && d1 < bestLen && d1 <= effectiveCap && bestLen > initLowerBound && tpNodes < opts.twoPhaseNodes;
    d1++
  ) {
    if (stopAtCap && bestLen <= effectiveCap) break;
    const active: number[] = [];
    for (let i = 0; i < 6; i++) {
      const v = viewsDesc[i];
      if (d1 >= views[v].initP1) active.push(v);
    }
    if (active.length === 0) continue;

    const remBudget = opts.twoPhaseNodes - tpNodes;
    const isLastD1 = d1 === opts.maxD1 || d1 + 1 >= bestLen || d1 >= effectiveCap;
    const levelBudget = d1 >= 12 && !isLastD1
      ? Math.max(500_000, Math.floor(remBudget * d1Frac))
      : remBudget;
    let levelUsed = 0;

    for (
      let i = 0;
      i < active.length && d1 < bestLen && d1 <= effectiveCap && bestLen > initLowerBound && tpNodes < opts.twoPhaseNodes && levelUsed < levelBudget;
      i++
    ) {
      if (stopAtCap && bestLen <= effectiveCap) break;
      const v = active[i];
      const remViews = active.length - i;
      const sLim = Math.max(100_000, Math.floor((levelBudget - levelUsed) / remViews));
      runView(v, d1, sLim, opts.twoPhaseNodes, maxD2Refine, false);
      levelUsed += sliceNodes;
    }
  }

  const twoPhaseLen = bestLen;

  // ------------------------------------------------------------------ Engine 2: Optimal IDA* Refiner

  let optNodes = 0;
  let provenOptimal = bestLen <= initLowerBound;
  const optMaxDepth = Math.min(opts.optMaxDepth ?? 15, bestLen - 1);

  if (!provenOptimal && opts.optimalNodes > 0 && initLowerBound <= optMaxDepth) {
    const sumNormal = views[0].initP1 + views[1].initP1 + views[2].initP1;
    const sumInv = views[3].initP1 + views[4].initP1 + views[5].initP1;
    const useInv = sumInv > sumNormal;
    const baseIdx = useInv ? 3 : 0;
    const rootCube = useInv ? inv : cube;
    const v0 = views[baseIdx];
    const v1 = views[baseIdx + 1];
    const v2 = views[baseIdx + 2];

    const optMoves = new Uint8Array(32);
    const optLimit = opts.optimalNodes;
    let optFound = false;
    let optBudgetExhausted = false;

    function optDfs(
      tw0: number, fl0: number, sl0: number,
      tw1: number, fl1: number, sl1: number,
      tw2: number, fl2: number, sl2: number,
      cp0: number,
      h0: number, h1: number, h2: number, hc: number,
      rem: number,
      lastFace: number,
      depth: number,
    ): boolean {
      if (rem === 0) {
        const cand = Array.from(optMoves.subarray(0, depth));
        if (isSolved(applyMoves(rootCube, cand))) {
          recordCandidate(useInv ? invertMoveList(cand) : cand);
          optFound = true;
          return true;
        }
        return false;
      }

      if (rem === 1) {
        const moves = P1_NEXT_MOVES[lastFace];
        const cp0B = cp0 * 18, tw0B = tw0 * 18, sl0B = sl0 * 18, fl0B = fl0 * 18;
        for (let i = 0; i < moves.length; i++) {
          const m = moves[i];
          optNodes++;
          if (cpMove[cp0B + m] !== 0) continue;
          if (twistMove[tw0B + m] !== 0) continue;
          if (sliceMove[sl0B + m] !== 0) continue;
          if (flipMove[fl0B + m] !== 0) continue;
          optMoves[depth] = m;
          const cand = Array.from(optMoves.subarray(0, depth + 1));
          if (isSolved(applyMoves(rootCube, cand))) {
            recordCandidate(useInv ? invertMoveList(cand) : cand);
            optFound = true;
            return true;
          }
        }
        if (optNodes >= optLimit) optBudgetExhausted = true;
        return false;
      }

      if (optNodes >= optLimit) {
        optBudgetExhausted = true;
        return false;
      }

      const moves = P1_NEXT_MOVES[lastFace];
      const nRem = rem - 1;

      let first = 3;
      let maxH = hc;
      if (h0 > maxH) { maxH = h0; first = 0; }
      if (h1 > maxH) { maxH = h1; first = 1; }
      if (h2 > maxH) { maxH = h2; first = 2; }

      const tw0B = tw0 * 18, fl0B = fl0 * 18, sl0B = sl0 * 18;
      const tw1B = tw1 * 18, fl1B = fl1 * 18, sl1B = sl1 * 18;
      const tw2B = tw2 * 18, fl2B = fl2 * 18, sl2B = sl2 * 18;
      const cp0B = cp0 * 18;
      const h0Sh = h0 << 2;
      const h1Sh = h1 << 2;
      const h2Sh = h2 << 2;

      for (let i = 0; i < moves.length; i++) {
        optNodes++;
        if (optNodes >= optLimit) {
          optBudgetExhausted = true;
          return false;
        }
        const m = moves[i];
        let ntw0 = 0, nfl0 = 0, nsl0 = 0, nh0 = 0;
        let ntw1 = 0, nfl1 = 0, nsl1 = 0, nh1 = 0;
        let ntw2 = 0, nfl2 = 0, nsl2 = 0, nh2 = 0;
        let ncp0 = 0, nhc = 0;

        if (first === 3) {
          ncp0 = cpMove[cp0B + m];
          if (cpMin[ncp0] > nRem) continue;
          ntw0 = twistMove[tw0B + m];
          if (twistMin[ntw0] > nRem) continue;
          const cs = cpToSym[ncp0];
          nhc = cornerPrun[(cs >>> 4) * N_TWIST + twistConj[ntw0 * 16 + (cs & 15)]];
          if (nhc > nRem) continue;

          nsl0 = sliceMove[sl0B + m];
          if (sliceMin[nsl0] > nRem) continue;
          nfl0 = flipMove[fl0B + m];
          if (flipMin[nfl0] > nRem) continue;
          const fs0 = flipSliceToSym[(nsl0 << 11) | nfl0];
          const idx0 = (fs0 >>> 4) * N_TWIST + twistConj[ntw0 * 16 + (fs0 & 15)];
          nh0 = NEXT_H3[h0Sh | ((phase1Prun2[idx0 >>> 4] >>> ((idx0 & 15) << 1)) & 3)];
          if (nh0 > nRem) continue;

          const m1 = symM1[m];
          nsl1 = sliceMove[sl1B + m1];
          if (sliceMin[nsl1] > nRem) continue;
          nfl1 = flipMove[fl1B + m1];
          if (flipMin[nfl1] > nRem) continue;
          ntw1 = twistMove[tw1B + m1];
          if (twistMin[ntw1] > nRem) continue;
          const fs1 = flipSliceToSym[(nsl1 << 11) | nfl1];
          const idx1 = (fs1 >>> 4) * N_TWIST + twistConj[ntw1 * 16 + (fs1 & 15)];
          nh1 = NEXT_H3[h1Sh | ((phase1Prun2[idx1 >>> 4] >>> ((idx1 & 15) << 1)) & 3)];
          if (nh1 > nRem) continue;

          const m2 = symM2[m];
          nsl2 = sliceMove[sl2B + m2];
          if (sliceMin[nsl2] > nRem) continue;
          nfl2 = flipMove[fl2B + m2];
          if (flipMin[nfl2] > nRem) continue;
          ntw2 = twistMove[tw2B + m2];
          if (twistMin[ntw2] > nRem) continue;
          const fs2 = flipSliceToSym[(nsl2 << 11) | nfl2];
          const idx2 = (fs2 >>> 4) * N_TWIST + twistConj[ntw2 * 16 + (fs2 & 15)];
          nh2 = NEXT_H3[h2Sh | ((phase1Prun2[idx2 >>> 4] >>> ((idx2 & 15) << 1)) & 3)];
          if (nh2 > nRem) continue;
        } else if (first === 0) {
          nsl0 = sliceMove[sl0B + m];
          if (sliceMin[nsl0] > nRem) continue;
          nfl0 = flipMove[fl0B + m];
          if (flipMin[nfl0] > nRem) continue;
          ntw0 = twistMove[tw0B + m];
          if (twistMin[ntw0] > nRem) continue;
          const fs0 = flipSliceToSym[(nsl0 << 11) | nfl0];
          const idx0 = (fs0 >>> 4) * N_TWIST + twistConj[ntw0 * 16 + (fs0 & 15)];
          nh0 = NEXT_H3[h0Sh | ((phase1Prun2[idx0 >>> 4] >>> ((idx0 & 15) << 1)) & 3)];
          if (nh0 > nRem) continue;

          ncp0 = cpMove[cp0B + m];
          if (cpMin[ncp0] > nRem) continue;
          const cs = cpToSym[ncp0];
          nhc = cornerPrun[(cs >>> 4) * N_TWIST + twistConj[ntw0 * 16 + (cs & 15)]];
          if (nhc > nRem) continue;

          const m1 = symM1[m];
          nsl1 = sliceMove[sl1B + m1];
          if (sliceMin[nsl1] > nRem) continue;
          nfl1 = flipMove[fl1B + m1];
          if (flipMin[nfl1] > nRem) continue;
          ntw1 = twistMove[tw1B + m1];
          if (twistMin[ntw1] > nRem) continue;
          const fs1 = flipSliceToSym[(nsl1 << 11) | nfl1];
          const idx1 = (fs1 >>> 4) * N_TWIST + twistConj[ntw1 * 16 + (fs1 & 15)];
          nh1 = NEXT_H3[h1Sh | ((phase1Prun2[idx1 >>> 4] >>> ((idx1 & 15) << 1)) & 3)];
          if (nh1 > nRem) continue;

          const m2 = symM2[m];
          nsl2 = sliceMove[sl2B + m2];
          if (sliceMin[nsl2] > nRem) continue;
          nfl2 = flipMove[fl2B + m2];
          if (flipMin[nfl2] > nRem) continue;
          ntw2 = twistMove[tw2B + m2];
          if (twistMin[ntw2] > nRem) continue;
          const fs2 = flipSliceToSym[(nsl2 << 11) | nfl2];
          const idx2 = (fs2 >>> 4) * N_TWIST + twistConj[ntw2 * 16 + (fs2 & 15)];
          nh2 = NEXT_H3[h2Sh | ((phase1Prun2[idx2 >>> 4] >>> ((idx2 & 15) << 1)) & 3)];
          if (nh2 > nRem) continue;
        } else if (first === 1) {
          const m1 = symM1[m];
          nsl1 = sliceMove[sl1B + m1];
          if (sliceMin[nsl1] > nRem) continue;
          nfl1 = flipMove[fl1B + m1];
          if (flipMin[nfl1] > nRem) continue;
          ntw1 = twistMove[tw1B + m1];
          if (twistMin[ntw1] > nRem) continue;
          const fs1 = flipSliceToSym[(nsl1 << 11) | nfl1];
          const idx1 = (fs1 >>> 4) * N_TWIST + twistConj[ntw1 * 16 + (fs1 & 15)];
          nh1 = NEXT_H3[h1Sh | ((phase1Prun2[idx1 >>> 4] >>> ((idx1 & 15) << 1)) & 3)];
          if (nh1 > nRem) continue;

          ncp0 = cpMove[cp0B + m];
          if (cpMin[ncp0] > nRem) continue;
          ntw0 = twistMove[tw0B + m];
          if (twistMin[ntw0] > nRem) continue;
          const cs = cpToSym[ncp0];
          nhc = cornerPrun[(cs >>> 4) * N_TWIST + twistConj[ntw0 * 16 + (cs & 15)]];
          if (nhc > nRem) continue;

          nsl0 = sliceMove[sl0B + m];
          if (sliceMin[nsl0] > nRem) continue;
          nfl0 = flipMove[fl0B + m];
          if (flipMin[nfl0] > nRem) continue;
          const fs0 = flipSliceToSym[(nsl0 << 11) | nfl0];
          const idx0 = (fs0 >>> 4) * N_TWIST + twistConj[ntw0 * 16 + (fs0 & 15)];
          nh0 = NEXT_H3[h0Sh | ((phase1Prun2[idx0 >>> 4] >>> ((idx0 & 15) << 1)) & 3)];
          if (nh0 > nRem) continue;

          const m2 = symM2[m];
          nsl2 = sliceMove[sl2B + m2];
          if (sliceMin[nsl2] > nRem) continue;
          nfl2 = flipMove[fl2B + m2];
          if (flipMin[nfl2] > nRem) continue;
          ntw2 = twistMove[tw2B + m2];
          if (twistMin[ntw2] > nRem) continue;
          const fs2 = flipSliceToSym[(nsl2 << 11) | nfl2];
          const idx2 = (fs2 >>> 4) * N_TWIST + twistConj[ntw2 * 16 + (fs2 & 15)];
          nh2 = NEXT_H3[h2Sh | ((phase1Prun2[idx2 >>> 4] >>> ((idx2 & 15) << 1)) & 3)];
          if (nh2 > nRem) continue;
        } else {
          const m2 = symM2[m];
          nsl2 = sliceMove[sl2B + m2];
          if (sliceMin[nsl2] > nRem) continue;
          nfl2 = flipMove[fl2B + m2];
          if (flipMin[nfl2] > nRem) continue;
          ntw2 = twistMove[tw2B + m2];
          if (twistMin[ntw2] > nRem) continue;
          const fs2 = flipSliceToSym[(nsl2 << 11) | nfl2];
          const idx2 = (fs2 >>> 4) * N_TWIST + twistConj[ntw2 * 16 + (fs2 & 15)];
          nh2 = NEXT_H3[h2Sh | ((phase1Prun2[idx2 >>> 4] >>> ((idx2 & 15) << 1)) & 3)];
          if (nh2 > nRem) continue;

          ncp0 = cpMove[cp0B + m];
          if (cpMin[ncp0] > nRem) continue;
          ntw0 = twistMove[tw0B + m];
          if (twistMin[ntw0] > nRem) continue;
          const cs = cpToSym[ncp0];
          nhc = cornerPrun[(cs >>> 4) * N_TWIST + twistConj[ntw0 * 16 + (cs & 15)]];
          if (nhc > nRem) continue;

          nsl0 = sliceMove[sl0B + m];
          if (sliceMin[nsl0] > nRem) continue;
          nfl0 = flipMove[fl0B + m];
          if (flipMin[nfl0] > nRem) continue;
          const fs0 = flipSliceToSym[(nsl0 << 11) | nfl0];
          const idx0 = (fs0 >>> 4) * N_TWIST + twistConj[ntw0 * 16 + (fs0 & 15)];
          nh0 = NEXT_H3[h0Sh | ((phase1Prun2[idx0 >>> 4] >>> ((idx0 & 15) << 1)) & 3)];
          if (nh0 > nRem) continue;

          const m1 = symM1[m];
          nsl1 = sliceMove[sl1B + m1];
          if (sliceMin[nsl1] > nRem) continue;
          nfl1 = flipMove[fl1B + m1];
          if (flipMin[nfl1] > nRem) continue;
          ntw1 = twistMove[tw1B + m1];
          if (twistMin[ntw1] > nRem) continue;
          const fs1 = flipSliceToSym[(nsl1 << 11) | nfl1];
          const idx1 = (fs1 >>> 4) * N_TWIST + twistConj[ntw1 * 16 + (fs1 & 15)];
          nh1 = NEXT_H3[h1Sh | ((phase1Prun2[idx1 >>> 4] >>> ((idx1 & 15) << 1)) & 3)];
          if (nh1 > nRem) continue;
        }

        optMoves[depth] = m;
        if (
          optDfs(
            ntw0, nfl0, nsl0,
            ntw1, nfl1, nsl1,
            ntw2, nfl2, nsl2,
            ncp0,
            nh0, nh1, nh2, nhc,
            nRem,
            MOVE_FACE[m],
            depth + 1,
          )
        ) {
          return true;
        }
        if (optBudgetExhausted) return false;
      }
      return false;
    }

    const rootCS = cpToSym[v0.cp];
    const rootHC = cornerPrun[(rootCS >>> 4) * N_TWIST + twistConj[v0.twist * 16 + (rootCS & 15)]];
    for (let target = initLowerBound; target <= optMaxDepth && target < bestLen; target++) {
      optDfs(
        v0.twist, v0.flip, v0.slice,
        v1.twist, v1.flip, v1.slice,
        v2.twist, v2.flip, v2.slice,
        v0.cp,
        v0.initP1, v1.initP1, v2.initP1, rootHC,
        target,
        6,
        0,
      );
      if (optFound) {
        provenOptimal = true;
        break;
      }
      if (optBudgetExhausted) break;
    }
    if (!optFound && !optBudgetExhausted && optMaxDepth >= bestLen - 1) {
      provenOptimal = true;
    }
  }

  return {
    moves: bestMoves,
    twoPhaseLen,
    tpNodes,
    optNodes,
    provenOptimal,
    initLowerBound,
  };
}
