'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const {
    vec,
    key,
    Movements,
    GoalFollow,
    installPathfinderMock,
    deferred,
} = require('./helpers');

installPathfinderMock();
const chopPlugin = require('../lumberjack-bot/chop');

const BLOCKS = [
    'air',
    'oak_log',
    'stripped_oak_log',
    'oak_leaves',
    'birch_log',
    'birch_leaves',
    'grass_block',
    'dirt',
    'stone',
];
const blocksArray = BLOCKS.map((name, id) => ({ id, name }));
const registry = {
    blocksArray,
    blocksByName: Object.fromEntries(blocksArray.map((b) => [b.name, b])),
    itemsByName: {
        oak_log: { id: 101 },
        birch_log: { id: 104 },
        iron_axe: { id: 200 },
    },
};

const AXE = { name: 'iron_axe', type: 200, count: 1 };

function createWorld() {
    const blocks = new Map();
    return {
        set(position, name) {
            blocks.set(key(position), name);
        },
        remove(position) {
            blocks.delete(key(position));
        },
        blockAt(position) {
            const p = position.floored();
            const name = blocks.get(key(p)) || 'air';
            return { name, type: registry.blocksByName[name].id, position: p };
        },
        all() {
            return [...blocks.keys()].map((k) =>
                this.blockAt(vec(...k.split(',').map(Number))),
            );
        },
    };
}

// A small tree: ground block, a straight trunk and leaves around the top.
function addTree(world, base, options = {}) {
    const {
        height = 4,
        log = 'oak_log',
        ground = 'grass_block',
        leaves = true,
    } = options;
    world.set(base.offset(0, -1, 0), ground);
    for (let y = 0; y < height; y++) world.set(base.offset(0, y, 0), log);
    if (leaves) {
        const leaf = log.replace('_log', '_leaves');
        world.set(base.offset(0, height, 0), leaf);
        world.set(base.offset(1, height - 1, 1), leaf);
        world.set(base.offset(-1, height - 1, -1), leaf);
    }
}

function createBot({ world, items = [], pickupOnDig = true, emptySlots } = {}) {
    const inventory = items.map((item) => ({ ...item }));
    const bot = {
        registry,
        chatMessages: [],
        dug: [],
        equipped: [],
        gotoGoals: [],
        movementsSet: [],
        entities: [],
        stopDiggingCalls: 0,
        entity: { position: vec(0, 64, 3) },
        chat(message) {
            bot.chatMessages.push(message);
        },
        pathfinder: {
            movements: 'previous movements',
            goals: [],
            setMovements(movements) {
                this.movements = movements;
                bot.movementsSet.push(movements);
            },
            setGoal(goal) {
                this.goals.push(goal);
            },
            goto: async (goal) => {
                bot.gotoGoals.push(goal);
                if (bot.onGoto) await bot.onGoto(goal);
                if ('x' in goal) bot.entity.position = vec(goal.x, goal.y, goal.z);
            },
        },
        blockAt: (position) => world.blockAt(position),
        findBlock({ matching, useExtraInfo, maxDistance }) {
            return (
                world
                    .all()
                    .filter((block) => matching.includes(block.type))
                    .filter(
                        (block) =>
                            block.position.distanceTo(bot.entity.position) <=
                            maxDistance,
                    )
                    .filter((block) => useExtraInfo(block))
                    .sort(
                        (a, b) =>
                            a.position.distanceTo(bot.entity.position) -
                            b.position.distanceTo(bot.entity.position),
                    )[0] || null
            );
        },
        canDigBlock: () => true,
        equip: async (item, destination) => {
            bot.equipped.push([item.name, destination]);
        },
        lookAt: async () => {},
        dig: async (block) => {
            bot.dug.push(block.position.toArray());
            world.remove(block.position);
            if (pickupOnDig) bot.addItem(block.name);
        },
        stopDigging() {
            bot.stopDiggingCalls++;
        },
        waitForTicks: async () => {},
        nearestEntity: (filter) => bot.entities.find(filter) || null,
        addItem(name, count = 1) {
            const type = registry.itemsByName[name].id;
            inventory.push({ name, type, count });
        },
        inventory: {
            items: () => inventory,
            count: (type) =>
                inventory
                    .filter((item) => item.type === type)
                    .reduce((sum, item) => sum + item.count, 0),
            // Only present when a test describes a limited inventory.
            ...(emptySlots !== undefined
                ? { emptySlotCount: () => emptySlots }
                : {}),
        },
    };
    chopPlugin(bot);
    return bot;
}

