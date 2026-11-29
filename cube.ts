// 3x3x3 Rubik's Cube cubie model, coordinate encoders, and O_h (48-element) symmetry group.

export const FACES = 'URFDLB';

// Corners: 0:URF, 1:UFL, 2:ULB, 3:UBR, 4:DFR, 5:DLF, 6:DBL, 7:DRB
// Edges:   0:UR, 1:UF, 2:UL, 3:UB, 4:DR, 5:DF, 6:DL, 7:DB, 8:FR, 9:FL, 10:BL, 11:BR
const f = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;

const CORNER_FACELET: readonly (readonly [number, number, number])[] = [
  [f('U', 9), f('R', 1), f('F', 3)],
  [f('U', 7), f('F', 1), f('L', 3)],
  [f('U', 1), f('L', 1), f('B', 3)],
  [f('U', 3), f('B', 1), f('R', 3)],
  [f('D', 3), f('F', 9), f('R', 7)],
  [f('D', 1), f('L', 9), f('F', 7)],
  [f('D', 7), f('B', 9), f('L', 7)],
  [f('D', 9), f('R', 9), f('B', 7)],
];

const EDGE_FACELET: readonly (readonly [number, number])[] = [
  [f('U', 6), f('R', 2)],
  [f('U', 8), f('F', 2)],
  [f('U', 4), f('L', 2)],
  [f('U', 2), f('B', 2)],
  [f('D', 6), f('R', 8)],
  [f('D', 2), f('F', 8)],
  [f('D', 4), f('L', 8)],
  [f('D', 8), f('B', 8)],
  [f('F', 6), f('R', 4)],
  [f('F', 4), f('L', 6)],
  [f('B', 6), f('L', 4)],
  [f('B', 4), f('R', 6)],
];

const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'] as const;
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'] as const;

export interface CubieState {
  cp: Uint8Array;
  co: Uint8Array;
  ep: Uint8Array;
  eo: Uint8Array;
}

// Six basic clockwise quarter turns: U, R, F, D, L, B.
const BASIC_DATA = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

export function solvedCube(): CubieState {
  return {
    cp: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]),
    co: new Uint8Array(8),
    ep: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
    eo: new Uint8Array(12),
  };
}

export function cloneCube(c: CubieState): CubieState {
  return {
    cp: c.cp.slice(),
    co: c.co.slice(),
    ep: c.ep.slice(),
    eo: c.eo.slice(),
  };
}

export function multiplyCube(a: CubieState, b: CubieState): CubieState {
  const cp = new Uint8Array(8);
  const co = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    const from = b.cp[i];
    cp[i] = a.cp[from];
    co[i] = (a.co[from] + b.co[i]) % 3;
  }
  const ep = new Uint8Array(12);
  const eo = new Uint8Array(12);
  for (let i = 0; i < 12; i++) {
    const from = b.ep[i];
    ep[i] = a.ep[from];
    eo[i] = (a.eo[from] + b.eo[i]) & 1;
  }
  return { cp, co, ep, eo };
}

export function inverseCube(a: CubieState): CubieState {
  const cp = new Uint8Array(8);
  const co = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    const j = a.cp[i];
    cp[j] = i;
    co[j] = (3 - a.co[i]) % 3;
  }
  const ep = new Uint8Array(12);
  const eo = new Uint8Array(12);
  for (let i = 0; i < 12; i++) {
    const j = a.ep[i];
    ep[j] = i;
    eo[j] = a.eo[i];
  }
  return { cp, co, ep, eo };
}

