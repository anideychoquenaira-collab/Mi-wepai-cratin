const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const app = express();
const PORT = process.env.PORT || 3000;
const POLLINATIONS_KEY = process.env.POLLINATIONS_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY;
const GEMINI_MODEL = 'gemini-4-hydrogen';
const MODEL = 'alibaba/wan-2.2-fast';
const ALLOWED_DURATIONS = new Set([5]);
const ALLOWED_RESOLUTIONS = new Set(['480p']);
const ALLOWED_ASPECT_RATIOS = new Set(['16:9', '9:16', '1:1']);
const MAX_REFERENCE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_GEMINI_ATTACHMENT_BYTES = 12 * 1024 * 1024;
const referenceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_REFERENCE_IMAGE_BYTES, files: 1 } });

app.set('trust proxy', 1);
app.use(cors({
  origin: process.env.APP_ORIGIN || '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  maxAge: 600
}));

app.use('/ia-spray', express.json({ limit: '20mb' }));

const requestsByIp = new Map();
const aiRequestsByIp = new Map();
const RATE_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT = 4;
const IA_RATE_LIMIT = 20;

function applyRateLimit(store, limit, req, res, next, message) {
  const now = Date.now();
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const recent = (store.get(ip) || []).filter((time) => now - time < RATE_WINDOW_MS);
  if (recent.length >= limit) {
    return res.status(429).json({ error: message });
  }
  recent.push(now);
  store.set(ip, recent);
  next();
}

app.use('/video', (req, res, next) => {
  applyRateLimit(requestsByIp, RATE_LIMIT, req, res, next,
    'Límite temporal alcanzado: espera una hora antes de generar más videos.');
});

app.use('/ia-spray', (req, res, next) => {
  if (req.method !== 'POST') return next();
  applyRateLimit(aiRequestsByIp, IA_RATE_LIMIT, req, res, next,
    'Límite temporal alcanzado: espera una hora antes de volver a preguntar a IA Spray.');
});

app.get('/', (_req, res) => {
  res.type('text/plain').send('Servidor de video e IA Spray activo.');
});

// TENDENCIAS DE YOUTUBE - YA CONECTADO Y COMPLETO
app.get('/youtube-trends', async (req, res) => {
  if (!YOUTUBE_API_KEY) {
    return res.status(500).json({ error: 'Falta configurar YOUTUBE_API_KEY en Render.' });
  }
  const regionCode = typeof req.query.regionCode === 'string' && req.query.regionCode ? req.query.regionCode : 'BO';
  const maxResults = Math.min(50, Math.max(1, Number(req.query.maxResults) || 10));
  const categoryId = typeof req.query.categoryId === 'string' ? req.query.categoryId : '';

  try {
    const url = new URL('https://www.googleapis.com/youtube/v3/videos');
    url.searchParams.set('part', 'snippet,statistics');
    url.searchParams.set('chart', 'mostPopular');
    url.searchParams.set('regionCode', regionCode);
    url.searchParams.set('maxResults', String(maxResults));
    if (categoryId) url.searchParams.set('videoCategoryId', categoryId);
    url.searchParams.set('key', YOUTUBE_API_KEY);

    const upstream = await fetch(url);
    const data = await upstream.json();
    if (!upstream.ok) {
      return res.status(upstream.status).json({ error: data?.error?.message || `YouTube respondió ${upstream.status}.` });
    }
    if (!Array.isArray(data.items) || data.items.length === 0) {
      return res.status(502).json({ error: 'YouTube no devolvió tendencias para esta región.' });
    }

    const trends = data.items.map((item) => ({
      id: item.id,
      videoId: item.id,
      title: item.snippet?.title || '',
      channel: item.snippet?.channelTitle || '',
      channelTitle: item.snippet?.channelTitle || '',
      description: item.snippet?.description || '',
      thumbnail: item.snippet?.thumbnails?.high?.url || item.snippet?.thumbnails?.medium?.url || '',
      thumbnails: item.snippet?.thumbnails || {},
      publishedAt: item.snippet?.publishedAt || '',
      views: Number(item.statistics?.viewCount || 0),
      viewCount: Number(item.statistics?.viewCount || 0),
      likes: Number(item.statistics?.likeCount || 0),
      comments: Number(item.statistics?.commentCount || 0),
      url: `https://www.youtube.com/watch?v=${item.id}`,
      snippet: item.snippet,
      statistics: item.statistics
    }));

    return res.json({ ok: true, regionCode, count: trends.length, trends, items: data.items, data });
  } catch (e) {
    console.error('Error youtube-trends:', e.message || e);
    return res.status(502).json({ error: 'No se pudo conectar con YouTube.' });
  }
});

