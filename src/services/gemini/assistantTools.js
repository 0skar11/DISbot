// assistantTools.js — the tools of the owners' assistant room (GH #332, docs/assistant-room.md).
//
// Read tools answer at once, for the message's own server only, with small outputs: bot_activity_summary,
// bot_status, list_roles, role_info, list_channels, channel_info, member_info, mention_everyone_roles,
// recent_bot_updates.
//
// Action tools never act: post_message, add_role, remove_role, timeout_member, untimeout_member, lock_channel,
// unlock_channel, set_slowmode, publish_role_board, set_room. Each one checks everything and prepares ONE pending
// action; the bot's code (not Gemini) shows its preview with ✅ / ❌ buttons under the answer. Only the owner who
// asked can press them. At the press everything is checked again from scratch (the owner, the owner's and the bot's
// Discord permissions, the role hierarchy, the target), it runs at most once, and the buttons stop after 2 minutes.
// Each action goes to the server's moderation log like the matching command, and its audit-log reason says it was
// done through the assistant by that owner.
// Never through the assistant: ban, kick, deleting channels / roles / messages, role permission edits, bulk actions.
//
// Every call checks isServerOwner of the ORIGINAL message's author in code, whatever Gemini asked for; every target
// is looked up in the message's own server only. Members reach Gemini as member-1, member-2... (createPromptRefs),
// never by ID or name.

import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ComponentType, MessageFlags, PermissionFlagsBits,
} from 'discord.js';
import { isServerOwner } from '../../config/serverOwners.js';
import { ASSISTANT_LIMITS, GEMINI_LIMITS, geminiModel } from '../../config/geminiRoom.js';
import { getRoleBoardConfig } from '../../config/roleBoards.js';
import { withServerEmojis } from '../../commands/Core/modules/roleBoardsCommand.js';
import { logger } from '../../utils/logger.js';
import { logEvent } from '../../utils/moderation.js';
import { formatDurationMs } from '../../utils/moderationCard.js';
import { getGuildConfig } from '../config/guildConfig.js';
import { BOT_UPDATES_CHANNEL_NAME, isBotUpdatesRoom } from '../botUpdatesRoom.js';
import { withInvoker } from '../moderation/commandInvoker.js';
import { isOwnerId } from '../moderation/memberHierarchy.js';
import { sendModerationActionLog } from '../moderation/moderationActionLogService.js';
import { ModerationService } from '../moderation/moderationService.js';
import { missingBoardPermissions, publishRoleBoard, resolveBoardEntries, roleBoardRoleProblem } from '../roleBoardService.js';
import { MENTION_EVERYONE_KEPT_REASONS, describeMentionEveryoneHolders, filterStaffRoles } from '../staffRoleHierarchyService.js';
import { modelInUse, quietly } from './geminiEngine.js';
import { getGeminiRoom, setGeminiRoom } from './geminiRooms.js';
import { clip, stripMentions } from './geminiText.js';
import { checkPostTarget, cleanPostText, runGeminiTool } from './geminiTools.js';

const SNOWFLAKE = /^\d{17,20}$/u;
const TEXT_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const CHANNEL_TYPE_NAMES = new Map([
  [ChannelType.GuildText, 'text'], [ChannelType.GuildVoice, 'voice'], [ChannelType.GuildCategory, 'category'],
  [ChannelType.GuildAnnouncement, 'announcement'], [ChannelType.GuildStageVoice, 'stage'], [ChannelType.GuildForum, 'forum'],
  [ChannelType.GuildMedia, 'media'],
]);
const MINUTE_MS = 60_000;
const MAX_TIMEOUT_MS = 28 * 24 * 60 * MINUTE_MS;
const MAX_SLOWMODE_SECONDS = 21_600;
const CONFIRM_PREFIX = 'assistant_yes_';
const CANCEL_PREFIX = 'assistant_no_';
const DONE_PREFIX = 'assistant_done_';
const ARG_MAX_CHARS = 2_500;

// A role with any of these is a staff role here: the assistant never gives or takes it (roleBoardRoleProblem's
// list, and these on top). Owners do that by hand or with the normal commands.
const STAFF_PERMISSION_NAMES = [
  'Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageWebhooks', 'BanMembers', 'KickMembers',
  'ModerateMembers', 'ManageMessages', 'MentionEveryone', 'ManageNicknames', 'ManageGuildExpressions', 'ManageEvents',
  'ManageThreads', 'ViewAuditLog', 'MuteMembers', 'DeafenMembers', 'MoveMembers',
].filter((name) => PermissionFlagsBits[name] !== undefined);

// The startup role sync's idea of a staff power (staffRoleHierarchyService.js, STAFF_POWER_PERMISSIONS).
const STAFF_POWER_PERMISSIONS = [
  PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.BanMembers, PermissionFlagsBits.KickMembers, PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.ManageMessages,
];

/** Short Arabic words for an action that was refused or failed at the press (the done button's label). */
export const REFUSAL_TEXTS = Object.freeze({
  not_allowed: 'للأونر بس',
  owner_not_found: 'مش لاقيك في السيرفر',
  owner_missing_permission: 'معندكش الصلاحية دي',
  bot_missing_permission: 'البوت ناقصه صلاحية',
  bot_cannot_post_there: 'البوت مش بيقدر يكتب هناك',
  owner_cannot_post_there: 'مش بتقدر تكتب هناك',
  member_not_found: 'العضو مش موجود',
  target_is_you: 'مينفعش عليك',
  target_is_the_bot: 'مينفعش على البوت',
  target_is_a_bot: 'مينفعش على بوت',
  target_is_an_owner: 'مينفعش على أونر',
  hierarchy: 'رتبته أعلى من رتبتك',
  bot_cannot_moderate: 'رتبته أعلى من البوت',
  role_not_found: 'الرول مش موجود',
  role_everyone: 'مينفعش @everyone',
  role_managed: 'رول بوت أو integration',
  role_dangerous: 'الرول فيه صلاحيات ستاف',
  role_above_bot: 'الرول أعلى من البوت',
  role_above_you: 'الرول أعلى من رتبتك',
  already_has_role: 'معاه الرول بالفعل',
  does_not_have_role: 'معهوش الرول',
  not_timed_out: 'مش واخد تايم أوت',
  channel_not_found: 'الروم مش موجودة',
  wrong_channel_type: 'نوع الروم غلط',
  already_locked: 'الروم مقفولة بالفعل',
  not_locked: 'الروم مش مقفولة',
  already_set: 'متظبطة كده بالفعل',
  same_as_other_room: 'دي الروم التانية بالفعل',
  board_not_found: 'البورد مش موجودة',
  board_has_no_roles: 'البورد مفيهاش رولات',
  no_roles_to_show: 'مفيش رول ينفع يتحط',
  failed: 'ديسكورد رفض أو حصلت مشكلة',
});

export const refusalText = (reason) => clip(REFUSAL_TEXTS[reason] || REFUSAL_TEXTS.failed, 70);

// ---- Helpers ------------------------------------------------------------------------------------------------

