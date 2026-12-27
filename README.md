# Tippy Print: point of sale, reconciliation and loss prevention

One rule drives the whole system: **every sale is recorded, every payment is accounted for, and every unit of printing is reconciled against sales or authorised internal use.**

## Try it with demonstration data

Needs Node.js 22 or newer.

```
npm ci
npm run demo
```

Open http://localhost:3000. Logins: `owner`, `manager`, `cashier1`, `cashier2`, `designer`, `operator`. Password for all: `Demo-Print-26`.

Demonstration data lives in its own folder, `data-demo`, and never mixes with real data. Delete that folder to remove all of it. Do not put the demonstration system on the internet.

## Run it on a shop computer (Windows)

Use a Windows 10 or 11 computer that stays on during trading hours, on a UPS.

1. Unzip the files. Sign in to Windows as an administrator and double-click `Install-on-Windows.bat`. Windows may warn that the file is unknown: choose **More info**, then **Run anyway**.
2. Give a folder on a USB drive or a synced cloud folder for the second backup copy. It is refreshed every hour and is not encrypted, so keep it where only the owner can reach it.
3. Enter the setup code it shows and create the owner account.
4. For phones, counter photos and receipt QR codes: double-click `Connect-phones-on-Windows.bat`. It uses a free Tailscale account to give the computer a secure `https://...ts.net` address. The sign-in page is then reachable from the internet, so turn on two-step sign-in for the owner and managers.

**Protect the records.** Staff must use a separate *standard* Windows account, never an administrator one: the records are locked to administrators. Keep the Windows administrator password to the owner, and turn on BitLocker or device encryption if the computer has it.

The system starts with the computer, even before anyone signs in. If it does not start, the installer shows the reason. To update, run the installer from the new files: it saves a backup first and keeps all records. Records are in `C:\ProgramData\TippyPrint`, settings and the audit key in `C:\Program Files\TippyPrint\.env`. Keep a private copy of that key. To remove the system, delete the "Tippy Print" task in Task Scheduler and then those folders.

If the computer is off, nobody can sell, sign in from a phone or check a receipt. If only the internet is down, the shop computer keeps working normally.

## Go live on a server

You need a small Linux server (1 GB memory is a sensible start) with Docker, in a location you are satisfied with for POPIA, and a web address such as `pos.turningpointgrp.co.za` pointing to it. HTTPS is required: phone cameras, offline selling and secure sign-in do not work without it.

1. Copy this folder to the server.
2. `cp .env.example .env`, then set `PUBLIC_URL` to your https address and `AUDIT_KEY` to the output of `openssl rand -hex 32`. Keep a copy of the key away from the server.
3. `echo "DOMAIN=pos.turningpointgrp.co.za" >> .env`
4. `docker compose up -d --build`
5. `docker compose logs app` shows a one-time setup code. Open your address and create the owner account.
6. Follow the "Finish setting up" list on the dashboard: prices, machines, employees, trading hours, two-step sign-in, alerts.

Without Docker: `npm ci --omit=dev && npm start`, behind any HTTPS proxy, with `TRUST_PROXY=1`.

To update: replace the files (keep `.env`), then `docker compose up -d --build`. Take a backup first.

### Before the first trading day

- Prices are loaded in two parts: the counter price list (`server/shop-prices.json`) and the other products of shop.turningpointgrp.co.za as read on 27 December 2026 (`server/shop-catalogue.json`). Where both had the same product, the counter price is used. These files only fill a new, empty system: afterwards, change prices under Products. Website changes must also be made here.
- "From" prices (binding, basic design, X-frame banner) are minimums. A cashier can charge more, but less needs approval. "Custom quotes" have no price, so a cashier needs approval for each one.
- A3 black and white printing still needs a price. Products without a price cannot be sold.
- Do not put this system at shop.turningpointgrp.co.za: your online shop already runs there.
- All seven machines are registered. The two HP LaserJets have one counter for each row staff read on the Usage Page. The colour inkjet (HP Smart Tank 585, up to A4) has one total, and the four AM.CO.ZA machines (DTF, UV-DTF, eco-solvent, sublimation) use metres printed. **Check in the shop where each of these five shows a running total.** If one cannot show it, the owner can switch that counter off under Machines, but then its prints are not checked.
- Add each machine's serial number under Machines. This repository is public, so they are not stored here.
- "Scans sent" counts every page sent from the scanner, including your own. Log internal scans, or switch that counter off.
- DTF and UV-DTF sheets count as a share of the roll by area, for example 0.215 m for an A3. Gaps between prints use extra film, so set a tolerance once you know what is normal. Pocket prints, name stickers and tags, tubs, colour A3 and custom quotes are not linked to a machine: log their metres or pages under Print log. The same goes for prints made as part of a CV or typing job.
- Link each product to every machine that can print it (Products, open a product, "Printed on"). Staff never choose a machine: machines sharing a product are checked together, total used against total sold, and the report still shows what each one printed. A difference therefore points to the group, not to one machine. Some machines count an A3 page as 2. The HP rows count it as 1.
- Machines without a counter, such as DTF printers, usually show metres in the RIP software. Use that running total.
- All tolerances and discount limits start at 0, so every difference is flagged and every discount needs approval. Relax them once you know what is normal.
- Print the customer notice (Settings) for the counter, and the staff guide (`/guide.html`).

