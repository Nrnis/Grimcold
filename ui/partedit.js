// The creator's part editor: right-click a part in the list, Edit…, and its name, rarity, kind, type
// and stats are fixed for everyone: ui\edits.json, read over names.json and stats.json, ships with the
// app. Only in the creator's own copy (the host says so: a git checkout beside the exe); a release has
// no menu, no dialog that opens, and its host refuses to save.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const RARITIES = [['', '—'], ['base', 'Basic'], ['common', 'Common'], ['rare', 'Rare'], ['special', 'Special'], ['epic', 'Epic'], ['legendary', 'Legendary'], ['relic', 'Relic']];
const KINDS = [['', '—'], ['cabin', 'Cabin'], ['weapon', 'Weapon'], ['module', 'Module'], ['generator', 'Generator'], ['movement', 'Movement'], ['frame', 'Frame'], ['structure', 'Structure'], ['decor', 'Decor']];
// the stats (as stats.json has them), with the part card's words and units; which ones each kind has
const FIELDS = {
  hp: ['Durability', 'pts'], mass: ['Mass', 'kg'],
  cost: ['Uses energy', 'pts'], reload: ['Reload time', 's'],
  speed: ['Max. cabin speed', 'km/h'], tonnage: ['Tonnage', 'kg'], massLimit: ['Mass limit', 'kg'], power: ['Adds energy', 'pts'], enginePower: ['Cabin power', 'hp'],
  tonnageAdd: ['Tonnage', '+ kg'], massLimitAdd: ['Mass limit', '+ kg'], speedMul: ['Max. cabin speed', '%'], powerMul: ['Cabin power', '%'],
  speedLimitMul: ['Speed limit', '%'], speedLimit: ['Max. speed', 'km/h'],
};
const BY_KIND = {
  cabin: ['speed', 'tonnage', 'massLimit', 'power', 'enginePower'],
  weapon: ['cost', 'reload'],
  module: ['cost', 'tonnageAdd', 'massLimitAdd', 'speedMul', 'powerMul', 'speedLimitMul'],
  generator: ['power'],
  movement: ['tonnageAdd', 'powerMul', 'speedLimit'],
};

// ui\edits.json: { about, parts: { model path: { name, rarity, kind, type, hp, mass, ... } }, folders: { dir: title } }
export async function loadEdits() {
  try {
    const d = await (await fetch('edits.json', { cache: 'no-store' })).json();
    return { about: d.about || '', parts: d.parts || {}, folders: d.folders || {} };
  } catch {
    return { about: '', parts: {}, folders: {} };
  }
}