let world;
beforeEach(() => {
    world = createWorld();
});

test('registers an inactive chop task', () => {
    const bot = createBot({ world });
    assert.equal(bot.chop.active, false);
    assert.equal(typeof bot.chop.start, 'function');
    assert.equal(typeof bot.chop.stop, 'function');
});

test('stop reports when the bot is not chopping', () => {
    const bot = createBot({ world });
    bot.chop.stop();
    assert.deepEqual(bot.chatMessages, ['I am not chopping.']);
    assert.equal(bot.stopDiggingCalls, 0);
});

test('reports when no tree is nearby', async () => {
    const bot = createBot({ world, items: [AXE] });
    await bot.chop.start();
    assert.deepEqual(bot.chatMessages, [
        'I cannot find a suitable tree within 10 blocks.',
    ]);
    assert.equal(bot.chop.active, false);
});

test('ignores trees farther than 10 blocks', async () => {
    addTree(world, vec(0, 64, -10));
    const bot = createBot({ world, items: [AXE] });
    await bot.chop.start();
    assert.deepEqual(bot.chatMessages, [
        'I cannot find a suitable tree within 10 blocks.',
    ]);
});

test('a larger radius finds trees the default radius cannot reach', async () => {
    addTree(world, vec(0, 64, -10));
    const bot = createBot({ world, items: [AXE] });
    await bot.chop.start(20);
    assert.ok(bot.chatMessages.includes('I found a tree. Going to it.'));
    assert.equal(
        bot.chatMessages.at(-1),
        'I cannot find a suitable tree within 20 blocks.',
    );
    assert.ok(bot.dug.length > 0);
});

test('a smaller radius ignores trees within the default radius', async () => {
    addTree(world, vec(0, 64, -3));
    const bot = createBot({ world, items: [AXE] });
    await bot.chop.start(5);
    assert.deepEqual(bot.chatMessages, [
        'I cannot find a suitable tree within 5 blocks.',
    ]);
    assert.deepEqual(bot.dug, []);
});

test('radius accepts the boundaries 0 and 300', async () => {
    addTree(world, vec(0, 64, -250));
    const zero = createBot({ world, items: [AXE] });
    await zero.chop.start(0);
    assert.deepEqual(zero.chatMessages, [
        'I cannot find a suitable tree within 0 blocks.',
    ]);

    const max = createBot({ world, items: [AXE] });
    await max.chop.start(300);
    assert.ok(max.chatMessages.includes('I found a tree. Going to it.'));
    assert.equal(
        max.chatMessages.at(-1),
        'I cannot find a suitable tree within 300 blocks.',
    );
});

test('rejects a radius outside 0..300 or not an integer without starting', async () => {
    addTree(world, vec(0, 64, 0));
    for (const radius of [-1, 301, 1000, 2.5, NaN, Infinity, '5', null]) {
        const bot = createBot({ world, items: [AXE] });
        await bot.chop.start(radius);
        assert.deepEqual(
            bot.chatMessages,
            ['Usage: chop [radius] (radius is an integer from 0 to 300).'],
            String(radius),
        );
        assert.equal(bot.chop.active, false);
        assert.deepEqual(bot.gotoGoals, []);
        assert.deepEqual(bot.dug, []);
    }
});

test('detects trees symmetrically in all horizontal directions (front, back, left, right, diagonal)', async () => {
    const directions = [
        ['front (-Z)', vec(0, 64, -10)],
        ['back (+Z)', vec(0, 64, 10)],
        ['left (-X)', vec(-10, 64, 0)],
        ['right (+X)', vec(10, 64, 0)],
        ['diagonal (+X, +Z)', vec(7, 64, 7)],
        ['diagonal (-X, -Z) with elevation', vec(-7, 68, -7)],
    ];

    for (const [label, treePos] of directions) {
        const localWorld = createWorld();
        addTree(localWorld, treePos);
        const bot = createBot({ world: localWorld, items: [AXE] });
        bot.entity.position = vec(0.5, 64, 0.5);
        bot.findBlocks = ({ point, matching, useExtraInfo, maxDistance, count }) => {
            const matches = localWorld
                .all()
                .filter((b) => matching.includes(b.type))
                .filter((b) => b.position.distanceTo(point) <= maxDistance)
                .filter((b) => useExtraInfo(b))
                .map((b) => b.position);
            return matches.slice(0, count);
        };

        await bot.chop.start(10);

        assert.ok(
            bot.dug.length > 0,
            `Expected to find and chop tree in direction: ${label}`,
        );
    }
});

