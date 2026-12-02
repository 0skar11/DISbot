// assistantKnowledge.js — what the owners' assistant knows about the bot (GH #332, docs/assistant-room.md): a short
// hand-written overview of the key features and how the owner uses them, then the commands the bot has loaded right
// now (client.commands: name, description, options, category, typed Arabic words), built at runtime and capped in
// size. Only command metadata goes in: no configuration, environment variables, keys or tokens, and any value that
// looks like a secret is taken out anyway (redactSecrets).

import { commandAliases } from '../../config/commands/commandAliases.js';
import { ASSISTANT_LIMITS } from '../../config/geminiRoom.js';

/** The bot's key features in a few lines, and how the owner uses them. */
export const FEATURE_OVERVIEW = Object.freeze([
  'The bot works in every server it is in. Owners (a fixed list in the bot\'s code) have owner-only commands in every server.',
  'Commands: slash commands (/name) or typed with the prefix ({prefix}name). Many also work typed without the prefix as the first word, and with Arabic words (below). Replying to a member\'s message makes that member the target (for example a reply with: تايم 10m سبام).',
  'Moderation: /ban, /kick, /timeout, /untimeout, /warn, /warnings, /clear, /purge, /lock, /unlock, /say, /dm, /cases, /massban, /masskick. Typed: بان، طرد، تايم @member 10m reason، انتايم، وارن، قفل، فتح، مسح، قل. Roles: ر / رول @member role-name to give, ب / شيل @member role-name to take. The member who runs a command must outrank the target (owners may act on anyone but other owners). Bans, timeouts and warns are posted in the server\'s moderation log room; the moderator\'s proof sent there is merged into the log.',
  'Protection: chat filter for insults and banned words (owners and trusted staff are exempt; the owner command automod shows its lists), anti-spam timeouts, the @everyone / @here guard, the foreign invite link guard, the danger list (خطر @member), anti-raid / anti-nuke with Trust (تراست @member / انتراست, owners and trust managers), hard bans. On every start the bot takes Mention Everyone off staff roles (the trusted roles keep it) and Administrator off roles below the top ones.',
  '#bot-updates (staff only, every server): boot status, the startup role sync, mass DMs, automatic moderation summaries and an activity summary every 6 hours. /bot-activity shows the numbers.',
  'Boards: /publish-board posts the owner boards, for example role-boards (emoji reaction-role boards: games, friends); running it again edits the same message.',
  'Gemini rooms: /gemini-room set|off|status sets the Gemini chat room of a server (the bot answers there when mentioned or replied to); /gemini-room assistant set|off|status sets this owners-only assistant room.',
  'Other features: tickets, leveling and XP (rank, leaderboard, level roles, voice XP), welcome messages, birthdays, giveaways, verification, join-to-create voice rooms, server stats, reaction roles, AFK, the counting game, staff bug reports in #bugs-reports (they become GitHub issues). The CC economy and the guide live in the CC bot now; most games live in the games bot.',
  'In this assistant room the assistant can explain all this, read the bot status and this server\'s roles, channels and members, and prepare an action (post a message, give or take a safe role, timeout or untimeout, lock or unlock a channel, slowmode, publish a role board, set the Gemini or assistant room) that runs only after the owner presses ✅.',
]);

const SUBCOMMAND = 1;
const SUBCOMMAND_GROUP = 2;
const LINE_MAX = 260;
const CACHE_MS = 10 * 60_000;

const clipLine = (text) => (text.length > LINE_MAX ? `${text.slice(0, LINE_MAX - 1)}…` : text);

/** Typed Arabic words of each command (`تايم` -> timeout), from commandAliases. */
function arabicWordsByCommand() {
  const words = new Map();
  for (const [word, name] of Object.entries(commandAliases)) {
    if (!/\p{Script=Arabic}/u.test(word)) continue;
    const list = words.get(name) || [];
    if (list.length < 3) list.push(word);
    words.set(name, list);
  }
  return words;
}

const optionName = (option) => `${option.name}${option.required ? '*' : ''}`;

