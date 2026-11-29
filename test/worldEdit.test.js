'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const {
    vec,
    key,
    Movements,
    GoalNear,
    installPathfinderMock,
    deferred,
} = require('./helpers');

installPathfinderMock();
const worldEditPlugin = require('../terrain-bot/worldEdit');

const WOODEN_PICKAXE = { name: 'wooden_pickaxe', type: 270 };
const STONE_PICKAXE = { name: 'stone_pickaxe', type: 274 };
const IRON_PICKAXE = { name: 'iron_pickaxe', type: 257 };
const DIAMOND_PICKAXE = { name: 'diamond_pickaxe', type: 278 };
const IRON_SHOVEL = { name: 'iron_shovel', type: 256 };
const DIAMOND_SHOVEL = { name: 'diamond_shovel', type: 277 };
const NETHERITE_SHOVEL = { name: 'netherite_shovel', type: 744 };
const IRON_AXE = { name: 'iron_axe', type: 258 };
const DIAMOND_AXE = { name: 'diamond_axe', type: 279 };
const SHEARS = { name: 'shears', type: 359 };
const STICK = { name: 'stick', type: 280 };

const BLOCK_TYPES = {
    air: { boundingBox: 'empty', diggable: false, handTime: 0 },
    cave_air: { boundingBox: 'empty', diggable: false, handTime: 0 },
    void_air: { boundingBox: 'empty', diggable: false, handTime: 0 },
    water: { boundingBox: 'empty', diggable: false, handTime: 0 },
    flowing_water: { boundingBox: 'empty', diggable: false, handTime: 0 },
    lava: { boundingBox: 'empty', diggable: false, handTime: 0 },
    flowing_lava: { boundingBox: 'empty', diggable: false, handTime: 0 },
    bubble_column: { boundingBox: 'empty', diggable: false, handTime: 0 },
    tall_grass: { boundingBox: 'empty', diggable: true, handTime: 0 },
    unknown_block: { boundingBox: 'block', diggable: true, unknown: true, handTime: 0 },
    bedrock: { boundingBox: 'block', diggable: false, handTime: Infinity },
    dirt: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/shovel',
        handTime: 750,
        digTimes: {
            [IRON_SHOVEL.type]: 150,
            [DIAMOND_SHOVEL.type]: 100,
            [NETHERITE_SHOVEL.type]: 90,
        },
    },
    sand: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/shovel',
        handTime: 750,
        digTimes: {
            [IRON_SHOVEL.type]: 150,
            [DIAMOND_SHOVEL.type]: 100,
        },
    },
    stone: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/pickaxe',
        harvestTools: {
            [WOODEN_PICKAXE.type]: true,
            [STONE_PICKAXE.type]: true,
            [IRON_PICKAXE.type]: true,
            [DIAMOND_PICKAXE.type]: true,
        },
        handTime: 7500,
        digTimes: {
            [WOODEN_PICKAXE.type]: 1150,
            [STONE_PICKAXE.type]: 600,
            [IRON_PICKAXE.type]: 400,
            [DIAMOND_PICKAXE.type]: 300,
        },
    },
    iron_ore: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/pickaxe',
        harvestTools: {
            [STONE_PICKAXE.type]: true,
            [IRON_PICKAXE.type]: true,
            [DIAMOND_PICKAXE.type]: true,
        },
        handTime: 15000,
        digTimes: {
            [STONE_PICKAXE.type]: 1150,
            [IRON_PICKAXE.type]: 750,
            [DIAMOND_PICKAXE.type]: 600,
        },
    },
    diamond_ore: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/pickaxe',
        harvestTools: {
            [IRON_PICKAXE.type]: true,
            [DIAMOND_PICKAXE.type]: true,
        },
        handTime: 15000,
        digTimes: {
            [IRON_PICKAXE.type]: 750,
            [DIAMOND_PICKAXE.type]: 600,
        },
    },
    oak_log: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/axe',
        handTime: 3000,
        digTimes: {
            [IRON_AXE.type]: 500,
            [DIAMOND_AXE.type]: 400,
        },
    },
    oak_leaves: {
        boundingBox: 'block',
        diggable: true,
        material: 'leaves',
        handTime: 300,
        digTimes: {
            [SHEARS.type]: 50,
        },
    },
};

