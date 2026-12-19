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
const BUILDER_INDEX = require.resolve(path.join(ROOT, 'builder-bot/index.js'));
const REAL_LAMPPOST = require('../builder-bot/lamppost');

function loadBuilderBot() {
    const bot = createFakeBot('builder');
    installPathfinderMock();
    mockModule('mineflayer', {
        createBot(options) {
            bot.options = options;
            return bot;
        },
    });

    const fakePlugin = (b) => {
        b.lamppost = {
            active: false,
            state: 'idle',
            getPoints: mock.fn(() => []),
            addPoint: mock.fn(() => ({ ok: true })),
            addPointFromPlayer: mock.fn(() => ({ ok: true })),
            listPoints: mock.fn(),
            undoPoint: mock.fn(() => true),
            removePoint: mock.fn(() => true),
            clearPoints: mock.fn(() => 0),
            startBuild: mock.fn(async () => {}),
            stop: mock.fn(),
        };
    };
    Object.assign(fakePlugin, {
        normalizeDirection: REAL_LAMPPOST.normalizeDirection,
        shouldKeepBuilderItem: REAL_LAMPPOST.shouldKeepBuilderItem,
    });

    mockModule('./builder-bot/lamppost', fakePlugin);

    const fakeSchematicPlugin = (b) => {
        b.schematicBuilder = {
            active: false,
            state: 'idle',
            listAvailable: mock.fn(() => []),
            showInfo: mock.fn(async () => null),
            showStatus: mock.fn(),
            start: mock.fn(async () => {}),
            resume: mock.fn(async () => {}),
            cancelSaved: mock.fn(() => true),
            stop: mock.fn(),
        };
    };
    fakeSchematicPlugin.BUSY_MESSAGE =
        'I am busy building a schematic. Use "stop build" first.';
    mockModule('./builder-bot/schematicBuilder', fakeSchematicPlugin);

    delete require.cache[SHARED_PATH];
    delete require.cache[BUILDER_INDEX];
    require(BUILDER_INDEX);
    return bot;
}

test('builder bot connects to localhost:25556 with builder username and loads lamppost plugin', () => {
    const bot = loadBuilderBot();
    assert.deepEqual(bot.options, {
        host: 'localhost',
        port: 25556,
        username: 'builder',
        auth: 'offline',
        version: '1.21.11',
    });
    assert.ok(bot.lamppost);
});

test('lamp add supports player position, explicit coords, normalization, and bot prefix', () => {
    const bot = loadBuilderBot();

    say(bot, '   LAMP   ADD   ', 'Alex');
    assert.equal(bot.lamppost.addPointFromPlayer.mock.callCount(), 1);
    assert.deepEqual(
        bot.lamppost.addPointFromPlayer.mock.calls[0].arguments,
        ['Alex'],
    );

    say(bot, 'builder lamp add -12 64 30 e', 'Alex');
    assert.equal(bot.lamppost.addPoint.mock.callCount(), 1);
    assert.deepEqual(bot.lamppost.addPoint.mock.calls[0].arguments, [
        -12,
        64,
        30,
        'east',
    ]);

    say(bot, 'lamp add 0 70 -0 NORTH', 'Alex');
    assert.deepEqual(bot.lamppost.addPoint.mock.calls[1].arguments, [
        0,
        70,
        0,
        'north',
    ]);
});

test('lamp add and lamp remove reject invalid arguments with usage messages', () => {
    const bot = loadBuilderBot();

    const invalidAdd = [
        'lamp add 1 2',
        'lamp add 1 2 3',
        'lamp add 1 2 3 up',
        'lamp add 1.5 64 2 north',
        'lamp add a b c east',
        'lamp add 1 2 3 north extra',
    ];
    for (const cmd of invalidAdd) {
        say(bot, cmd);
    }
    assert.equal(bot.lamppost.addPoint.mock.callCount(), 0);
    assert.equal(bot.lamppost.addPointFromPlayer.mock.callCount(), 0);
    assert.equal(bot.chatMessages.length, invalidAdd.length);
    assert.ok(
        bot.chatMessages.every(
            (m) => m === 'Usage: lamp add [<x> <y> <z> <north|south|east|west>]',
        ),
    );

    bot.chatMessages.length = 0;
    const invalidRemove = [
        'lamp remove',
        'lamp remove 0',
        'lamp remove -1',
        'lamp remove two',
        'lamp remove 1 2',
    ];
    for (const cmd of invalidRemove) {
        say(bot, cmd);
    }
    assert.equal(bot.lamppost.removePoint.mock.callCount(), 0);
    assert.equal(bot.chatMessages.length, invalidRemove.length);
    assert.ok(
        bot.chatMessages.every(
            (m) => m === 'Usage: lamp remove <index> (positive integer).',
        ),
    );
});

