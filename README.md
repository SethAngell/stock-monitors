# Stock monitors

One folder and one workflow per product. They share the same two Pushover secrets.

| Monitor | Code | Workflow |
| --- | --- | --- |
| UniFi Express 7 | `ux7/` | `.github/workflows/ux7-monitor.yml` |

## Setup

1. Add two Actions secrets: `PUSHOVER_TOKEN` (your application's API token) and `PUSHOVER_USER` (your user key).
2. Make the repo public, so runs are free. See "Public or private" below.
3. On the Actions tab, open **ux7-monitor** and press **Run workflow**. That sends a test push.

The test push should read `2-pack: SoldOut, Single unit: SoldOut` while both are sold out. If it says the store check failed, the run's log has the reason.

## ux7-monitor

Checks Ubiquiti's US store every 5 minutes from 7 AM to 11 PM Eastern. Sends a Pushover alert when the UniFi Express 7 2-pack or single unit comes back in stock.

- **Alerts:** one high-priority push per restock, and another if it sells out and comes back.
- **Two singles:** the page gives no stock count that this script can rely on, so it alerts when the single is available at all.
- **Store unreadable:** after 3 failed checks in a row it sends one push, turns that run red, and repeats daily until fixed. It never treats an unreadable page as sold out.
- **State:** `ux7/state.json` is committed when something changes, and at least every 30 days, so GitHub doesn't switch off the schedule after 60 idle days.
- **Late schedules:** GitHub can start scheduled runs late or drop them. On a public repo each run therefore keeps checking for 50 minutes while the next one waits its turn. Queued runs that get replaced show as cancelled, which is normal.
- **`WATCH_MINUTES`** (repository variable, optional): how long one run keeps checking. Keep it under 60. Default is 50 on a public repo and 0 (one check per run) on a private one.

To stop it: `gh workflow disable ux7-monitor.yml`, or the menu on its page in the Actions tab.

## Public or private

- **Private:** one check per run is still about 5,800 billed minutes a month. Changing `runs-on` to `ubuntu-slim` makes that about $12 at $0.002 a minute.
- **GitHub's terms:** they limit GitHub-hosted runners to work on the repository's software project, so a personal stock check is outside a strict reading. Running it on your own machine avoids that.

## Without GitHub

The script runs on any machine with Node 22.18 or later:

```cron
*/5 * * * * cd ~/stock-monitors/ux7 && PUSHOVER_TOKEN=... PUSHOVER_USER=... node check-stock.ts
```

Tests: `node --test`
