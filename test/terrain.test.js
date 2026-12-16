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
    flush,
} = require('./helpers');

const SHARED_PATH = require.resolve(path.join(ROOT, 'shared/index.js'));
const TERRAIN_INDEX = require.resolve(path.join(ROOT, 'terrain-bot/index.js'));

function loadTerrainBot() {
    const bot = createFakeBot('terrain');
    installPathfinderMock();
    mockModule('mineflayer', {
        createBot(options) {
            bot.options = options;
            return bot;
        },
    });
    mockModule('./terrain-bot/digForward', (b) => {
        b.digForward = {
            active: false,
            start: mock.fn(async () => {}),
            stop: mock.fn(),
        };
    });
    mockModule('./terrain-bot/worldEdit', (b) => {
        b.worldEdit = {
            active: false,
            start: mock.fn(async () => {}),
            stop: mock.fn(),
        };
    });
    delete require.cache[SHARED_PATH];
    delete require.cache[TERRAIN_INDEX];
    require(TERRAIN_INDEX);
    return bot;
}

test('terrain bot connects to localhost:25556 with terrain username and loads plugins', () => {
    const bot = loadTerrainBot();
    assert.deepEqual(bot.options, {
        host: 'localhost',
        port: 25556,
        username: 'terrain',
        auth: 'offline',
        version: '1.21.11',
    });
    assert.ok(bot.digForward);
    assert.ok(bot.worldEdit);
});

test('dig forward restarts the dig task and refuses while sleeping', () => {
    const bot = loadTerrainBot();
    say(bot, 'dig forward');
    assert.deepEqual(bot.digForward.stop.mock.calls[0].arguments, [false]);
    assert.equal(bot.digForward.start.mock.callCount(), 1);
    assert.deepEqual(bot.digForward.start.mock.calls[0].arguments, []);
    assert.equal(bot.pathfinder.goals.at(-1).goal, null);

    bot.isSleeping = true;
    say(bot, 'dig forward');
    assert.deepEqual(bot.chatMessages, ['I cannot dig while sleeping.']);
    assert.equal(bot.digForward.start.mock.callCount(), 1);
});

test('dig forward parses custom height, width, and distance and rejects invalid arguments without interrupting active digging', () => {
    const bot = loadTerrainBot();
    say(bot, '  DIG   FORWARD   2   3   15  ');
    assert.equal(bot.digForward.start.mock.callCount(), 1);
    assert.deepEqual(bot.digForward.start.mock.calls[0].arguments, [2, 3, 15]);

    say(bot, 'dig forward 6 7 1');
    assert.equal(bot.digForward.start.mock.callCount(), 2);
    assert.deepEqual(bot.digForward.start.mock.calls[1].arguments, [6, 7, 1]);

    // Invalid arguments must not start a new task or stop an active one.
    bot.digForward.active = true;
    const stopCallsBefore = bot.digForward.stop.mock.callCount();
    const invalid = [
        'dig forward 3',
        'dig forward 3 10',
        'dig forward 3 3 10 5',
        'dig forward 0 3 5',
        'dig forward 7 3 5',
        'dig forward 3 0 5',
        'dig forward 3 8 5',
        'dig forward 3 3 0',
        'dig forward -2 3 5',
        'dig forward 2.5 3 5',
        'dig forward two three ten',
    ];
    for (const cmd of invalid) {
        say(bot, cmd);
    }

    assert.equal(bot.digForward.start.mock.callCount(), 2);
    assert.equal(bot.digForward.stop.mock.callCount(), stopCallsBefore);
    assert.equal(bot.chatMessages.length, invalid.length);
    assert.ok(
        bot.chatMessages.every(
            (m) =>
                m ===
                'Usage: dig forward [<height> <width> <distance>] (positive integers, height 1-6, width 1-7).',
        ),
    );

    bot.chatMessages.length = 0;
    bot.isSleeping = true;
    say(bot, 'dig forward 2 3 5');
    assert.deepEqual(bot.chatMessages, ['I cannot dig while sleeping.']);
    assert.equal(bot.digForward.start.mock.callCount(), 2);
});

