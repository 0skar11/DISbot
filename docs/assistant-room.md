# Assistant room (owners only)

The owners' private AI assistant (GH #332): in a server's assistant room an owner asks in plain Egyptian Arabic, and
the bot explains its commands, reads its status and the server, and prepares administrative actions that only run
after the owner presses ✅. Code: `src/services/gemini/assistantRoomService.js` (the room),
`assistantTools.js` (tools and the ✅ / ❌ confirmation), `assistantKnowledge.js` (what it knows about the bot), shared
with the Gemini room through `geminiEngine.js` (limits, the request, fallback models) and `geminiRooms.js` (which
channel is which room). Config `src/config/geminiRoom.js`, tests `tests/assistantRoom.test.js`.

## Turning it on

- It uses the Gemini room's key and model: **`GEMINI_API_KEY`** (no key = off, one warning in the log),
  `GEMINI_MODEL`, `GEMINI_FALLBACK_MODEL` (see `docs/gemini-room.md`). The key is never sent anywhere but Google's
  header, never logged, never in a prompt, an answer or `/gemini-room status`.
- Zenith's default room is `1574005193706832043`. In any server an owner (`src/config/serverOwners.js`) can use
  `/gemini-room assistant set [channel]`, `/gemini-room assistant off` and `/gemini-room assistant status`; it only
  changes that server. One channel is never both the Gemini room and the assistant room. `/gemini-room status` shows
  both rooms.

## Who is answered

- Only the owners (`isServerOwner` of the message's author, checked in code). Anyone else's message there gets no
  Gemini request and no notice, and goes on to the usual handlers (commands, auto-replies) as in any channel.
- Every owner message is a request: no mention or reply needed. Prefixed commands (`!`, `.`, `-` ...), other bots'
  commands, trust words and `afk` go to the usual handlers instead, as in the Gemini room.
- Answers: short Egyptian Arabic, plain text, a reply that pings nobody (`allowedMentions` none).
- Context: the room's last 8 messages of the last 30 minutes from the owners and the bot only (labelled `owner` /
  `bot`). Member mentions reach Gemini as `member-1`, `member-2`... (no IDs, no names); roles as `@role:Name`,
  channels as `#name`. Nothing from other rooms or servers; nothing is kept after the answer.

## What it knows

The system prompt carries a short hand-written overview of the bot's key features (`FEATURE_OVERVIEW`) and the list of
the commands loaded right now (`client.commands`: name, description, options, category, typed Arabic words), capped at
14,000 characters. Only command metadata goes in; values of secret environment variables and anything shaped like a
token or key are removed anyway (`redactSecrets`).

## Tools

All tools are fixed in code. Every call checks `isServerOwner` of the original message's author again, whatever Gemini
asked for, and looks targets up in that message's own server only. Text in a message (pasted or not) cannot change the
tools, the tier or who is an owner.

Read tools (answer at once, small outputs, at most 40 items per list):

| Tool | What it returns |
| --- | --- |
| `bot_activity_summary` | This server's `/bot-activity` numbers. |
| `bot_status` | Uptime, servers, loaded commands, gateway ping, memory, the AI model in use (never the key), this server's Gemini and assistant rooms. |
| `list_roles` / `role_info` | Name, ID, member count, staff (dangerous) permissions, whether the bot can manage it, whether the assistant may give it and why not. |
| `list_channels` / `channel_info` | Name, ID, type, category; topic, slowmode, locked or hidden for everyone, whether the bot can send there. |
| `member_info` | A member's roles, join and account dates, timeout state, whether the bot can moderate them (no name or ID returned). |
| `mention_everyone_roles` | Roles that still hold Mention Everyone and why (the startup role sync's reasons and `describeMentionEveryoneHolders`). |
| `recent_bot_updates` | The latest posts of the server's `#bot-updates` room (mentions as `member-N`). |

Action tools never act at once. Each checks everything and prepares one pending action; the bot's own code (not
Gemini) shows the preview with ✅ / ❌ under the answer. Only the owner who asked can press (anyone else gets a private
"not for you"); the press checks the owner, the owner's and the bot's Discord permissions, the hierarchy and the target
again from scratch, runs at most once, and the buttons stop after 2 minutes. One action per message.