function createWorld() {
    const blocks = new Map();
    const unloadedPositions = new Set();

    return {
        set(position, name, options = {}) {
            const k = key(position);
            unloadedPositions.delete(k);
            blocks.set(k, { name, options });
        },
        setUnloaded(position) {
            const k = key(position);
            blocks.delete(k);
            unloadedPositions.add(k);
        },
        remove(position) {
            blocks.delete(key(position));
        },
        has(position) {
            return blocks.has(key(position));
        },
        getName(position) {
            return blocks.get(key(position))?.name ?? 'air';
        },
        blockAt(position) {
            const p = position.floored();
            const k = key(p);
            if (unloadedPositions.has(k)) return null;

            const entry = blocks.get(k) || { name: 'air', options: {} };
            const type = BLOCK_TYPES[entry.name];
            const { omitDigTime = false, digTime: customDigTime } = entry.options;

            const block = {
                name: entry.name,
                position: p,
                boundingBox: type.boundingBox,
                diggable: type.diggable,
                material: type.material,
                harvestTools: type.harvestTools,
                unknown: type.unknown,
            };

            if (!omitDigTime) {
                block.digTime =
                    customDigTime ||
                    ((itemType) => {
                        if (itemType != null && type.digTimes?.[itemType] !== undefined) {
                            return type.digTimes[itemType];
                        }
                        return type.handTime;
                    });
            }

            return block;
        },
    };
}

function createBot({ world, items = [], canDigBlock = () => true } = {}) {
    const bot = {
        chatMessages: [],
        dug: [],
        digArgs: [],
        equipped: [],
        lookAtCalls: [],
        gotoGoals: [],
        stopDiggingCalls: 0,
        entity: {
            position: vec(0.5, 64, 0.5),
        },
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
                bot.gotoGoals.push(goal);
                if (bot.onGoto) await bot.onGoto(goal);
                bot.entity.position = vec(goal.x + 0.5, goal.y, goal.z + 0.5);
            },
        },
        blockAt: (position) => world.blockAt(position),
        canDigBlock: (block) => canDigBlock(block, bot),
        equip: async (item, destination) => {
            if (bot.onEquip) await bot.onEquip(item, destination);
            bot.equipped.push([item.name, destination]);
        },
        lookAt: async (target, force) => {
            if (bot.onLookAt) await bot.onLookAt(target, force);
            bot.lookAtCalls.push({
                x: target.x,
                y: target.y,
                z: target.z,
                force,
            });
        },
        dig: async (block, forceLook) => {
            if (bot.onDig) await bot.onDig(block, forceLook);
            bot.dug.push(block.position.toArray());
            bot.digArgs.push(forceLook);
            world.remove(block.position);
        },
        stopDigging() {
            bot.stopDiggingCalls++;
            if (bot.onStopDigging) bot.onStopDigging();
        },
        inventory: { items: () => items },
    };
    worldEditPlugin(bot);
    return bot;
}

const USAGE_MESSAGE =
    'Usage: clear <x1> <y1> <z1> <x2> <y2> <z2> (integers in x y z order).';
const BUSY_MESSAGE = 'I am busy clearing a region. Use "stop clear" first.';

let world;
beforeEach(() => {
    world = createWorld();
});

test('registers an inactive worldEdit plugin and stop reports when inactive', () => {
    const bot = createBot({ world });
    assert.equal(bot.worldEdit.active, false);
    assert.equal(typeof bot.worldEdit.start, 'function');
    assert.equal(typeof bot.worldEdit.stop, 'function');

    bot.worldEdit.stop();
    assert.deepEqual(bot.chatMessages, ['I am not clearing a region.']);
    assert.equal(bot.worldEdit.active, false);
    assert.equal(bot.stopDiggingCalls, 0);
    assert.deepEqual(bot.pathfinder.goals, []);
});

