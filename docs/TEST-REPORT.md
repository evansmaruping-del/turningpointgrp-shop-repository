# Testing and security verification

Run with `npm test`. The tests start the real server with an empty database and act as an owner, manager, two cashiers, a designer and an operator.

| Area | What is proved |
|---|---|
| Access | Each role is refused other roles' functions; own recent transactions only for cashiers; assigned jobs only for designers, without prices |
| Sign-in | Setup code, forced password change, lockout, two-step codes cannot be reused, removed staff lose access at once |
| Sales | Server-side prices, quantity prices, mixed payment, sending twice records once (also in parallel), invalid quantities and payments refused |
| Discounts | Refused and flagged without approval; an approval fits one exact cart, once; no self-approval |
| Refunds and cancellations | Approval only; original stays; cannot exceed what was paid; past days unchanged |
| Tamper resistance | 15 direct attempts to delete or edit database records are refused; an altered audit entry is found |
| Fast selling | In Chromium: product, number pad, one-tap cash and card, change shown, discount approval, split payment, offline sale and phone layout |
| Machines | Several machines checked together without staff choosing one; exact unaccounted units, percentage and value; closing readings carried to the next opening, including overnight prints and corrections; separate after-hours alert when that setting is off; a number or a photo is enough, photo-only readings wait for a manager, both can be demanded; reused photo; corrections keep the original |
| Cash | Expected cash from every kind of movement; shortage alert; card batch check; approved report locked |
| Jobs | Full workflow; deposit, artwork approval, card scan and payment before release |
| Offline | Late, other-employee and price-difference sales recorded once and flagged |
| Privacy | Public receipt shows no personal details; POPIA removal; no customer details in the audit trail |
| Output | All 12 reports on screen, PDF and Excel; dashboard, sales and employee totals agree |

Also checked by hand in Chromium: selling, change, selling offline with a page reload and automatic sync, on-screen approval, receipt and job card printing, and phone layouts at 390 px. The Docker image was built and run: the server starts, a backup is written, data survives a restart, and the same tests pass inside it. The Docker Compose file was checked for errors, but its HTTPS part needs your real web address and has not been run. The Windows installer runs on a GitHub Windows machine after every change: automated tests, installation, access from that computer only, records unreadable by a standard Windows user, restart after a crash, and an update that keeps the records. Not tested: a real shop PC with Windows 10 or 11, starting after a reboot, the phone connection (Tailscale), and Mac.

**HP machines, tested with real photos of their Usage Pages:** first-time setup, all eight opening readings and shared photos work. The automatic number check failed on all four photos (screen stripes and low resolution), also after trial clean-up of the images, so those readings show "Check by eye" and the manager must compare them. The machines themselves are not connected to the system.

**Not tested, because the hardware or accounts were not available:** a physical receipt printer and cash drawer, barcode scanner, real phone cameras (including QR scanning), Safari on iPhone, live email and WhatsApp delivery, and your actual printing machines. Test these in the shop before going live. An independent security test is recommended before relying on the system.
