const CATS = {
  meals: { label: "Meals", icon: "🍔" },
  items: { label: "Items", icon: "🛍️" },
  events: { label: "Events", icon: "🎉" },
};
const EASE = { green: "Easy", orange: "Medium", red: "Hard" };

// Per-tab state. `offers` holds the general results plus anything new that searches added.
const tabs = Object.fromEntries(Object.keys(CATS).map((c) => [c, {
  offers: [], loading: false, error: "", place: "", reqId: 0, view: null,
  filter: "",                 // current text in the search box (instant filter)
  search: null,               // { q, running, added, error } for the latest background search
  searchId: 0,
}]));
const state = { tab: "meals", center: null, markers: [] };

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : null);

// ---------- text matching & string similarity ----------
const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const words = (s) => norm(s).split(" ").filter(Boolean);

// "pizza" matches "pizzeria", "book" matches "bookshop"/"books": shared prefix of (shorter word - 1), min 3 chars.
function wordMatch(q, w) {
  if (w.includes(q)) return true;
  let i = 0;
  while (i < q.length && i < w.length && q[i] === w[i]) i++;
  return i >= Math.max(3, Math.min(q.length, w.length) - 1);
}
function textMatch(o, query) {
  const qs = words(query);
  if (!qs.length) return true;
  const ws = words(`${o.title} ${o.venue} ${o.description} ${o.address}`);
  return qs.every((q) => ws.some((w) => wordMatch(q, w)));
}

// Sørensen–Dice coefficient on character bigrams (0 = different, 1 = identical).
function dice(a, b) {
  a = norm(a).replace(/ /g, ""); b = norm(b).replace(/ /g, "");
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = new Map();
  for (let i = 0; i < a.length - 1; i++) { const g = a.slice(i, i + 2); grams.set(g, (grams.get(g) || 0) + 1); }
  let hit = 0;
  for (let i = 0; i < b.length - 1; i++) { const g = b.slice(i, i + 2); const n = grams.get(g); if (n) { hit++; grams.set(g, n - 1); } }
  return (2 * hit) / (a.length + b.length - 2);
}
const metres = (a, b) => 111_320 * Math.hypot(a.latitude - b.latitude, (a.longitude - b.longitude) * Math.cos(a.latitude * Math.PI / 180));

// Same offer if the venue names are near-identical and the title is similar or the pins are on top of each other.
// Venue similarity; "Pizza Casa" vs "Pizza Casa Bologna" counts as the same venue (one name contains the other).
function venueSim(a, b) {
  const x = norm(a), y = norm(b);
  if (x.length >= 5 && y.length >= 5 && (x.includes(y) || y.includes(x))) return 1;
  return dice(a, b);
}

function sameOffer(a, b) {
  const venue = venueSim(a.venue, b.venue);
  if (venue >= 0.8 && (dice(a.title, b.title) >= 0.4 || metres(a, b) < 60)) return true;
  if (dice(`${a.venue} ${a.title}`, `${b.venue} ${b.title}`) >= 0.8) return true;
  return !!a.url && a.url === b.url && venue >= 0.6;
}

// ---------- map ----------
// zoomSnap 0 = any zoom level, so the start view can match the start radius exactly
const map = L.map("map", { zoomControl: false, zoomSnap: 0, zoomDelta: 1 }).setView([48.8, 9], 4);
const START_RADIUS_KM = 1.5; // search radius when the app opens (and after ◎)
L.control.zoom({ position: "bottomright" }).addTo(map);
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "&copy; OpenStreetMap contributors" }).addTo(map);
const layer = L.layerGroup().addTo(map);
let meMarker = null;
// The legend sits above the map; hide it while an offer popup is open so it doesn't cover the popup.
map.on("popupopen", () => $(".legend").classList.add("hidden-by-popup"));
map.on("popupclose", () => $(".legend").classList.remove("hidden-by-popup"));

// ---------- touch gestures ----------
// On the map itself Leaflet handles one-finger panning and two-finger pinch zoom.
// Added here:
//  1) On an offer panel (Leaflet keeps touches on a popup away from the map):
//     one finger = move the map (the panel moves with it), two fingers = pinch zoom.
//  2) Everywhere (map and panel): tap, then tap again and drag: down = zoom in, up = zoom out.
//     A plain double tap (no drag) zooms in one level.
// The photo slideshow keeps its native sideways swipe (touch-action: pan-x -> pointercancel here).
const mapEl = map.getContainer();
const clampZoom = (z) => Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), z));
const toPoint = (x, y) => map.mouseEventToContainerPoint({ clientX: x, clientY: y });
// Stop a map that is still gliding: only the pan animation (map.stop() would reset the view to a
// stale centre with this map's fractional zoom).
const stopGlide = () => map._panAnim?.stop();

