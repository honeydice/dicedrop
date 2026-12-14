# v0.34.0 — Delivery proof (two pictures), gift-card cost, home-box checks

Applied live on 2026-12-14 as in-place patches to existing functions (anchored `replace` on
`pg_get_functiondef`, then `execute`). Markers left in the function bodies:

**dd_worker_tracking_report**
- `dd_home_box_check` — a report is accepted from the order's box OR the account's home box.
- `dd_gift_card_cost` — a $0 grand total (gift card paid) becomes items + shipping + tax.
- `dd_delivered_proof` — "delivered" is only accepted with a screenshot; otherwise the order stays shipped
  and the next check retries (3 tries, then accepted).
- `dd_delivered_backfill` — a delivered order looked at again stores its delivered view and delivery photo;
  nothing about the order changes.
- `dd_delivery_photo` — Amazon's delivery photo is stored as its own proof, kind `delivery_photo`.
- Delivered proof note comes from new helper `dd_delivered_note(p, estimate)`:
  "Delivered today · delivered at 3:02 PM | seen delivered Dec 14, 2:10 PM CT · where it was left ·
  delivery photo attached | photo not available".

**dd_worker_heartbeat**
- `dd_home_box_checks` — tracking jobs no longer require the order's box to equal the account's home box
  (orders placed on another box were never checked).
- `dd_delivered_backfill` — delivered orders from the last 14 days without the delivered view / delivery
  photo are offered for a look (2 tries each).

**dd_queue_proof_event** — `delivery_photo` proofs are sent to the client as `order.proof` too.

**Worker 0.76.0** — a delivered parcel sends two pictures: `screenshot` (status card + map, Amazon header
cropped) and `delivery_photo_image` (the photo opened full size), plus `delivered_where`, `delivered_time`
and `delivery_photo` true/false.
