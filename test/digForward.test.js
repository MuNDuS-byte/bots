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
