"""Turn raw APRS packets (TNC2 text) into structured fields and plain-English descriptions."""
from __future__ import annotations

import math
import re

import aprslib

# Destination ("tocall") prefixes used by LoRa APRS firmware.
LORA_TOCALLS = (
    "APLRG", "APLRT",            # CA2RXU iGate / tracker
    "APLG", "APLT", "APLC",      # OE5BPA LoRa gateway / tracker / ...
    "APLHI", "APLHM",            # LoRa HUB
    "APLIG", "APLIO",            # LoRa iGate variants
    "APLS", "APLZ", "APLETK",    # other LoRa trackers
    "APRLS", "APLDI", "APLM",
)
PLACEHOLDER_POSITIONS = {(50.0, -3.0), (0.0, 0.0)}
LORA_WORDS = re.compile(r"\blora\b|433\.775|439\.9125|434\.855", re.I)

# APRS symbol codes (primary table) -> a short human name
SYMBOL_NAMES = {
    "[": "person / tracker", ">": "car", "k": "truck", "v": "van", "b": "bicycle", "<": "motorcycle",
    "-": "house", "_": "weather station", "#": "digipeater", "&": "gateway", "`": "dish antenna",
    "r": "repeater", "y": "yagi antenna", "s": "boat", "Y": "yacht", "O": "balloon", "'": "aircraft",
    "a": "ambulance", "j": "jeep", "u": "truck", "R": "RV", "U": "bus", "f": "fire truck", "^": "aircraft",
}


def is_lora(dest: str, comment: str | None) -> bool:
    d = (dest or "").upper()
    return d.startswith(LORA_TOCALLS) or bool(comment and LORA_WORDS.search(comment))


def gate_from_path(path: list[str]) -> str | None:
    """APRS-IS q-construct: the hop after qAR/qAO/qAS/... is the gateway/server that injected it."""
    for i, hop in enumerate(path):
        if hop.startswith("qA") and i + 1 < len(path):
            return path[i + 1]
    return None


def heard_direct(path: list[str]) -> bool:
    """True when no digipeater had repeated the packet (no '*' hops before the q-construct)."""
    for hop in path:
        if hop.startswith("qA"):
            break
        if hop.endswith("*"):
            return False
    return True


def distance_km(lat1, lon1, lat2, lon2) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6371.0 * math.asin(math.sqrt(a))