const looseName = (name) => String(name ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const isoDate = (timestamp) => (Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp).toISOString().slice(0, 10) : null);
const byPosition = (a, b) => (b.position ?? 0) - (a.position ?? 0);
const typeName = (channel) => CHANNEL_TYPE_NAMES.get(channel?.type) || 'other';
const sameGuild = (thing, guild) => String(thing?.guildId ?? thing?.guild?.id ?? guild?.id) === String(guild?.id);

/** Whether `member` has `flag` (in `channel` when given). Discord's own check: Administrator and the server owner pass. */
const can = (member, flag, channel = null) => Boolean(member) && (channel
  ? channel.permissionsFor?.(member)?.has?.(flag) === true
  : member.permissions?.has?.(flag) === true);
const canAll = (member, flags, channel = null) => flags.every((flag) => can(member, flag, channel));

/** The member with this ID in `guild` (cache, else Discord), or null. Never another server's. */
async function freshMember(guild, userId) {
  const id = String(userId ?? '');
  if (!SNOWFLAKE.test(id) || !guild?.members) return null;
  const member = guild.members.cache?.get?.(id) || await quietly(() => guild.members.fetch(id));
  return member && String(member.id) === id && sameGuild(member, guild) ? member : null;
}

/** Text a person wrote, for a log reason or a preview: one line, no control characters, no mentions. */
const cleanReason = (raw) => clip(stripMentions(String(raw ?? '').replace(/[\u0000-\u001F\u007F]+/gu, ' ')).trim(), 300);

function ownerTag(owner) {
  return String(owner?.user?.tag ?? owner?.user?.username ?? owner?.id ?? 'owner');
}

/** The audit-log and moderation-log reason: done through the assistant, by this owner. */
function auditReason(owner, reason) {
  const who = `AI assistant, asked by owner ${ownerTag(owner)} (${owner.id})`;
  return clip(reason ? `${who}: ${reason}` : who, 450);
}

const reasonLine = (reason) => (reason ? `\nالسبب: ${reason}` : '');

async function logAction({ client, guild, owner, action, target, reason, metadata = {} }) {
  await quietly(() => logEvent({
    client,
    guild,
    event: {
      action,
      target,
      executor: `${ownerTag(owner)} (${owner.id})`,
      reason,
      metadata: { ...metadata, moderatorId: owner.id, via: 'AI assistant (owner)' },
    },
  }));
}

/**
 * Per answer: member mentions in the text become member-1, member-2... for Gemini (no IDs, no names), and the
 * labels are mapped back here for the tools and for the answer shown in Discord.
 */
export function createPromptRefs(guild, botId = null) {
  const ids = new Map();
  const labels = new Map();
  const labelOf = (id) => {
    const key = String(id);
    if (!labels.has(key)) {
      const label = `member-${labels.size + 1}`;
      labels.set(key, label);
      ids.set(label, key);
    }
    return labels.get(key);
  };
  const text = (raw) => String(raw ?? '')
    .replace(/<@!?(\d{1,25})>/gu, (_match, id) => (botId && id === String(botId) ? '@bot' : `@${labelOf(id)}`))
    .replace(/<@&(\d{1,25})>/gu, (_match, id) => {
      const name = guild?.roles?.cache?.get?.(id)?.name;
      return name ? `@role:${clip(String(name).replace(/^@/u, ''), 60)}` : '@role';
    })
    .replace(/<#(\d{1,25})>/gu, (_match, id) => {
      const name = guild?.channels?.cache?.get?.(id)?.name;
      return name ? `#${clip(name, 60)}` : '#channel';
    })
    .replace(/<a?:(\w{1,32}):\d{1,25}>/gu, ':$1:')
    .replace(/@(everyone|here)\b/giu, '$1');
  const memberIdOf = (label) => ids.get(String(label ?? '').trim().replace(/^@/u, '').toLowerCase()) ?? null;
  // Gemini's answer for Discord: member-N becomes the member's mention (the reply pings nobody).
  const mentions = (answer) => String(answer ?? '').replace(/@?\bmember-(\d{1,4})(?!\d)/gu, (match, n) => {
    const id = ids.get(`member-${n}`);
    return id ? `<@${id}>` : match;
  });
  return { text, labelOf, memberIdOf, mentions };
}

async function resolveMember(guild, raw, refs) {
  const value = String(raw ?? '').trim().replace(/^@/u, '');
  if (!value) return { error: 'member_not_found' };
  if (/^member-\d{1,4}$/iu.test(value)) {
    const id = refs?.memberIdOf?.(value);
    const member = id ? await freshMember(guild, id) : null;
    return member ? { member } : { error: 'member_not_found' };
  }
  const id = value.match(/^<@!?(\d{17,20})>$/u)?.[1] || value.match(/^(\d{17,20})$/u)?.[1];
  if (id) {
    const member = await freshMember(guild, id);
    return member ? { member } : { error: 'member_not_found' };
  }
  const wanted = looseName(value);
  if (!wanted) return { error: 'member_not_found' };
  const matches = [...(guild.members?.cache?.values?.() ?? [])].filter((member) => sameGuild(member, guild)
    && [member.nickname, member.displayName, member.user?.globalName, member.user?.username].some((name) => name && looseName(name) === wanted));
  if (matches.length === 1) return { member: matches[0] };
  return { error: matches.length ? 'ambiguous_member' : 'member_not_found' };
}

function resolveRole(guild, raw) {
  const value = String(raw ?? '').trim().replace(/^@/u, '').replace(/^role:/iu, '').trim();
  const cache = guild?.roles?.cache;
  if (!value || !cache) return { error: 'role_not_found' };
  const id = value.match(/^<@&(\d{17,20})>$/u)?.[1] || value.match(/^(\d{17,20})$/u)?.[1];
  if (id) {
    const role = cache.get(id);
    return role && sameGuild(role, guild) ? { role } : { error: 'role_not_found' };
  }
  const wanted = looseName(value);
  if (!wanted) return { error: 'role_not_found' };
  const matches = [...cache.values()].filter((role) => role.id !== guild.id && sameGuild(role, guild) && looseName(role.name) === wanted);
  if (matches.length === 1) return { role: matches[0] };
  return { error: matches.length ? 'ambiguous_role' : 'role_not_found' };
}

