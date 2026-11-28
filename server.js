// OfferzCrave — zero-dependency Node server (Node 18+).
// Proxies Parallel's Responses API (web research -> structured JSON) so the API key
// never reaches the browser, geocodes missing coordinates, and caches results.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAuth } from "./auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- tiny .env loader -------------------------------------------------------
const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.PARALLEL_API_KEY || "";
const EFFORT = process.env.PARALLEL_EFFORT || "medium"; // low | medium | high
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_HOURS || 6) * 3600_000;
const DEMO = !API_KEY;

// Prompts. [My Location] is filled in with the user's address + coordinates on every request.
const RETURN_CLAUSE =
  "Return description, exact offer price (or an approximation), easiness to claim the offer (as a rating: green - easy, orange - middle, red - hard), and URL for each offer.";

// Starting prompt per tab (loaded when the app opens).
const START_RETURN_CLAUSE =
  "Return description, exact offer price (or an approximation), easiness to claim the offer (as a rating: green - easy, orange - middle, red - hard), the emoji best representing the offer, and URL for each offer.";
const PROMPTS = {
  meals: `Find all cheap meal offers exclusively for students available now close to [My Location]. ${START_RETURN_CLAUSE}`,
  items: `Search for companies near [My Location] offering goods like tech, clothes, footwear, fashion, everyday needs, that offer special discounts exclusively for students. ${START_RETURN_CLAUSE}`,
  events: `Find all event offers exclusively for students available now close to [My Location]. ${START_RETURN_CLAUSE}`,
};
const CATEGORIES = PROMPTS;

// Prompt for a tab's search box (runs in the background after the instant filter).
const SEARCH_PROMPT = `Find all cheap [Searched thing] offers exclusively for students available now close to [My Location]. ${RETURN_CLAUSE}`;
// Tabs with their own search prompt (same wording as their starting prompt, with the searched thing).
const SEARCH_PROMPTS = {
  items: `Search for companies near [My Location] offering [Searched thing], that offer special discounts exclusively for students. ${START_RETURN_CLAUSE}`,
};
const searchPromptFor = (category) => SEARCH_PROMPTS[category] || SEARCH_PROMPT;

// --- cache ------------------------------------------------------------------
const cacheFile = path.join(__dirname, ".cache.json");
let cache = {};
try { cache = JSON.parse(fs.readFileSync(cacheFile, "utf8")); } catch {}
const saveCache = () => fs.writeFile(cacheFile, JSON.stringify(cache), () => {});
const inflight = new Map();

// --- Parallel Responses API with structured output -------------------------
const offerSchema = {
  type: "object",
  properties: {
    offers: {
      type: "array",
      description: "All distinct student offers found (aim for up to 30), each at a physical location near the given place.",
      items: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short name of the offer, e.g. '20% off with student ID'" },
          venue: { type: "string", description: "Name of the shop, restaurant or venue" },
          address: { type: "string", description: "Full street address including city and country" },
          latitude: { type: ["number", "null"], description: "Latitude of the venue in decimal degrees, or null if unknown" },
          longitude: { type: ["number", "null"], description: "Longitude of the venue in decimal degrees, or null if unknown" },
          description: { type: "string", description: "One or two sentences on what the deal is and any conditions (e.g. student ID required)" },
          price_or_discount: { type: "string", description: "Exact price the student pays for the offer, with currency (e.g. '€4.50 menu', '€7 ticket', 'Free'). If the exact price is not stated, give an approximation prefixed with '~' (e.g. '~€8 after 15% off'). Add the discount if relevant. Empty string only if no price can be determined" },
          valid_until: { type: "string", description: "Date or period the offer is valid (ISO date if known, else text like 'ongoing'). Empty string if unknown" },
          ease: { type: "string", enum: ["green", "orange", "red"], description: "How easy it is to claim the offer: green = easy (just show a student ID or walk in), orange = middle (needs an app, sign-up, card like ESNcard, or specific days/times), red = hard (limited spots, application, proof beyond a student ID, or tight conditions)" },
          ease_reason: { type: "string", description: "Short phrase explaining the ease rating, e.g. 'Show student ID at the till'" },
          emoji: { type: "string", description: "The single emoji that best represents this specific offer, e.g. 🍕 for pizza, 🎬 for cinema, 👟 for footwear" },
          url: { type: "string", description: "URL of the page that describes this offer" },
        },
        required: ["title", "ease", "ease_reason", "emoji", "venue", "address", "latitude", "longitude", "description", "price_or_discount", "valid_until", "url"],
        additionalProperties: false,
      },
    },
  },
  required: ["offers"],
  additionalProperties: false,
};

