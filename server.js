require('dotenv').config();
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const db = require('./db');
const services = require('./services');
const mailer = require('./mailer');

const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const SITE_NAME = process.env.SITE_NAME || 'TaskHub';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const RUSH_MULTIPLIER = 1.5;
const stripe = process.env.STRIPE_SECRET_KEY ? require('stripe')(process.env.STRIPE_SECRET_KEY) : null;
const DEMO_MODE = !stripe;

if (DEMO_MODE) console.warn('⚠  STRIPE_SECRET_KEY not set: running in DEMO mode (orders are marked paid without charging).');
if (!ADMIN_PASSWORD) console.warn('⚠  ADMIN_PASSWORD not set: the admin dashboard is disabled.');

const STATUSES = {
  awaiting_payment: 'Awaiting payment',
  paid: 'Paid, in queue',
  in_progress: 'In progress',
  delivered: 'Delivered',
  completed: 'Completed',
  cancelled: 'Cancelled',
  refunded: 'Refunded',
};

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.disable('x-powered-by');
app.locals.siteName = SITE_NAME;
app.locals.money = (cents) => `$${(cents / 100).toFixed(2)}`;
app.locals.STATUSES = STATUSES;
app.locals.demoMode = DEMO_MODE;

// ---------- Stripe webhook (needs the raw body, so it goes before the parsers) ----------
app.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.sendStatus(400);
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return res.status(400).send(`Webhook error: ${err.message}`);
  }
  if (event.type === 'checkout.session.completed') {
    const s = event.data.object;
    if (s.payment_status === 'paid') markPaid(Number(s.metadata.order_id), s.id);
  }
  res.json({ received: true });
});

app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// ---------- File uploads ----------
const UPLOAD_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex')),
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 5 },
});

// ---------- Helpers ----------
function getOrder(id) {
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
}

function orderLink(order) {
  return `${BASE_URL}/track/${order.id}?t=${order.token}`;
}

function markPaid(orderId, sessionId) {
  const order = getOrder(orderId);
  if (!order || order.status !== 'awaiting_payment') return; // idempotent
  db.prepare("UPDATE orders SET status = 'paid', paid_at = datetime('now'), stripe_session_id = COALESCE(?, stripe_session_id) WHERE id = ?")
    .run(sessionId || null, orderId);
  mailer.send(order.email, `${SITE_NAME}: order #${order.id} confirmed`,
    `Hi ${order.name},\n\nThanks! We've received your payment of ${app.locals.money(order.amount)} for "${order.service_name}".\n\nTrack your order here:\n${orderLink(order)}\n\n— ${SITE_NAME}`);
  if (process.env.ADMIN_EMAIL) {
    mailer.send(process.env.ADMIN_EMAIL, `New paid order #${order.id}: ${order.service_name}`,
      `${order.name} <${order.email}> paid ${app.locals.money(order.amount)}.\n\n${BASE_URL}/admin/orders/${order.id}`);
  }
}

function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('hex');
}

