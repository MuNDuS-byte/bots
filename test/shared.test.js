'use strict';

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
    ROOT,
    vec,
    GoalNear,
    GoalFollow,
    GoalBlock,
    mockModule,
    installPathfinderMock,
    createFakeBot,
    say,
    addPlayer,
    flush,
} = require('./helpers');

const SHARED_PATH = require.resolve(path.join(ROOT, 'shared/index.js'));

function loadSharedBot() {
    const bot = createFakeBot('helper');
    installPathfinderMock();
    mockModule('mineflayer', {
        createBot(options) {
            bot.options = options;
            return bot;
        },
    });
    delete require.cache[SHARED_PATH];
    const { createBaseBot } = require(SHARED_PATH);
    createBaseBot({ username: 'helper' });
    return bot;
}

test('defaults connection to localhost:25556', () => {
    const bot = loadSharedBot();
    assert.deepEqual(bot.options, {
        host: 'localhost',
        port: 25556,
        username: 'helper',
        auth: 'offline',
        version: '1.21.11',
    });
});

test('ignores its own messages and unknown commands', () => {
    const bot = loadSharedBot();
    addPlayer(bot, 'helper');
    say(bot, 'come', 'helper');
    say(bot, 'hello bot');
    say(bot, 'chop chop');
    assert.deepEqual(bot.chatMessages, []);
    assert.deepEqual(bot.pathfinder.goals, []);
});

test('come walks to the player position', () => {
    const bot = loadSharedBot();
    addPlayer(bot);

    say(bot, 'come');

    const { goal } = bot.pathfinder.goals.at(-1);
    assert.ok(goal instanceof GoalNear);
    assert.deepEqual([goal.x, goal.y, goal.z, goal.range], [10, 64, -5, 2]);
    assert.deepEqual(bot.chatMessages, ['Coming to Steve.']);
});

test('commands are case and whitespace insensitive', () => {
    const bot = loadSharedBot();
    addPlayer(bot);

    say(bot, '   COME   ');
    say(bot, ' Stop    Follow ');

    assert.deepEqual(bot.chatMessages, ['Coming to Steve.']);
});

test('come and follow report an invisible player', () => {
    const bot = loadSharedBot();
    say(bot, 'come', 'Alex');
    say(bot, 'follow', 'Alex');
    assert.deepEqual(bot.chatMessages, [
        'I cannot see Alex right now.',
        'I cannot see Alex right now.',
    ]);
});

test('follow keeps following until stop follow', () => {
    const bot = loadSharedBot();
    const player = addPlayer(bot);

    say(bot, 'follow');
    const { goal, dynamic } = bot.pathfinder.goals.at(-1);
    assert.ok(goal instanceof GoalFollow);
    assert.equal(goal.entity, player);
    assert.equal(goal.range, 2);
    assert.equal(dynamic, true);

    say(bot, 'stop follow');
    assert.equal(bot.pathfinder.goals.at(-1).goal, null);

    say(bot, 'stop follow');
    assert.deepEqual(bot.chatMessages, ['Following Steve.', 'Stopped following.']);
});

test('come and follow wake a sleeping bot', () => {
    const bot = loadSharedBot();
    addPlayer(bot);
    bot.isSleeping = true;

    say(bot, 'come');

    assert.equal(bot.wake.mock.callCount(), 1);
});

test('inventory reports an empty inventory', () => {
    const bot = loadSharedBot();
    bot.inventory.slots = [{ name: 'oak_planks', count: 4 }, null, null];
    say(bot, 'inventory');
    assert.deepEqual(bot.chatMessages, ['My inventory is empty.']);
});

test('inventory lists items, skipping the crafting output slot', () => {
    const bot = loadSharedBot();
    bot.inventory.slots = [
        { name: 'oak_planks', displayName: 'Oak Planks', count: 4 },
        { name: 'oak_log', displayName: 'Oak Log', count: 5 },
        null,
        { name: 'cobblestone', count: 3 },
    ];
    say(bot, 'inventory');
    assert.deepEqual(bot.chatMessages, ['Inventory: Oak Log x5, cobblestone x3']);
});

