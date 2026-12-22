'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const {
    vec,
    key,
    Movements,
    GoalBlock,
    installPathfinderMock,
    deferred,
} = require('./helpers');

installPathfinderMock();
const digForwardPlugin = require('../terrain-bot/digForward');

const PICKAXE_ID = 300;
const registry = {
    items: {
        [PICKAXE_ID]: { name: 'iron_pickaxe' },
        301: { name: 'iron_shovel' },
    },
};

const BLOCK_TYPES = {
    air: { boundingBox: 'empty', diggable: false },
    dirt: { boundingBox: 'block', diggable: true, material: 'mineable/shovel', handTime: 750 },
    stone: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/pickaxe',
        harvestTools: { [PICKAXE_ID]: true },
        handTime: 7500,
    },
    oak_slab: { boundingBox: 'block', diggable: true, material: 'mineable/axe', handTime: 3000 },
    bedrock: { boundingBox: 'block', diggable: false },
    water: { boundingBox: 'empty', diggable: false },
    lava: { boundingBox: 'empty', diggable: false },
};

function createWorld() {
    const blocks = new Map();
    let unloaded = false;
    return {
        set(position, name, properties = {}) {
            blocks.set(key(position), { name, properties });
        },
        remove(position) {
            blocks.delete(key(position));
        },
        unload() {
            unloaded = true;
        },
        blockAt(position) {
            if (unloaded) return null;
            const p = position.floored();
            const { name, properties } = blocks.get(key(p)) || {
                name: 'air',
                properties: {},
            };
            const type = BLOCK_TYPES[name];
            return {
                name,
                position: p,
                boundingBox: type.boundingBox,
                diggable: type.diggable,
                material: type.material,
                harvestTools: type.harvestTools,
                getProperties: () => properties,
                digTime(itemType) {
                    if (itemType === PICKAXE_ID && type.material === 'mineable/pickaxe') {
                        return 400;
                    }
                    return type.handTime;
                },
            };
        },
    };
}

function createBot({ world, items = [], yaw = 0 } = {}) {
    const bot = {
        registry,
        chatMessages: [],
        dug: [],
        equipped: [],
        gotoGoals: [],
        stopDiggingCalls: 0,
        entity: {
            position: vec(0.5, 64, 0.5),
            yaw,
            isInWater: false,
            isInLava: false,
        },
        entities: {},
        chat(message) {
            bot.chatMessages.push(message);
        },
        pathfinder: {
            movements: 'previous movements',
            goals: [],
            setMovements(movements) {
                this.movements = movements;
            },
            setGoal(goal) {
                this.goals.push(goal);
            },
            goto: async (goal) => {
                bot.gotoGoals.push([goal.x, goal.y, goal.z]);
                if (bot.onGoto) await bot.onGoto(goal);
                bot.entity.position = vec(goal.x + 0.5, goal.y, goal.z + 0.5);
            },
        },
        blockAt: (position) => world.blockAt(position),
        canDigBlock: () => true,
        equip: async (item, destination) => {
            bot.equipped.push([item.name, destination]);
        },
        lookAt: async () => {},
        dig: async (block) => {
            if (bot.onDig) await bot.onDig(block);
            bot.dug.push(block.position.toArray());
            world.remove(block.position);
        },
        stopDigging() {
            bot.stopDiggingCalls++;
        },
        inventory: { items: () => items },
    };
    bot.entities.self = bot.entity;
    digForwardPlugin(bot);
    return bot;
}

const CANNOT_DIG = 'I cannot dig in such conditions.';
const NO_BLOCKS = 'There are no blocks to break in front of me.';
const NO_PICKAXE =
    'There is stone in front of me, but I do not have a pickaxe. Please give me a pickaxe.';
const PICKAXE = { name: 'iron_pickaxe', type: PICKAXE_ID };

let world;
beforeEach(() => {
    world = createWorld();
});

test('registers an inactive dig forward task', () => {
    const bot = createBot({ world });
    assert.equal(bot.digForward.active, false);
    assert.equal(typeof bot.digForward.start, 'function');
    assert.equal(typeof bot.digForward.stop, 'function');
});

test('stop reports when the bot is not digging', () => {
    const bot = createBot({ world });
    bot.digForward.stop();
    assert.deepEqual(bot.chatMessages, ['I am not digging.']);
    assert.equal(bot.stopDiggingCalls, 0);
});

