// geminiRooms.js — which channel is a server's Gemini room, for each kind of room:
// - 'gemini': the chat room (docs/gemini-room.md);
// - 'assistant': the owners' AI assistant room (GH #332, docs/assistant-room.md).
// An owner's choice (`/gemini-room`) is saved in the database, one key per kind, and wins over the defaults of
// src/config/geminiRoom.js; null means "off" in that server. Works in every server (all-servers rule).

import {
  ASSISTANT_DEFAULT_ROOMS, ASSISTANT_ROOMS_DB_KEY, GEMINI_DEFAULT_ROOMS, GEMINI_LIMITS, GEMINI_ROOMS_DB_KEY,
} from '../../config/geminiRoom.js';
import { logger } from '../../utils/logger.js';

const KINDS = Object.freeze({
  gemini: Object.freeze({ dbKey: GEMINI_ROOMS_DB_KEY, defaults: GEMINI_DEFAULT_ROOMS }),
  assistant: Object.freeze({ dbKey: ASSISTANT_ROOMS_DB_KEY, defaults: ASSISTANT_DEFAULT_ROOMS }),
});

export const ROOM_KINDS = Object.freeze(Object.keys(KINDS));

const SNOWFLAKE = /^\d{17,20}$/u;
const READ_RETRY_MS = 30_000;
const NO_CLIENT = {};
const keyOf = (client) => (client && typeof client === 'object' ? client : NO_CLIENT);

function kindConfig(kind) {
  const config = Object.hasOwn(KINDS, kind) ? KINDS[kind] : null;
  if (!config) throw new Error(`Unknown room kind: ${kind}`);
  return config;
}

function normalizeRooms(stored) {
  const rooms = {};
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return rooms;
  for (const [guildId, channelId] of Object.entries(stored)) {
    if (!SNOWFLAKE.test(guildId)) continue;
    if (channelId === null) rooms[guildId] = null;
    else if (SNOWFLAKE.test(String(channelId))) rooms[guildId] = String(channelId);
  }
  return rooms;
}

async function readSavedRooms(client, kind) {
  if (typeof client?.db?.get !== 'function') return {};
  try {
    return normalizeRooms(await client.db.get(kindConfig(kind).dbKey, {}));
  } catch (error) {
    logger.warn(`Gemini rooms: could not read the saved ${kind} rooms: ${error?.message}`);
    return null;
  }
}

// client -> Map(kind -> { loadedAt, rooms, loading })
const roomCaches = new WeakMap();

function cachesOf(client) {
  const key = keyOf(client);
  let caches = roomCaches.get(key);
  if (!caches) {
    caches = new Map();
    roomCaches.set(key, caches);
  }
  return caches;
}

/** The rooms an owner saved for `kind` (server ID -> channel ID, or null for "off"), cached for a few minutes. */
async function savedRooms(client, kind) {
  const caches = cachesOf(client);
  const now = Date.now();
  const cached = caches.get(kind);
  if (cached && now - cached.loadedAt < GEMINI_LIMITS.roomsCacheMs) return cached.loading || cached.rooms;
  const entry = { loadedAt: now, rooms: cached?.rooms || {}, loading: null };
  entry.loading = readSavedRooms(client, kind).then((rooms) => {
    if (rooms) entry.rooms = rooms;
    else entry.loadedAt = now - GEMINI_LIMITS.roomsCacheMs + READ_RETRY_MS;
    entry.loading = null;
    return entry.rooms;
  });
  caches.set(kind, entry);
  return entry.loading;
}

/** This server's room of `kind`: `{ channelId, source }`, source 'saved' (by an owner), 'default' or 'none'. */
export async function getGeminiRoom(client, guildId, kind = 'gemini') {
  const { defaults } = kindConfig(kind);
  const id = String(guildId ?? '');
  const rooms = await savedRooms(client, kind);
  if (Object.hasOwn(rooms, id)) return { channelId: rooms[id], source: 'saved' };
  const channelId = Object.hasOwn(defaults, id) ? defaults[id] : null;
  return { channelId, source: channelId ? 'default' : 'none' };
}

/** Saves `channelId` as the room of `kind` in server `guildId`; null turns it off there (a default room too). */
export async function setGeminiRoom(client, guildId, channelId, kind = 'gemini') {
  const { dbKey, defaults } = kindConfig(kind);
  const id = String(guildId ?? '');
  const value = channelId === null ? null : String(channelId ?? '');
  if (!SNOWFLAKE.test(id) || (value !== null && !SNOWFLAKE.test(value))) throw new Error('Invalid server or channel ID');
  if (typeof client?.db?.get !== 'function' || typeof client?.db?.set !== 'function') throw new Error('No database');
  const rooms = normalizeRooms(await client.db.get(dbKey, {}));
  if (value === null && !Object.hasOwn(defaults, id)) delete rooms[id];
  else rooms[id] = value;
  await client.db.set(dbKey, rooms);
  cachesOf(client).set(kind, { loadedAt: Date.now(), rooms, loading: null });
  return getGeminiRoom(client, id, kind);
}