// Keep exactly one emoji (incl. ZWJ sequences / flags); "" if the model returned text instead.
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
function firstEmoji(s) {
  for (const { segment } of segmenter.segment(String(s || "").trim()))
    if (/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(segment)) return segment;
  return "";
}


// q = optional text from the tab's search box, e.g. "pizza". With q, the explicit search prompt is used.
// [My Location] = the map centre as an address (no distance in the prompt).
const buildPrompt = (category, location, q) =>
  (q ? searchPromptFor(category).replaceAll("[Searched thing]", q) : PROMPTS[category]).replaceAll("[My Location]", location);

async function researchOffers(input) {
  console.log(`[parallel] ${input}`);

  const res = await fetch("https://api.parallel.ai/v1/responses", {
    method: "POST",
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "parallel",
      input,
      reasoning: { effort: EFFORT },
      text: { format: { type: "json_schema", name: "student_offers", schema: offerSchema } },
    }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) throw new Error(`Parallel API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text =
    data.output_text ??
    (data.output || [])
      .filter((o) => o.type === "message")
      .flatMap((o) => o.content || [])
      .map((c) => c.text || "")
      .join("");
  const parsed = JSON.parse(text);
  return parsed.offers || [];
}

// --- geocoding (OpenStreetMap Nominatim; max 1 req/s) ----------------------
let lastGeo = 0;
const geoCache = {};
// near = {lat,lng}: only accept matches within ~15 km of it, so "Viale Risorgimento 2, Bologna"
// can't resolve to a same-named street in a neighbouring town.
async function geocode(q, near, withinKm = 15) {
  const dLat = withinKm / 111.32, dLng = dLat / Math.cos(((near?.lat || 0) * Math.PI) / 180);
  const box = near
    ? `&bounded=1&viewbox=${(near.lng - dLng).toFixed(4)},${(near.lat + dLat).toFixed(4)},${(near.lng + dLng).toFixed(4)},${(near.lat - dLat).toFixed(4)}`
    : "";
  const key = q + box;
  if (geoCache[key] !== undefined) return geoCache[key];
  const wait = Math.max(0, lastGeo + 1100 - Date.now());
  if (wait) await new Promise((r) => setTimeout(r, wait));
  lastGeo = Date.now();
  try {
    const r = await fetch(
      `https://nominatim.openstreetmap.org/search?format=json&limit=1&addressdetails=1&q=${encodeURIComponent(q)}${box}`,
      { headers: { "User-Agent": "offerzcrave/0.1", "Accept-Language": "en" }, signal: AbortSignal.timeout(10_000) }
    );
    const j = await r.json();
    const a = j[0]?.address || {};
    // Place names of the match (not county/province: Pianoro lies in the province of Bologna).
    const places = [a.city, a.town, a.village, a.municipality, a.city_district, a.suburb, a.quarter].filter(Boolean);
    geoCache[key] = j[0]
      ? { lat: +j[0].lat, lng: +j[0].lon, name: j[0].display_name, places, postcode: a.postcode || "" }
      : null;
  } catch { geoCache[key] = null; }
  return geoCache[key];
}

