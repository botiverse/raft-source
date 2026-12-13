# Regenerates geoip-city-synthetic.mmdb (geoIp.test.ts): a synthetic GeoLite2-City-shaped
# database over documentation ranges only, no MaxMind data.
# python3 -m venv v && v/bin/pip install mmdb-writer netaddr && v/bin/python -I geoip-city-synthetic.py geoip-city-synthetic.mmdb
import sys
from mmdb_writer import MMDBWriter
from netaddr import IPSet
w = MMDBWriter(ip_version=6, ipv4_compatible=True, database_type="GeoLite2-City", languages=["en"], description="Synthetic test fixture (documentation ranges only), not MaxMind data")
w.insert_network(IPSet(["198.51.100.20/32"]), {"country": {"iso_code": "CA", "names": {"en": "Canada"}}, "subdivisions": [{"iso_code": "QC", "names": {"en": "Quebec"}}], "city": {"names": {"en": "Montréal"}}})
w.insert_network(IPSet(["2001:db8::/32"]), {"country": {"iso_code": "CN", "names": {"en": "China"}}, "subdivisions": [{"iso_code": "SH", "names": {"en": "Shanghai"}}], "city": {"names": {"en": "Shanghai"}}})
w.to_db_file(sys.argv[1])
