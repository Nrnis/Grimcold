// End-to-end test of the creator's part editor (ui/partedit.js, ui\edits.json): a copy that is not the
// creator's (a release: no git checkout) has no menu and its host refuses to save; the creator's copy
// (--creator here) edits a part from its card's right-click menu: name, rarity, kind, type, stats, and
// the card, the part card and the vehicle's stats follow; it is still there after a restart; Reset
// gives the game's back. A wheel's steering version, a part with no numbers and a cabin missing some
// take the fixes right. The folder's own edits.json is kept aside on disk and put back afterwards,
// whatever happens (a test launch is never the creator by itself: --creator says so).
//   node tools/e2e_edit.mjs
import fs from 'node:fs';
import path from 'node:path';
import { launch, sleep, ROOT } from './cdp.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) failures++; };
const EDITS = path.join(ROOT, 'ui', 'edits.json');
const original = fs.existsSync(EDITS) ? fs.readFileSync(EDITS) : null;
const putBack = () => {
  try { if (original) fs.writeFileSync(EDITS, original); else fs.rmSync(EDITS, { force: true }); } catch (e) { console.log('FAIL could not put edits.json back: ' + e.message); failures++; }
};

const DIR = 'models/constructor/cabins/engineers_cab5', PATH = `${DIR}/engineers_cab5.mdl`;
// the card of the folder, shown in the list (the list draws only what is in view)
const showCard = (js) => js(`(() => { const i = window.__xo.state.rows.findIndex((r) => r.type === 'folder' && r.f.dir === ${JSON.stringify(DIR)}); if (i < 0) return false; window.__xo.revealRow(i); return true; })()`);
const card = (js) => js(`(() => { const i = window.__xo.state.rows.findIndex((r) => r.type === 'folder' && r.f.dir === ${JSON.stringify(DIR)}); const el = document.querySelector('#list .row-item[data-i="' + i + '"]'); return el && { name: el.querySelector('.name').textContent, cls: el.className }; })()`);
const rightClick = (js) => js(`(() => { const i = window.__xo.state.rows.findIndex((r) => r.type === 'folder' && r.f.dir === ${JSON.stringify(DIR)}); const el = document.querySelector('#list .row-item[data-i="' + i + '"]'); if (!el) return false; const b = el.getBoundingClientRect();
  el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.left + 20, clientY: b.top + 20 })); return true; })()`);

// ---- not the creator's copy (a release) ----
{
  const app = await launch({ prefix: 'xo-e2e-edit-' });
  try {
    await app.waitFor('window.__xoReady === true', 60000);
    await showCard(app.js);
    await sleep(300);
    await rightClick(app.js);
    await sleep(150);
    const creator = await app.js('window.__xo.state.creator');
    // (the probe is sent only to a copy that says it is no creator: a creator's would write it)
    const saved = creator ? 'not sent' : await app.js(`window.__xo.call('saveEdits', { text: '{"parts":{}}' }).then(() => 'saved', (e) => 'refused: ' + e.message)`);
    ok(!creator && await app.js(`document.getElementById('editMenu').hidden && document.getElementById('editDialog').hidden`) && /^refused/.test(saved),
      `a release has no part editor: no menu on a right-click, and its host will not save (${saved})`);
    ok(app.errors.length === 0, `no page errors${app.errors.length ? ': ' + app.errors.slice(0, 3).join(' | ') : ''}`);
  } finally {
    await app.close();
    putBack();
  }
}

