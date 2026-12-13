// batteryDockBugs.js — the #batterydock-bugs room (X-BatteryDock project, made for Battery-X; works in every server).
//
// `/bug setup` (Administrator) finds or makes the room and picks the role that may close reports. Every member
// message posted there becomes report #N (numbered per server): the member's message stays as it is (with its
// files), the bot replies with `🐞 بلاغ #N — مفتوح` and a ✅ button, and opens a thread on the message for details
// and screenshots. The owners (serverOwners.js) and the chosen role close a report with the button or
// `/bug solved <number> [note]`: the reply turns to solved and the room gets `✅ المشكلة #N اتحلت`, mentioning the
// reporter only. `/bug list` shows the open ones. Everything is kept in client.db (one key per server), so the
// numbering, the reports and the button survive a restart. The bot needs no Embed Links, Attach Files or Manage
// Messages here: the reports are plain text and the member's own message keeps the files.

import { ButtonBuilder, ButtonStyle, ActionRowBuilder, ChannelType, PermissionFlagsBits, ThreadAutoArchiveDuration } from 'discord.js';
import { isServerOwner } from '../config/serverOwners.js';
import { Mutex } from '../utils/mutex.js';
import { logger } from '../utils/logger.js';

export const BATTERYDOCK_CHANNEL_NAME = 'batterydock-bugs';
export const SOLVED_BUTTON_ID = 'bdbug_solved';
export const MAX_NOTE_LENGTH = 500;
const PREVIEW_LENGTH = 80;
const MESSAGE_LIMIT = 2000;
const TOPIC = '🐞 بلاغات مشاكل X-BatteryDock | Report X-BatteryDock bugs here';

/** What the bot needs in the room; Manage Channels only when the room has to be made. */
export const ROOM_PERMISSIONS = {
  ViewChannel: PermissionFlagsBits.ViewChannel,
  SendMessages: PermissionFlagsBits.SendMessages,
  ReadMessageHistory: PermissionFlagsBits.ReadMessageHistory,
  CreatePublicThreads: PermissionFlagsBits.CreatePublicThreads,
  SendMessagesInThreads: PermissionFlagsBits.SendMessagesInThreads,
};

const stateKey = (guildId) => `batterydockBugs:${guildId}`;
const lockKey = (guildId) => `batterydockBugs:${guildId}`;

// guildId → the room's channel ID (or null), read once per run; setup refreshes it.
const roomCache = new Map();

/** For tests: forget the rooms read this run (a restart). */
export function resetBatteryDockCache() {
  roomCache.clear();
}

function emptyState() {
  return { channelId: null, solverRoleId: null, guideMessageId: null, counter: 0, reports: {} };
}

async function readState(client, guildId) {
  const stored = await client.db.get(stateKey(guildId), null);
  return stored && typeof stored === 'object' ? { ...emptyState(), ...stored, reports: { ...(stored.reports || {}) } } : emptyState();
}

async function writeState(client, guildId, state) {
  const saved = await client.db.set(stateKey(guildId), state);
  if (saved === false) throw new Error('database write failed');
}

const dbReady = (client) => Boolean(client?.db) && client.db.isAvailable?.() !== false;

/** Runs `task(state)` alone for the server; the state is saved when the task returns `{ save: true }`. */
function withState(client, guildId, task) {
  return Mutex.runExclusive(lockKey(guildId), async () => {
    const state = await readState(client, guildId);
    const result = await task(state);
    if (result?.save) await writeState(client, guildId, state);
    return result;
  });
}

export async function getBatteryDockState(client, guildId) {
  return readState(client, guildId);
}

async function roomIdOf(client, guildId) {
  if (roomCache.has(guildId)) return roomCache.get(guildId);
  if (!dbReady(client)) return null;
  const state = await readState(client, guildId).catch(() => null);
  if (!state) return null;
  roomCache.set(guildId, state.channelId || null);
  return state.channelId || null;
}

