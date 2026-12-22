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
    let selection = { pos1: null, pos2: null };
    mockModule('./terrain-bot/fill', (b) => {
        b.fill = {
            active: false,
            state: 'idle',
            getSelection: mock.fn(() => ({
                pos1: selection.pos1 ? { ...selection.pos1 } : null,
                pos2: selection.pos2 ? { ...selection.pos2 } : null,
            })),
            setSelectionForTest(next) {
                selection = next;
            },
            setPos: mock.fn((slot, x, y, z) => {
                selection[`pos${slot}`] = { x, y, z };
            }),
            setPosFromPlayer: mock.fn(),
            showSelection: mock.fn(),
            clearSelection: mock.fn(() => {
                selection = { pos1: null, pos2: null };
            }),
            start: mock.fn(async () => {}),
            stop: mock.fn(),
        };
    });
    mockModule('./terrain-bot/metro', (b) => {
        b.metro = {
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
    assert.ok(bot.fill);
    assert.ok(bot.metro);
});

test('dig forward restarts the dig task and refuses while sleeping', () => {
    const bot = loadTerrainBot();
    addPlayer(bot);
    say(bot, 'dig forward');
    assert.deepEqual(bot.digForward.stop.mock.calls[0].arguments, [false]);
    assert.equal(bot.digForward.start.mock.callCount(), 1);
    assert.deepEqual(bot.digForward.start.mock.calls[0].arguments, [
        4,
        1,
        null,
        'north',
    ]);
    assert.equal(bot.pathfinder.goals.at(-1).goal, null);

    bot.isSleeping = true;
    say(bot, 'dig forward');
    assert.deepEqual(bot.chatMessages, ['I cannot dig while sleeping.']);
    assert.equal(bot.digForward.start.mock.callCount(), 1);
});

test('dig forward parses custom height, width, and distance and rejects invalid arguments without interrupting active digging', () => {
    const bot = loadTerrainBot();
    addPlayer(bot);
    say(bot, '  DIG   FORWARD   2   3   15  ');
    assert.equal(bot.digForward.start.mock.callCount(), 1);
    assert.deepEqual(bot.digForward.start.mock.calls[0].arguments, [
        2,
        3,
        15,
        'north',
    ]);

    say(bot, 'dig forward 6 7 1');
    assert.equal(bot.digForward.start.mock.callCount(), 2);
    assert.deepEqual(bot.digForward.start.mock.calls[1].arguments, [
        6,
        7,
        1,
        'north',
    ]);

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
                'Usage: dig forward [<height> <width> <distance>] [<north|south|east|west>] (positive integers, height 1-6, width 1-7).',
        ),
    );

    bot.chatMessages.length = 0;
    bot.isSleeping = true;
    say(bot, 'dig forward 2 3 5');
    assert.deepEqual(bot.chatMessages, ['I cannot dig while sleeping.']);
    assert.equal(bot.digForward.start.mock.callCount(), 2);
});

test('dig forward resolves player look direction from yaw', () => {
    const bot = loadTerrainBot();
    const player = addPlayer(bot);

    const cases = [
        [0, 'north'],
        [Math.PI, 'south'],
        [-Math.PI / 2, 'east'],
        [Math.PI / 2, 'west'],
    ];
    for (const [yaw, expected] of cases) {
        player.yaw = yaw;
        say(bot, 'dig forward');
        assert.deepEqual(bot.digForward.start.mock.calls.at(-1).arguments, [
            4,
            1,
            null,
            expected,
        ]);
    }
});

test('dig forward supports explicit directions and aliases without a visible player', () => {
    const bot = loadTerrainBot();

    say(bot, 'dig forward north', 'Ghost');
    say(bot, '  DIG   FORWARD   s  ', 'Ghost');
    say(bot, 'dig forward 2 3 10 E', 'Ghost');
    say(bot, 'dig forward 5 2 8 west', 'Ghost');
    say(bot, 'dig forward w', 'Ghost');

    assert.deepEqual(
        bot.digForward.start.mock.calls.map((c) => c.arguments),
        [
            [4, 1, null, 'north'],
            [4, 1, null, 'south'],
            [2, 3, 10, 'east'],
            [5, 2, 8, 'west'],
            [4, 1, null, 'west'],
        ],
    );
});