def bearing(lat1, lon1, lat2, lon2) -> str:
    p1, p2, dl = math.radians(lat1), math.radians(lat2), math.radians(lon2 - lon1)
    b = math.degrees(math.atan2(math.sin(dl) * math.cos(p2),
                                math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)))
    return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][int(((b + 360) % 360 + 22.5) // 45) % 8]


def fmt_dist(km: float) -> str:
    return f"{km * 1000:.0f} m" if km < 1 else f"{km:.1f} km"


def decode(raw: str, home: tuple[float, float] | None = None) -> dict:
    """Parse one TNC2 packet. Always returns a dict; never raises."""
    out = {"raw": raw, "src": "", "dest": "", "path": [], "info": "", "kind": "other",
           "lat": None, "lon": None, "symbol": None, "symbol_table": None, "addressee": None,
           "text": None, "comment": None, "km": None, "gate": None, "direct": True, "lora": False,
           "placeholder": False, "msgno": None, "response": None, "english": ""}
    try:
        header, info = raw.split(":", 1)
        src, rest = header.split(">", 1)
        parts = rest.split(",")
        out.update(src=src.strip(), dest=parts[0], path=parts[1:], info=info)
        out["gate"] = gate_from_path(out["path"])
        out["direct"] = heard_direct(out["path"])
    except ValueError:
        out["english"] = "Unreadable packet"
        return out

    try:
        p = aprslib.parse(raw)
    except Exception:
        p = {}

    fmt = p.get("format")
    out["comment"] = (p.get("comment") or p.get("status") or "").strip() or None
    out["lora"] = is_lora(out["dest"], out["comment"])

    if "latitude" in p and "longitude" in p:
        out["lat"], out["lon"] = round(p["latitude"], 6), round(p["longitude"], 6)
        # Unconfigured Pi-Star/MMDVM hotspots all report 50°00'N 3°00'W; others send 0,0.
        out["placeholder"] = (out["lat"], out["lon"]) in PLACEHOLDER_POSITIONS
        out["symbol"], out["symbol_table"] = p.get("symbol"), p.get("symbol_table")
        if home:
            out["km"] = round(distance_km(home[0], home[1], out["lat"], out["lon"]), 3)

    where = ""
    if out["km"] is not None:
        where = (f"{fmt_dist(out['km'])} {bearing(home[0], home[1], out['lat'], out['lon'])} of your iGate"
                 if out["km"] >= 0.05 else "at your iGate")

    if fmt == "message":
        out["kind"] = "message"
        to = (p.get("addresse") or "").strip()
        out["addressee"] = to
        resp, msg_no = p.get("response"), p.get("msgNo")
        out["msgno"], out["response"] = msg_no, resp
        text = (p.get("message_text") or "").strip()
        if resp in ("ack", "rej"):
            out["kind"] = "ack"
            out["english"] = (f"Acknowledged message {msg_no} from {to}" if resp == "ack"
                              else f"Rejected message {msg_no} from {to}")
        else:
            out["text"] = text
            cq = re.match(r"^CQ\s+(\S+)\s+(.*)", text, re.I)
            grp = re.match(r"^N:(\S+)\s+(.*)", text)
            if to == "ANSRVR" and cq:
                out["english"] = f"Group message to {cq.group(1)}: “{cq.group(2)}”"
            elif grp:
                out["english"] = f"Group {grp.group(1)} message to {to}: “{grp.group(2)}”"
            elif to == "ANSRVR":
                out["english"] = f"Command to the ANSRVR group server: “{text}”"
            elif to.startswith("BLN"):
                out["kind"] = "bulletin"
                out["english"] = f"Bulletin {to}: “{text}”"
            else:
                out["english"] = f"Message to {to}: “{text}”"
    elif fmt == "wx" or "weather" in p:
        out["kind"] = "weather"
        w = dict(p.get("weather", {}))
        # A weather station's "CSE/SPD" field is wind direction / speed in mph (APRS spec);
        # aprslib reads it as course / knots, so undo that conversion.
        if "wind_speed" not in w and p.get("speed") is not None:
            w["wind_speed"] = p["speed"] / 1.852 * 0.44704
            if p.get("course"):
                w["wind_direction"] = p["course"]
        bits = []
        if "temperature" in w: bits.append(f"{w['temperature']:.0f}°C")
        if "wind_speed" in w:
            bits.append(f"wind {w['wind_speed'] * 3.6:.0f} km/h" +
                        (f" from {w['wind_direction']}°" if "wind_direction" in w else ""))
        if "wind_gust" in w: bits.append(f"gusts {w['wind_gust'] * 3.6:.0f} km/h")
        if "humidity" in w: bits.append(f"humidity {w['humidity']}%")
        if "pressure" in w: bits.append(f"{w['pressure']:.0f} hPa")
        if "rain_1h" in w and w["rain_1h"]: bits.append(f"rain {w['rain_1h']:.1f} mm/h")
        out["english"] = "Weather: " + (", ".join(bits) if bits else "report") + (f" · {where}" if where else "")
    elif fmt == "object":
        out["kind"] = "object"
        name = (p.get("object_name") or "").strip()
        out["english"] = f"Object “{name}”" + ("" if p.get("alive", True) else " removed") + (f" · {where}" if where else "")
    elif fmt in ("telemetry", "telemetry-message"):
        out["kind"] = "telemetry"
        out["english"] = "Telemetry data"
    elif fmt == "status" or out["info"].startswith(">"):
        out["kind"] = "status"
        out["english"] = f"Status: “{out['comment'] or out['info'][1:].strip()}”"
    elif out["lat"] is not None:
        out["kind"] = "position"
        sym = SYMBOL_NAMES.get(out["symbol"] or "", "") if out["symbol_table"] == "/" else ""
        moving = []
        if p.get("speed"): moving.append(f"{p['speed']:.0f} km/h")
        if p.get("course"): moving.append(f"heading {p['course']}°")
        if p.get("altitude"): moving.append(f"altitude {p['altitude']:.0f} m")
        out["english"] = ("Position" + (f" ({sym})" if sym else "") + (f" · {where}" if where else "") +
                          (f" · {', '.join(moving)}" if moving else "") +
                          (f" · “{out['comment']}”" if out["comment"] else ""))
    elif fmt == "beacon" or not p:
        out["kind"] = "other"
        out["english"] = f"Unrecognised packet: “{out['info'][:60]}”"
    else:
        out["english"] = f"{fmt or 'Packet'}: “{out['info'][:60]}”"
    return out