test('long inventories are split into delayed messages and can be interrupted', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const bot = loadSharedBot();
    bot.inventory.slots = [
        null,
        ...Array.from({ length: 36 }, (_, i) => ({
            name: `item_${i}`,
            displayName: `Item Number ${i}`,
            count: 64,
        })),
    ];

    say(bot, 'inventory');
    assert.equal(bot.chatMessages.length, 1);
    assert.match(bot.chatMessages[0], /^Inventory: Item Number 0 x64, /);

    t.mock.timers.tick(1000);
    await flush();
    assert.equal(bot.chatMessages.length, 2);
    assert.ok(bot.chatMessages.every((m) => m.length <= 180));

    say(bot, 'stop follow');
    t.mock.timers.tick(1000);
    await flush();
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(bot.chatMessages.length, 2);
});

test('long inventories list every item', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const bot = loadSharedBot();
    const names = Array.from({ length: 36 }, (_, i) => `Item Number ${i}`);
    bot.inventory.slots = [
        null,
        ...names.map((displayName) => ({ name: 'x', displayName, count: 1 })),
    ];

    say(bot, 'inventory');
    for (let i = 0; i < 5; i++) {
        t.mock.timers.tick(1000);
        await flush();
    }

    const text = bot.chatMessages.join(', ');
    for (const name of names) assert.ok(text.includes(`${name} x1`), name);
});

test('give drops everything except axes, beds, and food', async () => {
    const bot = loadSharedBot();
    bot.inventory.slots = [
        null,
        { name: 'oak_log', count: 10 },
        { name: 'iron_axe', count: 1 },
        { name: 'red_bed', count: 1 },
        { name: 'bread', count: 3 },
        { name: 'cobblestone', count: 64 },
        null,
        { name: 'cooked_beef', count: 2 },
        { name: 'white_bed', count: 1 },
        { name: 'iron_pickaxe', count: 1 },
    ];

    say(bot, 'give');
    await flush();

    assert.deepEqual(bot.tossed, ['oak_log', 'cobblestone', 'iron_pickaxe']);
});

test('give wakes a sleeping bot', async () => {
    const bot = loadSharedBot();
    bot.isSleeping = true;
    say(bot, 'give');
    await flush();
    assert.equal(bot.wake.mock.callCount(), 1);
});

test('give reports when items cannot be dropped', async (t) => {
    t.mock.method(console, 'error', () => {});
    const bot = loadSharedBot();
    bot.inventory.slots = [null, { name: 'dirt', count: 1 }];
    bot.tossStack = async () => {
        throw new Error('window closed');
    };

    say(bot, 'give');
    await flush();

    assert.deepEqual(bot.chatMessages, ['I could not drop all items.']);
});

test('sleep is refused during the day', async () => {
    const bot = loadSharedBot();
    bot.time.timeOfDay = 6000;
    say(bot, 'sleep');
    await flush();
    assert.deepEqual(bot.chatMessages, ['I cannot sleep during the day.']);
});

test('sleep reports when already sleeping', async () => {
    const bot = loadSharedBot();
    bot.isSleeping = true;
    say(bot, 'sleep');
    await flush();
    assert.deepEqual(bot.chatMessages, ['I am already sleeping.']);
});

test('sleep reports when there is no bed in inventory or within 20 blocks', async () => {
    const expected = [
        'I do not have a bed in my inventory and cannot find one within 20 blocks.',
    ];
    const night = loadSharedBot();
    night.time.timeOfDay = 18000;
    say(night, 'sleep');
    await flush();
    assert.deepEqual(night.chatMessages, expected);

    const storm = loadSharedBot();
    storm.time.timeOfDay = 6000;
    storm.isRaining = true;
    storm.thunderState = 1;
    say(storm, 'sleep');
    await flush();
    assert.deepEqual(storm.chatMessages, expected);
});