test('dig forward refuses invisible sender without explicit direction and invalid directions without stopping active digging', () => {
    const bot = loadTerrainBot();
    bot.digForward.active = true;

    say(bot, 'dig forward', 'Ghost');
    say(bot, 'dig forward 2 3 5', 'Ghost');
    assert.equal(bot.digForward.start.mock.callCount(), 0);
    assert.equal(bot.digForward.stop.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, [
        'I cannot see Ghost right now. Specify a direction: dig forward [<height> <width> <distance>] <north|south|east|west>.',
        'I cannot see Ghost right now. Specify a direction: dig forward [<height> <width> <distance>] <north|south|east|west>.',
    ]);

    bot.chatMessages.length = 0;
    const invalid = [
        'dig forward up',
        'dig forward north extra',
        'dig forward 2 3 5 up',
        'dig forward 2 3 5 north extra',
        'dig forward 0 3 5 north',
    ];
    for (const cmd of invalid) {
        say(bot, cmd);
    }
    assert.equal(bot.digForward.start.mock.callCount(), 0);
    assert.equal(bot.digForward.stop.mock.callCount(), 0);
    assert.ok(
        bot.chatMessages.every(
            (m) =>
                m ===
                'Usage: dig forward [<height> <width> <distance>] [<north|south|east|west>] (positive integers, height 1-6, width 1-7).',
        ),
    );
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
        'metro 10',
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

test('pos1, pos2, pos, and pos clear support feet, under, explicit coords, and preserve follow', () => {
    const bot = loadTerrainBot();
    addPlayer(bot, 'Steve');

    say(bot, 'follow');
    const goalsAfterFollow = bot.pathfinder.goals.length;

    say(bot, '  POS1  ', 'Alex');
    say(bot, 'pos1 under', 'Alex');
    say(bot, 'pos1 -5 64 10', 'Alex');
    say(bot, 'terrain pos2', 'Alex');
    say(bot, 'pos2 under', 'Alex');
    say(bot, 'pos2 0 70 -0', 'Alex');
    say(bot, 'pos', 'Alex');
    say(bot, 'pos clear', 'Alex');

    assert.equal(bot.pathfinder.goals.length, goalsAfterFollow);
    assert.deepEqual(bot.fill.setPosFromPlayer.mock.calls[0].arguments, [
        1,
        'Alex',
        false,
    ]);
    assert.deepEqual(bot.fill.setPosFromPlayer.mock.calls[1].arguments, [
        1,
        'Alex',
        true,
    ]);
    assert.deepEqual(bot.fill.setPos.mock.calls[0].arguments, [1, -5, 64, 10]);
    assert.deepEqual(bot.fill.setPosFromPlayer.mock.calls[2].arguments, [
        2,
        'Alex',
        false,
    ]);
    assert.deepEqual(bot.fill.setPosFromPlayer.mock.calls[3].arguments, [
        2,
        'Alex',
        true,
    ]);
    assert.deepEqual(bot.fill.setPos.mock.calls[1].arguments, [2, 0, 70, 0]);
    assert.equal(bot.fill.showSelection.mock.callCount(), 1);
    assert.equal(bot.fill.clearSelection.mock.callCount(), 1);

    // Invalid pos arguments report usage
    bot.chatMessages.length = 0;
    say(bot, 'pos1 1 2');
    say(bot, 'pos2 foo');
    assert.deepEqual(bot.chatMessages, [
        'Usage: pos1 [under|<x> <y> <z>]',
        'Usage: pos2 [under|<x> <y> <z>]',
    ]);
});

test('clear without arguments uses pos1/pos2 selection or reports incomplete selection', async () => {
    const bot = loadTerrainBot();

    say(bot, 'clear');
    await flush();
    assert.equal(bot.worldEdit.start.mock.callCount(), 0);
    assert.ok(bot.chatMessages[0].includes('Selection is incomplete'));

    bot.chatMessages.length = 0;
    bot.fill.setSelectionForTest({
        pos1: { x: 1, y: 64, z: 2 },
        pos2: { x: 4, y: 66, z: 5 },
    });
    bot.digForward.active = true;
    say(bot, 'clear');
    await flush();

    assert.equal(bot.digForward.stop.mock.callCount(), 1);
    assert.equal(bot.worldEdit.start.mock.callCount(), 1);
    assert.deepEqual(bot.worldEdit.start.mock.calls[0].arguments, [
        1,
        64,
        2,
        4,
        66,
        5,
    ]);
});

test('fill starts with explicit block or player hand, stops digForward, rejects invalid args and sleeping', async () => {
    const bot = loadTerrainBot();
    bot.digForward.active = true;

    say(bot, '  FILL   COBBLESTONE  ', 'Alex');
    await flush();
    assert.equal(bot.digForward.stop.mock.callCount(), 1);
    assert.deepEqual(bot.fill.start.mock.calls[0].arguments, [
        'Alex',
        'cobblestone',
    ]);

    say(bot, 'fill', 'Alex');
    await flush();
    assert.deepEqual(bot.fill.start.mock.calls[1].arguments, ['Alex', null]);

    say(bot, 'fill dirt extra');
    assert.deepEqual(bot.chatMessages, ['Usage: fill [<block>]']);

    bot.chatMessages.length = 0;
    bot.isSleeping = true;
    say(bot, 'fill dirt');
    assert.deepEqual(bot.chatMessages, ['I cannot fill a region while sleeping.']);
    assert.equal(bot.fill.start.mock.callCount(), 2);
});

test('other commands are refused while filling, except stop fill, pos, inventory, and help', () => {
    const bot = loadTerrainBot();
    addPlayer(bot);
    bot.fill.active = true;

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
        'pos1',
        'pos2',
        'pos clear',
        'clear',
        'clear 0 64 0 1 64 1',
        'fill',
        'fill dirt',
        'metro 10',
    ];
    for (const command of refused) {
        say(bot, command);
    }

    assert.equal(bot.chatMessages.length, refused.length);
    assert.ok(
        bot.chatMessages.every(
            (m) => m === 'I am busy filling a region. Use "stop fill" first.',
        ),
    );

    bot.chatMessages.length = 0;
    say(bot, 'pos');
    assert.equal(bot.fill.showSelection.mock.callCount(), 1);

    say(bot, 'inventory');
    assert.ok(bot.chatMessages.some((m) => m.includes('empty')));

    say(bot, 'help');
    assert.ok(bot.chatMessages.join(' ').includes('fill [<block>]'));

    say(bot, 'stop fill');
    assert.equal(bot.fill.stop.mock.callCount(), 1);
});

test('metro parses distance with player look direction, explicit directions, and aliases, stops digForward, cancels tasks, and refuses while sleeping', async () => {
    const bot = loadTerrainBot();
    const player = addPlayer(bot, 'Steve');
    player.yaw = Math.PI;
    bot.digForward.active = true;

    say(bot, '  METRO   25  ');
    await flush();
    assert.equal(bot.digForward.stop.mock.callCount(), 1);
    assert.equal(bot.pathfinder.goals.at(-1).goal, null);
    assert.deepEqual(bot.metro.start.mock.calls[0].arguments, [25, 'south']);

    say(bot, 'metro 10 n', 'Alex');
    say(bot, 'metro 12 S', 'Alex');
    say(bot, '  METRO   8   e  ', 'Alex');
    say(bot, 'metro 5 west', 'Alex');
    await flush();
    assert.deepEqual(
        bot.metro.start.mock.calls.slice(1).map((c) => c.arguments),
        [
            [10, 'north'],
            [12, 'south'],
            [8, 'east'],
            [5, 'west'],
        ],
    );

    bot.chatMessages.length = 0;
    bot.isSleeping = true;
    bot.digForward.active = true;
    const stopCallsBefore = bot.digForward.stop.mock.callCount();
    say(bot, 'metro 10 north');
    await flush();
    assert.deepEqual(bot.chatMessages, [
        'I cannot build a metro while sleeping.',
    ]);
    assert.equal(bot.metro.start.mock.callCount(), 5);
    assert.equal(bot.digForward.stop.mock.callCount(), stopCallsBefore);
});

test('metro rejects invalid arguments and invisible sender without stopping active digging', async () => {
    const bot = loadTerrainBot();
    bot.digForward.active = true;

    const invalid = [
        'metro',
        'metro 0',
        'metro -5',
        'metro 2.5',
        'metro abc',
        'metro 10 up',
        'metro 10 north extra',
        'metro 99999999999999999999',
    ];
    for (const cmd of invalid) {
        say(bot, cmd);
    }
    await flush();

    assert.equal(bot.metro.start.mock.callCount(), 0);
    assert.equal(bot.digForward.stop.mock.callCount(), 0);
    assert.equal(bot.chatMessages.length, invalid.length);
    assert.ok(
        bot.chatMessages.every(
            (m) =>
                m ===
                'Usage: metro <distance> [<north|south|east|west>] (positive integer distance).',
        ),
    );

    bot.chatMessages.length = 0;
    say(bot, 'metro 10', 'Ghost');
    await flush();
    assert.equal(bot.metro.start.mock.callCount(), 0);
    assert.equal(bot.digForward.stop.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, [
        'I cannot see Ghost right now. Specify a direction: metro <distance> <north|south|east|west>.',
    ]);
});

test('other commands are refused while building a metro, except stop metro, pos, inventory, and help', () => {
    const bot = loadTerrainBot();
    addPlayer(bot);
    bot.metro.active = true;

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
        'stop dig forward',
        'pos1',
        'pos2',
        'pos clear',
        'clear',
        'fill',
        'metro 10',
    ];
    for (const command of refused) {
        say(bot, command);
    }
    say(bot, 'hello');

    assert.equal(bot.chatMessages.length, refused.length);
    assert.ok(
        bot.chatMessages.every(
            (m) => m === 'I am busy building a metro. Use "stop metro" first.',
        ),
    );

    bot.chatMessages.length = 0;
    say(bot, 'pos');
    assert.equal(bot.fill.showSelection.mock.callCount(), 1);

    say(bot, 'inventory');
    assert.ok(bot.chatMessages.some((m) => m.includes('empty')));

    say(bot, 'help');
    assert.ok(
        bot.chatMessages
            .join(' ')
            .includes('metro <distance> [<north|south|east|west>]'),
    );

    say(bot, 'stop metro');
    assert.equal(bot.metro.stop.mock.callCount(), 1);
});

test('give keeps pickaxes, shovels, axes, beds, and food while dropping blocks', async () => {
    const bot = loadTerrainBot();
    bot.inventory.slots = [
        null,
        { name: 'diamond_pickaxe', count: 1 },
        { name: 'iron_shovel', count: 1 },
        { name: 'iron_axe', count: 1 },
        { name: 'red_bed', count: 1 },
        { name: 'bread', count: 8 },
        { name: 'dirt', count: 64 },
        { name: 'cobblestone', count: 32 },
    ];

    say(bot, 'give');
    await flush();

    assert.deepEqual(bot.tossed, ['dirt', 'cobblestone']);
});
