import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';

import pino from 'pino';
import fs from 'fs';
import qrcode from 'qrcode-terminal';

const logger = pino({ level: 'silent' });

/*
  ============================
  KONFIGURASI UTAMA
  ============================
*/

// Untuk test otomatis tiap 1 menit, sebaiknya workflow n8n sudah Active/Publish.
const N8N_WEBHOOK_URL = 'https://n8n.puribunda.com/webhook/birthday-doctor-system';

// Kalau masih pakai Listen for test event, pakai ini sementara:
// const N8N_WEBHOOK_URL = 'https://n8n.puribunda.com/webhook-test/birthday-doctor-system';

// Nomor WA Anda sebagai penerima notifikasi.
// 081238292589 => 6281238292589
const ADMIN_NUMBER = '6281238292589';

// Nomor/LID yang dianggap admin.
const ADMIN_ALLOWED_IDS = [
  ADMIN_NUMBER,
  '4595195767455'
];

// Jam reminder pertama normal.
const REMINDER_START_HOUR = 6;

// Jam terakhir pengecekan reminder normal.
const REMINDER_END_HOUR = 23;

const TIMEZONE = 'Asia/Jakarta';

const AUTH_FOLDER = 'auth_info_baileys';

// Untuk test cepat.
const RUN_CHECK_IMMEDIATELY_ON_START = true;

// TEST 1 MENIT.
// true = bot cek n8n setiap 1 menit.
// Setelah test selesai, ubah menjadi false.
const TEST_REPEAT_EVERY_MINUTE = true;
const TEST_INTERVAL_MINUTES = 1;

let sockGlobal = null;
let reminderTimeout = null;
let isCheckingReminder = false;

function onlyDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

function normalizeJid(jid) {
  const value = String(jid || '').trim();

  if (!value || !value.includes('@')) {
    return value;
  }

  const [user, server] = value.split('@');
  const cleanUser = user.split(':')[0];

  return `${cleanUser}@${server}`;
}

function toWhatsappJid(numberOrJid) {
  const value = String(numberOrJid || '').trim();

  if (
    value.endsWith('@s.whatsapp.net') ||
    value.endsWith('@g.us') ||
    value.endsWith('@lid')
  ) {
    return normalizeJid(value);
  }

  const clean = onlyDigits(value);

  if (!clean) {
    return '';
  }

  return `${clean}@s.whatsapp.net`;
}

function getTextMessage(msg) {
  const message = msg.message || {};

  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    message.ephemeralMessage?.message?.conversation ||
    message.ephemeralMessage?.message?.extendedTextMessage?.text ||
    message.ephemeralMessage?.message?.imageMessage?.caption ||
    message.ephemeralMessage?.message?.videoMessage?.caption ||
    message.viewOnceMessage?.message?.imageMessage?.caption ||
    message.viewOnceMessage?.message?.videoMessage?.caption ||
    ''
  );
}

function isOkMessage(text) {
  const clean = String(text || '').trim().toLowerCase();
  return clean === 'ok' || clean === 'oke';
}

function safeStringify(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch (error) {
    return String(value);
  }
}

function isFromAdmin(jid, extraIds = []) {
  const candidates = [
    jid,
    ...extraIds
  ]
    .filter(Boolean)
    .map(value => String(value));

  const candidateDigits = candidates
    .map(value => onlyDigits(value))
    .filter(Boolean);

  const allowedIds = ADMIN_ALLOWED_IDS
    .map(value => onlyDigits(value))
    .filter(Boolean);

  const isAdmin = candidateDigits.some(value => allowedIds.includes(value));

  console.log('\n================ ADMIN CHECK DEBUG ================');
  console.log('Raw candidates:', candidates);
  console.log('Candidate digits:', candidateDigits);
  console.log('Allowed admin IDs:', allowedIds);
  console.log('ADMIN_NUMBER:', ADMIN_NUMBER);
  console.log('Is admin?', isAdmin);
  console.log('===================================================\n');

  return isAdmin;
}

function getJakartaParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });

  const parts = formatter.formatToParts(date);
  const result = {};

  for (const part of parts) {
    if (part.type !== 'literal') {
      result[part.type] = Number(part.value);
    }
  }

  return {
    year: result.year,
    month: result.month,
    day: result.day,
    hour: result.hour,
    minute: result.minute,
    second: result.second
  };
}

function jakartaDateToUtcMs(year, month, day, hour, minute = 0, second = 0) {
  // WIB = UTC+7
  return Date.UTC(year, month - 1, day, hour - 7, minute, second);
}

function getNextJakartaDayParts(currentParts) {
  const todayNoonUtc = jakartaDateToUtcMs(
    currentParts.year,
    currentParts.month,
    currentParts.day,
    12,
    0,
    0
  );

  const tomorrow = new Date(todayNoonUtc + 24 * 60 * 60 * 1000);
  return getJakartaParts(tomorrow);
}

function formatJakartaDateTime(date = new Date()) {
  return date.toLocaleString('sv-SE', {
    timeZone: TIMEZONE
  });
}

function getNextReminderRunDate() {
  // Mode test: cek setiap 1 menit.
  if (TEST_REPEAT_EVERY_MINUTE) {
    return new Date(Date.now() + TEST_INTERVAL_MINUTES * 60 * 1000);
  }

  const nowMs = Date.now();
  const nowParts = getJakartaParts();

  const todayStartMs = jakartaDateToUtcMs(
    nowParts.year,
    nowParts.month,
    nowParts.day,
    REMINDER_START_HOUR,
    0,
    0
  );

  if (nowMs < todayStartMs) {
    return new Date(todayStartMs);
  }

  if (nowParts.hour >= REMINDER_END_HOUR) {
    const tomorrowParts = getNextJakartaDayParts(nowParts);

    return new Date(
      jakartaDateToUtcMs(
        tomorrowParts.year,
        tomorrowParts.month,
        tomorrowParts.day,
        REMINDER_START_HOUR,
        0,
        0
      )
    );
  }

  const nextHour = nowParts.hour + 1;

  return new Date(
    jakartaDateToUtcMs(
      nowParts.year,
      nowParts.month,
      nowParts.day,
      nextHour,
      0,
      0
    )
  );
}

function normalizeN8nResult(result) {
  if (Array.isArray(result)) {
    return result[0] || { send: false };
  }

  if (result && typeof result === 'object') {
    return result;
  }

  return { send: false };
}

