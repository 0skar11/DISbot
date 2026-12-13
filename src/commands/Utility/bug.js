import { SlashCommandBuilder, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';
import { isServerOwner } from '../../config/serverOwners.js';
import {
  BATTERYDOCK_CHANNEL_NAME, MAX_NOTE_LENGTH, buildOpenList, canSolve, getBatteryDockState, setupBatteryDockRoom, solveBatteryDockReport,
} from '../../services/batteryDockBugs.js';

// `/bug` (every server): the #batterydock-bugs room of the X-BatteryDock project (services/batteryDockBugs.js).
// One command with subcommands, to save global command slots: `setup` (Administrator), `solved` (the owners and
// the role chosen at setup), `list` (the same people and Administrators). All replies are ephemeral.

const SOLVE_TEXT = {
  solved: (number) => `✅ بلاغ #${number} اتقفل.`,
  already: (number) => `ℹ️ بلاغ #${number} متقفل من قبل.`,
  missing: (number) => `❌ مفيش بلاغ #${number}.`,
  forbidden: () => '❌ قفل البلاغات للأدمن والأونر والرول المختارة بس.',
  'no-room': () => '❌ روم البلاغات مش متجهزة، اعمل `/bug setup` الأول.',
};

export function solveReplyText(status, number) {
  return (SOLVE_TEXT[status] || SOLVE_TEXT.missing)(number);
}

const isAdmin = (interaction) => Boolean(interaction.memberPermissions?.has?.(PermissionFlagsBits.Administrator));

export default {
  data: new SlashCommandBuilder()
    .setName('bug')
    .setDescription('X-BatteryDock bug reports room')
    .setDMPermission(false)
    .addSubcommand((sub) => sub
      .setName('setup')
      .setDescription('Admin: set up the #batterydock-bugs room')
      .addRoleOption((option) => option
        .setName('solver_role')
        .setDescription('The role that may mark reports as solved (the bot owners always can)')
        .setRequired(false)))
    .addSubcommand((sub) => sub
      .setName('solved')
      .setDescription('Mark a bug report as solved')
      .addIntegerOption((option) => option.setName('number').setDescription('The report number').setMinValue(1).setRequired(true))
      .addStringOption((option) => option.setName('note').setDescription('What was fixed').setMaxLength(MAX_NOTE_LENGTH).setRequired(false)))
    .addSubcommand((sub) => sub.setName('list').setDescription('Show the open bug reports')),
  slashOnly: true,

  async execute(interaction, config, client = interaction.client) {
    const reply = (content) => InteractionHelper.safeReply(interaction, { content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    if (!interaction.guild) return reply('❌ الأمر ده جوه السيرفر بس.');
    const sub = interaction.options.getSubcommand();
    const guild = interaction.guild;
    try {
      if (sub === 'setup') {
        if (!isAdmin(interaction)) return reply('❌ الأمر ده للأدمن بس (Administrator).');
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const role = interaction.options.getRole('solver_role');
        const { channel, created, missing, solverRoleId } = await setupBatteryDockRoom(client, guild, { solverRoleId: role?.id });
        const lines = [
          `✅ روم البلاغات ${created ? 'اتعملت' : 'جاهزة'}: <#${channel.id}>.`,
          solverRoleId ? `🔧 اللي بيقفل البلاغات: الأدمنز والأونرز و <@&${solverRoleId}>.` : '🔧 اللي بيقفل البلاغات: الأدمنز والأونرز بس (اختار رول بـ `solver_role`).',
        ];
        if (missing.length) lines.push(`⚠️ البوت ناقصه صلاحيات في الروم: ${missing.join(', ')}`);
        return reply(lines.join('\n'));
      }

      if (sub === 'solved') {
        const number = interaction.options.getInteger('number');
        const state = await getBatteryDockState(client, guild.id);
        if (!canSolve(interaction.member, interaction.user.id, state)) return reply(solveReplyText('forbidden', number));
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const { status } = await solveBatteryDockReport(client, guild, {
          number, user: interaction.user, member: interaction.member, note: interaction.options.getString('note'),
        });
        return reply(solveReplyText(status, number));
      }

      const state = await getBatteryDockState(client, guild.id);
      if (!isAdmin(interaction) && !isServerOwner(interaction.user.id) && !canSolve(interaction.member, interaction.user.id, state)) {
        return reply('❌ القايمة للأدمن والأونر والرول المختارة بس.');
      }
      if (!state.channelId) return reply(`❌ مفيش روم #${BATTERYDOCK_CHANNEL_NAME} هنا، اعمل \`/bug setup\` الأول.`);
      const chunks = buildOpenList(guild.id, state);
      if (!chunks.length) return reply('✅ مفيش بلاغات مفتوحة.');
      for (const chunk of chunks) await reply(chunk);
      return true;
    } catch (error) {
      logger.error(`bug ${sub} failed: ${error?.message}`);
      return reply('❌ حصلت مشكلة، جرب تاني.');
    }
  },
};