// Coordinates -> human-readable location, e.g. "Via Zamboni, Irnerio, Bologna, Italy (44.4969, 11.3526)".
// The wider the search radius, the less detail: street level when zoomed in, just the city when zoomed out.
const revCache = {};
async function describeLocation(lat, lng, radiusKm = 1) {
  const detail = radiusKm > 5 ? "city" : radiusKm > 1.5 ? "suburb" : "street";
  const k = `${lat.toFixed(3)},${lng.toFixed(3)},${detail}`;
  if (revCache[k]) return revCache[k];
  const coords = `(${lat.toFixed(4)}, ${lng.toFixed(4)})`;
  const wait = Math.max(0, lastGeo + 1100 - Date.now());
  if (wait) await new Promise((r) => setTimeout(r, wait));
  lastGeo = Date.now();
  try {
    const r = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=json&zoom=${{ city: 10, suburb: 14, street: 17 }[detail]}&lat=${lat}&lon=${lng}`,
      { headers: { "User-Agent": "offerzcrave/0.1", "Accept-Language": "en" }, signal: AbortSignal.timeout(10_000) }
    );
    const a = (await r.json()).address || {};
    const street = detail === "street" ? [a.road, a.house_number].filter(Boolean).join(" ") : "";
    const city = a.city || a.town || a.village || a.municipality || a.county;
    const parts = [street, detail !== "city" && (a.suburb || a.neighbourhood), city, a.country].filter(Boolean);
    revCache[k] = { label: parts.join(", ") + " " + coords, short: [a.suburb, city].filter(Boolean).join(", ") || city || "" };
  } catch {
    revCache[k] = { label: `latitude/longitude ${coords}`, short: "" };
  }
  return revCache[k];
}

const km = (a, b) => 111.32 * Math.hypot(a.lat - b.lat, (a.lng - b.lng) * Math.cos(a.lat * Math.PI / 180));
// Distance limits scale with the search radius (half the visible map):
//  - coordinates outside the radius are verified against the address,
//  - offers further than 3x the radius, but at least 5 km, are dropped (the prompt only says "close to").
const limitsFor = (radiusKm) => ({ checkKm: radiusKm + 0.3, maxKm: Math.max(5, radiusKm * 3) });

const plain = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

// A geocoder match only counts if one of its place names shares a word with the offer's address,
// or its postcode appears there. "City of London" matches "…, London EC2M 3TQ"; Viale Risorgimento
// in Pianoro (40065) does not match "Viale Risorgimento 2, 40126 Bologna".
const words = (s) => plain(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
function matchesAddress(g, address) {
  const addrWords = new Set(words(address));
  if (g.places.some((p) => words(p).some((w) => addrWords.has(w)))) return true;
  const pc = plain(g.postcode).replace(/\s+/g, "");
  return pc.length >= 3 && plain(address).replace(/\s+/g, "").includes(pc);
}
async function geocodeChecked(q, address, center, maxKm) {
  const g = q && (await geocode(q, center, maxKm));
  if (!g) return null;
  return !g.places.length || matchesAddress(g, address) ? g : null;
}

// "135 Bishopsgate, London EC2M 3TQ, United Kingdom" -> city "London", street "Bishopsgate, London"
function addressParts(address) {
  const parts = String(address || "").split(",").map((p) => p.trim()).filter(Boolean);
  const noNumbers = (p) => p.split(/\s+/).filter((t) => !/\d/.test(t)).join(" ");
  const city = noNumbers(parts.length >= 2 ? parts[parts.length - 2] : parts[0] || "");
  const street = parts.length >= 3 ? `${noNumbers(parts[0])}, ${city}` : "";
  return { city, street };
}

// Missing or far-off coordinates are checked against the address, searched only around the user.
// Tries: full address -> venue + city -> street + city (without house number and postcode).
async function withCoords(offers, center, radiusKm) {
  const { checkKm, maxKm } = limitsFor(radiusKm);
  const out = [];
  for (const o of offers) {
    const given = typeof o.latitude === "number" && typeof o.longitude === "number" ? { lat: o.latitude, lng: o.longitude } : null;
    let pos = given;
    if (!given || km(given, center) > checkKm) {
      const { city, street } = addressParts(o.address);
      let g = null;
      for (const q of [o.address, o.venue && city && `${o.venue}, ${city}`, street]) {
        if (q && (g = await geocodeChecked(q, o.address, center, maxKm))) break;
      }
      if (g) pos = g;
      console.log(`[coords] ${o.venue} (${o.address}): given ${given ? km(given, center).toFixed(1) + " km" : "none"} -> ${g ? "geocoded " + km(g, center).toFixed(1) + " km" : given ? "unverified, kept given" : "no location found"}`);
    }
    if (!pos) { console.log(`[coords] dropped ${o.venue} (no location)`); continue; }
    if (km(pos, center) > maxKm) { console.log(`[coords] dropped ${o.venue} (outside ${maxKm.toFixed(1)} km)`); continue; }
    out.push({ ...o, latitude: pos.lat, longitude: pos.lng });
  }
  return out;
}

// --- photos of the venue (Parallel Image Search) ---------------------------
// Prompt per offer: "Find images of [company], return URLs". Results are filtered for relevance
// (title or source page must mention the venue) and cached per venue + city.
const IMAGE_MODE = process.env.PARALLEL_IMAGE_MODE || "advanced"; // fast (~1 s, $1/1k) | advanced (~3 s, $5/1k)
const IMAGE_TTL_MS = 7 * 24 * 3600_000;     // found photos: keep a week
const IMAGE_EMPTY_TTL_MS = 24 * 3600_000;   // nothing found: try again after a day
const imageCacheFile = path.join(__dirname, ".images-cache.json");
let imageCache = {};
try { imageCache = JSON.parse(fs.readFileSync(imageCacheFile, "utf8")); } catch {}
const saveImageCache = () => fs.writeFile(imageCacheFile, JSON.stringify(imageCache), () => {});
const imageInflight = new Map();

// Words that don't identify a venue on their own.
const GENERIC_WORDS = new Set(["the", "and", "bar", "cafe", "caffe", "shop", "store", "restaurant", "ristorante", "via", "street",
  "di", "da", "del", "della", "dei", "la", "le", "il", "lo", "of", "at", "in", "on", "student", "students", "university", "universita"]);
const venueWords = (venue) => [...new Set(plain(venue).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !GENERIC_WORDS.has(w)))];
const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

// At least 60 % of the venue's distinctive words must appear in the image title, page URL or image URL.
function isRelevantImage(r, words) {
  if (!words.length) return true;
  const hay = plain(`${r.title} ${safeDecode(r.source_page_url || "")} ${safeDecode(r.image_url || "")}`);
  return words.filter((w) => hay.includes(w)).length / words.length >= 0.6;
}

async function searchImages(venue, address) {
  const { city } = addressParts(address);
  const queries = [...new Set([venue, city ? `${venue} ${city}` : ""].filter(Boolean))];
  const res = await fetch("https://api.parallel.ai/v1/images/search", {
    method: "POST",
    headers: { "x-api-key": API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: IMAGE_MODE,
      objective: `Find images of ${venue}, return URLs`,
      search_queries: queries,
      advanced_settings: { max_results: 10 },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Parallel Images ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const results = (await res.json()).results || [];
  const words = venueWords(venue);
  const seen = new Set();
  const images = results
    .filter((r) => /^https:\/\//i.test(r.image_url || "")) // the app runs on https: no mixed content
    .filter((r) => !(r.width && r.width < 240))            // skip icons and thumbnails
    .filter((r) => isRelevantImage(r, words))
    .filter((r) => !seen.has(r.image_url) && seen.add(r.image_url))
    .slice(0, 6)
    .map((r) => ({ url: r.image_url, page: r.source_page_url, title: r.title || venue }));
  console.log(`[images] ${venue}: ${results.length} returned, ${images.length} kept`);
  return images;
}

async function imagesFor(venue, address) {
  const key = `${plain(venue)}|${plain(addressParts(address).city)}`;
  const hit = imageCache[key];
  if (hit && Date.now() - hit.at < (hit.images.length ? IMAGE_TTL_MS : IMAGE_EMPTY_TTL_MS)) return hit.images;
  if (!imageInflight.has(key)) {
    imageInflight.set(key, searchImages(venue, address)
      .then((images) => { imageCache[key] = { at: Date.now(), images }; saveImageCache(); return images; })
      .finally(() => imageInflight.delete(key)));
  }
  return imageInflight.get(key);
}

async function readBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 50_000) throw Object.assign(new Error("Request too large"), { status: 413 });
  }
  try { return JSON.parse(body || "{}"); } catch { throw Object.assign(new Error("Invalid JSON"), { status: 400 }); }
}

// --- demo data (used when no API key is configured) -------------------------
function demoOffers(category, center) {
  const c = center;
  const samples = {
    meals: [["Student lunch menu", "Campus Café", "€6 menu", "Pasta, drink and coffee with a valid student card."],
           ["Happy hour 18–20", "Corner Bar", "2-for-1", "Two drinks for the price of one, Mon–Thu."],
           ["10% off pizza", "Pizzeria Uno", "10% off", "Show your student ID at the counter."]],
    items: [["Student discount on books", "City Bookshop", "15% off", "All textbooks and novels."],
            ["Bike service deal", "Ciclo Repair", "€20 service", "Full tune-up for students."],
            ["Stationery bundle", "Paper & Co", "20% off", "Notebooks, pens and planners."]],
    events: [["Free museum Sunday", "Civic Museum", "Free", "Free entry for under-26 with ID."],
             ["Student cinema night", "Cinema Lux", "€4", "Every Wednesday, all films."],
             ["Open-air concert", "Main Square", "Free", "Live bands this weekend."]],
  };
  return samples[category].map(([title, venue, price, description], i) => ({
    title, venue, description, price_or_discount: price, valid_until: "ongoing",
    emoji: { meals: ["🍝", "🍹", "🍕"], items: ["📚", "🚲", "✏️"], events: ["🏛️", "🎬", "🎸"] }[category][i],
    ease: ["green", "orange", "red"][i], ease_reason: ["Show student ID", "Sign up in the app first", "Limited spots"][i],
    address: "Demo address", url: "https://example.com",
    latitude: c.lat + (Math.sin(i * 2.1 + category.length) * 0.012),
    longitude: c.lng + (Math.cos(i * 2.1 + category.length) * 0.018),
  }));
}

// --- HTTP -------------------------------------------------------------------
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8", ".txt": "text/plain; charset=utf-8",
};
const send = (res, code, body, type = "application/json") => {
  // no-cache: browsers always revalidate, so a phone never keeps running an old app.js after an update
  res.writeHead(code, { "Content-Type": type + "; charset=utf-8", "Cache-Control": "no-cache" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

// Registration (university email + code) and sessions, see auth.js
const auth = createAuth({ dir: __dirname, apiKey: API_KEY, describeLocation });

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname === "/api/config") return send(res, 200, { demo: DEMO, mail: auth.mailConfigured });

    if (url.pathname.startsWith("/api/") && (await auth.handle(req, res, url, send))) return;

    // GET /api/offers?category=meals|items|events&lat=..&lng=..&radius_km=..[&q=..] -> one live Parallel search
    // lat/lng = centre of the visible map, radius_km = half the visible map distance.
    // POST /api/images { items: [{ venue, address }] } -> { images: { "venue|address": [{ url, page, title }] } }
    // Called by the app once a tab has loaded its offers.
    if (url.pathname === "/api/images" && req.method === "POST") {
      if (!auth.canSearch(req)) return send(res, 401, { error: "Please sign in with your university email." });
      const body = await readBody(req);
      const items = (Array.isArray(body.items) ? body.items : []).slice(0, 30)
        .map((i) => ({ venue: String(i?.venue || "").trim().slice(0, 120), address: String(i?.address || "").trim().slice(0, 200) }))
        .filter((i) => i.venue);
      if (DEMO) return send(res, 200, { images: {} });
      const out = {};
      let next = 0;
      // at most 4 image searches at a time
      await Promise.all(Array.from({ length: 4 }, async () => {
        while (next < items.length) {
          const it = items[next++];
          out[`${it.venue}|${it.address}`] = await imagesFor(it.venue, it.address).catch((e) => { console.error(`[images] ${it.venue}: ${e.message}`); return []; });
        }
      }));
      return send(res, 200, { images: out });
    }

    if (url.pathname === "/api/offers") {
      if (!auth.canSearch(req)) return send(res, 401, { error: "Please sign in with your university email." });
      const category = url.searchParams.get("category");
      if (!CATEGORIES[category]) return send(res, 400, { error: "category must be meals, items or events" });
      const lat = Number(url.searchParams.get("lat"));
      const lng = Number(url.searchParams.get("lng"));
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
        return send(res, 400, { error: "lat and lng are required" });
      const q = (url.searchParams.get("q") || "").replace(/["\n\r]/g, " ").trim().slice(0, 80);
      const radiusRaw = Number(url.searchParams.get("radius_km"));
      const radiusKm = Math.min(50, Math.max(0.2, Number.isFinite(radiusRaw) && radiusRaw > 0 ? radiusRaw : 1));
      const center = { lat, lng };
      const loc = await describeLocation(lat, lng, radiusKm);
      const prompt = buildPrompt(category, loc.label, q);
      const area = { radius_km: radiusKm };

      if (DEMO) return send(res, 200, { demo: true, location: loc, area, prompt, offers: demoOffers(category, center) });

      // Cache grid scales with the radius (a quarter of it), so nearby map positions at the same zoom share results.
      const step = radiusKm / 4 / 111.32;
      const key = `${Math.round(lat / step)},${Math.round(lng / step)}@${step.toFixed(5)}|${q ? searchPromptFor(category).replace("[Searched thing]", q.toLowerCase()) : PROMPTS[category]}`;
      const hit = cache[key];
      if (hit && Date.now() - hit.at < CACHE_TTL_MS && url.searchParams.get("refresh") !== "1")
        return send(res, 200, { cached: true, location: loc, area, prompt, offers: hit.offers });

      if (!inflight.has(key)) {
        inflight.set(key, (async () => {
          const raw = (await researchOffers(prompt)).map((o) => ({
            ...o,
            ease: ["green", "orange", "red"].includes(o.ease) ? o.ease : "orange",
            emoji: firstEmoji(o.emoji),
          }));
          const offers = await withCoords(raw, center, radiusKm);
          console.log(`[parallel] ${q ? `search "${q}"` : category}: ${raw.length} offers returned, ${offers.length} kept`);
          // Empty results aren't cached: Parallel's answers vary between runs, so the next search tries again.
          if (offers.length) { cache[key] = { at: Date.now(), offers }; saveCache(); }
          return offers;
        })().finally(() => inflight.delete(key)));
      }
      return send(res, 200, { location: loc, area, prompt, offers: await inflight.get(key) });
    }

    // static files from ./public
    const file = path.join(__dirname, "public", url.pathname === "/" ? "index.html" : path.normalize(url.pathname));
    if (!file.startsWith(path.join(__dirname, "public")) || !fs.existsSync(file) || !fs.statSync(file).isFile())
      return send(res, 404, "Not found", "text/plain");
    // sent as raw bytes, so images (app icons) arrive intact
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(fs.readFileSync(file));
  } catch (err) {
    console.error(err);
    send(res, err.status || 502, { error: String(err.message || err) });
  }
// HOST=127.0.0.1 in .env: only reachable from the same machine (e.g. behind a reverse proxy). Default: all interfaces.
}).listen(PORT, process.env.HOST || undefined, () => {
  console.log(`OfferzCrave running at http://${process.env.HOST || "localhost"}:${PORT}${DEMO ? "  (DEMO mode: set PARALLEL_API_KEY for live data)" : ""}`);
});