// The click that follows a gesture must not open a link or close the panel.
let swallowClicksUntil = 0;
const swallowNextClick = (e) => { swallowClicksUntil = e.timeStamp + 400; };
mapEl.addEventListener("click", (e) => {
  if (e.timeStamp > swallowClicksUntil) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);

// 1) offer panel: one finger moves the map, two fingers zoom
function enablePanelGestures(el) {
  if (!el || el._gestures) return;
  el._gestures = true;
  const pts = new Map(); // pointerId -> { x, y } of the fingers on the panel
  let pan = null;        // { last, start, moved, samples }
  let pinch = null;      // { d0, z0 }
  const fingers = () => [...pts.values()];
  const spread = () => { const [a, b] = fingers(); return Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)); };
  const middle = () => { const [a, b] = fingers(); return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };

  el.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.target.closest(".slides-nav")) return; // photo arrows are plain buttons
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    stopGlide();
    if (pts.size === 2) { // second finger: pinch instead of moving
      pan = null;
      pinch = { d0: spread(), z0: map.getZoom() };
      el.classList.add("dragging");
      for (const id of pts.keys()) { try { el.setPointerCapture(id); } catch {} }
    } else if (pts.size === 1) {
      const p = { x: e.clientX, y: e.clientY };
      pan = { start: p, last: p, moved: false, samples: [{ ...p, t: e.timeStamp }] };
    }
  });

  el.addEventListener("pointermove", (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pts.size >= 2) { // apart = zoom in, together = zoom out, around the point between the fingers
      const m = middle();
      map.setZoomAround(toPoint(m.x, m.y), clampZoom(pinch.z0 + Math.log2(spread() / pinch.d0)), { animate: false });
      return;
    }
    if (!pan) return;
    if (!pan.moved) {
      if (Math.hypot(e.clientX - pan.start.x, e.clientY - pan.start.y) < 6) return; // still a tap
      pan.moved = true;
      try { el.setPointerCapture(e.pointerId); } catch {} // keeps following the finger outside the panel
      el.classList.add("dragging");
    }
    map.panBy([pan.last.x - e.clientX, pan.last.y - e.clientY], { animate: false });
    pan.last = { x: e.clientX, y: e.clientY };
    pan.samples.push({ x: e.clientX, y: e.clientY, t: e.timeStamp });
    pan.samples = pan.samples.filter((s) => e.timeStamp - s.t <= 100);
  });

  const lift = (e, flick) => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (pinch) { // pinch ends when a finger lifts; the other finger doesn't start a move
      if (pts.size < 2) { pinch = null; pan = null; el.classList.remove("dragging"); swallowNextClick(e); }
      return;
    }
    if (!pan) return;
    if (pan.moved && flick && pan.samples.length > 1) {
      const a = pan.samples[0], b = pan.samples[pan.samples.length - 1];
      const dt = b.t - a.t;
      if (dt >= 20) { // too short to judge the speed -> no glide
        const vx = (b.x - a.x) / dt, vy = (b.y - a.y) / dt; // px per ms
        let gx = -vx * 220, gy = -vy * 220;
        const len = Math.hypot(gx, gy), MAX_GLIDE = 350; // a hard flick glides at most 350 px
        if (len > MAX_GLIDE) { gx *= MAX_GLIDE / len; gy *= MAX_GLIDE / len; }
        if (Math.hypot(vx, vy) > 0.3) map.panBy([gx, gy], { animate: true, duration: 0.45, easeLinearity: 0.2 });
      }
    }
    if (pan.moved) swallowNextClick(e);
    el.classList.remove("dragging");
    pan = null;
  };
  el.addEventListener("pointerup", (e) => lift(e, true));
  el.addEventListener("pointercancel", (e) => lift(e, false)); // e.g. the slideshow took over a sideways swipe
}
map.on("popupopen", (e) => enablePanelGestures(e.popup.getElement()));

// 2) tap, then tap again and drag: down = zoom in, up = zoom out (replaces Leaflet's double-tap zoom)
map.doubleClickZoom.disable();
const TAP_GAP_MS = 320, TAP_SLOP_PX = 40, PX_PER_ZOOM_LEVEL = 120;
let downAt = null;  // the current primary finger: where/when it went down
let lastTap = null; // the last quick tap: { x, y, t }
let tapZoom = null; // active second-tap gesture: { id, x, y, z0, moved }
const endTapZoom = () => { tapZoom = null; map.dragging.enable(); };

mapEl.addEventListener("pointerdown", (e) => {
  if (e.pointerType === "mouse" && e.button !== 0) return;
  if (!e.isPrimary) { if (tapZoom && !tapZoom.moved) endTapZoom(); return; } // a second finger: that's a pinch
  if (e.target.closest(".leaflet-control, .slides-nav, .leaflet-popup-close-button")) { lastTap = null; return; }
  downAt = { x: e.clientX, y: e.clientY, t: e.timeStamp };
  if (lastTap && e.timeStamp - lastTap.t < TAP_GAP_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < TAP_SLOP_PX) {
    tapZoom = { id: e.pointerId, x: e.clientX, y: e.clientY, z0: map.getZoom(), moved: false };
    lastTap = null;
    stopGlide();
    map.dragging.disable(); // this finger zooms, it doesn't move the map
    try { mapEl.setPointerCapture(e.pointerId); } catch {}
    e.stopPropagation();    // the panel must not start a move either
  }
}, true);

mapEl.addEventListener("pointermove", (e) => {
  if (!tapZoom || e.pointerId !== tapZoom.id) return;
  e.stopPropagation();
  const dy = e.clientY - tapZoom.y;
  if (!tapZoom.moved && Math.abs(dy) < 6) return;
  tapZoom.moved = true;
  map.setZoomAround(toPoint(tapZoom.x, tapZoom.y), clampZoom(tapZoom.z0 + dy / PX_PER_ZOOM_LEVEL), { animate: false });
}, true);

