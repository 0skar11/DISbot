import { MessageFlags } from 'discord.js';
import { logger } from '../../../utils/logger.js';
import { SOLVED_BUTTON_ID, solveBatteryDockReport } from '../../../services/batteryDockBugs.js';
import { solveReplyText } from '../../../commands/Utility/bug.js';

// The ✅ Solved button under a #batterydock-bugs report (`bdbug_solved:<number>`). It is looked up by name, so
// it keeps working after a restart. Anyone may press it (owner's request).
export default {
  name: SOLVED_BUTTON_ID,
  async execute(interaction, client, args = []) {
    const reply = (content) => (interaction.deferred || interaction.replied
      ? interaction.editReply({ content, allowedMentions: { parse: [] } })
      : interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } })).catch(() => {});
    const number = Number.parseInt(args[0], 10);
    if (!interaction.guild || !Number.isInteger(number) || number < 1) return reply('❌ الزرار ده مش شغال.');
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const { status } = await solveBatteryDockReport(client, interaction.guild, {
        number, user: interaction.user, member: interaction.member, reportMessage: interaction.message, anyone: true,
      });
      return reply(solveReplyText(status, number));
    } catch (error) {
      logger.error(`bdbug_solved ${number} failed: ${error?.message}`);
      return reply('❌ حصلت مشكلة، جرب تاني.');
    }
  },
};