test('digs a four-block-high tunnel and walks into it until nothing is left', async () => {
    // yaw 0 faces north (negative Z).
    world.set(vec(0, 64, -1), 'dirt');
    world.set(vec(0, 65, -1), 'dirt');
    world.set(vec(0, 66, -1), 'dirt');
    world.set(vec(0, 67, -1), 'dirt');
    world.set(vec(0, 64, -2), 'dirt');
    const bot = createBot({ world });

    await bot.digForward.start();

    assert.deepEqual(bot.dug, [
        [0, 64, -1],
        [0, 65, -1],
        [0, 66, -1],
        [0, 67, -1],
        [0, 64, -2],
    ]);
    assert.deepEqual(bot.gotoGoals, [
        [0, 64, -1],
        [0, 64, -2],
    ]);
    assert.deepEqual(bot.chatMessages, [NO_BLOCKS]);
    assert.equal(bot.digForward.active, false);
});

test('digs in the direction the bot is facing', async () => {
    // yaw PI/2 faces west (negative X).
    world.set(vec(-1, 65, 0), 'dirt');
    world.set(vec(0, 64, -1), 'dirt');
    const bot = createBot({ world, yaw: Math.PI / 2 });

    await bot.digForward.start();

    assert.deepEqual(bot.dug, [[-1, 65, 0]]);
});

test('walks up to the first block that can be dug', async () => {
    world.set(vec(0, 64, -3), 'dirt');
    const bot = createBot({ world });

    await bot.digForward.start();

    assert.deepEqual(bot.gotoGoals, [
        [0, 64, -2],
        [0, 64, -3],
    ]);
    assert.deepEqual(bot.dug, [[0, 64, -3]]);
});

test('reports when there is nothing to dig within 10 blocks', async () => {
    world.set(vec(0, 64, -11), 'dirt');
    const bot = createBot({ world });

    await bot.digForward.start();

    assert.deepEqual(bot.chatMessages, [NO_BLOCKS]);
    assert.deepEqual(bot.gotoGoals, []);
});

test('does not try to dig unbreakable or unloaded blocks', async () => {
    world.set(vec(0, 64, -1), 'bedrock');
    world.set(vec(0, 65, -1), 'bedrock');
    world.set(vec(0, 66, -1), 'bedrock');
    world.set(vec(0, 67, -1), 'bedrock');
    const bot = createBot({ world });
    await bot.digForward.start();
    assert.deepEqual(bot.chatMessages, [NO_BLOCKS]);

    world.unload();
    const other = createBot({ world });
    await other.digForward.start();
    assert.deepEqual(other.chatMessages, [NO_BLOCKS]);
});

test('asks for a pickaxe when stone is ahead and it has none', async () => {
    world.set(vec(0, 64, -1), 'stone');
    const bot = createBot({ world, items: [{ name: 'stick', type: 280 }] });

    await bot.digForward.start();

    assert.deepEqual(bot.chatMessages, [NO_PICKAXE]);
    assert.deepEqual(bot.dug, []);
    assert.equal(bot.digForward.active, false);
});

test('equips a pickaxe to dig stone', async () => {
    world.set(vec(0, 64, -1), 'stone');
    const bot = createBot({ world, items: [{ name: 'stick', type: 280 }, PICKAXE] });

    await bot.digForward.start();

    assert.deepEqual(bot.equipped, [['iron_pickaxe', 'hand']]);
    assert.deepEqual(bot.dug, [[0, 64, -1]]);
});

test('does not equip a tool that does not dig faster than a hand', async () => {
    world.set(vec(0, 64, -1), 'dirt');
    const bot = createBot({ world, items: [PICKAXE] });

    await bot.digForward.start();

    assert.deepEqual(bot.equipped, []);
    assert.deepEqual(bot.dug, [[0, 64, -1]]);
});

const dangers = {
    'water next to the tunnel': (w) => w.set(vec(1, 64, -1), 'water'),
    'lava above the tunnel': (w) => w.set(vec(0, 68, -1), 'lava'),
    'a waterlogged block next to the tunnel': (w) =>
        w.set(vec(0, 65, -2), 'oak_slab', { waterlogged: true }),
};

for (const [name, setup] of Object.entries(dangers)) {
    test(`refuses to dig with ${name}`, async () => {
        world.set(vec(0, 64, -1), 'dirt');
        setup(world);
        const bot = createBot({ world });

        await bot.digForward.start();

        assert.deepEqual(bot.chatMessages, [CANNOT_DIG]);
        assert.deepEqual(bot.dug, []);
    });
}

