const Database = require('better-sqlite3');
const path = require('path');

const db = new Database(path.join(__dirname, 'ssv-suites.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS locations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    address TEXT NOT NULL,
    map_embed_url TEXT NOT NULL,
    map_link TEXT NOT NULL,
    image_url TEXT,
    description TEXT
  );

  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    description TEXT,
    image_url TEXT,
    hourly_rate REAL NOT NULL,
    daily_rate REAL NOT NULL,
    amenities TEXT,
    active INTEGER DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS bookings (
    id TEXT PRIMARY KEY,
    reference TEXT UNIQUE NOT NULL,
    room_id TEXT NOT NULL,
    location_id TEXT NOT NULL,
    booking_date TEXT NOT NULL,
    end_date TEXT,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    duration_hours INTEGER NOT NULL,
    booking_type TEXT NOT NULL,
    total_price REAL NOT NULL,
    weekend_surcharge REAL DEFAULT 0,
    customer_name TEXT NOT NULL,
    customer_email TEXT NOT NULL,
    customer_phone TEXT,
    notes TEXT,
    payment_status TEXT DEFAULT 'pending',
    stripe_session_id TEXT,
    stripe_payment_intent TEXT,
    status TEXT DEFAULT 'pending',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (room_id) REFERENCES rooms(id),
    FOREIGN KEY (location_id) REFERENCES locations(id)
  );

  CREATE INDEX IF NOT EXISTS idx_lookup ON bookings(room_id, location_id, booking_date, status);
  CREATE INDEX IF NOT EXISTS idx_session ON bookings(stripe_session_id);
  CREATE INDEX IF NOT EXISTS idx_range ON bookings(room_id, location_id, booking_date, end_date);
`);

// Safe migrations for existing databases (ignore errors if columns already exist)
try { db.exec(`ALTER TABLE bookings ADD COLUMN end_date TEXT`); } catch (e) {}
try { db.exec(`ALTER TABLE bookings ADD COLUMN weekend_surcharge REAL DEFAULT 0`); } catch (e) {}

if (db.prepare('SELECT COUNT(*) as c FROM locations').get().c === 0) {
  const insLoc = db.prepare(`INSERT INTO locations VALUES (?, ?, ?, ?, ?, ?, ?)`);
  [
    {
      id: 'north-finchley',
      name: 'The Hub of North Finchley',
      address: '708 High Road, North Finchley, London N12 8JT',
      map_embed_url: 'https://www.google.com/maps?q=708+High+Road+North+Finchley+London+N12+8JT&output=embed',
      map_link: 'https://www.google.com/maps/search/?api=1&query=708+High+Road+North+Finchley+London+N12+8JT',
      image_url: 'https://images.unsplash.com/photo-1497366216548-37526070297c?w=800&q=80',
      description: 'Our flagship suite in the heart of North Finchley.'
    },
    {
      id: 'south-hampstead',
      name: 'South Hampstead',
      address: '106 Finchley Road',
      map_embed_url: 'https://www.google.com/maps?q=106+Finchley+Road,+London+NW3&output=embed',
      map_link: 'https://www.google.com/maps/search/?api=1&query=106+Finchley+Road,+London+NW3',
      image_url: 'https://images.unsplash.com/photo-1564540583246-934409427776?w=800&q=80',
      description: 'A serene location in beautiful South Hampstead.'
    },
    {
      id: 'holloway-road',
      name: 'The Pulse of Holloway Road',
      address: '490 Holloway Road',
      map_embed_url: 'https://www.google.com/maps?q=Holloway+Road+London+N7&output=embed',
      map_link: 'https://www.google.com/maps/search/?api=1&query=Holloway+Road+London+N7',
      image_url: 'https://images.unsplash.com/photo-1497366754035-f200968a6e72?w=800&q=80',
      description: 'Modern rooms on vibrant Holloway Road.'
    }
  ].forEach(l => insLoc.run(l.id, l.name, l.address, l.map_embed_url, l.map_link, l.image_url, l.description));

  const insRoom = db.prepare(`INSERT INTO rooms (id, name, type, description, image_url, hourly_rate, daily_rate, amenities) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  [
    {
      id: 'dental', name: 'Dental Room', type: 'dental',
      description: 'Fully equipped dental treatment room with modern chair, sterilisation unit, and professional lighting.',
      image_url: 'https://images.unsplash.com/photo-1629909613654-28e377c37b09?w=800&q=80',
      hourly_rate: 15, daily_rate: 65,
      amenities: 'Dental chair,Sterilisation unit,X-ray ready,Professional lighting,Washbasin,Free WiFi'
    },
    {
      id: 'consultation', name: 'Consultation Room', type: 'consultation',
      description: 'A calm, professional space ideal for medical consultations, therapy sessions, and private meetings.',
      image_url: 'https://images.unsplash.com/photo-1631815588090-d4bfec5b1ccb?w=800&q=80',
      hourly_rate: 15, daily_rate: 65,
      amenities: 'Comfortable seating,Desk,Free WiFi,Air conditioned,Soundproofed,Natural light'
    },
    {
      id: 'eye-testing', name: 'Eye Testing Room', type: 'eye-testing',
      description: 'Specialised optometry room with cotrolled lighting, test charts, and equipment for vision exams.',
      image_url: 'eye.jpg',
      hourly_rate: 15, daily_rate: 65,
      amenities: 'Snellen chart,Phoropter ready,Dimmable lighting,Examination chair,Free WiFi,Climate control'
    }
  ].forEach(r => insRoom.run(r.id, r.name, r.type, r.description, r.image_url, r.hourly_rate, r.daily_rate, r.amenities));

  console.log('✓ Database seeded');
}

module.exports = db;
