// End-to-end test of Crossout designs (ui/design.js, main.cpp designList / designRead): the game's own
// vehicle files, saved by its chat command /designsave. A folder with tests\designs\sample.design (a
// real hover build: 76 parts and its cabin) and a damaged file: the card lists both (the damaged one with why); a real
// click loads the design: its known parts placed and welded to each other, mirror pairs symmetric,
// on the floor; the parts not found listed; Pick finds the cabins that weld best where the cabin
// stands, a click places one (Ctrl+Z / Ctrl+Y take it off and back), the pick is remembered for the
// next load and can be forgotten; find by name; All parts; the host's checks of a design file.
//   node tools/e2e_design.mjs [--snap-dir <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch, sleep, removeDir, ROOT } from './cdp.mjs';

const args = process.argv.slice(2);
const snapDir = args.includes('--snap-dir') ? args[args.indexOf('--snap-dir') + 1] : null;
if (snapDir) fs.mkdirSync(snapDir, { recursive: true });
const shot = (n) => (snapDir ? path.join(snapDir, n + '.png') : null);
let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) failures++; };

const SAMPLE = path.join(ROOT, 'tests', 'designs', 'sample.design');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xo-e2e-designs-'));
fs.copyFileSync(SAMPLE, path.join(dir, 'FFBF312A.design'));
// (a design cut short: the header and the start of a zstd frame, the rest missing)
fs.writeFileSync(path.join(dir, 'BROKEN01.design'), Buffer.concat([fs.readFileSync(SAMPLE).subarray(0, 40)]));
fs.utimesSync(path.join(dir, 'BROKEN01.design'), new Date('2026-01-02T10:00:00'), new Date('2026-01-02T10:00:00'));
fs.utimesSync(path.join(dir, 'FFBF312A.design'), new Date('2026-10-28T19:44:00'), new Date('2026-10-28T19:44:00'));

