'use strict';

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');

const {
    vec,
    key,
    installPathfinderMock,
    createFakeBot,
    addPlayer,
    flush,
} = require('./helpers');

installPathfinderMock();
const fillModule = require('../terrain-bot/fill');

const {
    createFillPlugin,
    resolveTargetBlockName,
    computeFillPlan,
    isWithinReach,
} = fillModule;

const BLOCK_REGISTRY = {
    air: { id: 0, name: 'air' },
    stone: { id: 1, name: 'stone' },
    dirt: { id: 2, name: 'dirt' },
    cobblestone: { id: 3, name: 'cobblestone' },
    oak_planks: { id: 4, name: 'oak_planks' },
    water: { id: 5, name: 'water' },
    bedrock: { id: 6, name: 'bedrock' },
    chest: { id: 7, name: 'chest' },
    short_grass: { id: 8, name: 'short_grass' },
};

const ITEM_REGISTRY = {
    stone: { id: 1, name: 'stone', stackSize: 64 },
    dirt: { id: 2, name: 'dirt', stackSize: 64 },
    cobblestone: { id: 3, name: 'cobblestone', stackSize: 64 },
    oak_planks: { id: 4, name: 'oak_planks', stackSize: 64 },
    diamond_sword: { id: 50, name: 'diamond_sword', stackSize: 1 },
    iron_pickaxe: { id: 51, name: 'iron_pickaxe', stackSize: 1 },
};

function makeWorld() {
    const blocks = new Map();

    const setBlock = (pos, name, extra = {}) => {
        const floored = pos.floored();
        const isAir = name === 'air';
        const isEmpty =
            isAir || name === 'water' || name === 'short_grass';
        const block = {
            name,
            position: floored,
            boundingBox: isEmpty ? 'empty' : 'block',
            diggable: name !== 'bedrock' && !isAir && name !== 'water',
            material:
                name === 'stone' || name === 'cobblestone'
                    ? 'mineable/pickaxe'
                    : name === 'dirt'
                      ? 'mineable/shovel'
                      : undefined,
            ...extra,
        };
        blocks.set(key(floored), block);
        return block;
    };

    return { blocks, setBlock };
}

function makeFlatFloor(minX, maxX, minZ, maxZ, y = 63, material = 'stone') {
    const world = makeWorld();
    for (let x = minX; x <= maxX; x++) {
        for (let z = minZ; z <= maxZ; z++) {
            world.setBlock(vec(x, y, z), material);
        }
    }
    return world;
}

