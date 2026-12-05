import 'dotenv/config';
import http from 'node:http';
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import pino from 'pino';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import {
  BOT_CONFIG,
  buildSystemPrompt,
  findContactRule,
  formatWhatsAppJid,
} from './persona.mjs';

const PORT = Number(process.env.PORT || 3000);
const logger = pino({ level: 'warn' });

const rawApiKey = (process.env.GEMINI_API_KEY || '').trim();
if (!rawApiKey) {
  console.error('خطأ: متغير GEMINI_API_KEY غير موجود في البيئة (Environment Variables).');
  process.exit(1);
}

// دعم المفاتيح الجديدة (AQ.Ab...) والمفاتيح التقليدية (AIza...) عبر SDK الرسمي
const ai = new GoogleGenAI({ apiKey: rawApiKey });

let botActive = true;
let latestQrDataUrl = '';
let connectionStatus = 'جاري تجهيز الاتصال بواتساب...';
let lastKeepAliveAt = null;
let keepAliveTimer = null;
let geminiStatus = `جاهز (${rawApiKey.startsWith('AQ.') ? 'مفتاح AQ حديث' : 'مفتاح قياسي'})`;

// ذاكرة خفيفة (آخر 6 رسائل لكل شات) للسرعة الفائقة وتوفير الرامات
const chatMemory = new Map();
const humanOverrideUntil = new Map();
// حفظ معرفات رسائل النبضة حتى لا يرد البوت على نفسه
const sentPulseIds = new Set();

function pushHistory(jid, role, text) {
  const list = chatMemory.get(jid) || [];
  list.push({ role, text: String(text || '').slice(0, 260) });
  if (list.length > 6) list.shift();
  chatMemory.set(jid, list);
}