/** A channel of `guild` (and only of it) by mention, ID or name; `types` limits the kind (null = any). */
function resolveChannel(guild, raw, types = null) {
  const value = String(raw ?? '').trim();
  const cache = guild?.channels?.cache;
  if (!value || !cache) return { error: 'channel_not_found' };
  const mine = (channel) => Boolean(channel) && sameGuild(channel, guild) && !channel.isThread?.();
  const fits = (channel) => mine(channel) && (!types || types.includes(channel.type));
  const id = value.match(/^<#(\d{17,20})>$/u)?.[1] || value.match(/^(\d{17,20})$/u)?.[1];
  if (id) {
    const channel = cache.get(id);
    if (fits(channel)) return { channel };
    return { error: mine(channel) ? 'wrong_channel_type' : 'channel_not_found' };
  }
  const name = value.replace(/^#/u, '').trim().toLowerCase();
  const channels = [...cache.values()].filter(fits);
  let matches = channels.filter((channel) => String(channel.name ?? '').toLowerCase() === name);
  // `📢・announcements` written as `announcements`.
  if (!matches.length && looseName(name)) matches = channels.filter((channel) => looseName(channel.name) === looseName(name));
  if (matches.length === 1) return { channel: matches[0] };
  if (matches.length) return { error: 'ambiguous_channel' };
  const other = [...cache.values()].filter(mine).some((channel) => looseName(channel.name) === looseName(name));
  return { error: other ? 'wrong_channel_type' : 'channel_not_found' };
}

/** The names of the staff permissions `role` has. */
function staffPermissionsOf(role) {
  return STAFF_PERMISSION_NAMES.filter((name) => role?.permissions?.has?.(PermissionFlagsBits[name], false) === true);
}

function botCanManage(role, guild, me) {
  const top = Number(me?.roles?.highest?.position);
  return Boolean(role) && role.id !== guild.id && !role.managed && can(me, PermissionFlagsBits.ManageRoles)
    && Number.isFinite(top) && role.position < top;
}

/** Why the assistant must not give or take `role` for `owner`, or null. */
function roleProblem(role, guild, me, owner) {
  const problem = roleBoardRoleProblem(role, guild, me);
  if (problem) return problem === 'missing' ? 'role_not_found' : `role_${problem}`;
  if (staffPermissionsOf(role).length) return 'role_dangerous';
  if (!can(me, PermissionFlagsBits.ManageRoles)) return 'bot_missing_permission';
  // Discord's own rule for the owner: a role at or above their highest role is not theirs to hand out.
  const ownerTop = Number(owner?.roles?.highest?.position);
  if (String(guild.ownerId) !== String(owner.id) && !(Number.isFinite(ownerTop) && role.position < ownerTop)) return 'role_above_you';
  return null;
}

/** Why the owner may not act on `target` through the assistant, or null (the moderation commands' rules). */
async function memberProblem(ctx, target, { allowSelf = false } = {}) {
  const { guild, client, owner } = ctx;
  if (!target) return 'member_not_found';
  const botId = String(guild.members?.me?.id ?? client?.user?.id ?? '');
  if (String(target.id) === botId) return 'target_is_the_bot';
  if (target.user?.bot) return 'target_is_a_bot';
  if (String(target.id) === String(owner.id)) return allowSelf ? null : 'target_is_you';
  if (isOwnerId(guild, target.id)) return 'target_is_an_owner';
  const check = await ModerationService.validateHierarchy(owner, target, 'assistant');
  return check?.valid ? null : 'hierarchy';
}

/** Keeps a read tool's answer small: drops the last items of `listKey` until it fits. */
function fit(output, listKey) {
  const list = output?.[listKey];
  while (Array.isArray(list) && list.length && JSON.stringify(output).length > ASSISTANT_LIMITS.toolOutputMaxChars) {
    list.pop();
    output.truncated = true;
  }
  if (Array.isArray(list) && Object.hasOwn(output, 'shown')) output.shown = list.length;
  return output;
}

function parseDurationMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw) * MINUTE_MS;
  const text = String(raw ?? '').trim().toLowerCase().replace(/\s+/gu, '');
  const match = text.match(/^(\d{1,7})(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?|ث|د|س|ي)?$/u);
  if (!match) return null;
  const unitMs = { s: 1000, m: MINUTE_MS, h: 60 * MINUTE_MS, d: 1440 * MINUTE_MS, w: 10_080 * MINUTE_MS, 'ث': 1000, 'د': MINUTE_MS, 'س': 60 * MINUTE_MS, 'ي': 1440 * MINUTE_MS };
  const ms = Number(match[1]) * unitMs[(match[2] || 'm')[0]];
  return Math.ceil(ms / MINUTE_MS) * MINUTE_MS;
}

function parseSeconds(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw);
  const text = String(raw ?? '').trim().toLowerCase().replace(/\s+/gu, '');
  if (/^(off|0|none|لا|قفل)$/u.test(text)) return 0;
  const match = text.match(/^(\d{1,6})(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|ث|د|س)?$/u);
  if (!match) return null;
  const unit = { s: 1, m: 60, h: 3600, 'ث': 1, 'د': 60, 'س': 3600 }[(match[2] || 's')[0]];
  return Number(match[1]) * unit;
}

const ROOM_NAMES = { gemini: 'روم Gemini', assistant: 'روم المساعد' };
const roomLabel = (guild, room) => (room?.channelId ? `#${guild.channels?.cache?.get?.(room.channelId)?.name ?? room.channelId}` : 'off');

// ---- Read tools ---------------------------------------------------------------------------------------------

function formatUptime(ms) {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE_MS);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return `${days}d ${hours}h ${minutes % 60}m`;
}

async function botUpdatesChannel(client, guild) {
  const rooms = [...(guild.channels?.cache?.values?.() ?? [])]
    .filter((channel) => channel?.type === ChannelType.GuildText && channel.name === BOT_UPDATES_CHANNEL_NAME && sameGuild(channel, guild));
  for (const room of rooms) {
    if (await quietly(() => isBotUpdatesRoom(client, room))) return room;
  }
  return rooms[0] || null;
}

