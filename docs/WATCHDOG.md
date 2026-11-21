# Watchdog on HaMehandes

Approved by Meny on 2026-11-21. The box has no systemd and no cron. A routine on HaMehandes (המהנדס) checks the bridge and starts it if it is down. HaMehandes creates the routine after deployment. This repository does not create the routine.

## Check

Every 30 minutes, on the box:

```bash
curl -sS --max-time 10 -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/health
```

The check passes only on HTTP 200. `needs_relink`, a webhook that has been failing for more than an hour, a refused connection, and a timeout are failures.

## When the check fails

Start the bridge if it is not already running:

```bash
cd /home/box/whatsapp-bridge && WAB_DATA_DIR=/home/box/.whatsapp-bridge ./scripts/run.sh
```

`scripts/run.sh` holds a lock. If the service is already up, a second start prints `whatsapp-bridge is already running` and exits 0. That covers a box restart: the next 30-minute check starts the process again. Auth stays on disk, so this does not ask for a new QR.

## After repeated failure

If the health check still fails after the start (the process comes up and is immediately `needs_relink`, or it does not stay up), HaMehandes tells Meny. The message goes through Eliezer (אליעזר) or HaMehandes. It should say that the bridge is down and whether `/health` returned 503 or nothing. It should not include webhook URLs, keys, or message text.

## What this routine does not do

- It does not scan a QR code. Meny does that from the account phone.
- It does not edit `secrets.json`.
- It does not run inside this repository's CI.