test('sleep walks to a bed within 20 blocks when it has none in inventory', async () => {
    const bot = loadSharedBot();
    bot.time.timeOfDay = 18000;
    const bed = { name: 'red_bed', position: vec(3, 64, 4) };
    let searchOptions;
    bot.findBlock = (options) => {
        searchOptions = options;
        return bed;
    };

    say(bot, 'sleep');
    await flush();

    assert.equal(searchOptions.maxDistance, 20);
    assert.equal(searchOptions.matching(bed), true);
    assert.equal(searchOptions.matching({ name: 'stone' }), false);
    const goal = bot.pathfinder.goto.mock.calls[0].arguments[0];
    assert.deepEqual([goal.x, goal.y, goal.z, goal.range], [3, 64, 4, 2]);
    assert.deepEqual(bot.sleep.mock.calls[0].arguments, [bed]);
    assert.equal(bot.placeBlock.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, []);
});

test('sleep equips a bed from inventory, places it on a nearby flat spot, and sleeps in it', async () => {
    const bot = loadSharedBot();
    bot.time.timeOfDay = 18000;
    const bedItem = { name: 'red_bed', count: 1 };
    bot.inventory.slots = [null, bedItem];

    let placedPos = null;
    bot.blockAt = (pos) => {
        if (placedPos && pos.y === placedPos.y && (pos.x === placedPos.x || pos.z === placedPos.z)) {
            const dist = Math.abs(pos.x - placedPos.x) + Math.abs(pos.z - placedPos.z);
            if (dist <= 1) {
                return { name: 'red_bed', position: pos, boundingBox: 'block' };
            }
        }
        if (pos.y === 63) {
            return { name: 'grass_block', position: pos, boundingBox: 'block' };
        }
        return { name: 'air', position: pos, boundingBox: 'empty' };
    };
    bot.placeBlock = mock.fn(async (refBlock, face) => {
        placedPos = refBlock.position.offset(face.x, face.y, face.z);
    });

    say(bot, 'sleep');
    await flush();

    assert.equal(bot.equip.mock.callCount(), 1);
    assert.deepEqual(bot.equip.mock.calls[0].arguments, [bedItem, 'hand']);
    assert.equal(bot.look.mock.callCount(), 1);
    assert.equal(bot.placeBlock.mock.callCount(), 1);
    assert.equal(bot.sleep.mock.callCount(), 1);
    assert.equal(bot.sleep.mock.calls[0].arguments[0].name, 'red_bed');
    assert.equal(bot.pathfinder.goto.mock.callCount(), 0);
    assert.deepEqual(bot.chatMessages, []);

    // After waking up, the bot breaks its bed and walks over to pick it up.
    bot.emit('wake');
    await flush();

    assert.equal(bot.dig.mock.callCount(), 1);
    assert.equal(bot.dig.mock.calls[0].arguments[0].name, 'red_bed');
    const goal = bot.pathfinder.goto.mock.calls[0].arguments[0];
    assert.ok(goal instanceof GoalBlock);
    assert.deepEqual([goal.x, goal.y, goal.z], placedPos.toArray());
});

test('sleep does not break the bed when woken by another command', async () => {
    const bot = loadSharedBot();
    addPlayer(bot);
    bot.time.timeOfDay = 18000;
    bot.inventory.slots = [null, { name: 'red_bed', count: 1 }];
    let placedPos = null;
    bot.blockAt = (pos) => {
        if (placedPos && pos.y === placedPos.y) {
            const dist = Math.abs(pos.x - placedPos.x) + Math.abs(pos.z - placedPos.z);
            if (dist <= 1) return { name: 'red_bed', position: pos, boundingBox: 'block' };
        }
        if (pos.y === 63) return { name: 'grass_block', position: pos, boundingBox: 'block' };
        return { name: 'air', position: pos, boundingBox: 'empty' };
    };
    bot.placeBlock = mock.fn(async (refBlock, face) => {
        placedPos = refBlock.position.offset(face.x, face.y, face.z);
    });

    say(bot, 'sleep');
    await flush();
    say(bot, 'come');
    bot.emit('wake');
    await flush();

    assert.equal(bot.dig.mock.callCount(), 0);
});