const pointerEnded = (e) => {
  if (tapZoom && e.pointerId === tapZoom.id) {
    e.stopPropagation();
    if (!tapZoom.moved && e.type === "pointerup") // plain double tap: one level in
      map.setZoomAround(toPoint(tapZoom.x, tapZoom.y), clampZoom(map.getZoom() + 1));
    swallowNextClick(e);
    endTapZoom();
    return;
  }
  if (!e.isPrimary) return;
  const quickTap = e.type === "pointerup" && downAt && e.timeStamp - downAt.t < 250 &&
    Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) < 10;
  lastTap = quickTap ? { x: e.clientX, y: e.clientY, t: e.timeStamp } : null;
  downAt = null;
};
mapEl.addEventListener("pointerup", pointerEnded, true);
mapEl.addEventListener("pointercancel", pointerEnded, true);

fetch("api/config").then((r) => r.json()).then((c) => { if (c.demo) $("#demo").hidden = false; });

function pinIcon(emoji, ease, isNew) {
  return L.divIcon({ className: "", html: `<div class="pin ${ease}${isNew ? " new" : ""}"><span>${esc(emoji)}</span></div>`, iconSize: [30, 30], iconAnchor: [15, 30], popupAnchor: [0, -28] });
}

// ---------- rendering ----------
function visibleOffers() {
  const t = tabs[state.tab];
  const f = t.filter.trim();
  const fq = norm(f);
  // Filter first: keep text matches, plus offers the background search for this text returned.
  let list = f ? t.offers.filter((o) => textMatch(o, f) || o._queries?.includes(fq)) : t.offers.slice();
  if (state.center) {
    const c = { latitude: state.center.lat, longitude: state.center.lng };
    list.sort((a, b) => metres(a, c) - metres(b, c));
  }
  return list;
}

function renderStatus(shown) {
  const t = tabs[state.tab];
  const s = $("#status");
  const label = CATS[state.tab].label.toLowerCase();
  s.classList.toggle("err", !!t.error);
  if (!state.center) return; // location messages are set by locate()
  if (t.loading) { s.innerHTML = `<span class="spinner"></span>Finding student ${label} near ${esc(t.place || "you")}… (can take up to a minute)`; return; }
  if (t.error) { s.innerHTML = `${esc(t.error)} <button id="retry">Retry</button>`; $("#retry").onclick = () => loadGeneral(state.tab); return; }

  const f = t.filter.trim();
  let html = f
    ? `${shown} of ${t.offers.length} ${label} offers match “${esc(f)}”`
    : t.offers.length ? `${t.offers.length} ${label} offers near ${esc(t.place || "you")}` : `No student ${label} offers found nearby right now.`;
  const sr = t.search;
  if (f && sr && norm(sr.q) === norm(f)) {
    if (sr.running) html += ` · <span class="spinner"></span>searching the web for more…`;
    else if (sr.error) html += ` · web search failed`;
    else html += sr.added ? ` · <b>+${sr.added} new</b> from web search` : ` · no new offers from web search`;
  } else if (f) {
    html += ` · press Enter to search the web`;
  }
  s.innerHTML = html;
}

// Offers are shown only as pins on the map; tapping a pin opens its details (popup).
function render() {
  const cat = state.tab;
  layer.clearLayers();
  state.markers = [];
  for (const c of Object.keys(CATS)) {
    const b = document.querySelector(`[data-count=${c}]`);
    b.classList.toggle("loading", tabs[c].loading);
    b.innerHTML = tabs[c].loading ? '<span class="spinner"></span>' : tabs[c].offers.length || "";
  }
  const list = visibleOffers();
  for (const o of list) {
    const ease = EASE[o.ease] ? o.ease : "orange";
    const emoji = o.emoji || CATS[cat].icon; // the emoji Parallel picked for this offer
    const m = L.marker([o.latitude, o.longitude], { icon: pinIcon(emoji, ease, o._new), title: o.title, alt: o.title })
      // content is built when the popup opens, so photos that arrive later are included
      .bindPopup(() => offerDetails(o, cat), { maxWidth: 290, minWidth: 240, autoPanPadding: L.point(14, 70) });
    o._marker = m;
    m.addTo(layer);
    state.markers.push(m);
  }
  renderStatus(list.length);
}

// Details shown when an offer's pin is tapped.
function offerDetails(o, cat) {
  const url = safeUrl(o.url);
  const ease = EASE[o.ease] ? o.ease : "orange";
  const emoji = o.emoji || CATS[cat].icon;
  // "Take me there": Google Maps route from the user's current location to the pin (walking).
  const route = `https://www.google.com/maps/dir/?api=1&destination=${Number(o.latitude).toFixed(6)},${Number(o.longitude).toFixed(6)}&travelmode=walking`;
  const goBtn = `<a class="go-btn" href="${route}" target="_blank" rel="noopener">🧭 Take me there</a>`;
  const tags = [`<span class="ease ${ease}" title="${esc(o.ease_reason)}">${EASE[ease]}</span>`,
    o._new && `<span class="tag new">New from search</span>`,
    o.price_or_discount && `<span class="tag price">${esc(o.price_or_discount)}</span>`,
    o.valid_until && `<span class="tag">⏳ ${esc(o.valid_until)}</span>`].filter(Boolean).join("");
  return `<div class="offer ${ease}">
      <h4>${esc(emoji)} ${esc(o.title)}</h4>
      <div class="venue">${esc(o.venue)}</div>
      <div class="meta">${tags}</div>
      ${o.description ? `<p class="desc">${esc(o.description)}</p>` : ""}
      ${slideshow(o)}
      ${o.ease_reason ? `<div class="claim"><b>How to claim:</b> ${esc(o.ease_reason)}</div>` : ""}
      <div class="addr">📍 ${esc(o.address)}</div>
      <div class="card-actions">${goBtn}${url ? `<a class="src-link" href="${esc(url)}" target="_blank" rel="noopener">Source ↗</a>` : ""}</div>
    </div>`;
}

