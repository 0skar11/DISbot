// geminiEngine.js — what the two kinds of Gemini room share: the chat room (geminiRoomService.js) and the owners'
// assistant room (assistantRoomService.js). The limits and pauses, which messages are questions, the room's recent
// messages, the request to Gemini with the fallback models, and the reply that pings nobody.
//
// Limits (GEMINI_LIMITS), for both rooms together: 5 answers a minute per member, 30 a minute for the whole bot, 4 at
// once and one at a time per member, 1500 characters in. A failed model is never asked again for the same answer; after
// a 429, a server error, a timeout or a refused key Gemini is left alone for a while (pauseAfter). Only the asker
// throws (GeminiError); the rooms catch it and answer with a short Arabic apology.

import { getCommandPrefix } from '../../config/bot.js';
import { GEMINI_LIMITS, geminiFallbackModel } from '../../config/geminiRoom.js';
import { getGuildConfig } from '../config/guildConfig.js';
import { generateContent, listChatModels, readAnswer } from './geminiClient.js';

export const GEMINI_REPLIES = Object.freeze({
  error: 'معلش، حصلت مشكلة وأنا بجهز الرد 🙏 جرب تاني كمان شوية.',
  blocked: 'معلش، مقدرش أرد على الكلام ده.',
  slow: '⏳ براحة شوية، استنى دقيقة وابعت تاني.',
  busy: '⏳ عليا ضغط دلوقتي، جرب كمان شوية.',
  tooLong: `رسالتك طويلة شوية، اختصرها لحد ${GEMINI_LIMITS.maxInputChars} حرف.`,
});

// 02_commandFeedback.js runs the trust words in every channel (and marks the message it took).
const TRUST_WORDS = new Set(['trust', 'untrust', 'تراست', 'انتراست']);
export const TRUST_MARKER = '__titanbot_trust_handled__';
// A command for a bot: `!play`, `-p`, `$bal`, `?help`, `/imagine`, `.rank`, `>top`.
const COMMAND_PREFIXED = /^[!?$%&+\-./;=>^]{1,2}[\p{L}\p{N}]/u;
const AFK_WORD = /^(?:afk|افك|أفك)(?:\s|$)/iu;
const LEADING_MENTION = /^<@!?(\d{17,20})>\s*/u;
const TYPING_EVERY_MS = 8_000;
const NO_CLIENT = {};

export const quietly = async (run) => {
  try {
    return await run();
  } catch {
    return null;
  }
};

const keyOf = (client) => (client && typeof client === 'object' ? client : NO_CLIENT);

// ---- Limits ------------------------------------------------------------------------------------------------

const states = new WeakMap();

/** The limits, pauses and model memory of `client`, shared by both rooms. */
export function stateOf(client) {
  const key = keyOf(client);
  let state = states.get(key);
  if (!state) {
    state = {
      users: new Map(), global: [], inFlight: new Set(), noticed: new Map(), pausedUntil: 0,
      warnedNoKey: false, warnedAssistantNoKey: false, warnedKey: false,
    };
    states.set(key, state);
  }
  return state;
}

function recent(times, now) {
  while (times.length && times[0] <= now - GEMINI_LIMITS.windowMs) times.shift();
  return times;
}

// One notice a minute per member: someone who keeps sending is not answered over and over.
function refuse(state, userId, reason, now) {
  if ((state.noticed.get(userId) ?? 0) > now) return { ok: false, notify: false, reason };
  if (state.noticed.size > 1000) {
    for (const [id, until] of state.noticed) if (until <= now) state.noticed.delete(id);
  }
  state.noticed.set(userId, now + GEMINI_LIMITS.windowMs);
  return { ok: false, notify: true, reason };
}

/** Takes an answer slot for `userId`; the caller frees it with `state.inFlight.delete(userId)`. */
export function takeSlot(state, userId, now) {
  recent(state.global, now);
  if (state.users.size > 1000) {
    for (const [id, times] of state.users) if (!recent(times, now).length) state.users.delete(id);
  }
  const mine = recent(state.users.get(userId) || [], now);
  // One answer at a time per member; a message sent meanwhile is left alone.
  if (state.inFlight.has(userId)) return { ok: false, notify: false, reason: 'slow' };
  if (mine.length >= GEMINI_LIMITS.perUserPerMinute) return refuse(state, userId, 'slow', now);
  if (state.pausedUntil > now || state.global.length >= GEMINI_LIMITS.globalPerMinute
    || state.inFlight.size >= GEMINI_LIMITS.maxConcurrent) return refuse(state, userId, 'busy', now);
  mine.push(now);
  state.users.set(userId, mine);
  state.global.push(now);
  state.inFlight.add(userId);
  return { ok: true };
}