// ---- the stats: a wheel's steering version, a part with no numbers, a cabin missing some ----
{
  const app = await launch({ prefix: 'xo-e2e-edit-' });
  try {
    await app.waitFor('window.__xoReady === true', 60000);
    const r = await app.js(`(async () => {
      const g = await import('./garage.js'), s = new g.PartStats();
      await s.load();
      const [wheel] = Object.entries(s.base.paths).find(([, n]) => s.base.items[n].st) || [];
      s.applyEdits({ [wheel]: { rarity: 'relic', hp: 999, tonnageAdd: 5 }, ${JSON.stringify(PATH)}: { rarity: 'epic', type: 'Medium cabin' } });
      const st = s.item(wheel, true), plain = s.item(wheel), bare = s.item(${JSON.stringify(PATH)});
      const v1 = g.vehicleStats([{ path: ${JSON.stringify(PATH)} }], s);
      const card = document.createElement('div'); card.innerHTML = g.partCardHtml('x', ${JSON.stringify(PATH)}, bare);
      s.applyEdits({ ${JSON.stringify(PATH)}: { kind: 'cabin', hp: 100, mass: 200, speed: 70, tonnage: 3000 } });
      const v2 = g.vehicleStats([{ path: ${JSON.stringify(PATH)} }], s);
      return { wheel, st: { rarity: st.rarity, hp: st.hp, tonnageAdd: st.tonnageAdd, game: s.base.items[s.base.items[s.base.paths[wheel]].st].tonnageAdd }, plain: { rarity: plain.rarity, tonnageAdd: plain.tonnageAdd },
        unknown: v1.unknown, mass: v1.mass, card: card.textContent.replace(/\\s+/g, ' ').trim(), v2: { massLimit: v2.massLimit, tonnage: v2.tonnage, speed: v2.speed, html: g.vehicleStatsHtml(v2) } };
    })()`);
    ok(r.st.rarity === 'relic' && r.st.hp === 999 && r.st.tonnageAdd === r.st.game && r.plain.rarity === 'relic' && r.plain.tonnageAdd === 5,
      `a wheel's steering version takes the fixes it shares, not its own bonuses (${r.wheel}: ${JSON.stringify(r.st)})`);
    ok(r.unknown === 1 && r.mass === 0 && /No stats for this part yet|Medium cabin/.test(r.card) && !/0 kg|0 pts/.test(r.card),
      `a part given only a rarity and a type still has no stats: counted as unknown, no 0 kg / 0 pts ("${r.card}")`);
    ok(r.v2.massLimit === null && r.v2.tonnage === 3000 && r.v2.speed === 70 && !/NaN/.test(r.v2.html), `a cabin missing some numbers: none for those, no NaN in the vehicle's stats (${JSON.stringify({ ...r.v2, html: undefined })})`);
  } finally {
    await app.close();
  }
}

