// Barkod okuyucu + ISBN ile kitap bilgisi bulma.
// Sıra: 1) cihazdaki ISBN hafızası (daha önce elle girilen kitaplar), 2) Google Books + Open Library.
// Bulunamazsa Kitapyurdu / Google vb. arama bağlantıları gösterilir (Ayarlar'dan seçilir).
import * as DB from './db.js?v=3.6.8';
import { $, esc, openSheet, closeSheet, pickFiles, fileToDataUrl, toast } from './ui.js?v=3.6.8';

const LIB = 'lib/html5-qrcode.min.js?v=2.3.8';
let libLoad = null;
function loadLib() {
  if (window.__Html5QrcodeLibrary__) return Promise.resolve(window.__Html5QrcodeLibrary__);
  libLoad = libLoad || new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = LIB;
    s.onload = () => resolve(window.__Html5QrcodeLibrary__);
    s.onerror = () => { libLoad = null; reject(new Error('Barkod okuyucu yüklenemedi')); };
    document.head.appendChild(s);
  });
  return libLoad;
}

export function cleanIsbn(s) { return String(s || '').replace(/[^0-9Xx]/g, '').toUpperCase(); }
export function validIsbn(s) {
  const c = cleanIsbn(s);
  if (c.length === 13 && /^\d{13}$/.test(c)) {
    const sum = [...c].reduce((a, d, i) => a + Number(d) * (i % 2 ? 3 : 1), 0);
    return sum % 10 === 0;
  }
  if (c.length === 10 && /^\d{9}[\dX]$/.test(c)) {
    const sum = [...c].reduce((a, d, i) => a + (d === 'X' ? 10 : Number(d)) * (10 - i), 0);
    return sum % 11 === 0;
  }
  return false;
}
const isBookCode = (code) => /^97[89]\d{10}$/.test(code) && validIsbn(code);

/**
 * Tam ekran kamera açıp kitap barkodunu okur. Döner: ISBN (string) ya da null (iptal).
 * Android Chrome'da telefonun yerleşik barkod algılayıcısı (BarcodeDetector) kullanılır; yoksa (ör. iPhone)
 * html5-qrcode kütüphanesi yalnızca çerçevenin içini tarar.
 * 3.6.8: çerçeve içini büyüterek ayrıca tarama, yakınlaştırma düğmeleri (1×/2×/3×), arka kameralar arasında
 * geçiş (seçim cihazda hatırlanır), ekrana dokununca yeniden odaklama.
 */