async function callN8n(payload) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);

  console.log('\n================ KIRIM KE N8N ================');
  console.log('URL:', N8N_WEBHOOK_URL);
  console.log('Payload:', safeStringify(payload));
  console.log('==============================================\n');

  try {
    const response = await fetch(N8N_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    let rawResult = await response.text();
    rawResult = String(rawResult || '').trim();

    console.log('\n================ RESPONSE DARI N8N ================');
    console.log('HTTP Status:', response.status);
    console.log('Raw Result:', rawResult);
    console.log('===================================================\n');

    if (!response.ok) {
      console.error('❌ n8n error:', response.status, rawResult);

      return {
        send: false,
        error: true,
        status: response.status
      };
    }

    if (!rawResult) {
      return {
        send: false,
        reason: 'Response n8n kosong'
      };
    }

    try {
      let result = JSON.parse(rawResult);

      if (typeof result === 'string') {
        result = JSON.parse(result);
      }

      return normalizeN8nResult(result);
    } catch (error) {
      console.error('❌ Response n8n bukan JSON valid:');
      console.error(rawResult);

      return {
        send: false,
        error: true,
        reason: 'Response n8n bukan JSON valid'
      };
    }
  } catch (error) {
    console.error('❌ Gagal menghubungi n8n:', error.message);

    return {
      send: false,
      error: true,
      reason: 'Gagal menghubungi n8n'
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function sendWhatsAppFromN8nResult(result) {
  if (!sockGlobal) {
    console.log('⚠️ WhatsApp belum terhubung, pesan tidak dikirim.');
    return;
  }

  if (!result || !result.send) {
    console.log('ℹ️ Tidak ada notifikasi yang perlu dikirim.');

    if (result?.reason) {
      console.log('Reason:', result.reason);
    }

    return;
  }

  const to = result.to || ADMIN_NUMBER;
  const message = result.message || '';

  if (!message) {
    console.log('⚠️ n8n mengirim send=true tapi message kosong.');
    return;
  }

  const targetJid = toWhatsappJid(to);

  if (!targetJid) {
    console.log('⚠️ Nomor tujuan tidak valid:', to);
    return;
  }

  await sockGlobal.sendMessage(targetJid, {
    text: String(message)
  });

  console.log(`✅ Notifikasi WhatsApp dikirim ke ${targetJid}`);
}

async function checkBirthdayReminder() {
  if (isCheckingReminder) {
    console.log('⏳ Cek reminder sebelumnya masih berjalan, skip dulu.');
    return;
  }

  isCheckingReminder = true;

  try {
    const nowJakarta = formatJakartaDateTime();

    console.log(`🔎 Mengecek reminder ulang tahun ke n8n... (${nowJakarta})`);

    const result = await callN8n({
      event_type: 'reminder_check',
      admin_number: ADMIN_NUMBER,
      timestamp: Date.now()
    });

    console.log('✅ Response reminder_check dari n8n:', result);

    await sendWhatsAppFromN8nResult(result);
  } catch (error) {
    console.error('❌ Gagal cek reminder ulang tahun:', error);
  } finally {
    isCheckingReminder = false;
  }
}

function scheduleNextReminderCheck() {
  if (reminderTimeout) {
    clearTimeout(reminderTimeout);
    reminderTimeout = null;
  }

  const nextRunDate = getNextReminderRunDate();
  const delayMs = Math.max(1000, nextRunDate.getTime() - Date.now());

  if (TEST_REPEAT_EVERY_MINUTE) {
    console.log(
      `⏰ MODE TEST aktif. Cek berikutnya: ${formatJakartaDateTime(nextRunDate)} WIB`
    );
  } else {
    console.log(
      `⏰ Jadwal cek berikutnya: ${formatJakartaDateTime(nextRunDate)} WIB`
    );
  }

  reminderTimeout = setTimeout(async () => {
    await checkBirthdayReminder();
    scheduleNextReminderCheck();
  }, delayMs);
}

function startReminderScheduler() {
  if (reminderTimeout) {
    clearTimeout(reminderTimeout);
    reminderTimeout = null;
  }

  if (TEST_REPEAT_EVERY_MINUTE) {
    console.log(
      `🧪 MODE TEST aktif. Bot akan cek n8n setiap ${TEST_INTERVAL_MINUTES} menit.`
    );
  } else {
    console.log(
      `⏰ Scheduler aktif. Bot akan cek setiap jam mulai ${String(REMINDER_START_HOUR).padStart(2, '0')}.00 WIB.`
    );
  }

  if (RUN_CHECK_IMMEDIATELY_ON_START) {
    setTimeout(() => {
      checkBirthdayReminder();
    }, 10000);
  }

  scheduleNextReminderCheck();
}

function stopReminderScheduler() {
  if (reminderTimeout) {
    clearTimeout(reminderTimeout);
    reminderTimeout = null;
  }
}

async function sendOkReplyToN8n(senderJid, textOriginal) {
  try {
    const result = await callN8n({
      event_type: 'ok_reply',
      text: textOriginal,
      admin_number: ADMIN_NUMBER,

      // Pakai ADMIN_NUMBER supaya n8n tidak bingung dengan LID.
      sender_number: ADMIN_NUMBER,

      // Data debug tambahan.
      sender_raw: senderJid,
      real_sender_number: onlyDigits(senderJid),

      timestamp: Date.now()
    });

    console.log('✅ Response ok_reply dari n8n:', result);

    // Bot sengaja tidak membalas chat WA.
  } catch (error) {
    console.error('❌ Gagal kirim ok_reply ke n8n:', error);
  }
}

async function connectToWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);

  const { version } = await fetchLatestBaileysVersion();

  console.log(`✅ Menggunakan Baileys v${version.join('.')}`);

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    markOnlineOnConnect: true,
    syncFullHistory: false
  });

  sockGlobal = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n📱 QR CODE SIAP! Scan pakai WhatsApp di HP kamu:\n');
      qrcode.generate(qr, { small: true });
      console.log('\n🔗 Scan QR di atas ini.');
    }

    if (connection === 'open') {
      console.log('\n✅ Bot berhasil terhubung!');
      console.log(`👤 Terhubung sebagai: ${sock.user?.name || sock.user?.id}`);
      console.log('🟢 Data sock.user:', sock.user);

      startReminderScheduler();
    }

    if (connection === 'close') {
      sockGlobal = null;
      stopReminderScheduler();

      const reason = lastDisconnect?.error?.output?.statusCode;

      console.log(`❌ Koneksi terputus. Kode: ${reason}`);

      if (reason !== DisconnectReason.loggedOut) {
        console.log('🔄 Reconnecting dalam 5 detik...');
        setTimeout(connectToWhatsApp, 5000);
      } else {
        console.log('🚫 Logout terdeteksi. Menghapus sesi lama...');

        try {
          fs.rmSync(AUTH_FOLDER, {
            recursive: true,
            force: true
          });

          console.log(`✅ Folder "${AUTH_FOLDER}" berhasil dihapus. Siap scan ulang.`);
        } catch (err) {
          console.error(`❌ Gagal menghapus folder ${AUTH_FOLDER}:`, err);
        }

        console.log('🔄 Bot akan restart untuk generate QR ulang...');
        setTimeout(() => process.exit(0), 2000);
      }
    }
  });

  sock.ev.on('messages.upsert', async (m) => {
    const msg = m.messages?.[0];

    if (!msg) {
      return;
    }

    if (msg.key.fromMe) {
      return;
    }

    const from = normalizeJid(msg.key.remoteJid || '');
    const textOriginal = getTextMessage(msg).trim();

    const debugIds = [
      msg.key.remoteJid,
      msg.key.participant,
      msg.key.senderLid,
      msg.key.participantLid,
      msg.key.remoteJidAlt,
      msg.key.participantAlt,
      msg.key.senderPn,
      msg.key.participantPn
    ];

    console.log('\n================ INCOMING MESSAGE DEBUG ================');
    console.log('msg.key:', safeStringify(msg.key));
    console.log('remoteJid:', msg.key.remoteJid);
    console.log('participant:', msg.key.participant);
    console.log('senderLid:', msg.key.senderLid);
    console.log('participantLid:', msg.key.participantLid);
    console.log('remoteJidAlt:', msg.key.remoteJidAlt);
    console.log('participantAlt:', msg.key.participantAlt);
    console.log('senderPn:', msg.key.senderPn);
    console.log('participantPn:', msg.key.participantPn);
    console.log('from normalized:', from);
    console.log('from digits:', onlyDigits(from));
    console.log('textOriginal:', textOriginal);
    console.log('pushName:', msg.pushName);
    console.log('messageTimestamp:', msg.messageTimestamp);
    console.log('========================================================\n');

    if (!from) {
      return;
    }

    if (from.endsWith('@g.us')) {
      console.log(`🔇 Pesan grup diabaikan: ${from}`);
      return;
    }

    if (!textOriginal) {
      console.log('🔇 Pesan kosong / tidak terbaca, diabaikan.');
      return;
    }

    if (!isOkMessage(textOriginal)) {
      console.log(`🔇 Pesan diabaikan karena bukan OK: ${textOriginal}`);
      return;
    }

    if (!isFromAdmin(from, debugIds)) {
      console.log(`🔇 Pesan OK diabaikan karena bukan admin: ${from}`);
      return;
    }

    console.log(`✅ Pesan OK diterima dari admin: ${from}`);

    await sendOkReplyToN8n(from, textOriginal);
  });

  return sock;
}

connectToWhatsApp().catch(console.error);