test('rejects invalid arguments without starting', async () => {
    const invalidInputs = [
        [],
        [0, 64, 0, 1, 64],
        [0, 64.5, 0, 1, 64, 1],
        ['0', 64, 0, 1, 64, 1],
        [0, 64, 0, 1, NaN, 1],
        [0, 64, 0, 1, Infinity, 1],
        [0, 64, 0, null, 64, 1],
        [Number.MAX_SAFE_INTEGER + 1, 64, 0, 1, 64, 1],
    ];

    for (const args of invalidInputs) {
        world.set(vec(0, 64, 0), 'dirt');
        const bot = createBot({ world });

        await bot.worldEdit.start(...args);

        assert.deepEqual(bot.chatMessages, [USAGE_MESSAGE]);
        assert.equal(bot.worldEdit.active, false);
        assert.deepEqual(bot.dug, []);
        assert.equal(bot.pathfinder.movements, 'previous movements');
    }
});

test('announces volume for positive, negative, single-block, and reversed coordinates in strict x y z order', async () => {
    // Positive asymmetric coordinates: dx=2, dy=3, dz=4 -> 24 blocks.
    const botPos = createBot({ world });
    await botPos.worldEdit.start(1, 64, 2, 2, 66, 5);
    assert.deepEqual(botPos.chatMessages, [
        'Selected 24 blocks. Starting clearing.',
        'Finished clearing region (0 blocks cleared).',
    ]);

    // Negative coordinates: 3 * 3 * 3 = 27 blocks.
    world.set(vec(-2, -9, -3), 'dirt');
    const botNeg = createBot({ world });
    await botNeg.worldEdit.start(-3, -10, -4, -1, -8, -2);
    assert.deepEqual(botNeg.dug, [[-2, -9, -3]]);
    assert.deepEqual(botNeg.chatMessages, [
        'Selected 27 blocks. Starting clearing.',
        'Finished clearing region (1 blocks cleared).',
    ]);

    // Single block: 1 * 1 * 1 = 1 block.
    world.set(vec(5, 64, -3), 'dirt');
    const botSingle = createBot({ world });
    await botSingle.worldEdit.start(5, 64, -3, 5, 64, -3);
    assert.deepEqual(botSingle.dug, [[5, 64, -3]]);
    assert.deepEqual(botSingle.chatMessages, [
        'Selected 1 blocks. Starting clearing.',
        'Finished clearing region (1 blocks cleared).',
    ]);

    // Reversed coordinates in x y z order: (2, 66, 5) to (1, 64, 2) -> 24 blocks.
    // Place blocks specifically at (2, 66, 5) and (1, 64, 2) to verify bounds normalization.
    world.set(vec(2, 66, 5), 'dirt');
    world.set(vec(1, 64, 2), 'dirt');
    const botRev = createBot({ world });
    await botRev.worldEdit.start(2, 66, 5, 1, 64, 2);
    assert.deepEqual(botRev.dug, [
        [2, 66, 5],
        [1, 64, 2],
    ]);
    assert.deepEqual(botRev.chatMessages, [
        'Selected 24 blocks. Starting clearing.',
        'Finished clearing region (2 blocks cleared).',
    ]);
});

