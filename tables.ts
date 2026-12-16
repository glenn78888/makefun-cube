// Move tables, D_4h symmetry tables, exact 140.9M Phase 1 pruning table,
// exact 88.2M (sym-reduced 6.05M) 8-Corner PDB, and Phase 2 pruning tables.

import {
  MOVE_CUBES,
  solvedCube,
  multiplyCube,
  conjugateCube,
  symMult,
  symInv,
  symMove,
  getTwist,
  setTwist,
  getFlip,
  setFlip,
  getSlice,
  setSlice,
  getEdge4Sorted,
  setEdge4Sorted,
  getCP,
  setCP,
  getUDEdge,
  setUDEdge,
  getMPerm,
  setMPerm,
  getComb4of8,
  encodePerm8,
  decodePerm8,
  type CubieState,
} from './cube.ts';

export const N_TWIST = 2187;
export const N_FLIP = 2048;
export const N_SLICE = 495;
export const N_SLICE4 = 11880;
export const N_FLIPSLICE = N_SLICE * N_FLIP; // 1,013,760
export const N_FLIPSLICE_SYM = 64430;
export const N_PERM8 = 40320;
export const N_PERM8_SYM = 2768;
export const N_MPERM = 24;
export const N_COMB = 70;

// Stride in bytes for 4-bit nibble-packed Phase 1 table: ceil(2187 / 2) = 1094 bytes per fsClass.
export const P1_ROW_BYTES = 1094;

// The 10 Phase 2 moves (indices into 0..17): U, U2, U', R2, F2, D, D2, D', L2, B2
export const P2_MOVES = new Uint8Array([0, 1, 2, 4, 7, 9, 10, 11, 13, 16]);
export const MOVE_TO_P2 = new Int8Array(18).fill(-1);
for (let i = 0; i < 10; i++) MOVE_TO_P2[P2_MOVES[i]] = i;

export interface SolverTables {
  // Phase 1 move tables
  twistMove: Uint16Array;      // [2187 * 18]
  flipMove: Uint16Array;       // [2048 * 18]
  sliceMove: Uint16Array;      // [495 * 18]
  // Phase 1 -> Phase 2 lazy tracking tables
  slice4Move: Uint16Array;     // [11880 * 18]
  u4Move: Uint16Array;         // [11880 * 18]
  d4Move: Uint16Array;         // [11880 * 18]
  mergeUD: Uint16Array;        // [1680 * 24] -> udEdge (0..40319)
  // Full 18-move corner perm (for Phase 1->2 & Optimal IDA*)
  cpMove: Uint16Array;         // [40320 * 18]
  // Phase 2 move tables (10 moves)
  cpMoveP2: Uint16Array;       // [40320 * 10]
  udEdgeMoveP2: Uint16Array;   // [40320 * 10]
  mPermMoveP2: Uint8Array;     // [24 * 10]
  // D_4h symmetry tables
  twistConj: Uint16Array;      // [2187 * 16]
  flipSliceToSym: Int32Array;  // [1013760] -> (fsClass << 4) | s
  flipSliceSymMove: Int32Array;// [64430 * 18] -> (nextClass << 4) | delta
  flipSliceSelfSym: Uint16Array;// [64430]
  cpToSym: Uint16Array;        // [40320] -> (cpClass << 4) | s
  cpSelfSym: Uint16Array;      // [2768]
  udToSym: Uint16Array;        // [40320] -> (udClass << 4) | s
  cCombOfCP: Uint8Array;       // [40320] -> 0..69
  eCombOfUD: Uint8Array;       // [40320] -> 0..69
  cCombConj: Uint8Array;       // [70 * 16]
  eCombConj: Uint8Array;       // [70 * 16]
  // Exact pruning tables
  phase1Prun2: Uint32Array;    // [ceil(64430 * 2187 / 16)] 2-bit mod-3 packed (33.6 MiB!)
  fsMinDist: Uint8Array;       // [64430] exact min Phase 1 distance per flipSlice class (63 KiB L2!)
  cornerPrun: Uint8Array;      // [2768 * 2187] byte-packed (exact 0..11)
  cpMin: Uint8Array;           // [40320] exact min HTM distance for corner perm (40 KiB L1/L2)
  cpMPrun: Uint8Array;         // [40320 * 24]
  udMPrun: Uint8Array;         // [40320 * 24]
  cCombUdPrun: Uint8Array;     // [2768 * 70]
  eCombCpPrun: Uint8Array;     // [2768 * 70]
}

// Fast cubie-level D_4h action extracted once from exact 3D-matrix conjugateCube
interface D4hAction {
  cSlot: Uint8Array;   // [16 * 8]: image of corner slot i
  cNeg: Uint8Array;    // [16]: 1 if reflection (co -> (3-co)%3), else 0
  eSlot: Uint8Array;   // [16 * 12]: image of edge slot i
  eFlip: Uint8Array;   // [16 * 12]: XOR flip of eo when edge cubie j is placed at slot i?
  // Wait: let's check exact eo conjugation rule!
  // For a cube C with edge cubie j at slot i and orientation o:
  // In phi_s(C), cubie eSlot[s][j] is at slot eSlot[s][i], with orientation o ^ eSlotFlip[s][i] ^ eCubieFlip[s][j]!
  // Let's verify this directly!
  eSlotFlip: Uint8Array; // [16 * 12]
}