/** Whether the channel is the saved #batterydock-bugs room of its server (by ID). Threads never are. */
export async function isBatteryDockRoom(client, channel) {
  if (!channel?.id || !channel.guild?.id || channel.isThread?.()) return false;
  return (await roomIdOf(client, channel.guild.id)) === channel.id;
}

/** Owners everywhere, any Administrator, and the role chosen at setup in its server. */
export function canSolve(member, userId, state) {
  if (isServerOwner(userId)) return true;
  if (member?.permissions?.has?.(PermissionFlagsBits.Administrator)) return true;
  const roleId = state?.solverRoleId;
  if (!roleId || !member) return false;
  const roles = member.roles;
  if (Array.isArray(roles)) return roles.includes(roleId);
  return Boolean(roles?.cache?.has?.(roleId));
}

export function missingRoomPermissions(channel, me) {
  const permissions = me ? channel.permissionsFor?.(me) : null;
  if (!permissions) return Object.keys(ROOM_PERMISSIONS);
  return Object.entries(ROOM_PERMISSIONS).filter(([, flag]) => !permissions.has(flag)).map(([name]) => name);
}

export function buildGuide(solverRoleId) {
  return [
    '🐞 **بلاغات مشاكل X-BatteryDock | X-BatteryDock bug reports**',
    'لو لقيت مشكلة في X-BatteryDock اكتبها هنا في رسالة، وحط صورة لو تقدر.',
    'Found a bug in X-BatteryDock? Post it here in one message, with a screenshot if you can.',
    '',
    '🔢 كل رسالة بتبقى بلاغ برقمه (#1، #2...) وليها ثريد تكمل فيه التفاصيل والصور.',
    'Every message becomes a numbered report with its own thread for details and screenshots.',
    `✅ لما المشكلة تتحل هنكتب هنا ونمنشنك. ${solverRoleId ? `(اللي بيقفل البلاغات: <@&${solverRoleId}>)` : ''}`.trim(),
  ].join('\n');
}

const preview = (text) => {
  const line = String(text || '').replace(/\s+/g, ' ').trim();
  return line.length > PREVIEW_LENGTH ? `${line.slice(0, PREVIEW_LENGTH - 1)}…` : line;
};

export function buildReportPayload(report) {
  const solved = report.status === 'solved';
  const lines = [
    `🐞 **بلاغ #${report.number}** — ${solved ? '✅ اتحل' : '🟠 مفتوح'}`,
    `المُبلِّغ: <@${report.reporterId}>`,
  ];
  if (report.attachments) lines.push(`📎 ${report.attachments} مرفقات في الرسالة`);
  if (report.threadId) lines.push(`🧵 التفاصيل والصور في <#${report.threadId}>`);
  if (solved) {
    lines.push(`اتقفل بواسطة <@${report.solvedBy}> <t:${Math.floor((report.solvedAt || Date.now()) / 1000)}:R>`);
    if (report.note) lines.push(`📝 ${report.note}`);
  }
  const button = new ButtonBuilder()
    .setCustomId(`${SOLVED_BUTTON_ID}:${report.number}`)
    .setStyle(solved ? ButtonStyle.Secondary : ButtonStyle.Success)
    .setLabel(solved ? 'Solved' : 'Solved ✅')
    .setDisabled(solved);
  return {
    content: lines.join('\n').slice(0, MESSAGE_LIMIT),
    components: [new ActionRowBuilder().addComponents(button)],
    allowedMentions: { parse: [] },
  };
}

export function buildSolvedNotice(report) {
  const lines = [`✅ المشكلة #${report.number} اتحلت <@${report.reporterId}>`];
  if (report.note) lines.push(`📝 ${report.note}`);
  return { content: lines.join('\n').slice(0, MESSAGE_LIMIT), allowedMentions: { parse: [], users: [report.reporterId] } };
}

const isTextRoom = (channel) => channel?.type === ChannelType.GuildText;

/**
 * `/bug setup`: finds the room (saved ID, then the name) or makes it, saves it and the solver role (kept when
 * not given), and posts or edits the guide. Returns `{ channel, created, missing, solverRoleId }`.
 */
