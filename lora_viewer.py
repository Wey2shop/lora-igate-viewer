"""
LoRa iGate Viewer — live log, map and messaging for a LoRa APRS iGate (CA2RXU firmware).

Receives from:
  * the iGate's own web server: /received-packets.json (packets with RSSI/SNR) and /stations.json
  * APRS-IS: LoRa stations within a radius of the iGate, everything the iGate gated, and messages to you
Transmits (messages and acks only, when you send one):
  * over RF through the iGate's KISS TCP port, and/or
  * over the internet to APRS-IS (needs your APRS-IS passcode)

Settings live in config.json next to the program; history in lora-viewer.db.
The window is a local web page (ui/) served on 127.0.0.1 and shown with pywebview.
"""
from __future__ import annotations

import calendar
import json
import logging
import mimetypes
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import aprslib
from aprslib.exceptions import LoginError

import kiss
from decode import decode, distance_km

APP_NAME = "LoRa iGate Viewer"
TOCALL = "APZLVW"          # APZxxx = experimental software tocall
FROZEN = getattr(sys, "frozen", False)
BASE_DIR = Path(sys.executable).parent if FROZEN else Path(__file__).parent
UI_DIR = (Path(sys._MEIPASS) if FROZEN else Path(__file__).parent) / "ui"
CONFIG_PATH = BASE_DIR / "config.json"
DB_PATH = BASE_DIR / "lora-viewer.db"
LOG_PATH = BASE_DIR / "lora-viewer.log"
TOKEN = secrets.token_hex(16)   # only the app's own page knows this; required for every change

DEFAULT_CONFIG = {
    "setup_done": False,
    "callsign": "",                 # your callsign without SSID, e.g. N0CALL
    "igate_call": "",               # e.g. N0CALL-10
    "igate_host": "",               # iGate IP address on your network
    "igate_web_port": 80,
    "igate_kiss_port": 8001,
    "home_lat": None,
    "home_lon": None,
    "home_from_beacon": True,       # follow the iGate's own beacon position
    "igate_poll_seconds": 10,
    "igate_times_are_utc": True,
    "aprs_is_enabled": True,
    "aprs_is_server": "rotate.aprs2.net",
    "aprs_is_port": 14580,
    "aprs_is_passcode": "",         # blank = receive only
    "aprs_is_radius_km": 150,
    "message_call": "",             # callsign+SSID your messages come from, e.g. N0CALL-7
    "message_route": "auto",        # auto | rf | net
    "rf_path": "WIDE1-1",
    "keep_internet_packets_days": 30,
    "theme": "system",              # system (follow Windows) | light | dark
    "minimise_to_tray": False,      # minimise to a tray icon instead of the taskbar
}
EDITABLE = [k for k in DEFAULT_CONFIG if k != "setup_done"]