test('clears cuboid top-to-bottom (maxY..minY, minX..maxX, minZ..maxZ) and leaves outside blocks untouched', async () => {
    for (let y = 64; y <= 65; y++) {
        for (let x = 0; x <= 1; x++) {
            for (let z = 0; z <= 2; z++) {
                world.set(vec(x, y, z), 'dirt');
            }
        }
    }

    // Outside blocks on every side of the cuboid.
    const outsidePositions = [
        vec(-1, 64, 0),
        vec(2, 64, 0),
        vec(0, 63, 0),
        vec(0, 66, 0),
        vec(0, 64, -1),
        vec(0, 64, 3),
    ];
    for (const pos of outsidePositions) {
        world.set(pos, 'dirt');
    }

    const bot = createBot({ world });
    await bot.worldEdit.start(1, 64, 2, 0, 65, 0);

    assert.deepEqual(bot.dug, [
        [0, 65, 0],
        [0, 65, 1],
        [0, 65, 2],
        [1, 65, 0],
        [1, 65, 1],
        [1, 65, 2],
        [0, 64, 0],
        [0, 64, 1],
        [0, 64, 2],
        [1, 64, 0],
        [1, 64, 1],
        [1, 64, 2],
    ]);
    assert.deepEqual(bot.digArgs, Array(12).fill('ignore'));
    assert.deepEqual(bot.lookAtCalls[0], { x: 0.5, y: 65.5, z: 0.5, force: true });

    for (const pos of outsidePositions) {
        assert.equal(world.has(pos), true, `Expected outside block ${pos.toArray()} to remain`);
    }
    assert.deepEqual(bot.chatMessages, [
        'Selected 12 blocks. Starting clearing.',
        'Finished clearing region (12 blocks cleared).',
    ]);
});

test('selects best tool across materials and tiers via digTime', async () => {
    // Dirt & sand -> diamond_shovel > iron_shovel
    world.set(vec(0, 64, 0), 'dirt');
    world.set(vec(0, 64, 1), 'sand');
    // Stone & ore -> diamond_pickaxe > stone_pickaxe
    world.set(vec(0, 64, 2), 'stone');
    world.set(vec(0, 64, 3), 'iron_ore');
    // Oak log -> diamond_axe > iron_axe
    world.set(vec(0, 64, 4), 'oak_log');

    const bot = createBot({
        world,
        items: [
            IRON_SHOVEL,
            DIAMOND_SHOVEL,
            STONE_PICKAXE,
            DIAMOND_PICKAXE,
            IRON_AXE,
            DIAMOND_AXE,
        ],
    });

    await bot.worldEdit.start(0, 64, 0, 0, 64, 4);

    assert.deepEqual(bot.equipped, [
        ['diamond_shovel', 'hand'],
        ['diamond_shovel', 'hand'],
        ['diamond_pickaxe', 'hand'],
        ['diamond_pickaxe', 'hand'],
        ['diamond_axe', 'hand'],
    ]);
    assert.equal(bot.dug.length, 5);
    assert.deepEqual(bot.chatMessages, [
        'Selected 5 blocks. Starting clearing.',
        'Finished clearing region (5 blocks cleared).',
    ]);
});

test('tie-breaks equal digTime by tool tier rank and uses bare hand when no tool beats hand', async () => {
    // Tie-break equal digTime: diamond_pickaxe > stone_pickaxe
    world.set(vec(0, 64, 0), 'stone', { digTime: () => 250 });
    const botTie = createBot({
        world,
        items: [STONE_PICKAXE, DIAMOND_PICKAXE],
    });
    await botTie.worldEdit.start(0, 64, 0, 0, 64, 0);
    assert.deepEqual(botTie.equipped, [['diamond_pickaxe', 'hand']]);
    assert.deepEqual(botTie.dug, [[0, 64, 0]]);

    // Bare hand when inventory only has non-matching tool & stick
    world.set(vec(0, 64, 0), 'dirt');
    const botHand = createBot({
        world,
        items: [DIAMOND_PICKAXE, STICK],
    });
    await botHand.worldEdit.start(0, 64, 0, 0, 64, 0);
    assert.deepEqual(botHand.equipped, []);
    assert.deepEqual(botHand.dug, [[0, 64, 0]]);
});