export function scanBarcode() {
  return new Promise((resolve) => {
    const st = DB.getSettings();
    let finished = false;
    let stream = null, track = null, libScanner = null, timer = null;
    let lastWarn = 0, frame = 0;
    const stopAll = async () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (stream) stream.getTracks().forEach((t) => t.stop());
      stream = null; track = null;
      if (libScanner) { try { if (libScanner.isScanning) await libScanner.stop(); libScanner.clear(); } catch (e) { /* yok say */ } libScanner = null; }
    };
    const finish = async (val) => { if (finished) return; finished = true; await stopAll(); resolve(val); };
    const s = openSheet({
      title: '📷 Barkod okut', full: true,
      body: `<div class="scan-stage" id="scan-stage"><video id="scan-video" playsinline muted autoplay></video><div id="scan-lib" class="scan-lib"></div>
          <div class="scan-guide"><i></i></div>
          <div class="scan-zoom" id="scan-zoom" hidden></div>
          <div class="scan-tip" id="scan-tip">Barkodu çerçeveye sığdırın, 15-20 cm uzakta tutun</div></div>
        <div class="scan-bar">
          <button class="btn" data-x="torch" hidden>🔦 Fener</button>
          <button class="btn" data-x="cam" hidden>🔄 Kamera</button>
          <button class="btn" data-x="file">🖼️ Fotoğraftan</button>
          <button class="btn" data-act="close-sheet">Vazgeç</button></div>`,
      onClose: () => finish(null),
    });
    const tip = (t) => { const m = $('#scan-tip', s); if (m) m.textContent = t; };
    const found = async (code) => {
      if (finished) return;
      if (st.scanVibrate && navigator.vibrate) navigator.vibrate(90);
      if (st.scanBeep) beep();
      await finish(code);
      closeSheet();
    };
    const other = () => { if (Date.now() - lastWarn > 2500) { lastWarn = Date.now(); tip('Bu bir kitap barkodu değil (978 ya da 979 ile başlamalı)'); } };
    // 8 sn okunamazsa ipucu
    setTimeout(() => { if (!finished) tip('Okunmuyorsa: biraz uzaklaştırın, 🔍 2× deneyin, ışığı artırın ya da 🔄 Kamera ile değiştirin'); }, 8000);

    const camConstraints = () => {
      const v = { width: { ideal: 1920 }, height: { ideal: 1080 }, advanced: [{ focusMode: 'continuous' }] };
      if (st.scanCam) v.deviceId = { exact: st.scanCam }; else v.facingMode = { ideal: 'environment' };
      return v;
    };

    const startNative = async () => {
      const video = $('#scan-video', s);
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: camConstraints() }); }
      catch (e) { if (!st.scanCam) throw e; DB.setSettings({ scanCam: '' }); st.scanCam = ''; stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: camConstraints() }); }
      if (finished) { stopAll(); return; }
      video.srcObject = stream;
      await video.play().catch(() => {});
      track = stream.getVideoTracks()[0];
      tuneTrack(track, s);
      setupCamSwitch(s, track, () => restart());
      video.onclick = () => refocus(track);
      const det = new window.BarcodeDetector({ formats: ['ean_13'] });
      const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
      const loop = async () => {
        if (finished) return;
        try {
          if (video.readyState >= 2 && video.videoWidth) {
            // tek karede tüm görüntü, çift karede çerçevenin içi (büyütülmüş): küçük/uzak barkodlar da okunur
            let src = video;
            if (frame++ % 2) {
              const vw = video.videoWidth, vh = video.videoHeight, w = Math.round(vw * 0.8), h = Math.round(vh * 0.45);
              cv.width = Math.min(1600, w * 1.6); cv.height = Math.round(cv.width * h / w);
              cx.drawImage(video, (vw - w) / 2, (vh - h) / 2, w, h, 0, 0, cv.width, cv.height);
              src = cv;
            }
            const codes = await det.detect(src);
            const book = codes.find((c) => isBookCode(c.rawValue));
            if (book) { found(book.rawValue); return; }
            if (codes.length) other();
          }
        } catch (e) { /* bir kare atlandı */ }
        timer = setTimeout(loop, 50);
      };
      loop();
    };

    const startLib = async () => {
      const L = await loadLib();
      if (finished) return;
      const v = $('#scan-video', s); if (v) v.remove();
      libScanner = new L.Html5Qrcode('scan-lib', { formatsToSupport: [L.Html5QrcodeSupportedFormats.EAN_13], experimentalFeatures: { useBarCodeDetectorIfSupported: true }, verbose: false });
      const vc = camConstraints();
      await libScanner.start(
        st.scanCam ? { deviceId: { exact: st.scanCam } } : { facingMode: 'environment' },
        // yalnızca çerçevenin içi taranır (tüm görüntüyü taramaktan çok daha hızlı ve isabetli)
        { fps: 15, disableFlip: true, videoConstraints: vc,
          qrbox: (w, h) => ({ width: Math.max(160, Math.round(w * 0.86)), height: Math.max(80, Math.round(Math.min(h * 0.4, w * 0.5))) }) },
        (text) => { if (isBookCode(text)) found(text); else other(); },
        () => {},
      );
      try {
        const caps = libScanner.getRunningTrackCapabilities() || {};
        const apply = (c) => libScanner.applyVideoConstraints({ advanced: [c] });
        if (caps.torch) showTorch(s, (on) => apply({ torch: on }));
        if (caps.zoom) showZoom(s, caps.zoom, (z) => apply({ zoom: z }));
      } catch (e) { /* yok */ }
      const vid = $('#scan-lib video', s); const tr = vid && vid.srcObject && vid.srcObject.getVideoTracks()[0];
      if (tr) { setupCamSwitch(s, tr, () => restart()); vid.onclick = () => refocus(tr); }
    };

    const start = () => nativeSupported().then((native) => (native ? startNative() : startLib())).catch((err) => {
      const denied = /Permission|NotAllowed|denied/i.test(String(err && (err.name || err.message || err)));
      $('#scan-stage', s).innerHTML = `<div class="banner coral" style="margin:16px">${denied
        ? 'Kamera izni verilmedi. Tarayıcı ayarlarından bu siteye kamera izni verin ya da “Fotoğraftan”ı kullanın.'
        : 'Kamera açılamadı. “Fotoğraftan” ile barkodun fotoğrafını seçebilir ya da ISBN\'i elle yazabilirsiniz.'}</div>`;
    });
    // kamera değişince akışı yeniden başlat
    const restart = async () => {
      st.scanCam = DB.getSettings().scanCam || '';
      if (timer) { clearTimeout(timer); timer = null; }
      if (stream) stream.getTracks().forEach((t) => t.stop());
      stream = null; track = null;
      if (libScanner) { try { if (libScanner.isScanning) await libScanner.stop(); libScanner.clear(); } catch (e) { /* yok say */ } libScanner = null; }
      if (finished) return;
      if (!$('#scan-video', s) && !(await nativeSupported())) { /* kütüphane kendi videosunu kurar */ }
      else if (!$('#scan-video', s)) { const v = document.createElement('video'); v.id = 'scan-video'; v.setAttribute('playsinline', ''); v.muted = true; v.autoplay = true; $('#scan-stage', s).prepend(v); }
      tip('Kamera değiştirildi');
      start();
    };
    start();

    $('[data-x="file"]', s).onclick = async () => {
      const [f] = await pickFiles();
      if (!f) return;
      try { const code = await decodeFile(f); if (code) found(code); else tip('Fotoğrafta kitap barkodu bulunamadı. Daha yakından ve net çekin.'); }
      catch (e) { tip('Fotoğrafta kitap barkodu bulunamadı.'); }
    };
  });
}

