import urllib.request, json, time

UA = "Mozilla/5.0"
courses = [
    ("University of New Mexico Golf Courses", 17203, 19694, 75540, 18),
    ("Taos Country Club", 10167, 11672, 41490, 18),
    ("Rainmakers Resort and Club", 10168, 11673, 41494, 18),
]

def check(clubid, courseid, aff, date, holes):
    url = (f"https://www.chronogolf.com/marketplace/clubs/{clubid}/teetimes?date={date}"
           f"&course_id={courseid}&nb_holes={holes}&affiliation_type_ids[]={aff}&affiliation_type_ids[]={aff}")
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            d = json.load(r)
        if isinstance(d, dict) and "error" in d:
            return f"ERROR: {d['error']['message']}", None
        clean = sum(1 for t in d if not t.get("restrictions") and not t.get("out_of_capacity") and not t.get("frozen"))
        restr = set()
        for t in d: restr.update(t.get("restrictions", []))
        return f"total={len(d)} clean={clean}", restr
    except Exception as e:
        return f"EXCEPTION {e}", None

for name, clubid, courseid, aff, holes in courses:
    r1, restr = check(clubid, courseid, aff, "2026-07-14", holes)
    print(f"{name}: {r1}" + (f" | {restr}" if restr else ""))
    time.sleep(0.4)
