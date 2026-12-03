import type { AppEnv } from "./env";
import { getDailyNeuronStatus } from "./analytics";
import {
  addUsage,
  createBooking,
  findLatestBookingForChat,
  getDueAiTodos,
  getDueFollowups,
  getEnabledRules,
  getNotes,
  getTodos,
  insertMessage,
  recentMessages,
  updateBooking,
  updateTodo,
  upsertBookingTodo,
  upsertChat,
  type Booking,
  type BookingStatus,
  type FollowupType,
  type Rule,
  type StoredMessage,
} from "./db";
import { buildSystemPrompt } from "./persona";
import { getProvider, type ChatMessage } from "./providers";
import { NeuronQuotaExceededError } from "./providers/workers-ai";
import { getSettings, type Settings } from "./settings";
import { handleCommand } from "./modules/commands";

/** A WhatsApp message as forwarded by the gateway. */
export interface IncomingMessage {
  id: string;
  chatId: string;
  chatName?: string | null;
  isGroup: boolean;
  /** The owner's own "Message yourself" chat. */
  isSelfChat: boolean;
  fromMe: boolean;
  senderPhone?: string | null;
  senderName?: string | null;
  text: string;
  /** Nyra Rose's number was @mentioned, or the message replies to her. */
  mentioned?: boolean;
  timestamp?: number;
  /** True if delivered from offline reconnect backlog (>10m old) — capture lead in CRM, skip instant reply. */
  backlogOnly?: boolean;
  /** True if client sent media/voice without text caption — capture lead in CRM safely. */
  mediaOnly?: boolean;
}

export function resolveWhatsAppJid(chatId?: string | null, phone?: string | null): string | null {
  const rawChat = (chatId || "").trim();
  const cleanPhone = (phone || "").replace(/\D/g, "");
  const chatDigits = (rawChat.includes("@") ? rawChat.split("@")[0] : rawChat).replace(/\D/g, "");

  if (rawChat.endsWith("@s.whatsapp.net")) return rawChat;
  if (rawChat.endsWith("@lid")) {
    // Only use @s.whatsapp.net if we have a resolved real phone number distinct from the LID id
    if (cleanPhone.length >= 7 && cleanPhone !== chatDigits) {
      return `${cleanPhone}@s.whatsapp.net`;
    }
    return rawChat;
  }
  if (cleanPhone.length >= 7) return `${cleanPhone}@s.whatsapp.net`;
  if (chatDigits.length >= 7) return `${chatDigits}@s.whatsapp.net`;
  return null;
}

export type Decision =
  | { action: "reply"; reply: string; extra_replies?: string[]; model?: string; neurons?: number }
  | { action: "ignore"; reason: string };

export function extractFirstName(name?: string | null): string | null {
  if (!name) return null;
  // Replace non-alphanumeric separators, punctuation and emojis with spaces
  const clean = name.replace(/[^\p{L}\p{N}\s'-]/gu, " ").trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  if (
    lower === "new lead" ||
    lower === "dashboard lead" ||
    lower === "unknown" ||
    lower === "null" ||
    lower === "undefined" ||
    lower === "there" ||
    lower === "mate" ||
    lower === "mates"
  ) {
    return null;
  }
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  const first = parts[0];
  // Discard if first part consists only of digits or phone formatting characters
  if (/^[\d+_-]+$/.test(first)) return null;
  if (first.length >= 2 && first.length <= 25) {
    return first.charAt(0).toUpperCase() + first.slice(1);
  }
  return null;
}

export function buildFirstContactMsg1(name?: string | null): string {
  const firstName = extractFirstName(name);
  const greeting = firstName ? `Hey ${firstName}!` : `Hey!`;
  return (
    `${greeting} Thanks for reaching out to VIDMOX!\n\n` +
    `You can book a quick call with our CSO directly using the link below to discuss your video editing /website needs ☺️:\n` +
    `https://calendly.com/armaan-gineus/30min`
  );
}

export const FIRST_CONTACT_MSG_1 = buildFirstContactMsg1(null);

export const FIRST_CONTACT_MSG_2 =
  "Its Nyra rose here from vidmox would love to help you with your videos. Can i know around which niche you are looking to create content?";

function matchesTriggers(text: string, triggers: string): boolean {
  const words = triggers.split(/[,;\n]/).map((t) => t.trim().toLowerCase()).filter(Boolean);
  const lower = text.toLowerCase();
  return words.some((word) => lower.includes(word));
}

export function isInstantReplyPaused(s: Settings, chatId?: string | null, senderPhone?: string | null): boolean {
  if (s.instantReplyPaused) return true;
  if (!Array.isArray(s.pausedInstantChats) || s.pausedInstantChats.length === 0) return false;
  const cleanChatPhone = (chatId?.includes("@") ? chatId.split("@")[0] : chatId || "").replace(/\D/g, "");
  const cleanSender = (senderPhone || "").replace(/\D/g, "");
  return s.pausedInstantChats.some(
    (p) => (cleanChatPhone && p === cleanChatPhone) || (cleanSender && p === cleanSender),
  );
}

/** Decide whether Nyra Rose should answer, without touching the DB or AI. */
export function shouldAnswer(s: Settings, m: IncomingMessage): { ok: true } | { ok: false; reason: string } {
  if (!s.enabled) return { ok: false, reason: "disabled" };
  if (!m.text.trim()) return { ok: false, reason: "empty" };
  if (m.fromMe && !m.isSelfChat) return { ok: false, reason: "own outgoing message" };

  if (m.isGroup) {
    if (!s.groupsEnabled) return { ok: false, reason: "groups disabled" };
    const lower = m.text.toLowerCase();
    const triggered = m.mentioned || s.triggerWords.some((w) => lower.includes(w));
    return triggered ? { ok: true } : { ok: false, reason: "not addressed in group" };
  }

  if (m.isSelfChat) return { ok: true };
  if (s.replyMode === "everyone") return { ok: true };
  if (s.replyMode === "allowlist" && m.senderPhone && s.allowlist.includes(m.senderPhone.replace(/\D/g, ""))) return { ok: true };
  return { ok: false, reason: `not allowed by reply mode "${s.replyMode}"` };
}

export async function handleIncoming(env: AppEnv, m: IncomingMessage): Promise<Decision> {
  const s = await getSettings(env);
  const verdict = shouldAnswer(s, m);
  if (!verdict.ok) return { action: "ignore", reason: verdict.reason };

  const { muted } = await upsertChat(env, m.chatId, m.chatName ?? m.senderName ?? null, m.isGroup);
  if (muted) return { action: "ignore", reason: "chat muted" };

  const instantPaused = isInstantReplyPaused(s, m.chatId, m.senderPhone);

  // 1. Built-in command dispatcher (/help, /note, /todo, /status, /reset)
  if (!instantPaused && !m.backlogOnly && !m.mediaOnly) {
    const cmdResult = await handleCommand(env, m.chatId, m.text);
    if (cmdResult.handled && cmdResult.reply) {
      return { action: "reply", reply: cmdResult.reply, model: "system:command", neurons: 0 };
    }
  }

  const msgId = `wa:${m.chatId}:${m.id}`;
  const isNew = await insertMessage(env, {
    id: msgId,
    chat_id: m.chatId,
    role: "user",
    sender: m.senderPhone ?? null,
    sender_name: m.senderName ?? null,
    content: m.text,
    source: "whatsapp",
    created_at: m.timestamp ?? Date.now(),
  });
  if (!isNew) return { action: "ignore", reason: "duplicate delivery" };

  // 2. Ensure WhatsApp 1-on-1 leads are ALWAYS logged and updated in the CRM
  if (!m.isGroup) {
    try {
      const existingBooking = await findLatestBookingForChat(env, m.chatId, m.senderPhone).catch(() => null);
      const isAlreadyBooked = existingBooking && (existingBooking.status === "booked" || existingBooking.status === "confirmed");
      const cleanPhone = (m.senderPhone || (m.chatId.includes("@") ? m.chatId.split("@")[0] : "")).replace(/[^0-9]/g, "");
      const detectedTz = detectTimezoneFromPhone(cleanPhone || m.chatId);
      const nowMs = Date.now();
      const clientName = m.chatName || m.senderName || "New Lead";

      if (!existingBooking) {
        const newBooking = await createBooking(env, {
          chat_id: m.chatId,
          client_name: clientName,
          phone: cleanPhone || null,
          timezone: detectedTz?.code || "BD",
          status: "lead",
          followup_type: "auto",
          next_followup_at: nowMs + 2 * 3600 * 1000,
          followup_interval_hours: 2,
          last_client_reply_at: nowMs,
          source: "whatsapp",
          notes: m.mediaOnly ? "New lead sent media/voice inquiry via WhatsApp." : "New lead reached out via WhatsApp.",
        });
        await syncBookingToTodo(env, newBooking, nowMs);
      } else if (!isAlreadyBooked) {
        const updated = await updateBooking(env, existingBooking.id, {
          status: existingBooking.status === "fake_lead" ? "lead" : existingBooking.status,
          last_client_reply_at: nowMs,
          followup_count: 0,
          next_followup_at: nowMs + 2 * 3600 * 1000,
          followup_interval_hours: 2,
          followup_type: existingBooking.followup_type === "rejected" ? "auto" : existingBooking.followup_type,
        });
        await syncBookingToTodo(env, updated, nowMs);
      }
    } catch (err) {
      console.warn("Failed ensuring lead booking in CRM:", err);
    }
  }

  // If this came from a post-downtime reconnect backlog (>10m old), lead is captured — do not send stale auto-reply
  if (m.backlogOnly) {
    return { action: "ignore", reason: "backlog-lead-captured" };
  }

  // Check daily 10,000 Free Neuron quota before initiating automated WhatsApp replies
  const quota = await getDailyNeuronStatus(env).catch(() => null);
  const quotaPaused = Boolean(s.autoStopAtFreeLimit !== false && quota?.limitReached);

  // 3. First contact welcome sequence for new leads reaching out on WhatsApp
  if (!m.isGroup && !instantPaused && !quotaPaused) {
    const priorAssistant = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM messages WHERE chat_id = ? AND role = 'assistant'"
    )
      .bind(m.chatId)
      .first<{ cnt: number }>();

    const isFirstContact = !priorAssistant || priorAssistant.cnt === 0;
    if (isFirstContact) {
      const existingBooking = await findLatestBookingForChat(env, m.chatId, m.senderPhone).catch(() => null);
      const isAlreadyBooked = existingBooking && (existingBooking.status === "booked" || existingBooking.status === "confirmed");

      if (!isAlreadyBooked) {
        const nowMs = Date.now();
        const msg1 = buildFirstContactMsg1(m.senderName || m.chatName);

        await insertMessage(env, {
          id: `welcome:1:${crypto.randomUUID()}`,
          chat_id: m.chatId,
          role: "assistant",
          sender: null,
          sender_name: "Nyra Rose",
          content: msg1,
          source: "whatsapp",
          model: "system:welcome",
          neurons: 0,
          created_at: nowMs,
        });

        await insertMessage(env, {
          id: `welcome:2:${crypto.randomUUID()}`,
          chat_id: m.chatId,
          role: "assistant",
          sender: null,
          sender_name: "Nyra Rose",
          content: FIRST_CONTACT_MSG_2,
          source: "whatsapp",
          model: "system:welcome",
          neurons: 0,
          created_at: nowMs + 1000,
        });

        return {
          action: "reply",
          reply: msg1,
          extra_replies: [FIRST_CONTACT_MSG_2],
          model: "system:welcome",
          neurons: 0,
        };
      }
    }
  }

  // 3. Rule Book check: instant reply triggers (free, 0 Neurons) — skipped if instant reply is paused
  const rules = await getEnabledRules(env);
  if (!instantPaused) {
    const instantMatch = rules.find((r) => r.type === "instant" && matchesTriggers(m.text, r.triggers));
    if (instantMatch) {
      const reply = instantMatch.response;
      await insertMessage(env, {
        id: `rule:${crypto.randomUUID()}`,
        chat_id: m.chatId,
        role: "assistant",
        sender: null,
        sender_name: "Nyra Rose",
        content: reply,
        source: "whatsapp",
        model: "rulebook:instant",
        neurons: 0,
        created_at: Date.now(),
      });
      return { action: "reply", reply, model: "rulebook:instant", neurons: 0 };
    }
  }

  return generateReply(env, s, rules, {
    chatId: m.chatId,
    chatName: m.chatName ?? undefined,
    senderPhone: m.senderPhone ?? undefined,
    isGroup: m.isGroup,
    excludeId: msgId,
    userContent: m.isGroup && m.senderName ? `${m.senderName}: ${m.text}` : m.text,
    source: "whatsapp",
  });
}

/** Chat from the dashboard's "Talk to Nyra Rose" box. Skips WhatsApp delivery filters. */
export async function handleDashboardChat(env: AppEnv, text: string): Promise<Decision> {
  const s = await getSettings(env);
  const chatId = "dashboard";
  await upsertChat(env, chatId, "Dashboard", false);

  // Command dispatcher
  const cmdResult = await handleCommand(env, chatId, text);
  if (cmdResult.handled && cmdResult.reply) {
    return { action: "reply", reply: cmdResult.reply, model: "system:command", neurons: 0 };
  }

  const msgId = `dash:${crypto.randomUUID()}`;
  await insertMessage(env, {
    id: msgId,
    chat_id: chatId,
    role: "user",
    sender: null,
    sender_name: "You",
    content: text,
    source: "dashboard",
    created_at: Date.now(),
  });

  const priorAssistant = await env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM messages WHERE chat_id = ? AND role = 'assistant'"
  )
    .bind(chatId)
    .first<{ cnt: number }>();

  if (!priorAssistant || priorAssistant.cnt === 0) {
    const nowMs = Date.now();
    await insertMessage(env, {
      id: `welcome:dash:1:${crypto.randomUUID()}`,
      chat_id: chatId,
      role: "assistant",
      sender: null,
      sender_name: "Nyra Rose",
      content: FIRST_CONTACT_MSG_1,
      source: "dashboard",
      model: "system:welcome",
      neurons: 0,
      created_at: nowMs,
    });

    await insertMessage(env, {
      id: `welcome:dash:2:${crypto.randomUUID()}`,
      chat_id: chatId,
      role: "assistant",
      sender: null,
      sender_name: "Nyra Rose",
      content: FIRST_CONTACT_MSG_2,
      source: "dashboard",
      model: "system:welcome",
      neurons: 0,
      created_at: nowMs + 1000,
    });

    return {
      action: "reply",
      reply: FIRST_CONTACT_MSG_1,
      extra_replies: [FIRST_CONTACT_MSG_2],
      model: "system:welcome",
      neurons: 0,
    };
  }

  const rules = await getEnabledRules(env);
  const instantMatch = rules.find((r) => r.type === "instant" && matchesTriggers(text, r.triggers));
  if (instantMatch) {
    const reply = instantMatch.response;
    await insertMessage(env, {
      id: `rule:${crypto.randomUUID()}`,
      chat_id: chatId,
      role: "assistant",
      sender: null,
      sender_name: "Nyra Rose",
      content: reply,
      source: "dashboard",
      model: "rulebook:instant",
      neurons: 0,
      created_at: Date.now(),
    });
    return { action: "reply", reply, model: "rulebook:instant", neurons: 0 };
  }

  return generateReply(env, s, rules, {
    chatId,
    chatName: "Dashboard Lead",
    senderPhone: undefined,
    isGroup: false,
    excludeId: msgId,
    userContent: text,
    source: "dashboard",
  });
}

