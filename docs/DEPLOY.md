# Deploying whatsapp-bridge on the box

The bridge runs as one Node 24 process on the box. It is a linked device on Eliezer's WhatsApp Business account (`+972 55-259-7578`). Do not start it until stages 0–7 are merged, and do not disconnect WhatsApp Web until the bridge has been stable for a week.

## Layout

- Code: `/home/box/whatsapp-bridge`
- Data: `/home/box/.whatsapp-bridge/` (mode `700`)
  - `config.yaml` copied from `config.example.yaml`
  - `secrets.json` mode `600` (webhook URLs, sender keys, Eliezer's API token)
  - `bridge.db` messages and outbox
  - `shabbat-cache.json` Hebcal cache
  - `accounts/eliezer/auth/` Baileys multi-file auth (mode `700`, files `600`)
  - `accounts/eliezer/qr.png` pairing QR, present only while linking (mode `600`)
  - `media/` downloaded files, removed after 30 days
  - `logs/bridge-YYYY-MM-DD.log` JSON logs, kept 14 days

The service refuses to start if `secrets.json` is not mode `600`. The API listens only on `127.0.0.1`.

## Install

```bash
cd /home/box/whatsapp-bridge
npm ci
npm run build
mkdir -p /home/box/.whatsapp-bridge/accounts/eliezer/auth
chmod 700 /home/box/.whatsapp-bridge
cp config.example.yaml /home/box/.whatsapp-bridge/config.yaml
install -m 600 secrets.example.json /home/box/.whatsapp-bridge/secrets.json
# Meny pastes the real webhook URLs, sender keys, and Eliezer's API token into secrets.json.
```

## Run

There is no systemd. Start a tmux session named `wab`:

```bash
tmux new -s wab -d 'cd /home/box/whatsapp-bridge && WAB_DATA_DIR=/home/box/.whatsapp-bridge ./scripts/run.sh'
```

`scripts/run.sh` takes a lock so a second start does nothing, writes a pid file, and restarts the process if it exits. The first restart waits 5 seconds, then backs off up to 30 seconds. Auth files stay on disk, so a restart does not ask for a new QR.

## Link the account

1. `wab qr` prints the PNG path (`/home/box/.whatsapp-bridge/accounts/eliezer/qr.png`). The file refreshes about every 20 seconds.
2. Eliezer shows that PNG to Meny.
3. On the phone `+972 55-259-7578`: WhatsApp → Settings → Linked devices → Link a device. Scan the PNG.
4. If a QR is awkward, run `wab pair`. It prints an 8-character code while the account is `needs_relink`. On the phone: Link a device → Link with phone number, and enter that code.
5. After the scan the state is `connected`, the PNG is deleted, and Eliezer gets `account.connected`.
6. A code that is not scanned within 5 minutes stops until `wab relink --confirm`.

WhatsApp Web in the browser can stay linked until the bridge has been stable for a week. Then disconnect it. Up to four linked devices are allowed.

## Updates

```bash
cd /home/box/whatsapp-bridge
git pull
npm ci
npm run build
# Restart by stopping the tmux session and starting run.sh again.
# Auth is preserved. Do not delete accounts/eliezer/auth.
```

## Logs

Logs are JSON on `logs/bridge-YYYY-MM-DD.log`. They record ids, chat ids, and statuses. They do not record message text, webhook URLs, or keys.

## Health

`curl -sS --max-time 10 http://127.0.0.1:8787/health` returns 200 when the account is connected and webhooks are succeeding. It returns 503 when the account needs a new link, or when a webhook has been failing for more than an hour.
