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
const connectedShops = new Set();
const socketInitLocks = new Map();
const latestQrPerShop = new Map();
const reconnectAttempts = new Map();
const processedMessageIds = new Map();
const pendingMediaMessages = new Map(); // `${shopId}:${msgId}` -> cached msg stub awaiting mediaKey
const lastSignalHealAt = new Map();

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
    m.viewOnceMessageV2Extension || m.documentWithCaptionMessage ||
    m.editedMessage
  ) {
    m = (
      m.ephemeralMessage?.message || m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message || m.viewOnceMessageV2Extension?.message ||
      m.documentWithCaptionMessage?.message || m.editedMessage?.message || m
    );
  }
  if (m.documentMessage) return { type: 'documentMessage', media: m.documentMessage, rootMsg: m };
  if (m.imageMessage) return { type: 'imageMessage', media: m.imageMessage, rootMsg: m };
  return { type: null, media: null, rootMsg: null };
}

function isAlreadyProcessed(shopId, msgId) {
  if (!msgId) return false;
  const key = `${shopId}:${msgId}`;
  const now = Date.now();
  if (processedMessageIds.size > 500) {
    for (const [k, ts] of processedMessageIds.entries()) {
      if (now - ts > 30 * 60 * 1000) processedMessageIds.delete(k);
    }
  }
  if (processedMessageIds.has(key)) return true;
  processedMessageIds.set(key, now);
  return false;
}

function hasSavedCredentials(shopId) {
  const credsPath = path.join(AUTH_BASE_DIR, shopId, 'creds.json');
  return fs.existsSync(credsPath);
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

function purgeCorruptSignalSessions(shopId) {
  const shopAuthFolder = path.join(AUTH_BASE_DIR, shopId);
  if (!fs.existsSync(shopAuthFolder)) return 0;
  let removed = 0;
  for (const file of fs.readdirSync(shopAuthFolder)) {
    if (file.startsWith('session-') && file.endsWith('.json')) {
      try {
        fs.unlinkSync(path.join(shopAuthFolder, file));
        removed++;
      } catch (_) {}
    }
  }
  return removed;
}

async function destroySocket(shopId) {
  const sock = activeSockets.get(shopId);
  activeSockets.delete(shopId);
  connectedShops.delete(shopId);
  socketInitLocks.delete(shopId);
  latestQrPerShop.delete(shopId);
  reconnectAttempts.delete(shopId);

  if (sock) {
    try {
      sock.ev.removeAllListeners('connection.update');
      sock.ev.removeAllListeners('creds.update');
      sock.ev.removeAllListeners('messages.upsert');
      sock.ev.removeAllListeners('messages.update');
      sock.end(undefined);
    } catch (_) {}
  }
}

async function healSignalSession(shopId, reason = 'Bad MAC decryption failure') {
  if (!hasSavedCredentials(shopId)) return;
  const now = Date.now();
  const lastHeal = lastSignalHealAt.get(shopId) || 0;
  if (now - lastHeal < 30000) return; // 30s cooldown
  lastSignalHealAt.set(shopId, now);

  const removed = purgeCorruptSignalSessions(shopId);
  console.warn(`[GATEWAY-HEAL:${shopId}] ${reason}. Purged ${removed} Signal session(s) & soft-reconnecting...`);
  await destroySocket(shopId);
  setTimeout(() => getOrInitSocket(shopId, false), 800);
}

// Proactively ensure PreKeys are uploaded cleanly after socket connects so senders never wait 60s on a 408 timeout
async function ensurePreKeysUploaded(sock, shopId, attempt = 1) {
  if (!sock || !connectedShops.has(shopId)) return;
  try {
    if (typeof sock.uploadPreKeysToServerIfRequired === 'function') {
      await sock.uploadPreKeysToServerIfRequired();
    }
  } catch (err) {
    if (attempt < 3 && connectedShops.has(shopId)) {
      console.warn(`[GATEWAY:${shopId}] PreKey sync retry ${attempt}/3 (${err.message})...`);
      setTimeout(() => ensurePreKeysUploaded(sock, shopId, attempt + 1), 2500 * attempt);
    }
  }
}

// Custom Pino stream per shop: ONLY trigger self-heal on genuine "Bad MAC" corruption (NEVER normal "No session" first-contact handshakes)
function createShopBaileysLogger(shopId) {
  return pino(
    { level: 'error' },
    {
      write(chunk) {
        try {
          const entry = JSON.parse(chunk);
          const isIncoming = entry?.key && entry.key.fromMe === false;
          const errMsg = entry?.err?.message || entry?.msg || '';

          if (isIncoming && errMsg.includes('Bad MAC')) {
            healSignalSession(shopId, `Inbound Bad MAC: ${errMsg}`).catch(() => {});
          }
        } catch (_) {}
      }
    }
  );
}

async function downloadWithRetry(sock, msg, rootMsg, shopId, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const buffer = await downloadMediaMessage(
        { ...msg, message: rootMsg },
        'buffer',
        {},
        {
          logger: pino({ level: 'silent' }),
          reuploadRequest: sock.updateMediaMessage
        }
      );
      if (buffer && buffer.length > 0) return buffer;
    } catch (err) {
      console.warn(`[GATEWAY:${shopId}] Download attempt ${attempt}/${retries} failed for ${msg.key?.id}: ${err.message}`);
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1200 * attempt));
      } else {
        throw err;
      }
    }
  }
  return null;
}