test('picks the closer tree behind the bot across a chunk boundary instead of a farther tree in front', async () => {
    // Bot stands at x=15, z=15 (near +X/+Z edge of chunk 0,0).
    // Farther tree is in front inside the same chunk; closer tree is behind in the next chunk.
    const farInFront = vec(7, 64, 15); // distance 8 (chunk 0,0)
    const closeBehind = vec(18, 64, 15); // distance 3 (chunk 1,0)
    addTree(world, farInFront);
    addTree(world, closeBehind);

    const bot = createBot({ world, items: [AXE] });
    bot.entity.position = vec(15.5, 64, 15.5);

    // Simulate Mineflayer's findBlocks returning chunk-0 matches first before chunk-1
    bot.findBlocks = ({ point, matching, useExtraInfo, maxDistance, count }) => {
        assert.equal(count, Infinity);
        assert.ok(maxDistance >= 10);
        const matches = world
            .all()
            .filter((b) => matching.includes(b.type))
            .filter((b) => b.position.distanceTo(point) <= maxDistance)
            .filter((b) => useExtraInfo(b))
            .map((b) => b.position);
        // Deliberately put the farther tree first to prove chop.js sorts all candidates
        matches.sort((a, b) => a.x - b.x);
        return matches;
    };

    const firstChops = [];
    const origDig = bot.dig;
    bot.dig = async (block) => {
        if (firstChops.length < 4) firstChops.push(block.position.toArray());
        await origDig(block);
    };

    await bot.chop.start(10);

    // The closer tree at x=18 (behind) must be chopped BEFORE the farther tree at x=7
    assert.deepEqual(firstChops[0], [18, 64, 15]);
});

test('radius 0 does not fall back to Mineflayer default 16-block search', async () => {
    addTree(world, vec(0, 64, -5));
    const bot = createBot({ world, items: [AXE] });
    bot.entity.position = vec(0.5, 64, 0.5);
    bot.findBlocks = ({ point, matching, useExtraInfo, maxDistance }) =>
        world
            .all()
            .filter((b) => matching.includes(b.type))
            .filter((b) => b.position.distanceTo(point) <= (maxDistance || 16))
            .filter((b) => useExtraInfo(b))
            .map((b) => b.position);

    await bot.chop.start(0);

    assert.deepEqual(bot.dug, []);
    assert.deepEqual(bot.chatMessages, [
        'I cannot find a suitable tree within 0 blocks.',
    ]);
});

test('refuses to chop without an axe', async () => {
    addTree(world, vec(0, 64, 0));
    const bot = createBot({ world });
    await bot.chop.start();
    assert.deepEqual(bot.chatMessages, ['I do not have an axe.']);
    assert.deepEqual(bot.dug, []);
    assert.equal(bot.chop.active, false);
});

const notSmallTrees = {
    'a trunk standing on stone (e.g. a log house)': { ground: 'stone' },
    'a trunk shorter than 3 logs': { height: 2 },
    'a trunk taller than 8 logs': { height: 9 },
    'logs without leaves': { leaves: false },
};

for (const [name, options] of Object.entries(notSmallTrees)) {
    test(`does not treat ${name} as a small tree`, async () => {
        addTree(world, vec(0, 64, 0), options);
        const bot = createBot({ world, items: [AXE] });
        await bot.chop.start();
        assert.deepEqual(bot.chatMessages, [
            'I cannot find a suitable tree within 10 blocks.',
        ]);
    });
}

test('does not treat a thick (2x2) trunk as a small tree', async () => {
    addTree(world, vec(0, 64, 0));
    addTree(world, vec(1, 64, 0));
    const bot = createBot({ world, items: [AXE] });
    await bot.chop.start();
    assert.deepEqual(bot.chatMessages, [
        'I cannot find a suitable tree within 10 blocks.',
    ]);
});

test('ignores stripped logs', async () => {
    addTree(world, vec(0, 64, 0), { log: 'stripped_oak_log', leaves: false });
    world.set(vec(0, 68, 0), 'oak_leaves');
    const bot = createBot({ world, items: [AXE] });
    await bot.chop.start();
    assert.deepEqual(bot.chatMessages, [
        'I cannot find a suitable tree within 10 blocks.',
    ]);
});