function createFillTestBot({
    world = makeFlatFloor(-5, 5, -5, 5, 63),
    inventory = [],
    pluginOptions = { waitPollMs: 10 },
} = {}) {
    const bot = createFakeBot('terrain');
    bot.entity = { position: vec(-2.5, 64, 0.5) };
    bot.entities = {};
    bot.controlStates = { sneak: false };
    bot.registry = {
        blocksByName: BLOCK_REGISTRY,
        itemsByName: ITEM_REGISTRY,
        foodsByName: { bread: {} },
    };
    bot.placements = [];
    bot.dug = [];
    bot.equipped = [];
    bot.heldItem = null;

    const slots = new Array(45).fill(null);
    let nextSlot = 9;
    for (const item of inventory) {
        if (nextSlot < 45) {
            slots[nextSlot] = {
                type: ITEM_REGISTRY[item.name]?.id ?? 99,
                stackSize: ITEM_REGISTRY[item.name]?.stackSize ?? 64,
                slot: nextSlot,
                ...item,
            };
            nextSlot++;
        }
    }

    bot.inventory = {
        slots,
        items() {
            return slots.slice(9, 45).filter((s) => s && s.count > 0);
        },
        emptySlotCount() {
            let count = 0;
            for (let i = 9; i < 45; i++) {
                if (!slots[i] || slots[i].count <= 0) count++;
            }
            return count;
        },
        addItem(name, count) {
            const stackSize = ITEM_REGISTRY[name]?.stackSize ?? 64;
            let remaining = count;
            for (let i = 9; i < 45 && remaining > 0; i++) {
                const cur = slots[i];
                if (cur && cur.name === name && cur.count < stackSize) {
                    const add = Math.min(remaining, stackSize - cur.count);
                    cur.count += add;
                    remaining -= add;
                }
            }
            for (let i = 9; i < 45 && remaining > 0; i++) {
                if (!slots[i] || slots[i].count <= 0) {
                    const put = Math.min(remaining, stackSize);
                    slots[i] = {
                        type: ITEM_REGISTRY[name]?.id ?? 99,
                        name,
                        count: put,
                        stackSize,
                        slot: i,
                    };
                    remaining -= put;
                }
            }
        },
    };

    bot.setControlState = mock.fn((control, state) => {
        bot.controlStates[control] = state;
    });

    bot.lookAt = mock.fn(async () => {});

    bot.equip = mock.fn(async (item) => {
        bot.heldItem = item;
        bot.equipped.push(item.name);
    });

    bot.blockAt = (pos) => {
        const floored = pos.floored();
        return (
            world.blocks.get(key(floored)) || {
                name: 'air',
                position: floored,
                boundingBox: 'empty',
                diggable: false,
            }
        );
    };

    bot.canDigBlock = (block) =>
        Boolean(
            block &&
                block.diggable !== false &&
                block.position.distanceTo(bot.entity.position) <= 5,
        );

    bot.stopDigging = mock.fn();
    bot.pathfinder.movements = 'initial-movements';
    bot.pathfinder.setMovements = mock.fn((m) => {
        bot.pathfinder.movements = m;
    });
    bot.pathfinder.goto = mock.fn(async (goal) => {
        if (goal && typeof goal.x === 'number') {
            bot.entity.position = vec(goal.x + 0.5, goal.y, goal.z + 0.5);
        }
    });

    bot.dig = mock.fn(async (block) => {
        const pos = block.position.floored();
        bot.dug.push({ pos, name: block.name });
        world.blocks.delete(key(pos));
    });

    bot._placeBlockWithOptions = mock.fn(async (refBlock, face, options = {}) => {
        assert.ok(bot.heldItem && bot.heldItem.count > 0, 'Must hold item');
        const dest = refBlock.position.offset(face.x, face.y, face.z);
        const itemName = bot.heldItem.name;
        bot.heldItem.count -= 1;
        if (bot.heldItem.count <= 0) {
            slots[bot.heldItem.slot] = null;
        }
        world.setBlock(dest, itemName);
        bot.placements.push({
            pos: dest,
            refPos: refBlock.position,
            refName: refBlock.name,
            face,
            itemName,
            sneak: bot.controlStates.sneak,
            options: { ...options },
        });
    });

    bot.loadPlugin(createFillPlugin(pluginOptions));
    return { bot, world };
}

test('pos1/pos2 selection supports feet, under, explicit coords, show, and clear', () => {
    const { bot } = createFillTestBot();
    addPlayer(bot, 'Steve', vec(3.9, 64.2, -2.1));

    bot.fill.setPosFromPlayer(1, 'Steve', false);
    assert.deepEqual(bot.fill.getSelection().pos1, { x: 3, y: 64, z: -3 });

    bot.fill.setPosFromPlayer(2, 'Steve', true);
    assert.deepEqual(bot.fill.getSelection().pos2, { x: 3, y: 63, z: -3 });
    assert.ok(
        bot.chatMessages.some((m) => m.includes('Selection: 1x2x1 (2 blocks).')),
    );

    bot.fill.setPos(2, 5, 64, -1);
    bot.fill.showSelection();
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Selection: pos1 (3, 64, -3), pos2 (5, 64, -1) — 3x1x3 (9 blocks).'),
        ),
    );

    bot.fill.clearSelection();
    assert.deepEqual(bot.fill.getSelection(), { pos1: null, pos2: null });
});

test('resolveTargetBlockName accepts explicit names and player held block, rejecting non-blocks', () => {
    const { bot } = createFillTestBot();
    const player = addPlayer(bot, 'Steve', vec(0, 64, 0));

    assert.deepEqual(resolveTargetBlockName(bot, 'Steve', 'minecraft:DIRT'), {
        ok: true,
        blockName: 'dirt',
    });
    assert.equal(resolveTargetBlockName(bot, 'Steve', 'water').ok, false);
    assert.equal(resolveTargetBlockName(bot, 'Steve', 'bedrock').ok, false);
    assert.equal(resolveTargetBlockName(bot, 'Steve', 'diamond_sword').ok, false);

    // Empty hand rejected
    assert.equal(resolveTargetBlockName(bot, 'Steve', null).ok, false);

    // Non-placeable held item rejected
    player.heldItem = { name: 'diamond_sword' };
    assert.equal(resolveTargetBlockName(bot, 'Steve', null).ok, false);

    // Placeable held block accepted
    player.heldItem = { name: 'cobblestone' };
    assert.deepEqual(resolveTargetBlockName(bot, 'Steve', null), {
        ok: true,
        blockName: 'cobblestone',
    });
});

