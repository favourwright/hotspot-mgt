# Maintenance mode

`npm run maintenance -- on|off|status` (`scripts/maintenance.sh`). While on,
nginx answers every request to `ogawifi.online` and its subdomains with
`index.html` here and a `503` with `Retry-After: 600`. The app keeps running
behind it, reachable from the VPS itself on `127.0.0.1:3000`, which is how a
new build is checked before anyone else sees it.

What it does and does not stop:

- **Routers keep working.** A connected customer stays online and an existing
  code still logs in: the router checks those itself. Buying, signing in and
  every dashboard pause.
- **Knomad Pay webhooks** get the `503` and are retried by the gateway.
  `payment-reconcile` asks the gateway directly afterwards, so nothing paid
  during the window is lost.
- **cron-job.org** calls get the `503` too; the jobs run at their next tick.
- **The app's own 503s are untouched.** nginx replaces only the 503 it returns
  itself (`proxy_intercept_errors` is off).

On and off create and delete `/var/www/hotspot-maintenance/ON`: no reload, so
they are instant and safe to repeat. `install` is the only step that touches
nginx's configuration: it copies the page and `hotspot-maintenance.conf` into
place, adds one `include` line to `/etc/nginx/sites-available/hotspot-mgt-ssl`
(backed up first), and reloads only if `nginx -t` passes. Run it again after
changing either file here.

The page is self-contained (no fonts, images or scripts from elsewhere),
because behind a hotspot's paywall nothing else is reachable.
