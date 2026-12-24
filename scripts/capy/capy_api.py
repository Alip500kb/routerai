#!/usr/bin/env python3
"""Capy desktop session -> org-scoped Clerk JWT -> api.capy.ai client.

Reads the Electron safeStorage session-credential.json (linux basic_text:
AES-128-CBC, key=PBKDF2-HMAC-SHA1('peanuts','saltysalt',1), 'v10' prefix),
mints a session JWT via the __client cookie path so the token carries
azp=https://capy.ai, then calls https://api.capy.ai/app/*.
"""
import base64, hashlib, json, os, sys, time, urllib.request, urllib.error

CFG = os.path.expanduser("~/.config/Capy")
API = "https://api.capy.ai"
FAPI = "https://clerk.capy.ai"
API_VERSION = "2026-08-20"
JS_VERSION = "6.43.1"
UA = "capy-desktop/0.13.2"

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

def client_cred():
    d = json.load(open(os.path.join(CFG, "session-credential.json")))
    return {"sessionId": d["sessionId"], "userId": d["userId"],
            "clientJwt": _decrypt(d["ciphertext"])}

def device_org():
    p = os.path.join(CFG, "device-credentials.json")
    if not os.path.exists(p):
        return None, None
    d = json.load(open(p))
    for org_id, o in d.get("orgs", {}).items():
        if "ciphertext" in o:
            return org_id, _decrypt(o["ciphertext"])
    return None, None

def _http(url, method="GET", body=None, headers=None, timeout=40):
    h = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        h.setdefault("Content-Type", "application/json")
    r = urllib.request.Request(url, data=data, headers=h, method=method)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            try: return resp.status, json.loads(raw)
            except Exception: return resp.status, raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try: return e.code, json.loads(raw)
        except Exception: return e.code, raw

def mint_session_jwt(org_id=None):
    """Mint a Clerk session JWT carrying azp=https://capy.ai (cookie path)."""
    c = client_cred()
    h = {"Cookie": f"__client={c['clientJwt']}",
         "Content-Type": "application/json",
         "__clerk_api_version": API_VERSION,
         "_clerk_js_version": JS_VERSION,
         "Origin": "https://capy.ai",
         "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36"}
    body = {"active_organization_id": org_id} if org_id else {}
    st, b = _http(f"{FAPI}/v1/client/sessions/{c['sessionId']}/tokens", "POST", body, h)
    if st != 200:
        # fall back to a plain mint (no org param)
        st, b = _http(f"{FAPI}/v1/client/sessions/{c['sessionId']}/tokens", "POST", {}, h)
    if st != 200 or not isinstance(b, dict) or "jwt" not in b:
        raise RuntimeError(f"mint failed: {st} {str(b)[:300]}")
    return b["jwt"]

def api(path, token, method="GET", body=None):
    return _http(API + path, method, body,
                 {"Authorization": f"Bearer {token}", "Accept": "application/json",
                  "User-Agent": UA, "Origin": "https://capy.ai"})

if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "whoami"
    org_id, _ = device_org()
    if cmd == "whoami":
        tok = mint_session_jwt()
        print(json.dumps({"org": org_id, "jwt_len": len(tok),
                          "claims": json.loads(base64.urlsafe_b64decode(tok.split(".")[1] + "=="))}))
    elif cmd == "get":
        print(json.dumps(api(sys.argv[2], mint_session_jwt(), "GET")[1], indent=2)[:4000])
    elif cmd == "models":
        st, b = api(f"/app/models?orgId={org_id}", mint_session_jwt())
        print(st); print(json.dumps(b, indent=2)[:6000])
