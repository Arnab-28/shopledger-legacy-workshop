# ShopLedger

ShopLedger is an internal billing and inventory desk for retail and wholesale operations. It combines a product catalog, GST-aware checkout, an order and dispatch register, printable invoices, and Khata customer credit accounts.

## Get started

Install Node.js and npm. Use a Node.js release that supports the built-in test runner.

```sh
npm install
npm start
```

Open [the shop desk](http://localhost:3000). The server defaults to port 3000. Set the `PORT` environment variable before starting it to use a different port.

The app reads and writes `data/db.json`. Use a separate checkout with a sanitized copy of the datastore to practice checkout, dispatch, cancellation, or settlements. Keep customer data and exports out of commits.

## Operator guide

| Task | Where to go | What to expect |
| --- | --- | --- |
| Create a bill | Product Catalog & Stock → Current Bill Desk | Add items and quantities, apply a coupon if applicable, then choose Cash, UPI, or Khata. Select a registered customer for Khata billing. |
| Hold an order for dispatch | Current Bill Desk → Pending Dispatch | Checkout deducts stock immediately. Dispatch changes the order to Completed without deducting it again. |
| Find or cancel an order | Order History & Dispatch Register | Search or filter by status and date. A first cancellation returns the items to stock and reverses the order debit for Khata billing. |
| Print an invoice | Order History & Dispatch Register | Open the printable HTML invoice and use the browser’s print controls. |
| Record money received | Customer Khata → Record Khata Settlement | Select the account, enter the amount received, and choose UPI, Cash, or NEFT. Check the updated balance and receipt. |
| Review discrepancies | GST reconciliation and warehouse views | Compare invoice totals with the order ledger and check physical, reserved, and sellable stock. |

Cash, UPI, and NEFT selections record the payment method. Complete fund transfers through your usual payment channel.

## Architecture

```mermaid
flowchart LR
    UI["Browser desk<br/>public/index.html, css/, js/app.js"]
    Server["Express app<br/>server.js"]
    Routes["API routes<br/>products, orders, customers, reports"]
    Logic["Business logic<br/>pricing, tax, coupons, inventory, orders, ledger, reports"]
    Invoice["Printable HTML<br/>lib/invoice.js"]
    Store["Persistence<br/>lib/store.js"]
    DB[("data/db.json")]

    UI <-->|"Static assets, JSON, printable HTML"| Server
    Server -->|"/api"| Routes
    Routes --> Logic
    Routes --> Store
    Server -->|"/orders/:id/invoice"| Invoice
    Server -->|"Read invoice order"| Store
    Store <--> DB
```

The browser uses plain HTML, CSS, and JavaScript. Express serves the UI and routes JSON requests. Route handlers coordinate each operation while the modules in `lib/` handle pricing, tax, order state, inventory, credit, and reporting. The application has no build step or external database service.

The datastore keeps products, customers, orders, settlements, audit entries, and completed request records. The store uses a write lock, checks for stale snapshots, and replaces the datastore from a temporary file. A conflicting write returns HTTP `409`.

## Checkout flow

```mermaid
flowchart TD
    Cart["Add products and quantities, optionally enter a coupon"]
    Preview["Preview totals and coupon feedback"]
    Submit["Place order"]
    Retry{"Matching completed request key?"}
    Original["Return original order"]
    Validate["Validate items and status, check sellable stock and coupon"]
    Price["Calculate discount and GST"]
    Khata{"Khata billing?"}
    Charge["Validate account and credit limit, then record debit"]
    Save["Deduct stock and save order, audit entry, and request result"]
    Done["Return created order"]

    Cart --> Preview --> Submit --> Retry
    Retry -->|Yes| Original
    Retry -->|No| Validate --> Price --> Khata
    Khata -->|Yes| Charge --> Save
    Khata -->|No| Save
    Save --> Done
```

Preview gives pricing and coupon feedback. Checkout checks stock again before saving. Sellable stock is physical stock less wholesale reservations. Checkout applies eligible discounts before GST and uses the applicable product rate or HSN slab. Validation failures stop the checkout before it saves.

## Dispatch and cancellation flow

```mermaid
flowchart TD
    Find["Find order in the register"] --> Action{"Which action?"}
    Action -->|Dispatch| Pending{"Order pending?"}
    Pending -->|Yes| Complete["Mark completed and save audit entry"]
    Pending -->|No| Reject["Reject dispatch"]
    Action -->|Cancel| Cancelled{"Order already cancelled?"}
    Cancelled -->|Yes| Return["Reject repeat cancellation with HTTP 400"]
    Cancelled -->|No| Restore["Mark cancelled and restore stock"]
    Restore --> Khata{"Billed to Khata?"}
    Khata -->|Yes| Reverse["Reverse the order debit"] --> Save["Save order and audit entry"]
    Khata -->|No| Save
```

A repeat cancellation returns HTTP `400` and skips database writes, stock adjustments, and Khata reversals. If a historical cancellation left stock understated, verify the affected quantities against stock movement records or a physical count before correcting them.

## Khata settlement flow

```mermaid
flowchart TD
    Form["Select account and enter payment amount and method"]
    Submit["Submit settlement"]
    Retry{"Matching completed request key?"}
    Original["Return original receipt and account result"]
    Valid{"Valid account and amount?"}
    Reject["Return validation error"]
    Record["Record receipt and update account balance"]
    Save["Save settlement, audit entry, and request result"]
    Done["Return receipt and updated account"]

    Form --> Submit --> Retry
    Retry -->|Yes| Original
    Retry -->|No| Valid
    Valid -->|No| Reject
    Valid -->|Yes| Record --> Save --> Done
```

Checkout and settlement accept an optional `Idempotency-Key` header. A matching key and payload replay the earlier result. Reusing a key for a different request within the same operation returns HTTP `409`. The browser keeps the same key when retrying a request after a network error.

## Developer reference

| Path | Responsibility |
| --- | --- |
| `server.js` | App setup, static assets, route mounting, printable invoices |
| `routes/` | HTTP inputs, status codes, and business operation coordination |
| `lib/` | Pricing, tax, coupons, inventory, orders, Khata, invoices, reporting, and persistence |
| `public/` | Browser markup, styles, and behavior |
| `test/` | Node.js tests for browser behavior, API workflows, and business logic |
| `docs/` | Supporting architecture material |

| Method and path | Purpose |
| --- | --- |
| `GET /api/products`, `GET /api/coupons` | Catalog, stock, and coupon information |
| `POST /api/pricing/preview` | Cart totals and coupon feedback |
| `GET /api/orders`, `GET /api/orders/:id` | Filtered order history and individual orders |
| `POST /api/orders` | Create an order |
| `POST /api/orders/:id/dispatch`, `POST /api/orders/:id/cancel` | Update an order’s status |
| `GET /orders/:id/invoice` | Printable HTML invoice |
| `GET /api/customers`, `POST /api/customers/:id/settle` | Khata accounts, recent receipts, and settlement recording |
| `GET /api/reports/dashboard`, `GET /api/reports/gst-reconciliation` | Operational summaries and invoice-to-ledger reconciliation |
| `GET /api/admin/export` | Key-protected datastore export |

Use the app in a trusted environment. The export key check applies to the export route, and the other API routes are mounted without general authentication middleware. Treat datastore copies and exports as sensitive.

### Verify changes

```sh
npm test
curl http://localhost:3000/api/products
```

Run the API example with the server started. Use temporary fixtures for write-path checks. For browser changes, verify the affected workflow in the shop desk as well.
