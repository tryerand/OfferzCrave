# OfferzCrave

Student offers aggregator. Quickly and reliably find student offers available now and near.

Offers are shown on a map, sorted into **Meals**, **Items** and **Events**, and found on the live web with the [Parallel](https://parallel.ai) API. Live at https://tryerand.com/offerzcrave/

## Run

```
cp .env.example .env      # then put your PARALLEL_API_KEY in .env
npm start                 # http://localhost:3000
```

If you don't set a key, the app runs in **demo mode** with sample pins, so you can work on the UI without spending credits.

Dependencies: none. You need Node 18 or newer. The frontend loads Leaflet and OpenStreetMap tiles from a CDN.

## How it works

0. **Registration** (see `auth.js`). When the app opens, a sign-up screen covers the whole app until the user has verified a university email address. **The browser's location prompt appears immediately on page load**, so the location is known early.
   - **Location is required.** If the user denies location access (now or later, e.g. via the ◎ button or by changing the permission), a **lock screen** covers the whole app, including the registration. It says "Location required", explains that the app finds deals near you and can't work without the location, and shows how to allow it: 🔒/ⓘ icon → Permissions/Site settings → Location: Allow. Browsers don't ask again after a denial, so the user has to change it there. **Try again** checks again; if the browser reports the permission change, the app unlocks by itself. If the location is allowed but can't be found (no signal, timeout), the screen says "We can't find your location" instead.
   1. The user enters their email. The server asks **Parallel's Decisions API** (`POST https://api.parallel.ai/v1/decisions`) the yes/no question `Is [email] an academic email address`. A probability of 0.5 or more counts as academic. In tests, a Gmail address scored 0.01 and a `studio.unibo.it` address scored 0.94. Answers are cached per address while the server runs.
   2. If the address is academic, a random 6-digit code is emailed to it. The code is valid for 10 minutes and allows 5 attempts. A new code can be requested at most once a minute.
      - **Email delivery:** set `RESEND_API_KEY` and `MAIL_FROM` in `.env` to send through [Resend](https://resend.com). Without them, the app runs in development mode and prints the code in the server log; the code screen says so. With Resend's test sender `onboarding@resend.dev`, Resend only delivers to the Resend account owner's own address. For real users, verify your own domain in Resend and set `MAIL_FROM` to a sender on it. If a send fails, the user sees "We couldn't send the code email right now" and Resend's reason is written to the server log.
      - **Offers load in the background.** Along with the code, the server gives the browser a short-lived search access (20 minutes, offers only). As soon as the location is also known, the app loads Meals, Items and Events at 1.5 km behind the code screen, while the student checks their inbox.
   3. When the user enters the right code, the server creates the account in `users.json` with the email, the location (coordinates; the address is added in the background) and timestamps, and returns a login token. Only a SHA-256 hash of the token is stored. Verification waits at most 2.5 s for the location. If it isn't there yet, it's added to the account when it arrives (`POST /api/me/location`).
   4. A "**Verification succeeded!**" screen appears, with a line like "🎉 12 deals near you are ready." or "8 deals found so far, more loading…". **Let's go** reveals the app that was already loaded behind it, so offers show immediately.
   - The token is kept in the browser's `localStorage`, so returning users go straight to the app.
   - `/api/offers` requires the login token or the short-lived search access. Without one the server answers 401 and makes no Parallel calls, so only students whose email passed the university check can trigger paid searches.
1. **Location.** If the location isn't already known from registration, the app shows a **"Share my location"** card, then asks the browser for the user's GPS position. The card is skipped if location access was already allowed on an earlier visit. If access is denied, the card explains how to allow it and offers "Try again". The app always opens on the **Meals** tab, with the map zoomed so the search radius around the user is **1.5 km** (`START_RADIUS_KM` in `public/app.js`). The ◎ button uses the same 1.5 km.
   - For testing, `?lat=…&lng=…` in the URL overrides GPS.
   - Browsers only share location over **https** or `localhost`, so a phone on `http://192.168.x.x:3000` needs an https tunnel or a deployed copy.
2. **Search area = what the map shows.** The centre of the visible map is the search location. Half the visible map distance (shorter side) is the internal search radius. It isn't in the prompt and isn't drawn on the map; it only sets how detailed the address is and how far away offers may be (see 5).
   - The line under the search box shows the location in use: "📍 Porto-Saragozza, Bologna, Italy · **Update**".
   - After panning or zooming away from that area, **Update** is highlighted. Tapping it searches the area now on screen. It doesn't use GPS and doesn't move the map.
   - When the searched area is somewhere other than the user's own location (more than 100 m away, or 10% of the radius), a **Reset Location** button appears next to Update. It puts the map back on the user's own location, exactly like at start: a fresh GPS position, 1.5 km radius, new search. If GPS fails, it uses the position from the start.
   - The ◎ button on the map goes back to the user's GPS position and searches there.
   - The map never moves on its own; switching tabs and filtering keep it where the user put it.
3. **Prompts.** The three tabs load at the same time, one request each: `/api/offers?category=…&lat=…&lng=…&radius_km=…[&q=…]`. The prompts are defined at the top of `server.js`. There is no distance in the prompt.
   - `[My Location]` is the map centre turned into an address plus coordinates. Its detail depends on the zoom: street level up to a 1.5 km radius, district up to 5 km, city beyond that.
   - Example at the start view: *Find all cheap meal offers exclusively for students available now close to Via Zamboni, Irnerio, Bologna, Italy (44.4969, 11.3526). Return description, exact offer price (or an approximation), easiness to claim the offer (…), the emoji best representing the offer, and URL for each offer.*

   | Tab | Prompt (before the location is filled in) |
   |---|---|
   | Meals | Find all cheap meal offers exclusively for students available now close to [My Location]. Return description, exact offer price (or an approximation), easiness to claim the offer (as a rating: green - easy, orange - middle, red - hard), the emoji best representing the offer, and URL for each offer. |
   | Items | Search for companies near [My Location] offering goods like tech, clothes, footwear, fashion, everyday needs, that offer special discounts exclusively for students. Return description, exact offer price (or an approximation), easiness to claim the offer (…), the emoji best representing the offer, and URL for each offer. |
   | Events | Find all event offers exclusively for students available now close to [My Location]. Return … |
   | Search box (Meals, Events) | Find all cheap [Searched thing] offers exclusively for students available now close to [My Location]. Return description, exact offer price (or an approximation), easiness to claim the offer (…), and URL for each offer. |
   | Search box (Items) | Search for companies near [My Location] offering [Searched thing], that offer special discounts exclusively for students. Return description, exact offer price (or an approximation), easiness to claim the offer (…), the emoji best representing the offer, and URL for each offer. |
4. **Parallel.** The server sends the prompt to **Parallel's Responses API** (`POST https://api.parallel.ai/v1/responses`, `model: "parallel"`) with a **JSON-schema structured output**. Each offer comes back with a title, venue, address, coordinates, description, price or discount, validity, URL, ease rating (green/orange/red) with a reason, and an emoji. The server keeps exactly one emoji per offer; the tab icon is used if there is none.
   - **Photos.** Once a tab has loaded, the app runs **Parallel's Image Search API** (`POST https://api.parallel.ai/v1/images/search`, mode `advanced`, configurable with `PARALLEL_IMAGE_MODE`) for each offer's venue with the prompt `Find images of [venue], return URLs` (keyword queries: the venue, and venue + city). Only https images whose title or source page mentions the venue are kept (at least 60% of its distinctive words), up to 6 per venue. They appear as a swipeable slideshow under the offer's description; tapping a photo opens the page it comes from. Photos are cached per venue + city for 7 days (`.images-cache.json`; "nothing found" for 1 day). Endpoint: `POST /api/images` (login or search access required).
   - **Swipe the offer panel to move the map.** Dragging anywhere on an open offer panel pans the map, and the panel moves with it (swipe up and both move up and away). A quick flick keeps gliding (at most 350 px). On the photo slideshow, sideways swipes change the photo and up/down swipes move the map. Taps on buttons and links work as usual; the link under your finger at the end of a swipe does not open.
   - **Zoom gestures.** Two fingers apart = zoom in, together = zoom out: on the map (Leaflet) and on an offer panel (around the point between the fingers). Tap, then tap again and drag (anywhere, also on a panel): drag **down = zoom in, up = zoom out** (120 px per zoom level), around the tap point; a plain double tap zooms in one level.
   - **Map only, no list.** Offers are shown only as pins (coloured by ease rating, with the offer's emoji). Tapping a pin opens a details card with title, venue, ease, price, validity, description, how to claim, address, **🧭 Take me there** (Google Maps walking route to the pin) and **Source ↗**. Status messages ("3 meals offers near …", loading, errors, search results) appear in a bubble at the bottom left of the map.
5. **Location check.** Distance limits scale with the radius.
   - If an offer has no coordinates, or they're outside the radius, the server looks up its address with OpenStreetMap Nominatim. The lookup only searches around the search area.
   - A match only counts if one of its place names (city, town, district, suburb) shares a word with the offer's address, or its postcode appears there. "City of London" matches "…, London EC2M 3TQ", but "Viale Risorgimento 2, 40126 Bologna" doesn't land on the street with the same name in Pianoro.
   - Search order: full address → venue + city → street + city (without house number and postcode).
   - Offers with no location at all, or more than 3× the radius (at least 5 km) away, are dropped. The log shows how many offers Parallel returned and how many were kept (`[parallel] meals: 6 offers returned, 6 kept`).
   - Empty results are not cached, because Parallel's answers vary between runs; the next search tries again.
6. **Search box (one per tab).**
   - **Filter first.** Typing hides every offer that doesn't match. Matching ignores accents and allows word stems, so "pizza" matches "Pizzeria".
   - **Background search.** Pressing Enter also sends the search-box prompt for the same area.
   - **Merge by string similarity.** Each result is compared with the tab's offers using a Sørensen–Dice bigram score on venue and title, plus pin distance. Duplicates stay visible under the search. New offers are added with a yellow ring and a "New from search" tag.
7. **Cache.** Results are cached in `.cache.json` for 6 hours. The cache key is the prompt, the radius, and the location rounded to a grid a quarter of the radius wide, so nearby map positions at the same zoom share results. Add `&refresh=1` to force a new search.

## Install as an app (Android + iPhone)

OfferzCrave is an installable web app (PWA): it opens full-screen from the home screen with its own icon, and updates arrive automatically. No app store is needed.

- **Android (Chrome):** open the app and tap **📲 Install app** (top right, or on the sign-up card), or use Chrome's menu → *Install app*.
- **iPhone (Safari):** tap **📲 Install app** for a short guide: Share → **Add to Home Screen** → Add. It only works in Safari, not in browsers inside other apps.
- Pieces: `public/manifest.webmanifest` (name, colours, full-screen), `public/icons/` (192/512, Android "maskable", iPhone 180), `public/sw.js` (service worker: network first, last version offline; API calls are never cached).
- A Play Store / App Store version would wrap this same web app (Android: Trusted Web Activity; iPhone: needs a Mac with Xcode and an Apple developer account).

## Hosting

- Serve the app over **https**: browsers only share the user's location on secure connections.
- All paths in the app are relative (`style.css`, `app.js`, `api/…`), so it works at the root of a domain or under a subpath behind a reverse proxy.
- Behind a reverse proxy, set `HOST=127.0.0.1` so the app is only reachable through the proxy.
- Keep `.env`, `users.json` and `.cache.json` outside any public web folder.

## Config (`.env`)

| var | default | |
|---|---|---|
| `PARALLEL_API_KEY` | — | required for live data |
| `PARALLEL_EFFORT` | `medium` | `low` takes about 5–10 s, `medium` about 15–20 s, `high` about 30–60 s |
| `CACHE_TTL_HOURS` | `6` | how long results are cached |
| `PORT` | `3000` | |
| `HOST` | all interfaces | `127.0.0.1` = only reachable from the same machine |
| `RESEND_API_KEY`, `MAIL_FROM` | — | email delivery for registration codes; without them codes go to the server log |

## Next steps

- Add a scheduled job that fills the cache for your main university cities, so users never wait for a live search.
- Store offers in a database and remove duplicates across searches.
- Wrap the frontend as a PWA or in Capacitor to make an installable mobile app.