// ---------- photo slideshow (Parallel Image Search) ----------
// o._images: undefined = not requested, null = loading, [] = none found, [{url, page, title}] = photos
function slideshow(o) {
  if (o._images === null) return `<div class="slides loading"><span class="spinner"></span>Loading photos…</div>`;
  const imgs = (o._images || []).filter((im) => safeUrl(im.url));
  if (!imgs.length) return "";
  const slides = imgs.map((im) => {
    const page = safeUrl(im.page);
    const img = `<img src="${esc(im.url)}" alt="${esc(im.title)}" loading="lazy" referrerpolicy="no-referrer" onerror="slideFailed(this)">`;
    return page ? `<a class="slide" href="${esc(page)}" target="_blank" rel="noopener" title="${esc(im.title)}">${img}</a>` : `<div class="slide">${img}</div>`;
  }).join("");
  return `<div class="slides${imgs.length < 2 ? " single" : ""}">
      <div class="slides-track">${slides}</div>
      <button type="button" class="slides-nav prev" aria-label="Previous photo">‹</button>
      <button type="button" class="slides-nav next" aria-label="Next photo">›</button>
      <span class="slides-count">1 / ${imgs.length}</span>
    </div>`;
}

// A photo that can't be loaded (blocked, deleted) is removed; no photos left -> no slideshow.
window.slideFailed = (img) => {
  const box = img.closest(".slides");
  img.closest(".slide")?.remove();
  if (box) updateSlideCount(box);
};
function updateSlideCount(box) {
  const track = box.querySelector(".slides-track");
  const n = track.children.length;
  if (!n) return box.remove();
  const i = Math.min(n, Math.round(track.scrollLeft / Math.max(1, track.clientWidth)) + 1);
  box.querySelector(".slides-count").textContent = `${i} / ${n}`;
  box.classList.toggle("single", n < 2);
}
// arrows (delegated, popups are re-created on every open)
document.addEventListener("click", (e) => {
  const btn = e.target.closest(".slides-nav");
  if (!btn) return;
  const track = btn.closest(".slides").querySelector(".slides-track");
  track.scrollBy({ left: (btn.classList.contains("next") ? 1 : -1) * track.clientWidth, behavior: "smooth" });
});
// counter follows swiping (scroll events don't bubble, so listen in the capture phase)
document.addEventListener("scroll", (e) => {
  if (e.target.classList?.contains("slides-track")) updateSlideCount(e.target.closest(".slides"));
}, true);

// Once a tab has its offers: one image search per venue (server caches them per venue + city).
async function loadImages(cat) {
  const need = tabs[cat].offers.filter((o) => o._images === undefined && o.venue);
  if (!need.length) return;
  need.forEach((o) => { o._images = null; });
  refreshOpenPopup(need);
  const items = [...new Map(need.map((o) => [`${o.venue}|${o.address || ""}`, { venue: o.venue, address: o.address || "" }])).values()];
  let images = {};
  try {
    const session = localStorage.getItem(TOKEN_KEY);
    const r = await fetch("api/images", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session || auth.prefetchToken || ""}` },
      body: JSON.stringify({ items }),
    });
    if (r.ok) images = (await r.json()).images || {};
  } catch {}
  need.forEach((o) => { o._images = images[`${o.venue}|${o.address || ""}`] || []; });
  refreshOpenPopup(need);
}
function refreshOpenPopup(offers) {
  for (const o of offers) if (o._marker?.isPopupOpen()) o._marker.setPopupContent(() => offerDetails(o, state.tab));
}

// ---------- search area (= what the map shows) ----------
// Half of the visible map distance, in km. Uses the shorter side so the search circle fits on screen.
function visibleRadiusKm() {
  const b = map.getBounds(), c = map.getCenter();
  const width = map.distance([c.lat, b.getWest()], [c.lat, b.getEast()]);
  const height = map.distance([b.getNorth(), c.lng], [b.getSouth(), c.lng]);
  return Math.min(width, height) / 2 / 1000;
}


// Takes the map's current centre and zoom as the search area for all three tabs.
function setAreaFromMap(radiusKm) {
  const c = map.getCenter();
  state.center = { lat: c.lat, lng: c.lng };
  state.radiusKm = radiusKm ?? visibleRadiusKm();
  state.areaView = { center: c, zoom: map.getZoom() };
  $("#where").classList.remove("moved");
}

// ---------- data ----------
async function fetchOffers(cat, q) {
  const p = new URLSearchParams({
    category: cat, lat: state.center.lat.toFixed(5), lng: state.center.lng.toFixed(5), radius_km: state.radiusKm.toFixed(2),
  });
  if (q) p.set("q", q);
  const session = localStorage.getItem(TOKEN_KEY);
  const r = await fetch(`api/offers?${p}`, { headers: { Authorization: `Bearer ${session || auth.prefetchToken || ""}` } });
  const j = await r.json();
  if (r.status === 401 && session) { localStorage.removeItem(TOKEN_KEY); showAuth(); }
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

// General prompt for a tab (runs when the app opens).
async function loadGeneral(cat) {
  if (!state.center) return;
  const t = tabs[cat];
  const id = ++t.reqId;
  Object.assign(t, { loading: true, error: "", view: null });
  if (cat === state.tab) render();
  try {
    const j = await fetchOffers(cat);
    if (id !== t.reqId) return;
    // keep anything a search already added while this was loading
    const extra = t.offers.filter((o) => o._new);
    t.offers = (j.offers || []).concat(extra.filter((e) => !(j.offers || []).some((o) => sameOffer(o, e))));
    t.place = j.location?.short || "";
    // the exact place and distance the server put into the Parallel prompt
    if (j.location?.label) showWhere(j.location.label.replace(/\s*\([^)]*\)\s*$/, ""));
  } catch (e) {
    if (id !== t.reqId) return;
    t.error = `Couldn't load ${CATS[cat].label.toLowerCase()}: ${e.message}`;
  }
  t.loading = false;
  render();
  if (!t.error) loadImages(cat); // tab finished loading -> find photos of each venue
}