test('stop dig forward and any other shared command stop digging', () => {
    const bot = loadTerrainBot();
    addPlayer(bot);

    say(bot, 'stop dig forward');
    assert.deepEqual(bot.digForward.stop.mock.calls[0].arguments, []);

    bot.digForward.active = true;
    say(bot, 'come');
    assert.equal(bot.digForward.stop.mock.callCount(), 2);
    assert.deepEqual(bot.chatMessages, ['Coming to Steve.']);
});

test('clear parses integer coordinates, stops digForward, and starts worldEdit', async () => {
    const bot = loadTerrainBot();
    bot.digForward.active = true;

    say(bot, '  CLEAR  -10   64  5   10  70  -5  ');
    await flush();

    assert.equal(bot.digForward.stop.mock.callCount(), 1);
    assert.equal(bot.worldEdit.start.mock.callCount(), 1);
    assert.deepEqual(bot.worldEdit.start.mock.calls[0].arguments, [
        -10,
        64,
        5,
        10,
        70,
        -5,
    ]);
});

test('clear rejects invalid arguments and sleeping state', async () => {
    const bot = loadTerrainBot();
    say(bot, 'clear 1 2 3');
    say(bot, 'clear 1 2.5 3 4 5 6');
    await flush();

    assert.equal(bot.worldEdit.start.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, [
        'Usage: clear <x1> <y1> <z1> <x2> <y2> <z2> (integers in x y z order).',
        'Usage: clear <x1> <y1> <z1> <x2> <y2> <z2> (integers in x y z order).',
    ]);

    bot.chatMessages.length = 0;
    bot.isSleeping = true;
    say(bot, 'clear 0 64 0 1 64 1');
    await flush();
    assert.deepEqual(bot.chatMessages, [
        'I cannot clear a region while sleeping.',
    ]);
});

test('other commands are refused while clearing, except stop clear and help', () => {
    const bot = loadTerrainBot();
    addPlayer(bot);
    bot.worldEdit.active = true;

    const refused = [
        'come',
        'follow',
        'stop follow',
        'give',
        'sleep',
        'boat',
        'cart',
        'portal',
        'dig forward',
        'dig forward 2 3 5',
        'stop dig forward',
        'clear 0 64 0 1 64 1',
    ];
    for (const command of refused) {
        say(bot, command);
    }
    say(bot, 'hello');

    assert.equal(bot.chatMessages.length, refused.length);
    assert.ok(
        bot.chatMessages.every(
            (m) => m === 'I am busy clearing a region. Use "stop clear" first.',
        ),
    );

    bot.chatMessages.length = 0;
    say(bot, 'help');
    assert.equal(bot.worldEdit.stop.mock.callCount(), 0);
    assert.match(bot.chatMessages[0], /^Commands: /);
    assert.ok(bot.chatMessages.join(' ').includes('clear <x1> <y1> <z1> <x2> <y2> <z2>'));

    say(bot, 'stop clear');
    assert.equal(bot.worldEdit.stop.mock.callCount(), 1);
});

test('inventory works while clearing or digging without interrupting either', () => {
    const bot = loadTerrainBot();
    bot.inventory.slots = [null, { name: 'dirt', displayName: 'Dirt', count: 7 }];

    bot.worldEdit.active = true;
    bot.digForward.active = true;
    say(bot, 'inventory');

    assert.equal(bot.worldEdit.stop.mock.callCount(), 0);
    assert.equal(bot.digForward.stop.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, ['Inventory: Dirt x7']);
});

test('terrain bot ignores lumberjack and miner commands', () => {
    const bot = loadTerrainBot();
    bot.digForward.active = true;

    say(bot, 'chop');
    say(bot, 'stop chop');
    say(bot, '!mine start');
    say(bot, '!mine stop');

    assert.equal(bot.digForward.stop.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, []);
});
