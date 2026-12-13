import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { SERVER_OWNER_IDS } from '../src/config/serverOwners.js';
import {
  BATTERYDOCK_CHANNEL_NAME, SOLVED_BUTTON_ID, buildOpenList, getBatteryDockState, handleBatteryDockMessage,
  resetBatteryDockCache, setupBatteryDockRoom, solveBatteryDockReport,
} from '../src/services/batteryDockBugs.js';
import { handleBugsReportsMessage } from '../src/services/bugsReportsInbox.js';
import bugCommand from '../src/commands/Utility/bug.js';
import solvedButton from '../src/interactions/buttons/batterydock/bugSolved.js';

const BOT_ID = '100000000000000001';
const OWNER_ID = SERVER_OWNER_IDS[0];
const MEMBER_ID = '200000000000000001';
const SOLVER_ID = '200000000000000002';
const ADMIN_ID = '200000000000000003';
const ROLE_ID = '300000000000000001';
const BATTERY_X = '1581497700942352458';
const OTHER_GUILD = '400000000000000001';
let nextId = 1;
const snowflake = () => `9${String(nextId++).padStart(17, '0')}`;

function fakeDb(store = new Map()) {
  return {
    store,
    isAvailable: () => true,
    get: async (key, fallback = null) => (store.has(key) ? structuredClone(store.get(key)) : fallback),
    set: async (key, value) => { store.set(key, structuredClone(value)); return true; },
  };
}

function fakeChannel(guild, { id = snowflake(), name = BATTERYDOCK_CHANNEL_NAME, type = ChannelType.GuildText, perms = true } = {}) {
  const channel = {
    id, name, type, guild, sent: [], messages: null,
    isThread: () => false,
    permissionsFor: () => ({ has: () => perms }),
    toString: () => `<#${id}>`,
  };
  const byId = new Map();
  channel.messages = { fetch: async (messageId) => byId.get(messageId) || null };
  channel.send = async (payload) => {
    const message = { id: snowflake(), payload, edits: [], channel };
    message.edit = async (next) => { message.edits.push(next); message.payload = next; return message; };
    byId.set(message.id, message);
    channel.sent.push(message);
    return message;
  };
  return channel;
}

function fakeGuild(id, client, { withRoom = false } = {}) {
  const cache = new Map();
  const guild = { id, name: `Guild ${id}`, client, members: { me: { id: BOT_ID } }, created: [] };
  guild.channels = {
    cache,
    fetch: async (channelId) => cache.get(channelId) || null,
    create: async (options) => {
      const channel = fakeChannel(guild, { name: options.name });
      guild.created.push(options);
      cache.set(channel.id, channel);
      return channel;
    },
  };
  if (withRoom) {
    const room = fakeChannel(guild);
    cache.set(room.id, room);
  }
  return guild;
}

function memberMessage(channel, { authorId = MEMBER_ID, content = 'البطارية مش بتشحن', attachments = [], ...rest } = {}) {
  const message = {
    id: snowflake(), guild: channel.guild, channel, content, createdTimestamp: Date.now(),
    author: { id: authorId, bot: false }, attachments: new Map(attachments.map((file, i) => [String(i), file])),
    threads: [], replies: [], ...rest,
  };
  message.startThread = async (options) => {
    const thread = { id: snowflake(), options, sent: [] };
    thread.send = async (payload) => { thread.sent.push(payload); return { id: snowflake() }; };
    message.threads.push(thread);
    return thread;
  };
  message.reply = async (payload) => {
    const posted = await channel.send(payload);
    message.replies.push(posted);
    return posted;
  };
  return message;
}

function member(roleIds = []) {
  return { roles: { cache: new Map(roleIds.map((id) => [id, { id }])) } };
}

async function setup(guildId = BATTERY_X, { store, solverRoleId = ROLE_ID } = {}) {
  const client = { user: { id: BOT_ID }, db: fakeDb(store) };
  const guild = fakeGuild(guildId, client);
  const result = await setupBatteryDockRoom(client, guild, { solverRoleId });
  return { client, guild, room: result.channel, result };
}

function fakeInteraction({ guild, client, userId, roles = [], admin = false, sub, options = {}, message = null }) {
  const replies = [];
  const interaction = {
    id: snowflake(), guild, client, guildId: guild?.id, user: { id: userId }, member: member(roles), message,
    memberPermissions: { has: (flag) => admin && flag === PermissionFlagsBits.Administrator },
    deferred: false, replied: false, replies,
    isRepliable: () => true,
    options: {
      getSubcommand: () => sub,
      getRole: (name) => options[name] || null,
      getInteger: (name) => options[name] ?? null,
      getString: (name) => options[name] ?? null,
    },
    deferReply: async () => { interaction.deferred = true; },
    reply: async (payload) => { interaction.replied = true; replies.push(payload); },
    editReply: async (payload) => { interaction.replied = true; replies.push(payload); },
    followUp: async (payload) => { replies.push(payload); },
  };
  return interaction;
}

beforeEach(() => resetBatteryDockCache());