test('sleep reports when no flat spot is available nearby', async () => {
    const bot = loadSharedBot();
    bot.time.timeOfDay = 18000;
    bot.inventory.slots = [null, { name: 'white_bed', count: 1 }];
    bot.blockAt = (pos) => ({ name: 'stone', position: pos, boundingBox: 'block' });

    say(bot, 'sleep');
    await flush();

    assert.deepEqual(bot.chatMessages, [
        'I cannot find a flat spot to place a bed nearby.',
    ]);
    assert.equal(bot.placeBlock.mock.callCount(), 0);
});

test('sleep explains why the bot cannot sleep', async (t) => {
    t.mock.method(console, 'error', () => {});
    const cases = {
        'there are monsters nearby': 'I cannot sleep: monsters are nearby.',
        "it's not night and it's not a thunderstorm": 'I cannot sleep during the day.',
        'bed is occupied': 'I cannot sleep here.',
    };

    for (const [error, message] of Object.entries(cases)) {
        const bot = loadSharedBot();
        bot.time.timeOfDay = 18000;
        bot.inventory.slots = [null, { name: 'red_bed', count: 1 }];
        let placedPos = null;
        bot.blockAt = (pos) => {
            if (placedPos && pos.y === placedPos.y && (pos.x === placedPos.x || pos.z === placedPos.z)) {
                const dist = Math.abs(pos.x - placedPos.x) + Math.abs(pos.z - placedPos.z);
                if (dist <= 1) {
                    return { name: 'red_bed', position: pos, boundingBox: 'block' };
                }
            }
            if (pos.y === 63) {
                return { name: 'grass_block', position: pos, boundingBox: 'block' };
            }
            return { name: 'air', position: pos, boundingBox: 'empty' };
        };
        bot.placeBlock = mock.fn(async (refBlock, face) => {
            placedPos = refBlock.position.offset(face.x, face.y, face.z);
        });
        bot.sleep = async () => {
            throw new Error(error);
        };

        say(bot, 'sleep');
        await flush();

        assert.deepEqual(bot.chatMessages, [message], error);
    }
});

test('boat walks to a nearby boat and mounts it', async () => {
    const bot = loadSharedBot();
    const boat = { name: 'boat', position: vec(10, 64, 5), passengers: [] };
    let searchFilter;
    bot.nearestEntity = (filter) => {
        searchFilter = filter;
        return filter(boat) ? boat : null;
    };

    say(bot, 'boat');
    await flush();

    assert.equal(searchFilter(boat), true);
    assert.equal(
        searchFilter({ name: 'oak_boat', position: vec(10, 64, 5), passengers: [{}] }),
        true,
    );
    assert.equal(
        searchFilter({ name: 'bamboo_raft', position: vec(10, 64, 5), passengers: [] }),
        true,
    );
    assert.equal(
        searchFilter({ name: 'oak_boat', position: vec(50, 64, 0), passengers: [] }),
        false,
    );
    assert.equal(
        searchFilter({ name: 'oak_boat', position: vec(10, 64, 5), passengers: [{}, {}] }),
        false,
    );
    assert.equal(
        searchFilter({ name: 'oak_chest_boat', position: vec(10, 64, 5), passengers: [{}] }),
        false,
    );
    assert.equal(
        searchFilter({ name: 'bamboo_chest_raft', position: vec(10, 64, 5), passengers: [{}] }),
        false,
    );
    assert.equal(searchFilter({ name: 'pig', position: vec(10, 64, 5) }), false);

    const goal = bot.pathfinder.goto.mock.calls[0].arguments[0];
    assert.ok(goal instanceof GoalNear);
    assert.deepEqual([goal.x, goal.y, goal.z, goal.range], [10, 64, 5, 2]);
    assert.equal(bot.mount.mock.callCount(), 1);
    assert.deepEqual(bot.mount.mock.calls[0].arguments, [boat]);
    assert.deepEqual(bot.chatMessages, ['I got into the boat.']);
});