const READ_TOOLS = {
  bot_activity_summary: {
    declaration: {
      name: 'bot_activity_summary',
      description: "This server's bot activity numbers (commands run, automatic actions, DMs sent), as in /bot-activity. Read only.",
    },
    run: (_args, ctx) => runGeminiTool({ name: 'bot_activity_summary', args: {} }, { message: ctx.message, client: ctx.client, pending: null }),
  },
  bot_status: {
    declaration: {
      name: 'bot_status',
      description: 'The bot\'s status: uptime, servers, loaded commands, gateway ping, memory, the AI model in use, and this server\'s Gemini and assistant rooms. Read only.',
    },
    async run(_args, ctx) {
      const { client, guild } = ctx;
      const configured = geminiModel(ctx.env || process.env);
      const uptimeMs = Number.isFinite(client?.uptime) ? client.uptime : Math.round(process.uptime() * 1000);
      const ping = Number(client?.ws?.ping);
      const [chatRoom, assistantRoom] = await Promise.all([getGeminiRoom(client, guild.id, 'gemini'), getGeminiRoom(client, guild.id, 'assistant')]);
      return {
        uptime: formatUptime(uptimeMs),
        servers: client?.guilds?.cache?.size ?? null,
        commandsLoaded: client?.commands?.size ?? 0,
        gatewayPingMs: Number.isFinite(ping) && ping >= 0 ? Math.round(ping) : null,
        memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        aiModelInUse: modelInUse(ctx.state, configured, (ctx.now || Date.now)()),
        aiModelConfigured: configured,
        geminiRoomHere: roomLabel(guild, chatRoom),
        assistantRoomHere: roomLabel(guild, assistantRoom),
      };
    },
  },
  list_roles: {
    declaration: {
      name: 'list_roles',
      description: 'This server\'s roles, highest first: name, id, member count, whether it has staff (dangerous) permissions, and whether the bot can manage it. Read only.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Optional: only roles whose name contains this.' } },
      },
    },
    run(args, { guild }) {
      const me = guild.members?.me;
      const wanted = looseName(args.query);
      const roles = [...(guild.roles?.cache?.values?.() ?? [])]
        .filter((role) => role.id !== guild.id && sameGuild(role, guild) && (!wanted || looseName(role.name).includes(wanted)))
        .sort(byPosition);
      const list = roles.slice(0, ASSISTANT_LIMITS.listMax).map((role) => ({
        name: clip(role.name, 60),
        id: role.id,
        members: role.members?.size ?? null,
        dangerous: staffPermissionsOf(role).length > 0,
        botCanManage: botCanManage(role, guild, me),
      }));
      return fit({
        total: roles.length,
        shown: list.length,
        memberCountsFrom: `${guild.members?.cache?.size ?? 0} cached members of ${guild.memberCount ?? '?'}`,
        roles: list,
      }, 'roles');
    },
  },
  role_info: {
    declaration: {
      name: 'role_info',
      description: 'One role of this server: id, position, colour, member count, its staff (dangerous) permissions, whether the bot can manage it and whether the assistant may give it. Read only.',
      parameters: {
        type: 'object',
        properties: { role: { type: 'string', description: 'The role\'s name, mention or ID.' } },
        required: ['role'],
      },
    },
    async run(args, ctx) {
      const { guild } = ctx;
      const found = resolveRole(guild, args.role);
      if (found.error) return { error: found.error };
      const { role } = found;
      const me = guild.members?.me;
      const owner = await freshMember(guild, ctx.message.author.id);
      const problem = owner ? roleProblem(role, guild, me, owner) : 'owner_not_found';
      return {
        name: clip(role.name, 80),
        id: role.id,
        position: role.position,
        colour: role.hexColor ?? null,
        members: role.members?.size ?? null,
        managed: Boolean(role.managed),
        mentionable: Boolean(role.mentionable),
        shownSeparately: Boolean(role.hoist),
        dangerousPermissions: staffPermissionsOf(role),
        botCanManage: botCanManage(role, guild, me),
        assistantMayGiveIt: !problem,
        ...(problem ? { whyNot: problem } : {}),
        createdAt: isoDate(role.createdTimestamp),
      };
    },
  },
  list_channels: {
    declaration: {
      name: 'list_channels',
      description: 'This server\'s channels: name, id, type and category. Read only.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional: only channels whose name contains this.' },
          type: { type: 'string', enum: ['any', 'text', 'voice', 'category', 'announcement', 'forum', 'stage'], description: 'Optional: only this type.' },
        },
      },
    },
    run(args, { guild }) {
      const wanted = looseName(args.query);
      const type = String(args.type ?? 'any').toLowerCase();
      const parentPosition = (channel) => guild.channels.cache.get(channel.parentId)?.position ?? -1;
      const channels = [...(guild.channels?.cache?.values?.() ?? [])]
        .filter((channel) => channel && sameGuild(channel, guild) && !channel.isThread?.())
        .filter((channel) => type === 'any' || !type || typeName(channel) === type)
        .filter((channel) => !wanted || looseName(channel.name).includes(wanted))
        .sort((a, b) => parentPosition(a) - parentPosition(b) || (a.position ?? 0) - (b.position ?? 0));
      const list = channels.slice(0, ASSISTANT_LIMITS.listMax + 20).map((channel) => ({
        name: clip(channel.name, 60),
        id: channel.id,
        type: typeName(channel),
        category: channel.parentId ? clip(guild.channels.cache.get(channel.parentId)?.name ?? '', 60) || null : null,
      }));
      return fit({ total: channels.length, shown: list.length, channels: list }, 'channels');
    },
  },
  channel_info: {
    declaration: {
      name: 'channel_info',
      description: 'One channel of this server: type, category, topic, slowmode, whether it is locked or hidden for everyone, and whether the bot can send there. Read only.',
      parameters: {
        type: 'object',
        properties: { channel: { type: 'string', description: 'The channel\'s name (general or #general), mention or ID.' } },
        required: ['channel'],
      },
    },
    async run(args, ctx) {
      const { guild, client, refs } = ctx;
      const found = resolveChannel(guild, args.channel);
      if (found.error) return { error: found.error };
      const { channel } = found;
      const me = guild.members?.me;
      const everyone = guild.roles?.everyone;
      const forEveryone = everyone ? channel.permissionsFor?.(everyone) : null;
      const [chatRoom, assistantRoom] = await Promise.all([getGeminiRoom(client, guild.id, 'gemini'), getGeminiRoom(client, guild.id, 'assistant')]);
      return {
        name: clip(channel.name, 80),
        id: channel.id,
        type: typeName(channel),
        category: channel.parentId ? clip(guild.channels.cache.get(channel.parentId)?.name ?? '', 60) || null : null,
        topic: channel.topic ? clip((refs?.text || String)(channel.topic).replace(/\s+/gu, ' '), 200) : null,
        slowmodeSeconds: channel.rateLimitPerUser ?? 0,
        nsfw: Boolean(channel.nsfw),
        lockedForEveryone: forEveryone?.has?.(PermissionFlagsBits.SendMessages) === false,
        hiddenFromEveryone: forEveryone?.has?.(PermissionFlagsBits.ViewChannel) === false,
        botCanSend: canAll(me, [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages], channel),
        isGeminiRoom: chatRoom.channelId === channel.id,
        isAssistantRoom: assistantRoom.channelId === channel.id,
        createdAt: isoDate(channel.createdTimestamp),
      };
    },
  },
  member_info: {
    declaration: {
      name: 'member_info',
      description: 'One member of this server: their roles, join date, account date, timeout state and whether the bot can moderate them (no name or ID is returned). Read only.',
      parameters: {
        type: 'object',
        properties: { member: { type: 'string', description: 'The member: member-N from the text, an ID, or their exact name.' } },
        required: ['member'],
      },
    },
    async run(args, ctx) {
      const { guild, refs } = ctx;
      const found = await resolveMember(guild, args.member, refs);
      if (found.error) return { error: found.error };
      const { member } = found;
      const roles = [...(member.roles?.cache?.values?.() ?? [])].filter((role) => role.id !== guild.id).sort(byPosition);
      const until = Number(member.communicationDisabledUntilTimestamp);
      return {
        member: refs?.labelOf ? refs.labelOf(member.id) : 'the member',
        isBot: Boolean(member.user?.bot),
        isServerOwner: String(guild.ownerId) === String(member.id),
        isBotOwner: isServerOwner(member.id),
        joinedAt: isoDate(member.joinedTimestamp),
        accountCreatedAt: isoDate(member.user?.createdTimestamp),
        roleCount: roles.length,
        roles: roles.slice(0, 20).map((role) => clip(role.name, 60)),
        timedOutUntil: Number.isFinite(until) && until > Date.now() ? new Date(until).toISOString() : null,
        botCanModerate: Boolean(member.moderatable),
      };
    },
  },
  mention_everyone_roles: {
    declaration: {
      name: 'mention_everyone_roles',
      description: 'The roles of this server that still hold Mention Everyone, each with why it keeps it (as the startup role sync sees it). Read only.',
    },
    async run(_args, ctx) {
      const { guild, client } = ctx;
      const R = MENTION_EVERYONE_KEPT_REASONS;
      const roles = [...(guild.roles?.cache?.values?.() ?? [])]
        .filter((role) => sameGuild(role, guild) && role.permissions?.has?.(PermissionFlagsBits.MentionEveryone) === true)
        .sort(byPosition);
      const config = await quietly(() => getGuildConfig(client, guild.id));
      const trusted = new Set((config?.antiNukeTrustedRoles || []).map(String));
      const staff = new Set(((await quietly(() => filterStaffRoles(guild, roles))) || []).map((role) => role.id));
      const botTop = Number(guild.members?.me?.roles?.highest?.position ?? Infinity);
      const list = roles.map((role) => {
        const reasons = [];
        if (role.id === guild.id) reasons.push(R.everyoneRole);
        if (role.managed) reasons.push(R.managed);
        if (role.permissions.has(PermissionFlagsBits.Administrator, false)) reasons.push(R.administrator);
        if (trusted.has(role.id)) reasons.push(R.trusted);
        if (role.name === '👑 Owner' || String(role.name).toLowerCase() === 'owner') reasons.push(R.owner);
        if (role.position >= botTop) reasons.push(R.aboveBot);
        const staffRole = staff.has(role.id) || STAFF_POWER_PERMISSIONS.some((flag) => role.permissions.has(flag, false));
        if (!reasons.length && !staffRole) reasons.push(R.notStaff);
        if (!reasons.length) reasons.push('staff role: the next start takes it off');
        return { id: role.id, name: clip(role.name, 60), reasons };
      });
      return fit({
        count: list.length,
        summary: clip(describeMentionEveryoneHolders(guild, list), 1200),
        roles: list.slice(0, ASSISTANT_LIMITS.listMax),
      }, 'roles');
    },
  },
  recent_bot_updates: {
    declaration: {
      name: 'recent_bot_updates',
      description: 'The latest posts of this server\'s #bot-updates room (boot status, role sync, automatic moderation summaries...), newest first. Read only.',
    },
    async run(_args, ctx) {
      const { guild, client, refs } = ctx;
      const room = await botUpdatesChannel(client, guild);
      if (!room) return { error: 'no_bot_updates_room' };
      const me = guild.members?.me;
      if (!canAll(me, [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory], room)) return { error: 'bot_cannot_read_it' };
      const fetched = await quietly(() => room.messages.fetch({ limit: 10 }));
      const botId = String(client?.user?.id ?? '');
      const toText = (value) => clip((refs?.text || String)(String(value ?? '')).replace(/\s+/gu, ' ').trim(), 240);
      const updates = [...(fetched?.values?.() ?? [])]
        .filter((post) => String(post?.author?.id ?? '') === botId)
        .sort((a, b) => (b.createdTimestamp ?? 0) - (a.createdTimestamp ?? 0))
        .slice(0, 6)
        .map((post) => {
          const embed = post.embeds?.[0];
          const body = embed?.description || (embed?.fields || []).map((field) => `${field.name}: ${field.value}`).join(' / ') || post.content;
          return { at: post.createdTimestamp ? new Date(post.createdTimestamp).toISOString() : null, title: toText(embed?.title || ''), text: toText(body) };
        });
      return fit({ room: `#${room.name}`, updates }, 'updates');
    },
  },
};