test('skips blocks missing required harvestTools and reports skipped count', async () => {
    world.set(vec(0, 64, 0), 'dirt');
    world.set(vec(0, 64, 1), 'diamond_ore'); // requires iron or diamond pickaxe
    world.set(vec(0, 64, 2), 'stone'); // requires any pickaxe

    // Only stone_pickaxe + stick: can dig dirt (hand) and stone, must skip diamond_ore.
    const bot = createBot({
        world,
        items: [STICK, STONE_PICKAXE],
    });

    await bot.worldEdit.start(0, 64, 0, 0, 64, 2);

    assert.deepEqual(bot.dug, [
        [0, 64, 0],
        [0, 64, 2],
    ]);
    assert.equal(world.has(vec(0, 64, 1)), true);
    assert.deepEqual(bot.chatMessages, [
        'Selected 3 blocks. Starting clearing.',
        'Finished clearing region (2 cleared, 1 skipped).',
    ]);
});

test('uses fallback material and tier rank heuristic when block.digTime is absent', async () => {
    world.set(vec(0, 64, 0), 'dirt', { omitDigTime: true });
    world.set(vec(0, 64, 1), 'stone', { omitDigTime: true });
    world.set(vec(0, 64, 2), 'oak_log', { omitDigTime: true });
    world.set(vec(0, 64, 3), 'oak_leaves', { omitDigTime: true });

    const bot = createBot({
        world,
        items: [
            IRON_SHOVEL,
            DIAMOND_SHOVEL,
            NETHERITE_SHOVEL,
            STONE_PICKAXE,
            DIAMOND_PICKAXE,
            IRON_AXE,
            DIAMOND_AXE,
            SHEARS,
        ],
    });

    await bot.worldEdit.start(0, 64, 0, 0, 64, 3);

    assert.deepEqual(bot.equipped, [
        ['netherite_shovel', 'hand'],
        ['diamond_pickaxe', 'hand'],
        ['diamond_axe', 'hand'],
        ['shears', 'hand'],
    ]);
    assert.equal(bot.dug.length, 4);

    // Without matching tools and without digTime, falls back to bare hand for dirt.
    world.set(vec(1, 64, 0), 'dirt', { omitDigTime: true });
    const botHand = createBot({
        world,
        items: [DIAMOND_PICKAXE, DIAMOND_AXE],
    });
    await botHand.worldEdit.start(1, 64, 0, 1, 64, 0);
    assert.deepEqual(botHand.equipped, []);
    assert.deepEqual(botHand.dug, [[1, 64, 0]]);
});

test('silently skips air, liquids, bedrock, empty-boundingBox, unknown, and unloaded blocks', async () => {
    const skippedNames = [
        'air',
        'cave_air',
        'void_air',
        'water',
        'flowing_water',
        'lava',
        'flowing_lava',
        'bubble_column',
        'bedrock',
        'tall_grass',
        'unknown_block',
    ];

    skippedNames.forEach((name, idx) => {
        world.set(vec(idx, 64, 0), name);
    });
    const unloadedPos = vec(skippedNames.length, 64, 0);
    world.setUnloaded(unloadedPos);

    const dirtPos = vec(skippedNames.length + 1, 64, 0);
    world.set(dirtPos, 'dirt');

    const bot = createBot({
        world,
        // Even if canDigBlock returns false for non-clearable blocks, bot should not pathfind to them.
        canDigBlock: (block) => block.position.x === dirtPos.x,
    });

    await bot.worldEdit.start(0, 64, 0, dirtPos.x, 64, 0);

    assert.deepEqual(bot.dug, [dirtPos.toArray()]);
    assert.deepEqual(bot.gotoGoals, []);
    assert.deepEqual(bot.chatMessages, [
        `Selected ${skippedNames.length + 2} blocks. Starting clearing.`,
        'Finished clearing region (1 blocks cleared).',
    ]);
    assert.equal(world.has(vec(8, 64, 0)), true); // bedrock untouched
});

