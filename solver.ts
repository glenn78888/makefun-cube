// Hybrid 3x3x3 Rubik's Cube Solver:
//   Stage 0: Instant Two-Phase grab for a guaranteed valid upper bound (< 3 ms).
//   Stage 1: 6-way (3 axes x normal/inverse) 4-Heuristic Total-Length-Pruned Two-Phase:
//              - Uses symmetry-coordinate stepping (flipSliceSymMove: 1 cache line per node)
//              - 63 KiB L2-cached fsMinDist pre-pruner (prunes 72% at rem=7, 17% at rem=8 before 33 MiB table)
//              - Conjugated twist (twC) + tight targetMod0 fast check (no symMult on 91% rejected moves)
//              - Specialized rem === 1 leaf check (zero 33 MiB table reads)
//              - Lazy Phase 1->2 coordinate updates + 4 Phase 2 pruning tables (all P2 nodes budgeted)
//   Stage 2: Optimal IDA* refiner using 3-axis exact Phase 1 + 8-Corner PDB (same fast sym stepping).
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
  symMult,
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

// Compact L1-cached D_4h (16-element) move conjugation and symmetry multiplication tables.
const SYM_MOVE16 = new Uint8Array(16 * 18);
const SYM_MULT16 = new Uint8Array(16 * 16);
for (let s = 0; s < 16; s++) {
  for (let m = 0; m < 18; m++) SYM_MOVE16[s * 18 + m] = symMove[s * 18 + m];
  for (let t = 0; t < 16; t++) SYM_MULT16[s * 16 + t] = symMult[s * 48 + t];
}