test('refuses to dig while standing in water or lava', async () => {
    for (const liquid of ['isInWater', 'isInLava']) {
        world.set(vec(0, 64, -1), 'dirt');
        const bot = createBot({ world });
        bot.entity[liquid] = true;

        await bot.digForward.start();

        assert.deepEqual(bot.chatMessages, [CANNOT_DIG], liquid);
        assert.deepEqual(bot.dug, [], liquid);
    }
});

test('stops when liquid appears after a block is dug', async () => {
    world.set(vec(0, 64, -1), 'dirt');
    world.set(vec(0, 65, -1), 'dirt');
    const bot = createBot({ world });
    bot.onDig = () => world.set(vec(0, 64, -2), 'water');

    await bot.digForward.start();

    assert.deepEqual(bot.dug, [[0, 64, -1]]);
    assert.deepEqual(bot.chatMessages, [CANNOT_DIG]);
});

test('refuses to dig with a hostile mob ahead', async () => {
    world.set(vec(0, 64, -1), 'dirt');
    const bot = createBot({ world });
    bot.entities.zombie = { type: 'hostile', position: vec(0.5, 64, -3.5) };

    await bot.digForward.start();

    assert.deepEqual(bot.chatMessages, [CANNOT_DIG]);
    assert.deepEqual(bot.dug, []);
});

test('ignores passive mobs and hostile mobs behind it', async () => {
    world.set(vec(0, 64, -1), 'dirt');
    const bot = createBot({ world });
    bot.entities.cow = { type: 'animal', position: vec(0.5, 64, -2.5) };
    bot.entities.zombie = { type: 'hostile', position: vec(0.5, 64, 5.5) };
    bot.entities.skeleton = { type: 'hostile', position: vec(0.5, 64, -20) };

    await bot.digForward.start();

    assert.deepEqual(bot.dug, [[0, 64, -1]]);
    assert.deepEqual(bot.chatMessages, [NO_BLOCKS]);
});

test('uses safe movements while digging and restores the old ones', async () => {
    world.set(vec(0, 64, -3), 'dirt');
    const bot = createBot({ world });
    let movements;
    bot.onGoto = () => {
        movements = bot.pathfinder.movements;
    };

    await bot.digForward.start();

    assert.ok(movements instanceof Movements);
    assert.equal(movements.canDig, false);
    assert.equal(movements.allowParkour, false);
    assert.equal(movements.allow1by1towers, false);
    assert.deepEqual(movements.scafoldingBlocks, []);
    assert.equal(bot.pathfinder.movements, 'previous movements');
});

test('stop interrupts digging', async () => {
    world.set(vec(0, 64, -3), 'dirt');
    const bot = createBot({ world });
    const arrival = deferred();
    bot.onGoto = () => arrival.promise;

    const task = bot.digForward.start();
    assert.equal(bot.digForward.active, true);

    bot.digForward.stop();
    arrival.resolve();
    await task;

    assert.deepEqual(bot.dug, []);
    assert.equal(bot.digForward.active, false);
    assert.equal(bot.stopDiggingCalls, 1);
    assert.deepEqual(bot.pathfinder.goals, [null]);
    assert.equal(bot.pathfinder.movements, 'previous movements');
    assert.deepEqual(bot.chatMessages, ['Stopped digging.']);
});

test('reports unexpected errors', async (t) => {
    t.mock.method(console, 'error', () => {});
    world.set(vec(0, 64, -1), 'dirt');
    const bot = createBot({ world });
    bot.onDig = async () => {
        throw new Error('Digging aborted');
    };

    await bot.digForward.start();

    assert.deepEqual(bot.chatMessages, ['I could not continue digging forward.']);
    assert.equal(bot.digForward.active, false);
});

test('GoalBlock targets are whole block coordinates', async () => {
    world.set(vec(0, 64, -2), 'dirt');
    const bot = createBot({ world });
    let goal;
    bot.onGoto = (g) => {
        goal ??= g;
    };

    await bot.digForward.start();

    assert.ok(goal instanceof GoalBlock);
    assert.ok([goal.x, goal.y, goal.z].every(Number.isInteger));
});