async function generateSmartReply({ jid, senderName, text, mediaPart }) {
  const contactRule = findContactRule(jid);
  if (contactRule && contactRule.autoReplyEnabled === false) {
    return null;
  }

  const systemInstruction = buildSystemPrompt(senderName, contactRule);
  const history = chatMemory.get(jid) || [];
  const historyBlock = history
    .map((h) => `${h.role === 'user' ? senderName : BOT_CONFIG.botName}: ${h.text}`)
    .join('\n');

  const parts = [];
  if (historyBlock) {
    parts.push({ text: `سياق الشات:\n${historyBlock}\n\nالرسالة الجديدة:` });
  }
  if (mediaPart) parts.push(mediaPart);
  if (text) {
    parts.push({ text });
  } else if (mediaPart?.inlineData?.mimeType?.startsWith('audio/')) {
    parts.push({ text: 'اسمع الفويس نوت ده ورد باختصار طبيعي.' });
  } else if (mediaPart?.inlineData?.mimeType?.startsWith('image/')) {
    parts.push({ text: 'شوف الصورة دي وعلق عليها باختصار طبيعي.' });
  }

  // ترتيب النماذج مع بديل تلقائي إذا لم يكن نموذج متاحاً على نوع المفتاح الخارجي
  const isTextOnly = !mediaPart;
  const candidateModels =
    BOT_CONFIG.ultraFastMode && isTextOnly
      ? [
          { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
          { model: 'gemini-2.5-flash', thinkingLevel: undefined },
          { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
        ]
      : [
          { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
          { model: 'gemini-2.5-flash', thinkingLevel: undefined },
        ];

  let lastError = null;
  for (const candidate of candidateModels) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const config = { systemInstruction };
        if (candidate.thinkingLevel) {
          config.thinkingConfig = { thinkingLevel: candidate.thinkingLevel };
        }
        const response = await ai.models.generateContent({
          model: candidate.model,
          contents: { parts },
          config,
        });
        const reply = (response.text || '').trim();
        if (reply) {
          geminiStatus = `متصل (${candidate.model})`;
          return reply;
        }
      } catch (err) {
        lastError = err;
        const msg = err?.message || String(err);
        console.error(`محاولة ${candidate.model} (${attempt + 1}) فشلت:`, msg);
        // لو النموذج غير متاح لهذا المفتاح انتقل للنموذج البديل فوراً
        if (msg.includes('404') || msg.includes('NOT_FOUND')) {
          break;
        }
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    }
  }

  geminiStatus = `خطأ في الاتصال: ${lastError?.message || 'غير معروف'}`;
  throw lastError;
}

// نظام منع نوم الاستضافة (Anti-Sleep Keep-Alive) كل X دقائق
function startKeepAliveLoop(sock) {
  if (keepAliveTimer) clearInterval(keepAliveTimer);
  if (!BOT_CONFIG.keepAliveEnabled) return;

  const intervalMs = Math.max(5, BOT_CONFIG.keepAliveIntervalMin) * 60 * 1000;

  keepAliveTimer = setInterval(async () => {
    try {
      // 1. نبضة واتساب (نقطة أو رسالة قصيرة للمالك أو رقم من اختيارك)
      let targetJid = null;
      if (
        BOT_CONFIG.keepAliveTargetType === 'custom' &&
        BOT_CONFIG.keepAliveCustomNumber
      ) {
        targetJid = formatWhatsAppJid(BOT_CONFIG.keepAliveCustomNumber);
      } else if (sock.user?.id) {
        const bareNumber = sock.user.id.split(':')[0].split('@')[0];
        targetJid = `${bareNumber}@s.whatsapp.net`;
      }

      if (targetJid && sock.user) {
        const sent = await sock.sendMessage(targetJid, {
          text: BOT_CONFIG.keepAliveMessage || '.',
        });
        if (sent?.key?.id) {
          sentPulseIds.add(sent.key.id);
          if (sentPulseIds.size > 100) {
            const first = sentPulseIds.values().next().value;
            sentPulseIds.delete(first);
          }
        }
      }

      // 2. HTTP Ping ذاتي لتنشيط سيرفر الاستضافة
      const selfUrl = (
        process.env.PUBLIC_URL ||
        process.env.APP_URL ||
        `http://127.0.0.1:${PORT}`
      ).replace(/\/$/, '');
      await fetch(`${selfUrl}/health`).catch(() => {});

      lastKeepAliveAt = new Date().toISOString();
      console.log('تم إرسال نبضة منع النوم بنجاح:', lastKeepAliveAt);
    } catch (err) {
      console.error('تعذر إرسال نبضة منع النوم:', err?.message || err);
    }
  }, intervalMs);
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        botActive,
        status: connectionStatus,
        geminiStatus,
        keepAliveEnabled: BOT_CONFIG.keepAliveEnabled,
        keepAliveIntervalMin: BOT_CONFIG.keepAliveIntervalMin,
        lastKeepAliveAt,
      }),
    );
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  const qrHtml = latestQrDataUrl
    ? `<img src="${latestQrDataUrl}" alt="WhatsApp QR" style="width:260px;height:260px;border:1px solid #e2e8f0;border-radius:12px;" />`
    : '<p style="color:#475569;">لا يوجد QR حالياً — إما تم الربط بنجاح أو جاري التوليد.</p>';

  res.end(`<!doctype html>
<html lang="ar" dir="rtl">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${BOT_CONFIG.botName} — واتساب</title></head>
<body style="font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;">
  <div style="background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:32px;max-width:420px;width:100%;text-align:center;">
    <h1 style="margin:0 0 8px;font-size:22px;">${BOT_CONFIG.botName} — ربط واتساب</h1>
    <p style="margin:0 0 8px;color:#475569;font-size:14px;">واتساب: ${connectionStatus}</p>
    <p style="margin:0 0 20px;color:#047857;font-size:13px;">الذكاء الاصطناعي: ${geminiStatus}</p>
    ${qrHtml}
    <p style="margin:20px 0 0;color:#64748b;font-size:12px;">افتح واتساب &larr; الأجهزة المرتبطة &larr; ربط جهاز وامسح الكود.</p>
  </div>
</body>
</html>`);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`خادم ${BOT_CONFIG.botName} شغال على بورت ${PORT}`);
});