test('computeFillPlan excludes already-matching and unbreakable blocks and allows oversized regions via batch refill', async () => {
    const world = makeFlatFloor(0, 2, 0, 0, 63);
    world.setBlock(vec(0, 64, 0), 'dirt');
    world.setBlock(vec(1, 64, 0), 'bedrock');
    // (2, 64, 0) is air -> only 1 dirt needed!

    const { bot } = createFillTestBot({
        world,
        inventory: [],
        pluginOptions: { waitPollMs: 50 },
    });

    const plan = computeFillPlan(
        bot,
        { x: 0, y: 64, z: 0 },
        { x: 2, y: 64, z: 0 },
        'dirt',
    );
    assert.equal(plan.totalBlocks, 3);
    assert.equal(plan.alreadyMatching, 1);
    assert.equal(plan.unbreakable, 1);
    assert.equal(plan.required, 1);
    assert.equal(plan.missing, 1);

    // Region larger than 36 * 64 = 2304 blocks is allowed and waits for the first batch!
    bot.fill.setPos(1, 0, 64, 0);
    bot.fill.setPos(2, 50, 64, 50); // 51x1x51 = 2601 blocks
    bot.chatMessages.length = 0;
    const fillPromise = bot.fill.start('Steve', 'dirt');
    await flush();
    assert.equal(bot.fill.active, true);
    assert.equal(bot.fill.state, 'waiting');
    assert.ok(
        bot.chatMessages.some((m) => m.includes('Need 2599 dirt (have 0)')),
    );
    bot.fill.stop(true);
    await fillPromise;
});

test('fill replaces foreign solid blocks with best tool, overwrites water, skips bedrock, and restores movements', async () => {
    const world = makeFlatFloor(-2, 4, -2, 2, 63);
    world.setBlock(vec(0, 64, 0), 'dirt'); // already target
    world.setBlock(vec(1, 64, 0), 'stone'); // foreign solid -> dig with pickaxe
    world.setBlock(vec(2, 64, 0), 'water'); // liquid -> overwrite
    world.setBlock(vec(3, 64, 0), 'bedrock'); // unbreakable -> skip

    const { bot } = createFillTestBot({
        world,
        inventory: [
            { name: 'iron_pickaxe', count: 1 },
            { name: 'dirt', count: 2 },
        ],
    });

    bot.fill.setPos(1, 0, 64, 0);
    bot.fill.setPos(2, 3, 64, 0);
    await bot.fill.start('Steve', 'dirt');

    assert.equal(bot.fill.active, false);
    assert.equal(bot.pathfinder.movements, 'initial-movements');
    assert.equal(bot.blockAt(vec(0, 64, 0)).name, 'dirt');
    assert.equal(bot.blockAt(vec(1, 64, 0)).name, 'dirt');
    assert.equal(bot.blockAt(vec(2, 64, 0)).name, 'dirt');
    assert.equal(bot.blockAt(vec(3, 64, 0)).name, 'bedrock');

    assert.deepEqual(
        bot.dug.map((d) => [d.name, ...d.pos.toArray()]),
        [['stone', 1, 64, 0]],
    );
    assert.ok(bot.equipped.includes('iron_pickaxe'));
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Finished filling region with dirt (2 placed, 1 replaced, 1 skipped).'),
        ),
    );
});