logging.basicConfig(filename=LOG_PATH, level=logging.INFO,
                    format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logging.getLogger("aprslib").setLevel(logging.CRITICAL)
log = logging.getLogger("viewer")

CALL_RE = re.compile(r"^[A-Z0-9]{1,6}(-[A-Z0-9]{1,2})?$")
ADDRESSEE_RE = re.compile(r"^[A-Z0-9-]{1,9}$")
LORA_IGATE_TOCALLS = ("APLRG", "APLG", "APLIG", "APLHI", "APLHM")


# ----------------------------------------------------------------------------
# Configuration
# ----------------------------------------------------------------------------
def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    if CONFIG_PATH.exists():
        try:
            old = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            cfg.update({k: v for k, v in old.items() if k in DEFAULT_CONFIG})
            # migrate the first version's settings
            if "igate_url" in old and not old.get("igate_host"):
                u = urlparse(old["igate_url"])
                cfg["igate_host"], cfg["igate_web_port"] = u.hostname or "", u.port or 80
            if old.get("my_callsign_prefix") and not old.get("callsign"):
                cfg["callsign"] = old["my_callsign_prefix"]
        except Exception as e:
            log.error("config.json unreadable, using defaults: %s", e)
    return cfg


def save_config():
    CONFIG_PATH.write_text(json.dumps(CFG, indent=2), encoding="utf-8")


CFG = load_config()
G = {}   # values derived from CFG


def derive():
    G["home"] = ((float(CFG["home_lat"]), float(CFG["home_lon"]))
                 if CFG["home_lat"] is not None and CFG["home_lon"] is not None else None)
    G["igate"] = (CFG["igate_call"] or "").upper()
    G["prefix"] = (CFG["callsign"] or "").upper()
    G["msg_call"] = (CFG["message_call"] or "").upper()
    host = (CFG["igate_host"] or "").strip()
    port = int(CFG["igate_web_port"] or 80)
    G["igate_base"] = f"http://{host}" + ("" if port == 80 else f":{port}") if host else ""


derive()

# ----------------------------------------------------------------------------
# Database
# ----------------------------------------------------------------------------
DB_LOCK = threading.RLock()
DB = sqlite3.connect(DB_PATH, check_same_thread=False)
DB.row_factory = sqlite3.Row
DB.executescript("""
CREATE TABLE IF NOT EXISTS packets (
  id INTEGER PRIMARY KEY,
  epoch REAL NOT NULL,
  source TEXT NOT NULL,         -- 'rf' (heard by my iGate) | 'net' (APRS-IS)
  src TEXT, dest TEXT, path TEXT, info TEXT, raw TEXT,
  rssi REAL, snr REAL,
  kind TEXT, english TEXT,
  lat REAL, lon REAL, symbol TEXT, symbol_table TEXT, km REAL,
  addressee TEXT, gate TEXT, direct INTEGER, lora INTEGER,
  dup INTEGER DEFAULT 0,
  UNIQUE(source, epoch, raw)
);
CREATE INDEX IF NOT EXISTS ix_epoch ON packets(epoch);
CREATE INDEX IF NOT EXISTS ix_src ON packets(src);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  epoch REAL NOT NULL,
  dir TEXT NOT NULL,            -- 'out' | 'in'
  peer TEXT NOT NULL,           -- the other station
  my_call TEXT,
  text TEXT,
  msgno TEXT,
  route TEXT,                   -- out: auto|rf|net ; in: rf|net (how it arrived)
  status TEXT,                  -- out: queued|sent|delivered|rejected|failed|error ; in: received
  tries INTEGER DEFAULT 0,
  next_try REAL,
  via TEXT,                     -- how each attempt went out, e.g. "RF, RF, internet"
  error TEXT
);
CREATE INDEX IF NOT EXISTS ix_msg_peer ON messages(peer);
CREATE TABLE IF NOT EXISTS elevation (   -- ground height looked up once per place (Open-Meteo)
  lat REAL NOT NULL, lon REAL NOT NULL,  -- rounded to 4 decimals (~10 m)
  m REAL,
  PRIMARY KEY (lat, lon)
);
""")
DB.execute("UPDATE packets SET lora=1 WHERE source='rf' AND lora=0")
DB.commit()

LORA_SRCS = {r[0] for r in DB.execute("SELECT DISTINCT src FROM packets WHERE lora=1")}
LORA_GATES = {r[0] for r in DB.execute(
    "SELECT DISTINCT src FROM packets WHERE " + " OR ".join(f"dest LIKE '{t}%'" for t in LORA_IGATE_TOCALLS))}

STATUS = {
    "igate": {"ok": False, "error": None, "last_ok": None, "stations": []},
    "aprsis": {"ok": False, "error": None, "last_packet": None, "packets": 0, "filter": None,
               "tx": False, "tx_error": None, "login": None},
    "kiss": {"ok": None, "error": None, "checked": None},
}


def is_mine(call: str | None) -> bool:
    return bool(G["prefix"] and call and call.upper().split("-")[0] == G["prefix"])


def insert_packet(raw: str, epoch: float, source: str, rssi=None, snr=None) -> bool:
    d = decode(raw, G["home"])
    src = d["src"]
    if not src:
        return False
    if source == "net" and d["placeholder"]:
        return False
    if source == "rf":
        d["gate"], d["lora"] = G["igate"], True
    if (d["dest"] or "").upper().startswith(LORA_IGATE_TOCALLS):
        LORA_GATES.add(src)
    lora = d["lora"] or src in LORA_SRCS or (d["gate"] in LORA_GATES) or (G["igate"] and d["gate"] == G["igate"])
    to_me = is_mine(d["addressee"])
    if source == "net" and not (lora or is_mine(src) or to_me):
        return False      # LoRa-only viewer: skip 2 m / internet-only stations
    if lora:
        LORA_SRCS.add(src)
    with DB_LOCK:
        cur = DB.execute(
            """INSERT OR IGNORE INTO packets
               (epoch, source, src, dest, path, info, raw, rssi, snr, kind, english, lat, lon,
                symbol, symbol_table, km, addressee, gate, direct, lora)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (epoch, source, src, d["dest"], ",".join(d["path"]), d["info"], raw, rssi, snr,
             d["kind"], d["english"], d["lat"], d["lon"], d["symbol"], d["symbol_table"], d["km"],
             d["addressee"], d["gate"], int(d["direct"]), int(bool(lora))))
        new = cur.rowcount > 0
        DB.commit()
    if new:
        follow_home(d)
        if G["msg_call"] and (d["addressee"] or "").upper() == G["msg_call"]:
            handle_incoming(d, source)
    return new


def follow_home(d):
    """Keep the map centre on the iGate's own beacon position."""
    if not (CFG["home_from_beacon"] and G["igate"] and d["src"].upper() == G["igate"] and d["lat"] is not None):
        return
    h = G["home"]
    if h and distance_km(h[0], h[1], d["lat"], d["lon"]) < 0.05:
        return
    CFG["home_lat"], CFG["home_lon"] = d["lat"], d["lon"]
    save_config()
    derive()
    log.info("home position updated from %s beacon", G["igate"])
    if h is None:
        restart_aprsis()


# ----------------------------------------------------------------------------
# Source 1: the iGate's web server (RSSI/SNR). It only keeps ~10 packets, so poll often.
# ----------------------------------------------------------------------------
def http_json(url: str, timeout=6):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", errors="replace"))


def igate_poller():
    st = STATUS["igate"]
    while True:
        base = G["igate_base"]
        if not base:
            st.update(ok=False, error="iGate address not set")
            time.sleep(2)
            continue
        try:
            added = 0
            for p in http_json(f"{base}/received-packets.json"):
                tm = time.strptime(f"{p['rxDate']} {p['rxTime']}", "%Y-%m-%d %H:%M:%S")
                epoch = calendar.timegm(tm) if CFG["igate_times_are_utc"] else time.mktime(tm)
                added += insert_packet(p["packet"], epoch, "rf", p.get("RSSI"), p.get("SNR"))
            if time.time() - st.get("stations_at", 0) > 60:
                try:
                    st["stations"] = http_json(f"{base}/stations.json")
                    st["stations_at"] = time.time()
                except Exception:
                    pass
            st.update(ok=True, error=None, last_ok=time.time())
            if added:
                log.info("iGate: %d new packet(s)", added)
        except Exception as e:
            if st["ok"] or st["error"] is None:
                log.warning("iGate poll failed: %s", e)
            st.update(ok=False, error=f"Can't reach the iGate at {base} ({type(e).__name__})")
        time.sleep(max(3, int(CFG["igate_poll_seconds"])))


# ----------------------------------------------------------------------------
# Source 2: APRS-IS. Receive-only unless a passcode is set (then it can also send messages).
# ----------------------------------------------------------------------------
AIS = {"conn": None, "gen": 0}
AIS_SEND_LOCK = threading.Lock()


def restart_aprsis():
    AIS["gen"] += 1
    c = AIS["conn"]
    if c:
        try:
            c.close()
        except Exception:
            pass


def aprsis_filter() -> str:
    parts = []
    if G["home"]:
        parts.append(f"r/{G['home'][0]:.3f}/{G['home'][1]:.3f}/{int(CFG['aprs_is_radius_km'])}")
    if G["igate"]:
        parts.append(f"e/{G['igate']}")
    if G["prefix"]:
        parts.append(f"b/{G['prefix']}*")
    if G["msg_call"]:
        parts.append(f"g/{G['msg_call']}")
    return " ".join(parts)


AIS_SILENT_LIMIT = 120          # servers send a "#" line every ~20 s; nothing for this long = dead link
AIS_RETRY_MIN, AIS_RETRY_MAX = 15, 300


def _aprsis_watchdog(ais, gen, st):
    """Close a connection that has gone quiet, so the listener reconnects instead of waiting forever."""
    while AIS["gen"] == gen and AIS["conn"] is ais:
        time.sleep(5)
        if time.time() - st["last_line"] > AIS_SILENT_LIMIT and AIS["conn"] is ais:
            log.warning("APRS-IS: nothing received for %d s; reconnecting", AIS_SILENT_LIMIT)
            st["stale"] = True
            try:
                ais.close()
            except Exception:
                pass
            return


def aprsis_listener():
    st = STATUS["aprsis"]
    retry = AIS_RETRY_MIN
    while True:
        gen = AIS["gen"]
        flt = aprsis_filter()
        if not CFG["aprs_is_enabled"] or not flt:
            st.update(ok=False, tx=False, error="Turned off" if not CFG["aprs_is_enabled"] else "Waiting for setup")
            while gen == AIS["gen"]:
                time.sleep(1)
            retry = AIS_RETRY_MIN
            continue
        login = G["msg_call"] or G["prefix"] or "N0CALL"
        if login == G["igate"]:
            st.update(ok=False, tx=False, error="Your messaging callsign is the same as your iGate's; "
                                                "give it a different SSID in Settings")
            while gen == AIS["gen"]:
                time.sleep(1)
            continue
        pc = str(CFG["aprs_is_passcode"] or "").strip() or "-1"
        connected_at = None
        st["stale"] = False
        try:
            ais = aprslib.IS(login, passwd=pc, host=CFG["aprs_is_server"], port=int(CFG["aprs_is_port"]))
            ais.set_filter(flt)
            tx_error = None
            try:
                ais.connect(blocking=False)
            except LoginError:
                if pc == "-1":
                    raise
                tx_error = f"APRS-IS didn't accept the passcode for {login}, so it's receive-only"
                pc = "-1"
                ais = aprslib.IS(login, passwd="-1", host=CFG["aprs_is_server"], port=int(CFG["aprs_is_port"]))
                ais.set_filter(flt)
                ais.connect(blocking=False)
            AIS["conn"] = ais
            connected_at = time.time()
            st.update(ok=True, error=None, filter=flt, login=login, tx=pc != "-1", tx_error=tx_error,
                      last_line=connected_at, stale=False)
            log.info("APRS-IS connected as %s (%s), filter %s", login, "can send" if pc != "-1" else "receive only", flt)
            threading.Thread(target=_aprsis_watchdog, args=(ais, gen, st), daemon=True).start()

            def on_line(line):
                if gen != AIS["gen"]:
                    raise ConnectionAbortedError("settings changed")
                if isinstance(line, bytes):
                    line = line.decode("utf-8", errors="replace")
                line = line.strip()
                st["last_line"] = time.time()          # any line, including the server's "#" keepalives
                if not line or line.startswith("#"):
                    return
                if insert_packet(line, time.time(), "net"):
                    st["packets"] += 1
                st["last_packet"] = time.time()

            ais.consumer(on_line, raw=True, blocking=True)
        except Exception as e:
            if gen == AIS["gen"]:
                why = "no data from the server" if st.get("stale") else type(e).__name__
                log.warning("APRS-IS error: %s", "connection went quiet" if st.get("stale") else e)
                st.update(ok=False, tx=False, error=f"APRS-IS disconnected ({why}); retrying in {retry} s")
        finally:
            AIS["conn"] = None
        if gen == AIS["gen"]:
            # back off on repeated failures (15 s, 30 s, 60 s ... up to 5 min); a connection that
            # stayed up for a few minutes counts as healthy, so the next retry starts quick again
            if connected_at and time.time() - connected_at > 180:
                retry = AIS_RETRY_MIN
            for _ in range(retry):
                if gen != AIS["gen"]:
                    break
                time.sleep(1)
            retry = min(retry * 2, AIS_RETRY_MAX)
        else:
            retry = AIS_RETRY_MIN


# ----------------------------------------------------------------------------
# Messaging (APRS messages with acks, retries and RF → internet fallback)
# ----------------------------------------------------------------------------
RETRY_AFTER = [30, 60, 120]      # seconds between attempts; 4 attempts in total
RECENT_ACKS: dict[str, float] = {}


def rf_ready() -> bool:
    return bool(CFG["igate_host"] and CFG["igate_kiss_port"] and kiss.valid_ax25_call(G["msg_call"]))


def net_ready() -> bool:
    return bool(STATUS["aprsis"]["tx"] and AIS["conn"])


def transmit(info: str, how: str):
    """Send one APRS info field from my messaging callsign. how = 'rf' | 'net'."""
    call = G["msg_call"]
    if how == "rf":
        path = ",".join(p.strip().upper() for p in (CFG["rf_path"] or "").split(",") if p.strip())
        kiss.send(CFG["igate_host"], CFG["igate_kiss_port"], f"{call}>{TOCALL}{',' + path if path else ''}:{info}")
    else:
        with AIS_SEND_LOCK:
            conn = AIS["conn"]
            if not conn or not STATUS["aprsis"]["tx"]:
                raise RuntimeError("APRS-IS isn't connected with a passcode")
            conn.sendall(f"{call}>{TOCALL},TCPIP*:{info}")
    log.info("TX %s: %s", how, info)


def next_msgno() -> str:
    with DB_LOCK:
        n = DB.execute("SELECT COUNT(*) FROM messages WHERE dir='out'").fetchone()[0]
    return str(n % 99999 + 1)


def queue_message(to: str, text: str, route: str) -> dict:
    to = (to or "").strip().upper()
    if not ADDRESSEE_RE.match(to):
        raise ValueError("Enter a callsign (up to 9 letters, numbers or -)")
    text = re.sub(r"[|~{]", "", (text or "").strip()).encode("ascii", "replace").decode()
    if not text:
        raise ValueError("Type a message")
    if len(text) > 67:
        raise ValueError("Messages can be at most 67 characters")
    if not G["msg_call"]:
        raise ValueError("Set your messaging callsign in Settings first")
    if route not in ("auto", "rf", "net"):
        route = "auto"
    if route == "rf" and not rf_ready():
        raise ValueError("RF sending needs the iGate address, KISS port and a valid messaging callsign (max 6 characters + SSID 0-15)")
    if route == "net" and not net_ready():
        raise ValueError("Internet sending needs your APRS-IS passcode in Settings")
    if route == "auto" and not (rf_ready() or net_ready()):
        raise ValueError("No way to send yet: set up the iGate KISS port or an APRS-IS passcode in Settings")
    with DB_LOCK:
        cur = DB.execute("""INSERT INTO messages (epoch, dir, peer, my_call, text, msgno, route, status, tries, next_try, via)
                            VALUES (?, 'out', ?, ?, ?, ?, ?, 'queued', 0, 0, '')""",
                         (time.time(), to, G["msg_call"], text, next_msgno(), route))
        DB.commit()
        mid = cur.lastrowid
    MSG_EVENT.set()
    return {"id": mid}


MSG_EVENT = threading.Event()


def messenger():
    while True:
        MSG_EVENT.wait(1)
        MSG_EVENT.clear()
        now = time.time()
        with DB_LOCK:
            due = [dict(r) for r in DB.execute(
                "SELECT * FROM messages WHERE dir='out' AND status IN ('queued','sent') AND next_try<=?", (now,))]
        for m in due:
            if m["tries"] > len(RETRY_AFTER):
                with DB_LOCK:
                    DB.execute("UPDATE messages SET status='failed' WHERE id=?", (m["id"],))
                    DB.commit()
                continue
            route = m["route"]
            if route == "auto":   # like the bot: RF first, then the internet if no ack came back
                how = "rf" if (m["tries"] == 0 and rf_ready()) or not net_ready() else "net"
            else:
                how = route
            info = f":{m['peer']:<9}:{m['text']}{{{m['msgno']}"
            try:
                if how == "rf" and not rf_ready():
                    raise RuntimeError("RF sending isn't set up")
                transmit(info, how)
                via = (m["via"] + ", " if m["via"] else "") + ("RF" if how == "rf" else "internet")
                with DB_LOCK:
                    DB.execute("UPDATE messages SET status='sent', tries=tries+1, next_try=?, via=?, error=NULL WHERE id=?",
                               (now + RETRY_AFTER[min(m["tries"], len(RETRY_AFTER) - 1)], via, m["id"]))
                    DB.commit()
            except Exception as e:
                log.warning("send failed: %s", e)
                if how == "rf":
                    STATUS["kiss"].update(ok=False, error=str(e), checked=time.time())
                with DB_LOCK:
                    DB.execute("UPDATE messages SET status='error', error=? WHERE id=?",
                               (f"{'RF via iGate' if how == 'rf' else 'Internet'}: {e}", m["id"]))
                    DB.commit()
            else:
                if how == "rf":
                    STATUS["kiss"].update(ok=True, error=None, checked=time.time())


def handle_incoming(d: dict, source: str):
    peer, msgno = d["src"].upper(), d.get("msgno")
    with DB_LOCK:
        if d["kind"] == "ack" and msgno:
            DB.execute("""UPDATE messages SET status=? WHERE dir='out' AND peer=? AND msgno=?
                          AND status IN ('queued','sent','failed','error')""",
                       ("delivered" if d.get("response") == "ack" else "rejected", peer, str(msgno)))
            DB.commit()
            MSG_EVENT.set()
            return
        if d["kind"] not in ("message", "bulletin"):
            return
        seen = DB.execute("""SELECT 1 FROM messages WHERE dir='in' AND peer=? AND IFNULL(msgno,'')=? AND text=?
                             AND epoch>?""", (peer, str(msgno or ""), d["text"], time.time() - 3600)).fetchone()
        if not seen:
            DB.execute("""INSERT INTO messages (epoch, dir, peer, my_call, text, msgno, route, status)
                          VALUES (?, 'in', ?, ?, ?, ?, ?, 'received')""",
                       (time.time(), peer, G["msg_call"], d["text"], msgno, source))
            DB.commit()
    if msgno:   # acknowledge it, back the way it came (the sender keeps retrying until it hears an ack)
        key = f"{peer}|{msgno}"
        if time.time() - RECENT_ACKS.get(key, 0) < 15:
            return
        RECENT_ACKS[key] = time.time()
        how = "rf" if source == "rf" and rf_ready() else "net" if net_ready() else "rf" if rf_ready() else None
        if how:
            threading.Thread(target=_safe_tx, args=(f":{peer:<9}:ack{msgno}", how), daemon=True).start()


def _safe_tx(info, how):
    try:
        transmit(info, how)
    except Exception as e:
        log.warning("ack failed: %s", e)


# ----------------------------------------------------------------------------
# Start with Windows (per-user "Run" registry entry; no admin rights needed)
# ----------------------------------------------------------------------------
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_NAME = "LoRa iGate Viewer"


def startup_command(minimised: bool) -> str:
    return f'"{sys.executable}"' + (" --minimised" if minimised else "")


def get_startup() -> dict:
    """{'enabled': bool, 'minimised': bool, 'available': bool} — available only for the packaged .exe."""
    out = {"enabled": False, "minimised": False, "available": FROZEN and sys.platform == "win32"}
    if sys.platform != "win32":
        return out
    import winreg
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as k:
            val, _ = winreg.QueryValueEx(k, RUN_NAME)
        out["enabled"] = True
        out["minimised"] = "--minimised" in val
        out["path_ok"] = sys.executable.lower() in val.lower()   # False if the exe was moved
    except OSError:
        pass
    return out


def set_startup(enabled: bool, minimised: bool) -> None:
    import winreg
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as k:
        if enabled:
            winreg.SetValueEx(k, RUN_NAME, 0, winreg.REG_SZ, startup_command(minimised))
        else:
            try:
                winreg.DeleteValue(k, RUN_NAME)
            except FileNotFoundError:
                pass


# ----------------------------------------------------------------------------
# Settings
# ----------------------------------------------------------------------------
def public_settings() -> dict:
    s = {k: CFG[k] for k in EDITABLE if k != "aprs_is_passcode"}
    s["has_passcode"] = bool(str(CFG["aprs_is_passcode"] or "").strip())
    s["setup_done"] = CFG["setup_done"]
    st = get_startup()
    s["start_with_windows"], s["start_minimised"], s["startup_available"] = st["enabled"], st["minimised"], st["available"]
    return s


def apply_settings(new: dict) -> dict:
    errs = {}
    c = dict(CFG)
    for k in EDITABLE:
        if k in new and k != "aprs_is_passcode":
            c[k] = new[k]
    if new.get("aprs_is_passcode"):
        c["aprs_is_passcode"] = str(new["aprs_is_passcode"]).strip()
    if new.get("clear_passcode"):
        c["aprs_is_passcode"] = ""
    for k in ("callsign", "igate_call", "message_call"):
        c[k] = str(c.get(k) or "").strip().upper()
    c["igate_host"] = re.sub(r"^https?://", "", str(c.get("igate_host") or "").strip()).strip("/")
    if not CALL_RE.match(c["callsign"]) or "-" in c["callsign"]:
        errs["callsign"] = "Your callsign, without an SSID (e.g. N0CALL)"
    if not CALL_RE.match(c["igate_call"]):
        errs["igate_call"] = "Your iGate's callsign with SSID (e.g. N0CALL-10)"
    if c["message_call"] and not kiss.valid_ax25_call(c["message_call"]):
        errs["message_call"] = "Callsign + SSID 0-15 (e.g. N0CALL-7)"
    elif c["message_call"] and c["message_call"] == c["igate_call"]:
        # the app logs in to APRS-IS as this callsign, and so does the iGate: two logins with the
        # same callsign make the server drop one of them, which could knock the iGate offline
        errs["message_call"] = "Use a different SSID from your iGate's (e.g. -7), so the two don't clash on APRS-IS"
    if not re.match(r"^[A-Za-z0-9.\-]+$", c["igate_host"]):
        errs["igate_host"] = "The iGate's IP address (e.g. 192.168.1.50)"
    for k, lo, hi in (("igate_web_port", 1, 65535), ("igate_kiss_port", 0, 65535), ("aprs_is_port", 1, 65535),
                      ("aprs_is_radius_km", 5, 1000), ("igate_poll_seconds", 3, 300),
                      ("keep_internet_packets_days", 0, 3650)):
        try:
            c[k] = int(c[k])
            assert lo <= c[k] <= hi
        except Exception:
            errs[k] = f"A number from {lo} to {hi}"
    for k, lo, hi in (("home_lat", -90, 90), ("home_lon", -180, 180)):
        if c[k] in ("", None):
            c[k] = None
            continue
        try:
            c[k] = round(float(c[k]), 6)
            assert lo <= c[k] <= hi
        except Exception:
            errs[k] = f"Decimal degrees, {lo} to {hi}"
    if c["aprs_is_passcode"] and not re.match(r"^-?\d{1,6}$", c["aprs_is_passcode"]):
        errs["aprs_is_passcode"] = "The APRS-IS passcode is a number"
    for k in ("home_from_beacon", "igate_times_are_utc", "aprs_is_enabled", "minimise_to_tray"):
        c[k] = bool(c[k])
    if c["message_route"] not in ("auto", "rf", "net"):
        c["message_route"] = "auto"
    if c["theme"] not in ("system", "light", "dark"):
        c["theme"] = "system"
    if errs:
        return {"ok": False, "errors": errs}
    aprs_changed = any(c[k] != CFG[k] for k in ("callsign", "igate_call", "message_call", "home_lat", "home_lon",
                                                 "aprs_is_enabled", "aprs_is_server", "aprs_is_port",
                                                 "aprs_is_passcode", "aprs_is_radius_km"))
    st = get_startup()
    want_on, want_min = bool(new.get("start_with_windows")), bool(new.get("start_minimised"))
    if st["available"] and "start_with_windows" in new and \
            (want_on != st["enabled"] or (want_on and (want_min != st["minimised"] or not st.get("path_ok", True)))):
        try:
            set_startup(want_on, want_min)
            log.info("start with Windows: %s%s", want_on, " (minimised)" if want_on and want_min else "")
        except OSError as e:
            return {"ok": False, "errors": {}, "error": f"Couldn't change the Windows startup setting: {e}"}
    c["setup_done"] = True
    CFG.update(c)
    save_config()
    derive()
    if aprs_changed:
        restart_aprsis()
    log.info("settings saved")
    return {"ok": True, "settings": public_settings()}


def test_igate(host: str, web_port, kiss_port) -> dict:
    host = re.sub(r"^https?://", "", (host or "").strip()).strip("/")
    out = {"web": False, "kiss": False, "packets": None, "stations": None}
    if not host:
        return out
    base = f"http://{host}" + ("" if int(web_port or 80) == 80 else f":{int(web_port)}")
    try:
        out["packets"] = len(http_json(f"{base}/received-packets.json", timeout=4))
        out["web"] = True
        try:
            st = http_json(f"{base}/stations.json", timeout=4)
            out["stations"] = len(st)
        except Exception:
            pass
    except Exception as e:
        out["web_error"] = type(e).__name__
    if kiss_port:
        out["kiss"] = kiss.can_connect(host, int(kiss_port))
    return out


# ----------------------------------------------------------------------------
# Local web server for the window
# ----------------------------------------------------------------------------
COLS = ("id", "epoch", "source", "src", "dest", "path", "raw", "rssi", "snr", "kind", "english",
        "lat", "lon", "symbol", "symbol_table", "km", "addressee", "gate", "direct", "lora", "dup")


def rows(sql, args=()):
    with DB_LOCK:
        return [dict(r) for r in DB.execute(sql, args).fetchall()]


# Station types from the APRS symbol: the same table as the map key in ui/app.js (keep the two in step).
# The same letter means different things on the primary "/" and alternate/overlay tables.
MOVING_SYMBOLS = {            # type: (primary-table codes, alternate/overlay-table codes)
    "people":   ("[e", ""),
    "vehicles": (">kuvjRUafP4", ">kuv"),
    "bikes":    ("b<", ""),
    "craft":    ("sY'^OCX", "s^"),
}


def is_moving_symbol(table, code) -> int:
    if not code:
        return 0
    i = 0 if table == "/" else 1
    return int(any(code in codes[i] for codes in MOVING_SYMBOLS.values() if codes[i]))


DB.create_function("moving_sym", 2, is_moving_symbol, deterministic=True)

# ----------------------------------------------------------------------------
# Ground elevation for the graphs. Trackers often don't send altitude, so the height of the ground at
# each position comes from Open-Meteo's free elevation API (Copernicus DEM, 90 m). Only coordinates are
# sent (no callsign or anything else); each place is asked once and kept in the database.
# ----------------------------------------------------------------------------
ELEV_URL = "https://api.open-meteo.com/v1/elevation"
ELEV_BATCH = 100            # the API takes up to 100 points per request
ELEV_MAX_NEW = 1000         # most new places looked up for one request from the window
ELEV_LOCK = threading.Lock()


def elevations(points) -> dict:
    keys = []
    for p in points[:5000]:
        try:
            la, lo = round(float(p[0]), 4), round(float(p[1]), 4)
        except (TypeError, ValueError, IndexError):
            keys.append(None)
            continue
        keys.append((la, lo) if -90 <= la <= 90 and -180 <= lo <= 180 else None)
    want = sorted({k for k in keys if k})
    with DB_LOCK:
        have = {}
        for i in range(0, len(want), 400):
            chunk = want[i:i + 400]
            q = " OR ".join("(lat=? AND lon=?)" for _ in chunk)
            for la, lo, m in DB.execute(f"SELECT lat, lon, m FROM elevation WHERE {q}", [v for k in chunk for v in k]):
                have[(la, lo)] = m
    missing = [k for k in want if k not in have][:ELEV_MAX_NEW]
    error = None
    with ELEV_LOCK:         # one batch of lookups at a time
        for i in range(0, len(missing), ELEV_BATCH):
            chunk = missing[i:i + ELEV_BATCH]
            url = (f"{ELEV_URL}?latitude={','.join(str(k[0]) for k in chunk)}"
                   f"&longitude={','.join(str(k[1]) for k in chunk)}")
            try:
                req = urllib.request.Request(url, headers={"User-Agent": f"{APP_NAME.replace(' ', '-')}"})
                with urllib.request.urlopen(req, timeout=15) as r:
                    vals = json.loads(r.read().decode("utf-8")).get("elevation") or []
            except Exception as e:
                error = f"Couldn't reach the elevation service ({type(e).__name__})"
                log.warning("elevation lookup failed: %s", e)
                break
            rows_ = [(k[0], k[1], float(v) if v is not None else None) for k, v in zip(chunk, vals)]
            with DB_LOCK:
                DB.executemany("INSERT OR REPLACE INTO elevation (lat, lon, m) VALUES (?,?,?)", rows_)
                DB.commit()
            have.update({(la, lo): m for la, lo, m in rows_})
    more = len([k for k in want if k not in have])
    return {"elevation": [have.get(k) if k else None for k in keys], "pending": more, "error": error}


PACKET_CAP = 40000     # safety limit on what one load sends to the window (RF and my own are never capped)


def load_packets(since: float, until: float) -> dict:
    """Packets for the window, by priority, without changing anything stored:
       0 = heard/gated by my iGate, my own callsign, messages to me: all of them
       1 = moving stations (people, vehicles, bikes, boats/aircraft by symbol): all of them
       2 = fixed stations (iGates, digis, WX, homes…): back-to-back exact repeats folded, keeping the
           first and latest of each run; the latest carries "rep" = how many were folded into it.
       Tiers 1-2 share PACKET_CAP, fixed stations dropped first, then the oldest."""
    mine = G["prefix"] + "%" if G["prefix"] else "\x00"
    igate = G["igate"] or "\x00"
    radius = float(CFG["aprs_is_radius_km"])
    sql = f"""
      WITH cand AS (
        SELECT {','.join(COLS)}, info FROM packets
        WHERE epoch>=? AND epoch<=?
          AND NOT (source='net' AND IFNULL(gate,'')<>? AND src NOT LIKE ?
                   AND IFNULL(addressee,'') NOT LIKE ?
                   AND src IN (SELECT src FROM packets WHERE source='net' AND epoch>=? AND epoch<=?
                               GROUP BY src HAVING MIN(km) > ?))),
      kind AS (   -- each station's type from its latest position report in the window
        SELECT src, moving_sym(symbol_table, symbol) AS moving FROM (
          SELECT src, symbol_table, symbol,
                 ROW_NUMBER() OVER (PARTITION BY src ORDER BY epoch DESC, id DESC) AS rn
          FROM cand WHERE lat IS NOT NULL) WHERE rn = 1)
      SELECT cand.*,
             CASE WHEN source='rf' OR IFNULL(gate,'')=? OR src LIKE ? OR IFNULL(addressee,'') LIKE ? THEN 0
                  WHEN IFNULL(kind.moving, 0) THEN 1 ELSE 2 END AS tier,
             LAG(info)  OVER w AS prev_info,
             LEAD(info) OVER w AS next_info
      FROM cand LEFT JOIN kind USING (src)
      WINDOW w AS (PARTITION BY src ORDER BY epoch, id)
      ORDER BY src, epoch, id"""
    with DB_LOCK:
        cur = DB.execute(sql, (since, until, igate, mine, mine, since, until, radius, igate, mine, mine))
        names = [c[0] for c in cur.description]
        allrows = [dict(zip(names, r)) for r in cur.fetchall()]
    keep, folded, run = [], 0, {}
    for r in allrows:
        # a fixed station's packet in the middle of a run of identical ones is folded away
        if r["tier"] == 2 and r["prev_info"] == r["info"] and r["next_info"] == r["info"]:
            run[r["src"]] = run.get(r["src"], 0) + 1
            folded += 1
            continue
        r["rep"] = run.pop(r["src"], 0)
        keep.append(r)
    always = [r for r in keep if r["tier"] == 0]
    rest = sorted((r for r in keep if r["tier"] > 0), key=lambda r: (r["tier"], -r["epoch"]))
    capped = len(rest) > PACKET_CAP
    out = always + rest[:PACKET_CAP]
    out.sort(key=lambda r: (r["epoch"], r["id"]))
    for r in out:
        for k in ("info", "tier", "prev_info", "next_info"):
            r.pop(k, None)
    return {"packets": out, "folded": folded, "capped": capped}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, body: bytes, ctype: str, code=200):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def json(self, obj, code=200):
        self.send(json.dumps(obj).encode(), "application/json", code)

    def do_POST(self):
        # Only the app's own page has the token; a custom header also stops other web pages posting here.
        if self.headers.get("X-Viewer-Token") != TOKEN:
            return self.json({"error": "forbidden"}, 403)
        try:
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(min(n, 65536)) or b"{}")
            path = urlparse(self.path).path
            if path == "/api/settings":
                return self.json(apply_settings(body))
            if path == "/api/elevation":
                return self.json(elevations(body.get("points") or []))
            if path == "/api/test-igate":
                return self.json(test_igate(body.get("igate_host"), body.get("igate_web_port"), body.get("igate_kiss_port")))
            if path == "/api/send":
                try:
                    return self.json({"ok": True, **queue_message(body.get("to"), body.get("text"),
                                                                  body.get("route") or CFG["message_route"])})
                except ValueError as e:
                    return self.json({"ok": False, "error": str(e)})
            if path == "/api/message-retry":
                with DB_LOCK:
                    DB.execute("""UPDATE messages SET status='queued', tries=0, next_try=0, error=NULL
                                  WHERE id=? AND dir='out' AND status IN ('failed','error')""", (int(body.get("id", 0)),))
                    DB.commit()
                MSG_EVENT.set()
                return self.json({"ok": True})
            return self.json({"error": "not found"}, 404)
        except Exception as e:
            log.exception("POST failed")
            return self.json({"ok": False, "error": str(e)}, 500)

    def do_GET(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            if u.path == "/api/status":
                return self.json({
                    "status": STATUS, "now": time.time(),
                    "config": {"igate_call": G["igate"], "callsign": G["prefix"], "msg_call": G["msg_call"],
                               "home_lat": G["home"][0] if G["home"] else None,
                               "home_lon": G["home"][1] if G["home"] else None,
                               "igate_url": G["igate_base"], "aprs_is_radius_km": CFG["aprs_is_radius_km"],
                               "setup_done": CFG["setup_done"], "message_route": CFG["message_route"]},
                    "can_send": {"rf": rf_ready(), "net": net_ready()}})
            if u.path == "/api/settings":
                return self.json(public_settings())
            if u.path == "/api/packets":
                hours = float(q.get("hours", 24))
                after = int(q.get("after", 0))
                since = time.time() - hours * 3600 if hours > 0 else 0
                # a From/To range from the replay bar overrides "hours"
                if "from" in q:
                    since = float(q["from"])
                until = float(q.get("to", 0)) or 1e12
                if not after:       # a full load: by priority, fixed-station repeats folded
                    return self.json(load_packets(since, until))
                # Polls for what's new since the last load: small, so sent as they are.
                # Apply the area radius to what's already stored too (as the APRS-IS r/ filter does for
                # new packets): hide internet stations whose every position in this window is outside
                # it. Mine, messages to me, and anything my iGate heard or gated always show.
                mine = G["prefix"] + "%" if G["prefix"] else "\x00"
                data = rows(f"""SELECT {','.join(COLS)} FROM packets
                                WHERE epoch>=? AND epoch<=? AND id>?
                                  AND NOT (source='net' AND IFNULL(gate,'')<>? AND src NOT LIKE ?
                                           AND IFNULL(addressee,'') NOT LIKE ?
                                           AND src IN (SELECT src FROM packets WHERE source='net'
                                                       AND epoch>=? AND epoch<=?
                                                       GROUP BY src HAVING MIN(km) > ?))
                                ORDER BY epoch DESC LIMIT 15000""",
                            (since, until, after, G["igate"] or "\x00", mine, mine, since, until,
                             float(CFG["aprs_is_radius_km"])))
                return self.json({"packets": data[::-1], "folded": 0, "capped": False})
            if u.path == "/api/messages":
                return self.json(rows("SELECT * FROM messages ORDER BY epoch DESC LIMIT 3000")[::-1])
            if u.path == "/api/coverage":
                days = float(q.get("days", 30))
                since = time.time() - days * 86400 if days > 0 else 0
                data = rows("""SELECT src, lat, lon, MAX(epoch) AS epoch, MAX(rssi) AS rssi, COUNT(*) AS n,
                                      MAX(direct) AS direct
                               FROM packets
                               WHERE lat IS NOT NULL AND epoch>=? AND src<>?
                                 AND (source='rf' OR gate=?)
                               GROUP BY src, ROUND(lat,4), ROUND(lon,4)""",
                            (since, G["igate"], G["igate"]))
                return self.json(data)
            rel = "index.html" if u.path in ("", "/") else u.path.lstrip("/")
            f = (UI_DIR / rel).resolve()
            if UI_DIR.resolve() not in f.parents or not f.is_file():
                return self.send(b"Not found", "text/plain", 404)
            ctype = mimetypes.guess_type(f.name)[0] or "application/octet-stream"
            body = f.read_bytes()
            if f.name == "index.html":
                body = body.replace(b"__VIEWER_TOKEN__", TOKEN.encode())
                # the theme goes in before the page draws, so there's no flash of the wrong one
                theme = CFG["theme"] if CFG["theme"] in ("light", "dark") else "system"
                body = body.replace(b'<html lang="en">', f'<html lang="en" data-theme="{theme}">'.encode(), 1)
            if ctype.startswith("text/") or ctype.endswith("javascript"):
                ctype += "; charset=utf-8"
            return self.send(body, ctype)
        except Exception as e:
            log.exception("request failed")
            return self.send(str(e).encode(), "text/plain", 500)


class _Server(ThreadingHTTPServer):
    # On Windows SO_REUSEADDR lets us bind a port another program is already listening on,
    # so we'd silently share it instead of falling back to a free one. Turn it off there.
    allow_reuse_address = sys.platform != "win32"


def start_server() -> str:
    # A fixed port keeps the page's address the same each launch, so the window's saved
    # choices (map key, divider, filters) carry over. Falls back to any free port if taken.
    try:
        srv = _Server(("127.0.0.1", int(CFG.get("window_port", 47321))), Handler)
    except OSError:
        srv = _Server(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{srv.server_address[1]}/"


def pruner():
    """Keep the database small and LoRa-only."""
    while True:
        try:
            days = float(CFG.get("keep_internet_packets_days", 30))
            p = G["prefix"] + "%" if G["prefix"] else "\x00"
            with DB_LOCK:
                n = DB.execute("""DELETE FROM packets WHERE source='net' AND lora=0 AND src NOT LIKE ?
                                  AND IFNULL(addressee,'') NOT LIKE ?""", (p, p)).rowcount
                if days > 0:
                    n += DB.execute("""DELETE FROM packets WHERE source='net' AND IFNULL(gate,'')<>?
                                       AND epoch<?""", (G["igate"], time.time() - days * 86400)).rowcount
                DB.commit()
            if n:
                log.info("pruned %d internet packets", n)
        except Exception as e:
            log.warning("prune failed: %s", e)
        time.sleep(6 * 3600)


_INSTANCE_MUTEX = None   # held for the life of the process


def _focus_existing_window() -> bool:
    """Find the other copy's window (by title and by being one of our processes) and bring it forward."""
    import ctypes
    from ctypes import wintypes
    u32, k32 = ctypes.WinDLL("user32"), ctypes.WinDLL("kernel32")
    k32.OpenProcess.restype = wintypes.HANDLE
    k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                               ctypes.POINTER(wintypes.DWORD)]
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    u32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
    u32.SetForegroundWindow.argtypes = [wintypes.HWND]
    u32.IsIconic.argtypes = [wintypes.HWND]
    me = os.path.basename(sys.executable).lower()
    found = []

    def exe_of(hwnd):
        pid = wintypes.DWORD()
        u32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        h = k32.OpenProcess(0x1000, False, pid.value)        # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return ""
        try:
            buf, n = ctypes.create_unicode_buffer(520), wintypes.DWORD(520)
            ok = k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n))
            return os.path.basename(buf.value).lower() if ok else ""
        finally:
            k32.CloseHandle(h)

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def each(hwnd, _):
        n = u32.GetWindowTextLengthW(hwnd)
        if n:       # hidden windows too: the other copy may be minimised to the tray
            buf = ctypes.create_unicode_buffer(n + 1)
            u32.GetWindowTextW(hwnd, buf, n + 1)
            if buf.value.startswith(APP_NAME) and exe_of(hwnd) == me:
                found.append(hwnd)
                return False
        return True

    u32.EnumWindows(each, 0)
    if not found:
        return False
    hwnd = found[0]
    if not u32.IsWindowVisible(hwnd):
        u32.ShowWindow(hwnd, 5)                                   # SW_SHOW (it was in the tray)
    u32.ShowWindow(hwnd, 9 if u32.IsIconic(hwnd) else 5)      # SW_RESTORE (back to its last size) / SW_SHOW
    u32.SetForegroundWindow(hwnd)
    return True