test('boat reports when no boat is found within 32 blocks', async () => {
    const bot = loadSharedBot();
    say(bot, 'boat');
    await flush();
    assert.deepEqual(bot.chatMessages, ['I cannot find a boat within 32 blocks.']);
    assert.equal(bot.mount.mock.callCount(), 0);
});

test('boat refuses to run while sleeping', async () => {
    const botSleeping = loadSharedBot();
    botSleeping.isSleeping = true;
    say(botSleeping, 'boat');
    await flush();
    assert.deepEqual(botSleeping.chatMessages, [
        'I cannot get into a boat while sleeping.',
    ]);
});

test('boat prioritizes the boat the player is sitting in', async () => {
    const bot = loadSharedBot();
    const playerBoat = { name: 'oak_boat', position: vec(1, 64, 0), passengers: [{}] };
    const player = addPlayer(bot, 'Steve', vec(1, 64, 0));
    player.vehicle = playerBoat;

    say(bot, 'boat', 'Steve');
    await flush();

    assert.equal(bot.pathfinder.goto.mock.callCount(), 0);
    assert.equal(bot.mount.mock.callCount(), 1);
    assert.deepEqual(bot.mount.mock.calls[0].arguments, [playerBoat]);
    assert.deepEqual(bot.chatMessages, ['I got into the boat.']);
});

test('boat reports when player boat is already full', async () => {
    const bot = loadSharedBot();
    const fullBoat = { name: 'oak_chest_boat', position: vec(1, 64, 0), passengers: [{}] };
    const player = addPlayer(bot, 'Steve', vec(1, 64, 0));
    player.vehicle = fullBoat;

    say(bot, 'boat', 'Steve');
    await flush();

    assert.deepEqual(bot.chatMessages, ['Your boat is already full.']);
    assert.equal(bot.mount.mock.callCount(), 0);
});

test('portal walks into bottom nether_portal block and waits for teleportation', async () => {
    const bot = loadSharedBot();
    const upperPortal = { name: 'nether_portal', position: vec(6, 66, 2) };
    const lowerPortal = { name: 'nether_portal', position: vec(6, 65, 2) };
    const obsidianBase = { name: 'obsidian', position: vec(6, 64, 2) };

    let searchOptions;
    bot.findBlock = (options) => {
        searchOptions = options;
        return upperPortal;
    };
    bot.blockAt = (pos) => {
        if (pos.x === 6 && pos.y === 66 && pos.z === 2) return upperPortal;
        if (pos.x === 6 && pos.y === 65 && pos.z === 2) return lowerPortal;
        if (pos.x === 6 && pos.y === 64 && pos.z === 2) return obsidianBase;
        return null;
    };

    say(bot, '   PORTAL   ');
    await flush();

    assert.equal(searchOptions.maxDistance, 32);
    assert.equal(searchOptions.matching(upperPortal), true);
    assert.equal(searchOptions.matching(obsidianBase), false);

    const goal = bot.pathfinder.goto.mock.calls[0].arguments[0];
    assert.ok(goal instanceof GoalBlock);
    assert.deepEqual([goal.x, goal.y, goal.z], [6, 65, 2]);
    assert.deepEqual(bot.chatMessages, ['Entering the Nether portal...']);

    bot.emit('respawn');
    await flush();

    assert.deepEqual(bot.chatMessages, [
        'Entering the Nether portal...',
        'I went through the Nether portal.',
    ]);
    assert.equal(bot.pathfinder.goals.at(-1).goal, null);
});