function isAdmin(req) {
  const cookie = (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith('admin='));
  if (!cookie) return false;
  const [expires, sig] = decodeURIComponent(cookie.slice(6)).split('.');
  if (!expires || !sig || Number(expires) < Date.now()) return false;
  const expected = sign(`admin:${expires}`);
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

function requireAdmin(req, res, next) {
  if (!ADMIN_PASSWORD) return res.status(503).send('Admin is disabled. Set ADMIN_PASSWORD in .env.');
  if (!isAdmin(req)) return res.redirect('/admin/login');
  next();
}

function cleanupFiles(files) {
  for (const f of files || []) fs.unlink(f.path, () => {});
}

// ---------- Public pages ----------
app.get('/', (req, res) => res.render('home', { services }));

app.get('/order/:serviceId', (req, res) => {
  const service = services.find((s) => s.id === req.params.serviceId);
  if (!service) return res.status(404).render('message', { title: 'Not found', body: 'That service does not exist.' });
  res.render('order', { service, error: null, values: {}, rushMultiplier: RUSH_MULTIPLIER });
});

app.post('/order/:serviceId', (req, res, next) => {
  upload.array('files', 5)(req, res, (err) => {
    const service = services.find((s) => s.id === req.params.serviceId);
    if (!service) { cleanupFiles(req.files); return res.status(404).send('Unknown service'); }
    const fail = (msg) => {
      cleanupFiles(req.files);
      res.status(400).render('order', { service, error: msg, values: req.body || {}, rushMultiplier: RUSH_MULTIPLIER });
    };
    if (err) return fail(err.code === 'LIMIT_FILE_SIZE' ? 'Each file must be 10 MB or smaller.' : err.code === 'LIMIT_FILE_COUNT' ? 'You can attach up to 5 files.' : 'Upload failed.');

    const name = String(req.body.name || '').trim().slice(0, 100);
    const email = String(req.body.email || '').trim().slice(0, 200);
    const details = String(req.body.details || '').trim().slice(0, 5000);
    const deadline = String(req.body.deadline || '').trim().slice(0, 10);
    const rush = req.body.rush === 'on' ? 1 : 0;
    if (!name) return fail('Please enter your name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Please enter a valid email address.');
    if (details.length < 20) return fail('Please describe what you need in at least 20 characters.');
    if (deadline && !/^\d{4}-\d{2}-\d{2}$/.test(deadline)) return fail('Invalid deadline.');
    if (req.body.agree !== 'on') return fail('Please accept the terms to continue.');

    const amount = rush ? Math.round(service.price * RUSH_MULTIPLIER) : service.price;
    const token = crypto.randomBytes(24).toString('hex');
    const info = db.prepare(`INSERT INTO orders (token, service_id, service_name, amount, rush, name, email, details, deadline)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(token, service.id, service.name, amount, rush, name, email, details, deadline || null);
    const orderId = Number(info.lastInsertRowid);
    const insertFile = db.prepare('INSERT INTO files (order_id, stored_name, original_name, size) VALUES (?, ?, ?, ?)');
    for (const f of req.files || []) insertFile.run(orderId, f.filename, f.originalname.slice(0, 200), f.size);

    startCheckout(orderId, res).catch(next);
  });
});

async function startCheckout(orderId, res) {
  const order = getOrder(orderId);
  if (DEMO_MODE) {
    markPaid(order.id, null);
    return res.redirect(`/success?order=${order.id}&t=${order.token}`);
  }
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    customer_email: order.email,
    line_items: [{
      quantity: 1,
      price_data: {
        currency: process.env.CURRENCY || 'usd',
        unit_amount: order.amount,
        product_data: { name: order.service_name + (order.rush ? ' (Rush)' : ''), description: `Order #${order.id}` },
      },
    }],
    metadata: { order_id: String(order.id) },
    success_url: `${BASE_URL}/success?order=${order.id}&t=${order.token}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${BASE_URL}/track/${order.id}?t=${order.token}`,
  });
  db.prepare('UPDATE orders SET stripe_session_id = ? WHERE id = ?').run(session.id, order.id);
  res.redirect(303, session.url);
}

function findOrderByToken(req) {
  const order = getOrder(Number(req.params.id || req.query.order));
  const t = String(req.query.t || req.body?.t || '');
  if (!order || t.length !== order.token.length || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(order.token))) return null;
  return order;
}

app.get('/success', async (req, res, next) => {
  try {
    let order = findOrderByToken(req);
    if (!order) return res.status(404).render('message', { title: 'Order not found', body: 'Check the link in your email.' });
    // Confirm payment directly with Stripe in case the webhook hasn't arrived yet.
    if (stripe && order.status === 'awaiting_payment' && order.stripe_session_id) {
      const s = await stripe.checkout.sessions.retrieve(order.stripe_session_id);
      if (s.payment_status === 'paid') markPaid(order.id, s.id);
      order = getOrder(order.id);
    }
    res.render('success', { order, link: orderLink(order) });
  } catch (e) { next(e); }
});

