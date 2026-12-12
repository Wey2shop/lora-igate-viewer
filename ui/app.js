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

function visiblePackets() {
  // hide APRS-IS copies of packets my iGate already logged over RF
  const rfSeen = new Map();
  for (const p of S.packets) if (p.source === "rf") {
    const k = p.src + "|" + info(p.raw);
    (rfSeen.get(k) || rfSeen.set(k, []).get(k)).push(p.epoch);
  }
  const t = upTo();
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

// ---------------------------------------------------------------- render + data
let pending = false;
function render() {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    const pk = visiblePackets(), st = buildStations(pk);
    renderLog(pk, st); renderMap(st); renderTypes(st); renderPanel(st, pk); syncSlider();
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

// ---------------------------------------------------------------- movable / resizable station panel
// Drag any part of the panel that isn't a button, link or the packet list to move it (anywhere in the
// window, over the log too); drag the bottom-right grip to resize. Double-click the grip to put it back.
function wirePanelMove() {
  const pn = $("#panel"), grip = $("#panel-grip");
  const MINW = 260, MINH = 200;
  const clamp = (g) => {
    const W = innerWidth, H = innerHeight;
    g.w = Math.max(MINW, Math.min(g.w, W - 8)); g.h = Math.max(MINH, Math.min(g.h, H - 8));
    g.x = Math.max(4 - g.w + 80, Math.min(g.x, W - 80));   // keep at least 80 px on screen to grab
    g.y = Math.max(0, Math.min(g.y, H - 40));
    return g;
  };
  const apply = (g) => {
    pn.classList.add("moved");
    Object.assign(pn.style, { left: g.x + "px", top: g.y + "px", width: g.w + "px", height: g.h + "px" });
  };
  const save = (g) => localStorage.setItem("panelBox", JSON.stringify(g));
  const current = () => { const r = pn.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  const saved = JSON.parse(localStorage.getItem("panelBox") || "null");
  if (saved) apply(clamp(saved));
  window.addEventListener("resize", () => {
    const g = JSON.parse(localStorage.getItem("panelBox") || "null");
    if (g && pn.classList.contains("moved")) apply(clamp(g));
  });

  const track = (e, onMove) => {
    e.preventDefault();
    const g0 = current(), x0 = e.clientX, y0 = e.clientY;
    let started = false;
    const move = (ev) => {
      const dx = ev.clientX - x0, dy = ev.clientY - y0;
      if (!started) { if (Math.abs(dx) + Math.abs(dy) < 4) return; started = true; pn.classList.add("dragging"); }
      apply(clamp(onMove({ ...g0 }, dx, dy)));
    };
    const up = () => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
      pn.classList.remove("dragging");
      if (started) save(current());
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up);
  };
  pn.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest(".hist, button, a, input, select, .grip")) return;
    track(e, (g, dx, dy) => { g.x += dx; g.y += dy; return g; });
  });
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    track(e, (g, dx, dy) => { g.w += dx; g.h += dy; return g; });
  });
  grip.ondblclick = () => {
    localStorage.removeItem("panelBox"); pn.classList.remove("moved");
    for (const k of ["left", "top", "width", "height"]) pn.style.removeProperty(k);
  };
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