function extractD4hAction(): D4hAction {
  const cSlot = new Uint8Array(16 * 8);
  const cNeg = new Uint8Array(16);
  const eSlot = new Uint8Array(16 * 12);
  const eSlotFlip = new Uint8Array(16 * 12);

  // Use a known scrambled cube with all distinct cubies to read slot maps, or probe 2-cycles/twists.
  // Actually: for any symmetry s in D_4h:
  // If we take a cube C where slot i has cubie i with orientation 1 (wait: legal cube needs sum co=0, sum eo=0).
  // Even simpler: apply phi_s to a cube with 2 corners swapped (or 3-cycle) to read cSlot!
  // Better yet: apply phi_s to MOVE_CUBES[0] (U), MOVE_CUBES[3] (R), etc. — OR construct a cube
  // directly from a 3-cycle (i, j, k) for each slot!
  // Actually, if we put corner cubie `a` at slot `b` in a valid cube:
  // Use a single 3-cycle of corners (0->1->2->0) etc. Wait: even simpler!
  // We ALREADY know for each corner i, its 3 facelets; under phi_s, the sticker at slot i maps to slot cSlot[s][i]!
  // Let's probe with valid 3-cycles and double-flips directly via conjugateCube!

  for (let s = 0; s < 16; s++) {
    // 1. Corner slot map: probe each pair of slots with a 3-cycle (i, (i+1)%8, (i+2)%8)
    // Wait: a 3-cycle moves i -> (i+1), (i+1) -> (i+2), (i+2) -> i, leaving other 5 fixed!
    // The 3 slots that move in phi_s(C) are {cSlot[i], cSlot[i+1], cSlot[i+2]}, and specifically
    // if we do TWO 3-cycles sharing only slot i (e.g. (i, a, b) and (i, c, d)), the unique slot moving in BOTH is cSlot[s][i]!
    for (let i = 0; i < 8; i++) {
      const a = (i + 1) % 8, b = (i + 2) % 8;
      const c1 = solvedCube();
      c1.cp[i] = a; c1.cp[a] = b; c1.cp[b] = i;
      const p1 = conjugateCube(c1, s);
      const d = (i + 3) % 8, e = (i + 4) % 8;
      const c2 = solvedCube();
      c2.cp[i] = d; c2.cp[d] = e; c2.cp[e] = i;
      const p2 = conjugateCube(c2, s);
      let found = -1;
      for (let k = 0; k < 8; k++) {
        if (p1.cp[k] !== k && p2.cp[k] !== k) {
          found = k;
          break;
        }
      }
      if (found < 0) throw new Error(`cSlot probe failed s=${s} i=${i}`);
      cSlot[s * 8 + i] = found;
    }

    // 2. Corner orientation reflection sign: twist corner 0 by +1, corner 1 by +2
    const ct = solvedCube();
    ct.co[0] = 1;
    ct.co[1] = 2;
    const pt = conjugateCube(ct, s);
    const img0 = cSlot[s * 8 + 0];
    cNeg[s] = pt.co[img0] === 2 ? 1 : 0;

    // 3. Edge slot map: same 2-cycle intersection trick using 3-cycles
    for (let i = 0; i < 12; i++) {
      const a = (i + 1) % 12, b = (i + 2) % 12;
      const c1 = solvedCube();
      c1.ep[i] = a; c1.ep[a] = b; c1.ep[b] = i;
      const p1 = conjugateCube(c1, s);
      const d = (i + 3) % 12, e = (i + 4) % 12;
      const c2 = solvedCube();
      c2.ep[i] = d; c2.ep[d] = e; c2.ep[e] = i;
      const p2 = conjugateCube(c2, s);
      let found = -1;
      for (let k = 0; k < 12; k++) {
        if (p1.ep[k] !== k && p2.ep[k] !== k) {
          found = k;
          break;
        }
      }
      if (found < 0) throw new Error(`eSlot probe failed s=${s} i=${i}`);
      eSlot[s * 12 + i] = found;
    }

    // 4. Edge orientation flip: check whether moving cubie j to slot i changes eo under phi_s.
    // Because D_4h preserves the UD-slice ({8..11}) and UD-layer ({0..7}), let's check if
    // flipping any edge pair changes eo at all! Wait: for a 3-cycle (i, j, k) with eo=0,
    // if phi_s(C) has non-zero eo at eSlot[i], then moving cubie j to slot i flips eo!
    // In fact, for each edge slot i, does S_U4 flip UD-slice edges when they stay in UD-slice? No,
    // a 90 deg rotation swaps F<->R, so if cubie is in UD-slice (F/B primary) AND slot is in UD-slice,
    // BOTH cubie and slot swap F/B <-> R/L, which CANCELS!
    // It ONLY flips when a UD-slice cubie is in a UD-layer slot or vice versa!
    // Specifically: eFlip(slot, cubie) = (isU4orOdd(s) && ((slot >= 8) !== (cubie >= 8)))!
    // Let's verify by checking eo of phi_s(C) on a cube with cubie 8 in slot 0 and cubie 0 in slot 8!
    const ce = solvedCube();
    // 3-cycle (0, 8, 1) puts cubie 8 in slot 0, cubie 1 in slot 8, cubie 0 in slot 1
    ce.ep[0] = 8; ce.ep[8] = 1; ce.ep[1] = 0;
    const pe = conjugateCube(ce, s);
    // Record per-slot parity: 1 if slot is in UD-slice (8..11) and s swaps F/B with R/L
    const flipsCross = pe.eo[eSlot[s * 12 + 0]] === 1 ? 1 : 0;
    for (let i = 0; i < 12; i++) {
      eSlotFlip[s * 12 + i] = flipsCross && i >= 8 ? 1 : 0;
    }
  }

  return { cSlot, cNeg, eSlot, eSlotFlip };
}

function fastConjugateD4h(c: CubieState, s: number, d4h: D4hAction, out: CubieState): void {
  const cBase = s * 8;
  const neg = d4h.cNeg[s];
  for (let i = 0; i < 8; i++) {
    const ni = d4h.cSlot[cBase + i];
    out.cp[ni] = d4h.cSlot[cBase + c.cp[i]];
    const o = c.co[i];
    out.co[ni] = neg ? (o === 0 ? 0 : 3 - o) : o;
  }
  const eBase = s * 12;
  for (let i = 0; i < 12; i++) {
    const ni = d4h.eSlot[eBase + i];
    const j = c.ep[i];
    out.ep[ni] = d4h.eSlot[eBase + j];
    out.eo[ni] = c.eo[i] ^ d4h.eSlotFlip[eBase + i] ^ d4h.eSlotFlip[eBase + j];
  }
}

