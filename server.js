const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const app = express();
const PORT = process.env.PORT || 3000;
const POLLINATIONS_KEY = process.env.POLLINATIONS_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const MODEL = 'alibaba/wan-2.2-fast';
const ALLOWED_DURATIONS = new Set([5]);
const ALLOWED_RESOLUTIONS = new Set(['480p']);
const ALLOWED_ASPECT_RATIOS = new Set(['16:9', '9:16', '1:1']);
const MAX_REFERENCE_IMAGE_BYTES = 10 * 1024 * 1024;
const referenceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_REFERENCE_IMAGE_BYTES, files: 1 } });

app.set('trust proxy', 1);
app.use(cors({
  origin: process.env.APP_ORIGIN || '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  maxAge: 600
}));
app.use(express.json());

// Límite sencillo para reducir abuso accidental de un endpoint que consume saldo.
const requestsByIp = new Map();
const RATE_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT = 4;
app.use('/video', (req, res, next) => {
  const now = Date.now();
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const recent = (requestsByIp.get(ip) || []).filter((time) => now - time < RATE_WINDOW_MS);
  if (recent.length >= RATE_LIMIT) {
    return res.status(429).send('Límite temporal alcanzado: espera una hora antes de generar más videos.');
  }
  recent.push(now);
  requestsByIp.set(ip, recent);
  next();
});

app.get('/', (_req, res) => {
  res.type('text/plain').send('Servidor de video activo.');
});

// --- IA SPRAY - NUEVO, NO TOCA /video ---
app.post('/ia-spray', async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(500).json({ respuesta: 'Falta GEMINI_API_KEY en Render.' });
    }
    const prompt = String(req.body?.prompt || '').trim();
    if (!prompt) {
      return res.status(400).json({ respuesta: 'Escribe algo para IA Spray' });
    }

    const r = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=' + GEMINI_API_KEY,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }]
        })
      }
    );

    const datos = await r.json();
    const texto = datos.candidates?.[0]?.content?.parts?.[0]?.text || 'La IA no respondió.';
    res.json({ respuesta: texto });
  } catch (e) {
    res.status(500).json({ respuesta: 'Error en IA Spray' });
  }
});

app.get('/ia-spray', (_req, res) => {
  res.json({ ok: true, mensaje: 'IA Spray está activo. Usa POST.' });
});

async function generateVideo(req, res) {
  if (!POLLINATIONS_KEY) {
    return res.status(500).type('text/plain').send('Falta configurar POLLINATIONS_KEY en las variables de entorno de Render.');
  }

  const fields = req.body || {};
  const prompt = String(fields.prompt || req.query.prompt || '').trim();
  if (!prompt) return res.status(400).type('text/plain').send('Falta el parámetro prompt.');
  if (prompt.length > 1800) return res.status(413).type('text/plain').send('El prompt supera el máximo de 1800 caracteres.');

  const duration = Number(fields.duration || req.query.duration || 5);
  const resolution = String(fields.resolution || req.query.resolution || '480p');
  const aspectRatio = String(fields.aspectRatio || req.query.aspectRatio || '16:9');
  if (!ALLOWED_DURATIONS.has(duration)) return res.status(400).type('text/plain').send('Este modelo admite clips de 5
