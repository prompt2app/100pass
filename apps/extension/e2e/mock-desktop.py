# Test double for the desktop app's local bridge (apps/desktop/src-tauri/src/bridge.rs).
# Speaks the same newline-delimited JSON protocol on $HOME/Library/Application Support/
# com.pass100.desktop/ipc.sock, with the same origin check and URL matching rules
# (crates/vault-core/src/url.rs). Only ever run with a throwaway HOME.
# Run: python3 -I mock-desktop.py <log-file>
import json, os, socket, sys, threading

ALLOWED = ["chrome-extension://ihaebfmobnipfhaioohlaajnlmbloajm/"]
MULTI = ["com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn", "com.hk", "com.tw", "co.jp", "ne.jp",
         "or.jp", "co.uk", "org.uk", "ac.uk", "com.au", "net.au", "co.kr", "com.sg", "co.nz", "com.br"]
LOG = sys.argv[1] if len(sys.argv) > 1 else "mock-desktop.log"
lock = threading.Lock()

# Fixture vault. Passwords are test-only values.
ITEMS = [
    {"id": "it-csdn", "title": "csdn", "username": "zhangdaiscott@163.com", "password": "Csdn-Test-Pw-1",
     "urls": ["https://passport.pass100test.localhost/login"], "kind": "login", "totp": ""},
    {"id": "it-xsite", "title": "xsite", "username": "xsite-user@example.com", "password": "Xsite-Pw-3",
     "urls": ["https://login.xsite.localhost/"], "kind": "login", "totp": ""},
    {"id": "it-csdn-alt", "title": "csdn 小号", "username": "alt@example.com", "password": "Alt-Test-Pw-4",
     "urls": ["https://blog.pass100test.localhost/"], "kind": "login", "totp": ""},
    {"id": "it-csdn-real", "title": "CSDN", "username": "test@example.com", "password": "Fake-Pw-For-Test-1",
     "urls": ["https://www.csdn.net/"], "kind": "login", "totp": ""},
    {"id": "it-bastion", "title": "堡垒机", "username": "ops@example.com", "password": "Bastion-Pw-5",
     "urls": ["https://jump.bastion.localhost/"], "kind": "login", "totp": "613593"},
    {"id": "it-bastion-nototp", "title": "堡垒机（无两步）", "username": "guest@example.com", "password": "Guest-Pw-6",
     "urls": ["https://jump.bastion.localhost/"], "kind": "login", "totp": ""},
    {"id": "it-other", "title": "other", "username": "other@example.com", "password": "Other-Test-Pw-2",
     "urls": ["https://other.example"], "kind": "login", "totp": ""},
    # Cards: test numbers only. "username" is the masked number, like the desktop app's summary.
    {"id": "card-visa", "title": "招行 Visa", "username": "4111 **** 1111", "password": "", "urls": [], "kind": "card", "totp": "",
     "card": {"number": "4111111111111111", "holder": "SCOTT LEE", "exp_month": "08", "exp_year": "2029", "cvv": "123",
              "billing": {"street": "123 River Road", "city": "Wilmington", "province": "Delaware", "postal_code": "19801", "country": "US", "phone": "302-555-1234"}}},
    {"id": "card-up", "title": "工行银联", "username": "6222 **** 0004", "password": "", "urls": [], "kind": "card", "totp": "",
     "card": {"number": "6222020000000004", "holder": "张三", "exp_month": "12", "exp_year": "2031", "cvv": "456"}},
    # Identities (addresses): test data only.
    {"id": "id-home", "title": "家", "username": "张三 · 北京市", "password": "", "urls": [], "kind": "identity", "totp": "",
     "address": {"name": "张三", "given": "", "family": "", "phone": "13800000000", "email": "zs@example.com", "country": "中国",
                 "province": "北京市", "city": "北京市", "district": "海淀区", "street": "中关村大街 1 号", "line2": "", "postal_code": "100080"}},
    {"id": "id-us", "title": "US office", "username": "Scott Lee · Austin", "password": "", "urls": [], "kind": "identity", "totp": "",
     "address": {"name": "Scott Lee", "given": "Scott", "family": "Lee", "phone": "512-555-0100", "email": "scott@example.com", "country": "us",
                 "province": "TX", "city": "Austin", "district": "", "street": "1 Main St", "line2": "Suite 200", "postal_code": "73301"}},
]
LOCKED = os.environ.get("MOCK_LOCKED") == "1"


def host_of(url):
    s = url.strip()
    if "://" in s:
        s = s.split("://", 1)[1]
    s = s.split("/")[0].split("?")[0].split("#")[0]
    if "@" in s:
        s = s.rsplit("@", 1)[1]
    host = s.split(":")[0] if not s.startswith("[") else s.split("]")[0].lstrip("[")
    host = host.rstrip(".").lower()
    return host[4:] if host.startswith("www.") else (host or None)


def site_of(host):
    labels = host.split(".")
    if len(labels) < 2 or host.replace(".", "").isdigit():
        return host
    n = len(labels)
    take = 3 if n >= 3 and ".".join(labels[-2:]) in MULTI else 2
    return ".".join(labels[max(0, n - take):])


def match_score(item_url, page_url):
    a, b = host_of(item_url), host_of(page_url)
    if not a or not b:
        return None
    if a == b:
        return 2
    return 1 if site_of(a) == site_of(b) else None


def log(entry):
    with lock, open(LOG, "a", encoding="utf-8") as f:  # never log passwords
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")