function applyMoveCornersInPlace(srcCP: Uint8Array, m: number, dstCP: Uint8Array): void {
  const mcp = MOVE_CUBES[m].cp;
  for (let i = 0; i < 8; i++) dstCP[i] = srcCP[mcp[i]];
}

function applyMoveEdgesInPlace(srcEP: Uint8Array, m: number, dstEP: Uint8Array): void {
  const mep = MOVE_CUBES[m].ep;
  for (let i = 0; i < 12; i++) dstEP[i] = srcEP[mep[i]];
}

export function buildTables(): SolverTables {
  const d4h = extractD4hAction();

  // 1. Twist move & conj
  const twistMove = new Uint16Array(N_TWIST * 18);
  const twistConj = new Uint16Array(N_TWIST * 16);
  {
    const c = solvedCube();
    const tmp = solvedCube();
    for (let t = 0; t < N_TWIST; t++) {
      setTwist(c, t);
      for (let m = 0; m < 18; m++) {
        const mc = MOVE_CUBES[m];
        for (let i = 0; i < 8; i++) tmp.co[i] = (c.co[mc.cp[i]] + mc.co[i]) % 3;
        twistMove[t * 18 + m] = getTwist(tmp);
      }
      for (let s = 0; s < 16; s++) {
        const cBase = s * 8;
        const neg = d4h.cNeg[s];
        for (let i = 0; i < 8; i++) {
          const o = c.co[i];
          tmp.co[d4h.cSlot[cBase + i]] = neg ? (o === 0 ? 0 : 3 - o) : o;
        }
        twistConj[t * 16 + s] = getTwist(tmp);
      }
    }
  }

  // 2. Flip move
  const flipMove = new Uint16Array(N_FLIP * 18);
  {
    const c = solvedCube();
    const tmp = solvedCube();
    for (let fl = 0; fl < N_FLIP; fl++) {
      setFlip(c, fl);
      for (let m = 0; m < 18; m++) {
        const mc = MOVE_CUBES[m];
        for (let i = 0; i < 12; i++) tmp.eo[i] = (c.eo[mc.ep[i]] + mc.eo[i]) & 1;
        flipMove[fl * 18 + m] = getFlip(tmp);
      }
    }
  }

  // 3. Slice move (495 * 18)
  const sliceMove = new Uint16Array(N_SLICE * 18);
  {
    const c = solvedCube();
    const tmp = solvedCube();
    for (let sl = 0; sl < N_SLICE; sl++) {
      setSlice(c, sl);
      for (let m = 0; m < 18; m++) {
        applyMoveEdgesInPlace(c.ep, m, tmp.ep);
        sliceMove[sl * 18 + m] = getSlice(tmp);
      }
    }
  }

  // 4. 4-edge sorted move tables (slice4, u4, d4)
  const slice4Move = new Uint16Array(N_SLICE4 * 18);
  const u4Move = new Uint16Array(N_SLICE4 * 18);
  const d4Move = new Uint16Array(N_SLICE4 * 18);
  {
    const c = solvedCube();
    const tmp = solvedCube();
    for (let idx = 0; idx < N_SLICE4; idx++) {
      setEdge4Sorted(c, 8, true, idx);
      for (let m = 0; m < 18; m++) {
        applyMoveEdgesInPlace(c.ep, m, tmp.ep);
        slice4Move[idx * 18 + m] = getEdge4Sorted(tmp, 8, true);
      }
      setEdge4Sorted(c, 0, false, idx);
      for (let m = 0; m < 18; m++) {
        applyMoveEdgesInPlace(c.ep, m, tmp.ep);
        u4Move[idx * 18 + m] = getEdge4Sorted(tmp, 0, false);
      }
      setEdge4Sorted(c, 4, false, idx);
      for (let m = 0; m < 18; m++) {
        applyMoveEdgesInPlace(c.ep, m, tmp.ep);
        d4Move[idx * 18 + m] = getEdge4Sorted(tmp, 4, false);
      }
    }
  }

  // 5. mergeUD[1680 * 24] -> udEdge (0..40319)
  const mergeUD = new Uint16Array(1680 * 24);
  {
    const cU = solvedCube();
    const cD = solvedCube();
    const ep8 = new Uint8Array(8);
    // Decode each d4Perm (0..23) into 4 values in {4,5,6,7}
    const dPerms: Uint8Array[] = [];
    for (let dp = 0; dp < 24; dp++) {
      // comb=0 puts edges 4..7 in slots 0..3 with permutation dp
      setEdge4Sorted(cD, 4, false, dp);
      dPerms.push(new Uint8Array([cD.ep[0], cD.ep[1], cD.ep[2], cD.ep[3]]));
    }
    for (let u4 = 0; u4 < 1680; u4++) {
      setEdge4Sorted(cU, 0, false, u4);
      for (let dp = 0; dp < 24; dp++) {
        const dArr = dPerms[dp];
        let di = 0;
        for (let i = 0; i < 8; i++) {
          const e = cU.ep[i];
          ep8[i] = e < 4 ? e : dArr[di++];
        }
        mergeUD[u4 * 24 + dp] = encodePerm8(ep8);
      }
    }
  }

  // 6. cpMove (40320 * 18), cpMoveP2 (40320 * 10), udEdgeMoveP2 (40320 * 10), mPermMoveP2 (24 * 10)
  const cpMove = new Uint16Array(N_PERM8 * 18);
  const cpMoveP2 = new Uint16Array(N_PERM8 * 10);
  const udEdgeMoveP2 = new Uint16Array(N_PERM8 * 10);
  const mPermMoveP2 = new Uint8Array(N_MPERM * 10);
  const cCombOfCP = new Uint8Array(N_PERM8);
  const eCombOfUD = new Uint8Array(N_PERM8);
  {
    const perm = new Uint8Array(8);
    const dst = new Uint8Array(8);
    for (let i = 0; i < N_PERM8; i++) {
      decodePerm8(i, perm);
      const comb = getComb4of8(perm);
      cCombOfCP[i] = comb;
      eCombOfUD[i] = comb;
      const base18 = i * 18;
      for (let m = 0; m < 18; m++) {
        const mcp = MOVE_CUBES[m].cp;
        for (let k = 0; k < 8; k++) dst[k] = perm[mcp[k]];
        cpMove[base18 + m] = encodePerm8(dst);
      }
      const base10 = i * 10;
      for (let p2 = 0; p2 < 10; p2++) {
        const m = P2_MOVES[p2];
        cpMoveP2[base10 + p2] = cpMove[base18 + m];
        const mep = MOVE_CUBES[m].ep;
        for (let k = 0; k < 8; k++) dst[k] = perm[mep[k]];
        udEdgeMoveP2[base10 + p2] = encodePerm8(dst);
      }
    }
    const c = solvedCube();
    const tmp = solvedCube();
    for (let mp = 0; mp < N_MPERM; mp++) {
      setMPerm(c, mp);
      for (let p2 = 0; p2 < 10; p2++) {
        applyMoveEdgesInPlace(c.ep, P2_MOVES[p2], tmp.ep);
        mPermMoveP2[mp * 10 + p2] = getMPerm(tmp);
      }
    }
  }

  // 7. FlipSlice D_4h symmetry classes (64,430 classes)
  // flipSliceToSym[raw] = (fsClass << 4) | s  where phi_s(raw) = rep(fsClass)
  const flipSliceToSym = new Int32Array(N_FLIPSLICE).fill(-1);
  const flipSliceRep = new Int32Array(N_FLIPSLICE_SYM);
  const flipSliceSelfSym = new Uint16Array(N_FLIPSLICE_SYM);
  {
    // Precompute sliceConj[495 * 16] and edge-slot-based flip conjugation
    // Wait: notice that for D_4h, eSlotFlip[s*12 + i] only depends on whether slot i >= 8 and edge cubie j >= 8!
    // Since slice tells us EXACTLY which 4 slots hold edges 8..11, for any (slice, flip) we can conjugate in O(12)!
    const c = solvedCube();
    const tmp = solvedCube();
    // Precompute sliceConj[495 * 16] and flipMaskForSlice[495 * 16] (11-bit mask of which eo bits flip under s for a given slice!)
    const sliceConj = new Uint16Array(N_SLICE * 16);
    const flipPermSlot = new Uint8Array(16 * 12); // inverse of eSlot for fast gathering
    for (let s = 0; s < 16; s++) {
      for (let i = 0; i < 12; i++) flipPermSlot[s * 12 + d4h.eSlot[s * 12 + i]] = i;
    }
    // Wait: let's just do direct fast loop over slice (495) and flip (2048)!
    // Even better: for each slice (495) and s (16), compute:
    //   newSlice = sliceConj[sl * 16 + s]
    //   flipXor  = XOR mask on newFlip caused by eSlotFlip (depends ONLY on slice and s!)
    // And flipPerm[fl * 16 + s] = permutation of eo bits under eSlot (depends ONLY on flip and s!)
    const flipPerm = new Uint16Array(N_FLIP * 16);
    for (let fl = 0; fl < N_FLIP; fl++) {
      setFlip(c, fl);
      for (let s = 0; s < 16; s++) {
        const eBase = s * 12;
        for (let i = 0; i < 12; i++) tmp.eo[d4h.eSlot[eBase + i]] = c.eo[i];
        flipPerm[fl * 16 + s] = getFlip(tmp);
      }
    }
    const flipXor = new Uint16Array(N_SLICE * 16);
    for (let sl = 0; sl < N_SLICE; sl++) {
      setSlice(c, sl);
      c.eo.fill(0);
      for (let s = 0; s < 16; s++) {
        const eBase = s * 12;
        for (let i = 0; i < 12; i++) {
          const ni = d4h.eSlot[eBase + i];
          const j = c.ep[i];
          tmp.ep[ni] = d4h.eSlot[eBase + j];
          tmp.eo[ni] = d4h.eSlotFlip[eBase + i] ^ d4h.eSlotFlip[eBase + j];
        }
        sliceConj[sl * 16 + s] = getSlice(tmp);
        flipXor[sl * 16 + s] = getFlip(tmp);
      }
    }

    let classCount = 0;
    for (let raw = 0; raw < N_FLIPSLICE; raw++) {
      if (flipSliceToSym[raw] !== -1) continue;
      const sl = raw >>> 11;
      const fl = raw & 2047;
      const cid = classCount++;
      flipSliceRep[cid] = raw;
      let selfMask = 0;
      const slBase = sl * 16;
      const flBase = fl * 16;
      for (let s = 0; s < 16; s++) {
        // phi_s(rep) = conjRaw => phi_{inv(s)}(conjRaw) = rep!
        const cSl = sliceConj[slBase + s];
        const cFl = flipPerm[flBase + s] ^ flipXor[slBase + s];
        const conjRaw = (cSl << 11) | cFl;
        if (conjRaw === raw) {
          selfMask |= 1 << s;
        }
        if (flipSliceToSym[conjRaw] === -1) {
          flipSliceToSym[conjRaw] = (cid << 4) | symInv[s];
        }
      }
      flipSliceSelfSym[cid] = selfMask;
    }
    if (classCount !== N_FLIPSLICE_SYM) {
      throw new Error(`Expected ${N_FLIPSLICE_SYM} flipSlice classes, got ${classCount}`);
    }
  }

  // flipSliceSymMove[cid * 18 + m] = flipSliceToSym[move(rep(cid), m)]
  const flipSliceSymMove = new Int32Array(N_FLIPSLICE_SYM * 18);
  for (let cid = 0; cid < N_FLIPSLICE_SYM; cid++) {
    const raw = flipSliceRep[cid];
    const slBase = (raw >>> 11) * 18;
    const flBase = (raw & 2047) * 18;
    const dstBase = cid * 18;
    for (let m = 0; m < 18; m++) {
      const nSl = sliceMove[slBase + m];
      const nFl = flipMove[flBase + m];
      flipSliceSymMove[dstBase + m] = flipSliceToSym[(nSl << 11) | nFl];
    }
  }

  // 8. Corner & UD-Edge D_4h symmetry classes (2,768 classes each) + combConj
  const cpToSym = new Uint16Array(N_PERM8).fill(0xffff);
  const cpRep = new Uint16Array(N_PERM8_SYM);
  const cpSelfSym = new Uint16Array(N_PERM8_SYM);
  const udToSym = new Uint16Array(N_PERM8).fill(0xffff);
  const udRep = new Uint16Array(N_PERM8_SYM);
  const udSelfSym = new Uint16Array(N_PERM8_SYM);
  const cCombConj = new Uint8Array(N_COMB * 16);
  const eCombConj = new Uint8Array(N_COMB * 16);
  {
    const perm = new Uint8Array(8);
    const dst = new Uint8Array(8);
    let cpClasses = 0;
    let udClasses = 0;
    const seenCComb = new Uint8Array(N_COMB);
    const seenEComb = new Uint8Array(N_COMB);

    for (let i = 0; i < N_PERM8; i++) {
      const needCP = cpToSym[i] === 0xffff;
      const needUD = udToSym[i] === 0xffff;
      const cc = cCombOfCP[i];
      const needCComb = !seenCComb[cc];
      const needEComb = !seenEComb[cc];
      if (!needCP && !needUD && !needCComb && !needEComb) continue;
      decodePerm8(i, perm);

      if (needCComb) {
        seenCComb[cc] = 1;
        for (let s = 0; s < 16; s++) {
          const cBase = s * 8;
          for (let k = 0; k < 8; k++) dst[d4h.cSlot[cBase + k]] = d4h.cSlot[cBase + perm[k]];
          cCombConj[cc * 16 + s] = getComb4of8(dst);
        }
      }
      if (needEComb) {
        seenEComb[cc] = 1;
        for (let s = 0; s < 16; s++) {
          const eBase = s * 12;
          for (let k = 0; k < 8; k++) dst[d4h.eSlot[eBase + k]] = d4h.eSlot[eBase + perm[k]];
          eCombConj[cc * 16 + s] = getComb4of8(dst);
        }
      }

      if (needCP) {
        const cid = cpClasses++;
        cpRep[cid] = i;
        let mask = 0;
        for (let s = 0; s < 16; s++) {
          const cBase = s * 8;
          for (let k = 0; k < 8; k++) dst[d4h.cSlot[cBase + k]] = d4h.cSlot[cBase + perm[k]];
          const conj = encodePerm8(dst);
          if (conj === i) mask |= 1 << s;
          if (cpToSym[conj] === 0xffff) cpToSym[conj] = (cid << 4) | symInv[s];
        }
        cpSelfSym[cid] = mask;
      }

      if (needUD) {
        const cid = udClasses++;
        udRep[cid] = i;
        let mask = 0;
        for (let s = 0; s < 16; s++) {
          const eBase = s * 12;
          for (let k = 0; k < 8; k++) dst[d4h.eSlot[eBase + k]] = d4h.eSlot[eBase + perm[k]];
          const conj = encodePerm8(dst);
          if (conj === i) mask |= 1 << s;
          if (udToSym[conj] === 0xffff) udToSym[conj] = (cid << 4) | symInv[s];
        }
        udSelfSym[cid] = mask;
      }
    }
    if (cpClasses !== N_PERM8_SYM || udClasses !== N_PERM8_SYM) {
      throw new Error(`Expected ${N_PERM8_SYM} perm8 classes, got cp=${cpClasses}, ud=${udClasses}`);
    }
  }

  // 9. Build EXACT 140.9M Phase 1 Pruning Table, extract 63 KiB fsMinDist, and pack to 2-bit mod-3 (33.6 MiB!)
  const { prun2: phase1Prun2, fsMinDist } = buildAndPackPhase1(
    flipSliceSymMove,
    flipSliceSelfSym,
    twistMove,
    twistConj,
  );

  // 10. Build EXACT 8-Corner PDB (2768 * 2187 = 6,053,616 entries, 5.77 MiB)
  const cpSymMove = new Uint16Array(N_PERM8_SYM * 18);
  for (let cid = 0; cid < N_PERM8_SYM; cid++) {
    const base = cpRep[cid] * 18;
    const dst = cid * 18;
    for (let m = 0; m < 18; m++) {
      cpSymMove[dst + m] = cpToSym[cpMove[base + m]];
    }
  }
  const cornerPrun = buildCornerPrun(cpSymMove, cpSelfSym, twistMove, twistConj);

  // 11. Build 40 KiB L1/L2 pre-pruning table for corner permutation (< 2 ms)
  const cpMin = build1DMinDist(N_PERM8, cpMove);

  // 12. Build Phase 2 Pruning Tables
  const cpMPrun = buildPhase2PermMPrun(cpMoveP2, mPermMoveP2);
  const udMPrun = buildPhase2PermMPrun(udEdgeMoveP2, mPermMoveP2);
  const cCombUdPrun = buildPhase2CombSymPrun(udRep, udToSym, udSelfSym, udEdgeMoveP2, cCombOfCP, cpMoveP2, cCombConj);
  const eCombCpPrun = buildPhase2CombSymPrun(cpRep, cpToSym, cpSelfSym, cpMoveP2, eCombOfUD, udEdgeMoveP2, eCombConj);

  return {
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
    flipSliceSymMove,
    flipSliceSelfSym,
    cpToSym,
    cpSelfSym,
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
  };
}

