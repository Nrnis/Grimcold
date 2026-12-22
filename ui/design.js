// Crossout's own vehicle files into the Vehicle Builder: the chat command /designsave writes the
// vehicle in the garage to %LOCALAPPDATA%\Targem\Crossout\design\<hex>.design (the host unpacks it:
// main.cpp readDesign). Inside, XML:
//   <CarDesign numParts carHero><Chassis def="Cabin_X:Cat_N" pos dye>      the cabin
//     <Part def="CarPart_X[:Cat_N]" weld_pos="x y z" weld_rot_idx="0..23" weld_mirror="1" dye/> ...
//   </Chassis><Decal def="Decal_x" pos rot/>
// Positions are the parts' model origins in the game's space (Y up, Z the other way from glTF's: z goes
// to -z). The turn number n = 4 f + s, in the game's space: the part's own X axis goes to the f-th of
// +X -X +Y -Y +Z -Z; its Y axis to the s-th of +A1 -A1 +A2 -A2, A1 and A2 the two axes after X's one
// (X -> Y Z, Y -> Z X, Z -> X Y); its Z axis is X x Y. weld_mirror flips the part's own X first, as the
// builder's mirrored parts do. (Read off a 76-part design: every part welds to its neighbours, mirror
// pairs come out symmetric. CROSSOUT_FORMATS.md has the details.)
//
// The game's part codes are not in any file it leaves readable: designparts.json has the codes known
// (the old CrossoutMarket tables' entries whose model is still in the game, plus ones matched by name
// and checked by welds); else a code is matched by name (a faction's structure kit, then words of the
// code in the model's path); else it is not found and the builder offers the models that weld best
// where its parts stand. The user's picks are kept (settings designPicks) and win over the rest.
import * as THREE from 'three';

const HALF = 0.15;

// ---- the file ------------------------------------------------------------------------------------
// { hero, cabin, parts: [{ code, pos: [x, y, z] (game), rot, mirror, dye, cabin }], decals: [{ code, pos, rot }] }
export function parseDesign(xml) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const root = doc.documentElement;
  if (!root || root.nodeName !== 'CarDesign' || doc.getElementsByTagName('parsererror').length) throw new Error('not a Crossout design file');
  const vec = (s) => { const v = String(s || '').trim().split(/\s+/).map(Number); return v.length === 3 && v.every(Number.isFinite) ? v : null; };
  const codeOf = (def) => String(def || '').split(':')[0].trim();
  const parts = [];
  const ch = root.getElementsByTagName('Chassis')[0];
  if (ch) {
    const pos = vec(ch.getAttribute('pos'));
    if (pos && ch.getAttribute('def')) parts.push({ code: codeOf(ch.getAttribute('def')), pos, rot: 0, mirror: false, dye: ch.getAttribute('dye') || '', cabin: true });
  }
  for (const p of root.getElementsByTagName('Part')) {
    const pos = vec(p.getAttribute('weld_pos'));
    const rot = +(p.getAttribute('weld_rot_idx') || 0);
    if (!pos || !p.getAttribute('def') || !(rot >= 0 && rot < 24 && Number.isInteger(rot))) continue;
    parts.push({ code: codeOf(p.getAttribute('def')), pos, rot, mirror: p.getAttribute('weld_mirror') === '1', dye: p.getAttribute('dye') || '', cabin: false });
  }
  const decals = [...root.getElementsByTagName('Decal')].map((d) => ({ code: codeOf(d.getAttribute('def')), pos: vec(d.getAttribute('pos')), rot: d.getAttribute('rot') || '' })).filter((d) => d.code && d.pos);
  return { hero: root.getAttribute('carHero') || '', parts, decals };
}