// ---- Action tools -------------------------------------------------------------------------------------------
// resolve(args, ctx) turns Gemini's words into IDs; check(data, ctx) looks everything up again and checks it (at the
// tool call and again at the press); preview(data, found) is the code's own text; run(data, found, ctx) acts once.

function roleAction(add) {
  const name = add ? 'add_role' : 'remove_role';
  return {
    declaration: {
      name,
      description: `${add ? 'Give a role to' : 'Take a role from'} one member of this server. Only roles without staff permissions, below the bot's role. `
        + 'Nothing happens until the owner presses the confirm button.',
      parameters: {
        type: 'object',
        properties: {
          member: { type: 'string', description: 'The member: member-N from the text, an ID, or their exact name.' },
          role: { type: 'string', description: 'The role\'s name or ID.' },
          reason: { type: 'string', description: 'Optional short reason.' },
        },
        required: ['member', 'role'],
      },
    },
    async resolve(args, ctx) {
      const member = await resolveMember(ctx.guild, args.member, ctx.refs);
      if (member.error) return member;
      const role = resolveRole(ctx.guild, args.role);
      if (role.error) return role;
      return { data: { memberId: member.member.id, roleId: role.role.id, reason: cleanReason(args.reason) } };
    },
    async check(data, ctx) {
      const { guild, owner } = ctx;
      if (!can(owner, PermissionFlagsBits.ManageRoles)) return { error: 'owner_missing_permission' };
      const member = await freshMember(guild, data.memberId);
      const problem = await memberProblem(ctx, member, { allowSelf: true });
      if (problem) return { error: problem };
      const role = guild.roles?.cache?.get?.(data.roleId) || null;
      const roleIssue = roleProblem(role, guild, guild.members?.me, owner);
      if (roleIssue) return { error: roleIssue };
      const has = Boolean(member.roles?.cache?.has?.(role.id));
      if (add && has) return { error: 'already_has_role' };
      if (!add && !has) return { error: 'does_not_have_role' };
      return { member, role };
    },
    preview: (data) => `${add ? '➕ هدي رول' : '➖ هشيل رول'} <@&${data.roleId}> ${add ? 'لـ' : 'من'} <@${data.memberId}>.${reasonLine(data.reason)}`,
    summary: (_data, found) => ({ role: clip(found.role.name, 60) }),
    async run(data, { member, role }, ctx) {
      const { guild, owner, client } = ctx;
      const reason = auditReason(owner, data.reason);
      await withInvoker(guild.id, 'roles', member.id, owner, () => (add ? member.roles.add(role, reason) : member.roles.remove(role, reason)));
      await logAction({
        client, guild, owner, action: add ? 'Role Added' : 'Role Removed', target: `${member.user?.tag ?? member.id} (${member.id})`, reason,
        metadata: { roleId: role.id, role: role.name },
      });
      return { ok: true };
    },
  };
}

