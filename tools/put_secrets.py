import base64, json, os, sys, urllib.request

REPO = "desstg/XLerp"

def token():
    p = os.path.expanduser(r"~/.git-credentials")
    line = open(p, encoding="utf-8").read().strip().splitlines()[0]
    cred = line.split("//", 1)[1].split("@")[0]
    return cred.split(":", 1)[1]

TOK = token()
H = {
    "Authorization": "token " + TOK,
    "User-Agent": "dsh",
    "Accept": "application/vnd.github+json",
}

def api(url, method="GET", body=None, ctype="application/json"):
    data = None
    if body is not None:
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method, headers={**H, "Content-Type": ctype})
    with urllib.request.urlopen(req) as r:
        raw = r.read()
    return json.loads(raw) if raw else {}

from nacl import encoding, public

pk = api(f"https://api.github.com/repos/{REPO}/actions/secrets/public-key")
key_id = pk["key_id"]
pub = public.PublicKey(pk["key"].encode(), encoding.Base64Encoder())

def put_secret(name, value_bytes):
    sealed = public.SealedBox(pub).encrypt(value_bytes)
    payload = {
        "encrypted_value": base64.b64encode(sealed).decode(),
        "key_id": key_id,
    }
    api(f"https://api.github.com/repos/{REPO}/actions/secrets/{name}", "PUT", payload)
    print(f"  [OK] {name}")

print("上传签名证书到 GitHub Secrets:")
put_secret("ANDROID_KEYSTORE_B64", open(os.environ["TEMP"] + r"\ks.b64", "rb").read().strip())
put_secret("ANDROID_KEYSTORE_PROPS_B64", open(os.environ["TEMP"] + r"\pp.b64", "rb").read().strip())

print("\n验证:")
s = api(f"https://api.github.com/repos/{REPO}/actions/secrets")
for x in s["secrets"]:
    print(f"  {x['name']:<28} updated {x['updated_at']}")
