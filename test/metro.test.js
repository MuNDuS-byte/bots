'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
    vec,
    key,
    Movements,
    GoalBlock,
    installPathfinderMock,
    deferred,
    flush,
} = require('./helpers');

installPathfinderMock();
const metroModule = require('../terrain-bot/metro');
const { createMetroPlugin } = metroModule;

const PICKAXE_ID = 300;
const SHOVEL_ID = 301;
const SHEARS_ID = 302;
const PACKED_ICE_ID = 400;
const TORCH_ID = 401;

const registry = {
    items: {
        [PICKAXE_ID]: { name: 'iron_pickaxe' },
        [SHOVEL_ID]: { name: 'iron_shovel' },
        [SHEARS_ID]: { name: 'shears' },
        [PACKED_ICE_ID]: { name: 'packed_ice' },
        [TORCH_ID]: { name: 'torch' },
    },
};

const BLOCK_TYPES = {
    air: { boundingBox: 'empty', diggable: false },
    cave_air: { boundingBox: 'empty', diggable: false },
    void_air: { boundingBox: 'empty', diggable: false },
    dirt: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/shovel',
        handTime: 750,
    },
    stone: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/pickaxe',
        harvestTools: { [PICKAXE_ID]: true },
        handTime: 7500,
    },
    packed_ice: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/pickaxe',
        handTime: 750,
    },
    gravel: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/shovel',
        handTime: 900,
    },
    sand: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/shovel',
        handTime: 750,
    },
    red_sand: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/shovel',
        handTime: 750,
    },
    white_concrete_powder: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/shovel',
        handTime: 750,
    },
    cobweb: {
        boundingBox: 'block',
        diggable: true,
        material: 'shears',
        harvestTools: { [SHEARS_ID]: true },
        handTime: 6000,
    },
    chest: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/axe',
        handTime: 3000,
    },
    furnace: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/pickaxe',
        harvestTools: { [PICKAXE_ID]: true },
        handTime: 5000,
    },
    oak_slab: {
        boundingBox: 'block',
        diggable: true,
        material: 'mineable/axe',
        handTime: 3000,
    },
    short_grass: {
        boundingBox: 'empty',
        diggable: true,
        handTime: 50,
    },
    bedrock: { boundingBox: 'block', diggable: false },
    torch: { boundingBox: 'empty', diggable: true, handTime: 50 },
    water: { boundingBox: 'empty', diggable: false },
    flowing_water: { boundingBox: 'empty', diggable: false },
    lava: { boundingBox: 'empty', diggable: false },
    flowing_lava: { boundingBox: 'empty', diggable: false },
    bubble_column: { boundingBox: 'empty', diggable: false },
};

function createWorld() {
    const blocks = new Map();
    return {
        set(position, name, properties = {}) {
            blocks.set(key(position), { name, properties });
        },
        remove(position) {
            blocks.delete(key(position));
        },
        getName(position) {
            return blocks.get(key(position))?.name || 'air';
        },
        blockAt(position) {
            const p = position.floored();
            const entry = blocks.get(key(p)) || { name: 'air', properties: {} };
            const type = BLOCK_TYPES[entry.name] || {
                boundingBox: 'block',
                diggable: true,
                handTime: 1000,
            };
            return {
                name: entry.name,
                position: p,
                boundingBox: type.boundingBox,
                diggable: type.diggable,
                material: type.material,
                harvestTools: type.harvestTools,
                getProperties: () => entry.properties,
                digTime(itemType) {
                    if (
                        itemType === PICKAXE_ID &&
                        type.material === 'mineable/pickaxe'
                    ) {
                        return 400;
                    }
                    if (
                        itemType === SHOVEL_ID &&
                        type.material === 'mineable/shovel'
                    ) {
                        return 200;
                    }
                    if (
                        itemType === SHEARS_ID &&
                        type.material === 'shears'
                    ) {
                        return 300;
                    }
                    return type.handTime ?? 1000;
                },
            };
        },
    };
}

function makeSolidCorridor(
    world,
    {
        origin = vec(0, 64, 0),
        direction = [0, -1],
        right = [1, 0],
        steps = 10,
        blockName = 'dirt',
        floorName = 'dirt',
        wallName = 'dirt',
        includeWalls = true,
    } = {},
) {
    const [fx, fz] = direction;
    const [rx, rz] = right;
    // Standing floor under start origin.
    world.set(origin.offset(0, -1, 0), floorName);
    world.set(origin.offset(rx, -1, rz), floorName);

    for (let step = 1; step <= steps; step++) {
        for (const lat of [0, 1]) {
            const base = origin.offset(
                fx * step + rx * lat,
                0,
                fz * step + rz * lat,
            );
            world.set(base.offset(0, -1, 0), floorName);
            for (let y = 0; y < 3; y++) {
                world.set(base.offset(0, y, 0), blockName);
            }
        }
        if (includeWalls) {
            for (let y = 0; y < 3; y++) {
                world.set(
                    origin.offset(fx * step - rx, y, fz * step - rz),
                    wallName,
                );
                world.set(
                    origin.offset(fx * step + rx * 2, y, fz * step + rz * 2),
                    wallName,
                );
            }
        }
    }
}