let nativeCheck = null;
function nativeSupported() {
  if (!('BarcodeDetector' in window) || !navigator.mediaDevices) return Promise.resolve(false);
  nativeCheck = nativeCheck || window.BarcodeDetector.getSupportedFormats().then((f) => f.includes('ean_13')).catch(() => false);
  return nativeCheck;
}

/** Sürekli odak, hafif yakınlaştırma, fener ve yakınlaştırma düğmeleri */
function tuneTrack(track, s) {
  let caps = {};
  try { caps = track.getCapabilities ? track.getCapabilities() : {}; } catch (e) { /* yok */ }
  const adv = {};
  if (caps.focusMode && caps.focusMode.includes('continuous')) adv.focusMode = 'continuous';
  if (Object.keys(adv).length) track.applyConstraints({ advanced: [adv] }).catch(() => {});
  if (caps.torch) showTorch(s, (on) => track.applyConstraints({ advanced: [{ torch: on }] }));
  if (caps.zoom) showZoom(s, caps.zoom, (z) => track.applyConstraints({ advanced: [{ zoom: z }] }));
}
/** 1× / 2× / 3× düğmeleri (kameranın desteklediği kadar). Başlangıç: 1,5× (kitap barkodu küçük; biraz uzaktan tutunca odak tutar) */
function showZoom(s, zc, apply) {
  const box = $('#scan-zoom', s); if (!box || !zc || !(zc.max > (zc.min || 1))) return;
  const min = zc.min || 1, max = zc.max;
  const steps = [1, 2, 3].filter((z) => z >= min && z <= max);
  if (steps.length < 2) return;
  const set = (z) => { Promise.resolve(apply(z)).catch(() => {}); box.querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.z) === Math.round(z))); };
  box.innerHTML = steps.map((z) => `<button type="button" data-z="${z}">${z}×</button>`).join('');
  box.hidden = false;
  box.querySelectorAll('button').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); set(Number(b.dataset.z)); }; });
  set(Math.min(max, Math.max(min, 1.5)));
}
/** Dokununca yeniden odakla (destekleyen telefonlarda) */
function refocus(track) {
  let caps = {};
  try { caps = track.getCapabilities ? track.getCapabilities() : {}; } catch (e) { return; }
  const m = caps.focusMode || [];
  if (m.includes('single-shot')) track.applyConstraints({ advanced: [{ focusMode: 'single-shot' }] }).then(() => setTimeout(() => { if (m.includes('continuous')) track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {}); }, 1200)).catch(() => {});
}
/** Birden çok arka kamera varsa 🔄 Kamera: sıradakine geçer, seçim cihazda hatırlanır */
async function setupCamSwitch(s, track, restart) {
  const b = $('[data-x="cam"]', s); if (!b || !navigator.mediaDevices.enumerateDevices) return;
  let cams = [];
  try { cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput'); } catch (e) { return; }
  const back = cams.filter((d) => /back|rear|environment|arka/i.test(d.label));
  const list = back.length >= 2 ? back : cams;
  if (list.length < 2) return;
  const cur = (track.getSettings && track.getSettings().deviceId) || '';
  b.hidden = false;
  b.onclick = () => {
    const i = list.findIndex((d) => d.deviceId === cur);
    const next = list[(i + 1) % list.length];
    DB.setSettings({ scanCam: next.deviceId });
    restart();
  };
}
function showTorch(s, apply) {
  const b = $('[data-x="torch"]', s); if (!b) return;
  let on = false;
  b.hidden = false;
  b.onclick = () => { on = !on; Promise.resolve(apply(on)).catch(() => {}); b.classList.toggle('primary', on); };
}
let audioCtx = null;
function beep() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = 1450; o.type = 'sine';
    g.gain.setValueAtTime(0.18, audioCtx.currentTime); g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.14);
    o.connect(g); g.connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + 0.15);
  } catch (e) { /* ses yok */ }
}