// ctx: { list, row(el), edits(), gameName(path), name(path), gameItem(path), item(path), label(path),
// gameFolder(dir), folder(dir), types(), save(doc), status(text, error) }
export function initPartEditor(ctx) {
  const $ = (id) => document.getElementById(id);
  const menu = $('editMenu'), dlg = $('editDialog');
  let target = null; // { paths, path, dir } of the part right-clicked
  let work = null; // the edits as they stand in the dialog (written on Save)

  $('edRarity').innerHTML = RARITIES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  $('edKind').innerHTML = KINDS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');

  const hideMenu = () => { menu.hidden = true; };
  ctx.list.addEventListener('contextmenu', (e) => {
    const el = e.target.closest('.row-item'), r = el && ctx.row(el);
    const paths = r?.f ? (r.type === 'model' ? [r.path] : r.f.models) : null;
    if (!paths?.length) return;
    e.preventDefault();
    target = { paths, path: r.type === 'model' ? r.path : r.f.main || paths[0], dir: r.type === 'model' ? null : r.f.dir };
    menu.hidden = false;
    menu.style.left = `${Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8)}px`;
    menu.style.top = `${Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8)}px`;
  });
  // (it goes with anything that moves the list under it: the part it was opened on would no longer be there)
  document.addEventListener('mousedown', (e) => { if (!menu.hidden && !menu.contains(e.target)) hideMenu(); }, true);
  document.addEventListener('keydown', (e) => { if (menu.hidden) return; if (e.key === 'Escape') e.stopPropagation(); hideMenu(); }, true);
  window.addEventListener('blur', hideMenu);
  window.addEventListener('resize', hideMenu);
  document.addEventListener('scroll', hideMenu, true);
  window.addEventListener('wheel', (e) => { if (!menu.hidden && !menu.contains(e.target)) hideMenu(); }, { capture: true, passive: true });
  $('editMenuEdit').addEventListener('click', () => { hideMenu(); if (target) open(target); });

  // ---- the dialog ----
  function open(t) {
    work = structuredClone(ctx.edits());
    const many = t.paths.length > 1;
    $('edModelRow').hidden = !many;
    $('edModel').innerHTML = t.paths.map((p) => `<option value="${esc(p)}">${esc(ctx.label(p))} · ${esc(p.split('/').pop())}</option>`).join('');
    $('edModel').value = t.path;
    $('edFolderRow').hidden = !(many && t.dir);
    $('edFolder').value = t.dir ? ctx.folder(t.dir) : '';
    $('edFolder').placeholder = t.dir ? ctx.gameFolder(t.dir) || '' : '';
    $('edTypes').innerHTML = ctx.types().map((x) => `<option value="${esc(x)}">`).join('');
    $('edErr').textContent = '';
    fill(t.path);
    dlg.hidden = false;
    $('edName').focus();
    $('edName').select();
  }
  const close = () => { dlg.hidden = true; work = null; };

  // the form from what a model is now (the game's, with the creator's fixes over it)
  function fill(path) {
    target.path = path;
    const e = work.parts[path] || {}, game = ctx.gameItem(path) || {}, it = { ...game, ...e };
    $('edPath').textContent = path;
    $('edName').value = e.name ?? ctx.gameName(path) ?? '';
    $('edName').placeholder = path.split('/').pop().replace(/\.mdl$/, '');
    $('edRarity').value = it.rarity && it.rarity !== 'none' ? it.rarity : '';
    $('edKind').value = it.kind || '';
    $('edType').value = it.type || '';
    stats(it, game);
  }
  // the stats the kind has (and any the part already has)
  function stats(it, game) {
    const kind = $('edKind').value;
    const keys = ['hp', 'mass', ...(BY_KIND[kind] || [])];
    for (const k of Object.keys(FIELDS)) if (!keys.includes(k) && it[k] != null) keys.push(k);
    $('edStats').innerHTML = keys.map((k) => `<label class="ef"><span>${FIELDS[k][0]}</span><input type="number" step="any" data-k="${k}" value="${it[k] ?? ''}" placeholder="${game[k] ?? ''}"><small>${FIELDS[k][1]}</small></label>`).join('');
  }
  $('edKind').addEventListener('change', () => { const it = form(); stats(it, ctx.gameItem(target.path) || {}); });

  // what the form says, as fields
  function form() {
    const out = { name: $('edName').value.trim(), rarity: $('edRarity').value, kind: $('edKind').value, type: $('edType').value.trim() };
    for (const i of $('edStats').querySelectorAll('input[data-k]')) if (i.value.trim() !== '' && Number.isFinite(+i.value)) out[i.dataset.k] = +i.value;
    return out;
  }
  // into the edits: only what differs from the game's (the rest follows the game's data when it changes)
  function commit() {
    const path = target.path, game = ctx.gameItem(path) || {}, f = form(), e = {};
    if (f.name !== (ctx.gameName(path) || '')) e.name = f.name; // (emptied: the game's name taken away)
    if ((f.rarity || 'none') !== (game.rarity || 'none')) e.rarity = f.rarity || 'none';
    if (f.kind && f.kind !== game.kind) e.kind = f.kind;
    if (f.type && f.type !== game.type) e.type = f.type;
    for (const k of Object.keys(FIELDS)) if (f[k] != null && f[k] !== game[k]) e[k] = f[k];
    if (Object.keys(e).length) work.parts[path] = e; else delete work.parts[path];
    if (target.dir && !$('edFolderRow').hidden) {
      const title = $('edFolder').value.trim();
      if (title !== (ctx.gameFolder(target.dir) || '')) work.folders[target.dir] = title; else delete work.folders[target.dir];
    }
  }
  $('edModel').addEventListener('change', () => { commit(); fill($('edModel').value); });
  $('edReset').addEventListener('click', () => {
    delete work.parts[target.path];
    if (target.dir && !$('edFolderRow').hidden) { delete work.folders[target.dir]; $('edFolder').value = ctx.gameFolder(target.dir) || ''; }
    fill(target.path);
  });
  $('edSave').addEventListener('click', async () => {
    commit();
    const doc = { about: work.about || ABOUT, parts: sorted(work.parts), folders: sorted(work.folders) };
    $('edSave').disabled = true;
    $('edErr').textContent = '';
    try {
      await ctx.save(doc);
      close();
      ctx.status(`Saved: ${ctx.label(target.path)}`);
    } catch (err) {
      const msg = `Not saved: ${err.message || err}`;
      $('edErr').textContent = msg;
      $('edErr').title = msg;
      ctx.status(msg, true);
    } finally {
      $('edSave').disabled = false;
    }
  });
  for (const b of dlg.querySelectorAll('[data-close]')) b.addEventListener('click', close);
  dlg.addEventListener('mousedown', (e) => { if (e.target === dlg) close(); });
  // (the app's keys wait while it is open, wherever the focus is: typing a name moved the camera, and a
  // click on its title sent Delete to the builder behind it)
  document.addEventListener('keydown', (e) => {
    if (dlg.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Enter' && e.target.tagName === 'INPUT' && dlg.contains(e.target)) { e.preventDefault(); $('edSave').click(); }
    e.stopPropagation();
  }, true);
}

const ABOUT = "The creator's fixes over names.json and stats.json, keyed by model file: only what differs from the game's data (a name, a rarity, a kind, a type, stats). 'folders' titles part folders. Made in the app (right-click a part: Edit…) in the creator's own copy; it ships with the app.";
const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