function timeoutAction(set) {
  return {
    declaration: set ? {
      name: 'timeout_member',
      description: 'Time out one member of this server (at most 28 days). Nothing happens until the owner presses the confirm button.',
      parameters: {
        type: 'object',
        properties: {
          member: { type: 'string', description: 'The member: member-N from the text, an ID, or their exact name.' },
          duration: { type: 'string', description: 'How long: 10m, 2h, 1d, 1w (28d at most). A bare number is minutes.' },
          reason: { type: 'string', description: 'Optional short reason.' },
        },
        required: ['member', 'duration'],
      },
    } : {
      name: 'untimeout_member',
      description: 'Lift the timeout of one member of this server. Nothing happens until the owner presses the confirm button.',
      parameters: {
        type: 'object',
        properties: {
          member: { type: 'string', description: 'The member: member-N from the text, an ID, or their exact name.' },
          reason: { type: 'string', description: 'Optional short reason.' },
        },
        required: ['member'],
      },
    },
    async resolve(args, ctx) {
      const found = await resolveMember(ctx.guild, args.member, ctx.refs);
      if (found.error) return found;
      const data = { memberId: found.member.id, reason: cleanReason(args.reason) };
      if (set) {
        const durationMs = parseDurationMs(args.duration);
        if (!durationMs || durationMs < MINUTE_MS || durationMs > MAX_TIMEOUT_MS) return { error: 'bad_duration' };
        data.durationMs = durationMs;
      }
      return { data };
    },
    async check(data, ctx) {
      const { guild, owner } = ctx;
      if (!can(owner, PermissionFlagsBits.ModerateMembers)) return { error: 'owner_missing_permission' };
      if (!can(guild.members?.me, PermissionFlagsBits.ModerateMembers)) return { error: 'bot_missing_permission' };
      const member = await freshMember(guild, data.memberId);
      const problem = await memberProblem(ctx, member);
      if (problem) return { error: problem };
      if (!member.moderatable) return { error: 'bot_cannot_moderate' };
      if (!set && !member.isCommunicationDisabled?.()) return { error: 'not_timed_out' };
      return { member };
    },
    preview: (data) => (set
      ? `⏳ هدي <@${data.memberId}> تايم أوت ${formatDurationMs(data.durationMs)}.${reasonLine(data.reason)}`
      : `✅ هشيل التايم أوت من <@${data.memberId}>.${reasonLine(data.reason)}`),
    summary: (data) => (set ? { duration: formatDurationMs(data.durationMs) } : {}),
    async run(data, { member }, ctx) {
      const { guild, owner, message } = ctx;
      const reason = auditReason(owner, data.reason);
      // The timeout command's own path: hierarchy again, the audit invoker, the case and the moderation log.
      if (set) {
        await ModerationService.timeoutUser({ guild, member, moderator: owner, durationMs: data.durationMs, reason });
        await quietly(() => sendModerationActionLog(guild, {
          action: 'timeout', targetUser: member.user, moderatorUser: owner.user, executorUser: owner.user, reason, durationMs: data.durationMs,
          channel: message.channel,
        }));
      } else {
        await ModerationService.removeTimeoutUser({ guild, member, moderator: owner, reason });
      }
      return { ok: true };
    },
  };
}

function lockAction(lock) {
  return {
    declaration: {
      name: lock ? 'lock_channel' : 'unlock_channel',
      description: `${lock ? 'Lock' : 'Unlock'} a text channel of this server (${lock ? 'everyone can no longer send messages there' : 'everyone can send messages there again'}). `
        + 'Nothing happens until the owner presses the confirm button.',
      parameters: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'The channel\'s name (general or #general), mention or ID.' },
          reason: { type: 'string', description: 'Optional short reason.' },
        },
        required: ['channel'],
      },
    },
    async resolve(args, ctx) {
      const found = resolveChannel(ctx.guild, args.channel, TEXT_TYPES);
      if (found.error) return found;
      return { data: { channelId: found.channel.id, reason: cleanReason(args.reason) } };
    },
    async check(data, { guild, owner }) {
      const channel = guild.channels?.cache?.get?.(data.channelId);
      if (!channel || !sameGuild(channel, guild) || !TEXT_TYPES.includes(channel.type)) return { error: 'channel_not_found' };
      if (typeof channel.permissionOverwrites?.edit !== 'function') return { error: 'wrong_channel_type' };
      if (!can(owner, PermissionFlagsBits.ManageChannels, channel)) return { error: 'owner_missing_permission' };
      if (!canAll(guild.members?.me, [PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles], channel)) return { error: 'bot_missing_permission' };
      const everyone = guild.roles?.everyone;
      if (!everyone) return { error: 'failed' };
      const locked = channel.permissionsFor?.(everyone)?.has?.(PermissionFlagsBits.SendMessages) === false;
      if (lock && locked) return { error: 'already_locked' };
      if (!lock && !locked) return { error: 'not_locked' };
      return { channel, everyone };
    },
    preview: (data) => `${lock ? `🔒 هقفل <#${data.channelId}> (everyone مش هيقدر يكتب فيها)` : `🔓 هفتح <#${data.channelId}> للكل`}.${reasonLine(data.reason)}`,
    summary: (_data, found) => ({ channel: `#${found.channel.name}` }),
    async run(data, { channel, everyone }, { guild, owner, client }) {
      const reason = auditReason(owner, data.reason);
      // The lock and unlock commands' own change: SendMessages for @everyone (unlock sets it back to allowed).
      await withInvoker(guild.id, 'channel', channel.id, owner, () => channel.permissionOverwrites.edit(everyone, { SendMessages: !lock }, { type: 0, reason }));
      await logAction({
        client, guild, owner, action: lock ? 'Channel Locked' : 'Channel Unlocked', target: `${channel}`, reason,
        metadata: { channelId: channel.id },
      });
      return { ok: true };
    },
  };
}