// IA Spray
app.post('/ia-spray', async (req, res) => {
  if (!GEMINI_API_KEY) {
    return res.status(500).json({ error: 'Falta configurar GEMINI_API_KEY en las variables de entorno de Render.' });
  }

  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  const incomingParts = Array.isArray(req.body?.parts) ? req.body.parts : [];
  if (!prompt) return res.status(400).json({ error: 'Falta el texto de la pregunta.' });
  if (prompt.length > 30000) return res.status(413).json({ error: 'La pregunta es demasiado larga.' });
  if (incomingParts.length > 6) return res.status(400).json({ error: 'Se recibieron demasiados archivos adjuntos.' });

  const geminiParts = [{ text: prompt }];
  let attachmentBytes = 0;
  const allowedMimeTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']);

  for (const part of incomingParts) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      if (part.text.length > 20000) return res.status(413).json({ error: 'El texto del archivo adjunto es demasiado largo.' });
      geminiParts.push({ text: part.text });
      continue;
    }

    if ((part?.type === 'image' || part?.type === 'document') && typeof part.data === 'string' && typeof part.mime_type === 'string') {
      if (!allowedMimeTypes.has(part.mime_type)) {
        return res.status(415).json({ error: `Gemini no admite este tipo de archivo: ${part.mime_type}.` });
      }
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(part.data)) {
        return res.status(400).json({ error: 'Un archivo adjunto llegó en un formato no válido.' });
      }
      attachmentBytes += Math.floor(part.data.length * 0.75);
      if (attachmentBytes > MAX_GEMINI_ATTACHMENT_BYTES) {
        return res.status(413).json({ error: 'El tamaño total de los adjuntos supera 12 MB.' });
      }
      geminiParts.push({ inlineData: { mimeType: part.mime_type, data: part.data } });
      continue;
    }

    return res.status(400).json({ error: 'El formato de un archivo adjunto no es compatible.' });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90 * 1000);

  try {
    const upstream = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': GEMINI_API_KEY
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: geminiParts }],
        generationConfig: { responseMimeType: 'application/json' }
      }),
      signal: controller.signal
    });

    const responseText = await upstream.text();
    let data;
    try { data = responseText ? JSON.parse(responseText) : {}; }
    catch (_error) { data = {}; }

    if (!upstream.ok) {
      const detail = data?.error?.message || `Google Gemini respondió ${upstream.status}.`;
      console.error('Error de Gemini:', upstream.status, detail);
      return res.status(502).json({ error: detail });
    }

    const text = data?.candidates?.[0]?.content?.parts
      ?.map((item) => typeof item.text === 'string' ? item.text : '')
      .join('')
      .trim();

    if (!text) {
      const reason = data?.promptFeedback?.blockReason;
      return res.status(502).json({ error: reason ? `Google Gemini bloqueó la consulta (${reason}).` : 'Google Gemini no devolvió texto.' });
    }

    return res.json({ text });
  } catch (error) {
    const message = error.name === 'AbortError'
      ? 'Google Gemini tardó más de 90 segundos y se canceló la consulta.'
      : 'No se pudo conectar con Google Gemini desde Render.';
    console.error(message, error.message || error);
    return res.status(502).json({ error: message });
  } finally {
    clearTimeout(timeout);
  }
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
  if (!ALLOWED_DURATIONS.has(duration)) return res.status(400).type('text/plain').send('Este modelo admite clips de 5 segundos.');
  if (!ALLOWED_RESOLUTIONS.has(resolution)) return res.status(400).type('text/plain').send('Este modelo admite resolución 480p.');
  if (!ALLOWED_ASPECT_RATIOS.has(aspectRatio)) return res.status(400).type('text/plain').send('Formato admitido: 16:9, 9:16 o 1:1.');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10 * 60 * 1000);

  try {
    let referenceImageUrl = null;
    if (req.file) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(req.file.mimetype)) {
        return res.status(415).type('text/plain').send('La imagen debe ser JPG, PNG o WebP.');
      }
      const uploadForm = new FormData();
      uploadForm.append('file', new Blob([req.file.buffer], { type: req.file.mimetype }), req.file.originalname || 'referencia.jpg');
      const mediaResponse = await fetch('https://media.pollinations.ai/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${POLLINATIONS_KEY}` },
        body: uploadForm,
        signal: controller.signal
      });
      if (!mediaResponse.ok) {
        const detail = (await mediaResponse.text()).slice(0, 1000);
        return res.status(mediaResponse.status).type('text/plain').send(`No se pudo subir la imagen de referencia: ${detail || mediaResponse.status}`);
      }
      const uploadedMedia = await mediaResponse.json();
      referenceImageUrl = uploadedMedia.url || uploadedMedia.data?.url || uploadedMedia.file?.url || null;
      if (!referenceImageUrl || !referenceImageUrl.startsWith('https://media.pollinations.ai/')) {
        return res.status(502).type('text/plain').send('Pollinations no devolvió una URL válida para la imagen de referencia.');
      }
    }

    const upstreamUrl = new URL(`https://gen.pollinations.ai/video/${encodeURIComponent(prompt)}`);
    upstreamUrl.searchParams.set('model', MODEL);
    upstreamUrl.searchParams.set('duration', String(duration));
    upstreamUrl.searchParams.set('resolution', resolution);
    upstreamUrl.searchParams.set('aspectRatio', aspectRatio);
    upstreamUrl.searchParams.set('key', POLLINATIONS_KEY);
    if (referenceImageUrl) upstreamUrl.searchParams.set('image[0]', referenceImageUrl);

    const upstream = await fetch(upstreamUrl, { signal: controller.signal });
    if (!upstream.ok) {
      const detail = (await upstream.text()).slice(0, 1200);
      return res.status(upstream.status).type('text/plain').send(detail || `Pollinations respondió ${upstream.status}.`);
    }
    if (!upstream.body) return res.status(502).type('text/plain').send('Pollinations no devolvió un archivo de video.');

    res.status(200);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
    res.setHeader('Cache-Control', 'no-store');
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (error) {
    if (res.headersSent) return res.destroy(error);
    const message = error.name === 'AbortError' ? 'Pollinations tardó más de 10 minutos y se canceló.' : 'No se pudo conectar con Pollinations.';
    res.status(502).type('text/plain').send(message);
  } finally {
    clearTimeout(timeout);
  }
}

app.get('/video', (req, res, next) => generateVideo(req, res).catch(next));
app.post('/video', (req, res, next) => {
  referenceUpload.single('referenceImage')(req, res, (error) => {
    if (error) {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';
      return res.status(tooLarge ? 413 : 400).type('text/plain').send(tooLarge ? 'La imagen supera el límite de 10 MB.' : 'No se pudo leer la imagen enviada.');
    }
    generateVideo(req, res).catch(next);
  });
});

app.listen(PORT, '0.0.0.0', () => console.log(`Servidor listo en el puerto ${PORT}`));
