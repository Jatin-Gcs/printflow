import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  downloadMediaMessage,
  jidNormalizedUser,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import QRCode from 'qrcode';
import pino from 'pino';
import express from 'express';
import cors from 'cors';

const INGRESS_BASE_DIR = process.env.INGRESS_DIR || path.resolve('../storage/ingress');
const FASTAPI_ENDPOINT = process.env.API_ENDPOINT || 'http://127.0.0.1:8000/api/v1/queue/inbound-document';
const FASTAPI_QR_ENDPOINT = process.env.QR_ENDPOINT || 'http://127.0.0.1:8000/api/v1/gateway/qr-state';
const AUTH_BASE_DIR = path.resolve('auth_info_baileys');
const GATEWAY_PORT = process.env.GATEWAY_PORT || 3001;
const MAX_ACTIVE_SOCKETS = 10;

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/bmp', 'image/tiff',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
  'application/vnd.oasis.opendocument.presentation', 'application/vnd.oasis.opendocument.text',
  'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.oasis.opendocument.spreadsheet', 'text/csv'
]);

const ALLOWED_EXTENSIONS = new Set([
  '.pdf', '.jpg', '.jpeg', '.png', '.webp', '.bmp', '.tiff',
  '.doc', '.docx', '.odt', '.rtf', '.txt',
  '.ppt', '.pptx', '.odp', '.pps', '.ppsx',
  '.xls', '.xlsx', '.ods', '.csv'
]);

const activeSockets = new Map();
const socketInitLocks = new Map();
const latestQrPerShop = new Map();
const reconnectAttempts = new Map();

let cachedWaVersion = null;
let cachedWaVersionAt = 0;

async function getWaVersion() {
  const now = Date.now();
  if (cachedWaVersion && now - cachedWaVersionAt < 6 * 60 * 60 * 1000) {
    return cachedWaVersion;
  }
  try {
    const { version } = await fetchLatestBaileysVersion();
    cachedWaVersion = version;
    cachedWaVersionAt = now;
    console.log(`[GATEWAY] Using WhatsApp Web version: ${version.join('.')}`);
    return version;
  } catch (err) {
    console.warn('[GATEWAY] fetchLatestBaileysVersion fallback:', err.message);
    return cachedWaVersion || [2, 3000, 1025190524];
  }
}

function formatMaskedPhone(digits) {
  if (!digits || digits.length < 4) return null;
  const last4 = digits.slice(-4);
  if (digits.startsWith('91') && digits.length === 12) return `+91 XXXXX X${last4}`;
  if (digits.length === 10) return `+91 XXXXX X${last4}`;
  return `+${digits.slice(0, 2)} XXXXX X${last4}`;
}

function extractPhoneNumber(msg) {
  const key = msg.key || {};
  const candidates = [key.senderPn, key.participantPn, key.remoteJidAlt, key.participant, key.remoteJid];
  for (const jid of candidates) {
    if (!jid || typeof jid !== 'string') continue;
    const cleanJid = jidNormalizedUser(jid);
    if (cleanJid.includes('@s.whatsapp.net')) {
      const digits = cleanJid.split('@')[0].replace(/[^0-9]/g, '');
      const masked = formatMaskedPhone(digits);
      if (masked) return masked;
    }
  }
  const raw = (key.remoteJidAlt || key.remoteJid || '').split('@')[0].replace(/[^0-9]/g, '');
  return raw.length >= 4 ? `+91 XXXXX X${raw.slice(-4)}` : 'Customer XXXX';
}

function unwrapMediaMessage(rawMessage) {
  if (!rawMessage) return { type: null, media: null, rootMsg: null };
  let m = rawMessage;
  while (
    m.ephemeralMessage || m.viewOnceMessage || m.viewOnceMessageV2 ||
    m.viewOnceMessageV2Extension || m.documentWithCaptionMessage
  ) {
    m = (
      m.ephemeralMessage?.message || m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message || m.viewOnceMessageV2Extension?.message ||
      m.documentWithCaptionMessage?.message || m
    );
  }
  if (m.documentMessage) return { type: 'documentMessage', media: m.documentMessage, rootMsg: m };
  if (m.imageMessage) return { type: 'imageMessage', media: m.imageMessage, rootMsg: m };
  return { type: null, media: null, rootMsg: null };
}