/** No retries: after a refusal or an outage nobody's message goes to Gemini for a while. */
export function pauseAfter(state, error, now, log) {
  let pauseMs = 0;
  if (error?.kind === 'http' && error.status === 429) pauseMs = Math.max(60_000, error.retryAfterMs ?? 0);
  else if (error?.kind === 'http' && (error.status === 401 || error.status === 403)) {
    pauseMs = 10 * 60_000;
    if (!state.warnedKey) {
      state.warnedKey = true;
      log.warn(`Gemini room: Gemini refused the API key (HTTP ${error.status}); check GEMINI_API_KEY.`);
    }
  } else if (error?.kind === 'http' && error.status >= 500) pauseMs = 15_000;
  else if (error?.kind === 'timeout' || error?.kind === 'network') pauseMs = 10_000;
  if (pauseMs) state.pausedUntil = Math.max(state.pausedUntil, now + pauseMs);
}

// ---- The question and its context --------------------------------------------------------------------------

export async function prefixesOf(message, client, options) {
  if (Array.isArray(options.prefixes)) return options.prefixes;
  const config = await quietly(() => getGuildConfig(client, message.guild.id));
  return [config?.prefix, getCommandPrefix()].filter((prefix) => typeof prefix === 'string' && prefix.trim());
}

export const isCommandText = (text, prefixes) => COMMAND_PREFIXED.test(text) || prefixes.some((prefix) => text.startsWith(prefix));

function isBotUser(message, userId) {
  return Boolean(message.mentions?.users?.get?.(userId)?.bot || message.guild?.members?.cache?.get?.(userId)?.user?.bot);
}

/** The text Gemini should answer, or null when the message is not for Gemini (a command, a trust word, ...). */
export function questionOf(message, client, prefixes) {
  let text = String(message.content ?? '').trim();
  if (!text || text === TRUST_MARKER) return null;
  const leading = text.match(LEADING_MENTION);
  if (leading && leading[1] === String(client?.user?.id ?? '')) text = text.slice(leading[0].length).trim();
  else if (leading && isBotUser(message, leading[1])) return null; // `@OtherBot play ...` is for that bot
  if (!text || isCommandText(text, prefixes)) return null;
  if (TRUST_WORDS.has(text.split(/\s+/u, 1)[0].toLowerCase()) || AFK_WORD.test(text)) return null;
  return text;
}

/** The chat room keeps the bot's messages and every person's (no other bot, no webhook). */
const keepBotAndPeople = (earlier, botId) => String(earlier.author?.id ?? '') === botId || (!earlier.author?.bot && !earlier.webhookId);

/**
 * The room's last few messages before `message` (this channel only), oldest first: not too old, no command, and
 * only the authors `keep(earlier, botId)` accepts.
 */
export async function recentRoomMessages(message, client, prefixes, { keep = keepBotAndPeople, count = GEMINI_LIMITS.contextMessages } = {}) {
  const { contextMaxAgeMs } = GEMINI_LIMITS;
  const fetched = await quietly(() => message.channel.messages.fetch({ limit: count + 4, before: message.id }));
  const botId = String(client?.user?.id ?? '');
  const since = (message.createdTimestamp || Date.now()) - contextMaxAgeMs;
  return [...(fetched?.values?.() ?? [])]
    .filter((earlier) => earlier && earlier.id !== message.id && !earlier.system && (earlier.createdTimestamp ?? 0) >= since)
    .filter((earlier) => keep(earlier, botId))
    .filter((earlier) => {
      const text = String(earlier.content ?? '').trim();
      return text && text !== TRUST_MARKER && !isCommandText(text, prefixes);
    })
    .sort((a, b) => (a.createdTimestamp ?? 0) - (b.createdTimestamp ?? 0))
    .slice(-count);
}

// ---- Answering ---------------------------------------------------------------------------------------------