export interface SolveOptions {
  /** Max total nodes (Phase 1 + Phase 2) for Engine 1 (6-way 4H Two-Phase). */
  twoPhaseNodes: number;
  /** Starting Phase 1 depth (default 0). */
  startD1?: number;
  /** Max Phase 1 depth in Engine 1. */
  maxD1: number;
  /** Optional max slack (d1 - initP1) allowed per view (prevents low-initP1 views exploding). */
  maxSlack?: number;
  /** Max Phase 2 depth allowed during refinement (default 8). */
  maxD2?: number;
  /** Fraction of remaining Engine 1 budget per d1 >= 12 level (default 0.42). */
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
  fsC: number;
  fsS: number;
  twC: number;
  twist: number;
  slice4: number;
  u4: number;
  d4: number;
  cp: number;
  initP1: number;
  initCorner: number;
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
    flipSliceSymMove,
    cpToSym,
    udToSym,
    cCombOfCP,
    eCombOfUD,
    cCombConj,
    eCombConj,
    phase1Prun2,
    fsMinDist,
    cornerPrun,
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
      const cp = getCP(vc);
      const fs = flipSliceToSym[(sl << 11) | fl];
      const fsC = fs >>> 4;
      const fsS = fs & 15;
      const twC = twistConj[tw * 16 + fsS];
      const initP1 = getPhase1Exact(T, tw, fl, sl);
      const cs = cpToSym[cp];
      const initCorner = cornerPrun[(cs >>> 4) * N_TWIST + twistConj[tw * 16 + (cs & 15)]];
      views.push({
        idx: invIdx * 3 + ax,
        sym: s,
        isInv: invIdx === 1,
        fsC,
        fsS,
        twC,
        twist: tw,
        slice4: getEdge4Sorted(vc, 8, true),
        u4: getEdge4Sorted(vc, 0, false),
        d4: getEdge4Sorted(vc, 4, false),
        cp,
        initP1,
        initCorner,
      });
    }
  }

  let initLowerBound = views[0].initCorner;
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

  // ------------------------------------------------------------------ Engine 1: Fast Sym-Stepping 6-Way 4H Two-Phase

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
    fsC0: number, fsS0: number, twC0: number, h0: number,
    fsC1: number, fsS1: number, twC1: number, h1: number,
    fsC2: number, fsS2: number, twC2: number, h2: number,
    cp0: number, tw0: number,
    rem: number,
    lastFace: number,
    depth: number,
  ): void {
    if (rem === 0) {
      tryPhase2(cp0);
      return;
    }

    // Specialized L1-only leaf check for rem === 1 (zero 33 MiB table lookups!)
    if (rem === 1) {
      const moves = P1_LAST_NON_P2_MOVES[lastFace];
      const fsC0B = fsC0 * 18, fsS0B = fsS0 * 18, twC0B = twC0 * 18, cp0B = cp0 * 18;
      for (let i = 0; i < moves.length; i++) {
        const m = moves[i];
        sliceNodes++;
        tpNodes++;
        const ms0 = SYM_MOVE16[fsS0B + m];
        if (flipSliceSymMove[fsC0B + ms0] >= 16) continue; // nfsC0 !== 0
        if (twistMove[twC0B + ms0] !== 0) continue; // twist=0 is invariant under all D_4h
        p1Moves[depth] = m;
        if (valid1 > depth) valid1 = depth;
        if (tryPhase2(cpMove[cp0B + m]) && stopOnFirst) return;
        if (stopAtCap && bestLen <= effectiveCap) return;
        if (bestLen <= initLowerBound || curD1 >= bestLen || curD1 > effectiveCap || sliceNodes >= sliceLimit || tpNodes >= totalLimit) return;
      }
      return;
    }

    if (sliceNodes >= sliceLimit || tpNodes >= totalLimit || bestLen <= initLowerBound || curD1 >= bestLen || curD1 > effectiveCap) {
      return;
    }

    const moves = P1_NEXT_MOVES[lastFace];
    const fsC0B = fsC0 * 18, fsS0B = fsS0 * 18, twC0B = twC0 * 18;
    const fsC1B = fsC1 * 18, fsS1B = fsS1 * 18, twC1B = twC1 * 18;
    const fsC2B = fsC2 * 18, fsS2B = fsS2 * 18, twC2B = twC2 * 18;
    const cp0B = cp0 * 18, tw0B = tw0 * 18;
    const nRem = rem - 1;
    const h0Sh = h0 << 2, h1Sh = h1 << 2, h2Sh = h2 << 2;
    const tight0 = h0 === rem;
    const targetMod0 = (h0 + 2) % 3;

    for (let i = 0; i < moves.length; i++) {
      const m = moves[i];
      sliceNodes++;
      tpNodes++;

      // 1. Axis 0 Phase 1 via single-cache-line flipSliceSymMove + 63 KiB L2 fsMinDist!
      const ms0 = SYM_MOVE16[fsS0B + m];
      const nfs0 = flipSliceSymMove[fsC0B + ms0];
      const nfsC0 = nfs0 >>> 4;
      if (nRem <= 7 && fsMinDist[nfsC0] > nRem) continue;
      const d0 = nfs0 & 15;
      const ntwC0 = twistConj[twistMove[twC0B + ms0] * 16 + d0];
      const idx0 = nfsC0 * N_TWIST + ntwC0;
      const mod0 = (phase1Prun2[idx0 >>> 4] >>> ((idx0 & 15) << 1)) & 3;
      let nh0: number;
      if (tight0) {
        if (mod0 !== targetMod0) continue;
        nh0 = nRem;
      } else {
        nh0 = NEXT_H3[h0Sh | mod0];
        if (nh0 > nRem) continue;
      }

      // 2. 8-Corner PDB (6 MiB L2/L3) total-length bound
      const cap = bestLen - 1 < effectiveCap ? bestLen - 1 : effectiveCap;
      const rt = cap - 1 - depth;
      const ncp0 = cpMove[cp0B + m];
      const ntw0 = twistMove[tw0B + m];
      if (rt <= 9) {
        if (rt <= 7 && cpMin[ncp0] > rt) continue;
        const cs = cpToSym[ncp0];
        if (cornerPrun[(cs >>> 4) * N_TWIST + twistConj[ntw0 * 16 + (cs & 15)]] > rt) continue;
      }

      // 3. Axis +1 Phase 1 total-length bound
      const m1 = symM1[m];
      const ms1 = SYM_MOVE16[fsS1B + m1];
      const nfs1 = flipSliceSymMove[fsC1B + ms1];
      const nfsC1 = nfs1 >>> 4;
      if (rt <= 7 && fsMinDist[nfsC1] > rt) continue;
      const d1 = nfs1 & 15;
      const ntwC1 = twistConj[twistMove[twC1B + ms1] * 16 + d1];
      const idx1 = nfsC1 * N_TWIST + ntwC1;
      const nh1 = NEXT_H3[h1Sh | ((phase1Prun2[idx1 >>> 4] >>> ((idx1 & 15) << 1)) & 3)];
      if (nh1 > rt) continue;

      // 4. Axis +2 Phase 1 total-length bound
      const m2 = symM2[m];
      const ms2 = SYM_MOVE16[fsS2B + m2];
      const nfs2 = flipSliceSymMove[fsC2B + ms2];
      const nfsC2 = nfs2 >>> 4;
      if (rt <= 7 && fsMinDist[nfsC2] > rt) continue;
      const d2 = nfs2 & 15;
      const ntwC2 = twistConj[twistMove[twC2B + ms2] * 16 + d2];
      const idx2 = nfsC2 * N_TWIST + ntwC2;
      const nh2 = NEXT_H3[h2Sh | ((phase1Prun2[idx2 >>> 4] >>> ((idx2 & 15) << 1)) & 3)];
      if (nh2 > rt) continue;

      p1Moves[depth] = m;
      if (valid1 > depth) valid1 = depth;
      searchP1(
        nfsC0, SYM_MULT16[d0 * 16 + fsS0], ntwC0, nh0,
        nfsC1, SYM_MULT16[d1 * 16 + fsS1], ntwC1, nh1,
        nfsC2, SYM_MULT16[d2 * 16 + fsS2], ntwC2, nh2,
        ncp0, ntw0,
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
      view.fsC, view.fsS, view.twC, view.initP1,
      view1.fsC, view1.fsS, view1.twC, view1.initP1,
      view2.fsC, view2.fsS, view2.twC, view2.initP1,
      view.cp, view.twist,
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

  // Stage 1: Budgeted 6-way 4H Two-Phase across d1 = startD1 .. maxD1 with optional maxSlack guard
  effectiveCap = explicitCap;
  const d1Frac = opts.d1BudgetFraction ?? 0.42;
  const startD1 = opts.startD1 ?? 0;
  const maxSlack = opts.maxSlack ?? 99;

  for (
    let d1 = startD1;
    d1 <= opts.maxD1 && d1 < bestLen && d1 <= effectiveCap && bestLen > initLowerBound && tpNodes < opts.twoPhaseNodes;
    d1++
  ) {
    if (stopAtCap && bestLen <= effectiveCap) break;
    const active: number[] = [];
    for (let i = 0; i < 6; i++) {
      const v = viewsDesc[i];
      if (d1 < views[v].initP1) continue;
      if (d1 - views[v].initP1 > maxSlack) continue;
      // For d2 === 1 (d1 === effectiveCap - 1), the 3 normal axes (0,1,2) already cover 100% of solutions!
      if (stopAtCap && d1 === effectiveCap - 1 && v >= 3) continue;
      active.push(v);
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
      fsC0: number, fsS0: number, twC0: number, h0: number,
      fsC1: number, fsS1: number, twC1: number, h1: number,
      fsC2: number, fsS2: number, twC2: number, h2: number,
      cp0: number, tw0: number, hc: number,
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
        const cp0B = cp0 * 18, tw0B = tw0 * 18, fsC0B = fsC0 * 18, fsS0B = fsS0 * 18;
        for (let i = 0; i < moves.length; i++) {
          const m = moves[i];
          optNodes++;
          if (cpMove[cp0B + m] !== 0) continue;
          if (twistMove[tw0B + m] !== 0) continue;
          if (flipSliceSymMove[fsC0B + SYM_MOVE16[fsS0B + m]] >= 16) continue;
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
      const fsC0B = fsC0 * 18, fsS0B = fsS0 * 18, twC0B = twC0 * 18;
      const fsC1B = fsC1 * 18, fsS1B = fsS1 * 18, twC1B = twC1 * 18;
      const fsC2B = fsC2 * 18, fsS2B = fsS2 * 18, twC2B = twC2 * 18;
      const cp0B = cp0 * 18, tw0B = tw0 * 18;
      const h0Sh = h0 << 2, h1Sh = h1 << 2, h2Sh = h2 << 2;

      // Prefer Corner PDB (6 MiB) first when tight or tied for max!
      const cornerFirst = hc >= h0 && hc >= h1 && hc >= h2;

      for (let i = 0; i < moves.length; i++) {
        optNodes++;
        if (optNodes >= optLimit) {
          optBudgetExhausted = true;
          return false;
        }
        const m = moves[i];
        let ncp0 = 0, ntw0 = 0, nhc = 0;
        let nfsC0 = 0, d0 = 0, ntwC0 = 0, nh0 = 0;

        if (cornerFirst) {
          ncp0 = cpMove[cp0B + m];
          if (nRem <= 7 && cpMin[ncp0] > nRem) continue;
          ntw0 = twistMove[tw0B + m];
          const cs = cpToSym[ncp0];
          nhc = cornerPrun[(cs >>> 4) * N_TWIST + twistConj[ntw0 * 16 + (cs & 15)]];
          if (nhc > nRem) continue;

          const ms0 = SYM_MOVE16[fsS0B + m];
          const nfs0 = flipSliceSymMove[fsC0B + ms0];
          nfsC0 = nfs0 >>> 4;
          if (nRem <= 7 && fsMinDist[nfsC0] > nRem) continue;
          d0 = nfs0 & 15;
          ntwC0 = twistConj[twistMove[twC0B + ms0] * 16 + d0];
          const idx0 = nfsC0 * N_TWIST + ntwC0;
          nh0 = NEXT_H3[h0Sh | ((phase1Prun2[idx0 >>> 4] >>> ((idx0 & 15) << 1)) & 3)];
          if (nh0 > nRem) continue;
        } else {
          const ms0 = SYM_MOVE16[fsS0B + m];
          const nfs0 = flipSliceSymMove[fsC0B + ms0];
          nfsC0 = nfs0 >>> 4;
          if (nRem <= 7 && fsMinDist[nfsC0] > nRem) continue;
          d0 = nfs0 & 15;
          ntwC0 = twistConj[twistMove[twC0B + ms0] * 16 + d0];
          const idx0 = nfsC0 * N_TWIST + ntwC0;
          nh0 = NEXT_H3[h0Sh | ((phase1Prun2[idx0 >>> 4] >>> ((idx0 & 15) << 1)) & 3)];
          if (nh0 > nRem) continue;

          ncp0 = cpMove[cp0B + m];
          if (nRem <= 7 && cpMin[ncp0] > nRem) continue;
          ntw0 = twistMove[tw0B + m];
          const cs = cpToSym[ncp0];
          nhc = cornerPrun[(cs >>> 4) * N_TWIST + twistConj[ntw0 * 16 + (cs & 15)]];
          if (nhc > nRem) continue;
        }

        const m1 = symM1[m];
        const ms1 = SYM_MOVE16[fsS1B + m1];
        const nfs1 = flipSliceSymMove[fsC1B + ms1];
        const nfsC1 = nfs1 >>> 4;
        if (nRem <= 7 && fsMinDist[nfsC1] > nRem) continue;
        const d1 = nfs1 & 15;
        const ntwC1 = twistConj[twistMove[twC1B + ms1] * 16 + d1];
        const idx1 = nfsC1 * N_TWIST + ntwC1;
        const nh1 = NEXT_H3[h1Sh | ((phase1Prun2[idx1 >>> 4] >>> ((idx1 & 15) << 1)) & 3)];
        if (nh1 > nRem) continue;

        const m2 = symM2[m];
        const ms2 = SYM_MOVE16[fsS2B + m2];
        const nfs2 = flipSliceSymMove[fsC2B + ms2];
        const nfsC2 = nfs2 >>> 4;
        if (nRem <= 7 && fsMinDist[nfsC2] > nRem) continue;
        const d2 = nfs2 & 15;
        const ntwC2 = twistConj[twistMove[twC2B + ms2] * 16 + d2];
        const idx2 = nfsC2 * N_TWIST + ntwC2;
        const nh2 = NEXT_H3[h2Sh | ((phase1Prun2[idx2 >>> 4] >>> ((idx2 & 15) << 1)) & 3)];
        if (nh2 > nRem) continue;

        optMoves[depth] = m;
        if (
          optDfs(
            nfsC0, SYM_MULT16[d0 * 16 + fsS0], ntwC0, nh0,
            nfsC1, SYM_MULT16[d1 * 16 + fsS1], ntwC1, nh1,
            nfsC2, SYM_MULT16[d2 * 16 + fsS2], ntwC2, nh2,
            ncp0, ntw0, nhc,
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

    for (let target = initLowerBound; target <= optMaxDepth && target < bestLen; target++) {
      optDfs(
        v0.fsC, v0.fsS, v0.twC, v0.initP1,
        v1.fsC, v1.fsS, v1.twC, v1.initP1,
        v2.fsC, v2.fsS, v2.twC, v2.initP1,
        v0.cp, v0.twist, v0.initCorner,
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