def already_running() -> bool:
    """Single instance: if another copy is open, bring its window to the front and return True."""
    global _INSTANCE_MUTEX
    if sys.platform != "win32":
        return False
    import ctypes
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateMutexW.restype = ctypes.c_void_p
    _INSTANCE_MUTEX = k32.CreateMutexW(None, False, "Local\\LoRaIGateViewer.SingleInstance")
    if ctypes.get_last_error() != 183:                          # ERROR_ALREADY_EXISTS
        return False
    if not _focus_existing_window() and "--minimised" not in sys.argv:
        # the other copy may still be starting up; say so rather than silently doing nothing
        ctypes.windll.user32.MessageBoxW(None, f"{APP_NAME} is already running.", APP_NAME, 0x40)
    return True


def _own_window_hwnd():
    """This process's main window (visible or hidden), found by title."""
    import ctypes
    from ctypes import wintypes
    u32, me, found = ctypes.windll.user32, os.getpid(), []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def each(hwnd, _):
        pid = wintypes.DWORD()
        u32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        n = u32.GetWindowTextLengthW(hwnd)
        if pid.value == me and n:
            buf = ctypes.create_unicode_buffer(n + 1)
            u32.GetWindowTextW(hwnd, buf, n + 1)
            if buf.value.startswith(APP_NAME):
                found.append(hwnd)
                return False
        return True

    u32.EnumWindows(each, 0)
    return found[0] if found else None


