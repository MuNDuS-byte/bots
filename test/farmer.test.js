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
const FARMER_INDEX = require.resolve(path.join(ROOT, 'farmer-bot/index.js'));
const REAL_FARMING = require('../farmer-bot/farming');

function loadFarmerBot({ homeSet = false } = {}) {
    const bot = createFakeBot('farmer');
    bot.registry.foodsByName = {
        bread: {},
        cooked_beef: {},
        carrot: {},
        potato: {},
        beetroot: {},
        poisonous_potato: {},
    };
    bot.tossedPartial = [];
    bot.toss = mock.fn(async (type, metadata, count) => {
        bot.tossedPartial.push({ type, metadata, count });
    });

    let hasHomeState = homeSet;

    installPathfinderMock();
    mockModule('mineflayer', {
        createBot(options) {
            bot.options = options;
            return bot;
        },
    });

    const fakePlugin = (b) => {
        b.farming = {
            active: false,
            currentTask: null,
            hasHome: () => hasHomeState,
            setHomeState(val) {
                hasHomeState = val;
            },
            setHome: mock.fn(() => {
                hasHomeState = true;
                b.chat('Home set to (0, 64, 0).');
                return true;
            }),
            startFarm: mock.fn(async () => {}),
            harvest: mock.fn(async () => {}),
            plant: mock.fn(async () => {}),
            breed: mock.fn(async () => {}),
            shear: mock.fn(async () => {}),
            deposit: mock.fn(async () => {}),
            stop: mock.fn(async () => {}),
        };
    };
    Object.assign(fakePlugin, {
        DEFAULT_HARVEST_RADIUS: REAL_FARMING.DEFAULT_HARVEST_RADIUS,
        FARM_SEARCH_MAX_DISTANCE: REAL_FARMING.FARM_SEARCH_MAX_DISTANCE,
        HOME_NOT_SET_MESSAGE: REAL_FARMING.HOME_NOT_SET_MESSAGE,
        DROPPABLE_CROP_FOODS: REAL_FARMING.DROPPABLE_CROP_FOODS,
        shouldKeepFarmerItem: REAL_FARMING.shouldKeepFarmerItem,
    });

    mockModule('./farmer-bot/farming', fakePlugin);
    delete require.cache[SHARED_PATH];
    delete require.cache[FARMER_INDEX];
    require(FARMER_INDEX);
    return bot;
}

test('farmer bot connects to localhost:25556 with farmer username and loads farming plugin', () => {
    const bot = loadFarmerBot();
    assert.deepEqual(bot.options, {
        host: 'localhost',
        port: 25556,
        username: 'farmer',
        auth: 'offline',
        version: '1.21.11',
    });
    assert.ok(bot.farming);
});

test('blocks all farmer commands except breed, sethome, and stop farm when home is not set', async () => {
    const bot = loadFarmerBot({ homeSet: false });

    const blocked = [
        'farm',
        'harvest',
        'harvest 20',
        'plant',
        'plant wheat',
        'shear',
        'deposit',
    ];
    for (const cmd of blocked) {
        say(bot, cmd);
    }
    await flush();

    assert.equal(bot.chatMessages.length, blocked.length);
    assert.ok(
        bot.chatMessages.every(
            (m) => m === 'Home is not set. Use "sethome" first.',
        ),
    );
    assert.equal(bot.farming.startFarm.mock.callCount(), 0);
    assert.equal(bot.farming.harvest.mock.callCount(), 0);
    assert.equal(bot.farming.plant.mock.callCount(), 0);
    assert.equal(bot.farming.shear.mock.callCount(), 0);
    assert.equal(bot.farming.deposit.mock.callCount(), 0);

    // breed works without home
    bot.chatMessages.length = 0;
    say(bot, 'breed');
    say(bot, 'breed cow');
    await flush();
    assert.equal(bot.farming.breed.mock.callCount(), 2);
    assert.deepEqual(bot.farming.breed.mock.calls[0].arguments, [null]);
    assert.deepEqual(bot.farming.breed.mock.calls[1].arguments, ['cow']);

    // shared commands and sethome work without home
    addPlayer(bot);
    say(bot, 'come');
    assert.deepEqual(bot.chatMessages, ['Coming to Steve.']);

    say(bot, 'sethome');
    assert.equal(bot.farming.setHome.mock.callCount(), 1);
});

test('dispatches all farmer commands with normalization, prefix support, and argument validation', async () => {
    const bot = loadFarmerBot({ homeSet: true });

    say(bot, '  FARMER   FARM  ');
    say(bot, 'harvest');
    say(bot, '  HARVEST   48  ');
    say(bot, 'plant');
    say(bot, 'farmer plant carrot');
    say(bot, 'breed pig');
    say(bot, 'shear');
    say(bot, 'deposit');
    say(bot, 'stop farm');
    await flush();

    assert.equal(bot.farming.startFarm.mock.callCount(), 1);
    assert.equal(bot.farming.harvest.mock.callCount(), 2);
    assert.deepEqual(bot.farming.harvest.mock.calls[0].arguments, [32]);
    assert.deepEqual(bot.farming.harvest.mock.calls[1].arguments, [48]);
    assert.equal(bot.farming.plant.mock.callCount(), 2);
    assert.deepEqual(bot.farming.plant.mock.calls[0].arguments, [null]);
    assert.deepEqual(bot.farming.plant.mock.calls[1].arguments, ['carrot']);
    assert.equal(bot.farming.breed.mock.callCount(), 1);
    assert.deepEqual(bot.farming.breed.mock.calls[0].arguments, ['pig']);
    assert.equal(bot.farming.shear.mock.callCount(), 1);
    assert.equal(bot.farming.deposit.mock.callCount(), 1);
    assert.equal(bot.farming.stop.mock.callCount(), 1);

    // Invalid arguments
    bot.chatMessages.length = 0;
    say(bot, 'harvest 0');
    say(bot, 'harvest 300');
    say(bot, 'harvest abc');
    say(bot, 'plant wheat extra');
    say(bot, 'breed cow sheep');
    await flush();

    assert.deepEqual(bot.chatMessages, [
        'Usage: harvest [radius] (integer from 1 to 256).',
        'Usage: harvest [radius] (integer from 1 to 256).',
        'Usage: harvest [radius] (integer from 1 to 256).',
        'Usage: plant [wheat|carrot|potato|beetroot]',
        'Usage: breed [cow|sheep|pig|chicken]',
    ]);
});

