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
const MINER_INDEX = require.resolve(path.join(ROOT, 'miner-bot/index.js'));

function loadMinerBot() {
    const bot = createFakeBot('miner');
    installPathfinderMock();
    mockModule('mineflayer', {
        createBot(options) {
            bot.options = options;
            return bot;
        },
    });
    mockModule('./miner-bot/mining', (b) => {
        b.mining = {
            active: false,
            start: mock.fn(async () => {}),
            stop: mock.fn(),
        };
        b.autonomousMiner = b.mining;
    });
    delete require.cache[SHARED_PATH];
    delete require.cache[MINER_INDEX];
    require(MINER_INDEX);
    return bot;
}

test('miner bot connects with miner username and loads mining plugin', () => {
    const bot = loadMinerBot();
    assert.deepEqual(bot.options, {
        host: 'localhost',
        port: 25556,
        username: 'miner',
        auth: 'offline',
        version: '1.21.11',
    });
    assert.ok(bot.mining);
    assert.ok(bot.autonomousMiner);
});

test('!mine start triggers autonomous mining and clears pathfinder goal', async () => {
    const bot = loadMinerBot();
    addPlayer(bot);
    say(bot, 'follow');

    say(bot, '!mine start');
    await flush();

    assert.equal(bot.mining.start.mock.callCount(), 1);
    assert.deepEqual(bot.mining.start.mock.calls[0].arguments, [null]);
    assert.equal(bot.pathfinder.goals.at(-1).goal, null);
});

test('!mine start <ore> triggers mining with specified ore key', async () => {
    const bot = loadMinerBot();
    say(bot, '!mine start diamond');
    await flush();

    assert.equal(bot.mining.start.mock.callCount(), 1);
    assert.deepEqual(bot.mining.start.mock.calls[0].arguments, ['diamond']);

    say(bot, '!mine start ancient debris');
    await flush();

    assert.equal(bot.mining.start.mock.callCount(), 2);
    assert.deepEqual(bot.mining.start.mock.calls[1].arguments, [
        'ancient debris',
    ]);
});

test('!mine stop halts active mining', async () => {
    const bot = loadMinerBot();
    bot.mining.active = true;

    say(bot, '!mine stop');
    await flush();

    assert.equal(bot.mining.stop.mock.callCount(), 1);
    assert.equal(
        bot.mining.stop.mock.calls[0].arguments[0],
        'Manual stop requested via !mine stop.',
    );
});

test('!mine stop reports when mining is not active', async () => {
    const bot = loadMinerBot();
    bot.mining.active = false;

    say(bot, '!mine stop');
    await flush();

    assert.equal(bot.mining.stop.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, [
        '[Miner] Autonomous mining is not currently active.',
    ]);
});

test('!mine start is refused while sleeping or already running', async () => {
    const bot = loadMinerBot();
    bot.isSleeping = true;

    say(bot, '!mine start');
    await flush();

    assert.equal(bot.mining.start.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, ['I cannot mine while sleeping.']);

    bot.isSleeping = false;
    bot.mining.active = true;
    say(bot, '!mine start');
    await flush();

    assert.equal(bot.mining.start.mock.callCount(), 0);
    assert.ok(
        bot.chatMessages.includes(
            '[Miner] Autonomous mining is already running.',
        ),
    );
});

test('shared commands interrupt active mining', async () => {
    const bot = loadMinerBot();
    addPlayer(bot);
    bot.mining.active = true;

    say(bot, 'come');
    await flush();

    assert.equal(bot.mining.stop.mock.callCount(), 1);
    assert.equal(
        bot.mining.stop.mock.calls[0].arguments[0],
        'Interrupted by come',
    );
    assert.deepEqual(bot.chatMessages, ['Coming to Steve.']);
});

test('miner bot ignores lumberjack and tunneler commands', async () => {
    const bot = loadMinerBot();
    bot.mining.active = true;

    say(bot, 'chop');
    say(bot, 'stop chop');
    say(bot, 'dig forward');
    say(bot, 'stop dig forward');
    say(bot, 'clear 0 64 0 1 64 1');
    say(bot, 'stop clear');
    await flush();

    assert.equal(bot.mining.stop.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, []);
});

test('inventory works while mining without interrupting mining', () => {
    const bot = loadMinerBot();
    bot.mining.active = true;
    bot.inventory.slots = [null, { name: 'torch', displayName: 'Torch', count: 12 }];

    say(bot, 'inventory');

    assert.equal(bot.mining.stop.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, ['Inventory: Torch x12']);
});

test('help works while mining without interrupting mining', () => {
    const bot = loadMinerBot();
    bot.mining.active = true;

    say(bot, 'help');

    assert.equal(bot.mining.stop.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, [
        'Commands: come, follow, stop follow, sleep, give, boat, cart, portal, inventory, !mine start, !mine start <ore>, !mine stop, help',
    ]);
});

test('give on miner keeps pickaxes, shovels, torches, beds, axes, and food', async () => {
    const bot = loadMinerBot();
    bot.inventory.slots = [
        null,
        { name: 'diamond_pickaxe', count: 1 },
        { name: 'iron_shovel', count: 1 },
        { name: 'torch', count: 64 },
        { name: 'red_bed', count: 1 },
        { name: 'bread', count: 5 },
        { name: 'ancient_debris', count: 3 },
        { name: 'netherrack', count: 64 },
        { name: 'raw_iron', count: 12 },
    ];

    say(bot, 'give');
    await flush();

    assert.deepEqual(bot.tossed, ['ancient_debris', 'netherrack', 'raw_iron']);
});