async function startWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState('./auth_info_baileys');
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    auth: state,
    browser: ['Mosaed Bot', 'Chrome', '1.0.0'],
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      connectionStatus = 'في انتظار مسح رمز QR من واتساب';
      qrcodeTerminal.generate(qr, { small: true });
      latestQrDataUrl = await QRCode.toDataURL(qr);
    }
    if (connection === 'open') {
      latestQrDataUrl = '';
      connectionStatus = 'متصل بواتساب ويعمل الآن';
      console.log('تم ربط واتساب بنجاح!');
      startKeepAliveLoop(sock);
    }
    if (connection === 'close') {
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      connectionStatus = shouldReconnect
        ? 'انقطع الاتصال، جاري إعادة المحاولة...'
        : 'تم تسجيل الخروج. امسح مجلد auth_info_baileys وأعد الربط.';
      if (shouldReconnect) {
        setTimeout(startWhatsApp, 2500);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg.message) continue;
      if (msg.key?.id && sentPulseIds.has(msg.key.id)) continue;

      const jid = msg.key.remoteJid || '';
      if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') continue;

      const msgTimeSec = Number(msg.messageTimestamp || 0);
      if (msgTimeSec && Date.now() / 1000 - msgTimeSec > 120) continue;

      const textBody =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        msg.message.imageMessage?.caption ||
        '';

      if (msg.key.fromMe) {
        const cmd = textBody.trim();
        if (cmd === '!ايقاف') {
          botActive = false;
          await sock.sendMessage(jid, { text: 'تم إيقاف الرد التلقائي مؤقتاً.' });
        } else if (cmd === '!تشغيل') {
          botActive = true;
          await sock.sendMessage(jid, { text: `تم تشغيل ${BOT_CONFIG.botName} من جديد.` });
        } else if (cmd !== (BOT_CONFIG.keepAliveMessage || '.')) {
          humanOverrideUntil.set(jid, Date.now() + 15 * 60 * 1000);
        }
        continue;
      }

      if (!botActive) continue;
      const pausedUntil = humanOverrideUntil.get(jid) || 0;
      if (Date.now() < pausedUntil) continue;

      let mediaPart = null;
      try {
        if (msg.message.audioMessage) {
          const buffer = await downloadMediaMessage(msg, 'buffer', {});
          mediaPart = {
            inlineData: {
              mimeType: msg.message.audioMessage.mimetype || 'audio/ogg',
              data: buffer.toString('base64'),
            },
          };
        } else if (msg.message.imageMessage) {
          const buffer = await downloadMediaMessage(msg, 'buffer', {});
          mediaPart = {
            inlineData: {
              mimeType: msg.message.imageMessage.mimetype || 'image/jpeg',
              data: buffer.toString('base64'),
            },
          };
        }
      } catch (mediaErr) {
        console.error('فشل تحميل الميديا:', mediaErr);
      }

      if (!textBody && !mediaPart) continue;

      const senderName = msg.pushName || jid.split('@')[0];
      void sock.sendPresenceUpdate('composing', jid).catch(() => {});

      try {
        const reply = await generateSmartReply({
          jid,
          senderName,
          text: textBody,
          mediaPart,
        });
        if (reply) {
          pushHistory(jid, 'user', textBody || (mediaPart ? '[رسالة صوتية/صورة]' : ''));
          pushHistory(jid, 'assistant', reply);
          await sock.sendMessage(jid, { text: reply }, { quoted: msg });
        }
      } catch (err) {
        console.error('خطأ في الرد:', err);
      } finally {
        void sock.sendPresenceUpdate('paused', jid).catch(() => {});
      }
    }
  });
}

startWhatsApp().catch((err) => {
  console.error('خطأ أثناء تشغيل واتساب:', err);
});