const app = await launch({ prefix: 'xo-e2e-design-' });
const { js, waitFor, click, key } = app;
const count = () => js('window.__xo.build.instances.length');
const settle = () => waitFor('!window.__xo.build.busy && !window.__xo.build.committing && document.getElementById("busy").hidden && !window.__xo.state.loadingBuild', 60000);
const center = (sel) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return r.width ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`);
const clickSel = async (sel) => { const p = await center(sel); if (!p) throw new Error('nothing to click: ' + sel); await click(p.x, p.y); };
const rowOf = (code) => `#dsPartList .ds-part[data-code="${code}"]`;
try {
  await waitFor('window.__xoReady === true', 90000);
  await js(`window.__xo.setView('build')`);
  await waitFor('!window.__xo.state.restoring && !window.__xo.state.loadingBuild', 20000).catch(() => {});
  await settle();

  // ---- the list ----
  await js(`window.__xo.designs.setDir(${JSON.stringify(dir)})`);
  const list = await js(`(() => ({ rows: [...document.querySelectorAll('#dsList .ds-row')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim() + (r.classList.contains('bad') ? ' [bad]' : '')), count: document.getElementById('dsCount').textContent, none: !document.getElementById('dsNone').hidden }))()`);
  ok(list.rows.length === 2 && list.count === '2' && !list.none, `the card lists the folder's 2 designs (${list.rows.join(' | ')})`);
  ok(/2026-10-28 19:44/.test(list.rows[0]) && /77 parts/.test(list.rows[0]) && !/\[bad\]/.test(list.rows[0]), `newest first, its time in 24-hour form and its part count (${list.rows[0]})`);
  ok(/\[bad\]/.test(list.rows[1]) && /damaged|not a Crossout design/i.test(list.rows[1]), `the damaged file is listed with why it can't be read (${list.rows[1]})`);

  // ---- load it with a click ----
  await clickSel('#dsList .ds-row:not(.bad)');
  await waitFor('window.__xo.build.instances.length > 0', 60000);
  await settle();
  const st = await js(`(() => { const d = window.__xo.designs.current(); const miss = [...d.codes.entries()].filter(([, h]) => !h).map(([c]) => c);
    return { n: window.__xo.build.instances.length, spots: d.spots.length, miss, missParts: d.spots.filter((s) => !d.codes.get(s.code)).length, status: document.getElementById('statusText')?.textContent || '', name: window.__xo.build.name, rowOn: !!document.querySelector('#dsList .ds-row.on') }; })()`);
  ok(st.spots === 77 && st.n === st.spots - st.missParts && st.n >= 70, `the design loads: ${st.n} of ${st.spots} parts placed, ${st.missParts} not found (${st.miss.join(', ')})`);
  ok(/not found/i.test(st.status) && /^Design 2026-10-28 19:44$/.test(st.name) && st.rowOn, `the status line says what was not found ("${st.status}"); the build is named "${st.name}"; its row is marked`);
  await snap('loaded');

  // welds: every placed part but a few meets another part face to face (the turn numbers right)
  const weld = await js(`(() => { const b = window.__xo.build, idx = b.slotIndex(); const lone = b.instances.filter((i) => !i.slotsWorld.some((s) => b.mates(idx, i, s).length)).map((i) => i.path.split('/').pop());
    return { lone, comps: b.components({ all: true }).length }; })()`);
  ok(weld.lone.length === 0, `${st.n - weld.lone.length} of ${st.n} parts weld to a neighbour (alone: ${weld.lone.join(', ') || 'none'})`);
  // mirror pairs: the legs and bumpers mirror each other across the middle
  const pairs = await js(`(() => { const b = window.__xo.build, find = (re) => b.instances.filter((i) => re.test(i.path));
    const legs = find(/leg_vertical_epic_02/), l = find(/bumper1_l/)[0], r = find(/bumper1_r/)[0];
    const sym = (a, c) => Math.abs(a.group.position.x + c.group.position.x) < 1e-3 && Math.abs(a.group.position.y - c.group.position.y) < 1e-3 && Math.abs(a.group.position.z - c.group.position.z) < 1e-3;
    return { legs: legs.length, legSym: legs.length === 2 && sym(legs[0], legs[1]) && legs[0].mirrored !== legs[1].mirrored, bump: !!(l && r && sym(l, r)) }; })()`);
  ok(pairs.legs === 2 && pairs.legSym && pairs.bump, `mirror pairs come out symmetric: the 2 hover legs (one mirrored) and the left/right bumpers (${JSON.stringify(pairs)})`);
  const floor = await js(`(() => { const b = window.__xo.build.box(); return { minY: b.min.y, grid: window.__xo.build.instances.every((i) => [i.group.position.x, i.group.position.y, i.group.position.z].every((v) => Math.abs(v / 0.15 - Math.round(v / 0.15)) < 1e-3)) }; })()`);
  ok(floor.minY >= -1e-3 && floor.minY < 0.15 && floor.grid, `it stands on the floor (lowest point ${floor.minY.toFixed(3)} m) with every part on the 0.15 m lattice`);

  // ---- the parts to check ----
  const card = await js(`(() => ({ shown: !document.getElementById('dsParts').hidden, title: document.getElementById('dsPartsTitle').textContent, rows: [...document.querySelectorAll('#dsPartList .ds-part')].map((r) => r.dataset.code + '=' + r.querySelector('.cs').textContent) }))()`);
  ok(card.shown && /\d+ parts not found/.test(card.title) && st.miss.every((c) => card.rows.some((r) => r.startsWith(c + '=Not found'))), `the card lists the parts not found first ("${card.title}": ${card.rows.slice(0, 4).join('; ')} …)`);
  ok(!card.rows.some((r) => r.startsWith('CarPart_Military_box_4x1x8=')), 'parts known for sure are not in the short list');

  // Pick for the cabin: the cabins that weld best where it stands; a click places the first one
  const CAB = 'Cabin_Mech1';
  await clickSel(`${rowOf(CAB)} .cgo`);
  await waitFor(`(() => { const f = window.__xo.designs.current().fits.get('${CAB}'); return Array.isArray(f); })()`, 180000);
  await settle();
  const cands = await js(`[...document.querySelectorAll('#dsPartList .ds-pick .ds-cand')].map((b) => b.dataset.path)`);
  ok(cands.length >= 3 && cands.every((p) => p.startsWith('models/constructor/cabins/')), `Pick lists the cabins that fit there, best first (${cands.slice(0, 3).map((p) => p.split('/').pop()).join(', ')} …)`);
  await snap('pick');
  const before = await count();
  await clickSel('#dsPartList .ds-pick .ds-cand');
  await waitFor(`window.__xo.build.instances.length === ${before + 1}`, 30000);
  await settle();
  const picked = await js(`(() => { const b = window.__xo.build, cab = b.instances.find((i) => b.isCabin(i.path)); return { cab: cab?.path || '', pos: cab ? cab.group.position.toArray() : null, setting: window.__xo.state.settings.designPicks?.['${CAB}'] || '', row: document.querySelector('${rowOf(CAB)} .cs')?.textContent || '' }; })()`);
  ok(picked.cab === cands[0] && picked.setting === cands[0] && /your pick/.test(picked.row), `a click places it where the design's cabin stands (${picked.cab.split('/').pop()} at ${picked.pos?.map((v) => v.toFixed(2)).join(', ')}), remembered, its row says so ("${picked.row}")`);
  // undo / redo with the keys
  await js(`document.activeElement?.blur()`);
  const vr = await center('#view');
  await click(vr.x, vr.y - 300); // (the view focused: an empty spot high up)
  await settle();
  await js(`window.__xo.build.select(null)`);
  await key('z', { ctrl: true });
  await waitFor(`window.__xo.build.instances.length === ${before}`, 20000).catch(() => {});
  const afterUndo = await count();
  await key('y', { ctrl: true });
  await waitFor(`window.__xo.build.instances.length === ${before + 1}`, 20000).catch(() => {});
  const afterRedo = await count();
  ok(afterUndo === before && afterRedo === before + 1, `Ctrl+Z takes the picked cabin off, Ctrl+Y puts it back (${before + 1} -> ${afterUndo} -> ${afterRedo})`);

  // the pick comes back by itself in the next load of a design with that cabin
  const rec = await js(`window.__xo.designs.list().find((d) => !d.bad)`);
  await js(`window.__xo.designs.load(${JSON.stringify(rec)}, { ask: false })`);
  await settle();
  const again = await js(`(() => { const b = window.__xo.build; return { n: b.instances.length, cab: b.instances.find((i) => b.isCabin(i.path))?.path || '', row: document.querySelector('${rowOf(CAB)} .cs')?.textContent || '' }; })()`);
  ok(again.n === st.n + 1 && again.cab === cands[0] && /your pick/.test(again.row), `loaded again, the cabin comes in as picked (${again.n} parts, "${again.row}")`);

  // forget the pick: the cabin goes, the row is "Not found" again, the setting is gone
  await clickSel(`${rowOf(CAB)} .cgo`);
  await waitFor(`!!document.querySelector('#dsPartList .ds-pick [data-act="forget"]')`, 60000);
  await clickSel('#dsPartList .ds-pick [data-act="forget"]');
  await waitFor(`window.__xo.build.instances.length === ${st.n}`, 30000).catch(() => {});
  await settle();
  const forgot = await js(`(() => ({ n: window.__xo.build.instances.length, setting: !!window.__xo.state.settings.designPicks?.['${CAB}'], row: document.querySelector('${rowOf(CAB)} .cs')?.textContent || '' }))()`);
  ok(forgot.n === st.n && !forgot.setting && /Not found/.test(forgot.row), `Forget my pick takes it off and out of the settings (${forgot.n} parts, "${forgot.row}")`);

  // find by name: typing in the picker's box lists parts by name
  const DOLL = 'CarPart_Wade_Doll';
  await clickSel(`${rowOf(DOLL)} .cgo`);
  await waitFor(`Array.isArray(window.__xo.designs.current().fits.get('${DOLL}'))`, 120000);
  await settle();
  await clickSel('#dsPartList .ds-pick input');
  for (const ch of 'athena') { // (typed: each key with its character)
    await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, code: `Key${ch.toUpperCase()}`, windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0), text: ch });
    await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code: `Key${ch.toUpperCase()}`, windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0) });
    await sleep(40);
  }
  await sleep(200);
  const found = await js(`[...document.querySelectorAll('#dsPartList .ds-pick .ds-cand')].map((b) => b.textContent)`);
  ok(found.some((t) => /Athena/.test(t)), `finding by name lists the part ("athena": ${found.slice(0, 3).join(', ')})`);
  await key('Escape');

  // All parts: every code of the design, with what it became
  await clickSel('#dsAll');
  const all = await js(`(() => ({ rows: document.querySelectorAll('#dsPartList .ds-part').length, codes: window.__xo.designs.current().codes.size, title: document.getElementById('dsPartsTitle').textContent, leg: document.querySelector('${rowOf('CarPart_LegVertical_Epic_02')} .cs')?.textContent || '' }))()`);
  ok(all.rows === all.codes && all.rows === 45 && all.leg.length > 0, `All parts lists every one of the design's ${all.codes} kinds of part (${all.rows} rows; hover legs: "${all.leg}")`);
  await clickSel('#dsAll');

  // ---- the host's checks ----
  const read = await js(`window.__xo.call('designRead', { path: ${JSON.stringify(path.join(dir, 'FFBF312A.design'))} }).then((r) => ({ ok: true, len: r.xml.length, head: r.xml.slice(0, 40), name: r.name }), (e) => ({ ok: false, e: e.message }))`);
  ok(read.ok && read.name === 'FFBF312A' && /^<\?xml/.test(read.head) && read.len > 3000, `designRead unpacks a design (${read.len} characters of XML)`);
  const bad = await js(`window.__xo.call('designRead', { path: ${JSON.stringify(path.join(dir, 'BROKEN01.design'))} }).then(() => 'read', (e) => e.message)`);
  const notOne = await js(`window.__xo.call('designRead', { path: ${JSON.stringify(path.join(ROOT, 'README.md'))} }).then(() => 'read', (e) => e.message)`);
  ok(/damaged/.test(bad) && /not a Crossout design/.test(notOne), `damaged and wrong files are refused ("${bad}"; "${notOne}")`);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'xo-e2e-designs-none-'));
  await js(`window.__xo.designs.setDir(${JSON.stringify(empty)})`);
  const none = await js(`({ rows: document.querySelectorAll('#dsList .ds-row').length, none: !document.getElementById('dsNone').hidden, text: document.getElementById('dsNone').textContent })`);
  ok(none.rows === 0 && none.none && /\/designsave/.test(none.text), `an empty folder says how to save one ("${none.text}")`);
  await removeDir(empty);

  const errs = app.errors.filter((e) => !/WebGL|GPU stall|favicon/i.test(e));
  ok(errs.length === 0, `no page errors${errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''}`);
} catch (e) {
  ok(false, 'stopped: ' + e.message);
} finally {
  await app.close();
  await removeDir(dir);
}
console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);

async function snap(name) { if (snapDir) await app.snap(shot(name)); }