test('digs custom height, width, and distance without touching blocks outside exact bounds', async () => {
    // Facing north (-z), right is +x. Solid 7-wide x 6-high x 5-deep block volume ahead.
    for (let z = -1; z >= -5; z--) {
        for (let x = -3; x <= 3; x++) {
            for (let y = 64; y < 70; y++) {
                world.set(vec(x, y, z), 'dirt');
            }
        }
    }

    const bot = createBot({ world });
    await bot.digForward.start(2, 3, 3);

    // width=3 -> lat offsets [0, 1, -1] along +x; height=2 -> y=64..65; distance=3 -> z=-1..-3
    assert.equal(bot.dug.length, 18);
    for (let z = -1; z >= -3; z--) {
        for (let x = -1; x <= 1; x++) {
            for (let y = 64; y <= 65; y++) {
                assert.equal(world.blockAt(vec(x, y, z)).name, 'air');
            }
            // Above height remains untouched
            assert.equal(world.blockAt(vec(x, 66, z)).name, 'dirt');
        }
        // Outside width (x = -2 and x = 2) remains untouched
        assert.equal(world.blockAt(vec(-2, 64, z)).name, 'dirt');
        assert.equal(world.blockAt(vec(2, 64, z)).name, 'dirt');
    }
    // Beyond distance (z = -4) remains untouched
    assert.equal(world.blockAt(vec(0, 64, -4)).name, 'dirt');
    assert.equal(bot.digForward.active, false);
    assert.equal(bot.pathfinder.movements, 'previous movements');
    assert.deepEqual(bot.chatMessages, ['Finished digging forward (3 blocks).']);
});

test('orients tunnel width perpendicular to all four cardinal facing directions', async () => {
    const cases = [
        // [label, yaw, forwardVec, rightVec]
        ['north', 0, [0, -1], [1, 0]],
        ['south', Math.PI, [0, 1], [-1, 0]],
        ['west', Math.PI / 2, [-1, 0], [0, -1]],
        ['east', -Math.PI / 2, [1, 0], [0, 1]],
    ];

    for (const [label, yaw, [fx, fz], [rx, rz]] of cases) {
        const dirWorld = createWorld();
        // Place solid blocks around the tunnel and just outside width=3 (lat=-2..+2) and distance=2 (step=1..3)
        for (let step = 1; step <= 3; step++) {
            for (let lat = -2; lat <= 2; lat++) {
                for (let y = 64; y <= 66; y++) {
                    dirWorld.set(
                        vec(fx * step + rx * lat, y, fz * step + rz * lat),
                        'dirt',
                    );
                }
            }
        }

        const bot = createBot({ world: dirWorld, yaw });
        await bot.digForward.start(2, 3, 2);

        assert.equal(bot.dug.length, 12, `${label}: expected 2*3*2 dug blocks`);
        for (let step = 1; step <= 2; step++) {
            for (const lat of [-1, 0, 1]) {
                assert.equal(
                    dirWorld.blockAt(vec(fx * step + rx * lat, 64, fz * step + rz * lat)).name,
                    'air',
                    `${label}: expected inside block dug`,
                );
                assert.equal(
                    dirWorld.blockAt(vec(fx * step + rx * lat, 66, fz * step + rz * lat)).name,
                    'dirt',
                    `${label}: expected block above height untouched`,
                );
            }
            for (const outLat of [-2, 2]) {
                assert.equal(
                    dirWorld.blockAt(vec(fx * step + rx * outLat, 64, fz * step + rz * outLat)).name,
                    'dirt',
                    `${label}: expected block outside width untouched`,
                );
            }
        }
        assert.equal(
            dirWorld.blockAt(vec(fx * 3, 64, fz * 3)).name,
            'dirt',
            `${label}: expected block beyond distance untouched`,
        );
    }
});