export async function setupBatteryDockRoom(client, guild, { solverRoleId } = {}) {
  if (!dbReady(client)) throw new Error('database unavailable');
  const current = await readState(client, guild.id);
  let channel = current.channelId
    ? guild.channels.cache.get(current.channelId) || await guild.channels.fetch(current.channelId).catch(() => null)
    : null;
  if (!isTextRoom(channel)) channel = [...guild.channels.cache.values()].find((room) => isTextRoom(room) && room.name === BATTERYDOCK_CHANNEL_NAME) || null;

  let created = false;
  if (!channel) {
    channel = await guild.channels.create({
      name: BATTERYDOCK_CHANNEL_NAME,
      type: ChannelType.GuildText,
      topic: TOPIC,
      reason: 'X-BatteryDock bug reports room (/bug setup)',
    });
    created = true;
    logger.info(`Created the batterydock-bugs room ${channel.id} in ${guild.name}`);
  }

  const state = await withState(client, guild.id, async (next) => {
    next.channelId = channel.id;
    if (solverRoleId) next.solverRoleId = solverRoleId;
    return { save: true, state: next };
  }).then((result) => result.state);
  roomCache.set(guild.id, channel.id);

  const missing = missingRoomPermissions(channel, guild.members?.me);
  if (!missing.includes('ViewChannel') && !missing.includes('SendMessages')) {
    const guide = { content: buildGuide(state.solverRoleId), allowedMentions: { parse: [] } };
    const existing = state.guideMessageId && state.channelId === channel.id
      ? await channel.messages?.fetch(state.guideMessageId).catch(() => null)
      : null;
    if (existing) {
      await existing.edit(guide).catch((error) => logger.warn(`Could not edit the batterydock-bugs guide: ${error.message}`));
    } else {
      const sent = await channel.send(guide).catch((error) => {
        logger.warn(`Could not post the batterydock-bugs guide: ${error.message}`);
        return null;
      });
      if (sent) {
        await withState(client, guild.id, async (next) => {
          next.guideMessageId = sent.id;
          return { save: true };
        }).catch(() => {});
      }
    }
  }
  return { channel, created, missing, solverRoleId: state.solverRoleId };
}

const attachmentCount = (message) => message?.attachments?.size ?? [...(message?.attachments?.values?.() || [])].length;

/**
 * A member's message in the room becomes report #N. Returns true when the message was in the room (handled,
 * even when ignored), false otherwise. Bots, webhooks, system messages and thread messages are never reports.
 */
export async function handleBatteryDockMessage(message, client = message.client) {
  if (!message?.guild || !message.channel) return false;
  if (!(await isBatteryDockRoom(client, message.channel))) return false;
  if (message.author?.bot || message.webhookId || message.system || message.author?.id === client?.user?.id) return true;
  const attachments = attachmentCount(message);
  if (!attachments && !(message.content || '').trim()) return true;
  if (!dbReady(client)) {
    logger.warn(`batterydock-bugs: database down, report from ${message.author?.id} in ${message.guild.id} not recorded.`);
    return true;
  }

  const guildId = message.guild.id;
  let report;
  try {
    report = await withState(client, guildId, async (state) => {
      const number = (Number.isInteger(state.counter) && state.counter > 0 ? state.counter : 0) + 1;
      state.counter = number;
      const entry = {
        number,
        reporterId: message.author.id,
        channelId: message.channel.id,
        sourceMessageId: message.id,
        reportMessageId: null,
        threadId: null,
        status: 'open',
        createdAt: message.createdTimestamp || Date.now(),
        preview: preview(message.content),
        attachments,
      };
      state.reports[number] = entry;
      return { save: true, entry };
    }).then((result) => result.entry);
  } catch (error) {
    logger.error(`batterydock-bugs: could not record a report in guild ${guildId}:`, error);
    return true;
  }

  const thread = await message.startThread?.({
    name: `بلاغ #${report.number}`.slice(0, 100),
    autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
    reason: `X-BatteryDock bug report #${report.number}`,
  }).catch((error) => {
    logger.warn(`batterydock-bugs: could not open the thread of report #${report.number}: ${error.message}`);
    return null;
  });
  if (thread) {
    report.threadId = thread.id;
    await thread.send({
      content: `🧵 كمّل هنا تفاصيل بلاغ #${report.number} وحط الصور. Add details and screenshots for report #${report.number} here.`,
      allowedMentions: { parse: [] },
    }).catch(() => {});
  }

  const payload = buildReportPayload(report);
  const posted = await message.reply({ ...payload, failIfNotExists: false })
    .catch(() => message.channel.send(payload))
    .catch((error) => {
      logger.error(`batterydock-bugs: could not post report #${report.number}:`, error);
      return null;
    });

  await withState(client, guildId, async (state) => {
    const saved = state.reports[report.number];
    if (!saved) return null;
    saved.threadId = report.threadId;
    saved.reportMessageId = posted?.id || null;
    return { save: true };
  }).catch((error) => logger.error(`batterydock-bugs: could not save report #${report.number}:`, error));
  logger.info(`batterydock-bugs: report #${report.number} from ${message.author.id} in ${message.guild.name}.`);
  return true;
}