async function processInboundMessage(sock, shopId, rawMsg) {
  if (!rawMsg || !rawMsg.key || rawMsg.key.fromMe) return;

  const cacheKey = `${shopId}:${rawMsg.key.id}`;
  const cachedStub = pendingMediaMessages.get(cacheKey);
  const msg = cachedStub
    ? {
        ...cachedStub,
        ...rawMsg,
        key: { ...cachedStub.key, ...rawMsg.key },
        message: rawMsg.message || cachedStub.message
      }
    : rawMsg;

  if (!msg.message) return;

  const senderJid = msg.key?.remoteJid || '';
  if (senderJid === 'status@broadcast' || senderJid.includes('broadcast') || senderJid.endsWith('@g.us')) {
    return;
  }

  const msgTimestamp = Number(msg.messageTimestamp || 0);
  if (msgTimestamp > 0 && Math.floor(Date.now() / 1000) - msgTimestamp > 7200) {
    return;
  }

  const { type: mediaType, media, rootMsg } = unwrapMediaMessage(msg.message);
  if (!mediaType || !media) return;

  // If mediaKey isn't hydrated yet, cache the stub and actively request reupload after 2.5s instead of waiting 60s
  if (!media.mediaKey) {
    if (!pendingMediaMessages.has(cacheKey)) {
      pendingMediaMessages.set(cacheKey, msg);
      setTimeout(() => pendingMediaMessages.delete(cacheKey), 5 * 60 * 1000);
      console.log(`[GATEWAY:${shopId}] Deferring ${msg.key.id} (awaiting mediaKey hydration)...`);

      setTimeout(async () => {
        if (pendingMediaMessages.has(cacheKey) && typeof sock.updateMediaMessage === 'function') {
          try {
            const hydrated = await sock.updateMediaMessage(msg);
            if (hydrated?.message) {
              await processInboundMessage(sock, shopId, hydrated);
            }
          } catch (_) {}
        }
      }, 2500);
    }
    return;
  }

  pendingMediaMessages.delete(cacheKey);

  const rawMime = (media.mimetype || '').split(';')[0].toLowerCase();
  const detectedMime = rawMime || (mediaType === 'imageMessage' ? 'image/jpeg' : 'application/pdf');
  const fileExt = path.extname(media.fileName || '').toLowerCase();

  if (!ALLOWED_MIME_TYPES.has(detectedMime) && !ALLOWED_EXTENSIONS.has(fileExt)) {
    return;
  }

  if (isAlreadyProcessed(shopId, msg.key?.id)) return;

  const customerPhone = extractPhoneNumber(msg);
  console.log(`[GATEWAY:${shopId}] Downloading ${mediaType} (${detectedMime}) from ${customerPhone} [id=${msg.key?.id}]...`);

  try {
    const buffer = await downloadWithRetry(sock, msg, rootMsg, shopId, 3);
    if (!buffer || buffer.length === 0) return;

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

    console.log(`[GATEWAY:${shopId}] Forwarded "${originalFilename}" (${buffer.length} bytes) to FastAPI.`);
  } catch (err) {
    processedMessageIds.delete(`${shopId}:${msg.key?.id}`);
    console.error(`[GATEWAY:${shopId}] Failed processing ${msg.key?.id}:`, err.message);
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

  if (activeSockets.size >= MAX_ACTIVE_SOCKETS) {
    for (const key of activeSockets.keys()) {
      if (key !== shopId && !connectedShops.has(key)) {
        console.log(`[GATEWAY] Evicting unpaired socket ${key} to stay within memory limit.`);
        await destroySocket(key);
        break;
      }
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
        markOnlineOnConnect: true,
        emitOwnEvents: false,
        logger: createShopBaileysLogger(shopId),
        browser: ['PrintFlow Counter', 'Chrome', '122.0.0'],
        keepAliveIntervalMs: 15000,
        defaultQueryTimeoutMs: 20000,
        connectTimeoutMs: 30000,
        retryRequestDelayMs: 500
      });

      activeSockets.set(shopId, sock);

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          connectedShops.delete(shopId);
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
          const isPairedSession = hasSavedCredentials(shopId);
          const attempts = (reconnectAttempts.get(shopId) || 0) + 1;
          reconnectAttempts.set(shopId, attempts);

          activeSockets.delete(shopId);
          connectedShops.delete(shopId);
          latestQrPerShop.delete(shopId);

          axios.post(FASTAPI_QR_ENDPOINT, {
            shop_id: shopId,
            status: isExplicitLogout ? 'LOGGED_OUT' : 'DISCONNECTED',
            qr_image: null
          }).catch(() => {});

          if (isExplicitLogout) {
            console.log(`[GATEWAY:${shopId}] Logged out (401). Wiping credentials.`);
            wipeAuthDirectory(shopId);
          } else if (isRestartRequired || isPairedSession || attempts <= 2) {
            const delay = Math.min(1500 * attempts, 10000);
            console.log(`[GATEWAY:${shopId}] Closed (code=${statusCode}, paired=${isPairedSession}). Retry ${attempts} in ${delay}ms...`);
            setTimeout(() => getOrInitSocket(shopId, false), delay);
          } else {
            console.warn(`[GATEWAY:${shopId}] Stopped retries for unpaired session (code=${statusCode}) to protect heap.`);
          }
        } else if (connection === 'open') {
          console.log(`[GATEWAY:${shopId}] Connected to WhatsApp Web.`);
          reconnectAttempts.set(shopId, 0);
          connectedShops.add(shopId);
          latestQrPerShop.delete(shopId);
          axios.post(FASTAPI_QR_ENDPOINT, {
            shop_id: shopId,
            status: 'CONNECTED',
            qr_image: null
          }).catch(() => {});

          setTimeout(() => ensurePreKeysUploaded(sock, shopId, 1), 2000);
        }
      });

      sock.ev.on('messages.upsert', async ({ messages }) => {
        for (const msg of messages || []) {
          await processInboundMessage(sock, shopId, msg);
        }
      });

      sock.ev.on('messages.update', async (updates) => {
        for (const item of updates || []) {
          if (item?.update?.message) {
            await processInboundMessage(sock, shopId, { key: item.key, message: item.update.message });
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

// Active Liveness Watchdog: detects silent half-open sockets & recycles them without logging out
setInterval(async () => {
  for (const shopId of Array.from(connectedShops)) {
    const sock = activeSockets.get(shopId);
    if (!sock) {
      connectedShops.delete(shopId);
      continue;
    }
    try {
      await Promise.race([
        sock.sendPresenceUpdate('available'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Presence ping timeout')), 10000))
      ]);
    } catch (err) {
      console.warn(`[GATEWAY-WATCHDOG:${shopId}] Stalled socket (${err.message}). Soft-reconnecting...`);
      await destroySocket(shopId);
      setTimeout(() => getOrInitSocket(shopId, false), 1000);
    }
  }
}, 45000);

const server = express();
server.use(cors());
server.use(express.json());

server.get('/api/gateway/health', (req, res) => {
  const shopId = String(req.query.shop_id || 'default');
  const isConnected = connectedShops.has(shopId);
  const cachedQr = latestQrPerShop.get(shopId) || null;
  res.json({
    shop_id: shopId,
    connected: isConnected,
    has_socket: activeSockets.has(shopId),
    status: isConnected ? 'CONNECTED' : (cachedQr ? 'SCAN_REQUIRED' : 'DISCONNECTED'),
    qr_image: cachedQr
  });
});

server.post('/api/gateway/init', async (req, res) => {
  const shopId = req.body.shop_id || 'default';
  const force = Boolean(req.body.force);
  try {
    await getOrInitSocket(shopId, force);
    const isConnected = connectedShops.has(shopId);
    const cachedQr = latestQrPerShop.get(shopId) || null;
    res.json({
      status: isConnected ? 'CONNECTED' : (cachedQr ? 'SCAN_REQUIRED' : 'INITIALIZING'),
      shop_id: shopId,
      qr_image: cachedQr
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

server.post('/api/gateway/soft-reconnect', async (req, res) => {
  const shopId = req.body.shop_id || 'default';
  if (!hasSavedCredentials(shopId)) {
    return res.json({ status: 'NO_CREDENTIALS', shop_id: shopId });
  }
  purgeCorruptSignalSessions(shopId);
  await destroySocket(shopId);
  await getOrInitSocket(shopId, false);
  return res.json({ status: 'RECONNECTING', shop_id: shopId });
});

server.post('/api/gateway/logout', async (req, res) => {
  const shopId = req.body.shop_id || 'default';
  const sock = activeSockets.get(shopId);

  if (sock) {
    try {
      await Promise.race([
        sock.logout(),
        new Promise((resolve) => setTimeout(resolve, 4000))
      ]);
      console.log(`[GATEWAY:${shopId}] Unlinked device from WhatsApp servers.`);
    } catch (err) {
      console.warn(`[GATEWAY:${shopId}] sock.logout notice:`, err.message);
    }
  }

  await destroySocket(shopId);
  wipeAuthDirectory(shopId);

  await axios.post(FASTAPI_QR_ENDPOINT, {
    shop_id: shopId,
    status: 'LOGGED_OUT',
    qr_image: null
  }).catch(() => {});

  return res.json({ status: 'LOGGED_OUT', shop_id: shopId });
});

function restoreExistingSessions() {
  if (!fs.existsSync(AUTH_BASE_DIR)) return;
  const entries = fs.readdirSync(AUTH_BASE_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && hasSavedCredentials(entry.name)) {
      console.log(`[GATEWAY-BOOT] Restoring paired session for ${entry.name}...`);
      getOrInitSocket(entry.name, false).catch((err) => {
        console.error(`[GATEWAY-BOOT] Failed restoring ${entry.name}:`, err.message);
      });
    }
  }
}

server.listen(GATEWAY_PORT, () => {
  console.log(`[GATEWAY-SERVER] Listening on internal port ${GATEWAY_PORT}`);
  restoreExistingSessions();
});