// Background search for the text in a tab's search box. New offers (by string similarity) are added to the map.
async function searchMore(cat, q) {
  const t = tabs[cat];
  const id = ++t.searchId;
  t.search = { q, running: true, added: 0, error: false };
  if (cat === state.tab) render();
  try {
    const j = await fetchOffers(cat, q);
    if (id !== t.searchId) return;
    const fq = norm(q);
    let added = 0;
    for (const found of j.offers || []) {
      const existing = t.offers.find((o) => sameOffer(o, found));
      if (existing) {
        (existing._queries ||= []).includes(fq) || existing._queries.push(fq); // keep it visible under this filter
      } else {
        t.offers.push({ ...found, _new: true, _queries: [fq] });
        added++;
      }
    }
    t.search = { q, running: false, added, error: false };
    if (added) loadImages(cat); // photos for the newly found offers too
  } catch {
    if (id !== t.searchId) return;
    t.search = { q, running: false, added: 0, error: true };
  }
  if (cat === state.tab) render();
}

// ---------- tabs ----------
// All tabs share one search area, so switching tabs keeps the map where the user put it.
function selectTab(cat) {
  state.tab = cat;
  document.body.dataset.tab = cat;
  document.querySelectorAll(".tab").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.cat === cat)));
  document.querySelectorAll(".search").forEach((f) => (f.hidden = f.dataset.cat !== cat));
  map.closePopup();
  render();
}
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => selectTab(b.dataset.cat)));

// Search box per tab: 1) typing filters the pins on the map instantly,
// 2) Enter also runs the explicit search prompt in the background and adds any new offers.
document.querySelectorAll(".search").forEach((form) => {
  const cat = form.dataset.cat;
  const input = form.querySelector("input");
  input.addEventListener("input", () => {
    tabs[cat].filter = input.value;
    render();
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    input.blur();
    const q = input.value.trim().slice(0, 80);
    tabs[cat].filter = q;
    if (!q || !state.center) return render();
    if (tabs[cat].search && norm(tabs[cat].search.q) === norm(q) && !tabs[cat].search.error) return render(); // already searched
    searchMore(cat, q);
  });
});

// ---------- location ----------
// The search area is always what the map shows: its centre becomes [My Location] ("close to [My Location]")
// in every Parallel prompt. The zoom (half the visible distance) only sets how detailed the address is
// and how far away offers may be before the server drops them; it is not part of the prompt.
// GPS is only used to put the map on the user when the app opens (or when they tap ◎).

// Reloads all three tabs for the area currently visible on the map.
function searchArea(radiusKm) {
  setAreaFromMap(radiusKm);
  for (const t of Object.values(tabs)) Object.assign(t, { offers: [], search: null, error: "", place: "" });
  map.closePopup();
  showWhere(`${state.center.lat.toFixed(4)}, ${state.center.lng.toFixed(4)}`);
  Object.keys(CATS).forEach(loadGeneral); // all three tabs load at once
}

// GPS position -> blue dot, map centred on it at street level, then search that area.
function start(lat, lng) {
  $("#consent").hidden = true;
  state.home = { lat, lng }; // the user's own location, used by "Reset Location"
  if (meMarker) meMarker.remove();
  meMarker = L.marker([lat, lng], { icon: L.divIcon({ className: "", html: '<div class="me"></div>', iconSize: [16, 16] }), interactive: false }).addTo(map);
  map.setView([lat, lng], 15, { animate: false });
  const zoom = 15 + Math.log2(visibleRadiusKm() / START_RADIUS_KM); // visible radius halves with each zoom level
  map.setView([lat, lng], zoom, { animate: false });
  searchArea(START_RADIUS_KM);
}

// "📍 Via Zamboni, Irnerio, Bologna · within 600 m · Update" under the search box
function showWhere(text) {
  const w = $("#where");
  w.hidden = false;
  const away = state.home && state.center &&
    map.distance([state.home.lat, state.home.lng], [state.center.lat, state.center.lng]) > Math.max(100, state.radiusKm * 100);
  w.innerHTML = `<span class="where-text">📍 ${esc(text)}</span><button id="relocate" title="Search the area shown on the map">Update</button>` +
    (away ? `<button id="reset-location" title="Back to your own location">Reset Location</button>` : "");
  $("#relocate").onclick = () => searchArea();
  if (away) $("#reset-location").onclick = resetLocation;
}