// ─── Time Parsing, Phone Timezone Detection & Follow-Up Scheduling Engine ─────

export interface DetectedTimezone {
  code: string;        // e.g. "AEST", "BD", "EST", "GMT", "IST"
  label: string;       // e.g. "Australian Time (AEST, GMT+10)"
  country: string;     // e.g. "Australia"
  offsetHours: number; // e.g. 10, 6, -5, 0, 5.5
}

const PHONE_PREFIX_TIMEZONES: Array<{ prefix: string; tz: DetectedTimezone }> = [
  // 3-digit country codes first
  { prefix: "880", tz: { code: "BD", label: "Bangladesh Time (BD, GMT+6)", country: "Bangladesh", offsetHours: 6 } },
  { prefix: "971", tz: { code: "GST", label: "UAE / Dubai Time (GMT+4)", country: "UAE", offsetHours: 4 } },
  { prefix: "966", tz: { code: "AST", label: "Saudi Arabia Time (GMT+3)", country: "Saudi Arabia", offsetHours: 3 } },
  { prefix: "974", tz: { code: "AST", label: "Qatar Time (GMT+3)", country: "Qatar", offsetHours: 3 } },
  { prefix: "965", tz: { code: "AST", label: "Kuwait Time (GMT+3)", country: "Kuwait", offsetHours: 3 } },
  { prefix: "968", tz: { code: "GST", label: "Oman Time (GMT+4)", country: "Oman", offsetHours: 4 } },
  { prefix: "973", tz: { code: "AST", label: "Bahrain Time (GMT+3)", country: "Bahrain", offsetHours: 3 } },
  { prefix: "234", tz: { code: "WAT", label: "Nigeria Time (WAT, GMT+1)", country: "Nigeria", offsetHours: 1 } },
  { prefix: "254", tz: { code: "EAT", label: "Kenya Time (EAT, GMT+3)", country: "Kenya", offsetHours: 3 } },
  { prefix: "353", tz: { code: "GMT", label: "Ireland Time (GMT)", country: "Ireland", offsetHours: 0 } },
  { prefix: "351", tz: { code: "WET", label: "Portugal Time (GMT)", country: "Portugal", offsetHours: 0 } },
  { prefix: "358", tz: { code: "EET", label: "Finland Time (EET, GMT+2)", country: "Finland", offsetHours: 2 } },
  { prefix: "852", tz: { code: "HKT", label: "Hong Kong Time (HKT, GMT+8)", country: "Hong Kong", offsetHours: 8 } },
  { prefix: "886", tz: { code: "CST", label: "Taiwan Time (GMT+8)", country: "Taiwan", offsetHours: 8 } },
  // 2-digit country codes
  { prefix: "61", tz: { code: "AEST", label: "Australian Time (AEST, GMT+10)", country: "Australia", offsetHours: 10 } },
  { prefix: "64", tz: { code: "NZST", label: "New Zealand Time (NZST, GMT+12)", country: "New Zealand", offsetHours: 12 } },
  { prefix: "44", tz: { code: "GMT", label: "UK Time (GMT)", country: "United Kingdom", offsetHours: 0 } },
  { prefix: "91", tz: { code: "IST", label: "India Time (IST, GMT+5:30)", country: "India", offsetHours: 5.5 } },
  { prefix: "92", tz: { code: "PKT", label: "Pakistan Time (PKT, GMT+5)", country: "Pakistan", offsetHours: 5 } },
  { prefix: "65", tz: { code: "SGT", label: "Singapore Time (SGT, GMT+8)", country: "Singapore", offsetHours: 8 } },
  { prefix: "60", tz: { code: "MYT", label: "Malaysia Time (MYT, GMT+8)", country: "Malaysia", offsetHours: 8 } },
  { prefix: "63", tz: { code: "PHT", label: "Philippines Time (PHT, GMT+8)", country: "Philippines", offsetHours: 8 } },
  { prefix: "62", tz: { code: "WIB", label: "Indonesia Time (WIB, GMT+7)", country: "Indonesia", offsetHours: 7 } },
  { prefix: "66", tz: { code: "ICT", label: "Thailand Time (ICT, GMT+7)", country: "Thailand", offsetHours: 7 } },
  { prefix: "84", tz: { code: "ICT", label: "Vietnam Time (ICT, GMT+7)", country: "Vietnam", offsetHours: 7 } },
  { prefix: "81", tz: { code: "JST", label: "Japan Time (JST, GMT+9)", country: "Japan", offsetHours: 9 } },
  { prefix: "82", tz: { code: "KST", label: "South Korea Time (KST, GMT+9)", country: "South Korea", offsetHours: 9 } },
  { prefix: "86", tz: { code: "CST", label: "China Time (CST, GMT+8)", country: "China", offsetHours: 8 } },
  { prefix: "49", tz: { code: "CET", label: "German / Central European Time (CET, GMT+1)", country: "Germany", offsetHours: 1 } },
  { prefix: "33", tz: { code: "CET", label: "French / Central European Time (CET, GMT+1)", country: "France", offsetHours: 1 } },
  { prefix: "39", tz: { code: "CET", label: "Italian / Central European Time (CET, GMT+1)", country: "Italy", offsetHours: 1 } },
  { prefix: "34", tz: { code: "CET", label: "Spanish / Central European Time (CET, GMT+1)", country: "Spain", offsetHours: 1 } },
  { prefix: "31", tz: { code: "CET", label: "Netherlands Time (CET, GMT+1)", country: "Netherlands", offsetHours: 1 } },
  { prefix: "32", tz: { code: "CET", label: "Belgium Time (CET, GMT+1)", country: "Belgium", offsetHours: 1 } },
  { prefix: "41", tz: { code: "CET", label: "Switzerland Time (CET, GMT+1)", country: "Switzerland", offsetHours: 1 } },
  { prefix: "43", tz: { code: "CET", label: "Austria Time (CET, GMT+1)", country: "Austria", offsetHours: 1 } },
  { prefix: "46", tz: { code: "CET", label: "Sweden Time (CET, GMT+1)", country: "Sweden", offsetHours: 1 } },
  { prefix: "47", tz: { code: "CET", label: "Norway Time (CET, GMT+1)", country: "Norway", offsetHours: 1 } },
  { prefix: "45", tz: { code: "CET", label: "Denmark Time (CET, GMT+1)", country: "Denmark", offsetHours: 1 } },
  { prefix: "48", tz: { code: "CET", label: "Poland Time (CET, GMT+1)", country: "Poland", offsetHours: 1 } },
  { prefix: "90", tz: { code: "TRT", label: "Turkey Time (TRT, GMT+3)", country: "Turkey", offsetHours: 3 } },
  { prefix: "20", tz: { code: "EET", label: "Egypt Time (EET, GMT+2)", country: "Egypt", offsetHours: 2 } },
  { prefix: "27", tz: { code: "SAST", label: "South Africa Time (SAST, GMT+2)", country: "South Africa", offsetHours: 2 } },
  { prefix: "55", tz: { code: "BRT", label: "Brazil Time (BRT, GMT-3)", country: "Brazil", offsetHours: -3 } },
  { prefix: "52", tz: { code: "CST", label: "Mexico Time (CST, GMT-6)", country: "Mexico", offsetHours: -6 } },
  { prefix: "54", tz: { code: "ART", label: "Argentina Time (ART, GMT-3)", country: "Argentina", offsetHours: -3 } },
  { prefix: "57", tz: { code: "COT", label: "Colombia Time (COT, GMT-5)", country: "Colombia", offsetHours: -5 } },
  // 1-digit country codes
  { prefix: "1", tz: { code: "EST", label: "US/Canada Eastern Time (EST, GMT-5)", country: "USA/Canada", offsetHours: -5 } },
];

/**
 * Automatically detects the client's timezone from their WhatsApp phone number or JID.
 */
export function detectTimezoneFromPhone(phoneOrChatId?: string | null): DetectedTimezone | null {
  if (!phoneOrChatId) return null;
  const raw = phoneOrChatId.split("@")[0].replace(/\D/g, "");
  if (raw.length < 7) return null;
  const digits = raw.startsWith("00") ? raw.slice(2) : raw;
  for (const item of PHONE_PREFIX_TIMEZONES) {
    if (digits.startsWith(item.prefix)) {
      return item.tz;
    }
  }
  return null;
}

export function getTimezoneOffsetHours(tz?: string | null, phoneFallback?: string | null): number {
  const u = (tz || "").toUpperCase().trim();
  if (u) {
    // Check explicit GMT+X / UTC-X offset first
    const offsetMatch = u.match(/(?:GMT|UTC)\s*([+-]\d{1,2})(?::(\d{2}))?/i);
    if (offsetMatch) {
      const hrs = parseInt(offsetMatch[1], 10);
      const mins = offsetMatch[2] ? parseInt(offsetMatch[2], 10) / 60 : 0;
      return hrs >= 0 ? hrs + mins : hrs - mins;
    }
    if (u.includes("AEDT")) return 11;
    if (u.includes("AEST") || u.includes("AUSTRAL") || u.includes("SYDNEY") || u.includes("MELBOURNE")) return 10;
    if (u.includes("ACST")) return 9.5;
    if (u.includes("AWST") || u.includes("PERTH")) return 8;
    if (u.includes("NZST") || u.includes("NEW ZEALAND")) return 12;
    if (u.includes("JST") || u.includes("JAPAN") || u.includes("KST") || u.includes("KOREA")) return 9;
    if (u.includes("SGT") || u.includes("SINGAPORE") || u.includes("MYT") || u.includes("MALAYSIA") || u.includes("PHT") || u.includes("HKT")) return 8;
    if (u.includes("ICT") || u.includes("WIB") || u.includes("THAI") || u.includes("INDONESIA")) return 7;
    if (u.includes("BDT") || u === "BD" || u.includes("BANGLADESH") || u.includes("DHAKA")) return 6;
    if (u.includes("IST") || u.includes("INDIA")) return 5.5;
    if (u.includes("PKT") || u.includes("PAKISTAN")) return 5;
    if (u.includes("GST") || u.includes("UAE") || u.includes("DUBAI")) return 4;
    if (u.includes("AST") || u.includes("SAUDI") || u.includes("QATAR") || u.includes("KUWAIT") || u.includes("TRT") || u.includes("EAT")) return 3;
    if (u.includes("EET") || u.includes("SAST")) return 2;
    if (u.includes("CET") || u.includes("EUROPE") || u.includes("GERMAN") || u.includes("FRANCE") || u.includes("WAT")) return 1;
    if (u === "GMT" || u === "UTC" || u.includes("UK") || u.includes("LONDON") || u.includes("WET")) return 0;
    if (u.includes("BRT") || u.includes("BRAZIL") || u.includes("ART")) return -3;
    if (u === "EDT") return -4;
    if (u === "EST" || u.includes("EASTERN") || u === "US" || u === "USA" || u === "CDT" || u.includes("COT")) return -5;
    if (u === "CST" || u.includes("CENTRAL") || u === "MDT") return -6;
    if (u === "MST" || u.includes("MOUNTAIN") || u === "PDT") return -7;
    if (u === "PST" || u.includes("PACIFIC")) return -8;
  }

  const fromPhone = detectTimezoneFromPhone(phoneFallback);
  if (fromPhone) return fromPhone.offsetHours;

  // Default: Bangladesh / Dhaka time (UTC+6)
  return 6;
}

/**
 * Formats a UTC millisecond timestamp into a clean human-readable date/time in the target timezone.
 * Example: "Today 1:30 PM GMT" or "Tomorrow 4:00 PM AEST"
 */
export function formatTimeInTimezone(
  utcMs: number,
  tz?: string | null,
  phoneFallback?: string | null,
  nowMs: number = Date.now(),
): string {
  const offsetHours = getTimezoneOffsetHours(tz, phoneFallback);
  const localMs = utcMs + offsetHours * 3600 * 1000;
  const localNowMs = nowMs + offsetHours * 3600 * 1000;
  const d = new Date(localMs);
  const nowD = new Date(localNowMs);

  const h = d.getUTCHours().toString().padStart(2, "0");
  const m = d.getUTCMinutes().toString().padStart(2, "0");
  const timeStr = `${h}:${m}`;

  const sameDay =
    d.getUTCFullYear() === nowD.getUTCFullYear() &&
    d.getUTCMonth() === nowD.getUTCMonth() &&
    d.getUTCDate() === nowD.getUTCDate();

  const tmrwD = new Date(localNowMs + 24 * 3600 * 1000);
  const isTomorrow =
    d.getUTCFullYear() === tmrwD.getUTCFullYear() &&
    d.getUTCMonth() === tmrwD.getUTCMonth() &&
    d.getUTCDate() === tmrwD.getUTCDate();

  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const dayPrefix = sameDay ? "Today" : isTomorrow ? "Tomorrow" : `${months[d.getUTCMonth()]} ${d.getUTCDate()}`;
  const rawTzLabel = (tz || detectTimezoneFromPhone(phoneFallback)?.code || "BD").toUpperCase();
  const tzLabel = rawTzLabel === "BDT" ? "BD" : rawTzLabel;
  return `${dayPrefix} ${timeStr} ${tzLabel}`;
}

/**
 * Parses natural date/time expressions ("today 1: 30 pm gmt", "in 1: 30 gmt",
 * "tomorrow at 4pm", "21 min latter", "after 3 days", "Oct 10 1:30 PM BDT") into Unix ms.
 */