def handle(req):
    if req.get("origin") not in ALLOWED:
        return {"ok": False, "error": "origin_not_allowed"}
    cmd = req.get("cmd")
    url = req.get("url", "")
    if cmd == "status":
        return {"ok": True, "unlocked": not LOCKED, "initialized": True, "latest_extension": "99.0.0"}
    if cmd == "show":
        log({"cmd": "show"})
        return {"ok": True}
    if LOCKED:
        return {"ok": False, "error": "locked"}
    if cmd == "find":
        items = [i for i in ITEMS if i["kind"] == "login" and any(match_score(u, url) for u in i["urls"])]
        res = {"ok": True, "items": [{"id": i["id"], "title": i["title"], "username": i["username"], "has_totp": bool(i["totp"])} for i in items]}
        log({"cmd": "find", "url": url, "count": len(items)})
        return res
    if cmd == "fill":
        item = next((i for i in ITEMS if i["id"] == req.get("id")), None)
        if item is None:
            return {"ok": False, "error": "not_found"}
        if not any(match_score(u, url) for u in item["urls"]):
            log({"cmd": "fill", "url": url, "ok": False, "error": "url_mismatch"})
            return {"ok": False, "error": "url_mismatch"}
        log({"cmd": "fill", "url": url, "ok": True, "id": item["id"]})
        # The fixture "secret" is the code itself: a fixed 6-digit TOTP for the test.
        return {"ok": True, "username": item["username"], "password": item["password"], "totp": item["totp"] or None}
    if cmd == "cards":
        cards = [i for i in ITEMS if i["kind"] == "card"]
        log({"cmd": "cards", "count": len(cards)})
        return {"ok": True, "items": [{"id": i["id"], "title": i["title"], "username": i["username"], "brand": None} for i in cards]}
    if cmd == "fill_card":
        item = next((i for i in ITEMS if i["id"] == req.get("id") and i["kind"] == "card"), None)
        if item is None:
            return {"ok": False, "error": "not_a_card"}
        log({"cmd": "fill_card", "id": item["id"], "ok": True})
        return {"ok": True, **item["card"]}
    if cmd == "identities":
        ids = [i for i in ITEMS if i["kind"] == "identity"]
        log({"cmd": "identities", "count": len(ids)})
        return {"ok": True, "items": [{"id": i["id"], "title": i["title"], "username": i["username"]} for i in ids]}
    if cmd == "fill_identity":
        item = next((i for i in ITEMS if i["id"] == req.get("id") and i["kind"] == "identity"), None)
        if item is None:
            return {"ok": False, "error": "not_an_identity"}
        log({"cmd": "fill_identity", "id": item["id"], "ok": True})
        return {"ok": True, **item["address"]}
    if cmd == "copy":
        log({"cmd": "copy", "id": req.get("id"), "field": req.get("field")})
        return {"ok": True}
    if cmd == "generate":
        import secrets, string
        o = {"length": 20, "lowercase": True, "uppercase": True, "digits": True, "symbols": True, "symbol_set": "", "exclude": ""}
        o.update(req.get("options") or {})
        pool = "".join(s for on, s in [(o["lowercase"], string.ascii_lowercase), (o["uppercase"], string.ascii_uppercase),
                                       (o["digits"], string.digits), (o["symbols"], o["symbol_set"] or "!@#$%^&*-_=+?.,;:")] if on)
        pool = "".join(c for c in pool if c not in o["exclude"])
        if not pool:
            return {"ok": False, "error": "choose at least one character set"}
        return {"ok": True, "password": "".join(secrets.choice(pool) for _ in range(int(o["length"])))}
    if cmd == "check_save":
        u = req.get("username", "").strip().lower()
        same = [i for i in ITEMS if any(match_score(x, url) for x in i["urls"]) and i["username"].strip().lower() == u]
        action = "create" if not same else ("none" if same[0]["password"] == req.get("password") else "update")
        log({"cmd": "check_save", "url": url, "action": action})
        return {"ok": True, "action": action}
    if cmd == "save":
        ITEMS.append({"id": "it-saved-%d" % len(ITEMS), "title": req.get("title") or "saved", "username": req.get("username", ""),
                      "password": req.get("password", ""), "urls": [url], "kind": "login", "totp": ""})
        # Length only (never the password): lets tests tell a typed password from a page-encrypted one.
        log({"cmd": "save", "url": url, "ok": True, "username": req.get("username", ""), "pwlen": len(req.get("password", ""))})
        return {"ok": True, "action": "created", "id": ITEMS[-1]["id"]}
    if cmd == "search":
        q = req.get("query", "").strip().lower()
        hits = [i for i in ITEMS if not q or q in i["title"].lower() or q in i["username"].lower()]
        return {"ok": True, "items": [{"id": i["id"], "title": i["title"], "username": i["username"],
                                       "url": (i["urls"] or [None])[0], "kind": i["kind"], "has_totp": bool(i["totp"])} for i in hits]}
    return {"ok": False, "error": "unknown command %s" % cmd}


def serve_conn(conn):
    f = conn.makefile("rwb")
    for raw in f:
        try:
            req = json.loads(raw)
            rep = handle(req)
            rep["rid"] = req.get("rid")
        except Exception as e:  # noqa: BLE001
            rep = {"ok": False, "error": "bad request: %s" % e}
        f.write((json.dumps(rep, ensure_ascii=False) + "\n").encode())
        f.flush()
    conn.close()


def main():
    home = os.environ["HOME"]
    d = os.path.join(home, "Library/Application Support/com.pass100.desktop")
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, "ipc.sock")
    if os.path.exists(path):
        os.remove(path)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.bind(path)
    s.listen(8)
    print("mock desktop listening on", path, flush=True)
    while True:
        conn, _ = s.accept()
        threading.Thread(target=serve_conn, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