/** `set [channel] | off | assistant (set [channel] | off)` for subcommands, else `target*, duration, reason`. */
function optionsText(options = []) {
  const subs = options.filter((option) => option.type === SUBCOMMAND || option.type === SUBCOMMAND_GROUP);
  if (!subs.length) return options.length ? options.map(optionName).join(', ') : '';
  return subs.map((sub) => {
    if (sub.type === SUBCOMMAND_GROUP) return `${sub.name} (${optionsText(sub.options || [])})`;
    const inner = (sub.options || []).map(optionName).join(', ');
    return inner ? `${sub.name} [${inner}]` : sub.name;
  }).join(' | ');
}

function commandJson(command) {
  try {
    return command?.data?.toJSON ? command.data.toJSON() : command?.data || null;
  } catch {
    return null;
  }
}

/** One line per loaded command, sorted by category then name. */
export function commandLines(commands) {
  const arabic = arabicWordsByCommand();
  const lines = [];
  for (const command of commands?.values?.() ?? []) {
    const json = commandJson(command);
    const name = String(json?.name ?? '').trim();
    if (!name) continue;
    const category = String(command.category ?? '').trim();
    const description = String(json.description ?? '').replace(/\s+/gu, ' ').trim();
    const options = optionsText(Array.isArray(json.options) ? json.options : []);
    const words = arabic.get(name);
    const typed = command.slashOnly ? ' (slash only)' : (words?.length ? ` (typed: ${words.join('، ')})` : '');
    lines.push({
      category,
      name,
      text: clipLine(`/${name}${category ? ` [${category}]` : ''}: ${description || '-'}${options ? ` | ${options}` : ''}${typed}`),
    });
  }
  return lines
    .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name))
    .map((line) => line.text);
}

const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASS|DATABASE_URL|WEBHOOK|DSN|CREDENTIAL)/iu;
// A Discord bot token, a Google API key and a bearer-style long secret.
const SECRET_SHAPES = [
  /[A-Za-z\d_-]{23,28}\.[A-Za-z\d_-]{6,7}\.[A-Za-z\d_-]{27,40}/gu,
  /AIza[\dA-Za-z_-]{35}/gu,
  /\b(?:sk|pk|ghp|gho|github_pat)_[A-Za-z\d_]{16,}\b/gu,
];

/** `text` without the values of secret environment variables and without anything shaped like a token or key. */
export function redactSecrets(text, env = process.env) {
  let clean = String(text ?? '');
  for (const [name, value] of Object.entries(env || {})) {
    const secret = String(value ?? '').trim();
    if (secret.length >= 8 && SECRET_NAME.test(name)) clean = clean.split(secret).join('[hidden]');
  }
  for (const shape of SECRET_SHAPES) clean = clean.replace(shape, '[hidden]');
  return clean;
}

const knowledgeCaches = new WeakMap();

/**
 * The knowledge part of the assistant's system prompt: the overview, then the loaded commands, at most
 * `maxChars` characters (the rest of the commands are counted, not listed). Cached for a few minutes per client.
 */
export function buildAssistantKnowledge(client, { prefix = '!', env = process.env, maxChars = ASSISTANT_LIMITS.knowledgeMaxChars } = {}) {
  const commands = client?.commands;
  const cacheKey = client && typeof client === 'object' ? client : null;
  const cached = cacheKey ? knowledgeCaches.get(cacheKey) : null;
  const size = commands?.size ?? 0;
  if (cached && cached.prefix === prefix && cached.size === size && cached.commands === commands && cached.env === env
    && cached.maxChars === maxChars && Date.now() - cached.at < CACHE_MS) return cached.text;

  const overview = FEATURE_OVERVIEW.map((line) => `- ${line.replaceAll('{prefix}', prefix)}`);
  const parts = ['Features:', ...overview, '', `Loaded commands (${size}); * = required option:`];
  let used = parts.join('\n').length;
  const lines = commandLines(commands);
  let listed = 0;
  for (const line of lines) {
    if (used + line.length + 1 > maxChars - 80) break;
    parts.push(line);
    used += line.length + 1;
    listed += 1;
  }
  if (listed < lines.length) parts.push(`(${lines.length - listed} more commands are not listed here.)`);
  const text = redactSecrets(parts.join('\n'), env).slice(0, maxChars);
  if (cacheKey) knowledgeCaches.set(cacheKey, { text, prefix, size, commands, env, maxChars, at: Date.now() });
  return text;
}