test('portal refuses to run while sleeping and times out if no teleport occurs', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const bot = loadSharedBot();
    bot.isSleeping = true;
    say(bot, 'portal');
    await flush();
    assert.deepEqual(bot.chatMessages, ['I cannot enter a portal while sleeping.']);

    bot.isSleeping = false;
    bot.chatMessages.length = 0;
    bot.findBlock = () => ({ name: 'nether_portal', position: vec(4, 64, 4) });

    say(bot, 'portal');
    await flush();
    t.mock.timers.tick(15000);
    await flush();

    assert.deepEqual(bot.chatMessages, [
        'Entering the Nether portal...',
        'Portal teleportation timed out.',
    ]);
});

test('portal is interrupted by another command while waiting to teleport', async () => {
    const bot = loadSharedBot();
    addPlayer(bot);
    bot.findBlock = () => ({ name: 'nether_portal', position: vec(4, 64, 4) });

    say(bot, 'portal');
    await flush();
    say(bot, 'come');
    bot.emit('respawn');
    await flush();

    assert.deepEqual(bot.chatMessages, [
        'Entering the Nether portal...',
        'Coming to Steve.',
    ]);
});

test('help lists all shared commands in chat and has no aliases', () => {
    const bot = loadSharedBot();
    say(bot, '   HELP   ');
    say(bot, 'help me');
    say(bot, '!help');
    say(bot, 'commands');

    assert.deepEqual(bot.chatMessages, [
        'Commands: come, follow, stop follow, sleep, give, boat, cart, portal, inventory, help',
    ]);
});

test('help works while sleeping or printing inventory without interrupting active tasks', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const bot = loadSharedBot();
    addPlayer(bot);

    bot.inventory.slots = [
        null,
        ...Array.from({ length: 36 }, (_, i) => ({
            name: `item_${i}`,
            displayName: `Item Number ${i}`,
            count: 64,
        })),
    ];

    say(bot, 'follow');
    say(bot, 'inventory');
    const goalCount = bot.pathfinder.goals.length;
    bot.isSleeping = true;

    say(bot, 'help');

    assert.equal(bot.wake.mock.callCount(), 0);
    assert.equal(bot.pathfinder.goals.length, goalCount);
    assert.match(bot.chatMessages.at(-1), /^Commands: /);

    const chatCountAfterHelp = bot.chatMessages.length;
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(bot.chatMessages.length, chatCountAfterHelp + 1);
});

test('cart walks to a nearby empty minecart and mounts it', async () => {
    const bot = loadSharedBot();
    const cart = { name: 'minecart', position: vec(8, 64, 3), passengers: [] };
    let searchFilter;
    bot.nearestEntity = (filter) => {
        searchFilter = filter;
        return filter(cart) ? cart : null;
    };

    say(bot, 'cart');
    await flush();

    assert.equal(searchFilter(cart), true);
    assert.equal(
        searchFilter({ name: 'minecart', position: vec(8, 64, 3), passengers: [{}] }),
        false,
    );
    assert.equal(
        searchFilter({ name: 'chest_minecart', position: vec(8, 64, 3), passengers: [] }),
        false,
    );
    assert.equal(
        searchFilter({ name: 'minecart', position: vec(40, 64, 0), passengers: [] }),
        false,
    );

    const goal = bot.pathfinder.goto.mock.calls[0].arguments[0];
    assert.ok(goal instanceof GoalNear);
    assert.deepEqual([goal.x, goal.y, goal.z, goal.range], [8, 64, 3, 2]);
    assert.equal(bot.mount.mock.callCount(), 1);
    assert.deepEqual(bot.mount.mock.calls[0].arguments, [cart]);
    assert.deepEqual(bot.chatMessages, ['I got into the minecart.']);
});