export function parseScheduledTimeToMs(
  phrase: string | null | undefined,
  timezone?: string | null,
  nowMs: number = Date.now(),
  phoneFallback?: string | null,
): number | null {
  if (!phrase || !phrase.trim()) return null;
  // Normalize common typos ("latter" -> "later") and spaces around colons ("1: 30" -> "1:30")
  const p = phrase
    .toLowerCase()
    .replace(/^follow-up:\s*/i, "")
    .replace(/\blatter\b/g, "later")
    .replace(/(\d{1,2})\s*:\s*(\d{2})/g, "$1:$2")
    .trim();

  // Extract inline timezone if present inside the phrase itself (e.g. "Today 1:30 PM GMT")
  const inlineTzMatch = p.match(
    /\b((?:gmt|utc)\s*[+-]\d{1,2}(?::\d{2})?|est|pst|cst|mst|edt|pdt|cdt|mdt|gmt|bst|bdt|utc|cet|aest|aedt|awst|acst|nzst|ist|pkt|gst|ast|sgt|myt|pht|hkt|jst|kst)\b/i
  );
  const effectiveTz = inlineTzMatch ? inlineTzMatch[1].toUpperCase() : timezone;
  const tzOffsetHours = getTimezoneOffsetHours(effectiveTz, phoneFallback);

  // 1. Direct ISO / datetime-local check if it looks like a full YYYY-MM-DD date string
  const isoLocalMatch = phrase.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (isoLocalMatch) {
    const yr = parseInt(isoLocalMatch[1], 10);
    const mo = parseInt(isoLocalMatch[2], 10) - 1;
    const dy = parseInt(isoLocalMatch[3], 10);
    const hr = isoLocalMatch[4] ? parseInt(isoLocalMatch[4], 10) : 15;
    const mn = isoLocalMatch[5] ? parseInt(isoLocalMatch[5], 10) : 0;
    const sc = isoLocalMatch[6] ? parseInt(isoLocalMatch[6], 10) : 0;
    return Math.round(Date.UTC(yr, mo, dy, hr, mn, sc) - tzOffsetHours * 3600 * 1000);
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(p)) {
    const parsed = Date.parse(phrase);
    if (!Number.isNaN(parsed)) return parsed;
  }

  // 2. Relative expressions ("in 2 hours", "after 3 days", "21 min later", "2 min latter")
  const relMatch = p.match(/(?:in|after)?\s*(\d+(?:\.\d+)?)\s*(hour|hr|minute|min|day|week)s?(?:\s+later)?/i);
  if (relMatch) {
    const val = parseFloat(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    if (unit.startsWith("min")) return Math.round(nowMs + val * 60 * 1000);
    if (unit.startsWith("hour") || unit.startsWith("hr")) return Math.round(nowMs + val * 3600 * 1000);
    if (unit.startsWith("day")) return Math.round(nowMs + val * 24 * 3600 * 1000);
    if (unit.startsWith("week")) return Math.round(nowMs + val * 7 * 24 * 3600 * 1000);
  }

  // 3. Calculate in client's target timezone (explicit timezone or phone-number timezone)
  const localNowMs = nowMs + tzOffsetHours * 3600 * 1000;
  const localDate = new Date(localNowMs);

  let explicitMonth: number | null = null;
  let explicitDay: number | null = null;
  const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const monthMatch = p.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})\b/i);
  const reverseMonthMatch = !monthMatch
    ? p.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i)
    : null;
  const bareDateMatch = !monthMatch && !reverseMonthMatch
    ? p.match(/\b(?:on\s+(?:the\s+)?)?(\d{1,2})(?:\s*(?:st|nd|rd|th)?\s+date\b|\s*(?:tarik|tarikh)\b|\s*(?:st|nd|rd|th)\b)/i)
    : null;

  if (monthMatch) {
    explicitMonth = monthNames.indexOf(monthMatch[1].slice(0, 3).toLowerCase());
    explicitDay = parseInt(monthMatch[2], 10);
  } else if (reverseMonthMatch) {
    explicitDay = parseInt(reverseMonthMatch[1], 10);
    explicitMonth = monthNames.indexOf(reverseMonthMatch[2].slice(0, 3).toLowerCase());
  } else if (bareDateMatch) {
    const dayNum = parseInt(bareDateMatch[1], 10);
    if (dayNum >= 1 && dayNum <= 31) {
      explicitDay = dayNum;
      explicitMonth = localDate.getUTCMonth();
      if (dayNum < localDate.getUTCDate()) {
        explicitMonth = (explicitMonth + 1) % 12;
      }
    }
  }

  let dayOffset = 0;
  if (p.includes("yesterday")) {
    dayOffset = -1;
  } else if (p.includes("day after tomorrow")) {
    dayOffset = 2;
  } else if (p.includes("tomorrow")) {
    dayOffset = 1;
  } else if (p.includes("next week")) {
    dayOffset = 7;
  } else if (explicitMonth === null) {
    const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    for (let i = 0; i < 7; i++) {
      if (p.includes(days[i])) {
        const curDay = localDate.getUTCDay();
        dayOffset = (i - curDay + 7) % 7;
        if (dayOffset === 0 && (p.includes("next") || localDate.getUTCHours() >= 18)) {
          dayOffset = 7;
        }
        break;
      }
    }
  }

  // Extract time of day ("13:30", "1:30 pm", "1:30", "at 4", "today 1", "in 7 pm")
  let hour = 15; // fallback 15:00 if only a day like "tomorrow" is given
  let minute = 0;
  const ampmMatch = p.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  const colonMatch = p.match(/\b(\d{1,2}):(\d{2})\b/);
  const prepMatch = p.match(/(?:at|on|for|in|around|by|today|tomorrow)\s+(\d{1,2})(?::(\d{2}))?\b/i);

  if (ampmMatch) {
    let h = parseInt(ampmMatch[1], 10);
    const m = ampmMatch[2] ? parseInt(ampmMatch[2], 10) : 0;
    const mer = ampmMatch[3].toLowerCase();
    if (mer === "pm" && h < 12) h += 12;
    if (mer === "am" && h === 12) h = 0;
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      hour = h;
      minute = m;
    }
  } else if (colonMatch) {
    let h = parseInt(colonMatch[1], 10);
    const m = parseInt(colonMatch[2], 10);
    // Casual single-digit 1:00–8:59 without leading zero or AM/PM defaults to afternoon (13:00–20:59); 24h leading zero (01:00–08:59) stays morning
    if (h >= 1 && h <= 8 && !colonMatch[1].startsWith("0")) h += 12;
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      hour = h;
      minute = m;
    }
  } else if (prepMatch) {
    let h = parseInt(prepMatch[1], 10);
    const m = prepMatch[2] ? parseInt(prepMatch[2], 10) : 0;
    if (h >= 1 && h <= 8 && !prepMatch[1].startsWith("0")) h += 12;
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      hour = h;
      minute = m;
    }
  } else if (p.includes("morning")) {
    hour = 10;
  } else if (p.includes("noon") || p.includes("afternoon")) {
    hour = 15;
  } else if (p.includes("evening")) {
    hour = 19;
  } else if (p.includes("night") || p.includes("tonight")) {
    hour = 20;
  }

  const targetLocal = new Date(localNowMs);
  if (explicitMonth !== null && explicitDay !== null) {
    targetLocal.setUTCMonth(explicitMonth, explicitDay);
  } else {
    targetLocal.setUTCDate(targetLocal.getUTCDate() + dayOffset);
  }
  targetLocal.setUTCHours(hour, minute, 0, 0);

  let targetUtcMs = targetLocal.getTime() - tzOffsetHours * 3600 * 1000;
  // If same day (no explicit date or "today"/"yesterday") and the time has already passed by more than 15 minutes, assume tomorrow
  if (
    explicitMonth === null &&
    dayOffset === 0 &&
    targetUtcMs <= nowMs - 15 * 60 * 1000 &&
    !p.includes("today") &&
    !p.includes("yesterday")
  ) {
    targetUtcMs += 24 * 3600 * 1000;
  }

  return targetUtcMs;
}

/**
 * Computes the next follow-up state for a lead based on the 4-stage rules:
 * 1. Day 1 (0–24h): 1st follow-up after 4h, subsequent follow-ups every 6h.
 *    If call is booked -> NO sales follow-up, only 30-min pre-call reminder!
 * 2. Day 2 (24h–48h): follow up every 12 hours.
 * 3. Days 3–7 (48h–168h): follow up once every 24 hours (Daily).
 * 4. Days 7–21 (168h–504h): follow up once every 24 hours (Daily).
 *    After 21 days with no reply -> mark as `fake_lead` and stop follow-ups!
 * 5. Client Choice Date (`client_date`) & Custom Management Timer (`custom_timer`).
 */
export function computeNextFollowupState(
  b: Partial<Booking>,
  nowMs: number = Date.now(),
): {
  status: BookingStatus;
  followup_type: FollowupType;
  next_followup_at: number | null;
  followup_interval_hours: number;
} {
  const curStatus: BookingStatus = b.status || "lead";
  const curType: FollowupType = b.followup_type || "auto_day1";

  // 1. Rejected / Not Interested / Fake Lead / Completed / Cancelled -> Stop all follow-ups
  if (
    curType === "rejected" ||
    curStatus === "not_interested" ||
    curStatus === "fake_lead" ||
    curStatus === "completed" ||
    curStatus === "cancelled"
  ) {
    return {
      status: curStatus,
      followup_type: curType === "rejected" ? "rejected" : curType,
      next_followup_at: null,
      followup_interval_hours: 0,
    };
  }

  // 2. Booked or Confirmed Call -> Stop sales follow-ups; schedule ONLY 30-minute pre-call reminder
  if (curType === "call_reminder" || ((curStatus === "booked" || curStatus === "confirmed") && (curType === "auto" || !b.followup_type))) {
    const callMs = b.call_time_ms || parseScheduledTimeToMs(b.scheduled_at, b.timezone, nowMs, b.phone || b.chat_id);
    let reminderAt: number | null = null;
    if (callMs) {
      const thirtyMinBefore = callMs - 30 * 60 * 1000;
      if (thirtyMinBefore > nowMs) {
        reminderAt = thirtyMinBefore;
      } else if (callMs > nowMs - 10 * 60 * 1000 && (!b.last_followup_at || b.last_followup_at < thirtyMinBefore)) {
        // Call is less than 30 mins away (or just starting) and reminder hasn't been sent yet -> send immediately on next gateway tick!
        reminderAt = nowMs + 5_000;
      }
    }
    return {
      status: curStatus,
      followup_type: "call_reminder",
      next_followup_at: reminderAt,
      followup_interval_hours: 0,
    };
  }

  // 3. Client Choice Date (if scheduled in the future)
  if (curType === "client_date" && b.next_followup_at && b.next_followup_at > nowMs) {
    return {
      status: curStatus,
      followup_type: "client_date",
      next_followup_at: b.next_followup_at,
      followup_interval_hours: b.followup_interval_hours ?? 24,
    };
  }

  // 4. Custom Management Timer (if scheduled in the future)
  if (curType === "custom_timer" && b.next_followup_at && b.next_followup_at > nowMs) {
    return {
      status: curStatus,
      followup_type: "custom_timer",
      next_followup_at: b.next_followup_at,
      followup_interval_hours: b.followup_interval_hours ?? 2,
    };
  }

  // 5. Unanswered Lead Progression:
  // 1st follow-up after 2h -> 2nd follow-up after 12h -> Subsequent every 24h for 21 days -> Stop (Fake Lead)
  const lastReplyMs = b.last_client_reply_at || b.created_at || nowMs;
  const elapsedHours = (nowMs - lastReplyMs) / (3600 * 1000);
  const count = b.followup_count || 0;

  // Over 21 days (504 hours) with no reply OR 22+ follow-ups sent -> Mark as Fake Lead and stop follow-ups
  if (elapsedHours >= 24 * 21 || count >= 22) {
    return {
      status: "fake_lead",
      followup_type: "rejected",
      next_followup_at: null,
      followup_interval_hours: 0,
    };
  }

  // Specific CRM Status Strategies (Missed Call, Buy Soon, On Hold, Nurture)
  if (curType === "on_hold" || curType === "nurture") {
    const hrs = b.followup_interval_hours && b.followup_interval_hours > 0 ? b.followup_interval_hours : 48;
    return {
      status: curStatus,
      followup_type: curType,
      next_followup_at: nowMs + hrs * 3600 * 1000,
      followup_interval_hours: hrs,
    };
  }
  if (curType === "not_attended" || curStatus === "not_attended" || curType === "buy_soon" || curStatus === "buy_soon") {
    const hrs = b.followup_interval_hours && b.followup_interval_hours > 0 ? b.followup_interval_hours : 24;
    const effType: FollowupType =
      curType === "not_attended" || curStatus === "not_attended" ? "not_attended" : "buy_soon";
    return {
      status: curStatus,
      followup_type: effType,
      next_followup_at: nowMs + hrs * 3600 * 1000,
      followup_interval_hours: hrs,
    };
  }

  // Auto Follow-Up Schedule:
  // 1st follow-up: 2h
  // 2nd follow-up: 12h
  // 3rd onwards: 24h (Daily) for next 21 days
  let intervalHours = 24;
  if (count === 0) {
    intervalHours = 2;
  } else if (count === 1) {
    intervalHours = 12;
  } else {
    intervalHours = 24;
  }

  return {
    status: curStatus,
    followup_type: "auto",
    next_followup_at: nowMs + intervalHours * 3600 * 1000,
    followup_interval_hours: intervalHours,
  };
}

function normalizeTimezoneMention(rawTz: string): string {
  const u = rawTz.toUpperCase().trim();
  if (/^(?:GMT|UTC)\s*[+-]\d{1,2}/.test(u)) return u.replace(/\s+/g, "");
  if (u.includes("AUSTRAL") || u.includes("SYDNEY") || u.includes("MELBOURNE") || u === "AEST") return "AEST";
  if (u === "AEDT") return "AEDT";
  if (u === "AWST" || u.includes("PERTH")) return "AWST";
  if (u.includes("NEW ZEALAND") || u === "NZST") return "NZST";
  if (u.includes("BANGLADESH") || u.includes("DHAKA") || u.startsWith("BD")) return "BD";
  if (u.includes("INDIA") || u === "IST") return "IST";
  if (u.includes("PAKISTAN") || u === "PKT") return "PKT";
  if (u.includes("DUBAI") || u.includes("UAE") || u === "GST") return "GST";
  if (u.includes("SAUDI") || u === "AST") return "AST";
  if (u.includes("SINGAPORE") || u === "SGT") return "SGT";
  if (u.includes("MALAYSIA") || u === "MYT") return "MYT";
  if (u.includes("UK") || u.includes("LONDON") || u === "GMT") return "GMT";
  if (u === "UTC") return "UTC";
  if (u.includes("EUROPE") || u.includes("GERMAN") || u.includes("FRANCE") || u === "CET") return "CET";
  if (u.includes("EASTERN") || u === "EST" || u === "US" || u === "USA") return "EST";
  if (u === "EDT") return "EDT";
  if (u.includes("PACIFIC") || u === "PST") return "PST";
  if (u === "PDT") return "PDT";
  if (u.includes("CENTRAL") || u === "CST") return "CST";
  if (u === "CDT") return "CDT";
  if (u.includes("MOUNTAIN") || u === "MST") return "MST";
  return u;
}

const NAME_STOPWORDS = new Set([
  "free", "busy", "available", "interested", "looking", "good", "fine", "great", "okay", "ok",
  "ready", "here", "back", "from", "in", "at", "on", "for", "with", "the", "and", "of", "to",
  "a", "an", "not", "just", "very", "so", "really", "currently", "still", "asking", "texting",
  "messaging", "calling", "booking", "trying", "going", "working", "running", "doing", "making",
  "creating", "editing", "need", "want", "happy", "glad", "sorry", "sure", "new", "old", "late",
  "out", "away", "traveling", "travelling", "thinking", "deciding", "ready", "done",
]);

function extractClientNameFromText(text: string): string | null {
  // 1. Explicit "Name: David" or "My name is David"
  const explicitMatch = text.match(/(?:my name is|name\s*[:=-])\s*([A-Za-z]{2,20}(?:\s+[A-Za-z]{2,20})?)/i);
  if (explicitMatch) {
    const tokens = explicitMatch[1]
      .trim()
      .split(/\s+/)
      .filter((w) => !NAME_STOPWORDS.has(w.toLowerCase()));
    if (tokens.length > 0) return tokens.join(" ");
  }
  // 2. "I am David" / "I'm David" — require capitalized name tokens and filter out stopwords
  const iamMatch = text.match(/(?:\bI am|\bI'm|\bIm|\bi am|\bi'm)\s+([A-Z][a-z]{1,20}(?:\s+[A-Z][a-z]{1,20})?)/);
  if (iamMatch) {
    const tokens = iamMatch[1]
      .trim()
      .split(/\s+/)
      .filter((w) => !NAME_STOPWORDS.has(w.toLowerCase()));
    if (tokens.length > 0) return tokens.join(" ");
  }
  return null;
}