describe('batterydock-bugs room', () => {
  test('setup makes the room once and reuses an existing one by name', async () => {
    const { client, guild, room, result } = await setup();
    assert.equal(result.created, true);
    assert.equal(room.name, BATTERYDOCK_CHANNEL_NAME);
    assert.equal(guild.created.length, 1);
    assert.equal(room.sent.length, 1, 'posts the guide');
    const again = await setupBatteryDockRoom(client, guild, {});
    assert.equal(again.created, false);
    assert.equal(again.channel.id, room.id);
    assert.equal(again.solverRoleId, ROLE_ID, 'keeps the solver role when not given');
    assert.equal(room.sent.length, 1, 'edits the guide instead of posting it twice');
    assert.equal(room.sent[0].edits.length, 1);

    const client2 = { user: { id: BOT_ID }, db: fakeDb() };
    const other = fakeGuild(OTHER_GUILD, client2, { withRoom: true });
    const found = await setupBatteryDockRoom(client2, other, {});
    assert.equal(found.created, false);
    assert.equal(other.created.length, 0);
  });

  test('member messages become numbered reports with a thread; bots, webhooks, system and threads are ignored', async () => {
    const { client, room } = await setup();
    const first = memberMessage(room, { attachments: [{ url: 'https://cdn.example/a.png', name: 'a.png' }] });
    assert.equal(await handleBatteryDockMessage(first, client), true);
    assert.equal(first.threads.length, 1);
    assert.equal(first.threads[0].options.name, 'بلاغ #1');
    assert.equal(first.replies.length, 1);
    const reportPayload = first.replies[0].payload;
    assert.match(reportPayload.content, /بلاغ #1\*\* — 🟠 مفتوح/);
    assert.deepEqual(reportPayload.allowedMentions, { parse: [] });
    assert.equal(reportPayload.components[0].toJSON().components[0].custom_id, `${SOLVED_BUTTON_ID}:1`);

    for (const ignored of [
      memberMessage(room, { author: { id: '500000000000000001', bot: true } }),
      memberMessage(room, { webhookId: '600000000000000001' }),
      memberMessage(room, { system: true }),
      memberMessage(room, { content: '   ' }),
    ]) {
      assert.equal(await handleBatteryDockMessage(ignored, client), true);
      assert.equal(ignored.threads.length + ignored.replies.length, 0);
    }
    const inThread = memberMessage({ ...room, id: snowflake(), isThread: () => true });
    assert.equal(await handleBatteryDockMessage(inThread, client), false);
    const elsewhere = memberMessage(fakeChannel(room.guild, { name: 'general' }));
    assert.equal(await handleBatteryDockMessage(elsewhere, client), false);

    const second = memberMessage(room);
    await handleBatteryDockMessage(second, client);
    const state = await getBatteryDockState(client, BATTERY_X);
    assert.equal(state.counter, 2);
    assert.equal(state.reports[1].status, 'open');
    assert.equal(state.reports[1].attachments, 1);
    assert.equal(state.reports[1].threadId, first.threads[0].id);
    assert.equal(state.reports[1].reportMessageId, first.replies[0].id);
  });

  test('numbering is unique under concurrency, per server, and survives a restart', async () => {
    const store = new Map();
    const { client, room } = await setup(BATTERY_X, { store });
    await Promise.all(Array.from({ length: 6 }, () => handleBatteryDockMessage(memberMessage(room), client)));
    const numbers = Object.keys((await getBatteryDockState(client, BATTERY_X)).reports).map(Number).sort((a, b) => a - b);
    assert.deepEqual(numbers, [1, 2, 3, 4, 5, 6]);

    // A restart: the in-memory cache is gone, the database stays.
    resetBatteryDockCache();
    const restarted = { user: { id: BOT_ID }, db: fakeDb(store) };
    const after = memberMessage(room);
    await handleBatteryDockMessage(after, restarted);
    assert.equal(after.threads[0].options.name, 'بلاغ #7');

    // A second server counts from 1 on its own.
    const other = await setup(OTHER_GUILD, { store });
    const otherMessage = memberMessage(other.room);
    await handleBatteryDockMessage(otherMessage, other.client);
    assert.equal(otherMessage.threads[0].options.name, 'بلاغ #1');
  });

  test('the room is not the #bugs-reports GitHub flow', async () => {
    const { client, room } = await setup(BATTERY_X);
    const message = memberMessage(room);
    assert.equal(await handleBugsReportsMessage(message, client), false);
  });

  test('solving: only owners and the chosen role, idempotent, mentions only the reporter', async () => {
    const { client, guild, room } = await setup();
    const message = memberMessage(room);
    await handleBatteryDockMessage(message, client);
    const report = message.replies[0];

    const denied = await solveBatteryDockReport(client, guild, { number: 1, user: { id: MEMBER_ID }, member: member() });
    assert.equal(denied.status, 'forbidden');

    const results = await Promise.all([
      solveBatteryDockReport(client, guild, { number: 1, user: { id: SOLVER_ID }, member: member([ROLE_ID]), note: 'اتصلحت @everyone' }),
      solveBatteryDockReport(client, guild, { number: 1, user: { id: OWNER_ID }, member: member() }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['already', 'solved']);
    const notices = room.sent.filter((sent) => /المشكلة #1 اتحلت/.test(sent.payload.content || ''));
    assert.equal(notices.length, 1, 'one notice only');
    assert.match(notices[0].payload.content, /^✅ المشكلة #1 اتحلت <@200000000000000001>\n📝 اتصلحت @everyone$/);
    assert.deepEqual(notices[0].payload.allowedMentions, { parse: [], users: [MEMBER_ID] });
    assert.equal(report.edits.length, 1);
    assert.match(report.edits[0].content, /✅ اتحل/);
    assert.equal(report.edits[0].components[0].toJSON().components[0].disabled, true);
    assert.equal((await solveBatteryDockReport(client, guild, { number: 9, user: { id: OWNER_ID } })).status, 'missing');
    assert.equal((await getBatteryDockState(client, BATTERY_X)).reports[1].status, 'solved');
  });

  test('the Solved button works after a restart and re-checks who presses it', async () => {
    const store = new Map();
    const { guild, room, client } = await setup(OTHER_GUILD, { store });
    const message = memberMessage(room);
    await handleBatteryDockMessage(message, client);
    resetBatteryDockCache();
    const restarted = { user: { id: BOT_ID }, db: fakeDb(store) };

    const outsider = fakeInteraction({ guild, client: restarted, userId: MEMBER_ID, message: message.replies[0] });
    await solvedButton.execute(outsider, restarted, ['1']);
    assert.match(outsider.replies[0].content, /للأدمن والأونر والرول/);
    assert.equal((await getBatteryDockState(restarted, OTHER_GUILD)).reports[1].status, 'open');

    const solver = fakeInteraction({ guild, client: restarted, userId: SOLVER_ID, roles: [ROLE_ID], message: message.replies[0] });
    await solvedButton.execute(solver, restarted, ['1']);
    assert.match(solver.replies.at(-1).content, /بلاغ #1 اتقفل/);
    const again = fakeInteraction({ guild, client: restarted, userId: OWNER_ID, message: message.replies[0] });
    await solvedButton.execute(again, restarted, ['1']);
    assert.match(again.replies.at(-1).content, /متقفل من قبل/);
  });

  test('/bug setup needs Administrator; /bug solved and /bug list work in any server', async () => {
    const client = { user: { id: BOT_ID }, db: fakeDb() };
    const guild = fakeGuild(OTHER_GUILD, client);
    const notAdmin = fakeInteraction({ guild, client, userId: MEMBER_ID, sub: 'setup' });
    await bugCommand.execute(notAdmin, null, client);
    assert.match(notAdmin.replies[0].content, /للأدمن/);
    assert.equal(guild.created.length, 0);

    const admin = fakeInteraction({ guild, client, userId: ADMIN_ID, admin: true, sub: 'setup', options: { solver_role: { id: ROLE_ID } } });
    await bugCommand.execute(admin, null, client);
    assert.match(admin.replies.at(-1).content, /اتعملت/);
    const room = [...guild.channels.cache.values()][0];

    for (let i = 0; i < 3; i += 1) await handleBatteryDockMessage(memberMessage(room, { content: `مشكلة ${i} ${'x'.repeat(200)}` }), client);

    const listDenied = fakeInteraction({ guild, client, userId: MEMBER_ID, sub: 'list' });
    await bugCommand.execute(listDenied, null, client);
    assert.match(listDenied.replies[0].content, /للأدمن/);

    const solve = fakeInteraction({ guild, client, userId: SOLVER_ID, roles: [ROLE_ID], sub: 'solved', options: { number: 2, note: 'تمام' } });
    await bugCommand.execute(solve, null, client);
    assert.match(solve.replies.at(-1).content, /بلاغ #2 اتقفل/);

    const list = fakeInteraction({ guild, client, userId: OWNER_ID, sub: 'list' });
    await bugCommand.execute(list, null, client);
    const text = list.replies.map((reply) => reply.content).join('\n');
    assert.match(text, /#1\*\*/);
    assert.match(text, /#3\*\*/);
    assert.doesNotMatch(text, /#2\*\*/);
    assert.ok(list.replies.every((reply) => reply.allowedMentions?.parse?.length === 0));
  });

  test('a long open list is split into message-sized chunks', () => {
    const reports = {};
    for (let n = 1; n <= 60; n += 1) {
      reports[n] = { number: n, reporterId: MEMBER_ID, channelId: '1', sourceMessageId: '2', status: 'open', preview: 'y'.repeat(80) };
    }
    const chunks = buildOpenList(BATTERY_X, { reports });
    assert.ok(chunks.length > 1);
    assert.ok(chunks.every((chunk) => chunk.length <= 2000));
    assert.equal(chunks.join('\n').match(/• \*\*#/g).length, 60);
  });
});