app.get('/track/:id', (req, res) => {
  const order = findOrderByToken(req);
  if (!order) return res.status(404).render('message', { title: 'Order not found', body: 'Check the link in your email.' });
  res.render('track', { order });
});

app.post('/track/:id/pay', (req, res, next) => {
  const order = findOrderByToken(req);
  if (!order || order.status !== 'awaiting_payment') return res.redirect('/');
  startCheckout(order.id, res).catch(next);
});

app.get('/terms', (req, res) => res.render('terms'));

// ---------- Admin ----------
app.get('/admin/login', (req, res) => res.render('admin/login', { error: null }));

app.post('/admin/login', (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(503).send('Admin is disabled. Set ADMIN_PASSWORD in .env.');
  const given = crypto.createHash('sha256').update(String(req.body.password || '')).digest();
  const real = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  if (!crypto.timingSafeEqual(given, real)) return res.status(401).render('admin/login', { error: 'Wrong password.' });
  const expires = Date.now() + 12 * 60 * 60 * 1000;
  const secure = BASE_URL.startsWith('https') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `admin=${expires}.${sign(`admin:${expires}`)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secure}`);
  res.redirect('/admin');
});

app.post('/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.redirect('/admin/login');
});

app.get('/admin', requireAdmin, (req, res) => {
  const filter = STATUSES[req.query.status] ? req.query.status : null;
  const orders = filter
    ? db.prepare('SELECT * FROM orders WHERE status = ? ORDER BY id DESC').all(filter)
    : db.prepare("SELECT * FROM orders WHERE status != 'awaiting_payment' ORDER BY id DESC").all();
  const stats = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN paid_at IS NOT NULL AND status != 'refunded' THEN amount END), 0) AS revenue,
      COUNT(CASE WHEN status IN ('paid','in_progress') THEN 1 END) AS open,
      COUNT(CASE WHEN status = 'completed' THEN 1 END) AS done
    FROM orders`).get();
  res.render('admin/dashboard', { orders, stats, filter });
});

app.get('/admin/orders/:id', requireAdmin, (req, res) => {
  const order = getOrder(Number(req.params.id));
  if (!order) return res.status(404).send('Not found');
  const files = db.prepare('SELECT * FROM files WHERE order_id = ?').all(order.id);
  res.render('admin/order', { order, files, link: orderLink(order) });
});

app.post('/admin/orders/:id', requireAdmin, (req, res) => {
  const order = getOrder(Number(req.params.id));
  if (!order) return res.status(404).send('Not found');
  const status = STATUSES[req.body.status] ? req.body.status : order.status;
  const notes = String(req.body.admin_notes || '').slice(0, 5000);
  db.prepare('UPDATE orders SET status = ?, admin_notes = ? WHERE id = ?').run(status, notes, order.id);
  if (status !== order.status && req.body.notify === 'on') {
    mailer.send(order.email, `${SITE_NAME}: order #${order.id} is now "${STATUSES[status]}"`,
      `Hi ${order.name},\n\nYour order "${order.service_name}" is now: ${STATUSES[status]}.\n\nDetails: ${orderLink(order)}\n\n— ${SITE_NAME}`);
  }
  res.redirect(`/admin/orders/${order.id}`);
});

app.get('/admin/files/:id', requireAdmin, (req, res) => {
  const file = db.prepare('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
  if (!file) return res.status(404).send('Not found');
  res.download(path.join(UPLOAD_DIR, file.stored_name), file.original_name);
});

app.use((req, res) => res.status(404).render('message', { title: 'Page not found', body: "We couldn't find that page." }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render('message', { title: 'Something went wrong', body: 'Please try again in a moment.' });
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`${SITE_NAME} running at ${BASE_URL}`));
}
module.exports = app;
