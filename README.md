# SHOPNEX

SHOPNEX is a full-stack, multi-role 3D e-commerce platform with a Flipkart-inspired storefront, a standalone Admin Command Center (`/admin`), Delivery Partner Hub, live GPS order tracking, and a persistent SQLite API powered by Node.js built-in modules.

## Run it

Use Node.js 22.13 or newer. From this folder:

```sh
npm start
```

Open [http://localhost:3000](http://localhost:3000) for the storefront and [http://localhost:3000/admin](http://localhost:3000/admin) for the Admin Command Center. (If port `3000` is occupied, set `PORT=3100`.)

## First-Time Admin Setup

There are no hardcoded demo accounts.
1. Open `/admin` to create your initial **Super Admin** account via one-time setup.
2. From `/admin` → **Staff & User Accounts**, the Admin can create **Seller**, **Manager**, **Delivery Partner**, **Customer**, or additional **Admin** accounts with assigned Email IDs and passwords.

## Key Features

- **Interactive 3D WebGL Product Studio** ([engine3d.js](public/engine3d.js)): 360° drag-to-orbit, zoom, color variant switching, Exploded View, and X-Ray wireframe mode for products and the live Hero 3D Stage.
- **Flipkart-Style Storefront** ([index.html](public/index.html), [app.js](public/app.js), [styles.css](public/styles.css)): Delivery PIN code serviceability check, live search autocomplete, Deals of the Day countdown, faceted filter sidebar, side-by-side product comparison, verified customer reviews, promo codes (`SHOPNEX10`, `FLIP3D`, `WELCOME50`), multi-payment checkout (`UPI`, `CARD`, `NETBANKING`, `COD`), and optional `Buy on Flipkart` links.
- **Live Order & Rider GPS Tracking**: Customers can open **📍 Track Live Map** on any order to see a live updating route map, Delivery Partner details, ETA, and GPS coordinates.
- **Delivery Partner Hub**: Delivery Partners can claim open `PACKED` pickups, broadcast real browser GPS (`navigator.geolocation`) or simulate live route movement, and mark orders delivered.
- **Standalone Admin Command Center** ([admin.html](public/admin.html), [admin.js](public/admin.js), [admin.css](public/admin.css)): Full catalog & 3D preview management, inventory alerts, staff creation & password resets, order assignment & fulfillment tracking, and review moderation.