test('supports boundary dimensions (height 1/6, width 1/7, distance 1 and > SEARCH_DISTANCE)', async () => {
    // Max height=6, max width=7, distance=1 (singular '1 block')
    for (let z = -1; z >= -2; z--) {
        for (let x = -4; x <= 4; x++) {
            for (let y = 64; y < 70; y++) {
                world.set(vec(x, y, z), 'dirt');
            }
        }
    }
    const botMax = createBot({ world });
    await botMax.digForward.start(6, 7, 1);
    assert.equal(botMax.dug.length, 42);
    assert.equal(world.blockAt(vec(-3, 69, -1)).name, 'air');
    assert.equal(world.blockAt(vec(3, 69, -1)).name, 'air');
    assert.equal(world.blockAt(vec(-4, 64, -1)).name, 'dirt');
    assert.equal(world.blockAt(vec(4, 64, -1)).name, 'dirt');
    assert.equal(world.blockAt(vec(0, 64, -2)).name, 'dirt');
    assert.deepEqual(botMax.chatMessages, [
        'Finished digging forward (1 block).',
    ]);

    // Height=1, width=2, distance=12 (> SEARCH_DISTANCE=10)
    const longWorld = createWorld();
    for (let z = -1; z >= -15; z--) {
        longWorld.set(vec(0, 64, z), 'dirt');
        longWorld.set(vec(1, 64, z), 'dirt');
        longWorld.set(vec(2, 64, z), 'dirt');
    }
    const botLong = createBot({ world: longWorld });
    await botLong.digForward.start(1, 2, 12);
    assert.equal(botLong.dug.length, 24);
    assert.equal(longWorld.blockAt(vec(1, 64, -12)).name, 'air');
    assert.equal(longWorld.blockAt(vec(2, 64, -12)).name, 'dirt');
    assert.equal(longWorld.blockAt(vec(0, 64, -13)).name, 'dirt');
    assert.deepEqual(botLong.chatMessages, [
        'Finished digging forward (12 blocks).',
    ]);
});

test('handles air gaps, unbreakable side blocks, and unreachable corner side-steps safely', async () => {
    // 1. Small air gap within maxDistance finishes cleanly without touching blocks past maxDistance
    world.set(vec(0, 64, -3), 'dirt');
    world.set(vec(0, 64, -6), 'dirt');
    const botGap = createBot({ world });
    await botGap.digForward.start(2, 3, 5);
    assert.deepEqual(botGap.dug, [[0, 64, -3]]);
    assert.equal(world.blockAt(vec(0, 64, -6)).name, 'dirt');
    assert.deepEqual(botGap.chatMessages, ['Finished digging forward (5 blocks).']);

    // 2. Air gap larger than SEARCH_DISTANCE=10 inside maxDistance=15 reports no blocks instead of false finish
    const bigGapWorld = createWorld();
    bigGapWorld.set(vec(0, 64, -1), 'dirt');
    bigGapWorld.set(vec(0, 64, -14), 'dirt');
    const botBigGap = createBot({ world: bigGapWorld });
    await botBigGap.digForward.start(2, 1, 15);
    assert.deepEqual(botBigGap.dug, [[0, 64, -1]]);
    assert.deepEqual(botBigGap.chatMessages, [NO_BLOCKS]);

    // 3. Unbreakable side bedrock is skipped while tunnel continues forward
    const obstacleWorld = createWorld();
    obstacleWorld.set(vec(0, 64, -1), 'dirt');
    obstacleWorld.set(vec(1, 64, -1), 'bedrock');
    obstacleWorld.set(vec(-1, 64, -1), 'dirt');
    obstacleWorld.set(vec(0, 64, -2), 'dirt');
    const botObs = createBot({ world: obstacleWorld });
    await botObs.digForward.start(2, 3, 2);
    assert.equal(obstacleWorld.blockAt(vec(1, 64, -1)).name, 'bedrock');
    assert.equal(obstacleWorld.blockAt(vec(-1, 64, -1)).name, 'air');
    assert.equal(obstacleWorld.blockAt(vec(0, 64, -2)).name, 'air');
    assert.deepEqual(botObs.chatMessages, ['Finished digging forward (2 blocks).']);

    // 4. Side block initially out of reach triggers a lateral step inside cleared space
    const wideWorld = createWorld();
    wideWorld.set(vec(0, 64, -1), 'dirt');
    wideWorld.set(vec(3, 64, -1), 'dirt');
    const botReach = createBot({ world: wideWorld });
    botReach.canDigBlock = (b) =>
        b.position.offset(0.5, 0.5, 0.5).distanceTo(botReach.entity.position) <= 2.5;
    await botReach.digForward.start(2, 7, 1);
    assert.equal(wideWorld.blockAt(vec(0, 64, -1)).name, 'air');
    assert.equal(wideWorld.blockAt(vec(3, 64, -1)).name, 'air');
});