function build1DMinDist(n: number, moveTable: Uint16Array): Uint8Array {
  const dist = new Uint8Array(n).fill(255);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  dist[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const u = queue[head++];
    const nd = dist[u] + 1;
    const base = u * 18;
    for (let m = 0; m < 18; m++) {
      const v = moveTable[base + m];
      if (dist[v] === 255) {
        dist[v] = nd;
        queue[tail++] = v;
      }
    }
  }
  return dist;
}

function buildPhase1Prun(
  fsSymMove: Int32Array,
  fsSelfSym: Uint16Array,
  twistMove: Uint16Array,
  twistConj: Uint16Array,
): Uint8Array {
  const prun = new Uint8Array(N_FLIPSLICE_SYM * N_TWIST);
  prun.fill(15);
  prun[0] = 0;

  // Pre-compose twistMoveConj[(m * 16 + delta) * 2187 + tw] = twistConj[twistMove[tw * 18 + m] * 16 + delta]
  const tmc = new Uint16Array(18 * 16 * N_TWIST);
  for (let m = 0; m < 18; m++) {
    for (let delta = 0; delta < 16; delta++) {
      const dst = (m * 16 + delta) * N_TWIST;
      for (let tw = 0; tw < N_TWIST; tw++) {
        tmc[dst + tw] = twistConj[twistMove[tw * 18 + m] * 16 + delta];
      }
    }
  }
  const twistConjT = new Uint16Array(16 * N_TWIST);
  for (let s = 0; s < 16; s++) {
    const sBase = s * N_TWIST;
    for (let tw = 0; tw < N_TWIST; tw++) twistConjT[sBase + tw] = twistConj[tw * 16 + s];
  }

  const twList = new Uint16Array(N_TWIST);
  const selfSymLists: (Uint8Array | null)[] = new Array(N_FLIPSLICE_SYM).fill(null);
  for (let cid = 0; cid < N_FLIPSLICE_SYM; cid++) {
    const mask = fsSelfSym[cid];
    if (mask !== 1) {
      const syms: number[] = [];
      for (let s = 1; s < 16; s++) if (mask & (1 << s)) syms.push(s);
      selfSymLists[cid] = new Uint8Array(syms);
    }
  }

  // Forward BFS for depth 0..8
  let active = new Uint8Array(N_FLIPSLICE_SYM);
  let nextActive = new Uint8Array(N_FLIPSLICE_SYM);
  active[0] = 1;

  for (let depth = 0; depth <= 8; depth++) {
    const nextDepth = depth + 1;
    const useActive = depth <= 5;
    if (depth <= 4) nextActive.fill(0);
    for (let cid = 0; cid < N_FLIPSLICE_SYM; cid++) {
      if (useActive && active[cid] === 0) continue;
      const rowBase = cid * N_TWIST;
      let count = 0;
      for (let tw = 0; tw < N_TWIST; tw++) {
        if (prun[rowBase + tw] === depth) twList[count++] = tw;
      }
      if (count === 0) continue;

      const fsmBase = cid * 18;
      for (let m = 0; m < 18; m++) {
        const nextFS = fsSymMove[fsmBase + m];
        const nCid = nextFS >>> 4;
        const delta = nextFS & 15;
        const nRowBase = nCid * N_TWIST;
        const tmcBase = (m * 16 + delta) * N_TWIST;
        const syms = selfSymLists[nCid];
        let touched = false;

        if (syms === null) {
          for (let k = 0; k < count; k++) {
            const idx = nRowBase + tmc[tmcBase + twList[k]];
            if (prun[idx] === 15) {
              prun[idx] = nextDepth;
              touched = true;
            }
          }
        } else {
          const nSyms = syms.length;
          for (let k = 0; k < count; k++) {
            const nTw = tmc[tmcBase + twList[k]];
            const idx = nRowBase + nTw;
            if (prun[idx] === 15) {
              prun[idx] = nextDepth;
              touched = true;
              for (let si = 0; si < nSyms; si++) {
                const sIdx = nRowBase + twistConjT[syms[si] * N_TWIST + nTw];
                if (prun[sIdx] === 15) prun[sIdx] = nextDepth;
              }
            }
          }
        }
        if (touched && depth <= 4) nextActive[nCid] = 1;
      }
    }
    if (depth <= 4) {
      const sw = active;
      active = nextActive;
      nextActive = sw;
    }
  }

  // Backward BFS for depth 9..12
  const rowHasRem = new Uint8Array(N_FLIPSLICE_SYM).fill(1);
  for (let depth = 9; depth <= 11; depth++) {
    const nextDepth = depth + 1;
    let remainingAfter = 0;
    for (let cid = 0; cid < N_FLIPSLICE_SYM; cid++) {
      if (rowHasRem[cid] === 0) continue;
      const rowBase = cid * N_TWIST;
      let count = 0;
      for (let tw = 0; tw < N_TWIST; tw++) {
        if (prun[rowBase + tw] === 15) twList[count++] = tw;
      }
      if (count === 0) {
        rowHasRem[cid] = 0;
        continue;
      }

      const fsmBase = cid * 18;
      for (let m = 0; m < 18 && count > 0; m++) {
        const nextFS = fsSymMove[fsmBase + m];
        const nCid = nextFS >>> 4;
        const delta = nextFS & 15;
        const nRowBase = nCid * N_TWIST;
        const tmcBase = (m * 16 + delta) * N_TWIST;

        for (let k = 0; k < count; ) {
          const tw = twList[k];
          if (prun[nRowBase + tmc[tmcBase + tw]] === depth) {
            prun[rowBase + tw] = nextDepth;
            twList[k] = twList[--count];
          } else {
            k++;
          }
        }
      }
      if (count === 0) rowHasRem[cid] = 0;
      remainingAfter += count;
    }
    if (remainingAfter === 0) break;
  }

  return prun;
}