/** Sends `parts` as a reply (then follow-ups) that pings nobody; `components` go on the last one. */
export async function sendAnswer(message, parts, components = null) {
  const list = (Array.isArray(parts) ? parts : [parts]).filter(Boolean);
  let last = null;
  for (const [index, content] of list.entries()) {
    const payload = { content, allowedMentions: { parse: [], repliedUser: false } };
    if (components && index === list.length - 1) payload.components = components;
    last = index === 0
      ? (await quietly(() => message.reply(payload))) || (await quietly(() => message.channel.send(payload)))
      : await quietly(() => message.channel.send(payload));
  }
  return last;
}

export function startTyping(channel) {
  const tick = () => {
    quietly(() => channel?.sendTyping?.());
  };
  tick();
  const timer = setInterval(tick, TYPING_EVERY_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

const MODEL_LIST_TTL_MS = 60 * 60_000;
const WORKING_MODEL_MS = 10 * 60_000; // after a fallback model answered, new questions start with it this long

/**
 * Models to try when the main one fails: GEMINI_FALLBACK_MODEL if set, then the chat models this key can use
 * (listed from the API once an hour), the main model left out. Never throws.
 */
async function* fallbackModels({ state, apiKey, env, fetchImpl, model, log, label }) {
  const seen = new Set([model]);
  const configured = geminiFallbackModel(env);
  if (configured && !seen.has(configured)) {
    seen.add(configured);
    yield configured;
  }
  const nowMs = Date.now();
  try {
    if (!state.modelList || nowMs - state.modelList.at > MODEL_LIST_TTL_MS) {
      state.modelList = { at: nowMs, models: await listChatModels({ apiKey, fetchImpl }) };
      log.info(`${label}: ${state.modelList.models.length} usable chat models found: ${state.modelList.models.join(', ') || 'none'}.`);
    }
  } catch (error) {
    log.warn(`${label}: could not list the models (${error?.message}).`);
    return;
  }
  for (const name of state.modelList.models) {
    if (name && !seen.has(name)) {
      seen.add(name);
      yield name;
    }
  }
}

/** The model the next question starts with: a fallback that answered in the last few minutes, else `model`. */
export function modelInUse(state, model, now = Date.now()) {
  return state?.working && state.working.until > now ? state.working.model : model;
}

/**
 * `ask(request)` for one answer: generateContent with `model` (or the fallback that worked lately), and on a 404, a
 * 5xx or a timeout up to 3 other models while time is left before `deadline`. Throws GeminiError.
 */
export function createAsker({ state, apiKey, model, env = process.env, fetchImpl, now, log, deadline, label = 'Gemini room' }) {
  // 404 (unknown model), 5xx (overloaded) and a slow model (timeout) are worth another model; a refused key, a 429 or a bad request are not.
  const startModel = modelInUse(state, model, now());
  const worthAnotherModel = (error) => error?.kind === 'timeout' || (error?.kind === 'http' && [404, 500, 502, 503, 504].includes(error.status));
  const attemptMs = () => Math.max(1, Math.min(deadline - now(), GEMINI_LIMITS.attemptTimeoutMs));
  return async (request) => {
    try {
      const worked = readAnswer(await generateContent({ apiKey, model: startModel, body: request, timeoutMs: attemptMs() + 3000, fetchImpl }));
      if (startModel === model) state.working = null;
      return worked;
    } catch (error) {
      if (!worthAnotherModel(error)) throw error;
      log.warn(`${label}: ${startModel} answered ${error.status ?? error.kind}${error.detail ? ` (${error.detail})` : ''}.`);
      let last = error;
      let tries = 0;
      for await (const other of fallbackModels({ state, apiKey, env, fetchImpl, model: startModel, log, label })) {
        if (deadline - now() < 3000 || tries >= 3) break;
        tries += 1;
        try {
          const answer = readAnswer(await generateContent({ apiKey, model: other, body: request, timeoutMs: attemptMs(), fetchImpl }));
          log.warn(`${label}: answered with ${other} instead of ${startModel}.`);
          state.working = { model: other, until: now() + WORKING_MODEL_MS }; // start with it for a while, no waiting on the slow one
          return answer;
        } catch (retryError) {
          last = retryError;
          log.warn(`${label}: ${other} answered ${retryError?.status ?? retryError?.kind}${retryError?.detail ? ` (${retryError.detail})` : ''}.`);
          if (!worthAnotherModel(retryError)) break;
        }
      }
      throw last;
    }
  };
}