test('navigates with GoalNear(x, y, z, 3) when out of reach and safely skips on pathfinder or dig errors', async () => {
    const farOk = vec(0, 64, 0);
    const farGotoFail = vec(10, 64, 0);
    const farStillUnreachable = vec(20, 64, 0);
    const digFail = vec(21, 64, 0);
    const normalOk = vec(22, 64, 0);

    world.set(farOk, 'dirt');
    world.set(farGotoFail, 'dirt');
    world.set(farStillUnreachable, 'dirt');
    world.set(digFail, 'dirt');
    world.set(normalOk, 'dirt');

    const bot = createBot({
        world,
        canDigBlock: (block, b) => {
            if (block.position.x === farStillUnreachable.x) return false;
            return b.entity.position.distanceTo(block.position.offset(0.5, 0, 0.5)) <= 3;
        },
    });
    // Start far away from all blocks
    bot.entity.position = vec(-20, 64, -20);

    bot.onGoto = async (goal) => {
        if (goal.x === farGotoFail.x) {
            throw new Error('No path');
        }
    };
    bot.onDig = async (block) => {
        if (block.position.x === digFail.x) {
            throw new Error('Dig failed');
        }
    };

    await bot.worldEdit.start(0, 64, 0, 22, 64, 0);

    assert.equal(bot.gotoGoals.length, 3);
    assert.ok(bot.gotoGoals.every((g) => g instanceof GoalNear && g.range === 3));
    assert.deepEqual(
        bot.gotoGoals.map((g) => [g.x, g.y, g.z, g.range]),
        [
            [0, 64, 0, 3],
            [10, 64, 0, 3],
            [20, 64, 0, 3],
        ],
    );

    assert.deepEqual(bot.dug, [farOk.toArray(), normalOk.toArray()]);
    assert.deepEqual(bot.chatMessages, [
        'Selected 23 blocks. Starting clearing.',
        'Finished clearing region (2 cleared, 3 skipped).',
    ]);
    assert.equal(bot.worldEdit.active, false);
});

test('silently skips a block that vanishes while navigating to it', async () => {
    const pos = vec(10, 64, 0);
    world.set(pos, 'dirt');

    const bot = createBot({
        world,
        canDigBlock: () => false,
    });
    bot.onGoto = () => {
        world.remove(pos);
    };

    await bot.worldEdit.start(10, 64, 0, 10, 64, 0);

    assert.deepEqual(bot.dug, []);
    assert.deepEqual(bot.chatMessages, [
        'Selected 1 blocks. Starting clearing.',
        'Finished clearing region (0 blocks cleared).',
    ]);
});

test('uses safe movements during clearing and restores movements and clears goal on completion', async () => {
    world.set(vec(0, 64, 0), 'dirt');
    const bot = createBot({ world });

    let activeDuringDig = false;
    let activeMovements;
    bot.onDig = () => {
        activeDuringDig = bot.worldEdit.active;
        activeMovements = bot.pathfinder.movements;
    };

    await bot.worldEdit.start(0, 64, 0, 0, 64, 0);

    assert.equal(activeDuringDig, true);
    assert.ok(activeMovements instanceof Movements);
    assert.equal(activeMovements.canDig, false);
    assert.equal(activeMovements.allowParkour, false);
    assert.equal(activeMovements.allow1by1towers, false);
    assert.deepEqual(activeMovements.scafoldingBlocks, []);

    assert.equal(bot.worldEdit.active, false);
    assert.equal(bot.pathfinder.movements, 'previous movements');
    assert.deepEqual(bot.pathfinder.goals, [null]);
});

