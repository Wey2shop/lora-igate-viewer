"use strict";
// LoRa iGate Viewer — front end. Talks only to the local server (/api/*).

const S = {
  packets: [], lastId: 0, hours: 24, filter: "all", search: "",
  replay: null,            // null = live, else epoch seconds
  sel: null, selPacket: null,
  cfg: null, now: Date.now() / 1000, canSend: { rf: false, net: false },
  layers: { mine: true, lora: true, coverage: false, rings: true },
  covDays: 30, coverage: [],
  msgs: [], peer: null,
  win: null,               // [from, to] epoch seconds when a From/To range is set
  gen: 0, loading: false,  // packet-load generation, so stale polls are dropped
};
const TOKEN = document.querySelector('meta[name="viewer-token"]').content;
const post = (path, body) => fetch(path, {
  method: "POST", headers: { "Content-Type": "application/json", "X-Viewer-Token": TOKEN }, body: JSON.stringify(body),
}).then((r) => r.json());

// ---------------------------------------------------------------- helpers
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// A colour variable as the browser resolves it for the current theme (the variables hold
// light-dark(...), which only becomes a real colour once it's applied to something).
let cssProbe;
function css(name) {
  if (!cssProbe) { cssProbe = document.createElement("i"); cssProbe.hidden = true; document.body.appendChild(cssProbe); }
  cssProbe.style.color = `var(${name})`;
  return getComputedStyle(cssProbe).color;
}
const pad = (n) => String(n).padStart(2, "0");
const utc = (e) => { const d = new Date(e * 1000); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
const utcDate = (e) => new Date(e * 1000).toISOString().slice(0, 10);
const fullTime = (e) => `${utcDate(e)} ${utc(e)} UTC`;
// day/month/year, as the From/To boxes show it
const dmyTime = (e) => { const d = new Date(e * 1000);
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${utc(e)} UTC`; };
function ago(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec} s ago`;
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} h ${Math.round((sec % 3600) / 60)} min ago`;
  return `${Math.round(sec / 86400)} days ago`;
}
const fmtKm = (km) => km == null ? "—" : km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
const info = (raw) => raw.slice(raw.indexOf(":") + 1);
const api = (path) => fetch(path, { cache: "no-store" }).then((r) => r.json());

// LoRa SF12 decodes down to about -20 dB SNR / -137 dBm; thresholds for 4 bars.
const rssiQ = (r) => r == null ? 0 : r > -90 ? 4 : r > -105 ? 3 : r > -115 ? 2 : 1;
const snrQ = (s) => s == null ? 0 : s >= 5 ? 4 : s >= 0 ? 3 : s >= -10 ? 2 : 1;
const qWord = ["", "weak", "fair", "good", "strong"];
function meter(label, q, value, unit) {
  const bars = [1, 2, 3, 4].map((i) => `<i class="${i <= q ? "on" : ""}"></i>`).join("");
  return `<span class="meter" title="${label} ${value} ${unit} (${qWord[q]})"><b>${label}</b><span class="bars q${q}">${bars}</span>${esc(value)}</span>`;
}
const signal = (p) => p.rssi == null ? "" : meter("RSSI", rssiQ(p.rssi), p.rssi, "dBm") + meter("SNR", snrQ(p.snr), p.snr, "dB");

const DEVICES = [
  ["APLRG", "CA2RXU LoRa iGate"], ["APLRT", "CA2RXU LoRa tracker"], ["APLG", "LoRa gateway (OE5BPA)"],
  ["APLT", "LoRa tracker (OE5BPA)"], ["APDW", "Direwolf"], ["APDR", "APRSdroid"], ["APMI", "Microsat WX3in1"],
  ["APNU", "UIDIGI"], ["APDG", "D-Star / DMR gateway"], ["APOT", "OpenTracker"], ["APK0", "Kenwood radio"],
  ["APY", "Yaesu radio"], ["APAT", "Anytone radio"], ["APWW", "UI-View / APRSIS32"], ["APLC", "LoRa APRS"],
  ["APRX", "aprx digipeater"], ["APMG", "PiGate"], ["APN", "Network node"],
];
const device = (dest) => (DEVICES.find(([p]) => (dest || "").toUpperCase().startsWith(p)) || [, null])[1];

function howHeard(p) {
  if (p.source === "rf") return p.direct ? "Heard direct by your iGate" : "Heard by your iGate via a digipeater";
  const path = p.path || "";
  if (/qAC|qAU|TCPIP/.test(path)) return "Sent over the internet";
  if (p.gate === S.cfg?.igate_call) return "Gated by your iGate";
  return p.gate ? `Heard on RF by ${p.gate}` : "From APRS-IS";
}

// ---------------------------------------------------------------- derived data
// With a From/To range set, its end stands in for "now".
const endT = () => S.win ? S.win[1] : S.now;
const upTo = () => S.replay ?? endT();
const isMine = (call) => !!S.cfg?.callsign && call.toUpperCase().split("-")[0] === S.cfg.callsign;

function visiblePackets(t = upTo()) {
  // hide APRS-IS copies of packets my iGate already logged over RF
  const rfSeen = new Map();
  for (const p of S.packets) if (p.source === "rf") {
    const k = p.src + "|" + info(p.raw);
    (rfSeen.get(k) || rfSeen.set(k, []).get(k)).push(p.epoch);
  }
  return S.packets.filter((p) => {
    if (p.epoch > t) return false;
    if (p.source === "net") {
      const e = rfSeen.get(p.src + "|" + info(p.raw));
      if (e && e.some((x) => Math.abs(x - p.epoch) < 180)) return false;
    }
    return true;
  });
}

function buildStations(pk) {
  const m = new Map();
  for (const p of pk) {
    let s = m.get(p.src);
    if (!s) m.set(p.src, s = { call: p.src, n: 0, rep: 0, rf: 0, lora: false, last: null, pos: null, best: null, track: [] });
    s.n++; s.last = p;
    s.rep += p.rep || 0;   // identical fixed-station beacons folded into this one by the server
    if (p.lora) s.lora = true;
    if (p.source === "rf" || p.gate === S.cfg?.igate_call) s.rf++;
    if (p.rssi != null && (s.best == null || p.rssi > s.best)) s.best = p.rssi;
    if (p.lat != null) {
      s.pos = p;
      // one point per place: repeats at the same spot keep the newest packet
      const t = s.track[s.track.length - 1];
      if (t && t.lat === p.lat && t.lon === p.lon) s.track[s.track.length - 1] = p; else s.track.push(p);
    }
  }
  for (const s of m.values()) s.cat = isMine(s.call) ? "mine" : s.lora ? "lora" : "other";
  return m;
}

// ---------------------------------------------------------------- APRS symbols
// Standard APRS symbol sheets (hessu/aprs-symbols, CC BY-SA): 16 columns × 6 rows, '!'..'~'.
// Sheet 0 = primary table "/", 1 = alternate table "\", 2 = overlay characters (0-9, A-Z).
const SYM_URL = "https://cdn.jsdelivr.net/gh/hessu/aprs-symbols@master/png/aprs-symbols-48-";
function symCell(ch) {
  const i = Math.max(0, Math.min(93, (ch || "/").charCodeAt(0) - 33));
  return `-${(i % 16) * 24}px -${Math.floor(i / 16) * 24}px`;
}
function symbolHtml(table, code) {
  if (!code) return null;
  const sheet = table === "/" ? 0 : 1;
  const layer = (s, ch) => `<i style="background-image:url(${SYM_URL}${s}.png);background-position:${symCell(ch)}"></i>`;
  let html = layer(sheet, code);
  if (table && table !== "/" && table !== "\\") html += layer(2, table);   // overlay letter/digit
  return html;
}
function symIcon(table, code, cat, sel, opacity) {
  const inner = symbolHtml(table, code);
  return L.divIcon({
    className: "",
    html: inner ? `<div class="sym ${cat}${sel ? " sel" : ""}" style="opacity:${opacity}">${inner}</div>`
                : `<div class="sym nosym ${cat}${sel ? " sel" : ""}" style="opacity:${opacity}"></div>`,
    iconSize: [24, 24], iconAnchor: [12, 12],
  });
}

// ---------------------------------------------------------------- station types (from the APRS symbol)
// The same letter means different things on the primary ("/") and alternate/overlay tables,
// e.g. "/a" is an ambulance but "\a" / "La" is the red ARES/LoRa diamond.
const TYPES = [
  { id: "people",   name: "People",           icon: ["/", "["], primary: "[e",          alt: "" },
  { id: "vehicles", name: "Cars & vehicles",  icon: ["/", ">"], primary: ">kuvjRUafP4", alt: ">kuv" },
  { id: "bikes",    name: "Bikes",            icon: ["/", "b"], primary: "b<",          alt: "" },
  { id: "craft",    name: "Boats & aircraft", icon: ["/", "s"], primary: "sY'^OCX",     alt: "s^" },
  { id: "fixed",    name: "Fixed stations",   icon: ["L", "&"] },   // iGates, digis, homes, WX…
];
function symType(table, code) {
  if (!code) return "fixed";
  const key = table === "/" ? "primary" : "alt";
  return TYPES.find((t) => t[key] && t[key].includes(code))?.id || "fixed";
}
S.types = Object.assign(Object.fromEntries(TYPES.map((t) => [t.id, true])),
  JSON.parse(localStorage.getItem("types") || "{}"));
S.movingOnly = localStorage.getItem("movingOnly") === "1";
S.onlyMine = localStorage.getItem("onlyMine") === "1";

// Is this station shown on the map under the current map-key choices? (The selected one always is.)
function onMap(s) {
  if (!s.pos || s.call === S.cfg.igate_call) return false;
  if (s.call === S.sel) return true;
  if (S.search && !s.call.includes(S.search)) return false;
  if (s.cat === "other") return false;
  if (S.onlyMine && s.cat !== "mine") return false;
  if (S.movingOnly && s.track.length < 2) return false;
  return !!S.types[symType(s.pos.symbol_table, s.pos.symbol)];
}

function renderTypes(stations) {
  // count every station of each type, whatever is ticked, so a 0 really means none
  const n = Object.fromEntries(TYPES.map((t) => [t.id, 0]));
  for (const s of stations.values())
    if (s.pos && s.call !== S.cfg.igate_call && s.cat !== "other" && (!S.onlyMine || s.cat === "mine") &&
        (!S.movingOnly || s.track.length > 1)) n[symType(s.pos.symbol_table, s.pos.symbol)]++;
  $("#types").innerHTML = TYPES.map((t) => `<label><input type="checkbox" data-type="${t.id}"${S.types[t.id] ? " checked" : ""}>
    <span class="sym tiny">${symbolHtml(t.icon[0], t.icon[1])}</span>${t.name}<span class="tcount">${n[t.id]}</span></label>`).join("");
}

// ---------------------------------------------------------------- map
let map, home, markers = new Map(), tracks, rings, covLayer, heat;

function initMap() {
  const c = S.cfg;
  home = c.home_lat != null ? [c.home_lat, c.home_lon] : null;
  map = L.map("map", { zoomControl: false, preferCanvas: true }).setView(home || [30, 0], home ? 10 : 2);
  const osm = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: "© OpenStreetMap contributors" }).addTo(map);
  const topo = L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", {
    maxZoom: 17, attribution: "© OpenStreetMap contributors, SRTM · © OpenTopoMap (CC-BY-SA)" });
  L.control.layers({ "Street map": osm, "Terrain": topo }, null, { position: "bottomright" }).addTo(map);
  L.control.zoom({ position: "bottomright" }).addTo(map);
  L.control.scale({ position: "bottomleft", imperial: false }).addTo(map);

  rings = L.layerGroup();
  tracks = L.layerGroup().addTo(map);
  covLayer = L.layerGroup();
  if (!home) return;
  for (const km of [10, 25, 50, 100]) {
    L.circle(home, { radius: km * 1000, color: css("--ink-3"), weight: 1, dashArray: "4 6", fill: false, interactive: false }).addTo(rings);
    L.tooltip({ permanent: true, direction: "center", className: "lbl" })
      .setLatLng([home[0] + km / 111.32, home[1]]).setContent(`${km} km`).addTo(rings);
  }
  rings.addTo(map);

  // CA2RXU iGates beacon the LoRa-gateway symbol: "&" with an "L" overlay
  L.marker(home, { icon: symIcon("L", "&", "mine home", false, 1), zIndexOffset: 700 })
    .bindTooltip(c.igate_call, { permanent: true, direction: "right", offset: [10, 0], className: "lbl" })
    .on("click", () => select(c.igate_call)).addTo(map);
}

function renderMap(stations) {
  const t = upTo();
  const seen = new Set();
  tracks.clearLayers();
  for (const s of stations.values()) {
    if (!onMap(s)) continue;
    seen.add(s.call);
    const age = t - s.last.epoch, op = age < 3600 ? 1 : age < 6 * 3600 ? 0.7 : 0.45;
    const col = css("--" + s.cat), sel = S.sel === s.call;
    // a picked packet (log row, history row or track dot) moves the selected station's icon there
    const picked = sel && S.selPacket != null ? s.track.find((p) => p.id === S.selPacket) ||
      (() => { const p = S.packets.find((x) => x.id === S.selPacket); return p && p.src === s.call && p.lat != null && p.epoch <= t ? p : null; })() : null;
    const at = picked || s.pos;
    const key = [at.symbol_table, at.symbol, s.cat, sel, op].join("|");
    let mk = markers.get(s.call);
    if (!mk) {
      mk = L.marker([at.lat, at.lon], { icon: symIcon(at.symbol_table, at.symbol, s.cat, sel, op) })
        .on("click", () => select(s.call)).addTo(map);
      mk._key = key;
      markers.set(s.call, mk);
    } else {
      mk.setLatLng([at.lat, at.lon]);
      if (mk._key !== key) { mk.setIcon(symIcon(at.symbol_table, at.symbol, s.cat, sel, op)); mk._key = key; }
      if (!map.hasLayer(mk)) mk.addTo(map);
    }
    mk.setZIndexOffset(sel ? 900 : s.cat === "mine" ? 800 : s.cat === "lora" ? 400 : 0);
    const wantLabel = s.cat !== "other" || sel || map.getZoom() >= 12;
    if (wantLabel && !mk.getTooltip()) mk.bindTooltip(s.call, { permanent: true, direction: "right", offset: [12, 0], className: `lbl ${s.cat}` });
    if (!wantLabel && mk.getTooltip()) mk.unbindTooltip();
    if ((sel || s.cat === "mine") && s.track.length > 1)
      L.polyline(s.track.map((p) => [p.lat, p.lon]), { color: col, weight: 2, opacity: 0.8, interactive: false }).addTo(tracks);
    // the open station: a clickable dot on every place it reported, tied to that packet in the log
    if (sel && s.track.length > 1) {
      for (const p of s.track.slice(-2000)) {
        const on = p === picked;
        L.circleMarker([p.lat, p.lon], { radius: on ? 6 : 4, color: on ? css("--ink") : "#fff", weight: on ? 2 : 1.5,
          fillColor: col, fillOpacity: 1 })
          .bindTooltip(`${dmyTime(p.epoch)}<br><small>Click to copy this time for From / To</small>`,
            { direction: "top", offset: [0, -4] })
          .on("click", () => { pickPacket(p.id); copyTime(p.epoch); })
          .addTo(tracks);
      }
    }
  }
  for (const [call, mk] of markers) if (!seen.has(call) && map.hasLayer(mk)) map.removeLayer(mk);
}

// coverage: every position my iGate has heard, as heatmap + outline + lines to the iGate
function hull(pts) {
  const p = pts.map((x) => [x[1], x[0]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return [];
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const x of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], x) <= 0) lo.pop(); lo.push(x); }
  for (const x of p.slice().reverse()) { while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], x) <= 0) up.pop(); up.push(x); }
  return lo.slice(0, -1).concat(up.slice(0, -1)).map((x) => [x[1], x[0]]);
}

async function loadCoverage() {
  S.coverage = await api(`/api/coverage?days=${S.covDays}`);
  renderCoverage();
}

function renderCoverage() {
  covLayer.clearLayers();
  if (heat) { map.removeLayer(heat); heat = null; }
  const st = $("#covstats");
  if (!S.layers.coverage) { map.removeLayer(covLayer); st.textContent = ""; return; }
  const pts = S.coverage;
  if (!home) { st.textContent = "Set your location in Settings first."; return; }
  if (!pts.length) { st.textContent = "Nothing heard yet in this period."; covLayer.addTo(map); return; }
  const col = css("--cov");
  const h = hull(pts.map((p) => [p.lat, p.lon]).concat([home]));
  if (h.length) L.polygon(h, { color: col, weight: 2, fillColor: col, fillOpacity: 0.08, interactive: false }).addTo(covLayer);
  const far = new Map();
  for (const p of pts) {
    const km = map.distance(home, [p.lat, p.lon]) / 1000;
    if (!far.has(p.src) || far.get(p.src).km < km) far.set(p.src, { ...p, km });
  }
  for (const p of far.values())
    L.polyline([home, [p.lat, p.lon]], { color: col, weight: 1, opacity: 0.45, dashArray: p.direct ? null : "3 5", interactive: false }).addTo(covLayer);
  heat = L.heatLayer(pts.map((p) => [p.lat, p.lon, 0.7]), { radius: 22, blur: 18, maxZoom: 13,
    gradient: { 0.3: "#c9bff7", 0.6: "#9887ef", 1: "#4b2fc4" } });
  covLayer.addTo(map); heat.addTo(map);
  const best = [...far.values()].sort((a, b) => b.km - a.km)[0];
  st.innerHTML = `${far.size} station${far.size === 1 ? "" : "s"} heard<br>Furthest: <b>${esc(best.src)}</b> ${fmtKm(best.km)}`;
}

// ---------------------------------------------------------------- log
function renderLog(pk, stations) {
  const q = S.search.toUpperCase(), ig = S.cfg.igate_call;
  let rows = pk.filter((p) => {
    if (q && !p.src.includes(q) && !(p.addressee || "").toUpperCase().includes(q)) return false;
    if (S.filter === "rf") return p.source === "rf" || p.gate === ig;
    return true;
  });
  const total = rows.length;
  rows = rows.slice(-400).reverse();
  const today = utcDate(S.now);
  const el = $("#log");
  if (!rows.length) {
    el.innerHTML = `<div class="empty">${S.packets.length ? "No packets match." : "Waiting for packets…<br>New packets appear here within a few seconds."}</div>`;
  } else {
    el.innerHTML = rows.map((p) => {
      const cat = stations.get(p.src)?.cat || "other";
      const d = utcDate(p.epoch);
      return `<div class="row${p.id === S.selPacket ? " sel" : ""}" data-id="${p.id}">
        <div class="t">${utc(p.epoch)}${d !== today ? `<small>${d.slice(5)}</small>` : ""}</div>
        <div class="w"><span class="dot ${cat}"></span><span class="call">${esc(p.src)}</span><span class="kind">${esc(p.kind)}</span>
          <div class="what">${esc(p.english)}</div>
          <div class="via">${esc(howHeard(p))}</div></div>
        <div class="sig">${p.source === "rf" ? signal(p) : '<span class="net">internet</span>'}</div></div>`;
    }).join("");
  }
  $("#logfoot").textContent = `${total} packet${total === 1 ? "" : "s"}` + (total > 400 ? " · newest 400 shown" : "") +
    ` · ${stations.size} station${stations.size === 1 ? "" : "s"}` +
    (S.folded ? " · fixed-station repeats folded" : "") +
    (S.capped ? " · limit reached: use From/To for older fixed stations" : "");
  $("#logfoot").title = S.folded ? `${S.folded} identical repeat beacons from fixed stations aren't listed (they're still saved). ` +
    "Your iGate's packets, your own callsign and moving stations are always shown in full." : "";
}

// ---------------------------------------------------------------- station panel
function renderPanel(stations, pk) {
  const panel = $("#panel");
  if (!S.sel) { panel.hidden = true; return; }
  const s = stations.get(S.sel);
  const hist = pk.filter((p) => p.src === S.sel).reverse();
  panel.hidden = false;
  if (!s) {
    const mine = S.sel === S.cfg.igate_call;
    const rf = pk.filter((p) => p.source === "rf").length;
    $("#panel-body").innerHTML = `<div class="ph">${esc(S.sel)}<span class="badge mine">Mine</span></div>` + (mine
      ? `<div class="via">Your LoRa iGate · ${esc(S.cfg.igate_url)}</div>
         <div class="facts"><div>Packets heard on RF<b>${rf}</b></div><div>Stations on map<b>${stations.size}</b></div></div>
         <p class="empty">Its own beacon (sent hourly) shows here once APRS-IS relays it.</p>`
      : `<p class="empty">Nothing heard from this station in the selected period.</p>`);
    return;
  }
  const catName = { mine: "Mine", lora: "LoRa", other: "APRS" }[s.cat];
  const last = s.last, pos = s.pos;
  const dev = device(last.dest);
  const comment = [...hist].find((p) => p.lat != null)?.english.match(/“(.*)”$/)?.[1];
  const oldHist = $("#panel-body .hist"), keepScroll = oldHist && panel.dataset.call === s.call ? oldHist.scrollTop : 0;
  panel.dataset.call = s.call;
  $("#panel-body").innerHTML = `
    <div class="ph">${pos && pos.symbol ? `<span class="sym inline">${symbolHtml(pos.symbol_table, pos.symbol)}</span>` : ""}${esc(s.call)}<span class="badge ${s.cat}">${catName}</span></div>
    ${dev ? `<div class="via">${esc(dev)}</div>` : ""}
    <div class="facts">
      <div>Last heard<b>${ago(upTo() - last.epoch)}</b></div>
      <div>Packets<b>${s.n + s.rep}${s.rf ? ` · ${s.rf} via your iGate` : ""}</b>${s.rep
        ? `<small class="folded" title="Identical repeat beacons are kept in the database but not listed">${s.rep} repeat${s.rep === 1 ? "" : "s"} folded</small>` : ""}</div>
      <div>Distance<b>${pos ? fmtKm(pos.km) : "no position"}</b></div>
      <div>Best signal<b>${s.best != null ? s.best + " dBm" : "—"}</b></div>
    </div>
    ${comment ? `<div class="comment">“${esc(comment)}”</div>` : ""}
    <div class="hist">${hist.slice(0, 300).map((p) => `
      <div class="hrow${p.id === S.selPacket ? " sel" : ""}${p.lat != null ? " haspos" : ""}" data-id="${p.id}">
        <div class="hm"><span>${fullTime(p.epoch)}</span><span>${esc(ago(upTo() - p.epoch))}</span></div>
        <div>${esc(p.english)}</div>
        ${p.source === "rf" ? `<div class="hsig">${signal(p)}</div>` : `<div class="via">${esc(howHeard(p))}</div>`}
        <div class="raw">${esc(p.raw)}</div></div>`).join("")}</div>
    <div class="links"><button type="button" class="btn2" data-msg="${esc(s.call)}">✉ Message ${esc(s.call)}</button>
      <a href="https://aprs.fi/#!call=a%2F${encodeURIComponent(s.call)}" target="_blank" rel="noopener">Open on aprs.fi</a></div>`;
  // re-rendering every few seconds mustn't throw the history list back to the top
  const h = $("#panel-body .hist");
  h.scrollTop = keepScroll;
  if (S.scrollToPick) {
    S.scrollToPick = false;
    h.querySelector(".hrow.sel")?.scrollIntoView({ block: "nearest" });
    $("#log .row.sel")?.scrollIntoView({ block: "nearest" });
  }
}

// a packet picked on the map's track dots or in the station's history: highlight it everywhere,
// move the station's icon to where it was
function pickPacket(id, fly = false) {
  S.selPacket = id; S.scrollToPick = true;
  const p = S.packets.find((x) => x.id === id);
  if (fly && p && p.lat != null) flyVisible(p.lat, p.lon, 13);
  render();
}

// ---------------------------------------------------------------- messaging
const STATUS_TXT = {
  queued: "Sending…", sent: "Sent · waiting for reply", delivered: "✓ Delivered", rejected: "Rejected by station",
  failed: "No acknowledgement after 4 tries", error: "Couldn't send", received: "",
};
function conversations() {
  const m = new Map();
  for (const x of S.msgs) {
    const c = m.get(x.peer) || { peer: x.peer, last: x, n: 0, unread: 0 };
    c.last = x; c.n++;
    if (x.dir === "in" && x.epoch > lastSeen(x.peer)) c.unread++;
    m.set(x.peer, c);
  }
  return [...m.values()].sort((a, b) => b.last.epoch - a.last.epoch);
}
const lastSeen = (peer) => +(localStorage.getItem("seen:" + peer) || 0);
function markSeen(peer) { if (peer) localStorage.setItem("seen:" + peer, String(Date.now() / 1000)); }

function renderMessages() {
  const convs = conversations();
  const unread = convs.reduce((n, c) => n + (c.peer === S.peer && S.filter === "msg" ? 0 : c.unread), 0);
  $("#unread").hidden = !unread; $("#unread").textContent = unread;
  if (S.filter !== "msg") return;
  if (S.peer) markSeen(S.peer);
  $("#convs").innerHTML = `<button class="conv new${S.peer ? "" : " on"}" data-peer="">＋ New message</button>` +
    convs.map((c) => `<button class="conv${c.peer === S.peer ? " on" : ""}" data-peer="${esc(c.peer)}">
      <b>${esc(c.peer)}</b>${c.unread && c.peer !== S.peer ? `<span class="unread">${c.unread}</span>` : ""}
      <span>${esc((c.last.dir === "out" ? "You: " : "") + c.last.text)}</span></button>`).join("");
  $("#threadhead").textContent = S.peer ? `${S.peer}` : "New message";
  const list = S.msgs.filter((x) => x.peer === S.peer);
  const box = $("#bubbles");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.innerHTML = !S.peer
    ? `<div class="empty">Type a callsign and a message below.<br>Replies appear here, and the log shows every packet.</div>`
    : list.map((x) => `<div class="bubble ${x.dir}">
        <div>${esc(x.text)}</div>
        <div class="bmeta">${utc(x.epoch)} UTC${x.dir === "in" ? ` · ${x.route === "rf" ? "heard on RF" : "via internet"}`
          : ` · ${esc(STATUS_TXT[x.status] || x.status)}${x.via ? ` · ${esc(x.via)}` : ""}`}
          ${x.error ? `<div class="berr">${esc(x.error)}</div>` : ""}
          ${x.dir === "out" && ["failed", "error"].includes(x.status) ? `<button class="linkbtn" data-retry="${x.id}">Try again</button>` : ""}</div></div>`).join("");
  if (atBottom) box.scrollTop = box.scrollHeight;
  if (S.peer && document.activeElement !== $("#to")) $("#to").value = S.peer;
  composeNote();
}
function composeNote() {
  const r = $("#route").value, c = S.canSend, me = S.cfg.msg_call;
  let note = "";
  if (!me) note = "Set “Send messages as” in Settings ⚙ to start messaging.";
  else if (r === "rf" && !c.rf) note = "RF sending needs the iGate's KISS port in Settings ⚙.";
  else if (r === "net" && !c.net) note = "Internet sending needs your APRS-IS passcode in Settings ⚙.";
  else if (r === "auto" && !c.rf && !c.net) note = "Add the KISS port or an APRS-IS passcode in Settings ⚙ to send.";
  else note = `Sending as ${me}` + (r === "auto" ? (c.rf && c.net ? " · RF first, internet if no reply in 30 s" : c.rf ? " · RF only (no passcode set)" : " · internet only") : "");
  $("#composenote").textContent = note;
}
async function loadMessages() {
  try { S.msgs = await api("/api/messages"); renderMessages(); } catch (e) { /* ignore */ }
}
function openChat(peer) {
  S.peer = peer || null;
  document.querySelector('.tab[data-f="msg"]').click();
  $("#to").value = peer || "";
  (peer ? $("#text") : $("#to")).focus();
}

// ---------------------------------------------------------------- settings
const F = () => $("#settings").elements;
async function openSettings(first = false) {
  const s = await api("/api/settings");
  const f = F();
  for (const [k, v] of Object.entries(s)) {
    const el = f.namedItem(k); if (!el) continue;
    if (el.type === "checkbox") el.checked = !!v; else el.value = v ?? "";
  }
  // Windows startup: only possible from the packaged .exe
  const sw = f.namedItem("start_with_windows"), sm = f.namedItem("start_minimised");
  $("#startup-set").disabled = !s.startup_available;
  if (!s.startup_available) $("#startup-note").textContent = "Available when running LoRa-iGate-Viewer.exe.";
  const syncMin = () => { sm.disabled = !sw.checked || !s.startup_available; sm.closest("label").classList.toggle("off", sm.disabled); };
  sw.onchange = syncMin; syncMin();
  // theme previews as you pick it; closing without saving puts the saved one back
  const th = f.namedItem("theme"), savedTheme = s.theme || "system";
  th.onchange = () => { document.documentElement.dataset.theme = th.value; render(); };
  $("#settings-close").onclick = () => { document.documentElement.dataset.theme = savedTheme; $("#modal").hidden = true; render(); };
  f.namedItem("aprs_is_passcode").value = "";
  f.namedItem("aprs_is_passcode").placeholder = s.has_passcode ? "Saved · type to change" : "Blank = receive only";
  $("#settings-title").textContent = first ? "Welcome — set up your iGate" : "Settings";
  $("#settings-intro").textContent = first
    ? "Enter your own iGate's details. Everything stays on this computer, in config.json next to the program."
    : "Changes take effect when you save.";
  $("#settings-close").hidden = first;
  $("#formerr").textContent = ""; $("#test-result").textContent = "";
  document.querySelectorAll("#settings .bad").forEach((e) => e.classList.remove("bad"));
  document.querySelectorAll("#settings .err").forEach((e) => e.remove());
  $("#modal").hidden = false;
  f.namedItem("callsign").focus();
}
function formData() {
  const o = {};
  for (const el of F()) if (el.name) o[el.name] = el.type === "checkbox" ? el.checked : el.value;
  return o;
}
async function saveSettings(e) {
  e.preventDefault();
  document.querySelectorAll("#settings .bad").forEach((x) => x.classList.remove("bad"));
  document.querySelectorAll("#settings .err").forEach((x) => x.remove());
  $("#save").disabled = true;
  const r = await post("/api/settings", formData()).finally(() => { $("#save").disabled = false; });
  if (!r.ok) {
    for (const [k, msg] of Object.entries(r.errors || {})) {
      const el = F().namedItem(k); if (!el) continue;
      el.classList.add("bad");
      el.insertAdjacentHTML("afterend", `<small class="err">${esc(msg)}</small>`);
    }
    $("#formerr").textContent = r.error || "Please fix the highlighted fields.";
    return;
  }
  location.reload();
}
async function testIgate() {
  const d = formData(), out = $("#test-result");
  out.className = "testresult"; out.textContent = "Testing…";
  const r = await post("/api/test-igate", d);
  const parts = [];
  parts.push(r.web ? `✓ Web page OK (${r.packets} recent packet${r.packets === 1 ? "" : "s"})` : "✗ Can't read the iGate's web page");
  if (+d.igate_kiss_port) parts.push(r.kiss ? "✓ KISS port open" : "✗ KISS port not answering");
  out.textContent = parts.join(" · ");
  out.classList.add(r.web && (r.kiss || !+d.igate_kiss_port) ? "good" : "badtxt");
}

// fly so the point lands in the part of the map the station panel doesn't cover
function flyVisible(lat, lon, minZoom) {
  const z = Math.max(map.getZoom(), minZoom);
  // nudge the point away from wherever the (movable) panel sits over the map
  let shift = 0;
  const pn = $("#panel");
  if (!pn.hidden) {
    const m = map.getContainer().getBoundingClientRect(), r = pn.getBoundingClientRect();
    const overlap = Math.max(0, Math.min(r.right, m.right) - Math.max(r.left, m.left));
    if (overlap > 0) shift = (r.left + r.width / 2 < m.left + m.width / 2 ? 1 : -1) * overlap / 2;
  }
  const c = map.unproject(map.project([lat, lon], z).subtract([shift, 0]), z);
  map.flyTo(c, z, { duration: 0.6 });
}

function select(call, packetId = null, fly = true) {
  S.sel = call; S.selPacket = packetId;
  $("#panel").hidden = false;
  render();
  if (!fly) return;
  const p = packetId && S.packets.find((x) => x.id === packetId);
  const target = p && p.lat != null ? p : buildStations(visiblePackets()).get(call)?.pos;
  if (target) flyVisible(target.lat, target.lon, 12);
}

// ---------------------------------------------------------------- replay
function range() {
  if (S.win) return S.win;
  const end = S.now;
  const start = S.hours > 0 ? end - S.hours * 3600 : (S.packets[0]?.epoch ?? end - 3600);
  return [start, end];
}
const SMAX = 100000;          // slider resolution (fine enough for second-level steps over a day)
const FINE = 0.1;             // Shift-drag moves at a tenth of normal speed
function syncSlider() {
  const [a, b] = range();
  // no time label on the bar (the log and panel show times); hovering the slider shows it
  const sl = $("#slider");
  sl.value = S.replay == null ? SMAX : Math.round(((S.replay - a) / (b - a)) * SMAX);
  sl.title = (S.replay == null ? (S.win ? fullTime(S.win[1]) : "Live") : fullTime(S.replay)) +
    "\nDrag to replay · hold Shift while dragging for fine control";
  $("#live").classList.toggle("on", S.replay == null && !S.win);
}

// Clicking a track dot "copies" its time; the next click in From or To pastes it there.
function copyTime(epoch) {
  S.copied = epoch;
  $("#win-err").textContent = "";
  $("#win-note").textContent = `Copied ${dmyTime(epoch)} · click From or To to paste`;
  $("#winform").classList.add("paste");
}
function pasteTime(input) {
  if (S.copied == null) return false;
  input.value = toInput(S.copied);
  input.classList.remove("bad");
  S.copied = null;
  $("#win-note").textContent = "";
  $("#winform").classList.remove("paste");
  return true;
}

// From/To boxes hold UTC times (like the rest of the app) as "YYYY-MM-DDTHH:MM"
const toInput = (e) => new Date(e * 1000).toISOString().slice(0, 16);
const fromInput = (v) => v ? Date.parse(v + ":00Z") / 1000 : NaN;
const winQuery = () => S.win ? `from=${Math.floor(S.win[0])}&to=${Math.ceil(S.win[1])}` : `hours=${S.hours}`;
let playTimer = null;
function stopPlay() { clearInterval(playTimer); playTimer = null; $("#play").textContent = "▶"; }

// ---------------------------------------------------------------- journey + graphs (the open station, over the period)
// Each measure gets its own lane on one shared timeline (different units never share a y-axis).
const SERIES = [
  { id: "elev",  name: "Elevation",         unit: "m",    dp: 0, color: "--s1" },   // ground height (Open-Meteo)
  { id: "speed", name: "Speed",             unit: "km/h", dp: 0, color: "--s2" },
  { id: "km",    name: "Distance from iGate", unit: "km", dp: 2, color: "--s3" },
  { id: "rssi",  name: "RSSI",              unit: "dBm",  dp: 0, color: "--s4" },
  { id: "snr",   name: "SNR",               unit: "dB",   dp: 2, color: "--s5" },
];
S.gShow = Object.assign(Object.fromEntries(SERIES.map((s) => [s.id, true])), JSON.parse(localStorage.getItem("graphShow") || "{}"));
const JITTER_M = 10;   // ignore GPS wobble: a step only counts once the station is this far from the last counted point
const GAP_S = 15 * 60; // no packet for this long breaks the line instead of drawing straight across

// Ground elevation per place, fetched through the local server (which asks Open-Meteo once per place
// and keeps the answer). Keys match the server's rounding.
S.elev = new Map(); S.elevBusy = false; S.elevError = null; S.elevPending = 0;
const elevKey = (lat, lon) => `${lat.toFixed(4)},${lon.toFixed(4)}`;
async function fetchElevations(rows) {
  if (S.elevBusy || Date.now() < (S.elevRetryAt || 0)) return;   // after a failure, wait a minute before asking again
  const need = [...new Set(rows.filter((r) => r.lat != null && !S.elev.has(elevKey(r.lat, r.lon)))
    .map((r) => elevKey(r.lat, r.lon)))];
  if (!need.length) return;
  S.elevBusy = true; S.elevError = null;
  try {
    const res = await post("/api/elevation", { points: need.map((k) => k.split(",").map(Number)) });
    need.forEach((k, i) => { if (res.elevation[i] != null || !res.error) S.elev.set(k, res.elevation[i]); });
    S.elevError = res.error; S.elevPending = res.pending;
  } catch (e) { S.elevError = "Couldn't look up elevation"; }
  if (S.elevError) S.elevRetryAt = Date.now() + 60000;
  S.elevBusy = false; S.gKey = null; render();
}

// The open station's packets over the whole period (not cut at the replay point), one row per packet
function stationRows(call) {
  const [a, b] = range();
  const pk = visiblePackets(Infinity).filter((p) => p.src === call && p.epoch >= a && p.epoch <= b);
  const reportsSpeed = pk.some((p) => p.kind === "position" && / km\/h/.test(p.english.replace(/ · “.*”$/, "")));
  return pk.map((p) => {
    const e = p.english.replace(/ · “.*”$/, "");      // drop the station's own comment text
    const pos = p.kind === "position" && p.lat != null;
    const sp = pos ? e.match(/(?:· |, )(\d+(?:\.\d+)?) km\/h/) : null;
    const ev = pos ? S.elev.get(elevKey(p.lat, p.lon)) : undefined;
    return { id: p.id, t: p.epoch, lat: p.lat, lon: p.lon,
      elev: ev ?? null,
      speed: sp ? +sp[1] : pos && reportsSpeed ? 0 : null,   // trackers leave speed out when standing still
      km: pos && p.km != null ? p.km : null,
      rssi: p.source === "rf" ? p.rssi : null, snr: p.source === "rf" ? p.snr : null };
  });
}
function journeyKm(rows) {
  let m = 0, last = null;
  for (const r of rows) {
    if (r.lat == null) continue;
    if (!last) { last = r; continue; }
    const d = map.distance([last.lat, last.lon], [r.lat, r.lon]);
    if (d >= JITTER_M) { m += d; last = r; }
  }
  return m / 1000;
}
function renderJourney() {
  const el = $("#journey");
  if (!S.sel) { el.textContent = "Journey —"; el.dataset.on = ""; S.jKey = null; return; }
  const key = [S.sel, ...range(), S.packets.length, S.lastId].join("|");
  if (key === S.jKey) return;     // unchanged: skip the work during replay frames
  S.jKey = key;
  const rows = stationRows(S.sel), km = journeyKm(rows);
  el.dataset.on = "1";
  el.textContent = `Journey ${rows.some((r) => r.lat != null) ? fmtKm(km) : "—"}`;
}

const svgNS = "http://www.w3.org/2000/svg";
const sv = (tag, attrs, parent) => { const n = document.createElementNS(svgNS, tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]); if (parent) parent.appendChild(n); return n; };
const niceNum = (v, dp) => v == null ? "—" : String(Number(v.toFixed(dp)));
const seriesVal = (s, v) => v == null ? "—" : s.id === "km" ? fmtKm(v) : `${niceNum(v, s.dp)} ${s.unit}`;
function niceTicks(lo, hi) {   // two clean ticks spanning the data
  if (lo === hi) { lo -= 1; hi += 1; }
  const step = Math.pow(10, Math.floor(Math.log10(hi - lo)));
  const f = [1, 2, 5, 10].find((m) => (hi - lo) / (step * m) <= 4) * step;
  return [Math.floor(lo / f) * f, Math.ceil(hi / f) * f];
}

function renderGraphs() {
  const box = $("#graphs");
  if (box.hidden) return;
  placeGraphs();
  const body = $("#g-body"), [a, b] = range();
  // only redraw when what's plotted changes (keeps the hover readout steady); the replay marker moves every frame
  const key = [S.sel, a, b, S.packets.length, S.lastId, JSON.stringify(S.gShow), S.gTable, S.gMode, S.elev.size,
    Math.round(body.clientWidth), Math.round(body.clientHeight),
    document.documentElement.dataset.theme].join("|");
  if (key === S.gKey) {
    const m = S.gMarker;
    if (m) { const on = S.replay != null; m.line.setAttribute("visibility", on ? "visible" : "hidden");
      if (on) { m.line.setAttribute("x1", m.x(S.replay)); m.line.setAttribute("x2", m.x(S.replay)); } }
    return;
  }
  S.gKey = key; S.gMarker = null;
  const da = dmyTime(a), db = dmyTime(b);   // same day: give the date once
  $("#g-sub").textContent = ` · ${da.slice(0, 16)} → ${da.slice(0, 10) === db.slice(0, 10) ? db.slice(11, 16) : db.slice(0, 16)} UTC`;
  // toggles: a line key in the series colour + the name, so colour never carries identity alone
  const tg = $("#g-toggles");
  if (!tg.childElementCount) for (const s of SERIES) {
    const l = document.createElement("label"); l.className = "gtog";
    const cb = document.createElement("input"); cb.type = "checkbox"; cb.dataset.s = s.id;
    const key = document.createElement("i"); key.className = "gkey"; key.style.background = `var(${s.color})`;
    l.append(cb, key, document.createTextNode(s.name)); tg.appendChild(l);
  }
  tg.querySelectorAll("input").forEach((cb) => { cb.checked = !!S.gShow[cb.dataset.s]; });
  if (!S.sel) { $("#g-title").textContent = "Graphs"; body.innerHTML = `<p class="gempty">Open a station on the map to graph it.</p>`; return; }
  $("#g-title").textContent = S.sel;
  const rows = stationRows(S.sel);
  if (S.gShow.elev) fetchElevations(rows);   // fills in places not looked up yet, then redraws
  const elevNote = S.gShow.elev && rows.some((r) => r.lat != null)
    ? (S.elevBusy ? "Looking up elevation…" : S.elevError ? S.elevError + "; will try again shortly."
      : "Elevation is ground height from Open-Meteo (Copernicus DEM).") : "";
  const shown = SERIES.filter((s) => S.gShow[s.id]).map((s) => ({ ...s, pts: rows.filter((r) => r[s.id] != null) }));
  const anyData = shown.some((s) => s.pts.length);
  if (!shown.length) { body.innerHTML = `<p class="gempty">Tick a measure above to show it.</p>`; return; }
  if (!anyData && S.elevBusy) { body.innerHTML = `<p class="gempty">Looking up elevation…</p>`; return; }
  if (!anyData) { body.innerHTML = `<p class="gempty">No ${shown.map((s) => s.name.toLowerCase()).join(", ")} data for ${esc(S.sel)} in this period.</p>`; return; }
  if (S.gTable) return renderGraphTable(body, rows, shown);

  const overlay = S.gMode !== "lanes";
  body.innerHTML = "";   // first, so a scrollbar from the last drawing doesn't skew the width
  const W = Math.max(260, Math.round(body.clientWidth)), R = 14, AX = 22;
  const L = overlay ? 14 : 52;
  const x = (t) => L + (t - a) / (b - a || 1) * (W - L - R);
  let H;
  const mkSvg = () => sv("svg", { viewBox: `0 0 ${W} ${H}`, class: "gsvg", role: "img",
    "aria-label": `${S.sel}: ${shown.map((s) => s.name).join(", ")} over time` }, body);
  const drawLine = (s, g, dy) => {     // the line, broken where packets stop for a while
    let d = "", prev = null;
    for (const p of s.pts) {
      d += (prev && p.t - prev.t <= GAP_S ? "L" : "M") + x(p.t).toFixed(1) + " " + (s.y(p[s.id]) - dy).toFixed(1);
      prev = p;
    }
    sv("path", { d, class: "gline", style: `stroke:var(${s.color})` }, g);
    if (s.pts.length < 40) for (const p of s.pts)   // few points: show them as small dots
      sv("circle", { cx: x(p.t), cy: s.y(p[s.id]) - dy, r: 2.5, class: "gdot", style: `fill:var(${s.color})` }, g);
  };
  let svg;
  // the caption goes in first so the chart can take whatever height is left in the window
  const cap = document.createElement("p"); cap.className = "gcap";
  const avail = () => body.clientHeight - (cap.isConnected ? cap.offsetHeight + 4 : 0) - (overlay ? 10 : 20);
  if (overlay) {
    // One plot: every line is stretched to fill the height over its own range, so shapes and timing
    // line up for comparison. No y-axis (the ranges differ); real values are in the hover readout.
    const empty = shown.filter((s) => !s.pts.length).map((s) => s.name);
    cap.textContent = "Each line is scaled to its own range so their shapes can be compared; hover for values." +
      (empty.length && !(S.elevBusy && empty.length === 1 && empty[0] === "Elevation")
        ? ` No ${empty.join(", ").toLowerCase()} data in this period.` : "") + (elevNote ? " " + elevNote : "");
    body.appendChild(cap);
    const PH = Math.max(60, avail() - AX - 6), PAD = 8;
    H = PH + AX + 6;
    svg = mkSvg(); svg.classList.add("flat");
    for (const s of shown) {
      s.top = 0;
      if (!s.pts.length) continue;
      const vals = s.pts.map((p) => p[s.id]);
      let lo = Math.min(...vals), hi = Math.max(...vals);
      if (lo === hi) { lo -= 1; hi += 1; }
      s.lo = lo; s.hi = hi;
      s.y = (v) => PAD + (PH - 2 * PAD) * (1 - (v - lo) / (hi - lo));
    }
    for (const s of shown) if (s.pts.length) drawLine(s, svg, 0);
  } else {
  // separate lanes share the height left; a measure with nothing in the period shrinks to one line
  if (elevNote) { cap.textContent = elevNote; body.appendChild(cap); }
  const EMPTY = 4, GAPL = 24, nData = shown.filter((s) => s.pts.length).length;
  const LANE = Math.max(30, Math.floor((avail() - AX - 6 - (shown.length - 1) * GAPL - (shown.length - nData) * EMPTY) / Math.max(1, nData)));
  let y0 = 0;
  for (const s of shown) { s.top = y0; s.h = s.pts.length ? LANE : EMPTY; y0 += s.h + GAPL; }
  H = y0 - GAPL + AX + 6;
  svg = mkSvg();
  shown.forEach((s) => {
    const top = s.top, g = sv("g", { transform: `translate(0 ${top})` }, svg);
    if (!s.pts.length) {
      const t = sv("text", { x: L, y: -8, class: "glane" }, g);
      t.textContent = `${s.name} (${s.unit}) `;
      sv("tspan", { class: "gnodata" }, t).textContent = "· no data in this period";
      return;
    }
    const vals = s.pts.map((p) => p[s.id]);
    const [lo, hi] = vals.length ? niceTicks(Math.min(...vals), Math.max(...vals)) : [0, 1];
    s.y = (v) => top + LANE - (v - lo) / (hi - lo) * LANE;
    // recessive chrome: hairline grid at the two ticks, lane label + unit in secondary ink
    for (const v of [lo, hi]) {
      const yy = LANE - (v - lo) / (hi - lo) * LANE;
      sv("line", { x1: L, x2: W - R, y1: yy, y2: yy, class: "ggrid" }, g);
      sv("text", { x: L - 6, y: yy + 3.5, class: "gtick", "text-anchor": "end" }, g).textContent = v.toLocaleString();
    }
    sv("text", { x: L, y: -8, class: "glane" }, g).textContent = `${s.name} (${s.unit})`;
    drawLine(s, g, top);
  });
  }
  // shared time axis
  const axY = H - AX + 4;
  sv("line", { x1: L, x2: W - R, y1: axY - 4, y2: axY - 4, class: "gaxis" }, svg);
  const n = Math.max(2, Math.min(6, Math.floor((W - L - R) / 110)));
  for (let i = 0; i <= n; i++) {
    const t = a + (b - a) * i / n, span = b - a;
    const d = new Date(t * 1000);
    const lbl = span > 2 * 86400 ? `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)} ${pad(d.getUTCHours())}:00`
      : span > 6 * 3600 ? `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` : utc(t).slice(0, 5) + (span < 1800 ? utc(t).slice(5) : "");
    sv("text", { x: x(t), y: axY + 10, class: "gtick", "text-anchor": i === 0 ? "start" : i === n ? "end" : "middle" }, svg).textContent = lbl;
  }
  // where the replay is
  const rl = sv("line", { x1: x(S.replay ?? b), x2: x(S.replay ?? b), y1: 0, y2: axY - 4, class: "greplay",
    visibility: S.replay != null ? "visible" : "hidden" }, svg);
  S.gMarker = { line: rl, x };
  // crosshair: snaps to the nearest packet; one readout lists every shown measure there
  const hair = sv("line", { y1: 0, y2: axY - 4, class: "ghair", visibility: "hidden" }, svg);
  const marks = shown.map((s) => sv("circle", { r: 4, class: "gmark", style: `fill:var(${s.color})`, visibility: "hidden" }, svg));
  const times = rows.filter((r) => shown.some((s) => r[s.id] != null));
  const hit = sv("rect", { x: L, y: 0, width: W - L - R, height: axY - 4, fill: "transparent", class: "ghit" }, svg);
  const tip = $("#g-tip");
  // pointer position → chart units (the svg scales to fit, so convert from screen pixels)
  const toX = (clientX) => { const rc = svg.getBoundingClientRect(); return (clientX - rc.left) * W / rc.width; };
  const near = (px) => { const t = a + (px - L) / (W - L - R) * (b - a); let best = null;
    for (const r of times) if (!best || Math.abs(r.t - t) < Math.abs(best.t - t)) best = r; return best; };
  hit.onpointermove = (e) => {
    const rc = svg.getBoundingClientRect(), r = near(toX(e.clientX)); if (!r) return;
    const xx = x(r.t);
    hair.setAttribute("x1", xx); hair.setAttribute("x2", xx); hair.setAttribute("visibility", "visible");
    shown.forEach((s, i) => { const v = r[s.id];
      marks[i].setAttribute("visibility", v == null ? "hidden" : "visible");
      if (v != null) { marks[i].setAttribute("cx", xx); marks[i].setAttribute("cy", s.y(v)); } });
    tip.replaceChildren();
    const h = document.createElement("div"); h.className = "gtime"; h.textContent = dmyTime(r.t); tip.appendChild(h);
    for (const s of shown) {
      const row = document.createElement("div"); row.className = "grow";
      const k = document.createElement("i"); k.className = "gkey"; k.style.background = `var(${s.color})`;
      const v = document.createElement("b"); v.textContent = seriesVal(s, r[s.id]);
      const nm = document.createElement("span"); nm.textContent = s.name;
      row.append(k, v, nm); tip.appendChild(row);
    }
    const ft = document.createElement("div"); ft.className = "gfoot"; ft.textContent = "Click to pick this packet"; tip.appendChild(ft);
    tip.hidden = false;
    const br = $("#graphs").getBoundingClientRect();
    const left = rc.left - br.left + xx * rc.width / W + 14, w = tip.offsetWidth;
    tip.style.left = (left + w > br.width - 8 ? left - w - 28 : left) + "px";
    tip.style.top = Math.max(8, e.clientY - br.top - tip.offsetHeight / 2) + "px";
  };
  hit.onpointerleave = () => { tip.hidden = true; hair.setAttribute("visibility", "hidden"); marks.forEach((m) => m.setAttribute("visibility", "hidden")); };
  hit.onclick = (e) => { const r = near(toX(e.clientX)); if (r) pickPacket(r.id, r.lat != null); };
}
// the same values as a table (reachable without hovering)
function renderGraphTable(body, rows, shown) {
  const t = document.createElement("table"); t.className = "gtable";
  const hr = t.createTHead().insertRow();
  for (const h of ["Time (UTC)", ...shown.map((s) => `${s.name} (${s.unit})`)]) { const th = document.createElement("th"); th.textContent = h; hr.appendChild(th); }
  const tb = t.createTBody();
  for (const r of rows.filter((r) => shown.some((s) => r[s.id] != null)).reverse()) {
    const tr = tb.insertRow(); tr.dataset.id = r.id;
    tr.insertCell().textContent = dmyTime(r.t).replace(" UTC", "");
    for (const s of shown) tr.insertCell().textContent = niceNum(r[s.id], s.dp);
  }
  const keep = body.querySelector(".gtable-wrap")?.scrollTop || 0;
  const wrap = document.createElement("div"); wrap.className = "gtable-wrap"; wrap.appendChild(t);
  body.replaceChildren(wrap); wrap.scrollTop = keep;
}
// Graphs plot a From/To stretch, so the button only works once one has been Set; Live closes them.
function syncGraphBtn() {
  const btn = $("#graphbtn"), on = !!S.win;
  if (btn.disabled === !on) return;
  btn.disabled = !on;
  btn.title = on ? "Graphs for the open station over the From/To period" : "Set a From/To period first to graph it";
  if (!on && !$("#graphs").hidden) { $("#graphs").hidden = true; $("#g-tip").hidden = true; btn.classList.remove("on"); }
}

// Until it's been moved or resized: a compact window just above the left end of the replay bar,
// leaving most of the map in view.
function placeGraphs() {
  const g = $("#graphs");
  if (g.classList.contains("moved")) return;
  const bar = $(".replay").getBoundingClientRect();
  const w = Math.min(400, innerWidth - 24), h = Math.min(300, Math.max(200, bar.top - 80));
  Object.assign(g.style, { width: w + "px", height: h + "px", bottom: "auto",
    left: Math.max(12, Math.min(innerWidth - w - 12, bar.left)) + "px", top: Math.max(8, bar.top - h - 8) + "px" });
}

// ---------------------------------------------------------------- render + data
let pending = false;
function render() {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    const pk = visiblePackets(), st = buildStations(pk);
    renderLog(pk, st); renderMap(st); renderTypes(st); renderPanel(st, pk); syncSlider();
    syncGraphBtn(); renderJourney(); renderGraphs();
  });
}

async function loadAll() {
  // a poll still in flight from the old period must not merge into the new one
  const gen = ++S.gen;
  S.loading = true;
  try {
    const res = await api(`/api/packets?${winQuery()}`);
    if (gen !== S.gen) return;
    S.packets = res.packets; S.folded = res.folded; S.capped = res.capped;
    S.lastId = S.packets.reduce((m, p) => Math.max(m, p.id), 0);
  } finally { if (gen === S.gen) S.loading = false; }
  render();
}
async function pollPackets() {
  try {
    S.now = Date.now() / 1000;
    if (S.loading || (S.win && S.win[1] < S.now - 60)) return;   // a range wholly in the past gets nothing new
    const gen = S.gen;
    const add = (await api(`/api/packets?${winQuery()}&after=${S.lastId}`)).packets;
    if (gen !== S.gen || S.loading) return;
    if (add.length) {
      S.packets.push(...add);
      S.packets.sort((a, b) => a.epoch - b.epoch || a.id - b.id);
      S.lastId = Math.max(S.lastId, ...add.map((p) => p.id));
      if (S.hours > 0 && !S.win) { const cut = S.now - S.hours * 3600; S.packets = S.packets.filter((p) => p.epoch >= cut); }
    }
    if (add.length || S.replay == null) render();
  } catch (e) { /* server restarting */ }
}
async function pollStatus() {
  try {
    const r = await api("/api/status"), g = r.status.igate, n = r.status.aprsis;
    const pi = $("#pill-igate"), pn = $("#pill-net");
    S.canSend = r.can_send;
    pi.className = "pill " + (g.ok ? "ok" : "bad");
    pi.textContent = g.ok ? `iGate ${S.cfg.igate_call} online` : "iGate offline";
    pi.title = g.ok ? `Last read ${ago(r.now - g.last_ok)} from ${S.cfg.igate_url}` : g.error || "";
    pn.className = "pill " + (n.ok ? "ok" : "bad");
    pn.textContent = n.ok ? `APRS-IS ${n.tx ? "send + receive" : "receive only"}` : "APRS-IS offline";
    pn.title = n.ok ? (n.tx_error ? n.tx_error + "\n" : "") + `Logged in as ${n.login}\nFilter: ${n.filter}` : n.error || "";
    if (n.tx_error) pn.className = "pill warn";
    if (S.filter === "msg") composeNote();
  } catch (e) {
    $("#pill-igate").className = "pill bad"; $("#pill-net").className = "pill bad";
  }
}

// ---------------------------------------------------------------- movable / resizable windows
// Drag any part that isn't a control (or the `noDrag` areas) to move it anywhere in the window, over
// the log too; drag the bottom-right grip to resize. Double-click the grip to put it back.
// The place and size are remembered under `key`.
function makeMovable(el, grip, key, { noDrag = "", minW = 260, minH = 200, onChange = () => {}, onReset = () => {} } = {}) {
  const clamp = (g) => {
    const W = innerWidth, H = innerHeight;
    g.w = Math.max(minW, Math.min(g.w, W - 8)); g.h = Math.max(minH, Math.min(g.h, H - 8));
    g.x = Math.max(4 - g.w + 80, Math.min(g.x, W - 80));   // keep at least 80 px on screen to grab
    g.y = Math.max(0, Math.min(g.y, H - 40));
    return g;
  };
  const apply = (g) => {
    el.classList.add("moved");
    Object.assign(el.style, { left: g.x + "px", top: g.y + "px", width: g.w + "px", height: g.h + "px", bottom: "auto" });
  };
  const saved = () => JSON.parse(localStorage.getItem(key) || "null");
  const save = (g) => localStorage.setItem(key, JSON.stringify(g));
  const current = () => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  if (saved()) apply(clamp(saved()));
  window.addEventListener("resize", () => { const g = saved(); if (g && el.classList.contains("moved")) { apply(clamp(g)); onChange(); } });

  const track = (e, onMove) => {
    e.preventDefault();
    const g0 = current(), x0 = e.clientX, y0 = e.clientY;
    let started = false;
    const move = (ev) => {
      const dx = ev.clientX - x0, dy = ev.clientY - y0;
      if (!started) { if (Math.abs(dx) + Math.abs(dy) < 4) return; started = true; el.classList.add("dragging"); }
      apply(clamp(onMove({ ...g0 }, dx, dy)));
      onChange(true);
    };
    const up = () => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
      el.classList.remove("dragging");
      if (started) { save(current()); onChange(); }
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up);
  };
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button, a, input, select, label, .grip" + (noDrag ? ", " + noDrag : ""))) return;
    track(e, (g, dx, dy) => { g.x += dx; g.y += dy; return g; });
  });
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    track(e, (g, dx, dy) => { g.w += dx; g.h += dy; return g; });
  });
  grip.ondblclick = () => {
    localStorage.removeItem(key); el.classList.remove("moved");
    for (const k of ["left", "top", "width", "height", "bottom"]) el.style.removeProperty(k);
    onReset(); onChange();
  };
  return { saved };
}
function wirePanelMove() {
  // by default the panel stops just above the replay bar, however tall that bar is
  const rp = $(".replay"), mp = $(".mappane");
  const fit = () => mp.style.setProperty("--replay-clear", (mp.getBoundingClientRect().bottom - rp.getBoundingClientRect().top + 10) + "px");
  new ResizeObserver(fit).observe(rp); addEventListener("resize", fit); fit();
  makeMovable($("#panel"), $("#panel-grip"), "panelBox", { noDrag: ".hist" });
}

// ---------------------------------------------------------------- events
function wire() {
  $("#range").onchange = (e) => { S.hours = +e.target.value; S.replay = null; stopPlay(); clearWin(); loadAll(); };
  // From/To range: Set loads just that stretch of time; Live goes back to the normal view
  const wf = $("#win-from"), wt = $("#win-to");
  const clearWin = () => { S.win = null; wf.value = wt.value = ""; wf.classList.remove("bad"); wt.classList.remove("bad"); $("#win-err").textContent = ""; };
  const prefill = () => { if (!wf.value && !wt.value) { const [a, b] = range(); wf.value = toInput(a); wt.value = toInput(b); } };
  // a time copied from a track dot pastes into whichever box is clicked; otherwise fill both with the period
  for (const box of [wf, wt]) {
    box.onfocus = () => { if (!pasteTime(box)) prefill(); };
    box.addEventListener("pointerdown", () => { if (document.activeElement === box) pasteTime(box); });
  }
  $("#winform").onsubmit = (e) => {
    e.preventDefault();
    // one box left empty: it means the start or end of the current period
    const [ra, rb] = range();
    if (!wf.value && wt.value) wf.value = toInput(ra);
    if (wf.value && !wt.value) wt.value = toInput(rb);
    prefill();
    let a = fromInput(wf.value), b = fromInput(wt.value);
    if (b < a) { [a, b] = [b, a]; [wf.value, wt.value] = [wt.value, wf.value]; }   // picked in either order
    wf.classList.toggle("bad", isNaN(a)); wt.classList.toggle("bad", isNaN(b) || (!isNaN(a) && b <= a));
    if (isNaN(a) || isNaN(b) || b <= a) { $("#win-err").textContent = isNaN(a) || isNaN(b) ? "Enter both times" : "To must be after From"; return; }
    $("#win-err").textContent = "";
    stopPlay(); S.replay = null; S.win = [a, b + 59];   // To is inclusive of its whole minute
    loadAll();
  };
  $("#search").oninput = (e) => { S.search = e.target.value.trim().toUpperCase(); render(); };
  document.querySelectorAll(".tab").forEach((b) => b.onclick = () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("on", x === b));
    S.filter = b.dataset.f;
    $("#logview").hidden = S.filter === "msg"; $("#msgview").hidden = S.filter !== "msg";
    if (S.filter === "msg") renderMessages(); else render();
  });
  // messaging
  $("#convs").onclick = (e) => {
    const b = e.target.closest(".conv"); if (!b) return;
    S.peer = b.dataset.peer || null; $("#to").value = S.peer || ""; renderMessages();
    (S.peer ? $("#text") : $("#to")).focus();
  };
  $("#text").oninput = () => { $("#count").textContent = 67 - $("#text").value.length; };
  $("#route").onchange = composeNote;
  $("#compose").onsubmit = async (e) => {
    e.preventDefault();
    const to = $("#to").value.trim().toUpperCase(), text = $("#text").value.trim();
    if (!to || !text) return;
    $("#sendbtn").disabled = true;
    const r = await post("/api/send", { to, text, route: $("#route").value }).finally(() => { $("#sendbtn").disabled = false; });
    if (!r.ok) { $("#composenote").textContent = r.error; return; }
    $("#text").value = ""; $("#count").textContent = 67;
    S.peer = to; await loadMessages();
  };
  $("#bubbles").onclick = async (e) => {
    const b = e.target.closest("[data-retry]"); if (!b) return;
    await post("/api/message-retry", { id: +b.dataset.retry }); loadMessages();
  };
  // minimisable map key
  const setKey = (min) => {
    $("#layers").classList.toggle("min", min);
    $("#keytoggle").setAttribute("aria-expanded", String(!min));
    localStorage.setItem("keyMin", min ? "1" : "0");
  };
  setKey(localStorage.getItem("keyMin") === "1");
  $("#keytoggle").onclick = () => setKey(!$("#layers").classList.contains("min"));
  // draggable divider between the log/messages pane and the map
  const shell = $(".shell"), split = $("#splitter");
  const setLeft = (px) => {
    const w = shell.clientWidth, v = Math.round(Math.max(300, Math.min(w - 320, px)));
    shell.style.setProperty("--left", v + "px");
    return v;
  };
  const saved = +localStorage.getItem("leftPane");
  if (saved) setLeft(saved);
  let resizeTimer = null;
  const refreshMap = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => map.invalidateSize(), 30); };
  split.onpointerdown = (e) => {
    e.preventDefault(); split.setPointerCapture(e.pointerId);
    split.classList.add("drag"); document.body.classList.add("resizing");
    const x0 = shell.getBoundingClientRect().left;
    split.onpointermove = (ev) => { localStorage.setItem("leftPane", setLeft(ev.clientX - x0)); refreshMap(); };
    split.onpointerup = () => {
      split.onpointermove = split.onpointerup = null;
      split.classList.remove("drag"); document.body.classList.remove("resizing"); map.invalidateSize();
    };
  };
  split.ondblclick = () => { localStorage.removeItem("leftPane"); shell.style.removeProperty("--left"); refreshMap(); };
  split.onkeydown = (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const cur = $(".logpane").getBoundingClientRect().width;
    localStorage.setItem("leftPane", setLeft(cur + (e.key === "ArrowRight" ? 40 : -40))); refreshMap();
  };
  window.addEventListener("resize", () => { const s = +localStorage.getItem("leftPane"); if (s) setLeft(s); refreshMap(); });
  // pin / auto-hide the log pane: unpinned, the map takes the whole width and the pane slides out over
  // it while the mouse is at the left edge or on the pane, then slides away again
  const pane = $(".logpane"), pin = $("#pinbtn"), edge = $("#logedge");
  let hideTimer = null;
  const peek = (on) => {
    clearTimeout(hideTimer);
    if (on) { pane.classList.add("peek"); return; }
    hideTimer = setTimeout(() => {
      // stay out while typing a message or with a list open in the pane
      if (pane.matches(":hover") || pane.contains(document.activeElement) && document.activeElement.matches("input, select, textarea")) return;
      pane.classList.remove("peek");
    }, 400);
  };
  const setPinned = (on) => {
    document.body.classList.toggle("logauto", !on);
    pin.setAttribute("aria-pressed", String(on));
    pin.title = on ? "Unpin: hide the log at the left edge (it slides out when the mouse is there)" : "Pin the log open";
    pane.classList.remove("peek");
    localStorage.setItem("logPinned", on ? "1" : "0");
    refreshMap();
  };
  setPinned(localStorage.getItem("logPinned") !== "0");
  pin.onclick = () => setPinned(!pin.matches("[aria-pressed=true]"));
  edge.onpointerenter = () => peek(true);
  pane.onpointerenter = () => { if (document.body.classList.contains("logauto")) peek(true); };
  pane.onpointerleave = () => { if (document.body.classList.contains("logauto")) peek(false); };
  pane.addEventListener("focusout", () => { if (document.body.classList.contains("logauto")) peek(false); });
  // settings
  $("#gear").onclick = () => openSettings(false);
  $("#settings").onsubmit = saveSettings;
  $("#test-igate").onclick = testIgate;
  document.querySelectorAll("[data-layer]").forEach((cb) => cb.onchange = () => {
    S.layers[cb.dataset.layer] = cb.checked;
    if (cb.dataset.layer === "rings") cb.checked ? rings.addTo(map) : map.removeLayer(rings);
    else if (cb.dataset.layer === "coverage") cb.checked ? loadCoverage() : renderCoverage();
    else render();
  });
  $("#types").onchange = (e) => {
    const t = e.target.dataset.type; if (!t) return;
    S.types[t] = e.target.checked; localStorage.setItem("types", JSON.stringify(S.types)); render();
  };
  $("#onlymine").checked = S.onlyMine;
  $("#onlymine").onchange = (e) => { S.onlyMine = e.target.checked; localStorage.setItem("onlyMine", S.onlyMine ? "1" : "0"); render(); };
  $("#moving").checked = S.movingOnly;
  $("#moving").onchange = (e) => { S.movingOnly = e.target.checked; localStorage.setItem("movingOnly", S.movingOnly ? "1" : "0"); render(); };
  $("#covdays").onchange = (e) => { S.covDays = +e.target.value; if (S.layers.coverage) loadCoverage(); };
  $("#log").onclick = (e) => {
    const r = e.target.closest(".row"); if (!r) return;
    const p = S.packets.find((x) => x.id === +r.dataset.id); if (p) select(p.src, p.id);
  };
  $("#panel-body").onclick = (e) => {
    const m = e.target.closest("[data-msg]"); if (m) return openChat(m.dataset.msg);
    const r = e.target.closest(".hrow"); if (!r) return;
    pickPacket(+r.dataset.id, true);
  };
  $("#panel-close").onclick = () => { S.sel = null; S.selPacket = null; render(); };
  wirePanelMove();
  // graphs pop-over
  const showGraphs = (on) => { $("#graphs").hidden = !on; $("#graphbtn").classList.toggle("on", on); S.gKey = null;
    if (!on) $("#g-tip").hidden = true; render(); };
  makeMovable($("#graphs"), $("#g-grip"), "graphBox", { noDrag: ".gbody", minW: 300, minH: 180,
    onChange: (live) => { $("#g-tip").hidden = true; if (!live) render(); }, onReset: placeGraphs });
  $("#graphbtn").onclick = () => { if (S.win) showGraphs($("#graphs").hidden); };
  $("#g-close").onclick = () => showGraphs(false);
  $("#g-toggles").onchange = (e) => { const id = e.target.dataset.s; if (!id) return;
    S.gShow[id] = e.target.checked; localStorage.setItem("graphShow", JSON.stringify(S.gShow)); render(); };
  $("#g-table").onclick = () => { S.gTable = !S.gTable; $("#g-table").setAttribute("aria-pressed", String(S.gTable));
    $("#g-table").textContent = S.gTable ? "Graphs" : "Table"; $("#g-tip").hidden = true; render(); };
  // overlay (default) or separate lanes; the button names the other view
  S.gMode = localStorage.getItem("graphMode") || "overlay";
  const syncMode = () => { $("#g-mode").textContent = S.gMode === "lanes" ? "Overlay" : "Separate"; };
  syncMode();
  $("#g-mode").onclick = () => { S.gMode = S.gMode === "lanes" ? "overlay" : "lanes"; localStorage.setItem("graphMode", S.gMode);
    syncMode(); $("#g-tip").hidden = true; render(); };
  $("#g-body").onclick = (e) => { const tr = e.target.closest("tr[data-id]"); if (tr) pickPacket(+tr.dataset.id, true); };
  addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#graphs").hidden && $("#modal").hidden) showGraphs(false); });
  addEventListener("resize", () => { if (!$("#graphs").hidden) { S.gKey = null; render(); } });
  const slider = $("#slider");
  const setReplay = (t) => { const [a, b] = range(); S.replay = t >= b ? null : Math.max(a, t); render(); };
  let fineActive = false;
  slider.oninput = (e) => {
    if (fineActive) return syncSlider();   // ignore the browser's own drag while in fine mode
    stopPlay();
    const v = +e.target.value, [a, b] = range();
    setReplay(v >= SMAX ? b : a + (b - a) * v / SMAX);
  };
  // Shift + drag: fine mode. The handle follows the mouse at a tenth of the speed, from where it was.
  slider.addEventListener("mousedown", (e) => { if (e.shiftKey) e.preventDefault(); });
  slider.onpointerdown = (e) => {
    if (!e.shiftKey) return;
    e.preventDefault(); stopPlay();
    slider.setPointerCapture(e.pointerId);
    fineActive = true;
    $(".replay").classList.add("fine");
    const [a, b] = range(), w = slider.getBoundingClientRect().width;
    const x0 = e.clientX, t0 = S.replay ?? b;
    syncSlider();
    slider.onpointermove = (ev) => setReplay(t0 + ((ev.clientX - x0) / w) * (b - a) * FINE);
    slider.onpointerup = slider.onpointercancel = () => {
      slider.onpointermove = slider.onpointerup = slider.onpointercancel = null;
      fineActive = false;
      $(".replay").classList.remove("fine"); syncSlider();
    };
  };
  // keyboard: ← → step 1% of the period, Shift + ← → step 0.1%
  slider.onkeydown = (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault(); stopPlay();
    const [a, b] = range(), step = (b - a) * (e.shiftKey ? 0.001 : 0.01) * (e.key === "ArrowRight" ? 1 : -1);
    setReplay((S.replay ?? b) + step);
  };
  $("#live").onclick = () => { stopPlay(); S.replay = null; if (S.win) { clearWin(); loadAll(); } else render(); };
  $("#play").onclick = () => {
    if (playTimer) return stopPlay();
    const [a, b] = range();
    if (S.replay == null) S.replay = a;
    $("#play").textContent = "❚❚";
    playTimer = setInterval(() => {
      S.replay += (b - a) / 300;
      if (S.replay >= b) { S.replay = null; stopPlay(); }
      render();
    }, 80);
  };
  map.on("zoomend", render);
}

(async function start() {
  const st = await api("/api/status");
  S.cfg = st.config; S.canSend = st.can_send;
  $("#brand-call").textContent = S.cfg.igate_call || "";
  $("#route").value = S.cfg.message_route || "auto";
  initMap(); wire();
  if (!S.cfg.setup_done) openSettings(true);
  await loadAll(); pollStatus(); loadMessages();
  setInterval(pollPackets, 4000);
  setInterval(pollStatus, 5000);
  setInterval(loadMessages, 3000);
  setInterval(() => { if (S.layers.coverage) loadCoverage(); }, 60000);
})();