// The turn number as a rotation (glTF space): [x, y, z, w].
export function designQuaternion(n) {
  const f = Math.floor(n / 4), s = n % 4;
  const ax = f >> 1, x = [0, 0, 0];
  x[ax] = f & 1 ? -1 : 1;
  const y = [0, 0, 0];
  y[(ax + 1 + (s >> 1)) % 3] = s & 1 ? -1 : 1;
  const z = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
  // columns: where the part's own axes go (game space); to glTF: S m S, S = diag(1, 1, -1)
  const m = [[x[0], y[0], z[0]], [x[1], y[1], z[1]], [x[2], y[2], z[2]]];
  const S = [1, 1, -1];
  const g = m.map((row, i) => row.map((v, j) => S[i] * v * S[j]));
  const M = new THREE.Matrix4().set(g[0][0], g[0][1], g[0][2], 0, g[1][0], g[1][1], g[1][2], 0, g[2][0], g[2][1], g[2][2], 0, 0, 0, 0, 1);
  return new THREE.Quaternion().setFromRotationMatrix(M).toArray();
}

// "CarPart_Structure_Junk_Corner_4x2x1_L" -> "Junk Corner 4x2x1 L"
export function prettyCode(code) {
  return String(code).replace(/^(CarPart_|Cabin_)/, '').replace(/^Structure_/, '').replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2').replace(/(?<![0-9])([a-zA-Z])(\d+x\d)/g, '$1 $2').replace(/\s+/g, ' ').trim();
}

// A steering wheel's code: "..._S", "..._RS_..." (the same wheel as the code without it)
export const steeringCode = (code, path) => /\/chassis\/wheels\//.test(path) && /(^|_)R?S(_|$)/.test(String(code).replace(/^CarPart_/, ''));

// ---- codes -> models -----------------------------------------------------------------------------
const NOT_A_PART = /(_lod\d|lightmesh|wreck|_destroy|_brocken|_broken|_col\b|_proj|_bullet|_rocket\b|_fly\b|_damager|_bp\d|\/_test\/)/;
const GENERIC = new Set(['carpart', 'structure', 'gun', 'car', 'part', 'new']);
const WORDS = { horn: 'beep', newyear: 'nyear', left: 'l', right: 'r', giver: 'generator', explosive: 'danger', front: 'f', back: 'b' };