class Tray:
    """Optional minimise-to-tray: when the setting is on, minimising hides the window and shows an icon
    by the clock; clicking it brings the window back, right-click → Exit closes the app."""

    def __init__(self, window, title):
        self.w, self.title = window, title
        self.icon, self.ready = None, threading.Event()
        self.hidden = False
        self.maximised = False

    def _ensure(self):
        if self.icon:
            return True
        try:
            import pystray
            from PIL import Image
            img = Image.open(UI_DIR / "icon.png")
            menu = pystray.Menu(pystray.MenuItem("Show", lambda *_: self.restore(), default=True),
                                pystray.MenuItem("Exit", lambda *_: self.quit()))
            self.icon = pystray.Icon("LoRaIGateViewer", img, self.title, menu)
            threading.Thread(target=self.icon.run, kwargs={"setup": lambda ic: self.ready.set()}, daemon=True).start()
            return self.ready.wait(5)
        except Exception:
            log.exception("tray icon unavailable")
            self.icon = None
            return False

    def to_tray(self):
        if self.hidden or not self._ensure():
            return False
        self.hidden = True
        self.icon.visible = True
        self.w.hide()
        threading.Thread(target=self._watch, daemon=True).start()
        return True

    def restore(self):
        if not self.hidden:
            return
        self.hidden = False
        if self.icon:
            self.icon.visible = False
        self.w.show()
        self.w.maximize() if self.maximised else self.w.restore()

    def _watch(self):
        # another launch (single instance) may show the window directly: drop the tray icon then
        while self.hidden:
            time.sleep(1)
            h = _own_window_hwnd()
            if h and self.hidden and __import__("ctypes").windll.user32.IsWindowVisible(h):
                self.hidden = False
                if self.icon:
                    self.icon.visible = False

    def quit(self):
        self.hidden = False
        if self.icon:
            self.icon.visible = False
            self.icon.stop()
        self.w.destroy()

    def on_minimised(self):
        if CFG.get("minimise_to_tray"):
            self.to_tray()