const ACTIONS = {
  post_message: {
    declaration: {
      name: 'post_message',
      description: 'Prepare a plain-text message for the bot to post in a text channel of this server. Nothing is posted until the owner presses the confirm button.',
      parameters: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'The target channel as the owner wrote it: its name (general or #general) or its ID.' },
          text: { type: 'string', description: 'The exact message to post, at most 2000 characters, without mentions.' },
        },
        required: ['channel', 'text'],
      },
    },
    async resolve(args, ctx) {
      const text = cleanPostText(args.text);
      if (!text) return { error: 'empty_text' };
      const found = resolveChannel(ctx.guild, args.channel, TEXT_TYPES);
      if (found.error) return found;
      return { data: { channelId: found.channel.id, text } };
    },
    async check(data, { message }) {
      const target = await checkPostTarget(message, data.channelId);
      return target.error ? { error: target.error } : { channel: target.channel };
    },
    preview: (data) => `📝 هبعت الرسالة دي في <#${data.channelId}>:\n>>> ${data.text}`,
    summary: (data, found) => ({ channel: `#${found.channel.name}`, characters: data.text.length }),
    async run(data, { channel }, { guild, owner, client }) {
      const sent = await channel.send({ content: data.text, allowedMentions: { parse: [] } });
      if (!sent) return { ok: false, reason: 'failed' };
      // Like `say`: this server's moderation log keeps who made the bot post.
      await logAction({
        client, guild, owner, action: 'Bot Message Sent', target: `${channel} (${channel.id})`, reason: clip(`AI assistant: ${data.text}`, 200),
        metadata: { channelId: channel.id, messageLength: data.text.length },
      });
      return { ok: true };
    },
  },
  add_role: roleAction(true),
  remove_role: roleAction(false),
  timeout_member: timeoutAction(true),
  untimeout_member: timeoutAction(false),
  lock_channel: lockAction(true),
  unlock_channel: lockAction(false),
  set_slowmode: {
    declaration: {
      name: 'set_slowmode',
      description: 'Set the slowmode of a text channel of this server (0 turns it off, 21600 seconds at most). Nothing happens until the owner presses the confirm button.',
      parameters: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'The channel\'s name (general or #general), mention or ID.' },
          seconds: { type: 'integer', description: 'Seconds between two messages of one member; 0 turns slowmode off.' },
        },
        required: ['channel', 'seconds'],
      },
    },
    async resolve(args, ctx) {
      const found = resolveChannel(ctx.guild, args.channel, [ChannelType.GuildText]);
      if (found.error) return found;
      const seconds = parseSeconds(args.seconds);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_SLOWMODE_SECONDS) return { error: 'bad_seconds' };
      return { data: { channelId: found.channel.id, seconds } };
    },
    async check(data, { guild, owner }) {
      const channel = guild.channels?.cache?.get?.(data.channelId);
      if (!channel || !sameGuild(channel, guild) || channel.type !== ChannelType.GuildText) return { error: 'channel_not_found' };
      if (typeof channel.setRateLimitPerUser !== 'function') return { error: 'wrong_channel_type' };
      if (!can(owner, PermissionFlagsBits.ManageChannels, channel)) return { error: 'owner_missing_permission' };
      if (!can(guild.members?.me, PermissionFlagsBits.ManageChannels, channel)) return { error: 'bot_missing_permission' };
      if ((channel.rateLimitPerUser ?? 0) === data.seconds) return { error: 'already_set' };
      return { channel };
    },
    preview: (data) => (data.seconds
      ? `🐢 هخلي السلو مود في <#${data.channelId}> ${data.seconds} ثانية.`
      : `🐢 هشيل السلو مود من <#${data.channelId}>.`),
    summary: (data, found) => ({ channel: `#${found.channel.name}`, seconds: data.seconds }),
    async run(data, { channel }, { guild, owner, client }) {
      const reason = auditReason(owner, '');
      await withInvoker(guild.id, 'channel', channel.id, owner, () => channel.setRateLimitPerUser(data.seconds, reason));
      await logAction({
        client, guild, owner, action: 'Slowmode Changed', target: `${channel}`, reason,
        metadata: { channelId: channel.id, seconds: data.seconds },
      });
      return { ok: true };
    },
  },
  publish_role_board: {
    declaration: {
      name: 'publish_role_board',
      description: 'Post (or refresh, if it is already posted) one of the emoji reaction-role boards in a text channel of this server, like /publish-board role-boards. '
        + 'Nothing happens until the owner presses the confirm button.',
      parameters: {
        type: 'object',
        properties: {
          board: { type: 'string', enum: ['games', 'friends'], description: 'Which board.' },
          channel: { type: 'string', description: 'The channel\'s name (general or #general), mention or ID.' },
        },
        required: ['board', 'channel'],
      },
    },
    async resolve(args, ctx) {
      const board = getRoleBoardConfig(String(args.board ?? '').trim().toLowerCase());
      if (!board) return { error: 'board_not_found' };
      const found = resolveChannel(ctx.guild, args.channel, TEXT_TYPES);
      if (found.error) return found;
      return { data: { board: board.key, channelId: found.channel.id } };
    },
    async check(data, { guild, owner, client }) {
      const board = getRoleBoardConfig(data.board);
      if (!board) return { error: 'board_not_found' };
      if (!board.roles?.length) return { error: 'board_has_no_roles' };
      const channel = guild.channels?.cache?.get?.(data.channelId);
      if (!channel || !sameGuild(channel, guild) || !TEXT_TYPES.includes(channel.type)) return { error: 'channel_not_found' };
      if (!canAll(owner, [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages], channel)) return { error: 'owner_missing_permission' };
      const me = guild.members?.me;
      const missing = missingBoardPermissions(channel, me);
      if (missing.length) return { error: 'bot_missing_permission', missing };
      const entries = withServerEmojis(client, board.roles);
      const resolved = resolveBoardEntries(guild, entries, me, client);
      if (!resolved.entries.length) return { error: 'no_roles_to_show' };
      return { channel, board, entries, shown: resolved.entries.length, skipped: resolved.skipped.length };
    },
    preview: (data, found) => `📋 هنشر بورد ${clip(found.board.title, 60)} في <#${data.channelId}> (${found.shown} رول${found.skipped ? `، و${found.skipped} هيتشالوا` : ''}).`,
    summary: (_data, found) => ({ board: found.board.key, channel: `#${found.channel.name}`, roles: found.shown, skipped: found.skipped }),
    async run(data, { channel, board, entries }, { guild, owner, client }) {
      const result = await publishRoleBoard(client, { channel, board, entries, actorId: owner.id });
      if (result?.status !== 'sent' && result?.status !== 'updated') return { ok: false, reason: 'no_roles_to_show' };
      await logAction({
        client, guild, owner, action: 'Role Board Published', target: `${channel} (${channel.id})`, reason: auditReason(owner, ''),
        metadata: { board: board.key, status: result.status, roles: result.entries?.length ?? 0 },
      });
      return { ok: true };
    },
  },
  set_room: {
    declaration: {
      name: 'set_room',
      description: 'Set or turn off this server\'s Gemini chat room ("chat") or this assistant room ("assistant"), like /gemini-room. Nothing happens until the owner presses the confirm button.',
      parameters: {
        type: 'object',
        properties: {
          room: { type: 'string', enum: ['chat', 'assistant'], description: 'Which room.' },
          channel: { type: 'string', description: 'The text channel\'s name, mention or ID, or "off" to turn the room off.' },
        },
        required: ['room', 'channel'],
      },
    },
    async resolve(args, ctx) {
      const room = String(args.room ?? '').trim().toLowerCase();
      if (room !== 'chat' && room !== 'assistant') return { error: 'bad_room' };
      const kind = room === 'chat' ? 'gemini' : 'assistant';
      if (/^(off|none|قفل|اقفل|اقفلها)$/iu.test(String(args.channel ?? '').trim())) return { data: { kind, channelId: null } };
      const found = resolveChannel(ctx.guild, args.channel, [ChannelType.GuildText]);
      if (found.error) return found;
      return { data: { kind, channelId: found.channel.id } };
    },
    async check(data, { guild, client }) {
      const current = await getGeminiRoom(client, guild.id, data.kind);
      if ((current.channelId ?? null) === data.channelId) return { error: 'already_set' };
      if (data.channelId === null) return {};
      const channel = guild.channels?.cache?.get?.(data.channelId);
      if (!channel || !sameGuild(channel, guild) || channel.type !== ChannelType.GuildText) return { error: 'channel_not_found' };
      const other = await getGeminiRoom(client, guild.id, data.kind === 'gemini' ? 'assistant' : 'gemini');
      if (other.channelId === channel.id) return { error: 'same_as_other_room' };
      if (!canAll(guild.members?.me, [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages], channel)) return { error: 'bot_cannot_post_there' };
      return { channel };
    },
    preview: (data) => (data.channelId
      ? `🤖 هخلي <#${data.channelId}> ${ROOM_NAMES[data.kind]} في السيرفر ده.`
      : `🤖 هقفل ${ROOM_NAMES[data.kind]} في السيرفر ده.`),
    summary: (data, found) => ({ room: data.kind === 'gemini' ? 'chat' : 'assistant', channel: found.channel ? `#${found.channel.name}` : 'off' }),
    async run(data, _found, { guild, owner, client }) {
      await setGeminiRoom(client, guild.id, data.channelId, data.kind);
      await logAction({
        client, guild, owner, action: data.kind === 'gemini' ? 'Gemini Room Changed' : 'Assistant Room Changed',
        target: data.channelId ? `<#${data.channelId}> (${data.channelId})` : 'off', reason: auditReason(owner, ''),
        metadata: { channelId: data.channelId ?? 'off' },
      });
      return { ok: true };
    },
  },
};