test('rejects invalid height, width, or distance passed directly to start()', async () => {
    world.set(vec(0, 64, -1), 'dirt');
    const invalidArgs = [
        [0, 1, 5],
        [7, 1, 5],
        [-1, 1, 5],
        [2.5, 1, 5],
        [2, 0, 5],
        [2, 8, 5],
        [2, -1, 5],
        [2, 1.5, 5],
        [2, 3, 0],
        [2, 3, -3],
        [2, 3, 3.5],
        ['2', 3, 5],
    ];

    for (const [h, w, d] of invalidArgs) {
        const bot = createBot({ world });
        await bot.digForward.start(h, w, d);
        assert.deepEqual(bot.dug, []);
        assert.equal(bot.digForward.active, false);
        assert.equal(bot.pathfinder.movements, 'previous movements');
        assert.deepEqual(bot.chatMessages, [
            'Usage: dig forward [<height> <width> <distance>] [<north|south|east|west>] (positive integers, height 1-6, width 1-7).',
        ]);
    }
});

test('digs along explicit cardinal directions overriding bot yaw', async () => {
    const cases = [
        ['north', Math.PI, [0, -1], [1, 0]],
        ['south', 0, [0, 1], [-1, 0]],
        ['east', Math.PI / 2, [1, 0], [0, 1]],
        ['west', -Math.PI / 2, [-1, 0], [0, -1]],
    ];

    for (const [direction, yaw, [fx, fz], [rx, rz]] of cases) {
        const dirWorld = createWorld();
        dirWorld.set(vec(fx, 64, fz), 'dirt');
        dirWorld.set(vec(fx + rx, 64, fz + rz), 'dirt');
        dirWorld.set(vec(fx - rx, 64, fz - rz), 'dirt');
        // Opposite direction block must remain untouched.
        dirWorld.set(vec(-fx, 64, -fz), 'dirt');

        const bot = createBot({ world: dirWorld, yaw });
        await bot.digForward.start(1, 3, 1, direction);

        assert.equal(dirWorld.blockAt(vec(fx, 64, fz)).name, 'air', direction);
        assert.equal(
            dirWorld.blockAt(vec(fx + rx, 64, fz + rz)).name,
            'air',
            direction,
        );
        assert.equal(
            dirWorld.blockAt(vec(fx - rx, 64, fz - rz)).name,
            'air',
            direction,
        );
        assert.equal(
            dirWorld.blockAt(vec(-fx, 64, -fz)).name,
            'dirt',
            direction,
        );
        assert.deepEqual(bot.chatMessages, [
            'Finished digging forward (1 block).',
        ]);
    }
});

test('supports short direction aliases with uppercase and surrounding whitespace', async () => {
    const cases = [
        ['  N  ', [0, -1]],
        [' S ', [0, 1]],
        ['E', [1, 0]],
        ['  w', [-1, 0]],
    ];

    for (const [alias, [fx, fz]] of cases) {
        const aliasWorld = createWorld();
        aliasWorld.set(vec(fx, 64, fz), 'dirt');
        const bot = createBot({ world: aliasWorld, yaw: Math.PI / 2 });

        await bot.digForward.start(1, 1, 1, alias);

        assert.deepEqual(bot.dug, [[fx, 64, fz]], alias);
        assert.deepEqual(
            bot.chatMessages,
            ['Finished digging forward (1 block).'],
            alias,
        );
    }
});

test('rejects invalid explicit directions passed to start()', async () => {
    world.set(vec(0, 64, -1), 'dirt');
    const invalidDirections = [
        'up',
        'diagonal',
        'toString',
        '__proto__',
        '',
        123,
    ];

    for (const direction of invalidDirections) {
        const bot = createBot({ world });
        await bot.digForward.start(2, 1, 1, direction);
        assert.deepEqual(bot.dug, [], String(direction));
        assert.equal(bot.digForward.active, false, String(direction));
        assert.equal(
            bot.pathfinder.movements,
            'previous movements',
            String(direction),
        );
        assert.deepEqual(
            bot.chatMessages,
            [
                'Usage: dig forward [<height> <width> <distance>] [<north|south|east|west>] (positive integers, height 1-6, width 1-7).',
            ],
            String(direction),
        );
    }
});

test('falls back to bot.entity.yaw when explicit direction is omitted', async () => {
    // Explicit yaw facing east (-PI/2)
    world.set(vec(1, 64, 0), 'dirt');
    const eastBot = createBot({ world, yaw: -Math.PI / 2 });
    await eastBot.digForward.start(1, 1, 1);
    assert.deepEqual(eastBot.dug, [[1, 64, 0]]);

    // Undefined yaw defaults to north (0, -1)
    world.set(vec(0, 64, -1), 'dirt');
    const undefBot = createBot({ world, yaw: undefined });
    await undefBot.digForward.start(1, 1, 1);
    assert.deepEqual(undefBot.dug, [[0, 64, -1]]);
});