test('refuses farming commands while sleeping', async () => {
    const bot = loadFarmerBot({ homeSet: true });
    bot.isSleeping = true;

    for (const cmd of [
        'farm',
        'harvest',
        'plant',
        'breed',
        'shear',
        'deposit',
    ]) {
        say(bot, cmd);
    }
    await flush();

    assert.deepEqual(bot.chatMessages, [
        'I cannot farm while sleeping.',
        'I cannot harvest while sleeping.',
        'I cannot plant while sleeping.',
        'I cannot breed animals while sleeping.',
        'I cannot shear sheep while sleeping.',
        'I cannot deposit items while sleeping.',
    ]);
});

test('enforces busy state while farming, allows help/inventory/stop farm, and lets deposit interrupt active work', async () => {
    const bot = loadFarmerBot({ homeSet: true });
    addPlayer(bot);
    bot.farming.active = true;
    bot.farming.currentTask = 'farm';
    bot.inventory.slots = [
        null,
        { name: 'diamond_hoe', displayName: 'Diamond Hoe', count: 1 },
    ];

    const refused = [
        'come',
        'follow',
        'give',
        'sleep',
        'boat',
        'cart',
        'portal',
        'sethome',
        'farm',
        'harvest',
        'plant',
        'breed',
        'shear',
    ];
    for (const cmd of refused) {
        say(bot, cmd);
    }
    assert.equal(bot.chatMessages.length, refused.length);
    assert.ok(
        bot.chatMessages.every((m) => m === 'I am busy. Use "stop farm" first.'),
    );

    // help and inventory work without interrupting
    bot.chatMessages.length = 0;
    say(bot, 'help');
    say(bot, 'inventory');
    assert.equal(bot.farming.stop.mock.callCount(), 0);
    assert.match(bot.chatMessages[0], /^Commands: /);
    assert.ok(bot.chatMessages.at(-1).includes('Inventory: Diamond Hoe x1'));

    // deposit interrupts active farm task
    bot.chatMessages.length = 0;
    say(bot, 'deposit');
    await flush();
    assert.equal(bot.farming.deposit.mock.callCount(), 1);

    // duplicate deposit while already depositing is refused
    bot.farming.currentTask = 'deposit';
    say(bot, 'deposit');
    assert.deepEqual(bot.chatMessages, ['I am already depositing items.']);

    // stop farm cancels task
    say(bot, 'stop farm');
    assert.equal(bot.farming.stop.mock.callCount(), 1);
});

test('give keeps hoes, shears, beds, regular food, and 16-item reserves while tossing excess harvest and seeds', async () => {
    const bot = loadFarmerBot({ homeSet: true });
    bot.inventory.slots = [
        null,
        { name: 'diamond_hoe', type: 940, count: 1 },
        { name: 'shears', type: 1105, count: 1 },
        { name: 'iron_axe', type: 900, count: 1 },
        { name: 'white_bed', type: 800, count: 1 },
        { name: 'bread', type: 950, count: 8 },
        { name: 'wheat', type: 952, count: 40 }, // keep 16 -> toss 24
        { name: 'wheat', type: 952, count: 10 }, // toss stack (10)
        { name: 'carrot', type: 1227, count: 20 }, // keep 16 -> toss 4
        { name: 'potato', type: 1228, count: 12 }, // keep all 12
        { name: 'wheat_seeds', type: 951, count: 10 }, // keep 10
        { name: 'wheat_seeds', type: 951, count: 20 }, // keep 6 -> toss 14
        { name: 'beetroot', type: 1287, count: 15 }, // toss stack
        { name: 'poisonous_potato', type: 1230, count: 2 }, // toss stack
        { name: 'white_wool', type: 213, count: 6 }, // toss stack
        { name: 'melon_seeds', type: 1109, count: 5 }, // toss stack
    ];

    say(bot, 'give');
    await flush();

    assert.deepEqual(bot.tossedPartial, [
        { type: 952, metadata: null, count: 24 },
        { type: 1227, metadata: null, count: 4 },
        { type: 951, metadata: null, count: 14 },
    ]);
    assert.deepEqual(bot.tossed, [
        'wheat',
        'beetroot',
        'poisonous_potato',
        'white_wool',
        'melon_seeds',
    ]);
});

test('ignores other bots commands and typos', () => {
    const bot = loadFarmerBot({ homeSet: true });
    for (const other of [
        'chop',
        'stop chop',
        '!mine start',
        '!mine stop',
        'dig forward',
        'clear 0 64 0 1 64 1',
        'farming',
        'sethome now',
    ]) {
        say(bot, other);
    }
    assert.deepEqual(bot.chatMessages, []);
});