export const ASSISTANT_TOOL_DECLARATIONS = Object.freeze([
  ...Object.values(READ_TOOLS).map((tool) => tool.declaration),
  ...Object.values(ACTIONS).map((tool) => tool.declaration),
]);
export const ASSISTANT_READ_TOOLS = Object.freeze(Object.keys(READ_TOOLS));
export const ASSISTANT_ACTION_TOOLS = Object.freeze(Object.keys(ACTIONS));

/** Gemini's arguments as plain values: strings cut to a sane length, nothing nested. */
function plainArgs(raw) {
  const args = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return args;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') args[key] = value.slice(0, ARG_MAX_CHARS);
    else if (typeof value === 'number' || typeof value === 'boolean') args[key] = value;
  }
  return args;
}

/**
 * Runs one function call from Gemini for `context.message` (the owner's message) and resolves to the result sent
 * back to Gemini. Never throws. An action only fills `context.pending`: the owner confirms it with a button.
 * `context`: { message, client, refs, pending, state?, env?, now? }.
 */
export async function runAssistantTool(call, context) {
  const message = context?.message;
  // Checked again on every call, against the author of the original message, whatever Gemini asked for.
  if (!message?.guild || !message.author || !isServerOwner(message.author.id)) return { error: 'not_allowed' };
  const name = String(call?.name ?? '');
  const args = plainArgs(call?.args);
  const guild = message.guild;
  try {
    if (Object.hasOwn(READ_TOOLS, name)) return await READ_TOOLS[name].run(args, { ...context, guild });
    if (!Object.hasOwn(ACTIONS, name)) return { error: 'unknown_tool' };
    if (context.pending) return { error: 'one_action_at_a_time' };
    const owner = await freshMember(guild, message.author.id);
    if (!owner) return { error: 'owner_not_found' };
    const ctx = { ...context, guild, owner };
    const action = ACTIONS[name];
    const resolved = await action.resolve(args, ctx);
    if (resolved.error) return { error: resolved.error };
    const found = await action.check(resolved.data, ctx);
    if (found.error) return { error: found.error, ...(found.missing ? { missing: found.missing } : {}) };
    context.pending = { tool: name, data: resolved.data, preview: action.preview(resolved.data, found), state: 'waiting' };
    return { status: 'waiting_for_owner_confirmation', action: name, ...(action.summary?.(resolved.data, found) || {}) };
  } catch (error) {
    logger.warn(`Assistant room: the ${name} tool failed: ${error?.message}`);
    return { error: 'tool_failed' };
  }
}

// ---- The confirmation -------------------------------------------------------------------------------------

export function actionRow(nonce) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${CONFIRM_PREFIX}${nonce}`).setLabel('✅ نفذ').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`${CANCEL_PREFIX}${nonce}`).setLabel('❌ إلغاء').setStyle(ButtonStyle.Secondary),
  );
}

function doneRow(nonce, label) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${DONE_PREFIX}${nonce}`).setLabel(clip(label, 80)).setStyle(ButtonStyle.Secondary).setDisabled(true),
  );
}

/** What will be done, as this code (not Gemini) shows it under the answer. */
export function actionPreview(pending) {
  return `${pending.preview}\nدوس ✅ عشان أنفذ أو ❌ للإلغاء (لصاحب الطلب بس، ولمدة دقيقتين).`;
}

/** Checks the pending action again from scratch (the owner, permissions, hierarchy, targets) and runs it once. */
async function executePending(pending, { message, client }) {
  const guild = message.guild;
  if (!guild || !isServerOwner(message.author?.id)) return { ok: false, reason: 'not_allowed' };
  const action = Object.hasOwn(ACTIONS, pending.tool) ? ACTIONS[pending.tool] : null;
  if (!action) return { ok: false, reason: 'failed' };
  const owner = await freshMember(guild, message.author.id);
  if (!owner) return { ok: false, reason: 'owner_not_found' };
  const ctx = { message, client, guild, owner };
  const found = await action.check(pending.data, ctx);
  if (found.error) return { ok: false, reason: found.error };
  return action.run(pending.data, found, ctx);
}

/**
 * A press on the ✅ / ❌ buttons of `message`'s answer. Only the owner who sent `message` may press them (checked
 * again now); ✅ checks everything again and runs the action once. Resolves to 'refused', 'ignored', 'cancelled',
 * 'done' or 'failed'.
 */
export async function handleActionPress(button, { pending, message, client = message.client }) {
  const nonce = message.id;
  const presser = button?.user?.id;
  if (!presser || presser !== message.author?.id || !isServerOwner(presser)) {
    await quietly(() => button.reply({ content: '🚫 الزرار ده للأونر اللي طلب بس.', flags: MessageFlags.Ephemeral }));
    return 'refused';
  }
  if (pending.state !== 'waiting') {
    await quietly(() => button.deferUpdate());
    return 'ignored';
  }
  if (button.customId === `${CANCEL_PREFIX}${nonce}`) {
    pending.state = 'cancelled';
    await quietly(() => button.update({ components: [doneRow(nonce, '❌ اتلغى')] }));
    return 'cancelled';
  }
  if (button.customId !== `${CONFIRM_PREFIX}${nonce}`) return 'ignored';

  // Set before any wait, so a double press never runs it twice.
  pending.state = 'running';
  let outcome;
  try {
    outcome = await executePending(pending, { message, client });
  } catch (error) {
    logger.warn(`Assistant room: the confirmed ${pending.tool} failed: ${error?.message}`);
    outcome = { ok: false, reason: error?.context?.hierarchyReason ? 'hierarchy' : 'failed' };
  }
  pending.state = outcome?.ok ? 'done' : 'failed';
  pending.outcome = outcome;
  await quietly(() => button.update({ components: [doneRow(nonce, outcome?.ok ? '✅ اتنفذ' : `⚠️ ${refusalText(outcome?.reason)}`)] }));
  if (outcome?.ok) logger.info(`Assistant room: an owner's confirmed ${pending.tool} ran in server ${message.guild?.id}.`);
  return outcome?.ok ? 'done' : 'failed';
}

/** Listens for the buttons on `sent` (the answer with the preview) until a press settles it or time runs out. */
export function armAction(sent, { pending, message, client = message.client, timeMs = GEMINI_LIMITS.confirmMs }) {
  if (typeof sent?.createMessageComponentCollector !== 'function') return null;
  const nonce = message.id;
  const collector = sent.createMessageComponentCollector({
    componentType: ComponentType.Button,
    time: timeMs,
    filter: (button) => {
      const id = String(button?.customId ?? '');
      return id.startsWith('assistant_') && id.endsWith(`_${nonce}`);
    },
  });
  collector.on('collect', async (button) => {
    const result = await handleActionPress(button, { pending, message, client }).catch(() => 'failed');
    if (result === 'done' || result === 'cancelled' || result === 'failed') collector.stop('done');
  });
  collector.on('end', () => {
    if (pending.state !== 'waiting') return;
    pending.state = 'expired';
    quietly(() => sent.edit({ components: [doneRow(nonce, '⌛ الوقت خلص')] }));
  });
  return collector;
}