export class DesignResolver {
  // table: { code: path } (designparts.json); models: every model path the game has; picks: { code: path }
  constructor(table, models, picks = {}) {
    this.table = new Map(Object.entries(table || {}).map(([k, v]) => [k.toLowerCase(), v]));
    this.models = models.filter((m) => m.endsWith('.mdl') && /^models\/(constructor|weapons)\//.test(m) && !NOT_A_PART.test(m));
    this.have = new Set(models);
    this.picks = picks;
    this.memo = new Map();
  }

  // { path, how: 'pick' | 'table' | 'name' } or null
  resolve(code) {
    const pick = this.picks[code];
    if (pick && this.have.has(pick)) return { path: pick, how: 'pick' };
    if (this.memo.has(code)) return this.memo.get(code);
    let r = null;
    const t = this.table.get(code.toLowerCase());
    if (t && this.have.has(t)) r = { path: t, how: 'table' };
    else {
      const n = this.byName(code);
      if (n) r = { path: n, how: 'name' };
    }
    this.memo.set(code, r);
    return r;
  }

  byName(code) {
    if (/^(Cabin|Chassis)_/i.test(code)) return null; // (the cabins' codes are their old names: nothing like their files)
    const c = code.replace(/^CarPart_/i, '').replace(/^Structure_/i, '');
    // a faction's structure kit: "Military_Bumper1_Left" -> structure/military_const/.../bumper1_l.mdl
    const tok = c.split('_');
    if (tok.length > 1) {
      const dir = `models/constructor/structure/${tok[0].toLowerCase()}_const/`;
      const rest = tok.slice(1).join('_').toLowerCase().replace(/_left$/, '_l').replace(/_right$/, '_r');
      const hits = this.models.filter((m) => m.startsWith(dir) && stem(m) === rest);
      if (hits.length === 1) return hits[0];
    }
    // the code's words all in the model's path: "LegVertical_Epic_02" -> leg_vertical_epic_02/leg_vertical_epic_02.mdl
    // (a word of one or two letters, l / r / f ..., only as a word of the file's name: fender_r, not "fender")
    const words = splitWords(c).filter((w) => !GENERIC.has(w));
    if (!words.length || words.every((w) => /^\d+$/.test(w))) return null;
    const has = (m, w) => {
      const alts = [w, WORDS[w], ...Object.keys(WORDS).filter((k) => WORDS[k] === w)].filter(Boolean);
      const t = stem(m).split('_');
      return alts.some((a) => (a.length > 2 ? m.includes(a) : t.includes(a)));
    };
    const hits = this.models.filter((m) => { const p = m.slice('models/'.length); return words.every((w) => has(p, w)); });
    if (!hits.length || hits.length > 6) return null;
    // the one with the least else in its name (a model's variants: _skin1, _l, _02 ... come after it)
    const extra = (m) => stem(m).length - words.reduce((a, w) => a + (stem(m).includes(WORDS[w] || w) ? (WORDS[w] || w).length : 0), 0);
    hits.sort((a, b) => extra(a) - extra(b) || a.length - b.length);
    return hits.length === 1 || extra(hits[0]) < extra(hits[1]) ? hits[0] : null;
  }

  // The models a part of this code could be, for the builder's picks: its faction's structure kit, else
  // its kind's models with one of the code's words in their path, else all of its kind (at most `max`).
  candidates(code, max = 300) {
    const k = kindOf(code), kind = this.models.filter((m) => k.test(m));
    const c = code.replace(/^CarPart_/i, '').replace(/^Structure_/i, '');
    const dir = `models/constructor/structure/${c.split('_')[0].toLowerCase()}_const/`;
    const kit = c.includes('_') ? this.models.filter((m) => m.startsWith(dir)) : [];
    if (kit.length) return kit.slice(0, max);
    const words = splitWords(c).filter((w) => w.length > 2 && !GENERIC.has(w) && !/^\d/.test(w)).map((w) => WORDS[w] || w);
    const near = kind.filter((m) => words.some((w) => m.includes(w)));
    return (near.length ? near : kind).slice(0, max);
  }
}
const stem = (p) => p.slice(p.lastIndexOf('/') + 1).replace(/\.mdl$/, '');
// "ChassisBase1x8" -> chassis base 1x8; "Junk_Corner_4x2x1_L" -> junk corner 4x2x1 l
const splitWords = (c) => c.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/(?<![0-9])([a-zA-Z])(\d+x\d)/g, '$1_$2').toLowerCase().split('_').filter(Boolean);

export function kindOf(code) {
  const c = String(code);
  if (/^(Cabin|Chassis)_/i.test(c)) return /^models\/constructor\/cabins\//;
  if (/Gun_|Cannon|Launcher|Weapon/i.test(c)) return /^models\/weapons\/|^models\/constructor\/modules\//;
  if (/Radar|Giver|Generator|Cooler|Radiator|Engine(?!ers)|Lifter|DamageDealer|FHT|Ammo|Module/.test(c)) return /^models\/constructor\/modules\//;
  if (/ChassisBase|Frame/.test(c)) return /^models\/constructor\/chassis\/base\//;
  if (/Leg|Wheel|Track|Hover|Auger|Cushion|Propeller/.test(c)) return /^models\/constructor\/chassis\//;
  if (/Horn|Doll|Banner|Decor|Flag|Tree|Pumpkin|Toy|Light|Exhaust|Antenna|Figure|Spoiler/.test(c)) return /^models\/constructor\/decor\//;
  return /^models\/constructor\/(structure|decor)\//;
}

// ---- where the parts go --------------------------------------------------------------------------
// The design's parts as the builder places them: glTF position, rotation, mirror. The vehicle comes onto
// the floor by whole half cells (its weld points stay on the builder's lattice): lowY is its lowest point
// in the game's space (the models' boxes), or null to keep the heights.
// (a few places in the game's files are a millimetre or two off the lattice, 0.001 / 3.448 / 1.497:
// put onto it)
export function placements(design, lowY = null) {
  const dy = lowY == null ? 0 : -Math.floor(lowY / HALF + 1e-6) * HALF;
  return design.parts.map((p) => {
    const [x, y, z] = p.pos.map(onLattice);
    return { ...p, position: [round(x), round(y + dy), round(-z)], quaternion: designQuaternion(p.rot), mirrored: p.mirror };
  });
}
const round = (v) => Math.round(v * 1e4) / 1e4 + 0; // (+ 0: no -0)
const onLattice = (v) => { const r = Math.round(v / HALF) * HALF; return Math.abs(v - r) < 0.01 ? r : v; };

