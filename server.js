require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { body, query, param, validationResult } = require('express-validator');
const { v4: uuidv4 } = require('uuid');
const nodemailer = require('nodemailer');
const path = require('path');
const db = require('./database');

const app = express();
const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

const stripe = process.env.STRIPE_SECRET_KEY && process.env.STRIPE_SECRET_KEY.startsWith('sk_')
  ? require('stripe')(process.env.STRIPE_SECRET_KEY)
  : null;
if (!stripe) console.warn('⚠ Stripe not configured — set STRIPE_SECRET_KEY in .env');

// Stripe webhook needs raw body — must come BEFORE express.json()
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.use('/api', rateLimit({ windowMs: 15 * 60 * 1000, max: 200 }));

let mailer = null;
if (process.env.SMTP_USER && process.env.SMTP_PASS) {
  mailer = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: parseInt(process.env.SMTP_PORT),
    secure: false,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });
}

// ============ HELPERS ============
const FRIDAY = 5, SATURDAY = 6;
const WEEKEND_SURCHARGE = 5;

const genRef = () => 'SSV' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).substring(2, 5).toUpperCase();
const isValidTime = t => /^([01]\d|2[0-3]):([0-5]\d)$/.test(t);
const addHours = (time, hours) => {
  const [h, m] = time.split(':').map(Number);
  const total = h * 60 + m + hours * 60;
  return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};
const overlaps = (s1, e1, s2, e2) => s1 < e2 && s2 < e1;
const handleErrors = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: 'Validation failed', details: errors.array() });
  next();
};

function getDatesBetween(start, end) {
  const dates = [];
  const cur = new Date(start + 'T00:00:00');
  const last = new Date(end + 'T00:00:00');
  while (cur <= last) {
    dates.push(cur.toISOString().split('T')[0]);
    cur.setDate(cur.getDate() + 1);
  }
  return dates;
}

function isWeekend(dateStr) {
  const d = new Date(dateStr + 'T00:00:00').getDay();
  return d === FRIDAY || d === SATURDAY;
}

function calculatePrice(room, bookingType, durationHours, startDate, endDate) {
  if (bookingType === 'daily') {
    const dates = getDatesBetween(startDate, endDate);
    let total = 0, weekendDays = 0;
    dates.forEach(d => {
      total += room.daily_rate;
      if (isWeekend(d)) { total += WEEKEND_SURCHARGE; weekendDays++; }
    });
    return { total, weekendSurcharge: weekendDays * WEEKEND_SURCHARGE, days: dates.length };
  } else {
    const isWk = isWeekend(startDate);
    const hourlyRate = room.hourly_rate + (isWk ? WEEKEND_SURCHARGE : 0);
    return {
      total: hourlyRate * durationHours,
      weekendSurcharge: isWk ? WEEKEND_SURCHARGE * durationHours : 0,
      days: 1
    };
  }
}

// ============ ROUTES ============
app.get('/api/config', (req, res) => {
  res.json({ stripePublishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null });
});

app.get('/api/locations', (req, res) => {
  res.json({ locations: db.prepare('SELECT * FROM locations ORDER BY name').all() });
});

app.get('/api/rooms', (req, res) => {
  res.json({ rooms: db.prepare('SELECT * FROM rooms WHERE active = 1').all() });
});