// "Reset Location": back to the user's own location, exactly like when the app starts (1.5 km around them).
// Uses a fresh GPS fix when possible, otherwise the position from the start.
function resetLocation() {
  const home = state.home;
  if (new URLSearchParams(location.search).has("lat") || !navigator.geolocation) return start(home.lat, home.lng);
  navigator.geolocation.getCurrentPosition(
    (pos) => start(pos.coords.latitude, pos.coords.longitude),
    () => start(home.lat, home.lng),
    { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }
  );
}

// When the user pans or zooms away from the searched area, highlight "Update".
map.on("moveend", () => {
  const v = state.areaView;
  if (!v) return;
  const moved = map.getZoom() !== v.zoom || map.distance(map.getCenter(), v.center) > state.radiusKm * 1000 * 0.15;
  $("#where").classList.toggle("moved", moved);
});

// ◎ button on the map: jump back to the user's GPS position and search there.
const LocateControl = L.Control.extend({
  options: { position: "bottomright" },
  onAdd() {
    const b = L.DomUtil.create("button", "locate-btn");
    b.type = "button";
    b.title = "Go to my location";
    b.textContent = "◎";
    L.DomEvent.disableClickPropagation(b);
    b.onclick = () => requestLocation(true);
    return b;
  },
});
new LocateControl().addTo(map);

// quiet = don't show the sharing card unless something goes wrong (used by the ◎ map button).
function requestLocation(quiet = false) {
  const btn = $("#share"), msg = $("#consent-msg");
  if (!quiet) $("#consent").hidden = false;
  msg.textContent = "";
  if (!window.isSecureContext || !navigator.geolocation) {
    $("#consent").hidden = true;
    return showLock("unsupported");
  }
  btn.disabled = true;
  btn.textContent = "Getting your location…";
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      btn.disabled = false; btn.textContent = "Share my location";
      start(pos.coords.latitude, pos.coords.longitude);
    },
    (err) => {
      // Denied or not available: the app can't work without location -> lock it.
      $("#consent").hidden = true;
      btn.disabled = false; btn.textContent = "Share my location";
      showLock(err.code);
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }
  );
}

// ---------- lock screen: the app needs the location ----------
// reason: 1 = denied by the user, 2 = position unavailable, 3 = timeout, "unsupported" = no https/geolocation
function showLock(reason) {
  const denied = reason === 1;
  $("#locked-title").textContent = denied ? "Location required" : "We can't find your location";
  $("#locked-text").innerHTML = reason === "unsupported"
    ? "OfferzCrave needs your location, but this browser can't share it here. Please open the app over a secure (https) connection in an up-to-date browser."
    : denied
      ? "OfferzCrave finds cheap meals, shopping offers and events <b>near you</b>, so it can't work without your location. Please allow location access to continue."
      : "OfferzCrave needs your location to find deals near you. Please check that location services are switched on, then try again.";
  $("#locked-steps").hidden = !denied;
  $("#locked-msg").textContent = "";
  $("#locked").hidden = false;
}
function hideLock() { $("#locked").hidden = true; }

// Location is available (again): continue where the user was.
function onLocationGranted(pos) {
  hideLock();
  if ($("#auth").hidden) return start(pos.lat, pos.lng); // in the app
  // still registering: remember it, prepare the map and (if the email is confirmed) the offers
  auth.position = pos;
  auth.positionPromise = Promise.resolve(pos);
  if (!auth.prefetched) map.setView([pos.lat, pos.lng], 14, { animate: false });
  prefetchOffers();
}

// "Try again" on the lock screen. Browsers don't show the prompt again after a denial, so this
// only works once the user has allowed location in the site settings.
$("#locked-retry").addEventListener("click", async () => {
  const done = busy($("#locked-retry"), "Checking…");
  const pos = await currentPosition();
  done();
  if (pos) return onLocationGranted(pos);
  $("#locked-msg").textContent = auth.locationError === 1
    ? "Location is still blocked. Change it in the site settings (steps above), then tap Try again."
    : "Still no location. Please check your location settings and try again.";
});

// If the user changes the permission in the browser while the lock is shown, react right away.
navigator.permissions?.query({ name: "geolocation" }).then((status) => {
  status.onchange = async () => {
    if (status.state === "denied") return showLock(1);
    if (status.state === "granted" && !$("#locked").hidden) {
      const pos = await currentPosition();
      if (pos) onLocationGranted(pos);
    }
  };
}).catch(() => {});

$("#share").addEventListener("click", () => requestLocation());

// ---------- registration (university email + code) ----------
const TOKEN_KEY = "offerzcrave_token";
// carry over a login saved under the app's old name
if (!localStorage.getItem(TOKEN_KEY) && localStorage.getItem("studentdeals_token")) {
  localStorage.setItem(TOKEN_KEY, localStorage.getItem("studentdeals_token"));
  localStorage.removeItem("studentdeals_token");
}
const auth = { email: "", position: null, positionPromise: null, prefetchToken: null, prefetched: false };

function showAuth() {
  $("#auth").hidden = false;
  $("#consent").hidden = true;
  authStep("email");
}