test('marking commands work without cancelling active follow', () => {
    const bot = loadBuilderBot();
    addPlayer(bot, 'Steve');

    say(bot, 'follow');
    const goalsAfterFollow = bot.pathfinder.goals.length;

    say(bot, 'lamp add');
    say(bot, 'lamp add 5 64 5 s');
    say(bot, 'lamp list');
    say(bot, 'lamp undo');
    say(bot, 'lamp remove 2');
    say(bot, 'lamp clear');

    assert.equal(bot.pathfinder.goals.length, goalsAfterFollow);
    assert.equal(bot.lamppost.addPointFromPlayer.mock.callCount(), 1);
    assert.equal(bot.lamppost.addPoint.mock.callCount(), 1);
    assert.equal(bot.lamppost.listPoints.mock.callCount(), 1);
    assert.equal(bot.lamppost.undoPoint.mock.callCount(), 1);
    assert.deepEqual(bot.lamppost.removePoint.mock.calls[0].arguments, [2]);
    assert.equal(bot.lamppost.clearPoints.mock.callCount(), 1);
});

test('lamp build cancels follow, starts build, and is refused while sleeping', () => {
    const bot = loadBuilderBot();
    addPlayer(bot, 'Steve');

    say(bot, 'follow');
    say(bot, 'lamp build', 'Steve');
    assert.equal(bot.pathfinder.goals.at(-1).goal, null);
    assert.equal(bot.lamppost.startBuild.mock.callCount(), 1);
    assert.deepEqual(bot.lamppost.startBuild.mock.calls[0].arguments, ['Steve']);

    bot.chatMessages.length = 0;
    bot.isSleeping = true;
    say(bot, 'lamp build', 'Steve');
    assert.deepEqual(bot.chatMessages, ['I cannot build lamps while sleeping.']);
    assert.equal(bot.lamppost.startBuild.mock.callCount(), 1);
});

test('while building lamps, other commands are refused except stop lamp, lamp list, inventory, and help', () => {
    const bot = loadBuilderBot();
    addPlayer(bot, 'Steve');
    bot.lamppost.active = true;

    const refused = [
        'come',
        'follow',
        'give',
        'sleep',
        'boat',
        'cart',
        'portal',
        'lamp add',
        'lamp add 1 64 1 n',
        'lamp undo',
        'lamp remove 1',
        'lamp clear',
        'lamp build',
    ];
    for (const cmd of refused) {
        say(bot, cmd);
    }

    assert.equal(bot.chatMessages.length, refused.length);
    assert.ok(
        bot.chatMessages.every(
            (m) => m === 'I am busy building lamps. Use "stop lamp" first.',
        ),
    );
    assert.equal(bot.lamppost.addPointFromPlayer.mock.callCount(), 0);
    assert.equal(bot.lamppost.startBuild.mock.callCount(), 0);

    // Read-only commands and stop lamp still work while active.
    bot.chatMessages.length = 0;
    say(bot, 'lamp list');
    assert.equal(bot.lamppost.listPoints.mock.callCount(), 1);

    say(bot, 'inventory');
    assert.ok(bot.chatMessages.some((m) => m.includes('empty')));

    say(bot, 'help');
    assert.ok(bot.chatMessages.some((m) => m.includes('lamp build')));

    say(bot, 'stop lamp');
    assert.equal(bot.lamppost.stop.mock.callCount(), 1);
    assert.deepEqual(bot.lamppost.stop.mock.calls[0].arguments, [true]);
});

test('give keeps builder tools, beds, and food while dropping building materials', async () => {
    const bot = loadBuilderBot();
    bot.inventory.slots = [
        null,
        { name: 'iron_pickaxe', count: 1 },
        { name: 'diamond_shovel', count: 1 },
        { name: 'iron_axe', count: 1 },
        { name: 'red_bed', count: 1 },
        { name: 'bread', count: 8 },
        { name: 'cobblestone', count: 32 },
        { name: 'spruce_slab', count: 10 },
        { name: 'lantern', count: 5 },
    ];

    say(bot, 'give');
    await flush();

    assert.deepEqual(bot.tossed, ['cobblestone', 'spruce_slab', 'lantern']);
});

test('ignores unintended lamp aliases', () => {
    const bot = loadBuilderBot();
    for (const cmd of ['lamp', 'lamps', 'place lamp', 'stop lamps', 'lamp start']) {
        say(bot, cmd);
    }
    assert.deepEqual(bot.chatMessages, []);
    assert.equal(bot.lamppost.startBuild.mock.callCount(), 0);
    assert.equal(bot.lamppost.stop.mock.callCount(), 0);
});