function extractBookingDetails(text: string, history: StoredMessage[]): {
  email: string | null;
  phone: string | null;
  time: string | null;
  timezone: string | null;
  companyOrWebsite: string | null;
  requirements: string | null;
  clientName: string | null;
  isClientChoiceFollowup: boolean;
  isRescheduleRequest: boolean;
  inferredStatus: BookingStatus | null;
  inferredFollowupType: FollowupType | null;
} {
  // Normalize spaces around time colons ("1: 30 pm" -> "1:30 pm"), common typos, and Banglish time expressions
  const normalizedText = text
    .replace(/\blatter\b/gi, "later")
    .replace(/(\d{1,2})\s*:\s*(\d{2})/g, "$1:$2")
    .replace(/\b(\d+)\s*(?:ghonta|ghanta|gonta)\s*(?:por|pore)?\b/gi, "$1 hours later")
    .replace(/\b(\d+)\s*(?:minute|min)\s*(?:por|pore)\b/gi, "$1 minutes later")
    .replace(/\b(kal|kaal|kalke)\b/gi, "tomorrow")
    .replace(/\bporso\b/gi, "day after tomorrow");

  const emailRegex = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
  const emailMatch = normalizedText.match(emailRegex);
  let email = emailMatch ? emailMatch[0] : null;

  if (!email) {
    for (const h of history.slice(-4)) {
      if (h.role === "user") {
        const m = h.content.match(emailRegex);
        if (m) {
          email = m[0];
          break;
        }
      }
    }
  }

  // Detect phone mentions in text
  const phoneRegex = /(?:\+?\d{1,4}[-.\s]?)?\(?\d{2,4}\)?[-.\s]?\d{3,4}[-.\s]?\d{3,4}\b/;
  const phoneMatch = normalizedText.match(phoneRegex);
  const phone = phoneMatch && phoneMatch[0].replace(/\D/g, "").length >= 7 ? phoneMatch[0].trim() : null;

  // Detect client name mentions safely without matching adjectives like "free" or "busy"
  const clientName = extractClientNameFromText(normalizedText);

  // Detect time/date mentions and relative phrases ("today 1:30 pm", "in 1:30", "2 hour later", "5 min later knock me", "tomorrow at 4pm", "at 2 pm", "in 7 pm", "21 date", "21st")
  const timePhraseRegex =
    /(?:(?:in|after)?\s*\d+(?:\.\d+)?\s*(?:hour|hr|minute|min|day|week)s?(?:\s+later)?|(?:next\s+)?(?:tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(?:at\s+|in\s+)?(?:\d{1,2}:\d{2}\s*(?:am|pm)?|\d{1,2}\s*(?:am|pm)|morning|evening|afternoon|noon|night))?|\b(?:on\s+(?:the\s+)?)?\d{1,2}(?:\s*(?:st|nd|rd|th)?\s+date\b|\s*(?:tarik|tarikh)\b|\s*(?:st|nd|rd|th)\b)(?:\s+(?:at\s+|in\s+)?(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)?))?|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:\s+(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?|\b\d{1,2}:\d{2}\s*(?:am|pm)?\b|\b\d{1,2}\s*(?:am|pm)\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?(?:\s+(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?)/i;
  const timePhraseMatch = normalizedText.match(timePhraseRegex);
  let time: string | null = null;
  if (timePhraseMatch) {
    // Avoid matching package numbers like "30 days" unless accompanied by in/after/later/knock/msg
    const rawMatched = timePhraseMatch[0].trim();
    const isBareUnitWithoutCue =
      /^\d+(?:\.\d+)?\s*(?:hour|hr|minute|min|day|week)s?$/i.test(rawMatched) &&
      !/\b(later|free|msg|message|text|knock|talk|call|ping|remind|follow\s*up|followup|back)\b/i.test(normalizedText);
    if (!isBareUnitWithoutCue) {
      const dayPrefixMatch = normalizedText.match(/\b(today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i);
      if (dayPrefixMatch && !rawMatched.toLowerCase().includes(dayPrefixMatch[1].toLowerCase())) {
        time = `${dayPrefixMatch[1]} ${rawMatched}`;
      } else {
        time = rawMatched;
      }
    }
  }
  if (!time) {
    const looseTime = /(tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\b\d{1,2}\s*(am|pm)\b|\b\d{1,2}\s*date\b|\b\d{1,2}\s*tarik\b|evening|morning|next week)/i;
    const looseMatch = normalizedText.match(looseTime);
    if (looseMatch) {
      const sentence = normalizedText.split(/[.?!,\n]/).find((s) => looseTime.test(s));
      time = sentence ? sentence.trim() : looseMatch[0].trim();
    }
  }

  // Detect explicit timezone mentions (GMT, UTC+6, EST, PST, BDT, AEST, Australian time, UK time, etc.)
  const tzRegex =
    /\b((?:GMT|UTC)\s*[+-]\d{1,2}(?::\d{2})?|EST|PST|CST|MST|EDT|PDT|CDT|MDT|GMT|BST|BDT|UTC|CET|AEST|AEDT|AWST|ACST|NZST|IST|PKT|GST|AST|SGT|MYT|PHT|HKT|JST|KST|(?:Australi(?:an|a)|Sydney|Melbourne|Dhaka|Bangladesh|BD|UK|London|India|Pakistan|Dubai|UAE|Eastern|Pacific|Central|Mountain)\s+time(?:\s*zone)?)\b/i;
  const tzMatch = normalizedText.match(tzRegex);
  const timezone = tzMatch ? normalizeTimezoneMention(tzMatch[1]) : null;

  // Detect website / channel URL mentions (excluding email domains and meeting/chat links like meet.google.com or calendly.com)
  const textWithoutEmails = normalizedText.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "");
  const siteRegex = /(?:https?:\/\/)?(?:www\.)?([a-zA-Z0-9-]+\.(?:com|org|io|net|co|app|agency|tv|dev)|youtube\.com\/@[a-zA-Z0-9_.-]+|instagram\.com\/[a-zA-Z0-9_.-]+)/i;
  const siteMatch = textWithoutEmails.match(siteRegex);
  const rawSite = siteMatch ? siteMatch[0] : null;
  const ignoredSiteDomains = /^(?:https?:\/\/)?(?:www\.)?(?:meet\.google\.com|zoom\.us|calendly\.com|wa\.me|whatsapp\.com|vidmox\.(?:pages\.dev|online|com)|gmail\.com|yahoo\.com|hotmail\.com|outlook\.com)/i;
  const companyOrWebsite = rawSite && !ignoredSiteDomains.test(rawSite) ? rawSite : null;

  const lower = normalizedText.toLowerCase();

  const hasExplicitCallWord =
    /\b(book|call|meet|meeting|zoom|schedule|slot)\b/i.test(lower);

  const hasFollowupKnockCue =
    /\b(knock|msg|message|text|ping|remind|follow\s*up|followup|check\s*back|reach\s*out|busy\s+now|busy\s+right\s+now|talk\s+later|chat\s+later)\b/i.test(lower);

  const isRelativeDelayPhrase =
    /\b\d+(?:\.\d+)?\s*(?:minute|min|hour|hr|day|week)s?\s+later\b/i.test(lower) ||
    /\b(?:in|after)\s+\d+(?:\.\d+)?\s*(?:minute|min|hour|hr)s?\b/i.test(lower);

  // Client addresses any time/date for follow-up or when to connect ("tomorrow 4pm", "in 2 hours", "friday", "knock me", "kal", "21 tarik")
  // If no calendar email is provided, any time mentioned by the client is fixed as their client-choice follow-up time!
  const isClientChoiceFollowup = Boolean(time) && !email;

  const isRescheduleRequest =
    !isClientChoiceFollowup &&
    (Boolean(time) || Boolean(timezone)) &&
    (lower.includes("change") ||
      lower.includes("reschedule") ||
      lower.includes("move") ||
      lower.includes("shift") ||
      lower.includes("instead") ||
      lower.includes("postpone") ||
      lower.includes("another time") ||
      lower.includes("new time") ||
      lower.includes("make it") ||
      lower.includes("make in") ||
      lower.startsWith("no ") ||
      lower.startsWith("no,"));

  // Automatically infer lead status updates from client's message
  let inferredStatus: BookingStatus | null = null;
  let inferredFollowupType: FollowupType | null = null;

  if (
    /\b(not interested|no interest|stop messaging|don't message|dont message|remove me|unsubscribe|don't need|dont need|no need|already hired|already have an editor)\b/i.test(lower)
  ) {
    inferredStatus = "not_interested";
    inferredFollowupType = "rejected";
  } else if (
    /\b(missed the call|missed our call|sorry i missed|couldn't join|couldnt join|wasn't able to join)\b/i.test(lower)
  ) {
    inferredStatus = "not_attended";
    inferredFollowupType = "not_attended";
  } else if (
    /\b(buy in a few days|start in a few days|start next week|buy next week|still deciding|thinking about the package|will order soon|buy soon)\b/i.test(lower)
  ) {
    inferredStatus = "buy_soon";
    inferredFollowupType = "buy_soon";
  } else if (/\b(on hold|pause for now|maybe next month|not right now)\b/i.test(lower)) {
    inferredFollowupType = "on_hold";
  }

  // Extract requirements, niche, and volume from user text and recent conversation history
  const allUserText = [...history.filter((h) => h.role === "user").map((h) => h.content), normalizedText].join(" ").toLowerCase();
  const reqsList: string[] = [];
  if (allUserText.includes("short") || allUserText.includes("reel") || allUserText.includes("tiktok") || allUserText.includes("shorts")) {
    reqsList.push("Short-form (Reels/TikTok/Shorts)");
  }
  if (allUserText.includes("youtube") || allUserText.includes("long") || allUserText.includes("podcast") || allUserText.includes("vsl")) {
    reqsList.push("Long-form (YouTube/Podcasts)");
  }
  if (allUserText.includes("talking head") || allUserText.includes("coach") || allUserText.includes("course")) {
    reqsList.push("Talking-Head / Coaching");
  }
  if (allUserText.includes("agency") || allUserText.includes("white label") || allUserText.includes("whitelabel") || allUserText.includes("clients")) {
    reqsList.push("Agency White-Label");
  }
  if (allUserText.includes("motion") || allUserText.includes("vfx") || allUserText.includes("graphic") || allUserText.includes("cinematic")) {
    reqsList.push("Motion Graphics & FX");
  }
  if (allUserText.includes("real estate") || allUserText.includes("property")) {
    reqsList.push("Real Estate Niche");
  }
  if (allUserText.includes("ecom") || allUserText.includes("ad") || allUserText.includes("ugc")) {
    reqsList.push("Ad Creatives / E-com");
  }
  const volMatch = allUserText.match(/\b(\d{1,3})\s*(?:-\s*\d{1,3}\s*)?(?:videos?|reels?|shorts?|edits?)\s*(?:a|per|\/)?\s*(?:month|mo|week|wk|day)?\b/i);
  if (volMatch) {
    reqsList.push(`Volume: ~${volMatch[0].trim()}`);
  }
  const budgetDollarMatch = allUserText.match(/(?:\$\s*(\d{1,4})|(\d{1,4})\s*(?:\$|dollars?|usd))/i);
  if (budgetDollarMatch) {
    const amt = budgetDollarMatch[1] || budgetDollarMatch[2];
    if (!["29", "50", "230", "330", "530", "630", "1030", "1060", "2499"].includes(amt)) {
      reqsList.push(`Client Budget: ~$${amt} (Negotiable)`);
    }
  } else if (/\b(low budget|small budget|tight budget|negotiate|negotiable|discount|budget kom|kom dam)\b/i.test(allUserText)) {
    reqsList.push("Custom / Negotiable Budget");
  }
  if (allUserText.includes("trial") || allUserText.includes("kickstart") || /\b29\b/.test(allUserText)) {
    reqsList.push("Kickstart Trial ($29)");
  }
  if (allUserText.includes("growth") || /\b330\b/.test(allUserText)) {
    reqsList.push("Growth Package ($330)");
  }
  if (allUserText.includes("content engine") || allUserText.includes("hybrid")) {
    reqsList.push("Content Engine ($630)");
  }
  if (allUserText.includes("scale") || /\b630\b/.test(allUserText)) {
    reqsList.push("Scale Package ($630)");
  }
  if (allUserText.includes("advance") || /\b1,?060\b/.test(allUserText)) {
    reqsList.push("Advance Package ($1,060)");
  }
  if (allUserText.includes("premium") || /\b2,?499\b/.test(allUserText)) {
    reqsList.push("Premium Package ($2,499)");
  }
  if (allUserText.includes("website") || allUserText.includes("web design") || /\b50\b/.test(allUserText)) {
    reqsList.push("Website Development (from $50)");
  }

  const requirements = reqsList.length > 0 ? reqsList.join(", ") : "Video Editing Consultation";
  return {
    email,
    phone,
    time,
    timezone,
    companyOrWebsite,
    requirements,
    clientName,
    isClientChoiceFollowup,
    isRescheduleRequest,
    inferredStatus,
    inferredFollowupType,
  };
}

/**
 * Deeply analyzes the client's past conversation, remembered profile, and current message intent
 * so Nyra talks like an elite human salesperson who remembers everything and knows what to say next.
 */
function analyzeConversationMemory(params: {
  userContent: string;
  history: StoredMessage[];
  existing: Booking | null;
  bookingInfo: ReturnType<typeof extractBookingDetails>;
  phoneTz: { code: string; offsetHours: number; label: string; country: string } | null;
  computedName: string;
}): string {
  const { userContent, history, existing, bookingInfo, phoneTz, computedName } = params;
  const lower = userContent.toLowerCase();
  const userMsgs = history.filter((m) => m.role === "user");
  const assistantMsgs = history.filter((m) => m.role === "assistant");
  const allAssistantText = assistantMsgs.map((m) => m.content.toLowerCase()).join("\n");

  const alreadySharedPricing =
    allAssistantText.includes("$330") || allAssistantText.includes("$630") || allAssistantText.includes("growth plan");
  const alreadySharedPortfolio = allAssistantText.includes("vidmox.pages.dev/portfolio");
  const alreadySharedCalendly = allAssistantText.includes("calendly.com/armaan-gineus");
  const knownScope =
    bookingInfo.requirements !== "Video Editing Consultation"
      ? bookingInfo.requirements
      : existing?.requirements && existing.requirements !== "Video Editing Consultation"
      ? existing.requirements
      : null;
  const knownEmail = bookingInfo.email || existing?.email || null;
  const knownWebsite = bookingInfo.companyOrWebsite || existing?.company_or_website || null;
  const knownScheduledAt = existing?.scheduled_at || null;

  // Detect specific conversational intent in the current message
  let detectedIntent = "GENERAL CONVERSATION / DISCOVERY";
  let nextSalesObjective = "";

  const isLowBudgetOrPriceNegotiation =
    /(?:\$\s*\d{1,3}\b|\b\d{1,3}\s*\$|\b\d{1,3}\s*(?:dollars?|usd)\b|\b(?:expensive|high|out of budget|low budget|small budget|tight budget|budget|cheaper|discount|lower price|too much|cant afford|can't afford|negotiate|negotiable|budget kom|kom dam)\b)/i.test(
      lower
    );

  if (bookingInfo.inferredStatus === "not_interested") {
    detectedIntent = "CLIENT DECLINING / NOT INTERESTED";
    nextSalesObjective =
      "Be 100% polite, warm, and zero-pressure ('Totally understand! Thanks for letting me know, and feel free to reach out anytime in the future if your editing needs change.'). Do NOT pitch or push.";
  } else if (bookingInfo.isClientChoiceFollowup && bookingInfo.time) {
    detectedIntent = `CLIENT BUSY / WILL TALK AT SPECIFIED TIME (${bookingInfo.time})`;
    nextSalesObjective =
      "Acknowledge warmly without any pressure. Confirm you've noted their time and will check back in with them then.";
  } else if (/\b(are you a bot|are you ai|is this a bot|automated|chatting with a bot|real person)\b/i.test(lower)) {
    detectedIntent = "ASKING IF YOU ARE HUMAN OR AI";
    nextSalesObjective =
      "Reassure them warmly and naturally like a real human at your desk ('Haha no, I'm Nyra from the Vidmox team! Just at my desk right now so I reply fast.') and continue helping with their videos.";
  } else if (/\b(fraud|scam|fake|genuine|genune|real agency|trust|client er number|client number|talk with your client)\b/i.test(lower)) {
    detectedIntent = "TRUST / VERIFICATION / ASKING FOR CLIENT PROOF";
    nextSalesObjective =
      "Respond warmly, empathetically, and concisely like a real human (2–3 sentences max): explain that we keep our clients' personal phone numbers private for NDA/privacy reasons, share our verified client reviews page (https://vidmox.pages.dev/reviews) and portfolio (https://vidmox.pages.dev/portfolio), and invite them to jump on a quick 10-minute live video call with our Sales Executive or CEO right now so they can meet our team face-to-face.";
  } else if (isLowBudgetOrPriceNegotiation) {
    detectedIntent = "LOW BUDGET / CUSTOM BUDGET OFFER / NEGOTIATION";
    nextSalesObjective =
      "Genuinely reassure the client that our budget is negotiable! Never turn them away even if their budget is low (like '$10', '$100 for 20 videos', etc.). Warmly tell them that our Sales Executive or CEO can work out a special custom deal that fits their budget and editing volume, and invite them to book a quick 10–15 minute call with our Sales Executive or CEO right now (ask what day/time and email works best for them).";
  } else if (/\b(free sample|free trial|free test|free edit|sample edit|test edit|try first)\b/i.test(lower)) {
    detectedIntent = "ASKING FOR FREE SAMPLE / TRIAL EDIT";
    nextSalesObjective =
      "Explain warmly that because we assign a dedicated senior editor and PM to every project, we offer a risk-free $29 Kickstart Trial (https://vidmox.pages.dev/29-video) with unlimited revisions — or we can hop on a quick 10–15 minute call with our Sales Executive or CEO first to show live edits in their niche. Ask which they prefer.";
  } else if (/\b(price|pricing|cost|how much|package|plan|rate|charge|per video|monthly)\b/i.test(lower)) {
    detectedIntent = "ASKING ABOUT PRICING / PACKAGES";
    nextSalesObjective = knownScope
      ? `The client is asking about pricing and you already know their interest (${knownScope}). Recommend the matching live-site package ($330 Growth for 30 Shorts, $630 Content Engine for 4 Long-form + 30 Shorts, $630 Scale for 60 Shorts or 6–8 YouTube videos, $1,060 Advance for agencies, plus $29 Trial and websites from $50 — remember our pricing is flat packages, NOT monthly / NOT /mo, and budget is genuinely negotiable) and ask what day/time works for a quick 15-minute call with our Sales Executive or CEO.`
      : `Give a clear, concise overview of our main packages ($330 Growth for 30 short-form videos, $630 Content Engine/Scale, $1,060 Advance for agencies, $29 Trial edit, and negotiable custom budgets — remember our pricing is flat packages, NOT monthly / NOT /mo) and ask what type of videos they mainly want edited.`;
  } else if (/\b(portfolio|sample|work|previous edit|example|show me|quality|reel|demo)\b/i.test(lower)) {
    detectedIntent = "ASKING FOR PORTFOLIO / PREVIOUS WORK";
    nextSalesObjective =
      "Share https://vidmox.pages.dev/portfolio (and https://vidmox.pages.dev/premium-portfolio if they want high-end motion graphics) and ask what style of videos they are currently creating so you can point out the best match.";
  } else if (/\b(turnaround|how fast|delivery time|revisions|workflow|how does it work|how do i send|footage|slack)\b/i.test(lower)) {
    detectedIntent = "ASKING ABOUT WORKFLOW / TURNAROUND / REVISIONS";
    nextSalesObjective =
      "Explain clearly: 24-hour average turnaround on short-form first drafts (24–48h for long-form), unlimited revisions, dedicated editor + PM on WhatsApp/Slack, and a 60-second intake brief (https://vidmox.pages.dev/intake). Then ask if they'd like to hop on a quick 15-min call to see how we'd plug into their workflow.";
  } else if (existing?.status === "booked" || existing?.status === "confirmed") {
    detectedIntent = "CLIENT HAS A BOOKED CALL";
    nextSalesObjective = knownEmail
      ? `Their call is already scheduled for ${knownScheduledAt || "their chosen slot"} and we have their email (${knownEmail}). Do NOT pitch or ask them to book again — just confirm warmly or answer their question.`
      : `Their call time is set for ${knownScheduledAt || "their chosen slot"}, but we still need their email address for the calendar invite. Politely ask for their best email address.`;
  } else if (!knownScope) {
    detectedIntent = userMsgs.length === 0 ? "FIRST CONTACT / NEW LEAD" : "EARLY DISCOVERY";
    nextSalesObjective =
      "Answer what the client just asked warmly and ask ONE natural discovery question to learn what kind of videos they create (Reels/Shorts vs. YouTube long-form) and roughly how many per month.";
  } else {
    detectedIntent = "QUALIFIED LEAD — READY TO GUIDE TO CALL";
    nextSalesObjective =
      `You already know their video scope (${knownScope}). Build on what they just said without re-asking what videos they make, and smoothly invite them to a quick 15-minute strategy call with our Sales Executive or CEO (ask what day/time and email works best for them).`;
  }

  const recentClientQuotes = userMsgs
    .slice(-3)
    .map((m) => `"${m.content.slice(0, 120)}"`)
    .join(" -> ");

  const antiRepeatRules: string[] = [];
  if (alreadySharedPricing && !/\b(price|pricing|cost|how much|plan|package)\b/i.test(lower)) {
    antiRepeatRules.push("You ALREADY shared pricing earlier in this chat — do NOT repeat the full pricing list again.");
  }
  if (alreadySharedPortfolio && !/\b(portfolio|sample|work|example|link)\b/i.test(lower)) {
    antiRepeatRules.push("You ALREADY shared the portfolio link earlier — do NOT paste the portfolio URL again.");
  }
  if (alreadySharedCalendly && !/\b(link|calendly|where)\b/i.test(lower)) {
    antiRepeatRules.push("You ALREADY sent the Calendly link earlier — instead of pasting the link again, just ask what time works best for them right here.");
  }
  if (knownScope) {
    antiRepeatRules.push(`You ALREADY know their video scope (${knownScope}) — do NOT ask "What kind of videos do you need edited?" again; reference their ${knownScope} naturally.`);
  }

  return [
    `• Client Name: ${computedName !== "New Lead" ? computedName : "Not shared yet (ask naturally when booking)"}`,
    `• Country & Local Timezone (from phone): ${phoneTz ? `${phoneTz.country} — ${phoneTz.label}` : existing?.timezone || "BD (GMT+6)"}`,
    `• Remembered Video Scope / Niche: ${knownScope || "Not discovered yet — find out if they need Shorts/Reels, YouTube long-form, or Agency White-Label"}`,
    `• Remembered Email: ${knownEmail || "Not collected yet — needed to send calendar invite"}`,
    `• Remembered Website/Channel: ${knownWebsite || "Not shared yet"}`,
    `• Conversation Depth: ${userMsgs.length + 1} client message(s), ${assistantMsgs.length} prior replies from you${existing?.followup_count ? `, ${existing.followup_count} follow-up(s) sent` : ""}.`,
    recentClientQuotes ? `• What Client Said Previously: ${recentClientQuotes}` : "",
    `• Current Client Intent: ${detectedIntent}`,
    antiRepeatRules.length > 0 ? `• Anti-Repetition Memory: ${antiRepeatRules.join(" ")}` : "",
    `• WHAT TO TALK ABOUT RIGHT NOW: ${nextSalesObjective}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function getNaturalFallbackFollowupText(b: {
  client_name?: string | null;
  scheduled_at?: string | null;
  call_time_ms?: number | null;
  status: string;
  followup_type?: string | null;
  followup_count?: number;
  requirements?: string | null;
  notes?: string | null;
  custom_followup_msg?: string | null;
}): string | null {
  const type = b.followup_type || "auto";
  const count = b.followup_count || 0;

  // If rejected, not interested, or fake lead, or 22+ followups sent without reply -> strictly NO follow-up
  if (count >= 22 || type === "rejected" || b.status === "not_interested" || b.status === "fake_lead") {
    return null;
  }

  // If Management or Admin wrote/edited a custom message for this client's scheduled task/follow-up, use it!
  if (b.custom_followup_msg && b.custom_followup_msg.trim()) {
    return b.custom_followup_msg.trim();
  }

  // Natural Name Alternation:
  // On even counts (0, 2, 4...), use the client's clean first name if available.
  // On odd counts (1, 3, 5...), do NOT use any name at all! This prevents repetitive, robotic greetings.
  const firstName = extractFirstName(b.client_name);
  const useName = Boolean(firstName && count % 2 === 0);

  const hasSpecificReq = Boolean(b.requirements && b.requirements !== "Video Editing Consultation");
  const reqTopic = hasSpecificReq ? b.requirements! : "your video content";

  const greetHi = useName ? `Hi ${firstName}!` : `Hi!`;
  const greetHey = useName ? `Hey ${firstName}!` : `Hey!`;

  // Stage: Client Choice Time / Date Follow-Up
  if (type === "client_date") {
    const cleanTime = b.scheduled_at ? b.scheduled_at.replace(/^Follow-up:\s*/i, "") : "";
    if (useName) {
      return `Hi ${firstName}! Hope you're doing well. You mentioned checking in around now${cleanTime ? ` (${cleanTime})` : ""} — would now be a good time to chat about ${reqTopic}?`;
    }
    return `Hope you're doing well! Following up as you mentioned checking in around now${cleanTime ? ` (${cleanTime})` : ""} — would now be a good time to chat about ${reqTopic}?`;
  }

  // Custom Management Timer Follow-Up
  if (type === "custom_timer" || type === "custom") {
    if (b.notes?.trim()) {
      if (useName) {
        return `Hey ${firstName}! Following up regarding ${b.notes.trim()}. Would you like to arrange a quick call or have any questions I can answer for you?`;
      }
      return `Following up regarding ${b.notes.trim()}. Would you like to arrange a quick call or have any questions I can answer for you? Happy to help!`;
    }
    if (useName) {
      return `Hey ${firstName}! Following up as promised to see if you had any questions about ${reqTopic} or if you're ready to schedule a quick strategy call? Happy to help!`;
    }
    return `Following up as promised to see if you had any questions about ${reqTopic} or if you're ready to schedule a quick strategy call? Happy to help!`;
  }

  // Specific CRM statuses (when explicitly selected as the follow-up strategy)
  if (type === "on_hold") {
    if (useName) {
      return `Hey ${firstName}! Hope you're doing well. Just checking in to see if you're ready to unpause video editing with us or if you have any questions on how our dedicated team works? Happy to help whenever you're ready!`;
    }
    return `Hope you're doing well! Just checking in to see if you're ready to unpause video editing with us or if you have any questions on our editing team? Happy to help whenever you're ready!`;
  }
  if (type === "not_attended" || b.status === "not_attended") {
    if (useName) {
      return `Hey ${firstName}! Hope everything is okay. Sorry we missed each other on our scheduled call earlier! Would you like to reschedule for tomorrow or later this week? Let me know what day and time works best for you!`;
    }
    return `Hope everything is okay! Sorry we missed each other on our scheduled call earlier. Would you like to reschedule for tomorrow or later this week? Let me know what day and time works best for you!`;
  }
  if (type === "buy_soon" || b.status === "buy_soon") {
    if (useName) {
      return `Hey ${firstName}! Hope you're having a great week. Just wanted to follow up and see if you had any questions on our editing workflow before getting started? Happy to help whenever you're ready!`;
    }
    return `Hope your week is going great! Just wanted to follow up and see if you had any questions on our editing workflow before getting started? Happy to help whenever you're ready!`;
  }
  if (type === "nurture") {
    if (useName) {
      return `Hey ${firstName}! Wanted to share a few recent video edits we produced for creators in your niche: https://vidmox.pages.dev/portfolio. Let me know if you'd like us to create a sample for your content or jump on a quick 15-minute call!`;
    }
    return `Wanted to share a few recent video edits we produced for creators in your niche: https://vidmox.pages.dev/portfolio. Let me know if you'd like to test a sample edit or jump on a quick 15-minute call!`;
  }

  // Booked Call -> 30-Minute Pre-Call Meeting Reminder
  if (type === "call_reminder" || b.status === "booked" || b.status === "confirmed") {
    let minsText = "30 minutes";
    if (b.call_time_ms && b.call_time_ms > Date.now()) {
      const diffMins = Math.max(1, Math.round((b.call_time_ms - Date.now()) / 60000));
      if (diffMins <= 35) minsText = `${diffMins} minute${diffMins === 1 ? "" : "s"}`;
    }
    const opener = firstName ? `Hi ${firstName}!` : `Hi!`;
    return `${opener} Just a quick reminder that you have your video strategy meeting with our team in ${minsText}${b.scheduled_at ? ` (${b.scheduled_at})` : ""}. Looking forward to speaking with you!`;
  }

  // Simple Auto Follow-Up — ULTRA-HUMAN, CONVERSATIONAL (Zero repetitive price reciting!)
  const autoTemplates = [
    // 0 (1st follow-up / 2h later) - even: uses name
    `${greetHey} Just following up on my earlier message — curious if you're currently focused on short-form (Reels/TikTok/Shorts) or YouTube long-form content right now?`,
    // 1 (2nd follow-up / 12h later) - odd: NO name
    `Quick question — how many videos are you looking to produce each month? Most creators and brands we work with were spending 15+ hours a week editing before handing it over to our team.`,
    // 2 (3rd follow-up / Day 2 / 24h later) - even: uses name
    `${greetHi} Wanted to share a quick peek at some recent video edits we produced (https://vidmox.pages.dev/portfolio). We can replicate any style your brand needs!`,
    // 3 (4th follow-up / Day 3 / 24h later) - odd: NO name
    `If you have a quick raw video clip ready, we'd be happy to edit a sample video for you so you can see our editing quality and turnaround firsthand. Let me know if you'd like to test that!`,
    // 4 (5th follow-up / Day 4 / 24h later) - even: uses name
    `${greetHey} Hope your week is going smoothly! Just checking in — are you still looking to outsource your video editing this month, or did you already get that taken care of?`,
    // 5 (6th follow-up / Day 5 / 24h later) - odd: NO name
    `Quick note on workflow — with our setup, you get a dedicated editor and project manager right on WhatsApp or Slack. You just drop your raw clips into Google Drive or Dropbox and get polished, ready-to-post edits back in 24–48 hours with unlimited revisions.`,
    // 6 (7th follow-up / Day 6 / 24h later) - even: uses name
    `${greetHi} Would 10–15 minutes on a quick call with our CSO Armaan help map out the best strategy for your videos? You can grab a time that fits your schedule: https://calendly.com/armaan-gineus/30min`,
    // 7 (8th follow-up / Day 7 / 24h later) - odd: NO name
    `It's been a week since you reached out. Just wanted to see if video editing is still on your radar, or if you've already got another solution in place?`,
    // 8 (9th follow-up / Day 8 / 24h later) - even: uses name
    `${greetHey} One thing our clients love is our unlimited revisions policy — we keep refining your video until it's 100% on-brand and ready to publish. No extra fees or hourly charges.`,
    // 9 (10th follow-up / Day 9 / 24h later) - odd: NO name
    `Whether you need Reels, YouTube long-form, VSLs, podcast cutdowns, or a clean creator website, our team has handled 500+ edits across tech, finance, fitness, and coaching. Let me know if you'd like to see samples from your exact niche!`,
    // 10 (11th follow-up / Day 10 / 24h later) - even: uses name
    `${greetHi} If you have a raw video clip ready, feel free to drop a link right here — we can do a quick video audit and give you feedback on hooks, pacing, and retention improvements for free.`,
    // 11 (12th follow-up / Day 11 / 24h later) - odd: NO name
    `Hope business is running smoothly. Just a gentle nudge in case you're still looking to outsource your video editing and get back 15+ hours each week.`,
    // 12 (13th follow-up / Day 12 / 24h later) - even: uses name
    `${greetHey} Still here to help whenever you're ready to ramp up your content engine! Feel free to ping back anytime.`,
    // 13 (14th follow-up / Day 13 / 24h later) - odd: NO name
    `Following up to see if you have any questions on how our dedicated editor and project manager integrate with your workflow? Happy to jump on a quick call or chat right here.`,
    // 14 (15th follow-up / Day 14 / 24h later) - even: uses name
    `${greetHi} 2-week check-in — if the timing isn't right this month, no worries at all! Just let me know if you'd prefer I follow up next month instead.`,
    // 15 (16th follow-up / Day 15 / 24h later) - odd: NO name
    `I know how busy running content and business gets. Should I keep your file active for editing support, or is this not a priority right now?`,
    // 16 (17th follow-up / Day 16 / 24h later) - even: uses name
    `${greetHey} If you ever need an overflow editing team for a high-volume launch or rush project (24h turnaround), keep VIDMOX in your back pocket. Always happy to step in on short notice.`,
    // 17 (18th follow-up / Day 17 / 24h later) - odd: NO name
    `Leaving our portfolio link handy in case you want to check out our recent edits for inspiration: https://vidmox.pages.dev/portfolio`,
    // 18 (19th follow-up / Day 18 / 24h later) - even: uses name
    `${greetHi} Quick question — if you decided to hold off on editing for now, was it due to turnaround time, editing style, or budget? Would love your honest thoughts so we can improve!`,
    // 19 (20th follow-up / Day 19 / 24h later) - odd: NO name
    `CSO Armaan still has a couple of slots open this week if you'd like a quick 10-minute strategy chat: https://calendly.com/armaan-gineus/30min`,
    // 20 (21st follow-up / Day 20 / 24h later) - even: uses name
    `${greetHey} I don't want to clutter your WhatsApp inbox, so I'll be closing out our active follow-up thread tomorrow. Just wanted to give you one last heads-up!`,
    // 21 (22nd follow-up / Day 21 / 24h later - final breakup) - odd: NO name
    `Closing out your inquiry for now. Wishing you massive success with your content! If you ever need editing support down the road, just text back right here anytime. Cheers!`,
  ];
  return autoTemplates[Math.min(count, autoTemplates.length - 1)];
}

/**
 * Synchronous backward-compatible alias.
 */
export function generateFollowupText(b: {
  client_name?: string | null;
  scheduled_at?: string | null;
  call_time_ms?: number | null;
  status: string;
  followup_type?: string | null;
  followup_count?: number;
  requirements?: string | null;
  notes?: string | null;
  custom_followup_msg?: string | null;
}): string | null {
  return getNaturalFallbackFollowupText(b);
}

/**
 * Generates an ultra-human, conversational follow-up message by analyzing up to 20 past inbox messages.
 * Prevents robotic price dumping and tailors the follow-up directly to what the client actually discussed.
 */
export async function generateSmartFollowupMessage(
  env: AppEnv,
  b: Booking | {
    id?: string;
    chat_id?: string;
    client_name?: string | null;
    phone?: string | null;
    scheduled_at?: string | null;
    call_time_ms?: number | null;
    status: string;
    followup_type?: string | null;
    followup_count?: number;
    requirements?: string | null;
    notes?: string | null;
    custom_followup_msg?: string | null;
  },
  nowMs: number = Date.now(),
): Promise<string | null> {
  const count = b.followup_count || 0;
  const type = b.followup_type || "auto";

  // If rejected, fake lead, or completed/cancelled -> strictly no follow-up
  if (
    count >= 22 ||
    type === "rejected" ||
    b.status === "not_interested" ||
    b.status === "fake_lead" ||
    b.status === "completed" ||
    b.status === "cancelled"
  ) {
    return null;
  }

  // 1. If admin manually typed a custom message for this follow-up, use it!
  if (b.custom_followup_msg && b.custom_followup_msg.trim()) {
    return b.custom_followup_msg.trim();
  }

  // 2. Booked call 30-min meeting reminder
  if (type === "call_reminder" || b.status === "booked" || b.status === "confirmed") {
    return getNaturalFallbackFollowupText(b);
  }

  // 3. Client Choice Date follow-up ("knock me tomorrow at 4pm", "in 2 hours", etc.)
  if (type === "client_date") {
    return getNaturalFallbackFollowupText(b);
  }

  // 4. Fetch up to the last 20 messages from the conversation history (both sender and client)
  const rawChat = (b.chat_id || "").trim();
  const cleanDigits = (b.phone || (rawChat.includes("@") ? rawChat.split("@")[0] : rawChat)).replace(/\D/g, "");
  const jid = cleanDigits.length >= 7 ? `${cleanDigits}@s.whatsapp.net` : null;

  let history: Array<{ role: string; content: string; sender_name?: string | null }> = [];
  try {
    const candidates = Array.from(
      new Set(
        [
          rawChat,
          jid,
          cleanDigits.length >= 7 ? `${cleanDigits}@s.whatsapp.net` : null,
          cleanDigits.length >= 7 ? `${cleanDigits}@lid` : null,
        ].filter((x): x is string => Boolean(x)),
      ),
    );
    if (candidates.length > 0) {
      const placeholders = candidates.map(() => "?").join(",");
      const exactRows = await env.DB.prepare(
        `SELECT role, content, sender_name FROM messages
         WHERE chat_id IN (${placeholders})
         ORDER BY created_at DESC LIMIT 20`,
      )
        .bind(...candidates)
        .all<{ role: string; content: string; sender_name?: string | null }>();
      history = (exactRows.results || []).reverse();
    }
    if (history.length === 0 && cleanDigits.length >= 8) {
      const rows = await env.DB.prepare(
        `SELECT role, content, sender_name FROM messages
         WHERE chat_id LIKE ?
         ORDER BY created_at DESC LIMIT 20`,
      )
        .bind(`%${cleanDigits.slice(-8)}%`)
        .all<{ role: string; content: string; sender_name?: string | null }>();
      history = (rows.results || []).reverse();
    }
  } catch (err) {
    console.warn("Failed fetching conversation messages for smart follow-up:", err);
  }

  // If there are ANY messages in the conversation (whether 1, 3, 7, or 20 messages total between both parties),
  // adapt and use AI to generate a contextual, ultra-human follow-up based on the actual discussion!
  if (history.length > 0) {
    try {
      const s = await getSettings(env);
      const provider = getProvider(s.provider);
      const firstName = extractFirstName(b.client_name) || "";
      const msgCount = history.length;

      const systemPrompt = `You are Nyra Rose, a friendly, ultra-human and warm client onboarding specialist at VIDMOX (a premium video editing agency).
Your task is to write a single, natural WhatsApp follow-up message to this client based on the actual conversation history.

CONVERSATION CONTEXT & RULES:
1. BOTH PARTIES CONVERSATION HISTORY (${msgCount} message${msgCount === 1 ? "" : "s"} total):
   - You are provided with the conversation between BOTH parties (VIDMOX/Nyra and the Client).
   - If there are only a few messages (e.g. 1 to 7 messages total), adapt and follow up based on exactly what was discussed so far.
   - If the client asked a question or expressed an interest (e.g. samples, YouTube, Reels, turnaround, raw footage), follow up directly and naturally on that topic.
   - If VIDMOX sent a welcome/intro message and the client hasn't replied yet, send a gentle, warm check-in without pressure.

2. ABSOLUTELY ZERO REPETITIVE PRICE RECITAL:
   - NEVER repeatedly dump package prices ($330 Growth, $630 Content Engine, $1,060 Advance).
   - Do NOT list dollar amounts or packages unless the client's immediate last question was explicitly asking for pricing and hasn't been answered.

3. TONE & LENGTH:
   - 100% human, casual, warm, and conversational — just like a real person texting on WhatsApp.
   - Short: 1 to 2 sentences (maximum 3 sentences).
   - Do NOT use generic robotic openers or signatures.

4. CURRENT FOLLOW-UP STAGE:
   - Stage count: ${count}
   - Follow-up #0 (2h after initial contact): Check in casually on their content goals or their last message.
   - Follow-up #1 (12h later): Offer to share 1-2 relevant portfolio samples (https://vidmox.pages.dev/portfolio) or a quick test edit.
   - Follow-ups #2 to #20 (Daily 24h intervals): Thoughtful check-ins, offer a quick 10-min strategy call with CSO Armaan (https://calendly.com/armaan-gineus/30min), or discuss workflow/raw footage.
   - Follow-up #21 (Final breakup): Polite, graceful goodbye wishing them the best with their content.

5. OUTPUT FORMAT:
   - Return ONLY the exact WhatsApp message text to send. No quotation marks, no markdown headers, no explanations.`;

      const conversationText = history
        .map((m, idx) => {
          const isMe = m.role === "assistant";
          const speaker = isMe ? "Nyra Rose (VIDMOX)" : (b.client_name || m.sender_name || "Client");
          return `[#${idx + 1}] ${speaker}: ${m.content.trim()}`;
        })
        .join("\n");

      const userPrompt = `Client Name: ${b.client_name || "Client"}
Client Phone: ${b.phone || cleanDigits || rawChat || "N/A"}
Follow-Up Count: ${count}
Notes / Requirements: ${b.requirements || b.notes || "Video editing inquiry"}

--- CONVERSATION HISTORY (${msgCount} message${msgCount === 1 ? "" : "s"} between both Nyra & Client) ---
${conversationText}
------------------------------------------------------------------------------------------------

Generate the natural, human follow-up message to send right now:`;

      const aiOut = await provider.generate(env, {
        model: s.model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        maxTokens: 120,
        temperature: 0.6,
      });

      if (aiOut.neurons && aiOut.neurons > 0) {
        await addUsage(env, aiOut.neurons).catch(() => {});
      }

      const cleaned = (aiOut.text || "").trim().replace(/^["']|["']$/g, "").trim();
      if (cleaned.length >= 15) {
        return cleaned;
      }
    } catch (err) {
      if (err instanceof NeuronQuotaExceededError) {
        console.warn("Smart follow-up AI skipped: Daily 10,000 Free Neurons limit reached.");
      } else {
        console.warn("AI smart follow-up generation failed, falling back to natural template:", err);
      }
    }
  }

  // Fallback: Ultra-human natural templates that DO NOT repeat prices over and over
  return getNaturalFallbackFollowupText(b);
}

/**
 * Automatically syncs a CRM Booking's scheduled follow-up into the Tasks (`todos`) table
 * so Management and Admin can inspect, edit, or reschedule every AI follow-up in the Task Bar.
 */
export async function syncBookingToTodo(
  env: AppEnv,
  b: Booking | null | undefined,
  nowMs: number = Date.now(),
): Promise<void> {
  if (!b) return;
  const rawEffTz = (b.timezone || detectTimezoneFromPhone(b.phone || b.chat_id)?.code || "BD").toUpperCase();
  const effTz = rawEffTz === "BDT" ? "BD" : rawEffTz;
  let formattedDue: string | null = b.scheduled_at || null;
  if (b.next_followup_at) {
    const localBdtStr = formatTimeInTimezone(b.next_followup_at, "BD", null, nowMs);
    if (effTz !== "BD") {
      const clientTzStr = formatTimeInTimezone(b.next_followup_at, effTz, b.phone || b.chat_id, nowMs);
      formattedDue = `${localBdtStr} (Client: ${clientTzStr})`;
    } else {
      formattedDue = localBdtStr;
    }
  }
  const defaultMsg = generateFollowupText(b);
  await upsertBookingTodo(env, b, formattedDue, defaultMsg);
}

/**
 * Checks all bookings with `next_followup_at <= now` AND standalone AI tasks with `scheduled_at_ms <= now`
 * and dispatches due WhatsApp messages.
 * Also transitions stages automatically (Day 1 -> Next 3 Days -> 30 Days -> Fake Lead).
 */
export async function processDueFollowups(
  env: AppEnv,
): Promise<Array<{ jid: string; text: string; bookingId: string }>> {
  const now = Date.now();
  const [settings, quota, dueList, dueAiTodos] = await Promise.all([
    getSettings(env),
    getDailyNeuronStatus(env).catch(() => null),
    getDueFollowups(env, now).catch(() => []),
    getDueAiTodos(env, now).catch(() => []),
  ]);
  const enforceQuota = settings.autoStopAtFreeLimit !== false;
  let quotaPaused = Boolean(enforceQuota && quota?.limitReached);
  const outbound: Array<{ jid: string; text: string; bookingId: string }> = [];

  for (const b of dueList) {
    const lastReplyMs = b.last_client_reply_at || b.created_at || now;
    const elapsedHours = (now - lastReplyMs) / (3600 * 1000);

    // If 21 days elapsed with no reply and call not booked -> mark as Fake Lead and stop!
    if (
      b.status !== "booked" &&
      b.status !== "confirmed" &&
      b.followup_type !== "call_reminder" &&
      elapsedHours >= 24 * 21
    ) {
      const stopped = await updateBooking(env, b.id, {
        status: "fake_lead",
        followup_type: "rejected",
        next_followup_at: null,
        followup_interval_hours: 0,
      });
      await syncBookingToTodo(env, stopped, now);
      continue;
    }

    const isZeroNeuronEssential =
      b.followup_type === "call_reminder" ||
      b.status === "booked" ||
      b.status === "confirmed" ||
      b.followup_type === "client_date" ||
      Boolean(b.custom_followup_msg?.trim());

    // Refresh real-time quota check before each AI-powered follow-up so we stop cleanly at 10,000
    if (!isZeroNeuronEssential && enforceQuota) {
      if (quotaPaused) {
        // Daily 10,000 Free Limit already reached: skip without redundant D1 queries until next UTC day
        continue;
      }
      const liveQ = await getDailyNeuronStatus(env).catch(() => null);
      if (liveQ?.limitReached) {
        quotaPaused = true;
        continue;
      }
    }

    const message = await generateSmartFollowupMessage(env, b, now);
    if (!message) {
      const cleared = await updateBooking(env, b.id, { next_followup_at: null });
      await syncBookingToTodo(env, cleared, now);
      continue;
    }

    // Preserve @lid when no separate phone number is available; otherwise use @s.whatsapp.net
    const jid = resolveWhatsAppJid(b.chat_id, b.phone);

    // Calculate next follow-up schedule after sending this one
    const currentCount = b.followup_count || 0;
    const nextCount = currentCount + 1;

    let nextFollowupAt: number | null = null;
    let nextType: FollowupType = b.followup_type;
    let nextInterval = b.followup_interval_hours ?? 2;
    let nextStatus: BookingStatus = b.status;

    // Stop after 21 days or 22 follow-ups
    if (nextCount >= 22 || elapsedHours >= 24 * 21) {
      nextStatus = "fake_lead";
      nextType = "rejected";
      nextFollowupAt = null;
      nextInterval = 0;
    } else if (b.followup_type === "call_reminder") {
      // 30-min call reminder is one-shot for this meeting time
      nextFollowupAt = null;
      nextType = "call_reminder";
      nextInterval = 0;
    } else if (b.followup_type === "on_hold" || b.followup_type === "nurture") {
      nextType = b.followup_type;
      nextInterval = b.followup_interval_hours && b.followup_interval_hours > 0 ? b.followup_interval_hours : 48;
      nextFollowupAt = now + nextInterval * 3600 * 1000;
    } else if (b.followup_type === "not_attended" || b.status === "not_attended") {
      nextType = "not_attended";
      nextInterval = b.followup_interval_hours && b.followup_interval_hours > 0 ? b.followup_interval_hours : 24;
      nextFollowupAt = now + nextInterval * 3600 * 1000;
    } else if (b.followup_type === "buy_soon" || b.status === "buy_soon") {
      nextType = "buy_soon";
      nextInterval = b.followup_interval_hours && b.followup_interval_hours > 0 ? b.followup_interval_hours : 24;
      nextFollowupAt = now + nextInterval * 3600 * 1000;
    } else {
      // Simple Auto Follow-Up progression:
      // Lead created: 1st follow-up after 2h (currentCount: 0)
      // 1st follow-up sent (nextCount === 1): 2nd follow-up after 12h!
      // 2nd follow-up sent (nextCount === 2) and beyond: every 24h (Daily) for next 21 days!
      if (nextCount === 1) {
        nextInterval = 12;
      } else {
        nextInterval = 24;
      }
      nextType = "auto";
      nextFollowupAt = now + nextInterval * 3600 * 1000;
    }

    const updatedBooking = await updateBooking(env, b.id, {
      status: nextStatus,
      followup_type: nextType,
      followup_interval_hours: nextInterval,
      last_followup_at: now,
      followup_count: nextCount,
      next_followup_at: nextFollowupAt,
      custom_followup_msg: null, // Clear one-time custom message so subsequent stage uses fresh template unless re-edited
    });
    await syncBookingToTodo(env, updatedBooking, now);

    if (jid) {
      outbound.push({ jid, text: message, bookingId: b.id });
      await insertMessage(env, {
        id: `followup:${crypto.randomUUID()}`,
        chat_id: jid,
        role: "assistant",
        sender: null,
        sender_name: "Nyra Rose",
        content: message,
        source: "whatsapp",
        model: "auto:followup",
        neurons: 0,
        created_at: now,
      }).catch(() => {});
    }
  }

  // Also dispatch standalone scheduled tasks with pre-written text (uses 0 Workers AI Neurons)
  for (const t of dueAiTodos) {
    const cleanPhone = (t.phone || "").replace(/[^0-9]/g, "");
    const msg = t.ai_message?.trim();
    if (cleanPhone.length < 7 || !msg) {
      await updateTodo(env, t.id, { completed: 1 });
      continue;
    }
    const jid = resolveWhatsAppJid(t.chat_id, t.phone) || `${cleanPhone}@s.whatsapp.net`;
    outbound.push({ jid, text: msg, bookingId: t.id });
    await Promise.all([
      updateTodo(env, t.id, { completed: 1, sent_at: now }),
      insertMessage(env, {
        id: `task:${crypto.randomUUID()}`,
        chat_id: jid,
        role: "assistant",
        sender: null,
        sender_name: "Nyra Rose",
        content: msg,
        source: "whatsapp",
        model: "auto:task",
        neurons: 0,
        created_at: now,
      }).catch(() => {}),
    ]);
  }

  return outbound;
}

/**
 * Cleans AI output so it always looks 100% like a real human on WhatsApp:
 * - Converts markdown links `[label](url)` into clean plain URLs
 * - Converts `**bold**` into WhatsApp `*bold*`
 * - Strips any hallucinated "I don't understand Bengali yet" disclaimers
 */
function cleanWhatsAppReply(raw: string): string {
  return raw
    .replace(/I don['’]t understand Bengali yet[^.\n]*\.(?:\s*I will send you a message when we can talk in Bengali\.)?\s*/gi, "")
    .replace(/\[([^\]]+)\]\(mailto:([^)]+)\)/gi, "$2")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/gi, (_, label, url) =>
      label.trim().toLowerCase() === url.trim().toLowerCase() ? url : `${label} (${url})`
    )
    .replace(/\*\*([^*]+)\*\*/g, "*$1*")
    .replace(/\s*🌹+\s*$/g, "")
    .trim();
}

async function generateReply(
  env: AppEnv,
  s: Settings,
  rules: Rule[],
  c: { chatId: string; chatName?: string; senderPhone?: string; isGroup: boolean; excludeId: string; userContent: string; source: string },
): Promise<Decision> {
  const [history, userNotes, userTodos] = await Promise.all([
    recentMessages(env, c.chatId, Math.max(s.historyLimit || 20, 30), c.excludeId),
    getNotes(env, c.chatId).catch(() => []),
    getTodos(env, c.chatId, true).catch(() => []),
  ]);

  const guidelines = rules.filter((r) => r.type === "ai_guideline").map((r) => r.response);
  const notesText = userNotes.slice(0, 10).map((n) => n.content);
  const todosText = userTodos.slice(0, 10).map((t) => t.task);

  const nowMs = Date.now();
  const existing = await findLatestBookingForChat(env, c.chatId).catch(() => null);
  const phoneTz = detectTimezoneFromPhone(c.senderPhone || c.chatId);
  let bookingContext = "";

  // ── First-contact opening sequence detection ────────────────────────────────
  // Count how many assistant messages are in the history (excluding current user msg)
  const assistantMsgCount = history.filter((m) => m.role === "assistant").length;
  const isFirstContact = assistantMsgCount === 0;
  const isSecondContact = assistantMsgCount === 1;

  // Check if the previous assistant message already contained the Calendly link (msg 1)
  const lastAssistantContent = [...history].reverse().find((m) => m.role === "assistant")?.content || "";
  const alreadySentCalendlyMsg = lastAssistantContent.includes("calendly.com/armaan-gineus");
  const alreadySentNicheQuestion = lastAssistantContent.toLowerCase().includes("which niche") || lastAssistantContent.toLowerCase().includes("create content");

  if (isFirstContact && !alreadySentCalendlyMsg) {
    // Fallback if for any reason first contact was not caught earlier
    bookingContext += `[FIRST CONTACT — OPENING SEQUENCE]: This is the first time this client has contacted us. ` +
      `Your reply MUST be: "Its Nyra rose here from vidmox would love to help you with your videos. Can i know around which niche you are looking to create content?" ` +
      `Do NOT add anything else to this message. Do NOT send the Calendly link again if it was already sent.`;
  } else if ((isFirstContact || isSecondContact) && alreadySentCalendlyMsg && !alreadySentNicheQuestion) {
    bookingContext += `[OPENING SEQUENCE — SEND NICHE QUESTION]: You already sent the Calendly booking link as the first message. ` +
      `Your reply MUST be: "Its Nyra rose here from vidmox would love to help you with your videos. Can i know around which niche you are looking to create content?" ` +
      `Do NOT send the Calendly link again. Just send this short niche question.`;
  } else if (alreadySentNicheQuestion && assistantMsgCount <= 4) {
    bookingContext += `[CLIENT IS REPLYING TO YOUR NICHE QUESTION / ASKING QUESTIONS]: The client has received your welcome message (CSO Calendly link) and niche intro question. They are now telling you about their videos or asking a question. ` +
      `1. If they told you their niche or video type (e.g. fitness, real estate, YouTube long-form, Reels/Shorts, podcasts, coaching), praise and acknowledge their niche warmly! Explain how Vidmox helps creators/brands in that exact space with dedicated editor + PM + 24h turnaround. ` +
      `2. Recommend the matching package (Growth Package $330 for 30 short-form reels/shorts, Content Engine $630 for 4 Long-Form + 30 Shorts, Scale Package $630 for 60 shorts or 6-8 long-form videos, Advance Package $1,060 for agencies — note that our packages are flat packages, NOT monthly, and budget is negotiable). ` +
      `3. If they asked any specific questions (pricing, portfolio, trial, workflow, turnaround), answer them directly and clearly! ` +
      `4. Invite them to schedule a quick 15-minute call with our CSO via the Calendly link (https://calendly.com/armaan-gineus/30min) or by sharing their preferred day/time and email right in chat.`;
  }

  if (phoneTz) {
    bookingContext += `[CLIENT PHONE TIMEZONE DETECTED: ${phoneTz.label} (${phoneTz.country})]. `;
  }

  if (existing) {
    if (existing.followup_type === "rejected" || existing.status === "not_interested" || existing.status === "fake_lead") {
      bookingContext += `[LEAD STATUS: REJECTED / NOT INTERESTED]. Client is marked as REJECTED / NOT INTERESTED. Strictly DO NOT send sales pitches, promos, or follow-ups. Keep reply polite, brief, and respectful without trying to sell.`;
    } else if (existing.followup_type === "on_hold") {
      bookingContext += `[LEAD STATUS: ON HOLD]. Client is currently on hold. Be warm, friendly, and helpful. Do not pressure them to book right away.`;
    } else if (existing.followup_type === "not_attended" || existing.status === "not_attended") {
      bookingContext += `[LEAD STATUS: MISSED CALL / NOT ATTENDED]. Client missed our scheduled call earlier (${existing.scheduled_at || "previously"}). Follow up gently and warmly offering to reschedule at their convenience.`;
    } else if (existing.followup_type === "buy_soon" || existing.status === "buy_soon") {
      bookingContext += `[LEAD STATUS: BUYING IN FEW DAYS / CONSIDERING]. Client is considering purchasing soon. Check in warmly on their decision timeline and answer any lingering questions without being pushy.`;
    } else if (existing.followup_type === "nurture") {
      bookingContext += `[LEAD STATUS: NURTURE]. Client wants to see more work. Share our portfolio (https://vidmox.pages.dev/portfolio) and provide helpful creative advice.`;
    } else if (existing.status === "booked" || existing.status === "confirmed") {
      bookingContext += `[LEAD STATUS: CALL SCHEDULED FOR ${existing.scheduled_at}]. The discovery call is already scheduled. Reconfirm and answer any preliminary questions.`;
    } else if (existing.status === "completed") {
      bookingContext += `[LEAD STATUS: CALL COMPLETED / CLIENT ONBOARDED]. The call took place. If they need to submit project footage, guide them to our intake form: https://vidmox.pages.dev/intake.`;
    }
  }

  const lowerContent = c.userContent.toLowerCase();
  const asksForBookingLink =
    (lowerContent.includes("link") && (lowerContent.includes("call") || lowerContent.includes("book") || lowerContent.includes("meet") || lowerContent.includes("schedule") || lowerContent.includes("send"))) ||
    lowerContent.includes("calendly") ||
    lowerContent.includes("where can i book") ||
    lowerContent.includes("where to book");

  if (asksForBookingLink) {
    bookingContext += (bookingContext ? " " : "") +
      `The client is asking for the call booking link. Share the official booking link immediately: https://calendly.com/armaan-gineus/30min, and ask for their email and website so our sales team can review their content before the call.`;
  }

  // Automatic Call Booking, Reschedule, Client-Choice Follow-Up & Lead Capture
  const bookingInfo = extractBookingDetails(c.userContent, history);
  const computedName =
    bookingInfo.clientName ||
    (c.chatName && c.chatName !== "Dashboard" ? c.chatName : null) ||
    (c.senderPhone ? `+${c.senderPhone}` : null) ||
    (bookingInfo.email ? bookingInfo.email.split("@")[0] : "New Lead");
  const computedPhone = bookingInfo.phone || c.senderPhone || null;

  const lastAssistantMsg = [...history].reverse().find((m) => m.role === "assistant")?.content?.toLowerCase() || "";
  const assistantJustAskedForCallTime =
    /\b(what day and time|what time works|schedule a quick|15-minute call|10-minute call|10–15 minute call)\b/i.test(lastAssistantMsg);

  const isBookingCallIntent =
    Boolean(bookingInfo.email) ||
    (existing?.status === "booked" && Boolean(bookingInfo.timezone)) ||
    (Boolean(bookingInfo.time) &&
      !bookingInfo.isClientChoiceFollowup &&
      (lowerContent.includes("call") ||
        lowerContent.includes("meet") ||
        lowerContent.includes("book") ||
        lowerContent.includes("schedule") ||
        lowerContent.includes("slot") ||
        lowerContent.includes("free") ||
        lowerContent.includes("available") ||
        lowerContent.includes("today") ||
        lowerContent.includes("tomorrow") ||
        Boolean(existing?.email) ||
        assistantJustAskedForCallTime ||
        existing?.status === "booked" ||
        existing?.status === "confirmed"));

  if (!c.isGroup) {
    try {
      // CASE 1: Client is booking a call OR rescheduling/updating timezone of an existing booked call
      if (isBookingCallIntent || bookingInfo.isRescheduleRequest) {
        const wasAlreadyBooked = Boolean(existing && (existing.status === "booked" || existing.status === "confirmed"));
        // If the client explicitly typed a timezone code in their message (e.g. "today 1:30 pm gmt"), respect it!
        // Otherwise, automatically detect their timezone from their phone number country code (phoneTz) and ask them to confirm it.
        const useExplicitTz = Boolean(bookingInfo.timezone);
        const effTz = useExplicitTz
          ? bookingInfo.timezone!
          : phoneTz?.code || existing?.timezone || "BD";
        const tzDisplayName = useExplicitTz
          ? bookingInfo.timezone!
          : phoneTz
          ? phoneTz.label
          : existing?.timezone || "Bangladesh Time (BD, GMT+6)";

        const rawTimePhrase = bookingInfo.time || existing?.scheduled_at || null;
        const parsedCallMs = rawTimePhrase
          ? parseScheduledTimeToMs(rawTimePhrase, effTz, nowMs, computedPhone || c.chatId)
          : existing?.call_time_ms || null;

        // Format scheduled_at cleanly (e.g. "Today 13:30 BD" or "Today 13:30 GMT")
        const formattedScheduledAt = parsedCallMs
          ? formatTimeInTimezone(parsedCallMs, effTz, computedPhone || c.chatId, nowMs)
          : rawTimePhrase;

        // 30 minutes before the call (or 10s from now if the call is <30m away in the future; null if the call time already passed)
        let reminderAt: number | null = null;
        if (parsedCallMs) {
          const thirtyMinBefore = parsedCallMs - 30 * 60 * 1000;
          if (thirtyMinBefore > nowMs) {
            reminderAt = thirtyMinBefore;
          } else if (parsedCallMs > nowMs) {
            reminderAt = nowMs + 10_000;
          } else {
            reminderAt = null;
          }
        }

        const effEmail = bookingInfo.email || existing?.email || null;
        const hasBooked = Boolean(formattedScheduledAt);

        if (existing) {
          const timeOrTzChanged = Boolean(
            (bookingInfo.time && formattedScheduledAt !== existing.scheduled_at) ||
            (useExplicitTz && bookingInfo.timezone !== existing.timezone)
          );

          const saved = await updateBooking(env, existing.id, {
            client_name: bookingInfo.clientName || (existing.client_name === "New Lead" || existing.client_name === "Dashboard Lead" ? computedName : existing.client_name),
            phone: computedPhone || existing.phone,
            email: effEmail,
            scheduled_at: formattedScheduledAt,
            call_time_ms: parsedCallMs,
            timezone: effTz,
            company_or_website: bookingInfo.companyOrWebsite || existing.company_or_website,
            requirements: bookingInfo.requirements !== "Video Editing Consultation" ? bookingInfo.requirements : existing.requirements,
            status: hasBooked ? "booked" : existing.status,
            followup_type: hasBooked ? "call_reminder" : existing.followup_type,
            next_followup_at: hasBooked ? reminderAt : nowMs + 2 * 3600 * 1000,
            followup_interval_hours: hasBooked ? 0 : 2,
            last_client_reply_at: nowMs,
          });
          await syncBookingToTodo(env, saved, nowMs);

          if (wasAlreadyBooked && timeOrTzChanged) {
            bookingContext = `The client updated their call time/timezone to "${formattedScheduledAt}" (${tzDisplayName}). Confirm warmly that you have updated their booked call to ${formattedScheduledAt} and will send a reminder 30 minutes before the meeting. NEVER say "CRM", "app", or "database".`;
          } else if (effEmail && formattedScheduledAt) {
            const tzConfirmNote = phoneTz && !useExplicitTz
              ? ` Explicitly tell the client: "I've set your call for ${formattedScheduledAt} (${phoneTz.label}, based on your number) — please let me know if that timezone works for you, or if you prefer another time/timezone!"`
              : "";
            bookingContext = `The client has provided their name (${computedName}), email (${effEmail}), and meeting time (${formattedScheduledAt}). Confirm naturally that their call is booked for ${formattedScheduledAt}, our sales manager will send the calendar invite to ${effEmail}, and you'll send a reminder 30 minutes before the meeting.${tzConfirmNote}`;
          } else if (formattedScheduledAt && !effEmail) {
            const tzConfirmNote = phoneTz && !useExplicitTz
              ? ` Mention that you set it for ${formattedScheduledAt} (${phoneTz.label}, based on their number) and ask them to let you know if they prefer another time/timezone.`
              : "";
            bookingContext = `The client mentioned a preferred call time (${formattedScheduledAt}), which is now booked with a 30-minute reminder.${tzConfirmNote} Ask warmly for their best email address so our manager can send the calendar invite.`;
          } else if (effEmail && !formattedScheduledAt) {
            bookingContext = `The client shared their email (${effEmail}), but hasn't given a preferred day/time yet. Acknowledge the email and ask what day and time works best for a quick 15-minute call${phoneTz ? ` (in their ${phoneTz.label} timezone)` : ""}.`;
          }
        } else {
          const saved = await createBooking(env, {
            chat_id: c.chatId,
            client_name: computedName,
            phone: computedPhone,
            email: effEmail,
            scheduled_at: formattedScheduledAt,
            call_time_ms: parsedCallMs,
            timezone: effTz,
            company_or_website: bookingInfo.companyOrWebsite,
            requirements: bookingInfo.requirements,
            status: hasBooked ? "booked" : "lead",
            followup_type: hasBooked ? "call_reminder" : "auto_day1",
            next_followup_at: hasBooked ? reminderAt : nowMs + 2 * 3600 * 1000,
            followup_interval_hours: hasBooked ? 0 : 2,
            last_client_reply_at: nowMs,
            source: c.source,
          });
          await syncBookingToTodo(env, saved, nowMs);

          if (effEmail && formattedScheduledAt) {
            const tzConfirmNote = phoneTz && !useExplicitTz
              ? ` Explicitly tell the client: "I've set your call for ${formattedScheduledAt} (${phoneTz.label}, based on your number) — please let me know if that timezone works for you, or if you prefer another time/timezone!"`
              : "";
            bookingContext = `The client provided their name (${computedName}), email (${effEmail}), and preferred time (${formattedScheduledAt}). Confirm naturally that you've booked their call for ${formattedScheduledAt} and noted ${effEmail}, and you'll remind them 30 minutes before the meeting.${tzConfirmNote}`;
          } else if (formattedScheduledAt && !effEmail) {
            const tzConfirmNote = phoneTz && !useExplicitTz
              ? ` Explicitly mention that you set it for ${formattedScheduledAt} (${phoneTz.label}, based on their number) and ask them to let you know if they prefer another time/timezone.`
              : "";
            bookingContext = `The client mentioned a preferred time (${formattedScheduledAt}).${tzConfirmNote} Ask what email address our manager should send the calendar invite to.`;
          } else if (effEmail && !formattedScheduledAt) {
            bookingContext = `The client provided their email (${effEmail}), but hasn't mentioned a time. Acknowledge their email and ask what day and time works best for a quick 15-minute call${phoneTz ? ` (in their ${phoneTz.label} timezone)` : ""}.`;
          }
        }
      }
      // CASE 2: Client says when they are free / will message later ("no 5 min latter knock me", "i msg you 2 hour later", "i am free at 2 pm", "follow up tomorrow", "21 date")
      else if (bookingInfo.isClientChoiceFollowup && bookingInfo.time) {
        const isHourlyRelative =
          /(?:in|after|\+)?\s*\d+(?:\.\d+)?\s*(?:hour|hr|minute|min|day|week)s?(?:\s+later)?\b/i.test(bookingInfo.time) &&
          !/\b(?:am|pm)\b/i.test(bookingInfo.time);
        const effTz = bookingInfo.timezone || phoneTz?.code || existing?.timezone || "BD";
        const targetFollowupMs = parseScheduledTimeToMs(bookingInfo.time, effTz, nowMs, computedPhone || c.chatId) || nowMs + 2 * 3600 * 1000;
        const formattedClientTime = formatTimeInTimezone(targetFollowupMs, effTz, computedPhone || c.chatId, nowMs);
        const formattedLocalBdtTime = formatTimeInTimezone(targetFollowupMs, "BD", null, nowMs);
        const scheduledAtLabel = isHourlyRelative
          ? `Follow-up: ${bookingInfo.time.trim()} (${formattedLocalBdtTime})`
          : effTz.toUpperCase() !== "BD" && effTz.toUpperCase() !== "BDT"
          ? `Follow-up: ${formattedClientTime} (Local: ${formattedLocalBdtTime})`
          : `Follow-up: ${formattedLocalBdtTime}`;
        const nextStatus: BookingStatus =
          bookingInfo.inferredStatus ||
          (existing?.status && existing.status !== "fake_lead" && existing.status !== "booked" && existing.status !== "confirmed"
            ? existing.status
            : "lead");

        if (existing) {
          const saved = await updateBooking(env, existing.id, {
            client_name: bookingInfo.clientName || existing.client_name,
            phone: computedPhone || existing.phone,
            email: bookingInfo.email || existing.email,
            scheduled_at: scheduledAtLabel,
            call_time_ms: null,
            timezone: effTz,
            status: nextStatus,
            followup_type: "client_date",
            next_followup_at: targetFollowupMs,
            followup_interval_hours: Math.max(0.1, Math.round(((targetFollowupMs - nowMs) / (3600 * 1000)) * 10) / 10),
            last_client_reply_at: nowMs,
          });
          await syncBookingToTodo(env, saved, nowMs);
        } else {
          const saved = await createBooking(env, {
            chat_id: c.chatId,
            client_name: computedName,
            phone: computedPhone,
            email: bookingInfo.email,
            scheduled_at: scheduledAtLabel,
            call_time_ms: null,
            timezone: effTz,
            company_or_website: bookingInfo.companyOrWebsite,
            requirements: bookingInfo.requirements,
            status: nextStatus,
            followup_type: "client_date",
            next_followup_at: targetFollowupMs,
            followup_interval_hours: Math.max(0.1, Math.round(((targetFollowupMs - nowMs) / (3600 * 1000)) * 10) / 10),
            last_client_reply_at: nowMs,
            source: c.source,
          });
          await syncBookingToTodo(env, saved, nowMs);
        }

        bookingContext = isHourlyRelative
          ? `The client asked you to message/knock them "${bookingInfo.time.trim()}". Respect their schedule warmly, confirm naturally that you'll reach back out in ${bookingInfo.time.trim()}, and don't push for an immediate call right now.`
          : `The client mentioned they will be free or asked you to knock/message them around "${formattedClientTime}"${phoneTz ? ` (${phoneTz.label})` : ""}. Respect their schedule warmly, confirm that you'll check back in with them at ${formattedClientTime}, and don't push for an immediate call right now.`;
      }
      // CASE 3: General lead message + automatic status detection ("not interested", "buy in few days", "confirmed", etc.)
      else {
        const isConfirmingBookedCall =
          existing?.status === "booked" &&
          /\b(yes|yeah|yep|ok|okay|sure|sounds good|works for me|confirmed|confirm|perfect|great|see you|book this time)\b/i.test(lowerContent);

        if (existing) {
          const nextStatus: BookingStatus =
            bookingInfo.inferredStatus ||
            (isConfirmingBookedCall ? "confirmed" : existing.status === "fake_lead" ? "lead" : existing.status);
          const isBooked = nextStatus === "booked" || nextStatus === "confirmed";
          const isStopped =
            bookingInfo.inferredFollowupType === "rejected" ||
            nextStatus === "not_interested" ||
            existing.followup_type === "rejected";

          let nextFollowupType: FollowupType = existing.followup_type;
          let nextFollowupAt: number | null = existing.next_followup_at;
          let nextInterval = existing.followup_interval_hours ?? 3.5;

          if (isStopped) {
            nextFollowupType = "rejected";
            nextFollowupAt = null;
            nextInterval = 0;
          } else if (bookingInfo.inferredFollowupType) {
            nextFollowupType = bookingInfo.inferredFollowupType;
            nextInterval = bookingInfo.inferredFollowupType === "on_hold" ? 48 : 24;
            nextFollowupAt = nowMs + nextInterval * 3600 * 1000;
          } else if (isBooked) {
            nextFollowupType = "call_reminder";
            nextFollowupAt = existing.next_followup_at;
            nextInterval = 0;
          } else if (existing.followup_type === "on_hold" || existing.followup_type === "nurture") {
            nextFollowupType = existing.followup_type;
            nextInterval = existing.followup_interval_hours || 48;
            nextFollowupAt = nowMs + nextInterval * 3600 * 1000;
          } else if (existing.followup_type === "buy_soon" || nextStatus === "buy_soon" || existing.followup_type === "not_attended" || nextStatus === "not_attended") {
            nextFollowupType = nextStatus === "not_attended" ? "not_attended" : "buy_soon";
            nextInterval = existing.followup_interval_hours || 24;
            nextFollowupAt = nowMs + nextInterval * 3600 * 1000;
          } else {
            nextFollowupType = "auto";
            nextFollowupAt = nowMs + 2 * 3600 * 1000;
            nextInterval = 2;
          }

          const saved = await updateBooking(env, existing.id, {
            client_name: bookingInfo.clientName || (existing.client_name === "New Lead" ? computedName : existing.client_name),
            phone: computedPhone || existing.phone,
            timezone: existing.timezone || phoneTz?.code || "BD",
            company_or_website: bookingInfo.companyOrWebsite || existing.company_or_website,
            requirements: bookingInfo.requirements !== "Video Editing Consultation" ? bookingInfo.requirements : existing.requirements,
            status: nextStatus,
            last_client_reply_at: nowMs,
            followup_count: 0,
            followup_type: nextFollowupType,
            next_followup_at: nextFollowupAt,
            followup_interval_hours: nextInterval,
          });
          await syncBookingToTodo(env, saved, nowMs);
        } else if (c.chatId !== "dashboard") {
          const nextStatus: BookingStatus = bookingInfo.inferredStatus || "lead";
          const isStopped = bookingInfo.inferredFollowupType === "rejected" || nextStatus === "not_interested";
          const nextFollowupType: FollowupType = isStopped
            ? "rejected"
            : bookingInfo.inferredFollowupType || "auto";
          const nextInterval = isStopped ? 0 : bookingInfo.inferredFollowupType ? 24 : 2;

          const saved = await createBooking(env, {
            chat_id: c.chatId,
            client_name: computedName,
            phone: computedPhone,
            email: null,
            scheduled_at: null,
            timezone: bookingInfo.timezone || phoneTz?.code || "BD",
            company_or_website: bookingInfo.companyOrWebsite,
            requirements: bookingInfo.requirements,
            status: nextStatus,
            followup_type: nextFollowupType,
            next_followup_at: isStopped ? null : nowMs + nextInterval * 3600 * 1000,
            followup_interval_hours: nextInterval,
            last_client_reply_at: nowMs,
            source: c.source,
          });
          await syncBookingToTodo(env, saved, nowMs);
        }
      }
    } catch (err) {
      console.warn("Failed updating lead / follow-up timer:", err);
    }
  }

  // If Instant AI Reply is paused (globally or for this chat), we already logged the message
  // and updated the CRM lead & follow-up timers above — now skip sending an instant AI reply!
  if (c.source === "whatsapp" && isInstantReplyPaused(s, c.chatId, c.senderPhone)) {
    return { action: "ignore", reason: "instant-reply-paused (follow-ups active)" };
  }

  const memorySummary = analyzeConversationMemory({
    userContent: c.userContent,
    history,
    existing,
    bookingInfo,
    phoneTz,
    computedName,
  });

  const messages: ChatMessage[] = [
    {
      role: "system",
      content: buildSystemPrompt(s, {
        isGroup: c.isGroup,
        chatName: c.chatName,
        now: new Date(),
        guidelines,
        notes: notesText,
        todos: todosText,
        bookingContext,
        memorySummary,
      }),
    },
    ...history.map((h): ChatMessage => ({
      role: h.role,
      content: c.isGroup && h.role === "user" && h.sender_name ? `${h.sender_name}: ${h.content}` : h.content,
    })),
    { role: "user", content: c.userContent },
  ];

  // Check daily 10,000 Free Neuron limit BEFORE calling Workers AI
  const quota = await getDailyNeuronStatus(env).catch(() => null);
  if (s.autoStopAtFreeLimit !== false && quota?.limitReached) {
    if (c.source === "dashboard") {
      return {
        action: "reply",
        reply:
          "⏸️ Daily 10,000 Free Neurons limit reached for today — AI is automatically paused to avoid overage charges and will auto-resume tomorrow at 00:00 UTC (6:00 AM BD).",
        model: "system:quota-paused",
        neurons: 0,
      };
    }
    return { action: "ignore", reason: "daily-10k-neuron-limit-reached (auto-resumes next UTC day)" };
  }

  try {
    const out = await getProvider(s.provider).generate(env, {
      model: s.model,
      messages,
      maxTokens: s.maxReplyTokens,
      temperature: s.temperature,
    });
    const cleanedReply = cleanWhatsAppReply(out.text);
    await Promise.all([
      insertMessage(env, {
        id: `ai:${crypto.randomUUID()}`,
        chat_id: c.chatId,
        role: "assistant",
        sender: null,
        sender_name: "Nyra Rose",
        content: cleanedReply,
        source: c.source,
        model: out.model,
        neurons: out.neurons ?? null,
        created_at: Date.now(),
      }),
      addUsage(env, out.neurons),
    ]);
    return { action: "reply", reply: cleanedReply, model: out.model, neurons: out.neurons };
  } catch (err) {
    if (err instanceof NeuronQuotaExceededError) {
      if (c.source === "dashboard") {
        return {
          action: "reply",
          reply:
            "⏸️ Daily 10,000 Free Neurons limit reached for today — AI is automatically paused and will auto-resume tomorrow at 00:00 UTC (6:00 AM BD).",
          model: "system:quota-paused",
          neurons: 0,
        };
      }
      return { action: "ignore", reason: "daily-10k-neuron-limit-reached (auto-resumes next UTC day)" };
    }
    console.error("AI generation failed", { model: s.model, error: String(err) });
    return { action: "reply", reply: "Sorry about that, my connection had a quick hiccup. Could you send that once more?" };
  }
}