app.get('/api/availability',
  query('room_id').isString().trim().notEmpty(),
  query('location_id').isString().trim().notEmpty(),
  query('date').isISO8601(),
  query('end_date').optional().isISO8601(),
  handleErrors,
  (req, res) => {
    try {
      const { room_id, location_id } = req.query;
      const date = req.query.date.split('T')[0];
      const endDate = (req.query.end_date || req.query.date).split('T')[0];
      const today = new Date().toISOString().split('T')[0];
      if (date < today) return res.status(400).json({ error: 'Cannot check past dates' });

      // Pull all bookings touching the requested range
      const bookings = db.prepare(`
        SELECT booking_date, COALESCE(end_date, booking_date) as end_date, start_time, end_time, booking_type
        FROM bookings 
        WHERE room_id = ? AND location_id = ? 
          AND status IN ('confirmed', 'pending')
          AND (payment_status = 'paid' OR datetime(created_at) > datetime('now', '-15 minutes'))
          AND booking_date <= ? AND COALESCE(end_date, booking_date) >= ?
      `).all(room_id, location_id, endDate, date);

      // Per-date map (used by daily calendar view)
      const dateRange = getDatesBetween(date, endDate);
      const dateAvailability = {};
      dateRange.forEach(d => {
        // A date is fully blocked if any daily booking covers it OR an hourly booking takes any slot
        const fullyBlocked = bookings.some(b =>
          d >= b.booking_date && d <= b.end_date && b.booking_type === 'daily'
        );
        dateAvailability[d] = {
          available: !fullyBlocked,
          isWeekend: isWeekend(d),
          partial: !fullyBlocked && bookings.some(b => b.booking_date === d || b.end_date === d)
        };
      });

      // Hourly slots for the start date only
      const sameDay = bookings.filter(b => b.booking_date === date && b.end_date === date);
      const dayCovered = bookings.some(b => b.booking_type === 'daily' && date >= b.booking_date && date <= b.end_date);
      const slots = [];
      for (let h = 0; h < 24; h++) {
        const time = `${String(h).padStart(2, '0')}:00`;
        const slotEnd = addHours(time, 1);
        const occupied = dayCovered || sameDay.some(b => overlaps(time, slotEnd, b.start_time, b.end_time));
        slots.push({ time, available: !occupied });
      }

      res.json({
        date, endDate, slots, dateAvailability,
        weekendSurcharge: WEEKEND_SURCHARGE,
        hourlyRate: 15, dailyRate: 65
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Availability check failed' });
    }
  }
);

app.post('/api/checkout',
  [
    body('room_id').isString().trim().notEmpty(),
    body('location_id').isString().trim().notEmpty(),
    body('booking_date').isISO8601(),
    body('end_date').optional().isISO8601(),
    body('start_time').custom(v => isValidTime(v)),
    body('duration_hours').isInt({ min: 1, max: 24 }),
    body('booking_type').isIn(['hourly', 'daily']),
    body('customer_name').isString().trim().isLength({ min: 1, max: 100 }),
    body('customer_email').isEmail().normalizeEmail(),
    body('customer_phone').optional({ values: 'falsy' }).isString().trim().isLength({ max: 20 }),
    body('notes').optional({ values: 'falsy' }).isString().trim().isLength({ max: 500 })
  ],
  handleErrors,
  async (req, res) => {
    if (!stripe) return res.status(503).json({ error: 'Payment system not configured. Add STRIPE_SECRET_KEY to .env' });

    const { room_id, location_id, booking_date, end_date, start_time, duration_hours, booking_type,
            customer_name, customer_email, customer_phone, notes } = req.body;

    try {
      const today = new Date().toISOString().split('T')[0];
      if (booking_date < today) return res.status(400).json({ error: 'Cannot book past dates' });

      const room = db.prepare('SELECT * FROM rooms WHERE id = ? AND active = 1').get(room_id);
      const location = db.prepare('SELECT * FROM locations WHERE id = ?').get(location_id);
      if (!room || !location) return res.status(404).json({ error: 'Room or location not found' });

      const effectiveEndDate = booking_type === 'daily' ? (end_date || booking_date) : booking_date;
      if (effectiveEndDate < booking_date) return res.status(400).json({ error: 'End date must be after start date' });

      const end_time = booking_type === 'daily' ? '23:59' : addHours(start_time, duration_hours);
      const priceCalc = calculatePrice(room, booking_type, duration_hours, booking_date, effectiveEndDate);
      const total_price = priceCalc.total;

      const id = uuidv4();
      const reference = genRef();

      const createTx = db.transaction(() => {
        // Conflict detection across full date range and time window
        const conflicts = db.prepare(`
          SELECT id, booking_type FROM bookings 
          WHERE room_id = ? AND location_id = ?
            AND status IN ('confirmed', 'pending')
            AND (payment_status = 'paid' OR datetime(created_at) > datetime('now', '-15 minutes'))
            AND booking_date <= ? AND COALESCE(end_date, booking_date) >= ?
        `).all(room_id, location_id, effectiveEndDate, booking_date);

        // For hourly bookings, only conflict if same date AND time-window overlap (or other side is daily)
        const realConflict = conflicts.filter(c => {
          if (booking_type === 'daily' || c.booking_type === 'daily') return true;
          // hourly vs hourly — check the time window on the same day
          const sameDay = db.prepare(`
            SELECT 1 FROM bookings WHERE id = ? AND booking_date = ? AND start_time < ? AND end_time > ?
          `).get(c.id, booking_date, end_time, start_time);
          return !!sameDay;
        });

        if (realConflict.length) throw new Error('SLOT_TAKEN');

        db.prepare(`INSERT INTO bookings (id, reference, room_id, location_id, booking_date, end_date, start_time, end_time,
          duration_hours, booking_type, total_price, weekend_surcharge, customer_name, customer_email, customer_phone, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, reference, room_id, location_id, booking_date, effectiveEndDate, start_time, end_time,
               duration_hours, booking_type, total_price, priceCalc.weekendSurcharge,
               customer_name, customer_email, customer_phone || null, notes || null);
      });

      try { createTx(); }
      catch (e) {
        if (e.message === 'SLOT_TAKEN') return res.status(409).json({ error: 'This slot was just taken. Please pick another.' });
        throw e;
      }

      const dateLabel = booking_type === 'daily' && effectiveEndDate !== booking_date
        ? `${booking_date} → ${effectiveEndDate} (${priceCalc.days} days)`
        : booking_type === 'daily'
          ? `${booking_date} (full day)`
          : `${booking_date} • ${start_time}–${end_time}`;

      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        payment_method_types: ['card'],
        customer_email,
        line_items: [{
          price_data: {
            currency: 'gbp',
            product_data: {
              name: `${room.name} — ${location.name}`,
              description: `${dateLabel}${priceCalc.weekendSurcharge ? ` (incl. £${priceCalc.weekendSurcharge} weekend surcharge)` : ''}`
            },
            unit_amount: Math.round(total_price * 100)
          },
          quantity: 1
        }],
        metadata: { booking_id: id, reference },
        success_url: `${BASE_URL}/?booking=${reference}&status=success`,
        cancel_url: `${BASE_URL}/?booking=${reference}&status=cancelled`,
        expires_at: Math.floor(Date.now() / 1000) + 30 * 60
      });

      db.prepare('UPDATE bookings SET stripe_session_id = ? WHERE id = ?').run(session.id, id);
      res.json({ checkoutUrl: session.url, reference });
    } catch (err) {
      console.error('Checkout error:', err);
      res.status(500).json({ error: 'Failed to create checkout session' });
    }
  }
);

async function handleStripeWebhook(req, res) {
  if (!stripe) return res.status(503).end();
  let event;
  try {
    if (process.env.STRIPE_WEBHOOK_SECRET) {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
    } else {
      event = JSON.parse(req.body.toString());
    }
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const booking = db.prepare('SELECT * FROM bookings WHERE stripe_session_id = ?').get(session.id);
    if (booking && booking.payment_status !== 'paid') {
      db.prepare(`UPDATE bookings SET payment_status = 'paid', status = 'confirmed', stripe_payment_intent = ? WHERE id = ?`)
        .run(session.payment_intent, booking.id);
      const full = getFullBooking(booking.id);
      sendConfirmationEmail(full).catch(e => console.error('Email failed:', e));
    }
  } else if (event.type === 'checkout.session.expired') {
    db.prepare(`UPDATE bookings SET status = 'cancelled' WHERE stripe_session_id = ?`).run(event.data.object.id);
  }
  res.json({ received: true });
}

function getFullBooking(id) {
  return db.prepare(`
    SELECT b.*, r.name as room_name, l.name as location_name, l.address as location_address
    FROM bookings b JOIN rooms r ON b.room_id = r.id JOIN locations l ON b.location_id = l.id
    WHERE b.id = ?`).get(id);
}

app.get('/api/bookings/:reference',
  param('reference').isString().trim().notEmpty(),
  handleErrors,
  (req, res) => {
    const booking = db.prepare(`
      SELECT b.*, r.name as room_name, l.name as location_name, l.address as location_address
      FROM bookings b JOIN rooms r ON b.room_id = r.id JOIN locations l ON b.location_id = l.id
      WHERE b.reference = ?`).get(req.params.reference);
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    res.json({ booking });
  }
);

app.post('/api/bookings/:reference/verify', async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Stripe not configured' });
  const booking = db.prepare('SELECT * FROM bookings WHERE reference = ?').get(req.params.reference);
  if (!booking) return res.status(404).json({ error: 'Not found' });
  if (booking.payment_status === 'paid') return res.json({ booking: getFullBooking(booking.id), paid: true });

  try {
    const session = await stripe.checkout.sessions.retrieve(booking.stripe_session_id);
    if (session.payment_status === 'paid') {
      db.prepare(`UPDATE bookings SET payment_status = 'paid', status = 'confirmed', stripe_payment_intent = ? WHERE id = ?`)
        .run(session.payment_intent, booking.id);
      const full = getFullBooking(booking.id);
      sendConfirmationEmail(full).catch(e => console.error(e));
      return res.json({ booking: full, paid: true });
    }
    res.json({ booking, paid: false });
  } catch (err) {
    res.status(500).json({ error: 'Verification failed' });
  }
});

async function sendConfirmationEmail(b) {
  if (!mailer) { console.log(`[Email skipped — SMTP not configured] ${b.reference} → ${b.customer_email}`); return; }

  const dateRange = b.booking_type === 'daily' && b.end_date && b.end_date !== b.booking_date
    ? `${b.booking_date} → ${b.end_date}`
    : b.booking_date;
  const timeRange = b.booking_type === 'daily' ? 'Full day(s)' : `${b.start_time} – ${b.end_time}`;
  const surchargeRow = b.weekend_surcharge > 0
    ? `<tr><td style="padding: 8px 0; color: #888;">Weekend surcharge</td><td style="text-align: right;">+£${b.weekend_surcharge.toFixed(2)}</td></tr>`
    : '';

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <div style="background: #2c5f4b; color: white; padding: 30px; text-align: center;">
        <h1 style="margin: 0;">Booking Confirmed</h1>
        <p style="opacity: 0.9; margin: 10px 0 0;">SSV Suites</p>
      </div>
      <div style="padding: 30px; background: #faf9f7;">
        <p>Dear ${b.customer_name},</p>
        <p>Your payment has been received and your booking is confirmed.</p>
        <table style="width: 100%; background: white; border-radius: 8px; padding: 20px;">
          <tr><td style="padding: 8px 0; color: #888;">Reference</td><td style="text-align: right;"><strong>${b.reference}</strong></td></tr>
          <tr><td style="padding: 8px 0; color: #888;">Location</td><td style="text-align: right;">${b.location_name}</td></tr>
          <tr><td style="padding: 8px 0; color: #888;">Address</td><td style="text-align: right;">${b.location_address}</td></tr>
          <tr><td style="padding: 8px 0; color: #888;">Room</td><td style="text-align: right;">${b.room_name}</td></tr>
          <tr><td style="padding: 8px 0; color: #888;">Date</td><td style="text-align: right;">${dateRange}</td></tr>
          <tr><td style="padding: 8px 0; color: #888;">Time</td><td style="text-align: right;">${timeRange}</td></tr>
          ${surchargeRow}
          <tr style="border-top: 2px solid #eee;"><td style="padding: 12px 0; font-weight: bold;">Total Paid</td><td style="text-align: right; font-size: 1.2em; color: #2c5f4b;"><strong>£${b.total_price.toFixed(2)}</strong></td></tr>
        </table>
        <p style="font-size: 0.9em; color: #666; margin-top: 20px;">Cancellations must be made 24 hours in advance.</p>
      </div>
    </div>`;

  await mailer.sendMail({
    from: process.env.SMTP_FROM,
    to: b.customer_email,
    subject: `Booking Confirmed — ${b.reference}`,
    html
  });
}

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log(`✓ SSV Suites running at ${BASE_URL}`));