function buildCornerPrun(
  cpSymMove: Uint16Array,
  cpSelfSym: Uint16Array,
  twistMove: Uint16Array,
  twistConj: Uint16Array,
): Uint8Array {
  const prun = new Uint8Array(N_PERM8_SYM * N_TWIST);
  prun.fill(255);
  prun[0] = 0;

  const twistMoveT = new Uint16Array(18 * N_TWIST);
  for (let m = 0; m < 18; m++) {
    const mBase = m * N_TWIST;
    for (let tw = 0; tw < N_TWIST; tw++) twistMoveT[mBase + tw] = twistMove[tw * 18 + m];
  }
  const twistConjT = new Uint16Array(16 * N_TWIST);
  for (let s = 0; s < 16; s++) {
    const sBase = s * N_TWIST;
    for (let tw = 0; tw < N_TWIST; tw++) twistConjT[sBase + tw] = twistConj[tw * 16 + s];
  }

  const selfSymLists: (Uint8Array | null)[] = new Array(N_PERM8_SYM).fill(null);
  for (let cid = 0; cid < N_PERM8_SYM; cid++) {
    const mask = cpSelfSym[cid];
    if (mask !== 1) {
      const syms: number[] = [];
      for (let s = 1; s < 16; s++) if (mask & (1 << s)) syms.push(s);
      selfSymLists[cid] = new Uint8Array(syms);
    }
  }

  const twList = new Uint16Array(N_TWIST);
  // Forward BFS for depth 0..7
  for (let depth = 0; depth <= 7; depth++) {
    const nextDepth = depth + 1;
    for (let cid = 0; cid < N_PERM8_SYM; cid++) {
      const rowBase = cid * N_TWIST;
      let count = 0;
      for (let tw = 0; tw < N_TWIST; tw++) {
        if (prun[rowBase + tw] === depth) twList[count++] = tw;
      }
      if (count === 0) continue;
      const cmBase = cid * 18;
      for (let m = 0; m < 18; m++) {
        const nextCP = cpSymMove[cmBase + m];
        const nCid = nextCP >>> 4;
        const delta = nextCP & 15;
        const nRowBase = nCid * N_TWIST;
        const tmBase = m * N_TWIST;
        const tcBase = delta * N_TWIST;
        const syms = selfSymLists[nCid];
        if (syms === null) {
          for (let k = 0; k < count; k++) {
            const nTw = twistConjT[tcBase + twistMoveT[tmBase + twList[k]]];
            if (prun[nRowBase + nTw] === 255) prun[nRowBase + nTw] = nextDepth;
          }
        } else {
          const nSyms = syms.length;
          for (let k = 0; k < count; k++) {
            const nTw = twistConjT[tcBase + twistMoveT[tmBase + twList[k]]];
            if (prun[nRowBase + nTw] === 255) {
              prun[nRowBase + nTw] = nextDepth;
              for (let si = 0; si < nSyms; si++) {
                const sTw = twistConjT[syms[si] * N_TWIST + nTw];
                if (prun[nRowBase + sTw] === 255) prun[nRowBase + sTw] = nextDepth;
              }
            }
          }
        }
      }
    }
  }

  // Backward BFS for depth 8..11
  for (let depth = 8; depth <= 11; depth++) {
    const nextDepth = depth + 1;
    let remaining = 0;
    for (let cid = 0; cid < N_PERM8_SYM; cid++) {
      const rowBase = cid * N_TWIST;
      let count = 0;
      for (let tw = 0; tw < N_TWIST; tw++) {
        if (prun[rowBase + tw] === 255) twList[count++] = tw;
      }
      if (count === 0) continue;
      const cmBase = cid * 18;
      for (let m = 0; m < 18 && count > 0; m++) {
        const nextCP = cpSymMove[cmBase + m];
        const nCid = nextCP >>> 4;
        const delta = nextCP & 15;
        const nRowBase = nCid * N_TWIST;
        const tmBase = m * N_TWIST;
        const tcBase = delta * N_TWIST;
        for (let k = 0; k < count; ) {
          const tw = twList[k];
          const nTw = twistConjT[tcBase + twistMoveT[tmBase + tw]];
          if (prun[nRowBase + nTw] === depth) {
            prun[rowBase + tw] = nextDepth;
            twList[k] = twList[--count];
          } else {
            k++;
          }
        }
      }
      remaining += count;
    }
    if (remaining === 0) break;
  }

  return prun;
}

