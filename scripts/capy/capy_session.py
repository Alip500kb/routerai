#!/usr/bin/env python3
"""Extract the Capy desktop session JWT (Electron safeStorage, linux basic_text) and call the API."""
import base64, hashlib, json, os, sys, urllib.request

CRED = os.path.expanduser("~/.config/Capy/session-credential.json")
DEV  = os.path.expanduser("~/.config/Capy/device-credentials.json")

def _key():
    return hashlib.pbkdf2_hmac("sha1", b"peanuts", b"saltysalt", 1, 16)

def _decrypt(b64):
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    ct = base64.b64decode(b64)
    if ct[:3] != b"v10":
        return ct.decode("utf-8", "replace")
    c = Cipher(algorithms.AES(_key()), modes.CBC(b" " * 16)).decryptor()
    pt = c.update(ct[3:]) + c.finalize()
    return pt[:-pt[-1]].decode("utf-8", "replace")

def session_jwt():
    d = json.load(open(CRED))
    return _decrypt(d["ciphertext"])

def device_creds():
    d = json.load(open(DEV))
    out = {}
    for org_id, o in d.get("orgs", {}).items():
        if "ciphertext" in o:
            out[org_id] = {"userId": o["userId"], "deviceId": o["deviceId"],
                           "token": _decrypt(o["ciphertext"])}
    return out

if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(json.dumps({"jwt_len": len(session_jwt()),
                          "orgs": {k: {kk: (vv if kk != "token" else vv[:12] + "...")
                                       for kk, vv in v.items()} for k, v in device_creds().items()}}))
        sys.exit(0)
    path = sys.argv[1]
    req = urllib.request.Request("https://api.capy.ai" + path,
                                 headers={"Authorization": "Bearer " + session_jwt(),
                                          "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req) as r:
            print(r.status); print(r.read().decode()[:2000])
    except urllib.error.HTTPError as e:
        print(e.code); print(e.read().decode()[:2000])