test('chops a tree from the bottom up, collects the wood and looks for the next one', async () => {
    addTree(world, vec(0, 64, 0), { height: 5 });
    const bot = createBot({ world, items: [AXE] });

    await bot.chop.start();

    assert.deepEqual(bot.dug, [
        [0, 64, 0],
        [0, 65, 0],
        [0, 66, 0],
        [0, 67, 0],
        [0, 68, 0],
    ]);
    assert.ok(bot.equipped.every(([name, hand]) => name === 'iron_axe' && hand === 'hand'));
    assert.equal(bot.inventory.count(101), 5);
    assert.deepEqual(bot.chatMessages, [
        'I found a tree. Going to it.',
        'The tree is down. Collecting the wood.',
        'I collected the wood. Looking for the next tree.',
        'I cannot find a suitable tree within 10 blocks.',
    ]);
    assert.equal(bot.chop.active, false);
});

test('chops several trees in a row, nearest first', async () => {
    addTree(world, vec(0, 64, 0), { height: 3 });
    addTree(world, vec(5, 64, 3), { height: 4, log: 'birch_log' });
    const bot = createBot({ world, items: [AXE] });

    await bot.chop.start();

    assert.equal(bot.inventory.count(101), 3);
    assert.equal(bot.inventory.count(104), 4);
    assert.deepEqual(bot.dug[0], [0, 64, 0]);
    assert.equal(
        bot.chatMessages.filter((m) => m === 'I found a tree. Going to it.').length,
        2,
    );
});

test('uses temporary movements that may only break leaves and restores the old ones', async () => {
    addTree(world, vec(0, 64, 0));
    const bot = createBot({ world, items: [AXE] });

    await bot.chop.start();

    const [movements, restored] = bot.movementsSet;
    assert.ok(movements instanceof Movements);
    assert.equal(movements.canDig, true);
    assert.equal(movements.blocksCantBreak.has(registry.blocksByName.oak_leaves.id), false);
    assert.equal(movements.blocksCantBreak.has(registry.blocksByName.birch_leaves.id), false);
    assert.equal(movements.blocksCantBreak.has(registry.blocksByName.oak_log.id), true);
    assert.equal(movements.blocksCantBreak.has(registry.blocksByName.dirt.id), true);
    assert.equal(restored, 'previous movements');
    assert.equal(bot.pathfinder.movements, 'previous movements');
});

test('walks to dropped wood that was not picked up', async () => {
    addTree(world, vec(0, 64, 0), { height: 4 });
    const bot = createBot({ world, items: [AXE], pickupOnDig: false });
    const drop = {
        id: 7,
        position: vec(1, 64, 0),
        getDroppedItem: () => ({ name: 'oak_log' }),
    };
    bot.onGoto = (goal) => {
        if (goal instanceof GoalFollow && goal.entity === drop) {
            bot.addItem('oak_log', 4);
            bot.entities = [];
        }
    };
    bot.entities = [drop];

    await bot.chop.start();

    assert.ok(bot.gotoGoals.some((goal) => goal instanceof GoalFollow && goal.range === 0));
    assert.ok(bot.chatMessages.includes('I collected the wood. Looking for the next tree.'));
});

test('stops when the wood cannot be collected and the inventory is full', async () => {
    addTree(world, vec(0, 64, 0));
    const bot = createBot({
        world,
        items: [AXE],
        pickupOnDig: false,
        emptySlots: 0,
    });

    await bot.chop.start();

    assert.equal(
        bot.chatMessages.at(-1),
        'I chopped down one tree, but could not collect all the wood. Check inventory space and access to the drops.',
    );
    assert.equal(bot.chop.active, false);
});

test('keeps chopping when some wood is left behind but the inventory has room', async () => {
    addTree(world, vec(0, 64, 0));
    addTree(world, vec(5, 64, 3), { height: 4, log: 'birch_log' });
    // No free slot, but a partial oak stack and a partial birch stack can still grow.
    const bot = createBot({
        world,
        items: [
            AXE,
            { name: 'oak_log', type: 101, count: 10 },
            { name: 'birch_log', type: 104, count: 10 },
        ],
        pickupOnDig: false,
        emptySlots: 0,
    });

    await bot.chop.start();

    assert.equal(
        bot.chatMessages.filter(
            (m) => m === 'I found a tree. Going to it.',
        ).length,
        2,
    );
    assert.ok(
        !bot.chatMessages.includes(
            'I chopped down one tree, but could not collect all the wood. Check inventory space and access to the drops.',
        ),
    );
    assert.equal(
        bot.chatMessages.at(-1),
        'I cannot find a suitable tree within 10 blocks.',
    );
    assert.equal(bot.chop.active, false);
});