test('fill starts immediately with available blocks and pauses to auto-refill across multiple batches', async () => {
    const world = makeFlatFloor(-2, 6, -2, 2, 63);
    const { bot } = createFillTestBot({
        world,
        inventory: [{ name: 'oak_planks', count: 2 }],
        pluginOptions: { waitPollMs: 10 },
    });

    bot.fill.setPos(1, 0, 64, 0);
    bot.fill.setPos(2, 4, 64, 0); // 5 blocks needed, starts with 2

    const refillBatches = [2, 1];
    let nextDropId = 40;
    let activeDrop = null;

    // Spawn a drop whenever the bot announces it ran out of blocks
    const origChat = bot.chat.bind(bot);
    bot.chat = (msg) => {
        origChat(msg);
        if (msg.startsWith('Out of oak_planks!') && refillBatches.length > 0) {
            const amount = refillBatches.shift();
            const id = nextDropId++;
            const pos = vec(-1, 64, 0);
            activeDrop = { id, amount, pos };
            bot.entities[id] = { id, name: 'item', position: pos, isValid: true };
        }
    };

    const origGoto = bot.pathfinder.goto;
    bot.pathfinder.goto = mock.fn(async (goal) => {
        await origGoto(goal);
        if (
            activeDrop &&
            bot.entities[activeDrop.id] &&
            bot.entity.position.distanceTo(activeDrop.pos) <= 1.5
        ) {
            bot.inventory.addItem('oak_planks', activeDrop.amount);
            delete bot.entities[activeDrop.id];
            activeDrop = null;
        }
    });

    await bot.fill.start('Steve', 'oak_planks');

    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('5 needed, have 2 — will pause to refill when empty'),
        ),
    );
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Out of oak_planks! Need 3 more to finish.'),
        ),
    );
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Out of oak_planks! Need 1 more to finish.'),
        ),
    );
    assert.ok(
        bot.chatMessages.some((m) => m.includes('Resuming fill.')),
    );
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Finished filling region with oak_planks (5 placed).'),
        ),
    );
    for (let x = 0; x <= 4; x++) {
        assert.equal(bot.blockAt(vec(x, 64, 0)).name, 'oak_planks');
    }
});

test('fill starting with 0 blocks waits, collects multiple nearby drops, and builds', async () => {
    const world = makeFlatFloor(-2, 4, -2, 2, 63);
    const { bot } = createFillTestBot({
        world,
        inventory: [],
        pluginOptions: { waitPollMs: 10 },
    });

    bot.fill.setPos(1, 0, 64, 0);
    bot.fill.setPos(2, 2, 64, 0); // 3 blocks needed, have 0

    // Two drops lying nearby (2 + 1 = 3): bot should pick up both before starting!
    const drops = [
        { id: 51, pos: vec(-1, 64, 0), amount: 2 },
        { id: 52, pos: vec(-1, 64, 1), amount: 1 },
    ];
    for (const d of drops) {
        bot.entities[d.id] = { id: d.id, name: 'item', position: d.pos, isValid: true };
    }

    const origGoto = bot.pathfinder.goto;
    bot.pathfinder.goto = mock.fn(async (goal) => {
        await origGoto(goal);
        for (const d of drops) {
            if (
                bot.entities[d.id] &&
                bot.entity.position.distanceTo(d.pos) <= 1.5
            ) {
                bot.inventory.addItem('oak_planks', d.amount);
                delete bot.entities[d.id];
            }
        }
    });

    await bot.fill.start('Steve', 'oak_planks');

    assert.ok(
        bot.chatMessages.some((m) => m.includes('Need 3 oak_planks (have 0)')),
    );
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Got 3 oak_planks (3 left). Starting fill.'),
        ),
    );
    for (let x = 0; x <= 2; x++) {
        assert.equal(bot.blockAt(vec(x, 64, 0)).name, 'oak_planks');
    }
});

test('multi-pass fill builds an overhanging bridge row from a single anchored end', async () => {
    const world = makeWorld();
    // Anchor ledge at x=2..3; (0, 64, 0) and (1, 64, 0) float over air!
    world.setBlock(vec(2, 63, 0), 'stone');
    world.setBlock(vec(3, 63, 0), 'stone');

    const { bot } = createFillTestBot({
        world,
        inventory: [{ name: 'cobblestone', count: 3 }],
    });
    bot.entity.position = vec(3.5, 64, 0.5);

    bot.fill.setPos(1, 0, 64, 0);
    bot.fill.setPos(2, 2, 64, 0);
    await bot.fill.start('Steve', 'cobblestone');

    assert.equal(bot.blockAt(vec(2, 64, 0)).name, 'cobblestone');
    assert.equal(bot.blockAt(vec(1, 64, 0)).name, 'cobblestone');
    assert.equal(bot.blockAt(vec(0, 64, 0)).name, 'cobblestone');
    assert.equal(bot.placements.length, 3);
    // Placed in support-available order: x=2 first, then x=1, then x=0!
    assert.deepEqual(
        bot.placements.map((p) => p.pos.x),
        [2, 1, 0],
    );
});