test('stop() mid-clear cancels pending navigation, calls stopDigging, restores state, and chats Stopped clearing.', async () => {
    world.set(vec(0, 64, 0), 'dirt');
    world.set(vec(1, 64, 0), 'dirt');
    const arrival = deferred();

    const bot = createBot({
        world,
        canDigBlock: () => false,
    });
    bot.onGoto = () => arrival.promise;

    const task = bot.worldEdit.start(0, 64, 0, 1, 64, 0);
    assert.equal(bot.worldEdit.active, true);
    assert.ok(bot.pathfinder.movements instanceof Movements);

    bot.worldEdit.stop();

    assert.equal(bot.worldEdit.active, false);
    assert.equal(bot.stopDiggingCalls, 1);
    assert.deepEqual(bot.pathfinder.goals, [null]);
    assert.equal(bot.pathfinder.movements, 'previous movements');
    assert.deepEqual(bot.chatMessages, [
        'Selected 2 blocks. Starting clearing.',
        'Stopped clearing.',
    ]);

    arrival.resolve();
    await task;

    assert.deepEqual(bot.dug, []);
    assert.deepEqual(bot.chatMessages, [
        'Selected 2 blocks. Starting clearing.',
        'Stopped clearing.',
    ]);
});

test('stop() mid-dig aborts digging and stops further blocks from being cleared', async () => {
    world.set(vec(0, 64, 0), 'dirt');
    world.set(vec(1, 64, 0), 'dirt');
    const digStarted = deferred();
    const digging = deferred();

    const bot = createBot({ world });
    bot.onDig = () => {
        digStarted.resolve();
        return digging.promise;
    };
    bot.onStopDigging = () => digging.reject(new Error('Digging aborted'));

    const task = bot.worldEdit.start(0, 64, 0, 1, 64, 0);
    assert.equal(bot.worldEdit.active, true);

    await digStarted.promise;
    bot.worldEdit.stop();
    await task;

    assert.deepEqual(bot.dug, []);
    assert.equal(bot.stopDiggingCalls, 1);
    assert.equal(bot.worldEdit.active, false);
    assert.deepEqual(bot.pathfinder.goals, [null]);
    assert.equal(bot.pathfinder.movements, 'previous movements');
    assert.deepEqual(bot.chatMessages, [
        'Selected 2 blocks. Starting clearing.',
        'Stopped clearing.',
    ]);
});

test('refuses start() while already active without disrupting the running job', async () => {
    world.set(vec(0, 64, 0), 'dirt');
    world.set(vec(1, 64, 0), 'dirt');
    const firstDig = deferred();

    const bot = createBot({ world });
    let firstCall = true;
    bot.onDig = () => {
        if (firstCall) {
            firstCall = false;
            return firstDig.promise;
        }
        return undefined;
    };

    const task = bot.worldEdit.start(0, 64, 0, 1, 64, 0);
    assert.equal(bot.worldEdit.active, true);

    await bot.worldEdit.start(10, 64, 10, 10, 64, 10);

    assert.equal(bot.worldEdit.active, true);
    assert.deepEqual(bot.chatMessages, [
        'Selected 2 blocks. Starting clearing.',
        BUSY_MESSAGE,
    ]);

    firstDig.resolve();
    await task;

    assert.deepEqual(bot.dug, [
        [0, 64, 0],
        [1, 64, 0],
    ]);
    assert.equal(bot.worldEdit.active, false);
    assert.deepEqual(bot.chatMessages, [
        'Selected 2 blocks. Starting clearing.',
        BUSY_MESSAGE,
        'Finished clearing region (2 blocks cleared).',
    ]);
});

test('reports unexpected failure cleanly and resets state', async (t) => {
    t.mock.method(console, 'error', () => {});
    world.set(vec(0, 64, 0), 'stone');

    const bot = createBot({ world, items: [DIAMOND_PICKAXE] });
    bot.onEquip = async () => {
        throw new Error('Inventory desync');
    };

    await bot.worldEdit.start(0, 64, 0, 0, 64, 0);

    assert.equal(bot.worldEdit.active, false);
    assert.deepEqual(bot.pathfinder.goals, [null]);
    assert.equal(bot.pathfinder.movements, 'previous movements');
    assert.deepEqual(bot.chatMessages, [
        'Selected 1 blocks. Starting clearing.',
        'I could not finish clearing the region.',
    ]);
});
