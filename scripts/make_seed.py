"""Generate seed.sql: item list, locations, people, settings, initial van state and the 2027 fair schedule.

Usage: python3 scripts/make_seed.py data/fairs_2027.csv > seed.sql
Weights are rough estimates: edit them in the app (Admin > Items).
"""
import csv
import json
import re
import sys

YEAR = 2027
NULL = None


def q(v):
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, (int, float)):
        return repr(v)
    return "'" + str(v).replace("'", "''") + "'"


def insert(table, rows):
    out = []
    for r in rows:
        cols = ", ".join(r.keys())
        vals = ", ".join(q(v) for v in r.values())
        out.append(f"INSERT INTO {table} ({cols}) VALUES ({vals});")
    return out


# ---------------------------------------------------------------- locations
locations = [
    dict(id="brainlog", name="Brainlog", kind="holder", country="BE", sort=1),
    dict(id="daniel", name="Daniel's garage", kind="holder", country="DE", sort=2),
    dict(id="kara", name="Kara's garage", kind="holder", country="BE", sort=3),
    dict(id="julia", name="Julia (buffer)", kind="holder", country="BE", sort=4),
    dict(id="mark", name="Mark (UK)", kind="holder", country="UK", sort=5),
    dict(id="brussels", name="Brussels office", kind="destination", country="BE", sort=6),
    dict(id="big-de", name="Big Van DE", kind="van", country="DE", home_holder_id="daniel", payload_kg=950, bikes=0, sort=10),
    dict(id="small-be", name="Small Van BE", kind="van", country="BE", home_holder_id="kara", payload_kg=None, bikes=0, sort=11),
    dict(id="uk", name="New Van UK", kind="van", country="UK", home_holder_id="mark", payload_kg=None, bikes=0, sort=12),
]

people = [
    dict(id="daniel", name="Daniel", role="rep", location_id="daniel", van_id="big-de", notify=0, sort=1),
    dict(id="kara", name="Kara", role="rep", location_id="kara", van_id="small-be", notify=0, sort=2),
    dict(id="stuart", name="Stuart", role="rep", location_id=None, van_id=None, notify=0, sort=3),
    dict(id="mark", name="Mark", role="rep", location_id="mark", van_id="uk", notify=0, sort=4),
    dict(id="julia", name="Julia", role="ops", location_id="julia", van_id=None, notify=1, sort=5),
    dict(id="alix", name="Alix", role="admin", location_id=None, van_id=None, notify=1, sort=6),
]

# ---------------------------------------------------------------- items
# (id, name, category, type, contact, by_language, unit, box_size, min_default, overrides, usage, weight_kg, tracked, note)
I = []


def item(id, name, cat, typ, contact, min_default=None, by_lang=False, unit="pcs", box=None,
         overrides=None, usage=None, weight=0, tracked=True, note=None, odoo=None, factor=1, pack=1, odoo_unit=None):
    I.append(dict(id=id, name=name, category=cat, type=typ, contact=contact, by_language=by_lang,
                  unit=unit, box_size=box, min_default=min_default,
                  min_overrides=json.dumps(overrides or {}), usage_per_fair=usage,
                  weight_kg=weight, tracked=tracked, note=note, auto_order=bool(odoo),
                  odoo_products=json.dumps(odoo or {}), odoo_factor=factor, odoo_pack=pack, odoo_unit=odoo_unit,
                  sort=len(I) + 1))


# 1. Bikes & Technical (Supply)
B, S = "bikes", "Supply"
item("display-bikes", "Display bikes", B, "kit", S, 1, note="Bike weight is counted per bike in van settings")
item("test-bikes", "Test bikes", B, "kit", S, 1, note="Bike weight is counted per bike in van settings")
item("spare-batteries", "Ahooga MAX spare batteries with keys", B, "kit", S, 3, weight=2.5,
     note="Keys stored in Ahooga TravelBag")
item("chargers", "Chargers", B, "kit", S, 3, weight=0.8)
item("accessories", "Accessories (carrying handle, Hebie kickstand, extender battery, transport bag, rear rack)",
     B, "kit", S, 1, weight=8)
item("vincita-bag", "Vincita bag", B, "kit", S, 1, weight=2)
item("transport-boxes", "Transport boxes", B, "kit", S, 1, overrides={"big-de": 2}, weight=6,
     note="Big Van DE needs 2")
item("bike-stands", "Bike stands", B, "kit", S, 4, weight=3)
item("cable-lock", "Cable lock with U-lock", B, "kit", S, 1, weight=2)
item("tool-kit", "Tool kit (multitool, pump, torque wrench)", B, "kit", S, 1, weight=4)
item("inner-tubes", "Spare inner tubes", B, "consumable", S, None, weight=0.15)
item("cleaning-kit", "Cleaning kit (cloths, spray)", B, "consumable", S, None, weight=0.5)

# 2. Stand & Branding (Marketing / Alix)
M, A = "stand", "Alix"
item("podiums", "Podiums", M, "kit", A, 3, weight=15)
item("tv", "TV", M, "kit", A, 1, weight=15)
item("usb-videos", "USB stick with videos", M, "kit", A, 1, weight=0)
item("extension-cables", "Extension cables and adapter", M, "kit", A, 1, weight=3)
item("pos", "Custom colour POS", M, "kit", A, 1, weight=5)
item("table", "Table/desk", M, "kit", A, 1, weight=15)
item("rollups", "Roll-ups", M, "kit", A, 3, weight=4, note="Max 3 per van")
item("light-boxes", "Light boxes", M, "kit", A, 1, weight=10)
item("brochure-stands", "Brochure stands", M, "kit", A, 1, weight=5)

