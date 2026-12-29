# Third-party: DB-IP Lite City

Luna bakes the DB-IP IP to City Lite database into the OS image at
`/usr/share/luna/geoip/city.mmdb` (with a copy of the attribution at
`/usr/share/luna/geoip/ATTRIBUTION.txt`). `lunad` reads it locally; there is
no runtime download or third-party lookup service.

- Database: DB-IP IP to City Lite, monthly snapshot `2026-12`
- Source: <https://download.db-ip.com/free/dbip-city-lite-2026-12.mmdb.gz>
  (SHA-256 `9d04994aff5295a26485012de9ef78510b62d2855f23b770f6934235afc12ae4`,
  pinned in `os/lib/dbip-bake.sh`)
- Attribution: IP Geolocation by DB-IP (<https://db-ip.com>)
- Licence: Creative Commons Attribution 4.0 International (CC BY 4.0),
  <https://creativecommons.org/licenses/by/4.0/>
- Changes: none; Luna ships the decompressed database unmodified

## How Luna uses it

The daemon resolves a coarse city-level location from the trusted client IP
when it writes a device activity log entry, using the Rust `maxminddb` reader.
It runs entirely inside `lunad`: private, loopback, and link-local addresses
show as "your home network", an unmatched address shows as "an unknown
location", and the full IP stays in the diagnostics table. When Luna Connect
has cached this Luna's WAN address, a request from that same address also
reads as "your home network"; the lookup itself never makes a network call
and never depends on Cloudflare or Luna Connect.

## Attribution and redistribution

The database is distributed under CC BY 4.0. Keep this notice, the
`ATTRIBUTION.txt` file in `/usr/share/luna/geoip`, and the licence link with
any Luna OS image or other distribution that includes `city.mmdb`, and
indicate if the data was modified. When updating the monthly snapshot, replace
`DBIP_VERSION` and `DBIP_SHA256` in
`os/lib/dbip-bake.sh` together, and update the snapshot and checksum above.
