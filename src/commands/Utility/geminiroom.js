import { SlashCommandBuilder, ChannelType, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { isServerOwner } from '../../config/serverOwners.js';
import { geminiApiKey, geminiModel } from '../../config/geminiRoom.js';
import { getGeminiRoom, setGeminiRoom } from '../../services/gemini/geminiRoomService.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';

// `/gemini-room` (owners only, every server): set, turn off or show this server's Gemini room (docs/gemini-room.md),
// and with `/gemini-room assistant ...` the owners' assistant room (GH #332, docs/assistant-room.md). It only ever
// changes the server it is used in, and one channel is never both rooms. The API key is never shown.

const ROOM_TEXT = {
  gemini: { name: 'روم Gemini', icon: '🤖' },
  assistant: { name: 'روم المساعد', icon: '🧠' },
};

function keyLine() {
  return geminiApiKey() ? `🔑 المفتاح متسجل، والموديل \`${geminiModel()}\`.` : '⚠️ GEMINI_API_KEY مش متسجل، فالروم مقفولة لحد ما يتحط.';
}

const roomLine = (kind, room) => (room.channelId
  ? `${ROOM_TEXT[kind].icon} ${ROOM_TEXT[kind].name} في السيرفر ده: <#${room.channelId}>.`
  : `${ROOM_TEXT[kind].icon} مفيش ${ROOM_TEXT[kind].name} في السيرفر ده.`);

const setChannelOption = (description) => (option) => option
  .setName('channel')
  .setDescription(description)
  .addChannelTypes(ChannelType.GuildText)
  .setRequired(false);

export default {
  data: new SlashCommandBuilder()
    .setName('gemini-room')
    .setDescription('Owner only: the Gemini chat room of this server')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false)
    .addSubcommand((sub) => sub
      .setName('set')
      .setDescription('Make a channel the Gemini room of this server')
      .addChannelOption(setChannelOption('The room (defaults to this channel)')))
    .addSubcommand((sub) => sub.setName('off').setDescription('Turn the Gemini room off in this server'))
    .addSubcommand((sub) => sub.setName('status').setDescription('Show the Gemini room of this server'))
    .addSubcommandGroup((group) => group
      .setName('assistant')
      .setDescription('The owners-only AI assistant room of this server')
      .addSubcommand((sub) => sub
        .setName('set')
        .setDescription('Make a channel the assistant room of this server')
        .addChannelOption(setChannelOption('The room (defaults to this channel)')))
      .addSubcommand((sub) => sub.setName('off').setDescription('Turn the assistant room off in this server'))
      .addSubcommand((sub) => sub.setName('status').setDescription('Show the assistant room of this server'))),
  slashOnly: true,

  async execute(interaction) {
    const reply = (content) => InteractionHelper.safeReply(interaction, { content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    if (!interaction.guild) return reply('❌ الأمر ده جوه السيرفر بس.');
    if (!isServerOwner(interaction.user?.id)) return reply('❌ الأمر ده للأونر بس.');

    const guildId = interaction.guild.id;
    const group = interaction.options.getSubcommandGroup?.(false) ?? null;
    const kind = group === 'assistant' ? 'assistant' : 'gemini';
    const other = kind === 'assistant' ? 'gemini' : 'assistant';
    const sub = interaction.options.getSubcommand();
    try {
      if (sub === 'set') {
        const channel = interaction.options.getChannel('channel') || interaction.channel;
        if (!channel || channel.type !== ChannelType.GuildText) return reply('❌ اختار روم كتابة.');
        const otherRoom = await getGeminiRoom(interaction.client, guildId, other);
        if (otherRoom.channelId === channel.id) return reply(`❌ <#${channel.id}> هي ${ROOM_TEXT[other].name} بالفعل، اختار روم تانية.`);
        await setGeminiRoom(interaction.client, guildId, channel.id, kind);
        if (kind === 'assistant') {
          return reply(`✅ روم المساعد في السيرفر ده بقت <#${channel.id}>. بيرد على الأونرز بس، وأي حاجة بيعملها بتستنى ✅ منك.\n${keyLine()}`);
        }
        return reply(`✅ روم Gemini في السيرفر ده بقت <#${channel.id}>.\n${keyLine()}`);
      }
      if (sub === 'off') {
        await setGeminiRoom(interaction.client, guildId, null, kind);
        return reply(`✅ قفلت ${ROOM_TEXT[kind].name} في السيرفر ده.`);
      }
      const room = await getGeminiRoom(interaction.client, guildId, kind);
      if (kind === 'assistant') return reply(`${roomLine(kind, room)}\n${keyLine()}`);
      const assistant = await getGeminiRoom(interaction.client, guildId, 'assistant');
      return reply(`${roomLine('gemini', room)}\n${roomLine('assistant', assistant)}\n${keyLine()}`);
    } catch (error) {
      logger.error(`gemini-room ${group ? `${group} ` : ''}${sub} failed: ${error?.message}`);
      return reply('❌ حصلت مشكلة، جرب تاني.');
    }
  },
};
