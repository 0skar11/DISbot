// batteryDockBugs.js — the #batterydock-bugs room (X-BatteryDock project, made for Battery-X; works in every server).
//
// Works like #bugs-reports (bugsReportsInbox.js): every member message becomes report #N (numbered per server); the
// bot posts it as an embed `🐞 بلاغ #N — مفتوح` with the files uploaded again and a ✅ Solved button, then deletes
// the member's message. No threads. Anyone may press the button; `/bug solved <number> [note]` stays for the
// owners, Administrators and the role chosen with `/bug setup`. A closed report's embed turns green and the reporter
// gets a short ping that deletes itself. Replies to the bot's messages are chat. Nothing goes to GitHub.
// Everything is kept in client.db (one key per server), so numbering, reports and buttons survive a restart.

import { ButtonBuilder, ButtonStyle, ActionRowBuilder, ChannelType, PermissionFlagsBits } from 'discord.js';
import { isServerOwner } from '../config/serverOwners.js';
import { Mutex } from '../utils/mutex.js';
import { logger } from '../utils/logger.js';
import { buildBugReportEmbed, pickReuploads } from './bugsReportsInbox.js';

export const BATTERYDOCK_CHANNEL_NAME = 'batterydock-bugs';
export const SOLVED_BUTTON_ID = 'bdbug_solved';
export const MAX_NOTE_LENGTH = 500;
const PREVIEW_LENGTH = 80;
const MESSAGE_LIMIT = 2000;
const SOLVED_COLOR = 0x2ecc71;
export const NOTICE_DELETE_MS = 5_000;
const FOOTER = 'X-BatteryDock bugs';
const TOPIC = '🐞 بلاغات مشاكل X-BatteryDock | Report X-BatteryDock bugs here';

/** What the bot needs in the room; Manage Channels only when the room has to be made. */
export const ROOM_PERMISSIONS = {
  ViewChannel: PermissionFlagsBits.ViewChannel,
  SendMessages: PermissionFlagsBits.SendMessages,
  ReadMessageHistory: PermissionFlagsBits.ReadMessageHistory,
  EmbedLinks: PermissionFlagsBits.EmbedLinks,
  AttachFiles: PermissionFlagsBits.AttachFiles,
  ManageMessages: PermissionFlagsBits.ManageMessages,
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
    '🔢 كل رسالة بتبقى بلاغ برقمه (#1، #2...). للكلام على بلاغ اعمل ريبلاي عليه.',
    'Every message becomes a numbered report. Reply to a report to talk about it.',
    '✅ لما المشكلة تتحل حد يدوس Solved تحت البلاغ، وصاحبه بيتمنشن.',
  ].join('\n');
}

const preview = (text) => {
  const line = String(text || '').replace(/\s+/g, ' ').trim();
  return line.length > PREVIEW_LENGTH ? `${line.slice(0, PREVIEW_LENGTH - 1)}…` : line;
};

const solvedRow = (report) => new ActionRowBuilder().addComponents(new ButtonBuilder()
  .setCustomId(`${SOLVED_BUTTON_ID}:${report.number}`)
  .setStyle(report.status === 'solved' ? ButtonStyle.Secondary : ButtonStyle.Success)
  .setLabel(report.status === 'solved' ? 'Solved' : 'Solved ✅')
  .setDisabled(report.status === 'solved'));

/** The embed of a closed report: the posted one turned green, with who closed it and the note. */
export function buildSolvedEmbed(report, posted) {
  const data = posted?.toJSON?.() || posted?.data || posted || {};
  const extra = [`✅ اتقفل بواسطة <@${report.solvedBy}> <t:${Math.floor((report.solvedAt || Date.now()) / 1000)}:F>`];
  if (report.note) extra.push(`📝 ${report.note}`);
  const base = String(data.description || report.preview || '').slice(0, 3400);
  return {
    ...data,
    color: SOLVED_COLOR,
    title: `✅ بلاغ #${report.number} — اتقفل (اتحل)`,
    description: [base, '', ...extra].join('\n'),
    footer: data.footer || { text: FOOTER },
  };
}

export function buildSolvedNotice(report) {
  const lines = [`<@${report.reporterId}> ✅ البلاغ #${report.number} اتحل`];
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
  // A reply to one of the bot's messages (a report or the guide) is just chat, like in #bugs-reports.
  if (message.reference?.messageId) {
    const repliedId = message.mentions?.repliedUser?.id
      ?? (await message.fetchReference?.().catch(() => null))?.author?.id;
    if (repliedId && repliedId === client?.user?.id) return true;
  }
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

  const files = [...(message.attachments?.values?.() || [])];
  const { uploads, linksOnly } = pickReuploads(files);
  const details = {
    number: report.number,
    reporter: message.author,
    channel: message.channel,
    content: message.content,
    createdTimestamp: message.createdTimestamp,
  };
  const send = (embedDetails, attached) => message.channel.send({
    embeds: [{ ...buildBugReportEmbed(embedDetails), footer: { text: FOOTER } }],
    ...(attached.length ? { files: attached.map((file) => ({ attachment: file.url, name: file.name })) } : {}),
    components: [solvedRow(report)],
    allowedMentions: { parse: [] },
  });
  const fail = (error) => {
    logger.error(`batterydock-bugs: could not post report #${report.number}: ${error.message}`);
    return null;
  };
  let filesKept = !linksOnly.length;
  let posted = await send({ ...details, uploadedNames: uploads.map((file) => file.name || 'file'), attachmentUrls: linksOnly.map((file) => file.url) }, uploads).catch(fail);
  // The files could not be uploaded again: post with links and keep the member's message.
  if (!posted && uploads.length) {
    filesKept = false;
    posted = await send({ ...details, attachmentUrls: files.map((file) => file.url) }, []).catch(fail);
  }
  if (posted) {
    await message.delete().then(() => {
      logger.info(`batterydock-bugs: deleted the original message for report #${report.number}.`);
    }).catch((error) => {
      logger.warn(`batterydock-bugs: could not delete the original of report #${report.number}: ${error.message}`);
    });
  }

  await withState(client, guildId, async (state) => {
    const saved = state.reports[report.number];
    if (!saved) return null;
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
export async function solveBatteryDockReport(client, guild, { number, user, member, note, reportMessage, anyone = false } = {}) {
  if (!dbReady(client)) throw new Error('database unavailable');
  const cleanNote = String(note || '').trim().slice(0, MAX_NOTE_LENGTH) || null;
  const result = await withState(client, guild.id, async (state) => {
    if (!state.channelId) return { status: 'no-room' };
    if (!anyone && !canSolve(member, user.id, state)) return { status: 'forbidden' };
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
    await message.edit({ content: '', embeds: [buildSolvedEmbed(report, message.embeds?.[0])], components: [solvedRow(report)], allowedMentions: { parse: [] } })
      .catch((error) => logger.warn(`batterydock-bugs: could not edit report #${report.number}: ${error.message}`));
  }
  if (channel) {
    const notice = await channel.send(buildSolvedNotice(report))
      .catch((error) => { logger.warn(`batterydock-bugs: could not announce report #${report.number}: ${error.message}`); return null; });
    if (notice) setTimeout(() => notice.delete?.().catch(() => {}), NOTICE_DELETE_MS).unref?.();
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