// The world box of a model (info.bbMin / bbMax) placed so.
export function worldBox(info, position, quaternion, mirrored) {
  const M = new THREE.Matrix4().compose(new THREE.Vector3().fromArray(position), new THREE.Quaternion().fromArray(quaternion), new THREE.Vector3(mirrored ? -1 : 1, 1, 1));
  const box = new THREE.Box3(new THREE.Vector3().fromArray(info.bbMin || [0, 0, 0]), new THREE.Vector3().fromArray(info.bbMax || [0, 0, 0]));
  return box.applyMatrix4(M);
}

// ---- which model fits where its parts stand ------------------------------------------------------
// others: [{ slots: [{ pos, normal }] (world), box: Box3 }] (the vehicle's other parts). For each
// candidate model: its weld points that meet one of the others' face to face (2 cm), less 3 for each
// part its box runs well into. Best first; models that weld nowhere are left out.
export async function rankFits(spots, candidates, others, getInfo, { slotFrame, onProgress, limit = 12, cancelled = () => false } = {}) {
  const key = (p) => `${Math.round(p.x / HALF)},${Math.round(p.y / HALF)},${Math.round(p.z / HALF)}`;
  const index = new Map();
  for (const o of others) for (const s of o.slots) { const k = key(s.pos); if (!index.has(k)) index.set(k, []); index.get(k).push(s); }
  const out = [];
  let done = 0;
  const one = async (path) => {
    let info;
    try { info = await getInfo(path); } catch { return; }
    let welds = 0, over = 0;
    const local = (info.slots || []).map((s) => slotFrame(s.matrix));
    for (const sp of spots) {
      const M = new THREE.Matrix4().compose(new THREE.Vector3().fromArray(sp.position), new THREE.Quaternion().fromArray(sp.quaternion), new THREE.Vector3(sp.mirrored ? -1 : 1, 1, 1));
      for (const s of local) {
        const p = s.pos.clone().applyMatrix4(M), n = s.normal.clone().transformDirection(M);
        for (const t of index.get(key(p)) || []) if (p.distanceTo(t.pos) < 0.02 && n.dot(t.normal) < -0.9) { welds++; break; }
      }
      const b = worldBox(info, sp.position, sp.quaternion, sp.mirrored).expandByScalar(-0.04);
      for (const o of others) if (!b.isEmpty() && o.box.intersectsBox(b)) { const i = b.clone().intersect(o.box), d = i.getSize(new THREE.Vector3()); if (d.x * d.y * d.z > 1e-4) over++; }
    }
    if (welds > 0) out.push({ path, welds, over, score: welds - 3 * over });
  };
  const queue = [...candidates];
  const worker = async () => { while (queue.length && !cancelled()) { await one(queue.shift()); onProgress?.(++done, candidates.length); } };
  await Promise.all([worker(), worker(), worker(), worker()]);
  out.sort((a, b) => b.score - a.score || b.welds - a.welds || a.path.localeCompare(b.path));
  return out.slice(0, limit);
}

// ---- paint ---------------------------------------------------------------------------------------
// A part's dye ("pic_<pattern>") as the builder's paint, where the game's patterns have it by that name.
export function paintOfDye(dye, catalog) {
  const m = /^(pic|dye)_(.+)$/i.exec(String(dye || ''));
  if (!m || !catalog) return null;
  const leaf = m[2].toLowerCase();
  const it = catalog.byTex.get('textures/patterns/' + leaf) || catalog.byTex.get('textures/patterns/' + leaf + '_a');
  if (!it) return null;
  return { kind: catalog.chameleons.includes(it) ? 'chameleon' : 'pattern', tex: it.tex, ...(it.normal ? { normal: it.normal } : {}), color: [1, 1, 1], amount: 1, scale: 1 };
}
