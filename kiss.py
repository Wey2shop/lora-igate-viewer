"""AX.25 UI-frame + KISS framing for transmitting through a KISS TCP port (e.g. CA2RXU iGate port 8001).
Same framing as DARSN_APRS_BOT.py."""
from __future__ import annotations

import re
import socket
import time

FEND, FESC, TFEND, TFESC = 0xC0, 0xDB, 0xDC, 0xDD
AX25_CALL = re.compile(r"^[A-Z0-9]{1,6}(-([0-9]|1[0-5]))?$")


def valid_ax25_call(call: str) -> bool:
    return bool(AX25_CALL.match((call or "").upper()))


def encode_addr(call_ssid: str, last: bool) -> bytes:
    call, _, ssid = call_ssid.upper().partition("-")
    out = bytearray(ord(c) << 1 for c in call.ljust(6)[:6])
    out.append(0x60 | ((int(ssid or 0) & 0x0F) << 1) | (0x01 if last else 0x00))
    return bytes(out)


def tnc2_to_ax25(tnc2: str) -> bytes:
    header, info = tnc2.split(":", 1)
    src, rest = header.split(">", 1)
    parts = rest.split(",")
    addrs = [parts[0], src] + [p for p in parts[1:] if p]
    for a in addrs:
        if not valid_ax25_call(a):
            raise ValueError(f"'{a}' isn't a valid AX.25 callsign (max 6 characters, SSID 0-15)")
    frame = bytearray()
    for i, a in enumerate(addrs):
        frame += encode_addr(a, i == len(addrs) - 1)
    frame += b"\x03\xf0" + info.encode("ascii", errors="replace")
    return bytes(frame)


def ax25_to_tnc2(raw: bytes) -> str:
    def call(c):
        base = "".join(chr(b >> 1) for b in c[:6]).strip()
        ssid = (c[6] >> 1) & 0x0F
        return f"{base}-{ssid}" if ssid else base
    dest, src, path, i = call(raw[0:7]), call(raw[7:14]), [], 14
    while not raw[i - 1] & 0x01:
        path.append(call(raw[i:i + 7]))
        i += 7
    return f"{src}>{dest}{''.join(',' + p for p in path)}:{raw[i + 2:].decode('ascii', 'replace')}"


def kiss_wrap(frame: bytes) -> bytes:
    out = bytearray([FEND, 0x00])
    for b in frame:
        out += bytes([FESC, TFEND]) if b == FEND else bytes([FESC, TFESC]) if b == FESC else bytes([b])
    out.append(FEND)
    return bytes(out)


def send(host: str, port: int, tnc2: str, timeout=5.0) -> None:
    """Open the KISS TCP port, hand the frame to the iGate for transmission, close again."""
    data = kiss_wrap(tnc2_to_ax25(tnc2))
    with socket.create_connection((host, int(port)), timeout=timeout) as s:
        s.sendall(data)
        time.sleep(0.3)


def can_connect(host: str, port: int, timeout=3.0) -> bool:
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True
    except OSError:
        return False
