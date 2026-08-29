#!/usr/bin/env python3
"""Decode WhatsApp Web (Firefox IndexedDB) message store into per-contact
text transcripts + a media manifest. Offline, read-only against a snapshot.

Message values are snappy-compressed Firefox structured-clone blobs; decoded
with dfindexeddb. Grouping is by an explicit alias set per contact because
WhatsApp addresses the same person under both a phone JID and a @lid.
"""
import sqlite3, io, snappy, json, os, sys, datetime
from collections import defaultdict
from dfindexeddb.indexeddb.firefox import gecko

# Snapshot of the LIVE Firefox WhatsApp Web `model` IndexedDB, taken read only:
#   cp -a ~/snap/firefox/common/.mozilla/firefox/<profile>/storage/default/\
#       https+++web.whatsapp.com/idb/2181795718meogdaerlo-ts.sqlite <snap>
# Pass the snapshot path as argv[1]; Firefox itself is never touched.
SNAP = sys.argv[1] if len(sys.argv) > 1 else "/tmp/wa/model_live.sqlite"
OUT  = "/mnt/projects/dev/whatsapp-bridge/out/2026-08-20"

# alias set per person (phone JID + @lid), from the contact store
CONTACTS = {
    "Brook":      {"17867021019@c.us", "17867021019@s.whatsapp.net", "132315074269409@lid"},
    "Gio Molina": {"19544946315@c.us", "19544946315@s.whatsapp.net", "81844963942434@lid"},
}

def isU(x): return x is None or type(x).__name__ == "Undefined"
def g(v, k, d=None):
    x = v.get(k); return d if isU(x) else x
def jid(o):
    if isinstance(o, dict): return o.get("_serialized") or f"{o.get('user')}@{o.get('server')}"
    return None if isU(o) else str(o)

def decode_all(db):
    c = sqlite3.connect(db); c.text_factory = bytes
    for (b,) in c.execute("SELECT data FROM object_data WHERE object_store_id="
                          "(SELECT id FROM object_store WHERE name='message')"):
        try:
            yield gecko.JSStructuredCloneDecoder.FromStream(io.BytesIO(snappy.decompress(b)))
        except Exception:
            continue

def which_contact(v):
    frm, to = jid(g(v, "from")), jid(g(v, "to"))
    for name, aliases in CONTACTS.items():
        if frm in aliases or to in aliases:
            return name
    return None

def fmt_ts(t):
    if isU(t) or t is None: return "????-??-?? ??:??"
    try: return datetime.datetime.utcfromtimestamp(int(t)).strftime("%Y-%m-%d %H:%M:%S")
    except Exception: return str(t)

MEDIA_TYPES = {"image","video","audio","ptt","document","sticker"}

def render(v, me_label, other_label):
    mid = str(g(v, "id", ""))
    from_me = mid.startswith("true_")
    who = me_label if from_me else (g(v, "notifyName") or other_label)
    typ = g(v, "type", "chat")
    body = g(v, "body"); caption = g(v, "caption")
    line = f"[{fmt_ts(g(v,'t'))}] {who}: "
    if typ in ("chat",) and body:
        line += str(body)
    elif typ in MEDIA_TYPES:
        fn = g(v, "filename") or f"{typ}"
        extra = f' "{caption or body}"' if (caption or body) else ""
        line += f"<{typ}: {fn}>{extra}"
    elif typ == "location":
        line += f"<location {g(v,'lat')},{g(v,'lng')}>"
    elif typ == "vcard":
        line += f"<contact card: {body or g(v,'vcardFormattedName')}>"
    elif body:
        line += f"<{typ}> {body}"
    else:
        line += f"<{typ}>"
    return from_me, line

def media_descriptor(v, contact):
    typ = g(v, "type")
    if typ not in MEDIA_TYPES: return None
    dp = g(v, "directPath"); mk = g(v, "mediaKey")
    if not dp or not mk: return None
    return {
        "contact": contact, "id": str(g(v, "id")), "t": g(v, "t"), "type": typ,
        "directPath": dp, "mediaKey": mk, "mimetype": g(v, "mimetype"),
        "filehash": g(v, "filehash"), "encFilehash": g(v, "encFilehash"),
        "size": g(v, "size"), "filename": g(v, "filename"),
        "width": g(v, "width"), "height": g(v, "height"),
        "isViewOnce": g(v, "isViewOnce"), "pageCount": g(v, "pageCount"),
        "mediaKeyTimestamp": g(v, "mediaKeyTimestamp"),
    }

def main():
    os.makedirs(OUT, exist_ok=True)
    buckets = defaultdict(list); media = []
    n = 0
    for v in decode_all(SNAP):
        if not isinstance(v, dict): continue
        c = which_contact(v)
        if not c: continue
        n += 1
        buckets[c].append(v)
        md = media_descriptor(v, c)
        if md: media.append(md)
    print(f"matched {n} messages across {len(buckets)} contacts")
    for name, msgs in buckets.items():
        msgs.sort(key=lambda v: (0 if isU(g(v,'t')) else int(g(v,'t'))))
        slug = name.lower().split()[0]
        d = os.path.join(OUT, slug); os.makedirs(os.path.join(d, "attachments"), exist_ok=True)
        with open(os.path.join(d, "chat.txt"), "w") as f:
            f.write(f"# WhatsApp transcript with {name}\n# {len(msgs)} messages\n\n")
            for v in msgs:
                _, line = render(v, "Me", name)
                f.write(line + "\n")
        print(f"  {name}: {len(msgs)} msgs -> {slug}/chat.txt")
    with open(os.path.join(OUT, "media_manifest.json"), "w") as f:
        json.dump(media, f, indent=2, default=str)
    print(f"media manifest: {len(media)} attachments -> media_manifest.json")

if __name__ == "__main__":
    main()
