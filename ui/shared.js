// Big answers from the host (textures, map data) as shared memory: the host writes the bytes where the
// page reads them. An ordinary https://xo.data answer goes through WebView2's own pipe in small pieces,
// 60 to 80 MB a second; this way it is more than ten times that. Without shared memory (an older
// WebView2) the same question goes the ordinary way.
const DATA = 'https://xo.data';
const webview = window.chrome?.webview;
let works = typeof webview?.releaseBuffer === 'function';
let seq = (Date.now() % 1e9) * 1000; // (a late answer to the page before a reload is nobody's)
const waiting = new Map(); // id -> { resolve, reject }
const ours = new WeakSet(); // the buffers that are shared memory

if (works) {
  webview.addEventListener('sharedbufferreceived', (e) => {
    const { shared, size } = e.additionalData || {}, w = waiting.get(shared), buf = e.getBuffer();
    if (!w) return webview.releaseBuffer(buf);
    waiting.delete(shared);
    ours.add(buf);
    w.resolve({ buf, size });
  });
  webview.addEventListener('message', (e) => {
    const m = e.data, w = m && m.shared && waiting.get(m.shared);
    if (!w) return;
    waiting.delete(m.shared);
    if (m.status === 0) w.resolve(null); // (it could not make any)
    else w.reject(new Error(m.error || `HTTP ${m.status}`));
  });
}

// An answer's bytes: { buf, size }. buf can be longer than the answer (whole memory pages).
export async function bigAnswer(url) {
  if (works && url.startsWith(DATA + '/')) {
    const a = await new Promise((resolve, reject) => {
      const id = ++seq;
      waiting.set(id, { resolve, reject });
      webview.postMessage({ shared: id, url: url.slice(DATA.length) });
    });
    if (a) return a;
    works = false;
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error((await r.text()) || `HTTP ${r.status}`);
  const buf = await r.arrayBuffer();
  return { buf, size: buf.byteLength };
}
export const bigBuf = async (url) => (await bigAnswer(url)).buf;

// The page is done with an answer: its memory goes back at once (else when the page next tidies up).
export function letGo(buf) {
  if (buf && ours.delete(buf)) webview.releaseBuffer(buf);
}

// Once the graphics card has a texture, the page's own copy of its pixels goes. Its settings must be
// final by then: three.js makes a texture anew, from its pixels, for another wrap or filter.
export function dropPixels(tex, buf = null) {
  tex.onUpdate = () => {
    tex.onUpdate = null;
    tex.source.dataReady = false; // (nothing is sent for it again)
    for (const m of tex.mipmaps || []) m.data = null;
    if (tex.image?.data) tex.image.data = null;
    letGo(buf);
  };
}