function wipeAuthDirectory(shopId) {
  const shopAuthFolder = path.join(AUTH_BASE_DIR, shopId);
  if (fs.existsSync(shopAuthFolder)) {
    try {
      fs.rmSync(shopAuthFolder, { recursive: true, force: true });
    } catch (e) {
      console.warn(`[GATEWAY:${shopId}] Notice removing auth folder:`, e.message);
    }
  }
}

async function destroySocket(shopId) {
  const sock = activeSockets.get(shopId);
  activeSockets.delete(shopId);
  socketInitLocks.delete(shopId);
  latestQrPerShop.delete(shopId);
  reconnectAttempts.delete(shopId);

  if (sock) {
    try {
      sock.ev.removeAllListeners('connection.update');
      sock.ev.removeAllListeners('creds.update');
      sock.ev.removeAllListeners('messages.upsert');
      sock.end(undefined);
    } catch (_) {}
  }
}

async function getOrInitSocket(shopId = 'default', forceReinit = false) {
  if (forceReinit) {
    await destroySocket(shopId);
    wipeAuthDirectory(shopId);
    await new Promise((r) => setTimeout(r, 250));
  }

  if (activeSockets.has(shopId)) return activeSockets.get(shopId);
  if (socketInitLocks.has(shopId)) return socketInitLocks.get(shopId);

  // Prevent memory exhaustion by evicting oldest unpaired socket if at capacity
  if (activeSockets.size >= MAX_ACTIVE_SOCKETS) {
    const oldestKey = activeSockets.keys().next().value;
    if (oldestKey && oldestKey !== shopId) {
      console.log(`[GATEWAY] Evicting oldest socket ${oldestKey} to stay within memory limit.`);
      await destroySocket(oldestKey);
    }
  }

  const initPromise = (async () => {
    try {
      const shopAuthFolder = path.join(AUTH_BASE_DIR, shopId);
      if (!fs.existsSync(shopAuthFolder)) {
        fs.mkdirSync(shopAuthFolder, { recursive: true });
      }

      const version = await getWaVersion();
      const { state, saveCreds } = await useMultiFileAuthState(shopAuthFolder);

      const sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false,
        syncFullHistory: false,
        logger: pino({ level: 'fatal' }),
        browser: ['PrintFlow Counter', 'Chrome', '122.0.0'],
        keepAliveIntervalMs: 25000,
        defaultQueryTimeoutMs: 60000,
        connectTimeoutMs: 60000,
        retryRequestDelayMs: 500
      });

      activeSockets.set(shopId, sock);

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          reconnectAttempts.set(shopId, 0);
          try {
            const qrDataUrl = await QRCode.toDataURL(qr, {
              margin: 1,
              scale: 8,
              color: { dark: '#000000', light: '#FFFFFF' }
            });
            latestQrPerShop.set(shopId, qrDataUrl);
            await axios.post(FASTAPI_QR_ENDPOINT, {
              shop_id: shopId,
              status: 'SCAN_REQUIRED',
              qr_image: qrDataUrl
            });
            console.log(`[GATEWAY:${shopId}] Fresh pairing QR emitted.`);
          } catch (err) {
            console.error(`[GATEWAY:${shopId}] Failed to relay QR data:`, err.message);
          }
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const isExplicitLogout = statusCode === DisconnectReason.loggedOut;
          const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
          const attempts = (reconnectAttempts.get(shopId) || 0) + 1;
          reconnectAttempts.set(shopId, attempts);

          activeSockets.delete(shopId);
          latestQrPerShop.delete(shopId);

          axios.post(FASTAPI_QR_ENDPOINT, {
            shop_id: shopId,
            status: isExplicitLogout ? 'LOGGED_OUT' : 'DISCONNECTED',
            qr_image: null
          }).catch(() => {});

          if (isExplicitLogout) {
            console.log(`[GATEWAY:${shopId}] Logged out (401). Wiping credentials.`);
            wipeAuthDirectory(shopId);
          } else if (isRestartRequired || attempts <= 3) {
            const delay = Math.min(2000 * attempts, 6000);
            console.log(`[GATEWAY:${shopId}] Closed (code=${statusCode}). Retry ${attempts}/3 in ${delay}ms...`);
            setTimeout(() => getOrInitSocket(shopId, false), delay);
          } else {
            console.warn(`[GATEWAY:${shopId}] Stopped retries after 3 failures (code=${statusCode}) to protect heap.`);
          }
        } else if (connection === 'open') {
          console.log(`[GATEWAY:${shopId}] Connected to WhatsApp Web.`);
          reconnectAttempts.set(shopId, 0);
          latestQrPerShop.delete(shopId);
          axios.post(FASTAPI_QR_ENDPOINT, {
            shop_id: shopId,
            status: 'CONNECTED',
            qr_image: null
          }).catch(() => {});
        }
      });

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (!['notify', 'append'].includes(type)) return;
        for (const msg of messages) {
          if (!msg.message || msg.key?.fromMe) continue;
          const senderJid = msg.key?.remoteJid || '';
          if (senderJid === 'status@broadcast' || senderJid.includes('broadcast') || senderJid.endsWith('@g.us')) continue;

          const msgTimestamp = Number(msg.messageTimestamp || 0);
          if (msgTimestamp > 0 && Math.floor(Date.now() / 1000) - msgTimestamp > 300) continue;

          const { type: mediaType, media, rootMsg } = unwrapMediaMessage(msg.message);
          if (!mediaType || !media || !media.mediaKey) continue;

          const rawMime = (media.mimetype || '').split(';')[0].toLowerCase();
          const detectedMime = rawMime || (mediaType === 'imageMessage' ? 'image/jpeg' : 'application/pdf');
          const fileExt = path.extname(media.fileName || '').toLowerCase();
          if (!ALLOWED_MIME_TYPES.has(detectedMime) && !ALLOWED_EXTENSIONS.has(fileExt)) continue;

          const customerPhone = extractPhoneNumber(msg);
          try {
            const buffer = await downloadMediaMessage(
              { ...msg, message: rootMsg },
              'buffer',
              {},
              { reuploadRequest: sock.updateMediaMessage }
            );
            if (!buffer || buffer.length === 0) continue;

            const originalFilename = mediaType === 'imageMessage'
              ? `${msg.key.id}.jpg`
              : (media.fileName || `${msg.key.id}.pdf`);

            const safeFolder = `${shopId}_${customerPhone.replace(/[^a-zA-Z0-9]/g, '_')}`;
            const customerDir = path.join(INGRESS_BASE_DIR, safeFolder);
            if (!fs.existsSync(customerDir)) fs.mkdirSync(customerDir, { recursive: true });

            const destinationPath = path.join(customerDir, `${Date.now()}_${originalFilename}`);
            fs.writeFileSync(destinationPath, buffer);

            await axios.post(FASTAPI_ENDPOINT, {
              shop_id: shopId,
              customer_phone: customerPhone,
              message_id: msg.key.id,
              file_path: destinationPath,
              original_filename: originalFilename,
              mime_type: detectedMime,
              file_size: buffer.length,
              timestamp: Date.now() / 1000
            }, { timeout: 10000 });
          } catch (err) {
            console.error(`[GATEWAY:${shopId}] Download error on ${msg.key.id}:`, err.message);
          }
        }
      });

      return sock;
    } finally {
      socketInitLocks.delete(shopId);
    }
  })();

  socketInitLocks.set(shopId, initPromise);
  return initPromise;
}

const server = express();
server.use(cors());
server.use(express.json());

server.post('/api/gateway/init', async (req, res) => {
  const shopId = req.body.shop_id || 'default';
  const force = Boolean(req.body.force);
  try {
    await getOrInitSocket(shopId, force);
    const cachedQr = latestQrPerShop.get(shopId) || null;
    res.json({
      status: cachedQr ? 'SCAN_REQUIRED' : 'INITIALIZING',
      shop_id: shopId,
      qr_image: cachedQr
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

server.post('/api/gateway/logout', async (req, res) => {
  const shopId = req.body.shop_id || 'default';
  await destroySocket(shopId);
  wipeAuthDirectory(shopId);
  await axios.post(FASTAPI_QR_ENDPOINT, {
    shop_id: shopId,
    status: 'LOGGED_OUT',
    qr_image: null
  }).catch(() => {});
  return res.json({ status: 'LOGGED_OUT', shop_id: shopId });
});

server.listen(GATEWAY_PORT, () => {
  console.log(`[GATEWAY-SERVER] Listening on internal port ${GATEWAY_PORT}`);
});