test('cart refuses while sleeping and reports when no minecart is found', async () => {
    const bot = loadSharedBot();
    bot.isSleeping = true;
    say(bot, 'cart');
    await flush();
    assert.deepEqual(bot.chatMessages, [
        'I cannot get into a minecart while sleeping.',
    ]);

    bot.isSleeping = false;
    bot.chatMessages.length = 0;
    say(bot, 'cart');
    await flush();
    assert.deepEqual(bot.chatMessages, [
        'I cannot find a minecart within 32 blocks.',
    ]);
});

test('bot responds to commands prefixed with its own username and ignores other bot prefixes', () => {
    const bot = loadSharedBot();
    addPlayer(bot);

    say(bot, 'miner come');
    say(bot, 'chop help');
    assert.deepEqual(bot.chatMessages, []);
    assert.deepEqual(bot.pathfinder.goals, []);

    say(bot, '   HELPER   come  ');
    assert.deepEqual(bot.chatMessages, ['Coming to Steve.']);
    assert.equal(bot.pathfinder.goals.length, 2);

    bot.chatMessages.length = 0;
    say(bot, 'helper help');
    assert.match(bot.chatMessages[0], /^Commands: /);
});

test('name prefix is stripped only when the rest is a known command', () => {
    const bot = createFakeBot('chop');
    installPathfinderMock();
    mockModule('mineflayer', { createBot: () => bot });
    delete require.cache[SHARED_PATH];
    const { createBaseBot } = require(SHARED_PATH);

    const received = [];
    createBaseBot(
        { username: 'chop' },
        {
            isBotCommand: (c) => c === 'chop' || c.startsWith('chop '),
            onCommand: ({ command }) => {
                received.push(command);
                return true;
            },
        },
    );

    say(bot, 'chop');
    say(bot, 'chop 50');
    say(bot, 'chop chop 50');
    say(bot, 'chop come');
    say(bot, 'hello');

    assert.deepEqual(received, ['chop', 'chop 50', 'chop 50', 'come']);
});

test('inventory can be called during other tasks without interrupting them', () => {
    const bot = loadSharedBot();
    addPlayer(bot);
    bot.inventory.slots = [null, { name: 'cobblestone', displayName: 'Cobblestone', count: 3 }];

    say(bot, 'follow');
    const goalCount = bot.pathfinder.goals.length;
    bot.isSleeping = true;

    say(bot, 'inventory');

    assert.equal(bot.wake.mock.callCount(), 0);
    assert.equal(bot.pathfinder.goals.length, goalCount);
    assert.deepEqual(bot.chatMessages, [
        'Following Steve.',
        'Inventory: Cobblestone x3',
    ]);

    // The follow task is still active and can still be stopped normally.
    say(bot, 'stop follow');
    assert.equal(bot.pathfinder.goals.at(-1).goal, null);
    assert.equal(bot.chatMessages.at(-1), 'Stopped following.');
});

test('digTime normalizes MC 1.21+ enchantment component objects into iterable arrays', () => {
    const bot = createFakeBot('miner');
    const queuedPlugins = [];
    bot.loadPlugin = (plugin) => queuedPlugins.push(plugin);
    bot.game = { gameMode: 'survival' };
    bot.entity.onGround = true;
    bot.entity.effects = {};
    bot.registry.enchantments = {
        0: { id: 0, name: 'aqua_affinity' },
        10: { id: 10, name: 'efficiency' },
    };
    bot.heldItem = {
        type: 777,
        enchants: { enchantments: [{ id: 10, level: 5 }] },
    };
    bot.getEquipmentDestSlot = () => 5;
    bot.inventory.slots[5] = {
        type: 888,
        enchants: { enchantments: [{ id: 0, level: 1 }] },
    };

    installPathfinderMock();
    mockModule('mineflayer', { createBot: () => bot });
    delete require.cache[SHARED_PATH];
    const { createBaseBot } = require(SHARED_PATH);
    createBaseBot({ username: 'miner' });

    // Simulate Mineflayer's async inject_allowed defining bot.digTime first,
    // then injecting user-loaded plugins.
    bot.digTime = () => 0;
    for (const plugin of queuedPlugins) plugin(bot);

    let receivedEnchants = null;
    const fakeBlock = {
        digTime: (type, creative, inWater, notOnGround, enchantments) => {
            receivedEnchants = enchantments;
            return 150;
        },
    };

    const ms = bot.digTime(fakeBlock);
    assert.equal(ms, 150);
    assert.deepEqual(receivedEnchants, [
        { id: 10, name: 'efficiency', lvl: 5 },
        { id: 0, name: 'aqua_affinity', lvl: 1 },
    ]);
});