function buildPhase2PermMPrun(permMoveP2: Uint16Array, mMoveP2: Uint8Array): Uint8Array {
  const total = N_PERM8 * N_MPERM;
  const prun = new Uint8Array(total);
  prun.fill(255);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  prun[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const state = queue[head++];
    const d = prun[state] + 1;
    const mp = state % N_MPERM;
    const perm = (state / N_MPERM) | 0;
    const pBase = perm * 10;
    const mBase = mp * 10;
    for (let p2 = 0; p2 < 10; p2++) {
      const nState = permMoveP2[pBase + p2] * N_MPERM + mMoveP2[mBase + p2];
      if (prun[nState] === 255) {
        prun[nState] = d;
        queue[tail++] = nState;
      }
    }
  }
  return prun;
}

function buildPhase2CombSymPrun(
  permRep: Uint16Array,
  permToSym: Uint16Array,
  permSelfSym: Uint16Array,
  permMoveP2: Uint16Array,
  combOfOther: Uint8Array,
  otherMoveP2: Uint16Array,
  combConj: Uint8Array,
): Uint8Array {
  // Build combMoveP2[70 * 10] from combOfOther and otherMoveP2
  const combMoveP2 = new Uint8Array(N_COMB * 10);
  const seenComb = new Uint8Array(N_COMB);
  for (let i = 0; i < N_PERM8; i++) {
    const c = combOfOther[i];
    if (seenComb[c]) continue;
    seenComb[c] = 1;
    const base = i * 10;
    const dst = c * 10;
    for (let p2 = 0; p2 < 10; p2++) {
      combMoveP2[dst + p2] = combOfOther[otherMoveP2[base + p2]];
    }
  }

  // permSymMoveP2[2768 * 10]
  const permSymMoveP2 = new Uint16Array(N_PERM8_SYM * 10);
  for (let cid = 0; cid < N_PERM8_SYM; cid++) {
    const base = permRep[cid] * 10;
    const dst = cid * 10;
    for (let p2 = 0; p2 < 10; p2++) {
      permSymMoveP2[dst + p2] = permToSym[permMoveP2[base + p2]];
    }
  }

  const total = N_PERM8_SYM * N_COMB;
  const prun = new Uint8Array(total);
  prun.fill(255);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  prun[0] = 0;
  queue[tail++] = 0;

  while (head < tail) {
    const state = queue[head++];
    const d = prun[state] + 1;
    const comb = state % N_COMB;
    const cid = (state / N_COMB) | 0;
    const pBase = cid * 10;
    const cBase = comb * 10;
    for (let p2 = 0; p2 < 10; p2++) {
      const nextP = permSymMoveP2[pBase + p2];
      const nCid = nextP >>> 4;
      const delta = nextP & 15;
      const nComb = combConj[combMoveP2[cBase + p2] * 16 + delta];
      const nState = nCid * N_COMB + nComb;
      if (prun[nState] === 255) {
        prun[nState] = d;
        queue[tail++] = nState;
        const mask = permSelfSym[nCid];
        if (mask !== 1) {
          for (let s = 1; s < 16; s++) {
            if (mask & (1 << s)) {
              const sState = nCid * N_COMB + combConj[nComb * 16 + s];
              if (prun[sState] === 255) {
                prun[sState] = d;
                queue[tail++] = sState;
              }
            }
          }
        }
      }
    }
  }
  return prun;
}

