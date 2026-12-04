# LPU Shuttle

A campus shuttle app: live cart positions on Google Maps, seat booking, a wallet, boarding with a cart code, and lost and found.

Theme: deep black, orange and grey, with tinted glass panels and iOS-style type.

## Run it

Requires Node.js 18 or newer. There are no dependencies to install.

```bash
cd lpu-shuttle
node server.js
```

Open http://localhost:3000 in a browser. On a phone, use your computer's address on the same Wi-Fi (for example http://192.168.1.20:3000). Location and Google Maps work best over HTTPS, which is covered in the production notes.

Sign-in is by mobile number. Because no SMS service is connected yet, the one-time password is printed in the server terminal, for example `[OTP] 9876543210 -> 8575`.

## Add your keys (environment variables)

| Variable | What it does |
|---|---|
| `GOOGLE_MAPS_API_KEY` | Shows the live map, the road route, and block markers |
| `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` | Real wallet top-ups via Razorpay. Use test keys first |
| `PORT` | Optional. Defaults to 3000 |
| `NODE_ENV=production` | Turns off the test top-up button |

Windows (PowerShell):
```powershell
$env:GOOGLE_MAPS_API_KEY="your-key"; $env:RAZORPAY_KEY_ID="rzp_test_xxx"; $env:RAZORPAY_KEY_SECRET="xxx"; node server.js
```

macOS or Linux:
```bash
GOOGLE_MAPS_API_KEY=your-key RAZORPAY_KEY_ID=rzp_test_xxx RAZORPAY_KEY_SECRET=xxx node server.js
```

### Google Maps setup
1. In Google Cloud Console, create a project and enable **Maps JavaScript API** and **Directions API**.
2. Create an API key. Under Application restrictions, choose HTTP referrers and add your site's domain. The key is visible in the browser, so the restriction matters.
3. Set `GOOGLE_MAPS_API_KEY`.

Without a key, the app still works. The map area is replaced by a list of live cart positions.

### Razorpay setup
1. Create a Razorpay account and generate test keys in the dashboard.
2. Set `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`. The Add money button then opens Razorpay Checkout.
3. The server confirms each payment's signature and amount with Razorpay before crediting the wallet.

## Set your real stops and blocks

Open `server.js` and find the `STOPS` list. The coordinates in it are placeholders. For each block, gate, and hostel:
1. Open Google Maps, right-click the exact spot, and click the coordinates to copy them.
2. Replace that stop's `lat` and `lng`.
3. Change `block` to the block label you want shown on the map, such as `B34`.

Stops are shown in list order, and the shuttle loops through them in that order. Add or remove entries as needed. Keep `CAMPUS_BOX` around the campus so GPS reports outside the area are rejected.

## What is real and what is simulated

| Feature | Status |
|---|---|
| Sign-in, wallet, bookings, cancellations, refunds, ride history | Working. Data is stored in `data.json` |
| Seat booking with a seat map, one booking per user per trip, and seat conflict checks | Working |
| Boarding with the 4-digit cart code, fare deducted from the wallet | Working |
| Road route and block markers | Working with a Google key |
| Cart positions | Simulated by default. A driver's phone can report real GPS (see below) |
| SMS one-time passwords | Printed to the server console. Connect an SMS provider for production |
| Razorpay payments | Working with keys. Test mode credits instantly when no keys are set |

### Driver GPS
A driver's phone (or a GPS device) sends its position every few seconds. The position is used for that cart for 30 seconds after each report:

```bash
curl -X POST http://localhost:3000/api/driver/gps \
  -H "Content-Type: application/json" \
  -d '{"code":"1001","lat":31.2550,"lng":75.7030}'
```

Here `1001` is the cart's 4-digit code. A small driver page that calls this endpoint with `navigator.geolocation` is the next step if you want drivers to use a phone.

### Interpreting the cart code
The brief said "top up the wallet using the cart's unique code". I built it as the cart code **starts a ride**, and the fare is taken from the wallet. Money is added through Razorpay. If you meant the code should itself add money, tell me and I'll change it.