test('steps off target cell before placing and sneaks when clicking interactive reference block', async () => {
    const world = makeFlatFloor(-2, 2, -2, 2, 63);
    world.setBlock(vec(0, 63, 0), 'chest'); // interactive reference below!

    const { bot } = createFillTestBot({
        world,
        inventory: [{ name: 'dirt', count: 1 }],
    });
    // Bot starts standing right inside target block (0, 64, 0)
    bot.entity.position = vec(0.5, 64, 0.5);

    bot.fill.setPos(1, 0, 64, 0);
    bot.fill.setPos(2, 0, 64, 0);
    await bot.fill.start('Steve', 'dirt');

    assert.equal(bot.blockAt(vec(0, 64, 0)).name, 'dirt');
    assert.equal(bot.placements.length, 1);
    assert.equal(bot.placements[0].refName, 'chest');
    assert.equal(bot.placements[0].sneak, true);
    assert.equal(bot.controlStates.sneak, false);
    assert.notDeepEqual(bot.entity.position.floored().toArray(), [0, 64, 0]);
});

test('stop fill cancels resource waiting immediately and restores movements', async () => {
    const { bot } = createFillTestBot({
        inventory: [],
        pluginOptions: { waitPollMs: 500 },
    });

    bot.fill.setPos(1, 0, 64, 0);
    bot.fill.setPos(2, 1, 64, 0);
    const fillPromise = bot.fill.start('Steve', 'dirt');
    await flush();

    assert.equal(bot.fill.active, true);
    assert.equal(bot.fill.state, 'waiting');

    bot.fill.stop(true);
    await fillPromise;

    assert.equal(bot.fill.active, false);
    assert.equal(bot.fill.state, 'idle');
    assert.equal(bot.pathfinder.movements, 'initial-movements');
    assert.ok(bot.chatMessages.includes('Stopped filling.'));
});

test('wall fill builds all reachable vertical layers in one pass instead of walking back and forth per layer', async () => {
    const world = makeFlatFloor(-1, 11, -1, 3, 63);
    const { bot } = createFillTestBot({
        world,
        inventory: [{ name: 'cobblestone', count: 64 }],
    });
    bot.entity.position = vec(0.5, 64, 1.5);

    // Eye-level reach check: block 3 above feet (y=67) is reachable from ground y=64
    assert.equal(isWithinReach(bot, vec(0, 67, 0)), true);

    // 10-wide, 3-tall wall (30 blocks)
    bot.fill.setPos(1, 0, 64, 0);
    bot.fill.setPos(2, 9, 66, 0);

    // Keep goto standing beside the wall (z=1) just like real pathfinder GoalNear
    bot.pathfinder.goto = mock.fn(async (goal) => {
        if (goal && typeof goal.x === 'number') {
            const standZ = goal.z === 0 ? 1.5 : goal.z + 0.5;
            bot.entity.position = vec(goal.x + 0.5, 64, standZ);
        }
    });

    await bot.fill.start('Steve', 'cobblestone');

    assert.equal(bot.placements.length, 30);
    for (let x = 0; x <= 9; x++) {
        for (let y = 64; y <= 66; y++) {
            assert.equal(bot.blockAt(vec(x, y, 0)).name, 'cobblestone');
        }
    }

    // Upper blocks near x=0 (y=66) must be placed BEFORE walking out to far end x=9 (y=64)!
    const topNearIdx = bot.placements.findIndex(
        (p) => p.pos.x === 0 && p.pos.y === 66,
    );
    const bottomFarIdx = bot.placements.findIndex(
        (p) => p.pos.x === 9 && p.pos.y === 64,
    );
    assert.ok(
        topNearIdx !== -1 && bottomFarIdx !== -1 && topNearIdx < bottomFarIdx,
        `Expected (0,66,0) [idx=${topNearIdx}] to be placed before (9,64,0) [idx=${bottomFarIdx}]`,
    );

    // Should traverse the 10-block wall in only 2-3 hops total!
    assert.ok(
        bot.pathfinder.goto.mock.callCount() <= 4,
        `Expected <= 4 pathfinder moves for 10x3 wall, got ${bot.pathfinder.goto.mock.callCount()}`,
    );
});