/** Precomputed exact next distance NEXT_H[(oldH << 2) | newMod3] for 2-bit mod-3 Phase 1 table. */
export const NEXT_H3 = new Uint8Array(16 * 4);
for (let h = 0; h < 16; h++) {
  const m = h % 3;
  NEXT_H3[(h << 2) | m] = h;
  NEXT_H3[(h << 2) | ((m + 1) % 3)] = h + 1;
  NEXT_H3[(h << 2) | ((m + 2) % 3)] = h > 0 ? h - 1 : 0;
}

function buildAndPackPhase1(
  fsSymMove: Int32Array,
  fsSelfSym: Uint16Array,
  twistMove: Uint16Array,
  twistConj: Uint16Array,
): { prun2: Uint32Array; fsMinDist: Uint8Array } {
  const raw = buildPhase1Prun(fsSymMove, fsSelfSym, twistMove, twistConj);
  // Exact min distance per flipSlice class via 3 ms BFS on flipSliceSymMove
  const fsMinDist = new Uint8Array(N_FLIPSLICE_SYM).fill(255);
  const q = new Int32Array(N_FLIPSLICE_SYM);
  let head = 0, tail = 0;
  fsMinDist[0] = 0;
  q[tail++] = 0;
  while (head < tail) {
    const u = q[head++];
    const nd = fsMinDist[u] + 1;
    const b = u * 18;
    for (let m = 0; m < 18; m++) {
      const v = fsSymMove[b + m] >>> 4;
      if (fsMinDist[v] === 255) {
        fsMinDist[v] = nd;
        q[tail++] = v;
      }
    }
  }
  const prun2 = packPhase1Mod3(raw);
  return { prun2, fsMinDist };
}

