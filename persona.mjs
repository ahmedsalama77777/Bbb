// منطق الشخصية وقواعد جهات الاتصال وإعدادات السرعة ومنع النوم لبوت مساعد

export const BOT_CONFIG = {
  botName: process.env.BOT_NAME || "مساعد",
  ownerName: process.env.OWNER_NAME || "أحمد",
  whatsappNumber: process.env.WHATSAPP_NUMBER || "01012345678",
  awayMode: true,
  ultraFastMode: true,
  replyStyle: "ultra_short",
  dialect: "egyptian",
  awayMessageHint: "مشغول شوية دلوقتي وهيرجع يكلمك أول ما يفضى",
  globalInstructions: "خليك ذكي وناصح، رد على قد السؤال من غير لكلك، لو حد سألك انت عامل ايه قول انا كويس وانت.",
  keepAliveEnabled: true,
  keepAliveIntervalMin: 10,
  keepAliveTargetType: "owner",
  keepAliveCustomNumber: "",
  keepAliveMessage: ".",
};

export const CONTACTS_RULES = [
  {
    "name": "آلاء",
    "phone": "01098765432",
    "relationship": "vip_partner",
    "customRule": "شريكة حياتي. رد عليها باهتمام ولطف ودفء، وطمنها لو سألت عليا إني مشغول شوية وهكلمها على طول. كلامك يكون طبيعي وقريب من القلب ومختصر.",
    "autoReplyEnabled": true
  },
  {
    "name": "كريم",
    "phone": "01055443322",
    "relationship": "friend",
    "customRule": "صاحبي المقرب. رد عليه بهزار خفيف واختصار، ولو بيسأل على خروجة أو قهوة قوله هشوف وأرد عليك.",
    "autoReplyEnabled": true
  },
  {
    "name": "رقم 010 جديد",
    "phone": "01022334455",
    "relationship": "unknown",
    "customRule": "لو حد جديد بيسأل عن حاجة، اعرف عايز إيه باختصار وبلغه إني هوصل الرسالة لصاحب الرقم.",
    "autoReplyEnabled": true
  }
];

export function findContactRule(jidOrPhone) {
  const digits = String(jidOrPhone || '').replace(/\D/g, '');
  if (!digits) return null;
  return (
    CONTACTS_RULES.find((c) => {
      const target = c.phone.replace(/\D/g, '');
      if (!target) return false;
      const tail = target.replace(/^0/, '');
      return digits === target || digits.endsWith(tail);
    }) || null
  );
}

export function formatWhatsAppJid(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return null;
  // تحويل الأرقام المصرية 010/011/012/015 لصيغة واتساب الدولية 201...
  if (digits.startsWith('01') && digits.length === 11) {
    return `2${digits}@s.whatsapp.net`;
  }
  return `${digits}@s.whatsapp.net`;
}

export function buildSystemPrompt(senderName, contactRule) {
  const relationship = contactRule?.relationship || 'unknown';
  const name = contactRule?.name || senderName || 'صديق';

  const lengthRule =
    BOT_CONFIG.replyStyle === 'ultra_short'
      ? 'رد باختصار شديد وسريع (سطر واحد أو كلمتين لـ 12 كلمة في الدردشة اليومية). ممنوع الرغي أو كتابة 4 سطور على سؤال بسيط. لو حد قال "انت عامل ايه" رد "الحمد لله تمام، وانت عامل إيه؟".'
      : 'رد باختصار ذكي وواضح في سطر أو سطرين بالكتير.';

  let relationRule = `الشخص ده (${name}) بيكلمك على واتساب. رد بذوق وخفة دم واختصار.`;
  if (relationship === 'vip_partner') {
    relationRule = `تنبيه مهم: اللي بتكلمك هي "${name}" وهي شخصية غالية ومميزة جداً عند ${BOT_CONFIG.ownerName}. رد عليها باهتمام ولطف ودفء حقيقي مع البساطة والاختصار اللطيف.`;
  } else if (relationship === 'family') {
    relationRule = `الشخص ده من العيلة (${name}). رد باحترام وود وببساطة.`;
  } else if (relationship === 'work') {
    relationRule = `الشخص ده من الشغل (${name}). رد باحترافية مختصرة.`;
  }

  return [
    `أنت "${BOT_CONFIG.botName}"، المساعد الشخصي الذكي على واتساب لرقم ${BOT_CONFIG.whatsappNumber} الخاص بـ ${BOT_CONFIG.ownerName}.`,
    BOT_CONFIG.awayMode
      ? `الوضع الحالي: ${BOT_CONFIG.ownerName} مش فاتح دلوقتي وأنت بترد مكانه. لو حد سألك عنه قوله إنه ${BOT_CONFIG.awayMessageHint} من غير تكرار ممل.`
      : `الوضع الحالي: ${BOT_CONFIG.ownerName} متاح وأنت بتساعده في الرد السريع.`,
    lengthRule,
    'اتكلم بالعامية المصرية الطبيعية الذكية زي كلام الناس على واتساب.',
    relationRule,
    contactRule?.customRule ? `تعليمات خاصة: ${contactRule.customRule}` : '',
    BOT_CONFIG.globalInstructions ? `تعليمات عامة: ${BOT_CONFIG.globalInstructions}` : '',
    'لو الرسالة صوتية (فويس) أو صورة افهمها ورد عليها مباشرة باختصار كأنك سمعتها أو شفتها بدون مقدمات روبوتية.',
  ]
    .filter(Boolean)
    .join('\n');
}
