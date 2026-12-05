'use strict';

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
    ROOT,
    mockModule,
    installPathfinderMock,
    createFakeBot,
    say,
    addPlayer,
} = require('./helpers');

const SHARED_PATH = require.resolve(path.join(ROOT, 'shared/index.js'));
const LUMBERJACK_INDEX = require.resolve(
    path.join(ROOT, 'lumberjack-bot/index.js'),
);

function loadLumberjackBot() {
    const bot = createFakeBot('chop');
    installPathfinderMock();
    mockModule('mineflayer', {
        createBot(options) {
            bot.options = options;
            return bot;
        },
    });
    mockModule('./lumberjack-bot/chop', (b) => {
        b.chop = {
            active: false,
            start: mock.fn(async () => {}),
            stop: mock.fn(),
            isValidRadius: (r) => Number.isInteger(r) && r >= 0 && r <= 300,
        };
    });
    delete require.cache[SHARED_PATH];
    delete require.cache[LUMBERJACK_INDEX];
    require(LUMBERJACK_INDEX);
    return bot;
}

test('lumberjack bot connects with chop username and loads chop plugin', () => {
    const bot = loadLumberjackBot();
    assert.deepEqual(bot.options, {
        host: 'localhost',
        port: 25556,
        username: 'chop',
        auth: 'offline',
        version: '1.21.11',
    });
    assert.ok(bot.chop);
});

test('chop starts the chop task and stops following', () => {
    const bot = loadLumberjackBot();
    addPlayer(bot);
    say(bot, 'follow');

    say(bot, 'chop');
    say(bot, 'stop follow');

    assert.equal(bot.chop.start.mock.callCount(), 1);
    assert.equal(bot.pathfinder.goals.at(-1).goal, null);
    assert.deepEqual(bot.chatMessages, ['Following Steve.']);
});

test('chop without a radius uses the default radius', () => {
    const bot = loadLumberjackBot();
    say(bot, 'chop');
    assert.equal(bot.chop.start.mock.callCount(), 1);
    assert.deepEqual(bot.chop.start.mock.calls[0].arguments, [undefined]);
});

test('chop <radius> starts chopping with that radius, including 0 and 300', () => {
    const bot = loadLumberjackBot();
    say(bot, 'chop 50');
    say(bot, '  CHOP   300 ');
    say(bot, 'chop 0');
    // Bot name prefix still works, even though the bot is named "chop".
    say(bot, 'chop chop 25');

    assert.deepEqual(
        bot.chop.start.mock.calls.map((c) => c.arguments),
        [[50], [300], [0], [25]],
    );
    assert.deepEqual(bot.chatMessages, []);
});

test('invalid chop radius reports usage without cancelling other tasks', () => {
    const bot = loadLumberjackBot();
    addPlayer(bot);
    say(bot, 'follow');
    const goalCount = bot.pathfinder.goals.length;

    for (const command of ['chop 301', 'chop -1', 'chop abc', 'chop 5 6', 'chop 2.5', 'chop 99999999999999999999']) {
        say(bot, command);
    }

    // Every invalid radius is forwarded to the plugin as NaN, which rejects it.
    assert.equal(bot.chop.start.mock.callCount(), 6);
    assert.ok(
        bot.chop.start.mock.calls.every((c) => Number.isNaN(c.arguments[0])),
    );
    // Following was not cancelled by the rejected commands.
    assert.equal(bot.pathfinder.goals.length, goalCount);
});

test('chop <radius> is refused while sleeping or already chopping', () => {
    const bot = loadLumberjackBot();
    bot.isSleeping = true;
    say(bot, 'chop 50');
    assert.deepEqual(bot.chatMessages, ['I cannot chop while sleeping.']);

    bot.isSleeping = false;
    bot.chatMessages.length = 0;
    bot.chop.active = true;
    say(bot, 'chop 50');
    assert.deepEqual(bot.chatMessages, [
        'I am busy chopping a tree. Use "stop chop" first.',
    ]);
    assert.equal(bot.chop.start.mock.callCount(), 0);
});

test('chop is refused while sleeping', () => {
    const bot = loadLumberjackBot();
    bot.isSleeping = true;
    say(bot, 'chop');
    assert.deepEqual(bot.chatMessages, ['I cannot chop while sleeping.']);
    assert.equal(bot.chop.start.mock.callCount(), 0);
});

test('other commands are refused while chopping, except stop chop', () => {
    const bot = loadLumberjackBot();
    addPlayer(bot);
    bot.chop.active = true;

    const commands = [
        'come',
        'follow',
        'stop follow',
        'give',
        'sleep',
        'chop',
        'boat',
        'cart',
        'portal',
    ];
    for (const command of commands) {
        say(bot, command);
    }
    say(bot, 'hello');
    say(bot, 'stop chop');

    assert.equal(bot.chatMessages.length, commands.length);
    assert.ok(
        bot.chatMessages.every(
            (m) => m === 'I am busy chopping a tree. Use "stop chop" first.',
        ),
    );
    assert.deepEqual(bot.pathfinder.goals, []);
    assert.equal(bot.chop.stop.mock.callCount(), 1);
});

test('inventory works while chopping without being refused or stopping chop', () => {
    const bot = loadLumberjackBot();
    bot.chop.active = true;
    bot.inventory.slots = [null, { name: 'oak_log', displayName: 'Oak Log', count: 5 }];

    say(bot, 'inventory');

    assert.equal(bot.chop.stop.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, ['Inventory: Oak Log x5']);
});

test('help works while chopping without interrupting chop', () => {
    const bot = loadLumberjackBot();
    bot.chop.active = true;

    say(bot, 'help');

    assert.equal(bot.chop.stop.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, [
        'Commands: come, follow, stop follow, sleep, give, boat, cart, portal, inventory, chop, chop <radius>, stop chop, help',
    ]);
});

test('lumberjack bot ignores miner and tunneler commands', () => {
    const bot = loadLumberjackBot();
    say(bot, '!mine start');
    say(bot, '!mine stop');
    say(bot, 'dig forward');
    say(bot, 'stop dig forward');

    assert.deepEqual(bot.chatMessages, []);
    assert.equal(bot.chop.start.mock.callCount(), 0);
});
