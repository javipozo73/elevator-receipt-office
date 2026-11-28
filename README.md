# Elevator Receipt Office

A very official receipt for pressing a fictional elevator button. Pick a floor, approve the paperwork, then wait for the stamping office to issue a receipt.

## Run locally

Use Node.js 22 or newer and the Inngest CLI.

1. Run `npm install` in this directory.
2. Run `INNGEST_DEV=1 npm start`.
3. In another terminal run `inngest dev --host 127.0.0.1 --no-discovery -u http://127.0.0.1:3021/api/inngest`.
4. Open `http://127.0.0.1:3021`. If the function has not synced, run `curl -X PUT http://127.0.0.1:3021/api/inngest`.
5. Press a button and approve the request. Wait for a receipt, or request withdrawal during the ceremonial delay.

The demo keeps the last five minutes of requests in the web process and caps them at 25. Use one process for the demo. Restarting it clears the receipt status page. The demo sends fictional events and does not operate an elevator or send external notifications.

## Public deployment

For a reproducible build, use pnpm 11 with `pnpm install --frozen-lockfile`.

Run one Node.js instance. Set the host to `0.0.0.0` with `BIND_HOST` and let the platform supply `PORT` if it does so. Use `/healthz` as the health-check path.

Configure `INNGEST_SIGNING_KEY` and `INNGEST_EVENT_KEY` as private environment variables in the hosting dashboard. Leave `INNGEST_DEV` unset. Sync the deployed HTTPS URL ending in `/api/inngest` from your Inngest Cloud environment. The home page at `/` is the judges’ preview URL.
