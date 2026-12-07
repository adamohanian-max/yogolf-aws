import urllib.request, json, time

UA = "Mozilla/5.0"
courses = [
    ("Steel Canyon Golf Club", 18608, 22228, 99799, 18),
    ("City Club Marietta", 4718, 5570, 19694, 18),
    ("Woodmont Golf & Country Club", 5004, 5888, 20838, 18),
    ("The Club at Shoal Creek", 18878, 22942, 109269, 18),
    ("The Chimneys Golf Course", 18820, 22745, 106398, 18),
    ("Traditions Golf and Country Club", 18852, 22846, 107922, 18),
    ("Lane Creek Golf Club", 4838, 5699, 20174, 18),
    ("Butternut Creek Golf Course", 4687, 5528, 19570, 18),
    ("Spring Lakes Golf Club", 4933, 5804, 150291, 18),
    ("Apple Mountain Golf Club", 4645, 5474, 153125, 18),
    ("Cateechee Golf Club", 4700, 5546, 19622, 18),
    ("Cider Ridge Golf Club", 1829, 2104, 8138, 18),
    ("Twin Bridges Golf Club", 1976, 2278, 8726, 18),
    ("The Meadows Golf Course (AL)", 18613, 22274, 100002, 18),
    ("The Silos Golf Club", 1974, 28251, 8718, 18),
    ("Sunset Landing Golf Course", 1960, 2262, 8662, 18),
    ("Golf Central Golf Club", 19451, 27142, 133740, 9),
    ("Valleybrook Golf & Country Club", 13391, 15335, 139987, 18),
    ("The Course at Sewanee", 19858, 28267, 153550, 9),
    ("Concord Park Par 3 Golf Course", 19606, 27677, 142444, 9),
    ("Bent Creek Golf Resort", 13156, 15080, 53446, 18),
    ("The Club at Brookstone", 18799, 22646, 104668, 18),
    ("Smithfields Country Club", 12982, 14884, 133981, 18),
    ("Ware Shoals Golf Course", 13043, 14952, 52994, 9),
    ("Grand Harbor Golf & Yacht Club", 18703, 22446, 128133, 18),
    ("Midland Valley Golf Club", 19353, 26782, 128623, 18),
    ("Smoky Mountain Country Club", 9387, 10800, 38370, 18),
    ("Sequoyah National Golf Club", 18242, 22149, 87350, 18),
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
        free = sum(1 for t in d if not t.get("restrictions"))
        restr = set()
        for t in d: restr.update(t.get("restrictions", []))
        return f"total={len(d)} unrestricted={free}", restr
    except Exception as e:
        return f"EXCEPTION {e}", None

for name, clubid, courseid, aff, holes in courses:
    r1, restr = check(clubid, courseid, aff, "2026-07-10", holes)
    print(f"{name}: {r1}" + (f" | {restr}" if restr else ""))
    time.sleep(0.4)