| Tool | Does | Refuses |
| --- | --- | --- |
| `post_message` | Posts plain text in a text/announcement channel (no pings), logged as `Bot Message Sent`. | Channels the owner or the bot can't send in; other servers' channels. |
| `add_role` / `remove_role` | Gives or takes one role of one member (audit reason "AI assistant, asked by owner ..."), logged as `Role Added` / `Role Removed`. | Roles with any staff permission (Administrator, Manage Server/Roles/Channels/Messages/Nicknames/Webhooks, Ban, Kick, Timeout, Mention Everyone, Audit Log, voice moderation...), managed roles, @everyone, roles at or above the bot's top role or the owner's top role (unless the owner owns the server), owners, the guild owner, bots, members above the owner by the moderation commands' hierarchy rule, a role they already have / don't have; without Manage Roles (owner or bot). |
| `timeout_member` | Times out one member (1 minute to 28 days) through the timeout command's path (`ModerationService.timeoutUser`: case, moderation log, the moderation action log room). | Owners, the guild owner, the owner themselves, bots, members the bot can't moderate, hierarchy violations, more than 28 days; without Moderate Members (owner or bot). |
| `untimeout_member` | Lifts a timeout (`ModerationService.removeTimeoutUser`). | A member who is not timed out, plus the same as above. |
| `lock_channel` / `unlock_channel` | Sets Send Messages for @everyone off / on in a text channel, like `/lock` / `/unlock`, logged as `Channel Locked` / `Channel Unlocked`. | Already locked / not locked, non-text channels; without Manage Channels (owner) or Manage Channels + Manage Permissions (bot) in that channel. |
| `set_slowmode` | Sets a text channel's slowmode (0 to 21600 seconds), logged as `Slowmode Changed`. | The same value, out of range; without Manage Channels (owner or bot). |
| `publish_role_board` | Posts or refreshes the `games` or `friends` reaction-role board (`publishRoleBoard`, as `/publish-board role-boards`), logged as `Role Board Published`. | A board without roles (friends today), a channel the owner can't send in or where the bot lacks the board permissions, no role the bot may hand out. |
| `set_room` | Sets or turns off this server's Gemini room (`chat`) or assistant room (`assistant`). | The same channel as the other room, a channel the bot can't send in, no change. |

Never through the assistant: ban, kick, deleting channels / roles / messages, role permission edits, creating roles or
channels, and anything for many members at once. Asked for those, it answers that they go through the normal commands
(`/ban`, `/kick`, `/purge` ...).

## Limits

The Gemini room's limits, shared with it (`GEMINI_LIMITS`): 5 answers a minute per member, 30 a minute for the whole
bot, 4 at once and one at a time per member, 1500 characters in, 30 seconds per answer, Gemini's safety filters on,
a pause after a 429 / 5xx / timeout / refused key. On top (`ASSISTANT_LIMITS`): at most 3 rounds and 6 tool calls per
owner message, 3,000 characters per read result.

## Checking it live

1. Zenith, room `1574005193706832043`: a member writes there: no answer, and their commands still work.
2. An owner asks "البوت شغال من امتى؟" (bot_status), "ايه الرولات اللي لسه معاها منشن everyone؟", "الأمر تايم بيعمل ايه؟".
3. An owner asks to give a game role to a member: the preview shows the role and member; a member's press gets the
   private refusal; the owner's ✅ gives it once; the roles log names the owner, the moderation log says
   "AI assistant". Ask for a staff role: refused.
4. Timeout a test member for 1m, lock and unlock a test channel, set slowmode, ❌ one preview and let one expire.
5. `/gemini-room assistant status` in another server; set and turn off a room there.