/**
 * Closes report #number. Returns `{ status }`: 'solved', 'already', 'missing', 'forbidden' or 'no-room'.
 * Only the first close edits the report and posts the notice (idempotent, safe when two press at once).
 */
export async function solveBatteryDockReport(client, guild, { number, user, member, note, reportMessage } = {}) {
  if (!dbReady(client)) throw new Error('database unavailable');
  const cleanNote = String(note || '').trim().slice(0, MAX_NOTE_LENGTH) || null;
  const result = await withState(client, guild.id, async (state) => {
    if (!state.channelId) return { status: 'no-room' };
    if (!canSolve(member, user.id, state)) return { status: 'forbidden' };
    const report = state.reports[number];
    if (!report) return { status: 'missing' };
    if (report.status === 'solved') return { status: 'already', report };
    report.status = 'solved';
    report.solvedBy = user.id;
    report.solvedAt = Date.now();
    report.note = cleanNote;
    return { status: 'solved', report, save: true };
  });
  if (result.status !== 'solved') return { status: result.status, report: result.report };

  const { report } = result;
  const channel = guild.channels.cache.get(report.channelId) || await guild.channels.fetch(report.channelId).catch(() => null);
  const message = reportMessage || (report.reportMessageId ? await channel?.messages?.fetch(report.reportMessageId).catch(() => null) : null);
  if (message) {
    await message.edit(buildReportPayload(report))
      .catch((error) => logger.warn(`batterydock-bugs: could not edit report #${report.number}: ${error.message}`));
  }
  if (channel) {
    await channel.send(buildSolvedNotice(report))
      .catch((error) => logger.warn(`batterydock-bugs: could not announce report #${report.number}: ${error.message}`));
  }
  logger.info(`batterydock-bugs: report #${report.number} in ${guild.name} solved by ${user.id}.`);
  return { status: 'solved', report };
}

/** The open reports of the server as message-sized text chunks (empty when none). */
export function buildOpenList(guildId, state) {
  const open = Object.values(state.reports || {})
    .filter((report) => report.status !== 'solved')
    .sort((a, b) => a.number - b.number);
  if (!open.length) return [];
  const lines = open.map((report) => {
    const link = `https://discord.com/channels/${guildId}/${report.channelId}/${report.reportMessageId || report.sourceMessageId}`;
    const text = report.preview ? ` — ${report.preview}` : (report.attachments ? ' — 📎' : '');
    return `• **#${report.number}** <@${report.reporterId}>${text} ([فتح](<${link}>))`;
  });
  const chunks = [];
  let current = `🟠 **البلاغات المفتوحة (${open.length})**`;
  for (const line of lines) {
    const piece = line.slice(0, MESSAGE_LIMIT - 10);
    if (current.length + 1 + piece.length > MESSAGE_LIMIT) {
      chunks.push(current);
      current = piece;
    } else {
      current += `\n${piece}`;
    }
  }
  chunks.push(current);
  return chunks;
}