function packPhase1Mod3(raw: Uint8Array): Uint32Array {
  const n = raw.length;
  const words = (n + 15) >>> 4;
  const out = new Uint32Array(words);
  const full = n >>> 4;
  for (let w = 0; w < full; w++) {
    const i = w << 4;
    out[w] =
      (raw[i] % 3) |
      ((raw[i + 1] % 3) << 2) |
      ((raw[i + 2] % 3) << 4) |
      ((raw[i + 3] % 3) << 6) |
      ((raw[i + 4] % 3) << 8) |
      ((raw[i + 5] % 3) << 10) |
      ((raw[i + 6] % 3) << 12) |
      ((raw[i + 7] % 3) << 14) |
      ((raw[i + 8] % 3) << 16) |
      ((raw[i + 9] % 3) << 18) |
      ((raw[i + 10] % 3) << 20) |
      ((raw[i + 11] % 3) << 22) |
      ((raw[i + 12] % 3) << 24) |
      ((raw[i + 13] % 3) << 26) |
      ((raw[i + 14] % 3) << 28) |
      ((raw[i + 15] % 3) << 30);
  }
  for (let i = full << 4; i < n; i++) {
    out[i >>> 4] |= (raw[i] % 3) << ((i & 15) << 1);
  }
  return out;
}

/** Exact Phase 1 distance (0..12) from 2-bit mod-3 table via greedy descent (used only at search roots). */
export function getPhase1Exact(T: SolverTables, tw: number, fl: number, sl: number): number {
  const { phase1Prun2, flipSliceToSym, twistConj, twistMove, flipMove, sliceMove } = T;
  let ctw = tw, cfl = fl, csl = sl;
  let dist = 0;
  while (ctw !== 0 || cfl !== 0 || csl !== 0) {
    const fs = flipSliceToSym[(csl << 11) | cfl];
    const idx = (fs >>> 4) * N_TWIST + twistConj[ctw * 16 + (fs & 15)];
    const curMod = (phase1Prun2[idx >>> 4] >>> ((idx & 15) << 1)) & 3;
    const targetMod = (curMod + 2) % 3;
    const slB = csl * 18, flB = cfl * 18, twB = ctw * 18;
    let stepped = false;
    for (let m = 0; m < 18; m++) {
      const nsl = sliceMove[slB + m];
      const nfl = flipMove[flB + m];
      const ntw = twistMove[twB + m];
      const nfs = flipSliceToSym[(nsl << 11) | nfl];
      const nIdx = (nfs >>> 4) * N_TWIST + twistConj[ntw * 16 + (nfs & 15)];
      if (((phase1Prun2[nIdx >>> 4] >>> ((nIdx & 15) << 1)) & 3) === targetMod) {
        csl = nsl; cfl = nfl; ctw = ntw;
        dist++;
        stepped = true;
        break;
      }
    }
    if (!stepped) throw new Error('getPhase1Exact greedy descent failed');
  }
  return dist;
}