async function decodeFile(file) {
  if ('BarcodeDetector' in window) {
    try {
      const det = new window.BarcodeDetector({ formats: ['ean_13'] });
      const codes = await det.detect(await createImageBitmap(file));
      const c = codes.find((x) => isBookCode(x.rawValue));
      if (c) return c.rawValue;
    } catch (e) { /* kütüphaneye düş */ }
  }
  const L = await loadLib();
  let holder = document.getElementById('qr-file-holder');
  if (!holder) { holder = document.createElement('div'); holder.id = 'qr-file-holder'; holder.style.display = 'none'; document.body.appendChild(holder); }
  const sc = new L.Html5Qrcode('qr-file-holder', { formatsToSupport: [L.Html5QrcodeSupportedFormats.EAN_13], verbose: false });
  try {
    const text = await sc.scanFile(file, false);
    return isBookCode(text) ? text : null;
  } finally { try { sc.clear(); } catch (e) { /* yok say */ } }
}

// ---- ISBN ile kitap bilgisi ----
async function fromOpenLibrary(isbn) {
  const r = await fetch(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`);
  const j = await r.json();
  const d = j[`ISBN:${isbn}`];
  if (!d) return null;
  return {
    title: d.title || '', subtitle: d.subtitle || '',
    author: (d.authors || []).map((a) => a.name).join(', '),
    publisher: (d.publishers || []).map((p) => p.name).join(', '),
    year: ((d.publish_date || '').match(/\d{4}/) || [''])[0],
    pages: d.number_of_pages || '',
    city: ((d.publish_places || [])[0] || {}).name || '',
    categories: (d.subjects || []).slice(0, 4).map((x) => x.name).join(', '),
    coverUrl: d.cover && (d.cover.large || d.cover.medium || d.cover.small),
  };
}
async function fromGoogle(isbn) {
  // Google anahtarsız isteklerde zaman zaman "sorgu sınırı doldu" (429) döner: kısa bir beklemeyle bir kez daha dene
  let r = await fetch(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}`);
  if (r.status === 429 || r.status >= 500) { await new Promise((ok) => setTimeout(ok, 1500)); r = await fetch(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}`); }
  if (!r.ok) throw new Error('google-' + r.status);
  const j = await r.json();
  const v = j.items && j.items[0] && j.items[0].volumeInfo;
  if (!v) return null;
  const img = v.imageLinks && (v.imageLinks.thumbnail || v.imageLinks.smallThumbnail || '');
  return {
    title: v.title || '', subtitle: v.subtitle || '',
    author: (v.authors || []).join(', '),
    publisher: v.publisher || '',
    year: ((v.publishedDate || '').match(/\d{4}/) || [''])[0],
    pages: v.pageCount || '',
    categories: (v.categories || []).join(', '),
    language: v.language || '',
    description: (v.description || '').replace(/<[^>]+>/g, ''),
    coverUrl: img ? img.replace('http://', 'https://').replace('&edge=curl', '') : '',
  };
}

/** İki kaynağa birden sorar, bilgileri birleştirir. Bulunamazsa null döner. */
export async function lookupIsbn(isbn) {
  const clean = cleanIsbn(isbn);
  if (clean.length !== 10 && clean.length !== 13) throw new Error('ISBN 10 ya da 13 haneli olmalı.');
  const memo = localInfo(clean);
  if (memo) return memo;
  const [ol, gb] = await Promise.allSettled([fromOpenLibrary(clean), fromGoogle(clean)]);
  const a = ol.status === 'fulfilled' ? ol.value : null;
  const b = gb.status === 'fulfilled' ? gb.value : null;
  if (!a && !b) {
    if (ol.status === 'rejected' && gb.status === 'rejected') throw new Error('Kitap servislerine ulaşılamadı. İnternet bağlantınızı kontrol edin.');
    // Open Library'de yok ama Google yanıt vermedi: "bulunamadı" demek yanlış olur
    if (gb.status === 'rejected') return { isbn: clean, unavailable: true };
    return null;
  }
  const out = { isbn: clean };
  const keys = ['title', 'subtitle', 'author', 'publisher', 'year', 'pages', 'city', 'categories', 'language', 'description'];
  // Google Books Türkçe kitaplarda genelde daha doğru; önce onu, eksikleri Open Library'den al
  keys.forEach((k) => { out[k] = (b && b[k]) || (a && a[k]) || ''; });
  out.coverUrls = [a && a.coverUrl, b && b.coverUrl].filter(Boolean);
  return out;
}

// ---- ISBN hafızası: elle girilen bilgiler cihazda (ve yedekte) saklanır ----
const MEMO_FIELDS = ['title', 'subtitle', 'author', 'translator', 'publisher', 'city', 'year', 'edition', 'pages', 'categories', 'description', 'cover'];
function localInfo(isbn) {
  const m = DB.getIsbnMemo(isbn);
  const b = DB.books().filter((x) => x.isbn && cleanIsbn(x.isbn) === isbn).sort((x, y) => (y.updatedAt || '').localeCompare(x.updatedAt || ''))[0];
  const src = b || m;
  if (!src || !src.title) return null;
  const out = { isbn, fromMemo: true };
  MEMO_FIELDS.forEach((k) => { out[k] = src[k] || (m && m[k]) || ''; });
  out.coverUrls = [];
  return out;
}
/** Kitap kaydedildiğinde ISBN hafızasını günceller */
export async function rememberBook(b) {
  const isbn = cleanIsbn(b.isbn);
  if (!isbn || !b.title) return;
  const rec = { ...(DB.getIsbnMemo(isbn) || {}), id: isbn };
  MEMO_FIELDS.forEach((k) => { if (b[k]) rec[k] = b[k]; });
  if (rec.cover && rec.cover.length > 120000) delete rec.cover; // çok büyük kapakları hafızaya alma
  await DB.save('isbnmemo', rec);
}

/** Kitap bulunamayınca gösterilecek arama bağlantıları */
export const SEARCH_SITES = {
  kitapyurdu: { l: "Kitapyurdu'nda ara", u: (i) => `https://www.kitapyurdu.com/index.php?route=product/search&filter_name=${i}` },
  google: { l: "Google'da ara", u: (i) => `https://www.google.com/search?q=${i}` },
  dr: { l: "D&R'da ara", u: (i) => `https://www.dr.com.tr/search?q=${i}` },
  idefix: { l: "İdefix'te ara", u: (i) => `https://www.idefix.com/search?q=${i}` },
  nadir: { l: "Nadir Kitap'ta ara", u: (i) => `https://www.nadirkitap.com/kitapara_search.html?kelime=${i}` },
  amazontr: { l: "Amazon.com.tr'de ara", u: (i) => `https://www.amazon.com.tr/s?k=${i}` },
  amazon: { l: "Amazon.com'da ara", u: (i) => `https://www.amazon.com/s?k=${i}` },
};

// ---- Paylaşılan kitap sayfası (Kitapyurdu, D&R, Amazon, Google…) → form alanları ----
// Siteler sayfalarının başka uygulamalarca okunmasına izin vermez; telefonun "Paylaş" menüsü yalnızca sayfa başlığını,
// bağlantıyı (ve paylaşılan resmi) verir. Başlıktaki site adı atılır; "Ad - Yazar" biçimindeyse ikiye ayrılır.
const SITE_TAIL = /\s*[|\-–—:]\s*(kitapyurdu(\.com)?|d\s*&\s*r|dr\.com\.tr|amazon(\.com)?(\.tr)?|idefix(\.com)?|nadir\s*kitap|google(\s*(arama|search|books|kitaplar))?)\b.*$/i;
export function parseShared(d) {
  const all = `${d.title || ''} ${d.text || ''} ${d.url || ''}`;
  const urlM = (d.url && /^https?:\/\//i.test(d.url) ? d.url : (all.match(/https?:\/\/[^\s<>"']+/) || [''])[0]);
  const isbnM = all.replace(/[-\s]/g, '').match(/97[89]\d{10}/g) || [];
  const isbn = isbnM.find((x) => validIsbn(x)) || '';
  let t = String(d.title || '').trim() || String(d.text || '').replace(/https?:\/\/\S+/g, '').trim();
  // Amazon başlıkları çoğunlukla "Amazon.com: Kitap Adı: ISBN: Yazar: Books" biçiminde olur
  const am = t.replace(/^amazon(\.com)?(\.tr)?\s*:\s*/i, '').match(/^(.+?)\s*:\s*(?:97[89]\d{10}|\d{9}[\dX])\s*:\s*(.+?)\s*:\s*(books|kitap(lar)?)\s*$/i);
  if (am) return { url: urlM, isbn, title: am[1].slice(0, 200), author: am[2].slice(0, 120) };
  t = t.replace(/^amazon(\.com)?(\.tr)?\s*:\s*/i, '').replace(SITE_TAIL, '').replace(/\s+(d\s*&\s*r|kitapyurdu(\.com)?|dr\.com\.tr)\s*$/i, '').replace(/\s*:\s*(books|kitap(lar)?)\s*$/i, '').replace(/\b97[89]\d{10}\b\s*:?/g, '').trim();
  const out = { url: urlM, isbn };
  const parts = t.split(/\s+[-–—]\s+/).map((x) => x.trim()).filter(Boolean);
  if (parts.length === 2 && parts[1].length < 60) { out.title = parts[0]; out.author = parts[1]; } else out.title = t;
  out.title = (out.title || '').slice(0, 200); out.author = (out.author || '').slice(0, 120);
  return out;
}
export function searchLinksHtml(isbn) {
  const keys = DB.getSettings().searchLinks || ['dr', 'google'];
  return keys.filter((k) => SEARCH_SITES[k]).map((k) => `<a class="btn sm" href="${SEARCH_SITES[k].u(cleanIsbn(isbn))}" target="_blank" rel="noopener">🔎 ${esc(SEARCH_SITES[k].l)}</a>`).join(' ');
}

/** Kapak görselini cihaza kaydedilebilir küçük bir görsele çevirir; olmazsa adresini döner. */
export async function fetchCover(urls) {
  for (const u of urls || []) {
    try {
      const r = await fetch(u, { mode: 'cors' });
      if (!r.ok) continue;
      const blob = await r.blob();
      if (blob.size < 1200) continue; // boş/yer tutucu görsel
      return await fileToDataUrl(blob, 480, 0.85);
    } catch (e) { /* sıradakini dene */ }
  }
  return (urls && urls[0]) || '';
}

/** Barkod okut → bilgileri bul. Döner: {isbn, info|null} ya da null (iptal). */
export async function scanAndLookup() {
  const code = await scanBarcode();
  if (!code) return null;
  toast(`Barkod okundu: ${code}. Bilgiler aranıyor…`, 2500);
  try { return { isbn: code, info: await lookupIsbn(code) }; }
  catch (err) { toast(err.message, 4500); return { isbn: code, info: null }; }
}