# 3. Marketing & Sales (Julia, price lists Mass)
K, J = "marketing", "Julia"
item("tents", "Tents", K, "kit", J, 2, weight=15)
item("flyers", "Flyers/vouchers (QR lead capture)", K, "consumable", J, 50, weight=0.005)
item("brochures", "Brochures", K, "consumable", J, 2, by_lang=True, unit="box", box=100, usage=3, weight=5,
     note="Min 2 boxes per language in the van. ~300 per fair. Box size unclear (~75-150): edit when known",
     odoo={"EN": 7261, "DE": 7262, "FR": 7263, "NL": 7264}, factor=round(100 / 12, 4), odoo_unit="dozens")
item("catalogues", "Catalogues", K, "consumable", J, None, by_lang=True, weight=0.3)
item("magazines", "Magazines", K, "consumable", J, 50, by_lang=True, weight=0.1,
     note="Uncertain, may be discontinued")
item("business-cards", "Business cards", K, "consumable", J, None, tracked=False,
     note="Managed personally per employee")
item("price-lists", "Dealer price lists", K, "consumable", "Mass", None, weight=0.02, note="Quantity TBD")
item("order-forms", "Order forms (paper backup)", K, "consumable", "Mass", None, weight=0.01, note="Quantity TBD")
item("tote-bags", "Tote bags", K, "consumable", J, 50, usage=50, weight=0.06, note="About 1 per 3 brochures",
     odoo={"": 6400}, odoo_unit="units")
item("stickers-holo", "Holographic stickers", K, "consumable", J, None, weight=0.002, odoo={"": 7251}, odoo_unit="units")
item("sticker-sheets", "Sticker sheets", K, "consumable", J, None, weight=0.01, odoo={"": 7253}, odoo_unit="units")
item("beers", "Ahooga beers", K, "consumable", J, 48, usage=48, weight=0.55,
     note="2 trays of 24. Only for qualified leads", odoo={"": 7604}, factor=round(1 / 6, 6), odoo_unit="6-packs")
item("voucher-stamp", "Voucher stamp", K, "kit", J, 1, weight=0.2)
item("coffee-cups", "Coffee cups", K, "consumable", J, 0, overrides={"big-de": None}, weight=0.005,
     note="Big Van DE only (coffee machine)")
item("coffee-capsules", "Coffee capsules (incl. decaf)", K, "consumable", J, 0, overrides={"big-de": None},
     weight=0.006, note="Big Van DE only (coffee machine)")

# 4. Stand Tools & Consumables (Julia, buy locally)
T = "tools"
for iid, nm in [("gaffer-tape", "Gaffer tape"), ("zip-ties-black", "Zip ties (black)"),
                ("zip-ties-clear", "Zip ties (transparent)"), ("scissors", "Scissors/cutter"),
                ("markers", "Marker pens"), ("paper-towels", "Paper towels")]:
    item(iid, nm, T, "consumable", J, 1, weight=0.3, note="Can be bought locally")

# ---------------------------------------------------------------- initial van state
NOW = "2026-12-02T12:00:00Z"
van_kit = [
    dict(van_id="small-be", item_id="vincita-bag", status="packed", count=1, updated_at=NOW, updated_by="seed"),
    dict(van_id="small-be", item_id="transport-boxes", status="packed", count=1, updated_at=NOW,
         updated_by="seed", note="Unbranded sample"),
]
stock = []
for van in ("small-be", "uk"):
    for iid in ("gaffer-tape", "zip-ties-black", "zip-ties-clear", "scissors", "markers", "paper-towels"):
        stock.append(dict(location_id=van, item_id=iid, lang="", qty=1, updated_at=NOW))

# ---------------------------------------------------------------- fairs
LANGS = {"DE": ["DE"], "AT": ["DE"], "BE": ["FR", "NL"], "NL": ["NL"], "UK": ["EN"], "SE": ["EN"],
         "FR": ["FR"], "CH": ["DE"]}


def parse_dates(s):
    parts = re.split(r"\s*[–-]\s*", s.strip())
    def d(p):
        dd, mm = p.split("/")[:2]
        return f"{YEAR}-{int(mm):02d}-{int(dd):02d}"
    start = d(parts[0])
    end = d(parts[1]) if len(parts) > 1 else start
    return start, end


def slug(s):
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")[:40]


fairs, seen = [], set()
with open(sys.argv[1], encoding="utf-8-sig") as f:
    rows = list(csv.reader(f))[1:]
for r in rows:
    name, country, dates, van = r[0].strip(), r[1].strip().upper(), r[2], r[5].strip().lower()
    if not name or not dates:
        continue
    start, end = parse_dates(dates)
    van_id = "big-de" if van == "big" else ("uk" if country == "UK" else "small-be")
    fid = slug(name) + "-" + start[5:]
    if fid in seen:
        continue
    seen.add(fid)
    fairs.append(dict(id=fid, name=name, start_date=start, end_date=end, city=None, country=country,
                      languages=json.dumps(LANGS.get(country, ["EN"])), van_id=van_id, status="planned"))

settings = [dict(key=k, value=v) for k, v in {
    "horizon_days": "30", "urgent_days": "7", "stock_check_days": "14", "bike_weight_kg": "20",
    "weight_warn_pct": "90", "weekly_digest": "1",
    "odoo_source_location_id": "60", "odoo_picking_type_id": "", "odoo_parent_partner_id": "",
    "replacement_notify": "julia", "restock_notify": "julia",
}.items()]

out = ["-- generated by scripts/make_seed.py"]
for t, rows_ in [("locations", locations), ("people", people), ("items", I), ("van_kit", van_kit),
                 ("stock", stock), ("fairs", fairs), ("settings", settings)]:
    out += insert(t, rows_)
print("\n".join(out))
print(f"-- {len(I)} items, {len(fairs)} fairs", file=sys.stderr)