function authStep(step) {
  for (const el of document.querySelectorAll(".auth-step")) el.hidden = el.dataset.step !== step;
  for (const el of document.querySelectorAll(".auth-msg")) el.textContent = "";
  const focus = { email: "#auth-email", code: "#auth-code" }[step];
  if (focus) setTimeout(() => $(focus).focus(), 50);
}

async function postJson(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Something went wrong (${r.status})`);
  return j;
}

function busy(button, text) {
  const old = button.textContent;
  button.disabled = true;
  button.innerHTML = `<span class="spinner"></span>${esc(text)}`;
  return () => { button.disabled = false; button.textContent = old; };
}

// Step 1: email -> Parallel Decisions checks it's academic -> code is sent
async function requestCode() {
  const msg = $("#auth-email-msg");
  const email = $("#auth-email").value.trim();
  if (!email) return;
  const done = busy($("#auth-email-btn"), "Checking your email…");
  try {
    const j = await postJson("api/register/start", { email });
    auth.prefetchToken = j.prefetchToken;
    prefetchOffers(); // offers load while the user checks their inbox
    auth.email = email.toLowerCase();
    $("#auth-sent-to").textContent = auth.email;
    $("#auth-dev").hidden = !j.devMode;
    $("#auth-code").value = "";
    authStep("code");
    auth.positionPromise ||= currentPosition(); // ask for location now, not when "Verify" is tapped
  } catch (e) {
    msg.textContent = e.message;
  } finally { done(); }
}
$("#auth-email-form").addEventListener("submit", (e) => { e.preventDefault(); requestCode(); });

// Location for the new account (the "current location"). null if the user doesn't share it;
// the reason is kept in auth.locationError (1 = denied, 2 = unavailable, 3 = timeout, "unsupported").
function currentPosition() {
  const p = new URLSearchParams(location.search);
  if (p.has("lat") && p.has("lng")) return Promise.resolve({ lat: Number(p.get("lat")), lng: Number(p.get("lng")) });
  if (!navigator.geolocation || !window.isSecureContext) { auth.locationError = "unsupported"; return Promise.resolve(null); }
  return new Promise((resolve) => navigator.geolocation.getCurrentPosition(
    (pos) => { auth.locationError = null; resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }); },
    (err) => { auth.locationError = err.code; resolve(null); },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 }
  ));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Step 2: code -> account is created with email + current location
async function verifyCode() {
  const msg = $("#auth-code-msg");
  const code = $("#auth-code").value.replace(/\D/g, "");
  if (code.length !== 6) { msg.textContent = "Please enter the 6-digit code from the email."; return; }
  const done = busy($("#auth-code-btn"), "Verifying…");
  try {
    // Wait at most 2.5 s for the location; verification never waits on GPS.
    auth.positionPromise ||= currentPosition();
    const pos = await Promise.race([auth.positionPromise, sleep(2500).then(() => undefined)]);
    if (pos) auth.position = pos;
    const j = await postJson("api/register/verify", { email: auth.email, code, ...(pos || {}) });
    localStorage.setItem(TOKEN_KEY, j.token);
    authStep("success");
    updateReadyLine();
    // Location arrived late: add it to the account in the background.
    if (pos === undefined) auth.positionPromise.then((late) => {
      if (!late) return;
      auth.position = late;
      fetch("api/me/location", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${j.token}` }, body: JSON.stringify(late) });
    });
  } catch (e) {
    msg.textContent = e.message;
  } finally { done(); }
}
$("#auth-code-form").addEventListener("submit", (e) => { e.preventDefault(); verifyCode(); });
$("#auth-code").addEventListener("input", (e) => { e.target.value = e.target.value.replace(/\D/g, "").slice(0, 6); });

$("#auth-resend").addEventListener("click", async () => {
  const msg = $("#auth-code-msg");
  try {
    const j = await postJson("api/register/start", { email: auth.email });
    auth.prefetchToken = j.prefetchToken || auth.prefetchToken;
    msg.textContent = "A new code is on its way.";
  }
  catch (e) { msg.textContent = e.message; }
});
$("#auth-change").addEventListener("click", () => authStep("email"));

// Step 3: "Verification succeeded!" -> "Let's go" opens the app
$("#auth-go").addEventListener("click", async () => {
  if (auth.prefetched) { // map and offers were prepared in the background
    $("#auth").hidden = true;
    selectTab("meals");
    map.invalidateSize();
    return;
  }
  // Location still on its way? Use the request that's already running instead of asking again.
  if (!auth.position && auth.positionPromise) {
    const done = busy($("#auth-go"), "Finding your location…");
    auth.position = (await Promise.race([auth.positionPromise, sleep(10000)])) || null;
    done();
  }
  startMain(auth.position);
});

// The actual app: Meals tab, map on the user's location, 1.5 km search.
// knownPosition = location already obtained during registration (no second prompt).
async function startMain(knownPosition) {
  $("#auth").hidden = true;
  selectTab("meals"); // the app always opens on the Meals tab
  // ?lat=..&lng=.. overrides GPS (for testing other cities)
  const p = new URLSearchParams(location.search);
  if (p.has("lat") && p.has("lng")) return start(Number(p.get("lat")), Number(p.get("lng")));
  if (knownPosition) return start(knownPosition.lat, knownPosition.lng);
  // Already allowed on an earlier visit -> no need to ask again.
  const perm = await navigator.permissions?.query({ name: "geolocation" }).catch(() => null);
  if (perm?.state === "granted") return requestLocation(true);
  $("#consent").hidden = false; // ask when the app opens
}

