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
        'Commands: come, follow, stop follow, sleep, give, boat, cart, portal, inventory, chop, stop chop, help',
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