test('does not chase dropped logs that rest high above the tree base', async () => {
    addTree(world, vec(0, 64, 0), { height: 4 });
    const bot = createBot({ world, items: [AXE], pickupOnDig: false });
    bot.entities = [
        {
            id: 9,
            position: vec(0, 68, 0),
            getDroppedItem: () => ({ name: 'oak_log' }),
        },
    ];

    await bot.chop.start();

    assert.ok(!bot.gotoGoals.some((goal) => goal instanceof GoalFollow));
    assert.ok(
        bot.chatMessages.includes(
            'I could not collect all the logs of this tree. Looking for the next tree.',
        ),
    );
    assert.equal(bot.chop.active, false);
});

test('counts wood per tree correctly when a high drop is skipped', async () => {
    addTree(world, vec(0, 64, 0), { height: 3 });
    addTree(world, vec(5, 64, 3), { height: 4, log: 'birch_log' });
    const bot = createBot({ world, items: [AXE], pickupOnDig: false });
    const highOakDrop = {
        id: 1,
        position: vec(0, 68, 0),
        getDroppedItem: () => ({ name: 'oak_log' }),
    };
    const birchDrop = {
        id: 2,
        position: vec(5, 64, 3),
        getDroppedItem: () => ({ name: 'birch_log' }),
    };
    bot.entities = [highOakDrop, birchDrop];
    bot.onGoto = (goal) => {
        if (goal instanceof GoalFollow && goal.entity === birchDrop) {
            bot.addItem('birch_log', 4);
            bot.entities = [highOakDrop];
        }
    };

    await bot.chop.start();

    assert.equal(bot.inventory.count(101), 0);
    assert.equal(bot.inventory.count(104), 4);
    const messages = bot.chatMessages;
    assert.ok(
        messages.indexOf(
            'I could not collect all the logs of this tree. Looking for the next tree.',
        ) <
            messages.indexOf(
                'I collected the wood. Looking for the next tree.',
            ),
    );
    assert.equal(messages.at(-1), 'I cannot find a suitable tree within 10 blocks.');
});

test('stop interrupts the walk to the tree', async () => {
    addTree(world, vec(0, 64, 0));
    const bot = createBot({ world, items: [AXE] });
    const arrival = deferred();
    bot.onGoto = () => arrival.promise;

    const task = bot.chop.start();
    assert.equal(bot.chop.active, true);

    bot.chop.stop();
    arrival.resolve();
    await task;

    assert.deepEqual(bot.dug, []);
    assert.equal(bot.chop.active, false);
    assert.equal(bot.stopDiggingCalls, 1);
    assert.deepEqual(bot.pathfinder.goals, [null]);
    assert.equal(bot.pathfinder.movements, 'previous movements');
    assert.deepEqual(bot.chatMessages, [
        'I found a tree. Going to it.',
        'Stopped chopping.',
    ]);
});

const SKIP_MESSAGE =
    'I could not finish chopping the tree. It may be unreachable or require dirt or cobblestone to climb. Skipping it.';

test('skips a tree that cannot be reached and finishes when no other tree is left', async (t) => {
    t.mock.method(console, 'error', () => {});
    addTree(world, vec(0, 64, 0));
    const bot = createBot({ world, items: [AXE] });
    bot.onGoto = async () => {
        throw new Error('No path to the goal!');
    };

    await bot.chop.start();

    assert.deepEqual(bot.chatMessages, [
        'I found a tree. Going to it.',
        SKIP_MESSAGE,
        'I cannot find another reachable tree within 10 blocks.',
    ]);
    // The unreachable tree is tried exactly once, never re-selected.
    assert.equal(bot.gotoGoals.length, 1);
    assert.equal(bot.chop.active, false);
    assert.equal(bot.pathfinder.movements, 'previous movements');
});