export function isSolved(c: CubieState): boolean {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

export function cubesEqual(a: CubieState, b: CubieState): boolean {
  for (let i = 0; i < 8; i++) if (a.cp[i] !== b.cp[i] || a.co[i] !== b.co[i]) return false;
  for (let i = 0; i < 12; i++) if (a.ep[i] !== b.ep[i] || a.eo[i] !== b.eo[i]) return false;
  return true;
}

// All 18 face turns: 0..17 (face * 3 + power: 0=cw, 1=half, 2=ccw)
export const MOVE_CUBES: CubieState[] = [];
for (let face = 0; face < 6; face++) {
  const q: CubieState = {
    cp: new Uint8Array(BASIC_DATA[face].cp),
    co: new Uint8Array(BASIC_DATA[face].co),
    ep: new Uint8Array(BASIC_DATA[face].ep),
    eo: new Uint8Array(BASIC_DATA[face].eo),
  };
  const h = multiplyCube(q, q);
  const ccw = multiplyCube(h, q);
  MOVE_CUBES.push(q, h, ccw);
}

export function applyMoves(c: CubieState, moves: readonly number[]): CubieState {
  let cur = cloneCube(c);
  for (let i = 0; i < moves.length; i++) {
    cur = multiplyCube(cur, MOVE_CUBES[moves[i]]);
  }
  return cur;
}

export const moveName = (m: number): string => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

export function inverseMove(m: number): number {
  const face = (m / 3) | 0;
  const pow = m % 3;
  return face * 3 + (2 - pow);
}

export function invertMoveList(moves: readonly number[]): number[] {
  const out = new Array<number>(moves.length);
  for (let i = 0; i < moves.length; i++) {
    out[i] = inverseMove(moves[moves.length - 1 - i]);
  }
  return out;
}

export function toFacelets(c: CubieState): string {
  const out = new Array<string>(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) {
    const cf = CORNER_FACELET[i];
    const cc = CORNER_COLOR[c.cp[i]];
    const o = c.co[i];
    for (let n = 0; n < 3; n++) out[cf[(n + o) % 3]] = cc[n];
  }
  for (let i = 0; i < 12; i++) {
    const ef = EDGE_FACELET[i];
    const ec = EDGE_COLOR[c.ep[i]];
    const o = c.eo[i];
    for (let n = 0; n < 2; n++) out[ef[(n + o) & 1]] = ec[n];
  }
  return out.join('');
}

export function fromFacelets(s: string): CubieState | null {
  if (typeof s !== 'string' || s.length !== 54) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = solvedCube();
  let seenC = 0;
  for (let i = 0; i < 8; i++) {
    const cf = CORNER_FACELET[i];
    let ori = 0;
    while (ori < 3 && s[cf[ori]] !== 'U' && s[cf[ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const c0 = s[cf[ori]];
    const c1 = s[cf[(ori + 1) % 3]];
    const c2 = s[cf[(ori + 2) % 3]];
    let j = -1;
    for (let k = 0; k < 8; k++) {
      const cc = CORNER_COLOR[k];
      if (cc[0] === c0 && cc[1] === c1 && cc[2] === c2) {
        j = k;
        break;
      }
    }
    if (j < 0 || (seenC & (1 << j))) return null;
    seenC |= 1 << j;
    c.cp[i] = j;
    c.co[i] = ori;
  }
  let seenE = 0;
  for (let i = 0; i < 12; i++) {
    const ef = EDGE_FACELET[i];
    const a = s[ef[0]];
    const b = s[ef[1]];
    let j = -1;
    let o = 0;
    for (let k = 0; k < 12; k++) {
      const ec = EDGE_COLOR[k];
      if (ec[0] === a && ec[1] === b) {
        j = k;
        o = 0;
        break;
      }
      if (ec[0] === b && ec[1] === a) {
        j = k;
        o = 1;
        break;
      }
    }
    if (j < 0 || (seenE & (1 << j))) return null;
    seenE |= 1 << j;
    c.ep[i] = j;
    c.eo[i] = o;
  }
  if (toFacelets(c) !== s) return null;
  return c;
}

// ------------------------------------------------------------------ 48-element symmetry group O_h

type Mat3 = readonly [
  number, number, number,
  number, number, number,
  number, number, number,
];

function matMul(a: Mat3, b: Mat3): Mat3 {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

function matVec(m: Mat3, v: readonly [number, number, number]): [number, number, number] {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

function matEq(a: Mat3, b: Mat3): boolean {
  for (let i = 0; i < 9; i++) if (a[i] !== b[i]) return false;
  return true;
}

const MAT_ID: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const MAT_LR2: Mat3 = [-1, 0, 0, 0, 1, 0, 0, 0, 1]; // mirror x -> -x
const MAT_U4: Mat3 = [0, 0, -1, 0, 1, 0, 1, 0, 0]; // 90 deg around Y
const MAT_F2: Mat3 = [-1, 0, 0, 0, -1, 0, 0, 0, 1]; // 180 deg around Z
const MAT_URF3: Mat3 = [0, 1, 0, 0, 0, 1, 1, 0, 0]; // 120 deg: U->R->F->U

function matPow(m: Mat3, e: number): Mat3 {
  let r = MAT_ID;
  for (let i = 0; i < e; i++) r = matMul(r, m);
  return r;
}

// 3D normal and local (right, down) basis for each face in Kociemba order U, R, F, D, L, B
const FACE_BASIS: readonly { n: [number, number, number]; right: [number, number, number]; down: [number, number, number] }[] = [
  { n: [0, 1, 0], right: [1, 0, 0], down: [0, 0, 1] },    // U
  { n: [1, 0, 0], right: [0, 0, -1], down: [0, -1, 0] },  // R
  { n: [0, 0, 1], right: [1, 0, 0], down: [0, -1, 0] },   // F
  { n: [0, -1, 0], right: [1, 0, 0], down: [0, 0, -1] },  // D
  { n: [-1, 0, 0], right: [0, 0, 1], down: [0, -1, 0] },  // L
  { n: [0, 0, -1], right: [-1, 0, 0], down: [0, -1, 0] }, // B
];

const FACELET_3D: { n: [number, number, number]; p: [number, number, number] }[] = [];
const FACELET_KEY = new Map<string, number>();
const FACE_NORMAL_KEY = new Map<string, number>();

for (let fi = 0; fi < 6; fi++) {
  const { n, right, down } = FACE_BASIS[fi];
  FACE_NORMAL_KEY.set(`${n[0]},${n[1]},${n[2]}`, fi);
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      const dr = row - 1;
      const dc = col - 1;
      const p: [number, number, number] = [
        n[0] + dc * right[0] + dr * down[0],
        n[1] + dc * right[1] + dr * down[1],
        n[2] + dc * right[2] + dr * down[2],
      ];
      const idx = fi * 9 + row * 3 + col;
      FACELET_3D.push({ n, p });
      FACELET_KEY.set(`${n[0]},${n[1]},${n[2]}|${p[0]},${p[1]},${p[2]}`, idx);
    }
  }
}

export const SYM_MATS: Mat3[] = [];
// Index: 16 * k + 8 * a + 2 * b + c (k in 0..2, a in 0..1, b in 0..3, c in 0..1)
// Indices 0..15 form the 16-element D_4h subgroup preserving the U-D axis.
for (let k = 0; k < 3; k++) {
  const mk = matPow(MAT_URF3, k);
  for (let a = 0; a < 2; a++) {
    const ma = matMul(mk, matPow(MAT_F2, a));
    for (let b = 0; b < 4; b++) {
      const mab = matMul(ma, matPow(MAT_U4, b));
      for (let c = 0; c < 2; c++) {
        SYM_MATS.push(matMul(mab, matPow(MAT_LR2, c)));
      }
    }
  }
}

export const symMult = new Uint8Array(48 * 48);
export const symInv = new Uint8Array(48);
// For each symmetry s, faceletMap[s*54 + i] is the destination facelet index of facelet i,
// and faceMap[s*6 + fi] is the destination face index of face fi.
const symFaceletMap = new Uint8Array(48 * 54);
const symFaceMap = new Uint8Array(48 * 6);

for (let s = 0; s < 48; s++) {
  const ms = SYM_MATS[s];
  for (let t = 0; t < 48; t++) {
    const prod = matMul(ms, SYM_MATS[t]);
    let idx = -1;
    for (let u = 0; u < 48; u++) {
      if (matEq(prod, SYM_MATS[u])) {
        idx = u;
        break;
      }
    }
    symMult[s * 48 + t] = idx;
    if (idx === 0) symInv[s] = t;
  }
  for (let fi = 0; fi < 6; fi++) {
    const nn = matVec(ms, FACE_BASIS[fi].n);
    symFaceMap[s * 6 + fi] = FACE_NORMAL_KEY.get(`${nn[0]},${nn[1]},${nn[2]}`)!;
  }
  for (let i = 0; i < 54; i++) {
    const { n, p } = FACELET_3D[i];
    const nn = matVec(ms, n);
    const np = matVec(ms, p);
    symFaceletMap[s * 54 + i] = FACELET_KEY.get(`${nn[0]},${nn[1]},${nn[2]}|${np[0]},${np[1]},${np[2]}`)!;
  }
}

/** Applies symmetry automorphism phi_s to a cube: phi_s(A * B) = phi_s(A) * phi_s(B). */
export function conjugateCube(c: CubieState, s: number): CubieState {
  if (s === 0) return cloneCube(c);
  const src = toFacelets(c);
  const dst = new Array<string>(54);
  const fBase = s * 54;
  const cBase = s * 6;
  for (let i = 0; i < 54; i++) {
    const colIdx = FACES.indexOf(src[i]);
    dst[symFaceletMap[fBase + i]] = FACES[symFaceMap[cBase + colIdx]];
  }
  const out = fromFacelets(dst.join(''));
  if (out === null) throw new Error(`conjugateCube failed for s=${s}`);
  return out;
}

/** symMove[s * 18 + m] = move index of phi_s(MOVE_CUBES[m]). */
export const symMove = new Uint8Array(48 * 18);
for (let s = 0; s < 48; s++) {
  for (let m = 0; m < 18; m++) {
    const cm = conjugateCube(MOVE_CUBES[m], s);
    let found = -1;
    for (let k = 0; k < 18; k++) {
      if (cubesEqual(cm, MOVE_CUBES[k])) {
        found = k;
        break;
      }
    }
    if (found < 0) throw new Error(`symMove lookup failed for s=${s}, m=${m}`);
    symMove[s * 18 + m] = found;
  }
}

// ------------------------------------------------------------------ Coordinate Encoders / Decoders

const CNK = new Int32Array(13 * 13);
for (let n = 0; n <= 12; n++) {
  CNK[n * 13 + 0] = 1;
  for (let k = 1; k <= n; k++) {
    CNK[n * 13 + k] = CNK[(n - 1) * 13 + (k - 1)] + CNK[(n - 1) * 13 + k];
  }
}
export function cnk(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  return CNK[n * 13 + k];
}

// Twist: 0..2186 (3^7)
export function getTwist(c: CubieState): number {
  let ret = 0;
  for (let i = 0; i < 7; i++) ret = ret * 3 + c.co[i];
  return ret;
}

export function setTwist(c: CubieState, twist: number): void {
  let parity = 0;
  let t = twist;
  for (let i = 6; i >= 0; i--) {
    const v = t % 3;
    c.co[i] = v;
    parity += v;
    t = (t / 3) | 0;
  }
  c.co[7] = (3 - (parity % 3)) % 3;
}

// Flip: 0..2047 (2^11)
export function getFlip(c: CubieState): number {
  let ret = 0;
  for (let i = 0; i < 11; i++) ret = (ret << 1) | c.eo[i];
  return ret;
}

export function setFlip(c: CubieState, flip: number): void {
  let parity = 0;
  let f = flip;
  for (let i = 10; i >= 0; i--) {
    const v = f & 1;
    c.eo[i] = v;
    parity ^= v;
    f >>>= 1;
  }
  c.eo[11] = parity;
}

// 4-edge sorted coordinate (combination * 24 + permutation) for a group of 4 consecutive edges [start..start+3].
// Combination is indexed so that for UD-slice (start=8, edges 8..11 in slots 8..11), comb === 0!
// For U-edges (start=0, edges 0..3 in slots 0..7) and D-edges (start=4, edges 4..7 in slots 0..7):
// If we scan j from 0..11 counting slots NOT in {0..7}, Wait: let's check!
// In standard combinadic scanning j from 11 down to 0:
//   If we assign C(j, k+1) whenever edge is present:
//   - For slots {0, 1, 2, 3}: C(0,1)+C(1,2)+C(2,3)+C(3,4) = 0 -> comb = 0!
//   - For ANY 4 slots inside {0..7}: max comb is C(4,1)+C(5,2)+C(6,3)+C(7,4) = 4+10+20+35 = 69!
//   So ALL 70 subsets of {0..7} have comb in 0..69!
//   And for UD-slice (edges 8..11 in slots 8..11): we invert comb = 494 - comb so {8,9,10,11} -> comb = 0!

const perm4Buf = new Uint8Array(4);

function encodePerm4(p: Uint8Array): number {
  let b = 0;
  for (let j = 3; j > 0; j--) {
    let s = 0;
    for (let i = j - 1; i >= 0; i--) {
      if (p[i] > p[j]) s++;
    }
    b = (b + s) * j;
  }
  return b;
}

function decodePerm4(idx: number, out: Uint8Array, base: number): void {
  const vals = [base, base + 1, base + 2, base + 3];
  const order = new Uint8Array(4);
  let b = idx;
  for (let j = 1; j <= 3; j++) {
    order[j] = b % (j + 1);
    b = (b / (j + 1)) | 0;
  }
  for (let j = 3; j >= 0; j--) {
    const pos = j - order[j];
    out[j] = vals[pos];
    vals.splice(pos, 1);
  }
}

/** UD-slice unordered combination: 0..494, with 0 = edges 8..11 in slots 8..11. */
export function getSlice(c: CubieState): number {
  let a = 0;
  let x = 0;
  for (let j = 0; j < 12; j++) {
    if (c.ep[j] >= 8) {
      a += cnk(j, x + 1);
      x++;
    }
  }
  return 494 - a;
}

export function setSlice(c: CubieState, slice: number): void {
  let a = 494 - slice;
  let x = 4;
  let other = 0;
  let sl = 8;
  for (let j = 11; j >= 0; j--) {
    const comb = cnk(j, x);
    if (a >= comb && x > 0) {
      a -= comb;
      c.ep[j] = sl++;
      x--;
    } else {
      c.ep[j] = other++;
    }
  }
}

/**
 * 4-edge sorted coordinate in 0..11879 = comb * 24 + perm.
 * - For start=8 (UD-slice): invertComb=true so {8,9,10,11} -> comb=0, and in G1 coord is 0..23 (= mPerm).
 * - For start=0 (U-edges) or start=4 (D-edges): invertComb=false so all subsets of {0..7} have comb in 0..69 (coord in 0..1679).
 */
export function getEdge4Sorted(c: CubieState, start: number, invertComb: boolean): number {
  let a = 0;
  let x = 0;
  const end = start + 3;
  for (let j = 0; j < 12; j++) {
    const e = c.ep[j];
    if (e >= start && e <= end) {
      a += cnk(j, x + 1);
      perm4Buf[x] = e - start;
      x++;
    }
  }
  const comb = invertComb ? 494 - a : a;
  return comb * 24 + encodePerm4(perm4Buf);
}

export function setEdge4Sorted(c: CubieState, start: number, invertComb: boolean, idx: number): void {
  const perm = idx % 24;
  let a = (idx / 24) | 0;
  if (invertComb) a = 494 - a;
  decodePerm4(perm, perm4Buf, start);
  let x = 3;
  let other = 0;
  for (let j = 11; j >= 0; j--) {
    const comb = cnk(j, x + 1);
    if (x >= 0 && a >= comb) {
      a -= comb;
      c.ep[j] = perm4Buf[x];
      x--;
    } else {
      while (other >= start && other <= start + 3) other++;
      c.ep[j] = other++;
    }
  }
}

// 8-element permutation (Lehmer code in 0..40319, identity = 0)
export function encodePerm8(arr: Uint8Array): number {
  let b = 0;
  for (let j = 7; j > 0; j--) {
    let s = 0;
    for (let i = j - 1; i >= 0; i--) {
      if (arr[i] > arr[j]) s++;
    }
    b = (b + s) * j;
  }
  return b;
}

export function decodePerm8(idx: number, out: Uint8Array): void {
  const vals = [0, 1, 2, 3, 4, 5, 6, 7];
  const order = new Uint8Array(8);
  let b = idx;
  for (let j = 1; j <= 7; j++) {
    order[j] = b % (j + 1);
    b = (b / (j + 1)) | 0;
  }
  for (let j = 7; j >= 0; j--) {
    const pos = j - order[j];
    out[j] = vals[pos];
    vals.splice(pos, 1);
  }
}

export function getCP(c: CubieState): number {
  return encodePerm8(c.cp);
}

export function setCP(c: CubieState, idx: number): void {
  decodePerm8(idx, c.cp);
}

export function getUDEdge(c: CubieState): number {
  return encodePerm8(c.ep);
}

export function setUDEdge(c: CubieState, idx: number): void {
  decodePerm8(idx, c.ep);
  c.ep[8] = 8;
  c.ep[9] = 9;
  c.ep[10] = 10;
  c.ep[11] = 11;
}

export function getMPerm(c: CubieState): number {
  for (let i = 0; i < 4; i++) perm4Buf[i] = c.ep[8 + i] - 8;
  return encodePerm4(perm4Buf);
}

export function setMPerm(c: CubieState, idx: number): void {
  decodePerm4(idx, perm4Buf, 8);
  for (let i = 0; i < 4; i++) c.ep[8 + i] = perm4Buf[i];
}

// Which 4 of 8 slots contain pieces 0..3 (0..69, identity = 0)
export function getComb4of8(arr: Uint8Array): number {
  let a = 0;
  let x = 0;
  for (let j = 0; j < 8; j++) {
    if (arr[j] < 4) {
      a += cnk(j, x + 1);
      x++;
    }
  }
  return a;
}
