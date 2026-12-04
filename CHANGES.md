# What was fixed

## Why it was "not working"
1. **Wrong folder layout (the main bug).** The zip had every file in one flat folder, but `server.js` serves the website from a `public/` folder. So `http://localhost:3000` returned "Not found" and nothing loaded. `index.html`, `app.js` and `styles.css` now live in `public/`.

## Server (server.js)
2. **Forged payments possible.** `/api/wallet/verify` checked the Razorpay signature even when no secret was set, so anyone could sign with an empty key and credit their wallet. It now refuses unless Razorpay is configured.
3. **Double credit on one payment.** Two parallel verify requests could both credit the same order. The order is now reserved before the Razorpay call, and released if the call fails.
4. **Unpaid orders could be credited.** The order must now be in `paid` status, and the credited amount is the amount actually paid.
5. **Unstable seat bookings.** A trip's key was built from a rounded timestamp that could flip between two values, causing "That trip has already left" errors and seats booked under the wrong key. Keys now use a whole-number visit counter per cart.
6. **OTP could be brute-forced.** A 4-digit code allowed unlimited guesses. Codes are now invalidated after 5 wrong tries, and OTP requests are rate limited per phone and per IP.
7. **Cart-code guessing.** Wrong cart codes on boarding and on the driver GPS endpoint are now rate limited.
8. **data.json could be corrupted or wiped.** Saves are now atomic (temp file then rename). An unreadable file is backed up instead of overwritten. Missing fields in an older file are filled in. Saving also happens on SIGTERM.
9. **Static file safety.** Path checks now use a proper folder prefix, and URL-encoded paths are decoded before checking.
10. **Clear error when the port is busy** instead of a crash trace.

## Browser (public/app.js)
11. **Seat picker kept closing.** The booking screen redrew every 2 seconds, which could swallow taps. It now redraws only when something visible changed.
12. **Double taps.** Add money, Proceed, Send OTP, Verify and Submit ignore repeat taps while running, so no double charges or double bookings.
13. **Out-of-order responses** on the booking screen could show stale trips. Old responses are now ignored.
14. **Destination auto-fix.** Choosing the same stop as boarding and destination moves the destination automatically.
15. **Google Maps loaded twice** if boot ran again, and a rejected key failed silently. Loading is now cached and a rejected key falls back to the cart list with a message.
16. **Sign-out left old data on screen.** The sign-in form and cached carts and trips are now cleared.