// ---- the creator's copy ----
let app = await launch({ prefix: 'xo-e2e-edit-', args: ['--creator'] });
try {
  await app.waitFor('window.__xoReady === true', 60000);
  ok(await app.js('window.__xo.state.creator === true'), 'the creator\'s copy has the part editor');
  await showCard(app.js);
  await sleep(300);
  const before = await card(app.js);
  await rightClick(app.js);
  await sleep(150);
  const menu = await app.js(`(() => { const m = document.getElementById('editMenu'); return !m.hidden && m.textContent.trim(); })()`);
  ok(menu === 'Edit…', `a right-click on a part's card opens its menu ("${menu}")`);
  await app.js(`document.getElementById('editMenuEdit').click()`);
  await sleep(150);
  const form = await app.js(`(() => ({ open: !document.getElementById('editDialog').hidden, menu: document.getElementById('editMenu').hidden, path: document.getElementById('edPath').textContent, name: document.getElementById('edName').value, placeholder: document.getElementById('edName').placeholder, focus: document.activeElement?.id }))()`);
  ok(form.open && form.menu && form.path === PATH && form.placeholder === 'engineers_cab5' && form.focus === 'edName', `Edit… opens the dialog on the part, the name to type in (${JSON.stringify(form)})`);

  // a name, a rarity, a kind (its stats appear), a type, stats; typing does not reach the app's keys
  const view0 = await app.js('window.__xo.viewer.camera.position.toArray().join()');
  await app.js(`(() => { const v = (id, x) => { const e = document.getElementById(id); e.value = x; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); };
    v('edName', 'Test Cab'); v('edRarity', 'epic'); v('edKind', 'cabin'); v('edType', 'Medium cabin'); })()`);
  await app.js(`document.getElementById('edName').focus()`);
  await app.key('w');
  await app.key('s');
  const fields = await app.js(`[...document.querySelectorAll('#edStats input[data-k]')].map((i) => i.dataset.k).join(',')`);
  ok(/^hp,mass,speed,tonnage,massLimit,power,enginePower/.test(fields), `a cabin's stats to fill in (${fields})`);
  await app.js(`(() => { const set = (k, x) => { const e = document.querySelector('#edStats input[data-k="' + k + '"]'); e.value = x; }; set('hp', 1234); set('mass', 2345); set('speed', 77); set('tonnage', 9000); })()`);
  ok((await app.js('window.__xo.viewer.camera.position.toArray().join()')) === view0, "typing in the dialog does not move the camera (the app's keys wait)");
  await app.js(`document.getElementById('edSave').click()`);
  await app.waitFor(`document.getElementById('editDialog').hidden`, 10000);
  await sleep(300);
  const file = JSON.parse(await app.js(`fetch('edits.json', { cache: 'no-store' }).then((r) => r.text())`));
  const e = file.parts[PATH];
  ok(e && e.name === 'Test Cab' && e.rarity === 'epic' && e.kind === 'cabin' && e.type === 'Medium cabin' && e.hp === 1234 && e.mass === 2345 && e.speed === 77 && e.tonnage === 9000,
    `Save writes the fixes to ui\\edits.json (${JSON.stringify(e)})`);
  await showCard(app.js);
  await sleep(200);
  const after = await card(app.js);
  const it = await app.js(`(() => { const i = window.__xo.garage.stats.item(${JSON.stringify(PATH)}); return i && { rarity: i.rarity, kind: i.kind, hp: i.hp, mass: i.mass, speed: i.speed }; })()`);
  ok(after?.name === 'Test Cab' && /\br-epic\b/.test(after.cls) && it?.hp === 1234 && it.kind === 'cabin' && it.speed === 77,
    `the card shows it at once: "${before?.name}" -> "${after?.name}", ${(/r-\w+/.exec(after?.cls || '') || [''])[0]}; its stats ${JSON.stringify(it)}`);
  const pc = await app.js(`(async () => { const g = await import('./garage.js'); const d = document.createElement('div'); d.innerHTML = g.partCardHtml('Test Cab', ${JSON.stringify(PATH)}, window.__xo.garage.stats.item(${JSON.stringify(PATH)})); return d.textContent.replace(/\\s+/g, ' ').trim(); })()`);
  ok(/Medium cabin/.test(pc) && /1,234/.test(pc) && /77/.test(pc) && !/NaN/.test(pc), `the part card has them, and nothing for the ones left empty (${pc})`);

  // after a restart
  await app.js('location.reload()').catch(() => {});
  await sleep(1500);
  await app.waitFor('window.__xoReady === true', 60000);
  await showCard(app.js);
  await sleep(300);
  const again = await card(app.js);
  ok(again?.name === 'Test Cab' && /\br-epic\b/.test(again.cls), `still there after a restart ("${again?.name}")`);

  // Reset: the game's again
  await rightClick(app.js);
  await sleep(150);
  await app.js(`document.getElementById('editMenuEdit').click()`);
  await sleep(150);
  const filled = await app.js(`({ name: document.getElementById('edName').value, rarity: document.getElementById('edRarity').value, hp: document.querySelector('#edStats input[data-k="hp"]')?.value })`);
  await app.js(`document.getElementById('edReset').click()`);
  await app.js(`document.getElementById('edSave').click()`);
  await app.waitFor(`document.getElementById('editDialog').hidden`, 10000);
  await sleep(300);
  const file2 = JSON.parse(await app.js(`fetch('edits.json', { cache: 'no-store' }).then((r) => r.text())`));
  await showCard(app.js);
  await sleep(200);
  const reset = await card(app.js);
  ok(filled.name === 'Test Cab' && filled.rarity === 'epic' && filled.hp === '1234' && !file2.parts[PATH] && reset?.name === before?.name && reset.cls === before.cls,
    `the dialog opens on the fixes, and Reset gives the game's back ("${reset?.name}")`);
  // Escape closes it without saving
  await rightClick(app.js);
  await sleep(150);
  await app.js(`document.getElementById('editMenuEdit').click()`);
  await sleep(100);
  await app.js(`document.getElementById('edName').value = 'Not saved'`);
  await app.key('Escape');
  await sleep(200);
  const file3 = JSON.parse(await app.js(`fetch('edits.json', { cache: 'no-store' }).then((r) => r.text())`));
  ok((await app.js(`document.getElementById('editDialog').hidden`)) && !file3.parts[PATH], 'Esc closes it and saves nothing');
  ok(app.errors.length === 0, `no page errors${app.errors.length ? ': ' + app.errors.slice(0, 3).join(' | ') : ''}`);
} catch (err) {
  console.log('FAIL', err.stack || err.message);
  failures++;
} finally {
  await app.close();
  putBack(); // (from disk, after the app is gone: a crashed page cannot leave the test's fixes behind)
}
console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