function createBot({
    world,
    items = [],
    yaw = 0,
    position = vec(0.5, 64, 0.5),
    pluginOptions = { fallSettleMs: 10 },
    useOptionsPlace = true,
    useSlotsOnly = false,
} = {}) {
    const inv = items.map((item) => ({ count: 1, ...item }));
    const controlStates = { sneak: false };
    const sneakHistory = [];

    const consumeHeld = () => {
        if (!bot.heldItem) return;
        bot.heldItem.count--;
        if (bot.heldItem.count <= 0) {
            const idx = inv.indexOf(bot.heldItem);
            if (idx >= 0) inv.splice(idx, 1);
            if (useSlotsOnly) {
                const slotIdx = bot.inventory.slots.indexOf(bot.heldItem);
                if (slotIdx >= 0) bot.inventory.slots[slotIdx] = null;
            }
            bot.heldItem = null;
        }
    };

    const doPlace = async (method, refBlock, face, options) => {
        const target = refBlock.position.offset(face.x, face.y, face.z);
        const itemName = bot.heldItem?.name || null;
        const record = {
            method,
            item: itemName,
            target: target.toArray(),
            ref: refBlock.position.toArray(),
            refName: refBlock.name,
            face: face.toArray(),
            sneaking: controlStates.sneak,
            options,
        };
        bot.placements.push(record);
        if (bot.onPlace) await bot.onPlace(record, refBlock, face);
        if (itemName && itemName !== 'torch') {
            world.set(target, itemName);
        } else if (itemName === 'torch') {
            world.set(target, 'torch');
        }
        consumeHeld();
    };

    const bot = {
        registry,
        chatMessages: [],
        dug: [],
        equipped: [],
        placements: [],
        gotoGoals: [],
        controlStates,
        sneakHistory,
        stopDiggingCalls: 0,
        heldItem: null,
        entity: {
            position,
            yaw,
            isInWater: false,
            isInLava: false,
        },
        entities: {},
        chat(message) {
            bot.chatMessages.push(message);
        },
        setControlState(control, state) {
            controlStates[control] = state;
            if (control === 'sneak') sneakHistory.push(state);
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
        blockAt: (pos) => world.blockAt(pos),
        canDigBlock: () => true,
        equip: async (item, destination) => {
            if (bot.onEquip) await bot.onEquip(item, destination);
            bot.equipped.push([item.name, destination]);
            bot.heldItem = item;
        },
        lookAt: async (target) => {
            if (bot.onLookAt) await bot.onLookAt(target);
        },
        dig: async (block) => {
            if (bot.onDig) await bot.onDig(block);
            bot.dug.push({
                pos: block.position.toArray(),
                name: block.name,
            });
            world.remove(block.position);
        },
        stopDigging() {
            bot.stopDiggingCalls++;
        },
        inventory: useSlotsOnly
            ? {
                  slots: [
                      null,
                      null,
                      null,
                      null,
                      null,
                      null,
                      null,
                      null,
                      null,
                      ...inv,
                  ],
              }
            : {
                  items: () => inv.filter((item) => item.count > 0),
              },
    };

    if (useOptionsPlace) {
        bot._placeBlockWithOptions = (refBlock, face, options) =>
            doPlace('_placeBlockWithOptions', refBlock, face, options);
    } else {
        bot.placeBlock = (refBlock, face) =>
            doPlace('placeBlock', refBlock, face, undefined);
    }

    bot.entities.self = bot.entity;
    createMetroPlugin(pluginOptions)(bot);
    return bot;
}

const USAGE =
    'Usage: metro <distance> [<north|south|east|west>] (positive integer distance).';
const BUSY = 'I am busy building a metro. Use "stop metro" first.';
const UNSAFE = 'I cannot build a metro in such conditions.';
const UNBREAKABLE = 'I cannot break an unbreakable block in the way.';
const NO_PICKAXE =
    'There is stone in front of me, but I do not have a pickaxe. Please give me a pickaxe.';
const MISSING_TOOL =
    'I do not have the required tool to continue building the metro.';

const PICKAXE = { name: 'iron_pickaxe', type: PICKAXE_ID };
const SHOVEL = { name: 'iron_shovel', type: SHOVEL_ID };
const SHEARS = { name: 'shears', type: SHEARS_ID };
const ice = (count) => ({ name: 'packed_ice', type: PACKED_ICE_ID, count });
const torches = (count) => ({ name: 'torch', type: TORCH_ID, count });

test('registers an inactive metro plugin and exports constants', () => {
    const world = createWorld();
    const bot = createBot({ world });

    assert.equal(bot.metro.active, false);
    assert.equal(typeof bot.metro.start, 'function');
    assert.equal(typeof bot.metro.stop, 'function');
    assert.equal(metroModule.TUNNEL_HEIGHT, 3);
    assert.equal(metroModule.TUNNEL_WIDTH, 2);
    assert.equal(metroModule.TORCH_INTERVAL, 5);
    assert.equal(metroModule.ICE_BLOCK, 'packed_ice');
    assert.equal(metroModule.TORCH_ITEM, 'torch');
    assert.equal(metroModule.USAGE_MESSAGE, USAGE);
    assert.equal(metroModule.BUSY_MESSAGE, BUSY);
});

test('stop reports when idle and stays quiet when announce=false', () => {
    const world = createWorld();
    const bot = createBot({ world });

    bot.metro.stop();
    assert.deepEqual(bot.chatMessages, ['I am not building a metro.']);
    assert.equal(bot.stopDiggingCalls, 0);

    bot.chatMessages.length = 0;
    bot.metro.stop(false);
    assert.deepEqual(bot.chatMessages, []);
});

test('start rejects invalid distances, invalid directions, and busy re-entry', async () => {
    const world = createWorld();
    makeSolidCorridor(world, { steps: 3 });

    const invalidArgs = [
        [0],
        [-1],
        [1.5],
        ['abc'],
        [NaN],
        [Infinity],
        [null],
        [undefined],
        [Number.MAX_SAFE_INTEGER + 1],
        [3, 'up'],
        [3, '__proto__'],
        [3, 'constructor'],
        [3, 'toString'],
        [3, ''],
        [3, 123],
        [3, {}],
    ];

    for (const args of invalidArgs) {
        const bot = createBot({ world, items: [ice(10)] });
        await bot.metro.start(...args);
        assert.equal(bot.metro.active, false);
        assert.equal(bot.dug.length, 0);
        assert.equal(bot.placements.length, 0);
        assert.equal(bot.pathfinder.movements, 'previous movements');
        assert.deepEqual(bot.chatMessages, [USAGE], JSON.stringify(args));
    }

    const bot = createBot({ world, items: [ice(10)] });
    const wait = deferred();
    bot.onGoto = () => wait.promise;
    const first = bot.metro.start(2, 'north');
    assert.equal(bot.metro.active, true);

    await bot.metro.start(2, 'south');
    assert.deepEqual(bot.chatMessages, [BUSY]);

    wait.resolve();
    await first;
    assert.equal(bot.metro.active, false);
});

test('digs a 3x2 tunnel with 2x packed_ice floor across all four cardinal directions', async () => {
    const cases = [
        ['north', [0, -1], [1, 0]],
        ['south', [0, 1], [-1, 0]],
        ['east', [1, 0], [0, 1]],
        ['west', [-1, 0], [0, -1]],
    ];

    for (const [dirName, [fx, fz], [rx, rz]] of cases) {
        const world = createWorld();
        makeSolidCorridor(world, {
            direction: [fx, fz],
            right: [rx, rz],
            steps: 3,
            blockName: 'stone',
            floorName: 'dirt',
        });
        // Add extra block beyond distance and outside width/height to prove bounds.
        world.set(vec(fx * 4, 64, fz * 4), 'stone');
        world.set(vec(fx, 67, fz), 'stone');

        const bot = createBot({
            world,
            items: [PICKAXE, SHOVEL, ice(10)],
        });
        let seenMovements;
        bot.onGoto = () => {
            seenMovements = bot.pathfinder.movements;
        };

        await bot.metro.start(3, dirName);

        assert.equal(bot.metro.active, false, dirName);
        assert.ok(seenMovements instanceof Movements, dirName);
        assert.equal(seenMovements.canDig, false, dirName);
        assert.equal(seenMovements.allowParkour, false, dirName);
        assert.equal(seenMovements.allow1by1towers, false, dirName);
        assert.deepEqual(seenMovements.scafoldingBlocks, [], dirName);
        assert.equal(bot.pathfinder.movements, 'previous movements', dirName);

        assert.equal(bot.placements.length, 6, dirName);
        for (let step = 1; step <= 3; step++) {
            const p0 = bot.placements[(step - 1) * 2];
            const p1 = bot.placements[(step - 1) * 2 + 1];
            assert.deepEqual(
                p0.target,
                [fx * step, 63, fz * step],
                `${dirName} step ${step} lat=0 must be laid first`,
            );
            assert.deepEqual(
                p1.target,
                [fx * step + rx, 63, fz * step + rz],
                `${dirName} step ${step} lat=1 must be laid second`,
            );
            assert.equal(p0.item, 'packed_ice', dirName);
            assert.equal(p1.item, 'packed_ice', dirName);
            assert.deepEqual(
                bot.gotoGoals[step - 1],
                [fx * step, 64, fz * step],
                dirName,
            );
            for (const lat of [0, 1]) {
                assert.equal(
                    world.getName(vec(fx * step + rx * lat, 63, fz * step + rz * lat)),
                    'packed_ice',
                    dirName,
                );
                for (let y = 64; y <= 66; y++) {
                    assert.equal(
                        world.getName(vec(fx * step + rx * lat, y, fz * step + rz * lat)),
                        'air',
                        dirName,
                    );
                }
            }
        }
        assert.equal(world.getName(vec(fx * 4, 64, fz * 4)), 'stone', dirName);
        assert.equal(world.getName(vec(fx, 67, fz)), 'stone', dirName);
        assert.deepEqual(bot.chatMessages, [
            'Finished building metro (3 blocks).',
        ]);
    }
});

test('supports short direction aliases, mixed case/whitespace, yaw fallback, and singular 1 block message', async () => {
    const aliasCases = [
        ['  N ', [0, -1]],
        ['s', [0, 1]],
        ['  E  ', [1, 0]],
        ['WeSt', [-1, 0]],
    ];
    for (const [alias, [fx, fz]] of aliasCases) {
        const world = createWorld();
        const bot = createBot({ world, items: [ice(2)], yaw: Math.PI });
        world.set(vec(0, 63, 0), 'dirt');
        await bot.metro.start(1, alias);

        assert.deepEqual(bot.gotoGoals, [[fx, 64, fz]], alias);
        assert.deepEqual(
            bot.chatMessages,
            ['Finished building metro (1 block).'],
            alias,
        );
    }

    const yawCases = [
        [0, [0, -1]],
        [Math.PI, [0, 1]],
        [-Math.PI / 2, [1, 0]],
        [Math.PI / 2, [-1, 0]],
        [undefined, [0, -1]],
        [NaN, [0, -1]],
    ];
    for (const [yaw, [fx, fz]] of yawCases) {
        const world = createWorld();
        world.set(vec(0, 63, 0), 'dirt');
        const bot = createBot({ world, items: [ice(2)], yaw });
        await bot.metro.start(1);
        assert.deepEqual(bot.gotoGoals, [[fx, 64, fz]], String(yaw));
    }
});

test('skips floor cells that already contain packed_ice without digging or consuming inventory', async () => {
    const world = createWorld();
    world.set(vec(0, 63, 0), 'packed_ice');
    world.set(vec(0, 63, -1), 'packed_ice');
    world.set(vec(1, 63, -1), 'dirt');
    world.set(vec(0, 63, -2), 'packed_ice');
    world.set(vec(1, 63, -2), 'packed_ice');

    const bot = createBot({ world, items: [SHOVEL, ice(1)] });
    await bot.metro.start(2, 'north');

    assert.deepEqual(bot.dug, [{ pos: [1, 63, -1], name: 'dirt' }]);
    assert.equal(bot.placements.length, 1);
    assert.deepEqual(bot.placements[0].target, [1, 63, -1]);
    assert.deepEqual(bot.chatMessages, ['Finished building metro (2 blocks).']);

    // Zero packed_ice succeeds when all floor cells are already packed_ice.
    const alreadyBot = createBot({ world, items: [] });
    await alreadyBot.metro.start(2, 'north');
    assert.equal(alreadyBot.dug.length, 0);
    assert.equal(alreadyBot.placements.length, 0);
    assert.deepEqual(alreadyBot.chatMessages, [
        'Finished building metro (2 blocks).',
    ]);
});

test('bridges open cave void using rear ref for lat=0 and lateral ref for lat=1', async () => {
    const world = createWorld();
    // Only the block under the bot exists; y=0..2 and y=-2 under the path are air.
    world.set(vec(0, 63, 0), 'stone');
    const bot = createBot({ world, items: [ice(4)] });

    await bot.metro.start(2, 'north');

    assert.equal(bot.dug.length, 0);
    assert.equal(bot.placements.length, 4);
    assert.deepEqual(bot.placements[0].target, [0, 63, -1]);
    assert.deepEqual(bot.placements[0].ref, [0, 63, 0]);
    assert.deepEqual(bot.placements[0].face, [0, 0, -1]);

    assert.deepEqual(bot.placements[1].target, [1, 63, -1]);
    assert.deepEqual(bot.placements[1].ref, [0, 63, -1]);
    assert.deepEqual(bot.placements[1].face, [1, 0, 0]);

    assert.deepEqual(bot.placements[2].target, [0, 63, -2]);
    assert.deepEqual(bot.placements[2].ref, [0, 63, -1]);
    assert.deepEqual(bot.placements[2].face, [0, 0, -1]);

    assert.deepEqual(bot.placements[3].target, [1, 63, -2]);
    assert.deepEqual(bot.placements[3].ref, [1, 63, -1]);
    assert.deepEqual(bot.placements[3].face, [0, 0, -1]);

    assert.deepEqual(bot.gotoGoals, [
        [0, 64, -1],
        [0, 64, -2],
    ]);
    assert.deepEqual(bot.chatMessages, ['Finished building metro (2 blocks).']);
});

test('fails cleanly when no solid reference block exists to place packed_ice', async () => {
    const world = createWorld();
    const bot = createBot({ world, items: [ice(2)] });

    await bot.metro.start(1, 'north');

    assert.equal(bot.metro.active, false);
    assert.equal(bot.placements.length, 0);
    assert.deepEqual(bot.chatMessages, [
        'I cannot find a surface to place packed_ice.',
    ]);
});

test('re-digs falling gravity blocks until tunnel slice is clear', async () => {
    const gravityTypes = [
        'gravel',
        'sand',
        'red_sand',
        'white_concrete_powder',
    ];

    for (const blockName of gravityTypes) {
        const world = createWorld();
        world.set(vec(0, 63, 0), 'dirt');
        world.set(vec(0, 63, -1), 'packed_ice');
        world.set(vec(1, 63, -1), 'packed_ice');
        world.set(vec(0, 64, -1), blockName);
        world.set(vec(0, 67, -1), blockName);

        let refills = 2;
        const bot = createBot({
            world,
            items: [SHOVEL],
            pluginOptions: { fallSettleMs: 5 },
        });
        bot.onDig = (block) => {
            if (block.position.y === 64 && refills > 0) {
                refills--;
                // Simulate block falling into y=64 after settle delay.
                setTimeout(() => world.set(vec(0, 64, -1), blockName), 1);
            }
        };

        await bot.metro.start(1, 'north');

        assert.equal(bot.dug.length, 3, blockName);
        assert.ok(
            bot.dug.every((d) => d.name === blockName),
            blockName,
        );
        assert.deepEqual(
            bot.chatMessages,
            ['Finished building metro (1 block).'],
            blockName,
        );
    }
});

test('respects fallSettleMs for gravity blocks and adds zero settle delay without them', async () => {
    // With gravity block above tunnel that does NOT fall.
    const gravWorld = createWorld();
    gravWorld.set(vec(0, 63, 0), 'dirt');
    gravWorld.set(vec(0, 63, -1), 'packed_ice');
    gravWorld.set(vec(1, 63, -1), 'packed_ice');
    gravWorld.set(vec(0, 67, -1), 'gravel');

    const gravBot = createBot({
        world: gravWorld,
        items: [],
        pluginOptions: { fallSettleMs: 60 },
    });
    const gravStart = Date.now();
    await gravBot.metro.start(1, 'north');
    const gravElapsed = Date.now() - gravStart;
    assert.ok(
        gravElapsed >= 45,
        `expected settle delay >= 45ms, got ${gravElapsed}ms`,
    );
    assert.deepEqual(gravBot.chatMessages, [
        'Finished building metro (1 block).',
    ]);

    // Without gravity blocks: no fallSettleMs delay.
    const solidWorld = createWorld();
    solidWorld.set(vec(0, 63, 0), 'dirt');
    solidWorld.set(vec(0, 63, -1), 'packed_ice');
    solidWorld.set(vec(1, 63, -1), 'packed_ice');
    solidWorld.set(vec(0, 64, -1), 'dirt');

    const solidBot = createBot({
        world: solidWorld,
        items: [SHOVEL],
        pluginOptions: { fallSettleMs: 500 },
    });
    const solidStart = Date.now();
    await solidBot.metro.start(1, 'north');
    const solidElapsed = Date.now() - solidStart;
    assert.ok(
        solidElapsed < 200,
        `expected no settle delay, got ${solidElapsed}ms`,
    );
});

test('caps falling block retries at MAX_FALLING_RETRIES (20) without hanging', async () => {
    const world = createWorld();
    world.set(vec(0, 63, 0), 'dirt');
    world.set(vec(0, 63, -1), 'packed_ice');
    world.set(vec(1, 63, -1), 'packed_ice');
    world.set(vec(0, 64, -1), 'gravel');

    const bot = createBot({
        world,
        items: [SHOVEL],
        pluginOptions: { fallSettleMs: 0 },
    });
    const origDig = bot.dig;
    bot.dig = async (block) => {
        await origDig(block);
        world.set(vec(0, 64, -1), 'gravel');
    };

    await bot.metro.start(1, 'north');

    assert.equal(bot.dug.length, 20);
    assert.equal(bot.metro.active, false);
    assert.equal(bot.gotoGoals.length, 0);
    assert.deepEqual(bot.chatMessages, [
        'I could not clear falling blocks ahead.',
    ]);
});

test('re-checks safety after gravity settle delay', async () => {
    const world = createWorld();
    world.set(vec(0, 63, 0), 'dirt');
    world.set(vec(0, 63, -1), 'packed_ice');
    world.set(vec(1, 63, -1), 'packed_ice');
    world.set(vec(0, 64, -1), 'gravel');

    const bot = createBot({
        world,
        items: [SHOVEL],
        pluginOptions: { fallSettleMs: 15 },
    });
    bot.onDig = () => {
        setTimeout(() => world.set(vec(0, 65, -2), 'water'), 2);
    };

    await bot.metro.start(1, 'north');

    assert.equal(bot.dug.length, 1);
    assert.equal(bot.gotoGoals.length, 0);
    assert.deepEqual(bot.chatMessages, [UNSAFE]);
});

test('stops BEFORE digging next step when out of packed_ice at start or mid-way', async () => {
    const world = createWorld();
    makeSolidCorridor(world, { steps: 5 });

    // Start with 0 packed_ice.
    const emptyBot = createBot({ world, items: [SHOVEL] });
    await emptyBot.metro.start(3, 'north');
    assert.equal(emptyBot.dug.length, 0);
    assert.equal(emptyBot.placements.length, 0);
    assert.deepEqual(emptyBot.chatMessages, [
        'Out of packed_ice! Built 0/3 blocks of metro.',
    ]);

    // Start with 1 packed_ice when 2 are required for step 1.
    const oneBot = createBot({ world, items: [SHOVEL, ice(1)] });
    await oneBot.metro.start(3, 'north');
    assert.equal(oneBot.dug.length, 0);
    assert.equal(oneBot.placements.length, 0);
    assert.deepEqual(oneBot.chatMessages, [
        'Out of packed_ice! Built 0/3 blocks of metro.',
    ]);

    // Start with 4 packed_ice for distance 5 -> builds steps 1..2, stops before step 3.
    const midBot = createBot({ world, items: [SHOVEL, ice(4)] });
    await midBot.metro.start(5, 'north');
    assert.equal(midBot.placements.length, 4);
    assert.equal(midBot.gotoGoals.length, 2);
    assert.equal(world.getName(vec(0, 64, -3)), 'dirt');
    assert.equal(world.getName(vec(0, 63, -3)), 'dirt');
    assert.deepEqual(midBot.chatMessages, [
        'Out of packed_ice! Built 2/5 blocks of metro.',
    ]);

    // Inventory loses last packed_ice after lat=0 is placed -> defensive re-check stops cleanly.
    const shrinkWorld = createWorld();
    makeSolidCorridor(shrinkWorld, { steps: 2 });
    const shrinkBot = createBot({ world: shrinkWorld, items: [SHOVEL, ice(2)] });
    shrinkBot.onPlace = () => {
        shrinkBot.inventory.items = () => [SHOVEL];
    };
    await shrinkBot.metro.start(2, 'north');
    assert.equal(shrinkBot.placements.length, 1);
    assert.deepEqual(shrinkBot.chatMessages, [
        'Out of packed_ice! Built 0/2 blocks of metro.',
    ]);
});

test('stops for water, flowing liquids, lava, bubble_column, and waterlogged blocks around tunnel and floor', async () => {
    const liquids = [
        'water',
        'flowing_water',
        'lava',
        'flowing_lava',
        'bubble_column',
    ];
    for (const liquid of liquids) {
        // Adjacent to tunnel (y=0..2)
        const tunnelWorld = createWorld();
        makeSolidCorridor(tunnelWorld, { steps: 1 });
        tunnelWorld.set(vec(-1, 65, -1), liquid);
        const tunnelBot = createBot({ world: tunnelWorld, items: [SHOVEL, ice(2)] });
        await tunnelBot.metro.start(1, 'north');
        assert.deepEqual(tunnelBot.dug, [], `tunnel ${liquid}`);
        assert.deepEqual(tunnelBot.chatMessages, [UNSAFE], `tunnel ${liquid}`);

        // Adjacent to floor (y=-1)
        const floorWorld = createWorld();
        makeSolidCorridor(floorWorld, { steps: 1 });
        floorWorld.set(vec(1, 62, -1), liquid);
        const floorBot = createBot({ world: floorWorld, items: [SHOVEL, ice(2)] });
        await floorBot.metro.start(1, 'north');
        assert.deepEqual(floorBot.dug, [], `floor ${liquid}`);
        assert.deepEqual(floorBot.chatMessages, [UNSAFE], `floor ${liquid}`);
    }

    // Waterlogged block adjacent to tunnel and adjacent to floor.
    for (const pos of [vec(0, 67, -1), vec(2, 63, -1)]) {
        const w = createWorld();
        makeSolidCorridor(w, { steps: 1 });
        w.set(pos, 'oak_slab', { waterlogged: true });
        const bot = createBot({ world: w, items: [SHOVEL, ice(2)] });
        await bot.metro.start(1, 'north');
        assert.deepEqual(bot.dug, [], pos.toArray().join(','));
        assert.deepEqual(bot.chatMessages, [UNSAFE], pos.toArray().join(','));
    }

    // Bot standing in water or lava.
    for (const flag of ['isInWater', 'isInLava']) {
        const w = createWorld();
        makeSolidCorridor(w, { steps: 1 });
        const bot = createBot({ world: w, items: [SHOVEL, ice(2)] });
        bot.entity[flag] = true;
        await bot.metro.start(1, 'north');
        assert.deepEqual(bot.dug, [], flag);
        assert.deepEqual(bot.chatMessages, [UNSAFE], flag);
    }

    // Liquid revealed after digging tunnel or floor block.
    const revealTunnel = createWorld();
    makeSolidCorridor(revealTunnel, { steps: 1 });
    const rtBot = createBot({ world: revealTunnel, items: [SHOVEL, ice(2)] });
    rtBot.onDig = (b) => {
        if (b.position.y === 64) {
            revealTunnel.set(vec(0, 64, -2), 'flowing_water');
        }
    };
    await rtBot.metro.start(1, 'north');
    assert.equal(rtBot.dug.length, 1);
    assert.deepEqual(rtBot.chatMessages, [UNSAFE]);

    const revealFloor = createWorld();
    revealFloor.set(vec(0, 63, 0), 'dirt');
    revealFloor.set(vec(0, 63, -1), 'dirt');
    revealFloor.set(vec(1, 63, -1), 'dirt');
    const rfBot = createBot({ world: revealFloor, items: [SHOVEL, ice(2)] });
    rfBot.onDig = () => {
        revealFloor.set(vec(0, 62, -1), 'flowing_lava');
    };
    await rfBot.metro.start(1, 'north');
    assert.equal(rfBot.dug.length, 1);
    assert.equal(rfBot.placements.length, 0);
    assert.deepEqual(rfBot.chatMessages, [UNSAFE]);
});

test('stops for hostile mobs ahead and ignores passive, behind, or distant mobs', async () => {
    for (const hostileEntity of [
        { type: 'hostile', position: vec(0.5, 64, -3.5) },
        { kind: 'Hostile mobs', position: vec(1.5, 64, -2) },
    ]) {
        const w = createWorld();
        makeSolidCorridor(w, { steps: 1 });
        const bot = createBot({ world: w, items: [SHOVEL, ice(2)] });
        bot.entities.mob = hostileEntity;
        await bot.metro.start(1, 'north');
        assert.deepEqual(bot.dug, []);
        assert.deepEqual(bot.chatMessages, [UNSAFE]);
    }

    const safeWorld = createWorld();
    makeSolidCorridor(safeWorld, { steps: 1 });
    const bot = createBot({ world: safeWorld, items: [SHOVEL, ice(2)] });
    bot.entities.cow = { type: 'animal', position: vec(0.5, 64, -2) };
    bot.entities.behind = { type: 'hostile', position: vec(0.5, 64, 4) };
    bot.entities.far = { type: 'hostile', position: vec(0.5, 64, -15) };
    await bot.metro.start(1, 'north');
    assert.deepEqual(bot.chatMessages, ['Finished building metro (1 block).']);
});

test('stops on missing pickaxe, missing non-pickaxe required tool, and unbreakable blocks in tunnel or floor', async () => {
    // Missing pickaxe on stone in tunnel.
    const stoneTunnel = createWorld();
    makeSolidCorridor(stoneTunnel, { steps: 1, blockName: 'stone', floorName: 'dirt' });
    const stBot = createBot({ world: stoneTunnel, items: [SHOVEL, ice(2)] });
    await stBot.metro.start(1, 'north');
    assert.deepEqual(stBot.dug, []);
    assert.deepEqual(stBot.chatMessages, [NO_PICKAXE]);

    // Missing pickaxe on stone in floor.
    const stoneFloor = createWorld();
    makeSolidCorridor(stoneFloor, { steps: 1, blockName: 'dirt', floorName: 'stone' });
    const sfBot = createBot({ world: stoneFloor, items: [SHOVEL, ice(2)] });
    await sfBot.metro.start(1, 'north');
    assert.deepEqual(sfBot.dug, []);
    assert.deepEqual(sfBot.chatMessages, [NO_PICKAXE]);

    // Missing non-pickaxe required tool (shears for cobweb).
    const cobwebWorld = createWorld();
    makeSolidCorridor(cobwebWorld, { steps: 1, blockName: 'dirt', floorName: 'dirt' });
    cobwebWorld.set(vec(0, 64, -1), 'cobweb');
    const cwBot = createBot({ world: cobwebWorld, items: [SHOVEL, ice(2)] });
    await cwBot.metro.start(1, 'north');
    assert.deepEqual(cwBot.dug, []);
    assert.deepEqual(cwBot.chatMessages, [MISSING_TOOL]);

    // With shears, cobweb is dug cleanly.
    const cwOkBot = createBot({
        world: cobwebWorld,
        items: [SHOVEL, SHEARS, ice(2)],
    });
    await cwOkBot.metro.start(1, 'north');
    assert.deepEqual(cwOkBot.chatMessages, [
        'Finished building metro (1 block).',
    ]);

    // Bedrock in tunnel.
    const bedrockTunnel = createWorld();
    makeSolidCorridor(bedrockTunnel, { steps: 1 });
    bedrockTunnel.set(vec(1, 66, -1), 'bedrock');
    const btBot = createBot({ world: bedrockTunnel, items: [SHOVEL, ice(2)] });
    await btBot.metro.start(1, 'north');
    assert.deepEqual(btBot.dug, []);
    assert.deepEqual(btBot.chatMessages, [UNBREAKABLE]);

    // Bedrock in floor.
    const bedrockFloor = createWorld();
    makeSolidCorridor(bedrockFloor, { steps: 1 });
    bedrockFloor.set(vec(0, 63, -1), 'bedrock');
    const bfBot = createBot({ world: bedrockFloor, items: [SHOVEL, ice(2)] });
    await bfBot.metro.start(1, 'north');
    assert.deepEqual(bfBot.dug, []);
    assert.deepEqual(bfBot.chatMessages, [UNBREAKABLE]);
});

test('places torches every 5 blocks using wall preference, floor fallback, air-only check, and swallows torch errors', async () => {
    // 1. Left wall y=1 at steps 5 and 10, nothing at steps 1-4 or 6-9.
    const wallWorld = createWorld();
    makeSolidCorridor(wallWorld, { steps: 10, includeWalls: true });
    const wallBot = createBot({
        world: wallWorld,
        items: [SHOVEL, ice(20), torches(4)],
    });
    await wallBot.metro.start(10, 'north');

    const wallTorches = wallBot.placements.filter((p) => p.item === 'torch');
    assert.equal(wallTorches.length, 2);
    assert.deepEqual(wallTorches[0].target, [0, 65, -5]);
    assert.deepEqual(wallTorches[0].ref, [-1, 65, -5]);
    assert.deepEqual(wallTorches[0].face, [1, 0, 0]);
    assert.deepEqual(wallTorches[1].target, [0, 65, -10]);
    assert.deepEqual(wallTorches[1].ref, [-1, 65, -10]);
    assert.deepEqual(wallTorches[1].face, [1, 0, 0]);

    // 2. Right wall fallback when left wall is open.
    const rightWorld = createWorld();
    makeSolidCorridor(rightWorld, { steps: 5, includeWalls: false });
    rightWorld.set(vec(2, 65, -5), 'stone');
    const rightBot = createBot({
        world: rightWorld,
        items: [SHOVEL, ice(10), torches(1)],
    });
    await rightBot.metro.start(5, 'north');
    const rightTorch = rightBot.placements.filter((p) => p.item === 'torch');
    assert.equal(rightTorch.length, 1);
    assert.deepEqual(rightTorch[0].target, [1, 65, -5]);
    assert.deepEqual(rightTorch[0].ref, [2, 65, -5]);
    assert.deepEqual(rightTorch[0].face, [-1, 0, 0]);

    // 3. Open cave fallback: packed_ice floor lat=1, y=0.
    const caveWorld = createWorld();
    makeSolidCorridor(caveWorld, { steps: 5, includeWalls: false });
    const caveBot = createBot({
        world: caveWorld,
        items: [SHOVEL, ice(10), torches(1)],
    });
    await caveBot.metro.start(5, 'north');
    const caveTorch = caveBot.placements.filter((p) => p.item === 'torch');
    assert.equal(caveTorch.length, 1);
    assert.deepEqual(caveTorch[0].target, [1, 64, -5]);
    assert.deepEqual(caveTorch[0].ref, [1, 63, -5]);
    assert.deepEqual(caveTorch[0].face, [0, 1, 0]);

    // 4. Secondary cave fallback: lat=0, y=0 when lat=1, y=0 is not air (e.g. non-air short_grass).
    const secWorld = createWorld();
    makeSolidCorridor(secWorld, { steps: 5, includeWalls: false });
    secWorld.set(vec(1, 64, -5), 'short_grass');
    const secBot = createBot({
        world: secWorld,
        items: [SHOVEL, ice(10), torches(1)],
    });
    await secBot.metro.start(5, 'north');
    const secTorch = secBot.placements.filter((p) => p.item === 'torch');
    assert.equal(secTorch.length, 1);
    assert.deepEqual(secTorch[0].target, [0, 64, -5]);
    assert.deepEqual(secTorch[0].ref, [0, 63, -5]);
    assert.deepEqual(secTorch[0].face, [0, 1, 0]);

    // 5. Does not place torch into water or existing non-air block; silent skip if no torch.
    const noTorchWorld = createWorld();
    makeSolidCorridor(noTorchWorld, { steps: 5, includeWalls: true });
    const noTorchBot = createBot({
        world: noTorchWorld,
        items: [SHOVEL, ice(10)],
    });
    await noTorchBot.metro.start(5, 'north');
    assert.equal(
        noTorchBot.placements.filter((p) => p.item === 'torch').length,
        0,
    );
    assert.deepEqual(noTorchBot.chatMessages, [
        'Finished building metro (5 blocks).',
    ]);

    const blockedTargetWorld = createWorld();
    makeSolidCorridor(blockedTargetWorld, { steps: 5, includeWalls: false });
    blockedTargetWorld.set(vec(-1, 65, -5), 'stone');
    blockedTargetWorld.set(vec(0, 65, -5), 'short_grass');
    blockedTargetWorld.set(vec(2, 65, -5), 'stone');
    blockedTargetWorld.set(vec(1, 65, -5), 'short_grass');
    blockedTargetWorld.set(vec(1, 64, -5), 'short_grass');
    blockedTargetWorld.set(vec(0, 64, -5), 'short_grass');
    const btBot = createBot({
        world: blockedTargetWorld,
        items: [SHOVEL, ice(10), torches(1)],
    });
    await btBot.metro.start(5, 'north');
    assert.equal(btBot.placements.filter((p) => p.item === 'torch').length, 0);
    assert.deepEqual(btBot.chatMessages, [
        'Finished building metro (5 blocks).',
    ]);

    // 5b. Does not place torch into water appearing right before torch phase.
    const waterTorchWorld = createWorld();
    makeSolidCorridor(waterTorchWorld, { steps: 5, includeWalls: false });
    waterTorchWorld.set(vec(-1, 65, -5), 'stone');
    const wtBot = createBot({
        world: waterTorchWorld,
        items: [SHOVEL, ice(10), torches(1)],
    });
    wtBot.onGoto = (goal) => {
        if (goal.z === -5) {
            waterTorchWorld.set(vec(0, 65, -5), 'water');
            waterTorchWorld.set(vec(1, 64, -5), 'flowing_water');
            waterTorchWorld.set(vec(0, 64, -5), 'water');
        }
    };
    await wtBot.metro.start(5, 'north');
    assert.equal(wtBot.placements.filter((p) => p.item === 'torch').length, 0);
    assert.deepEqual(wtBot.chatMessages, [
        'Finished building metro (5 blocks).',
    ]);

    // 6. Torch placement error does NOT abort metro.
    const errWorld = createWorld();
    makeSolidCorridor(errWorld, { steps: 6, includeWalls: true });
    const errBot = createBot({
        world: errWorld,
        items: [SHOVEL, ice(12), torches(2)],
    });
    errBot.onPlace = async (record) => {
        if (record.item === 'torch') throw new Error('torch rejected');
    };
    await errBot.metro.start(6, 'north');
    assert.equal(errBot.gotoGoals.length, 6);
    assert.deepEqual(errBot.chatMessages, [
        'Finished building metro (6 blocks).',
    ]);
});

test('enables sneak when placing against interactive blocks and releases it even on error', async () => {
    for (const interactive of ['chest', 'furnace']) {
        const world = createWorld();
        world.set(vec(0, 63, 0), interactive);
        const bot = createBot({ world, items: [ice(2)] });

        await bot.metro.start(1, 'north');

        assert.equal(bot.placements[0].sneaking, true, interactive);
        assert.equal(bot.placements[1].sneaking, false, interactive);
        assert.equal(bot.controlStates.sneak, false, interactive);
        // true before interactive place, false in finally, false again on stop(false)
        assert.deepEqual(bot.sneakHistory, [true, false, false], interactive);
    }

    // Error during interactive placement must still release sneak.
    const errWorld = createWorld();
    errWorld.set(vec(0, 63, 0), 'chest');
    const errBot = createBot({ world: errWorld, items: [ice(2)] });
    errBot.onPlace = async () => {
        throw new Error('place failed');
    };
    const origError = console.error;
    console.error = () => {};
    try {
        await errBot.metro.start(1, 'north');
    } finally {
        console.error = origError;
    }

    assert.equal(errBot.controlStates.sneak, false);
    assert.equal(errBot.metro.active, false);
    assert.equal(errBot.pathfinder.movements, 'previous movements');
    assert.deepEqual(errBot.chatMessages, [
        'I could not continue building the metro.',
    ]);
});

test('stop cancels immediately mid-dig, mid-place, mid-goto, and mid-fall-settle and ignores stale outcomes', async () => {
    // Mid-dig
    {
        const world = createWorld();
        makeSolidCorridor(world, { steps: 2 });
        const bot = createBot({ world, items: [SHOVEL, ice(4)] });
        const wait = deferred();
        bot.onDig = () => wait.promise;

        const task = bot.metro.start(2, 'north');
        await flush();
        bot.metro.stop();
        wait.reject(new Error('stale dig error'));
        await task;

        assert.equal(bot.metro.active, false);
        assert.equal(bot.stopDiggingCalls, 1);
        assert.equal(bot.controlStates.sneak, false);
        assert.deepEqual(bot.pathfinder.goals, [null]);
        assert.equal(bot.pathfinder.movements, 'previous movements');
        assert.equal(bot.placements.length, 0);
        assert.deepEqual(bot.chatMessages, ['Stopped building metro.']);
    }

    // Mid-place on interactive block
    {
        const world = createWorld();
        world.set(vec(0, 63, 0), 'chest');
        const bot = createBot({ world, items: [ice(2)] });
        const wait = deferred();
        bot.onPlace = () => wait.promise;

        const task = bot.metro.start(1, 'north');
        await flush();
        assert.equal(bot.controlStates.sneak, true);
        bot.metro.stop();
        assert.equal(bot.controlStates.sneak, false);
        wait.resolve();
        await task;

        assert.equal(bot.gotoGoals.length, 0);
        assert.equal(bot.metro.active, false);
        assert.equal(bot.pathfinder.movements, 'previous movements');
        assert.deepEqual(bot.chatMessages, ['Stopped building metro.']);
    }

    // Mid-goto
    {
        const world = createWorld();
        world.set(vec(0, 63, 0), 'dirt');
        const bot = createBot({ world, items: [ice(4)] });
        const wait = deferred();
        bot.onGoto = () => wait.promise;

        const task = bot.metro.start(2, 'north');
        await flush();
        bot.metro.stop();
        wait.resolve();
        await task;

        assert.equal(bot.gotoGoals.length, 1);
        assert.equal(bot.metro.active, false);
        assert.equal(bot.pathfinder.movements, 'previous movements');
        assert.deepEqual(bot.chatMessages, ['Stopped building metro.']);
    }

    // Mid-fall-settle
    {
        const world = createWorld();
        world.set(vec(0, 63, 0), 'dirt');
        world.set(vec(0, 63, -1), 'packed_ice');
        world.set(vec(1, 63, -1), 'packed_ice');
        world.set(vec(0, 64, -1), 'gravel');
        const bot = createBot({
            world,
            items: [SHOVEL],
            pluginOptions: { fallSettleMs: 5000 },
        });

        const startAt = Date.now();
        const task = bot.metro.start(1, 'north');
        await flush();
        bot.metro.stop();
        await task;
        const elapsed = Date.now() - startAt;

        assert.ok(elapsed < 1000, `settle timer was not cancelled (${elapsed}ms)`);
        assert.equal(bot.gotoGoals.length, 0);
        assert.equal(bot.metro.active, false);
        assert.equal(bot.pathfinder.movements, 'previous movements');
        assert.deepEqual(bot.chatMessages, ['Stopped building metro.']);
    }
});

test('handles unexpected goto/dig errors by resetting state, restoring movements, and logging', async (t) => {
    const logged = [];
    t.mock.method(console, 'error', (...args) => logged.push(args));

    const world = createWorld();
    world.set(vec(0, 63, 0), 'dirt');
    const bot = createBot({ world, items: [ice(2)] });
    bot.pathfinder.movements = undefined;
    bot.onGoto = async () => {
        throw new Error('NoPath');
    };

    await bot.metro.start(1, 'north');

    assert.equal(bot.metro.active, false);
    assert.equal(bot.pathfinder.movements, undefined);
    assert.equal(logged.length, 1);
    assert.deepEqual(bot.chatMessages, [
        'I could not continue building the metro.',
    ]);
});

test('uses placeBlock fallback when _placeBlockWithOptions is absent and _placeBlockWithOptions options when present', async () => {
    const optWorld = createWorld();
    optWorld.set(vec(0, 63, 0), 'dirt');
    const optBot = createBot({
        world: optWorld,
        items: [ice(2)],
        useOptionsPlace: true,
    });
    await optBot.metro.start(1, 'north');
    assert.equal(optBot.placements[0].method, '_placeBlockWithOptions');
    assert.deepEqual(optBot.placements[0].options, {
        forceLook: true,
        swingArm: 'right',
    });

    const fbWorld = createWorld();
    fbWorld.set(vec(0, 63, 0), 'dirt');
    const fbBot = createBot({
        world: fbWorld,
        items: [ice(2)],
        useOptionsPlace: false,
    });
    await fbBot.metro.start(1, 'north');
    assert.equal(fbBot.placements[0].method, 'placeBlock');
    assert.deepEqual(fbBot.chatMessages, [
        'Finished building metro (1 block).',
    ]);
});

test('counts packed_ice and torch from inventory.slots when inventory.items is missing', async () => {
    const world = createWorld();
    makeSolidCorridor(world, { steps: 5, includeWalls: true });
    const bot = createBot({
        world,
        items: [ice(10), torches(1)],
        useSlotsOnly: true,
    });

    await bot.metro.start(5, 'north');

    assert.equal(
        bot.placements.filter((p) => p.item === 'packed_ice').length,
        10,
    );
    assert.equal(bot.placements.filter((p) => p.item === 'torch').length, 1);
    assert.deepEqual(bot.chatMessages, ['Finished building metro (5 blocks).']);
});

test('equips best tool using fallback material matching when block.digTime is missing', async () => {
    const world = createWorld();
    world.set(vec(0, 63, 0), 'stone');
    world.set(vec(0, 63, -1), 'packed_ice');
    world.set(vec(1, 63, -1), 'packed_ice');
    world.set(vec(0, 64, -1), 'stone');

    const bot = createBot({ world, items: [PICKAXE, SHOVEL] });
    const origBlockAt = bot.blockAt;
    bot.blockAt = (pos) => {
        const block = origBlockAt(pos);
        if (block) delete block.digTime;
        return block;
    };

    await bot.metro.start(1, 'north');

    assert.deepEqual(bot.equipped, [['iron_pickaxe', 'hand']]);
    assert.deepEqual(bot.chatMessages, ['Finished building metro (1 block).']);
});

test('selects pickaxe from inventory.slots when inventory.items is missing', async () => {
    const world = createWorld();
    world.set(vec(0, 63, 0), 'stone');
    world.set(vec(0, 64, -1), 'stone');
    world.set(vec(0, 63, -1), 'packed_ice');
    world.set(vec(1, 63, -1), 'packed_ice');

    const bot = createBot({
        world,
        items: [PICKAXE],
        useSlotsOnly: true,
    });

    await bot.metro.start(1, 'north');

    assert.deepEqual(bot.equipped, [['iron_pickaxe', 'hand']]);
    assert.deepEqual(bot.chatMessages, ['Finished building metro (1 block).']);
});

test('reports missing required tool when holding a wrong-tier pickaxe for harvestTools block', async () => {
    const world = createWorld();
    world.set(vec(0, 63, 0), 'stone');
    world.set(vec(0, 64, -1), 'stone');
    world.set(vec(0, 63, -1), 'packed_ice');
    world.set(vec(1, 63, -1), 'packed_ice');

    const bot = createBot({
        world,
        items: [{ name: 'wooden_pickaxe', type: 999 }],
    });

    await bot.metro.start(1, 'north');

    assert.deepEqual(bot.chatMessages, [
        'I do not have the required tool to continue building the metro.',
    ]);
});

test('fails cleanly when canDigBlock returns false in tunnel or floor', async () => {
    const tunnelWorld = createWorld();
    tunnelWorld.set(vec(0, 63, 0), 'dirt');
    tunnelWorld.set(vec(0, 64, -1), 'dirt');
    tunnelWorld.set(vec(0, 63, -1), 'packed_ice');
    tunnelWorld.set(vec(1, 63, -1), 'packed_ice');
    const tunnelBot = createBot({ world: tunnelWorld, items: [SHOVEL] });
    tunnelBot.canDigBlock = () => false;

    await tunnelBot.metro.start(1, 'north');
    assert.equal(tunnelBot.metro.active, false);
    assert.equal(tunnelBot.gotoGoals.length, 0);
    assert.deepEqual(tunnelBot.chatMessages, [
        'I cannot continue building the metro.',
    ]);

    const floorWorld = createWorld();
    floorWorld.set(vec(0, 63, 0), 'dirt');
    floorWorld.set(vec(0, 63, -1), 'dirt');
    floorWorld.set(vec(1, 63, -1), 'packed_ice');
    const floorBot = createBot({ world: floorWorld, items: [SHOVEL, ice(1)] });
    floorBot.canDigBlock = (block) => block.position.y >= 64;

    await floorBot.metro.start(1, 'north');
    assert.equal(floorBot.metro.active, false);
    assert.equal(floorBot.gotoGoals.length, 0);
    assert.deepEqual(floorBot.chatMessages, [
        'I cannot continue building the metro.',
    ]);
});

test('falls back to subsequent torch candidates when earlier placement rejects', async () => {
    const world = createWorld();
    makeSolidCorridor(world, { steps: 5, includeWalls: true });
    const bot = createBot({
        world,
        items: [SHOVEL, ice(10), torches(1)],
    });
    let torchAttempts = 0;
    bot.onPlace = async (record) => {
        if (record.item === 'torch') {
            torchAttempts++;
            // Reject left wall (x = -1) so it falls back to right wall (x = 2).
            if (record.ref[0] === -1) {
                throw new Error('cannot attach torch to left wall');
            }
        }
    };

    await bot.metro.start(5, 'north');

    assert.equal(torchAttempts, 2);
    const torchPlacements = bot.placements.filter((p) => p.item === 'torch');
    assert.equal(torchPlacements.length, 2);
    assert.deepEqual(torchPlacements[1].ref, [2, 65, -5]);
    assert.deepEqual(bot.chatMessages, ['Finished building metro (5 blocks).']);
});