## Project structure

```
lpu-shuttle/
  server.js          Backend: API, cart simulation, bookings, wallet, Razorpay
  public/
    index.html       Screens, glass drawer menu, bottom tab bar
    styles.css       Theme, glass effects, animations
    app.js           Map, live polling, booking flow, wallet, rides
  data.json          Created automatically on first run
  package.json
  README.md
  CHANGES.md         What was fixed in this version
```

## API overview

All routes except `/api/auth/*` and `/api/driver/gps` need `Authorization: Bearer <token>`.

| Method | Route | Purpose |
|---|---|---|
| POST | `/api/auth/otp` | Request a one-time password |
| POST | `/api/auth/verify` | Verify it and get a session token |
| POST | `/api/auth/logout` | End the session |
| GET | `/api/me` | Current user |
| GET | `/api/meta` | Stops, fare, seats per cart |
| GET | `/api/carts` | Live cart positions |
| GET | `/api/trips?stop=` | Upcoming passes of carts through a stop, with seat maps |
| POST | `/api/bookings` | Book a seat |
| GET | `/api/bookings` | My bookings |
| POST | `/api/bookings/:id/cancel` | Cancel and refund |
| POST | `/api/rides/board` | Start a ride with the cart code |
| GET | `/api/rides` | Ride history |
| GET | `/api/wallet` | Balance and transactions |
| POST | `/api/wallet/order` | Create a Razorpay order |
| POST | `/api/wallet/verify` | Verify a payment and credit the wallet |
| POST | `/api/wallet/topup-dev` | Test top-up (disabled when Razorpay is set or in production) |
| GET, POST | `/api/lost` | Lost and found reports |
| POST | `/api/driver/gps` | Driver GPS report |

## Before going live

- **Database:** `data.json` is fine for a demo but is not safe for many users at once. Move to PostgreSQL or SQLite.
- **OTP:** send codes by SMS through a provider such as MSG91 or Twilio, and remove the console log.
- **Driver code:** a 4-digit code is easy to guess. Give each driver a token or PIN and rate-limit the GPS endpoint.
- **HTTPS:** required for location access on phones and for Razorpay Checkout.
- **Rate limiting:** add it to the OTP and booking endpoints.
- **Admin:** the transport office needs a separate login to see queues, manage carts, and handle lost and found. That isn't built yet.
- **Cart codes:** the cart codes in `server.js` (1001, 1002, 1003) are sample values. Replace them with the codes printed on your carts.

## UI refresh (November 2026)
- Simplified navigation: the bottom bar handles the main screens, while the side drawer contains only less-frequent actions.
- Added persistent dark/light appearance switching.
- Added searchable boarding and destination stop selectors with dark-aware native select menus.
- Replaced the Google Maps-key dependency with Leaflet and OpenStreetMap/CARTO tiles. The campus stop loop and cart markers are shown on the map; cart markers refresh through the existing app API.
- Map route is a visual stop-to-stop loop, not turn-by-turn road routing. Live cart accuracy depends on the location data supplied by the server/driver devices.


## Map notes (updated)
- The map uses standard OpenStreetMap tiles; no Google Maps or CARTO API key is needed.
- Dark mode applies a local tile filter; light mode shows the standard map tiles.
- The app requests road-following geometry from the public OSRM demo routing service for each configured stop-to-stop leg. If routing is unavailable, that leg falls back to a straight line.
- Cart markers are rendered as small shuttle-cart icons and rotate along the route direction. Driver GPS positions take precedence over simulated positions.
- **Important accuracy note:** the stop coordinates in `server.js` were already marked as placeholders in the supplied project. Road-following lines are only as accurate as those stop coordinates and the roads available in OpenStreetMap. Confirm each stop's exact on-campus GPS pin before using this for real passenger navigation. The simulated cart is a demo; true live tracking requires a driver device to send GPS updates to the backend.