### Receipt printer and cash drawer

Receipts print through the browser at 80 mm width. Set the thermal printer as the default printer with no margins. Most drawers plug into the receipt printer and can be opened by its driver on each print. Test this with your own hardware.

### Alerts

- **Email:** fill in the `SMTP_` values in `.env`, restart, then set the address in Settings.
- **WhatsApp:** needs a Meta WhatsApp Cloud API account and an approved message template with one text variable.
- Alerts always appear in the app, whether or not these are set up.

## Backups

The server saves a checked copy of the database every day in `/data/backups` and keeps 30. That does not protect you if the server itself is lost, so copy the **whole `/data` folder** (it also holds photos and artwork) to another place every day, encrypted, for example with `restic`.

To restore: stop the app, copy a backup over `/data/tippy.db`, delete `tippy.db-wal` and `tippy.db-shm`, and start again. Practise this once before you go live.

Commands on the server (prefix with `docker compose exec app` when using Docker):

| Command | Purpose |
|---|---|
| `npm run backup` | Backup now, with an integrity check |
| `npm run verify-audit` | Check that the audit trail was not altered |
| `npm run reset-password -- owner` | Emergency password reset, recorded in the audit trail |
| `npm test` | Run the automated tests (on a development machine) |

## How the figures work

- **Unaccounted prints** = closing counter − opening counter − pages sold − job printing logged − approved test, damaged and internal prints. Cancelled sales do not count as sold.
- **Closing readings** are typed, or sent as a photo from which a manager enters the number. The day cannot be locked, and that machine is not compared, until the number is in. To demand both for every machine, turn on "Require a photo and a typed number" under Settings, Controls.
- **Opening readings** are the previous closing readings, with the same photos. Prints made while the shop is closed therefore count in the next day, and correcting a closing reading corrects the next opening too. To read the machines at opening as well and get a separate after-hours alert (opening − previous closing), turn off "Use the closing readings as the next opening" under Settings, Controls.
- **Estimated value** uses the value set on the counter, else the day's average selling price, else the average list price.
- **Expected cash** = float + cash taken − cash refunds + cash added − approved expenses − cash banked.
- **Revenue** counts a sale on the day it was made, and a job on the day the customer confirmed the order, whether or not it is paid yet. Refunds count on the day they are given, so approved days never change.
- **Gross profit** is revenue without VAT, less recorded material cost. It is an estimate: products without material rules show no cost.
- Prices are treated as VAT-inclusive. No VAT appears until you mark the business as registered.

## How it is protected

- One login per person, passwords stored with scrypt, lockout after failed attempts, optional two-step sign-in, automatic sign-out. Till staff can be signed in on one device at a time.
- Roles are enforced on the server, not only hidden on the screen.
- The database itself refuses to delete or change completed sales, payments, readings and approved reports, even if the application has a bug.
- The audit trail is a signed chain. Changing or removing an entry breaks it, and the check shows where.
- Nobody except the owner can approve their own request. A manager cannot close an alert about themselves.
- Cashiers count cash before seeing what is expected.
- Card numbers are never captured or stored, only the slip reference.

**Limits to know about.** Someone with full control of the server and the audit key could still rewrite history, so keep server access to the owner and turn on email alerts: each closing email carries an audit seal that can be compared later. The system detects missing prints; it cannot say who made them. Services done without a machine, such as typing or design, leave no counter to check.

## Structure

`server/` business rules and API (Node.js, Express, SQLite). `public/` screens (no build step). `scripts/` maintenance. `test/` automated tests. Records carry a branch number throughout, ready for more branches; the screens currently serve one branch.

| Not built or not connected | Why, and what it needs |
|---|---|
| Direct printer counter reading | Depends on exact makes and models. Readings use photos, which the manager compares by eye. Automatic text recognition runs as well, but it could not read any of four real photos of the HP screens. |
| Yoco card machine link | Yoco's in-person link is a mobile SDK that needs an approved key. The daily batch total is reconciled instead. The owner can also require the slip reference on every card sale (Settings, Controls). |
| Online shop, accounting, loyalty, commission, purchase orders, second-branch screens | Later phases. |