test('build commands route list, info, status, start with case-preserved URL, coords, and stop build', async () => {
    const bot = loadBuilderBot();
    addPlayer(bot, 'Alex');

    say(bot, 'build list', 'Alex');
    say(bot, 'build status', 'Alex');
    say(bot, 'builder build info https://Example.com/MyHouse.litematic', 'Alex');
    await flush();

    assert.equal(bot.schematicBuilder.listAvailable.mock.callCount(), 1);
    assert.equal(bot.schematicBuilder.showStatus.mock.callCount(), 1);
    assert.deepEqual(bot.schematicBuilder.showInfo.mock.calls[0].arguments, [
        'https://Example.com/MyHouse.litematic',
    ]);

    say(bot, 'follow', 'Alex');
    say(bot, 'build https://Example.com/Builds/Tower_V2.schem', 'Alex');
    await flush();
    assert.equal(bot.pathfinder.goals.at(-1).goal, null);
    assert.deepEqual(bot.schematicBuilder.start.mock.calls[0].arguments, [
        'Alex',
        'https://Example.com/Builds/Tower_V2.schem',
        null,
        null,
    ]);

    say(bot, 'build Cabin 10 64 -5 east', 'Alex');
    await flush();
    assert.deepEqual(bot.schematicBuilder.start.mock.calls[1].arguments, [
        'Alex',
        'Cabin',
        { x: 10, y: 64, z: -5 },
        'east',
    ]);

    say(bot, 'build Cabin s', 'Alex');
    await flush();
    assert.deepEqual(bot.schematicBuilder.start.mock.calls[2].arguments, [
        'Alex',
        'Cabin',
        null,
        'south',
    ]);

    // Invalid args and sleeping state
    bot.chatMessages.length = 0;
    say(bot, 'build');
    say(bot, 'build house 1 2');
    say(bot, 'build info');
    assert.deepEqual(bot.chatMessages, [
        'Usage: build <name|url> [<x> <y> <z> [north|south|east|west]]',
        'Usage: build <name|url> [<x> <y> <z> [north|south|east|west]]',
        'Usage: build info <name|url>',
    ]);

    bot.chatMessages.length = 0;
    bot.isSleeping = true;
    say(bot, 'build house');
    assert.deepEqual(bot.chatMessages, [
        'I cannot build schematics while sleeping.',
    ]);
});

test('while schematic build is active, other commands are refused except stop build, read-only commands, inventory, and help', () => {
    const bot = loadBuilderBot();
    addPlayer(bot, 'Steve');
    bot.schematicBuilder.active = true;

    const refused = [
        'come',
        'follow',
        'give',
        'sleep',
        'boat',
        'cart',
        'portal',
        'lamp add',
        'lamp build',
        'build house',
    ];
    for (const cmd of refused) {
        say(bot, cmd);
    }

    assert.equal(bot.chatMessages.length, refused.length);
    assert.ok(
        bot.chatMessages.every(
            (m) =>
                m ===
                'I am busy building a schematic. Use "stop build" first.',
        ),
    );

    bot.chatMessages.length = 0;
    say(bot, 'build list');
    say(bot, 'build status');
    say(bot, 'build info house');
    say(bot, 'lamp list');
    say(bot, 'inventory');
    say(bot, 'help');
    assert.equal(bot.schematicBuilder.listAvailable.mock.callCount(), 1);
    assert.equal(bot.schematicBuilder.showStatus.mock.callCount(), 1);
    assert.equal(bot.schematicBuilder.showInfo.mock.callCount(), 1);
    assert.equal(bot.lamppost.listPoints.mock.callCount(), 1);
    assert.ok(bot.chatMessages.some((m) => m.includes('empty')));
    assert.ok(bot.chatMessages.join(' ').includes('build list'));

    say(bot, 'stop build');
    assert.equal(bot.schematicBuilder.stop.mock.callCount(), 1);
    assert.deepEqual(bot.schematicBuilder.stop.mock.calls[0].arguments, [true]);
});

test('build resume and build cancel route properly without triggering build <ref>', async () => {
    const bot = loadBuilderBot();
    addPlayer(bot, 'Alex');

    say(bot, 'follow', 'Alex');
    say(bot, 'build resume', 'Alex');
    await flush();
    assert.equal(bot.pathfinder.goals.at(-1).goal, null);
    assert.equal(bot.schematicBuilder.resume.mock.callCount(), 1);
    assert.deepEqual(bot.schematicBuilder.resume.mock.calls[0].arguments, [
        'Alex',
    ]);
    assert.equal(bot.schematicBuilder.start.mock.callCount(), 0);

    say(bot, 'builder build cancel', 'Alex');
    assert.equal(bot.schematicBuilder.cancelSaved.mock.callCount(), 1);
    assert.equal(bot.schematicBuilder.start.mock.callCount(), 0);

    // build resume is refused while sleeping
    bot.chatMessages.length = 0;
    bot.isSleeping = true;
    say(bot, 'build resume', 'Alex');
    assert.deepEqual(bot.chatMessages, [
        'I cannot build schematics while sleeping.',
    ]);
    assert.equal(bot.schematicBuilder.resume.mock.callCount(), 1);

    // Both build resume and build cancel are refused while build is active
    bot.isSleeping = false;
    bot.schematicBuilder.active = true;
    bot.chatMessages.length = 0;
    say(bot, 'build resume', 'Alex');
    say(bot, 'build cancel', 'Alex');
    assert.deepEqual(bot.chatMessages, [
        'I am busy building a schematic. Use "stop build" first.',
        'I am busy building a schematic. Use "stop build" first.',
    ]);
    assert.equal(bot.schematicBuilder.resume.mock.callCount(), 1);
    assert.equal(bot.schematicBuilder.cancelSaved.mock.callCount(), 1);
});