// Loads the Meals/Items/Events offers behind the registration screen, as soon as both the
// location and the search access (email passed the academic check) are there.
async function prefetchOffers() {
  if (auth.prefetched || !auth.prefetchToken) return;
  const pos = await auth.positionPromise;
  if (!pos || auth.prefetched) return; // no location shared: the normal location flow runs after "Let's go"
  auth.prefetched = true;
  auth.position = pos;
  selectTab("meals");
  start(pos.lat, pos.lng); // same as the app start: own location, 1.5 km, all three tabs
}

// "12 deals near you are ready." on the success screen (updates while they load).
function updateReadyLine() {
  const el = $("#auth-ready");
  if (!auth.prefetched) { el.textContent = ""; return; }
  const loading = Object.values(tabs).some((t) => t.loading);
  const n = Object.values(tabs).reduce((sum, t) => sum + t.offers.length, 0);
  el.innerHTML = loading
    ? `<span class="spinner"></span>${n ? `${n} deals found so far, more loading…` : "Finding deals near you…"}`
    : n ? `🎉 ${n} deals near you are ready.` : "No deals found nearby right now.";
  if (loading && !$("#auth").hidden) setTimeout(updateReadyLine, 1000);
}

// Signed in already (token from an earlier registration)? Then straight into the app.
// Otherwise: registration, and ask for the location right away so offers can be prepared early.
async function init() {
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) {
    const r = await fetch("api/me", { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
    if (r?.ok) return startMain();
    localStorage.removeItem(TOKEN_KEY);
  }
  showAuth();
  auth.positionPromise = currentPosition(); // location prompt immediately on page load
  auth.positionPromise.then((pos) => {
    if (!pos) return showLock(auth.locationError); // denied -> app is locked until location is allowed
    if (!auth.prefetched) map.setView([pos.lat, pos.lng], 14, { animate: false });
  });
}
// ---------- install as an app (Android + iPhone home screen) ----------
// The service worker makes OfferzCrave installable. Android/Chrome: the "Install app" button opens the
// browser's install prompt. iPhone/Safari has no prompt, so the button shows how to add it to the home screen.
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
const isInstalled = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
let installPrompt = null;
function updateInstallButtons() {
  const show = !isInstalled() && (!!installPrompt || isIOS);
  document.querySelectorAll(".install-btn").forEach((b) => { b.hidden = !show; });
}
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; updateInstallButtons(); updateInstallScreen(); });
window.addEventListener("appinstalled", () => { installPrompt = null; updateInstallButtons(); installDone(); });
document.addEventListener("click", async (e) => {
  if (!e.target.closest(".install-btn")) return;
  if (installPrompt) {
    installPrompt.prompt();
    await installPrompt.userChoice.catch(() => {});
    installPrompt = null;
    updateInstallButtons();
  } else if (isIOS) {
    $("#ios-install").hidden = false;
  }
});
$("#ios-install-close").addEventListener("click", () => { $("#ios-install").hidden = true; });
updateInstallButtons();

// ---------- install link: …/offerzcrave/?install (the QR code on the flyer) ----------
// Opens straight on an install screen instead of the sign-up, and asks for nothing (no location, no
// email) until the user either installs or chooses to continue in the browser.
const ua = navigator.userAgent;
const inIOSSafari = isIOS && /safari/i.test(ua) && !/crios|fxios|edgios|opios|gsa\/|instagram|fban|fbav|line\/|whatsapp|snapchat|tiktok/i.test(ua);
let installFallbackTimer = null;

function showInstallScreen() {
  $("#install-screen").hidden = false;
  $("#install-ios").hidden = !isIOS;
  $("#install-android").hidden = isIOS;
  $("#install-ios-hint").hidden = !isIOS || inIOSSafari;
  updateInstallScreen();
}
function updateInstallScreen() {
  if ($("#install-screen").hidden || isIOS) return;
  const btn = $("#install-now"), note = $("#install-note");
  if (installPrompt) { // the browser can install it: one tap
    clearTimeout(installFallbackTimer);
    btn.hidden = false; btn.disabled = false; btn.textContent = "📲 Install app"; note.textContent = "";
    return;
  }
  // the browser's install offer usually arrives within a moment; if not, explain the menu route
  btn.disabled = true; btn.textContent = "Getting ready…";
  clearTimeout(installFallbackTimer);
  installFallbackTimer = setTimeout(() => {
    if (installPrompt) return;
    btn.hidden = true;
    note.innerHTML = "Open your browser’s menu <b>⋮</b> and choose <b>Install app</b> (or <b>Add to Home screen</b>).";
  }, 3000);
}
function installDone() {
  if ($("#install-screen").hidden) return;
  $("#install-android").hidden = true;
  $("#install-ios").hidden = true;
  $("#install-done").hidden = false;
}
$("#install-now").addEventListener("click", async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  const choice = await installPrompt.userChoice.catch(() => null);
  installPrompt = null;
  updateInstallButtons();
  if (choice?.outcome === "accepted") installDone(); else updateInstallScreen();
});
$("#install-skip").addEventListener("click", () => {
  $("#install-screen").hidden = true;
  history.replaceState(null, "", location.pathname); // drop ?install, so a reload is the normal app
  init();
});

// Opened from the install link and not already running as the installed app -> install screen first.
if (new URLSearchParams(location.search).has("install") && !isInstalled()) showInstallScreen();
else init();
