# TaskHub: freelance task ordering with Stripe payments

Customers pick a service, describe the job, attach files and pay through Stripe Checkout. You manage orders from a password-protected admin dashboard.

## Run it locally

You need Node.js 22.13 or newer.

```bash
npm install
cp .env.example .env     # then edit .env
npm start                # http://localhost:3000
```

If `STRIPE_SECRET_KEY` is empty, the site runs in **demo mode**: orders are marked paid without charging a card, and a yellow banner says so.

## Connect Stripe

1. Create an account at stripe.com and copy your **test** secret key (`sk_test_...`) into `STRIPE_SECRET_KEY`.
2. Set up the webhook so payments are confirmed even if the customer closes the tab:
   - Locally: run `stripe listen --forward-to localhost:3000/webhook` and paste the `whsec_...` it prints into `STRIPE_WEBHOOK_SECRET`.
   - In production: go to Stripe Dashboard → Developers → Webhooks and add `https://yourdomain.com/webhook` with the event `checkout.session.completed`.
3. Test with card `4242 4242 4242 4242`, any future date and any CVC.
4. When you're ready to go live, switch to your live keys (`sk_live_...`) and a live webhook.

## Customize

- **Services and prices:** `services.js` (prices are in cents)
- **Site name:** `SITE_NAME` in `.env`
- **Look:** `public/style.css`
- **Pages:** `views/`
- **Terms:** `views/terms.ejs` is a placeholder. Replace it with your own.

## Admin

Go to `/admin` and log in with `ADMIN_PASSWORD`. You can filter orders, download attachments, change an order's status (and optionally email the customer about it) and keep private notes. Issue refunds from the Stripe dashboard.

## Email

Fill in the `SMTP_*` settings. Any provider works, for example a Gmail app password, Postmark, SendGrid or Resend. Without these settings, emails are printed to the console instead. Set `ADMIN_EMAIL` to get an email for each new paid order.

## Deploy

Any Node host with a persistent disk works, for example Render, Railway, Fly.io or a VPS. Orders are stored in `data/orders.db` (SQLite) and uploads in `uploads/`. Both must survive restarts, so attach a persistent volume. Set `BASE_URL` to your real `https://` address.