def main():
    if "--headless" not in sys.argv and already_running():
        log.info("another copy is already running; brought it to the front and exiting")
        return
    log.info("starting %s (db %s)", APP_NAME, DB_PATH)
    for fn in (igate_poller, aprsis_listener, pruner, messenger):
        threading.Thread(target=fn, daemon=True).start()
    url = start_server()
    if "--headless" in sys.argv:          # for testing: serve only
        print(url, flush=True)
        while True:
            time.sleep(3600)
    try:
        import webview
        title = f"{APP_NAME} · {G['igate']}" if G["igate"] else APP_NAME
        start_min = "--minimised" in sys.argv
        tray_start = start_min and CFG.get("minimise_to_tray")
        win = webview.create_window(title, url, width=1440, height=900, min_size=(900, 600),
                                    minimized=start_min and not tray_start, hidden=bool(tray_start))
        tray = Tray(win, title)
        win.events.minimized += lambda *_: tray.on_minimised()
        win.events.maximized += lambda *_: setattr(tray, "maximised", True)
        win.events.restored += lambda *_: setattr(tray, "maximised", False) if not tray.hidden else None

        def started():
            if tray_start and not tray.to_tray():
                win.show()          # no tray available: don't leave the window invisible
        # not private: keep the window's remembered choices (map key, divider, filters) between launches
        webview.start(started, private_mode=False, storage_path=str(BASE_DIR / "window-data"))
        if tray.icon:
            tray.icon.stop()
    except Exception:
        log.exception("window failed, falling back to browser")
        import webbrowser
        webbrowser.open(url)
        while True:
            time.sleep(3600)


if __name__ == "__main__":
    main()