test('skips a tree whose upper log cannot be reached and does not pick it again', async (t) => {
    t.mock.method(console, 'error', () => {});
    addTree(world, vec(0, 64, 0), { height: 6 });
    const bot = createBot({ world, items: [AXE] });
    bot.canDigBlock = (block) => block.position.y < 68;

    await bot.chop.start();

    assert.deepEqual(bot.dug, [
        [0, 64, 0],
        [0, 65, 0],
        [0, 66, 0],
        [0, 67, 0],
    ]);
    assert.ok(bot.chatMessages.includes(SKIP_MESSAGE));
    assert.equal(
        bot.chatMessages.at(-1),
        'I cannot find another reachable tree within 10 blocks.',
    );
    assert.equal(bot.chop.active, false);
});

test('skips an unreachable tree and chops the next reachable one', async (t) => {
    t.mock.method(console, 'error', () => {});
    addTree(world, vec(0, 64, 0), { height: 3 });
    addTree(world, vec(5, 64, 3), { height: 4, log: 'birch_log' });
    const bot = createBot({ world, items: [AXE] });
    bot.onGoto = async (goal) => {
        if (goal.x === 0 && goal.z === 0) {
            throw new Error('No path to the goal!');
        }
    };

    await bot.chop.start();

    assert.equal(bot.inventory.count(101), 0);
    assert.equal(bot.inventory.count(104), 4);
    assert.deepEqual(bot.dug[0], [5, 64, 3]);
    assert.equal(
        bot.chatMessages.filter((m) => m === SKIP_MESSAGE).length,
        1,
    );
    assert.equal(
        bot.chatMessages.at(-1),
        'I cannot find another reachable tree within 10 blocks.',
    );
    assert.equal(bot.chop.active, false);
});

test('terminates when every tree in range is unreachable, trying each only once', async (t) => {
    t.mock.method(console, 'error', () => {});
    addTree(world, vec(0, 64, 0));
    addTree(world, vec(4, 64, 3));
    addTree(world, vec(-4, 64, 6), { log: 'birch_log' });
    const bot = createBot({ world, items: [AXE] });
    bot.onGoto = async () => {
        throw new Error('No path to the goal!');
    };

    await bot.chop.start();

    assert.equal(bot.gotoGoals.length, 3);
    assert.equal(
        bot.chatMessages.filter((m) => m === SKIP_MESSAGE).length,
        3,
    );
    assert.equal(
        bot.chatMessages.at(-1),
        'I cannot find another reachable tree within 10 blocks.',
    );
    assert.equal(bot.chop.active, false);
});

test('skipped trees are forgotten on every new chop command', async (t) => {
    t.mock.method(console, 'error', () => {});
    addTree(world, vec(0, 64, 0), { height: 3 });
    const bot = createBot({ world, items: [AXE] });
    bot.onGoto = async () => {
        throw new Error('No path to the goal!');
    };

    await bot.chop.start();
    assert.deepEqual(bot.dug, []);

    // Same tree, reachable now: a fresh start() must try it again.
    bot.onGoto = undefined;
    await bot.chop.start();

    assert.deepEqual(bot.dug, [
        [0, 64, 0],
        [0, 65, 0],
        [0, 66, 0],
    ]);
    assert.equal(bot.inventory.count(101), 3);
});

test('a tree that is still standing after chopping is skipped instead of looping forever', async (t) => {
    t.mock.method(console, 'error', () => {});
    addTree(world, vec(0, 64, 0), { height: 3 });
    const bot = createBot({ world, items: [AXE] });
    // The server silently refuses to break the logs: they stay in the world.
    bot.dig = async () => {};

    await bot.chop.start();

    assert.equal(bot.gotoGoals.length, 1);
    assert.ok(bot.chatMessages.includes(SKIP_MESSAGE));
    assert.equal(
        bot.chatMessages.at(-1),
        'I cannot find another reachable tree within 10 blocks.',
    );
    assert.equal(bot.chop.active, false);
});

test('stop during a failing walk does not skip or report anything extra', async (t) => {
    t.mock.method(console, 'error', () => {});
    addTree(world, vec(0, 64, 0));
    const bot = createBot({ world, items: [AXE] });
    const arrival = deferred();
    bot.onGoto = () => arrival.promise;

    const task = bot.chop.start();
    bot.chop.stop();
    arrival.reject(new Error('The goal was changed before it could be completed!'));
    await task;

    assert.deepEqual(bot.chatMessages, [
        'I found a tree. Going to it.',
        'Stopped chopping.',
    ]);
    assert.equal(bot.chop.active, false);
});