test('prismarine-item 1.21.11 enchanted pickaxe works with prismarine-block ancient_debris digTime', () => {
    delete require.cache[SHARED_PATH];
    require(SHARED_PATH);

    const registry = require('prismarine-registry')('1.21.11');
    const Item = require('prismarine-item')(registry);
    const Block = require('prismarine-block')(registry);

    const pickaxeDef = registry.itemsByName.netherite_pickaxe;
    const effDef = registry.enchantmentsByName.efficiency;
    const debrisDef = registry.blocksByName.ancient_debris;

    const pickaxe = new Item(pickaxeDef.id, 1);
    pickaxe.componentMap.set('enchantments', {
        data: { enchantments: [{ id: effDef.id, level: 5 }] },
    });

    assert.ok(Array.isArray(pickaxe.enchants));
    assert.deepEqual(pickaxe.enchants, [
        { id: effDef.id, name: 'efficiency', lvl: 5 },
    ]);

    const stone = Block.fromStateId(registry.blocksByName.stone.defaultState, 0);
    const baseMs = stone.digTime(pickaxe.type, false, false, false, [], {});
    const enchMs = stone.digTime(
        pickaxe.type,
        false,
        false,
        false,
        pickaxe.enchants,
        {},
    );
    assert.ok(enchMs > 0 && enchMs < baseMs);

    const debris = Block.fromStateId(debrisDef.defaultState, 0);
    assert.ok(
        Number.isFinite(
            debris.digTime(pickaxe.type, false, false, false, pickaxe.enchants, {}),
        ),
    );
});

test('patchRegistryMaterials fixes MC 1.21.11 ore digTime for pickaxes and efficiency enchants', () => {
    delete require.cache[SHARED_PATH];
    const { patchRegistryMaterials } = require(SHARED_PATH);

    const registry = require('prismarine-registry')('1.21.11');
    const Item = require('prismarine-item')(registry);
    const Block = require('prismarine-block')(registry);

    patchRegistryMaterials(registry);

    const ironPick = registry.itemsByName.iron_pickaxe.id;
    const diamondPick = registry.itemsByName.diamond_pickaxe.id;
    const effDef = registry.enchantmentsByName.efficiency;

    const enchDiamondPick = new Item(diamondPick, 1);
    enchDiamondPick.componentMap.set('enchantments', {
        data: { enchantments: [{ id: effDef.id, level: 4 }] },
    });

    const ironOre = Block.fromStateId(
        registry.blocksByName.iron_ore.defaultState,
        0,
    );
    const deepslateDiamond = Block.fromStateId(
        registry.blocksByName.deepslate_diamond_ore.defaultState,
        0,
    );

    const ironPickTime = ironOre.digTime(ironPick, false, false, false, [], {});
    const diamondPickTime = ironOre.digTime(
        diamondPick,
        false,
        false,
        false,
        [],
        {},
    );
    const enchDiamondTime = ironOre.digTime(
        diamondPick,
        false,
        false,
        false,
        enchDiamondPick.enchants,
        {},
    );

    assert.equal(ironPickTime, 750);
    assert.equal(diamondPickTime, 600);
    assert.ok(diamondPickTime < ironPickTime);
    assert.ok(enchDiamondTime > 0 && enchDiamondTime < diamondPickTime);

    assert.equal(
        deepslateDiamond.digTime(diamondPick, false, false, false, [], {}),
        850,
    );
});
