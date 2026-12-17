'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
    vec,
    key,
    installPathfinderMock,
    flush,
} = require('./helpers');

installPathfinderMock();
const miningPlugin = require('../miner-bot/mining');
const { AutonomousMiner, MinerState, ORE_FILTER_MAP } = miningPlugin;

function createTestBot() {
    const bot = new EventEmitter();
    bot.username = 'chop';
    bot.chatMessages = [];
    bot.entity = {
        position: vec(0, 64, 0),
        yaw: 0,
        height: 1.6,
        velocity: { x: 0, y: 0, z: 0 },
        onGround: true,
        effects: {},
    };
    bot.entities = {};
    bot.chat = (msg) => bot.chatMessages.push(msg);
    bot.stopDigging = () => {};
    bot.clearControlStates = () => {};
    bot.loadPlugin = (plugin) => plugin(bot);
    bot.pathfinder = {
        setGoal: () => {},
        stop: () => {},
        setMovements: () => {},
        goto: async () => {},
    };
    bot.inventory = {
        items: () => [],
        on: () => {},
        removeListener: () => {},
    };
    bot.findBlocks = () => [];
    bot.blockAt = () => null;
    bot.canDigBlock = () => true;
    bot.canSeeBlock = () => true;
    bot.dig = async () => {};
    bot.equip = async () => {};
    bot.lookAt = async () => {};
    bot.placeBlock = async () => {};
    return bot;
}

test('registers mining plugin and exposes miner instance', () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);

    assert.ok(bot.mining);
    assert.ok(bot.autonomousMiner);
    assert.equal(bot.mining, miner);
    assert.equal(miner.active, false);
    assert.equal(miner.state, MinerState.IDLE);
});

test('pre-check fails when mandatory tools or torches are missing', async () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);

    // Empty inventory -> missing pickaxe, shovel, torch
    bot.inventory.items = () => [];

    await miner.start();

    assert.equal(miner.active, false);
    assert.equal(miner.state, MinerState.IDLE);
    assert.ok(
        bot.chatMessages.some((msg) =>
            msg.includes('Pre-flight check failed! Missing required items: pickaxe, shovel, torch')
        )
    );
});

test('pre-check reports specific missing items', async () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);

    // Only pickaxe present, missing shovel and torch
    bot.inventory.items = () => [
        { name: 'iron_pickaxe', count: 1 },
    ];

    await miner.start();

    assert.equal(miner.active, false);
    assert.ok(
        bot.chatMessages.some((msg) =>
            msg.includes('Missing required items: shovel, torch')
        )
    );
});

test('declines unknown ore filters with list of valid keys', async () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);

    await miner.start('emerald');

    assert.equal(miner.active, false);
    assert.equal(miner.state, MinerState.IDLE);
    assert.ok(
        bot.chatMessages.some((msg) =>
            msg.includes('Unknown ore filter: "emerald". Valid keys: gold, iron, coal, diamond, debris.')
        )
    );
});

test('accepts valid ore filters and sets target ores', () => {
    const bot = createTestBot();
    const miner = new AutonomousMiner(bot);

    // Test with diamond
    miner.targetOreFilter = 'diamond';
    miner.targetOres = ORE_FILTER_MAP.diamond;

    assert.deepEqual(miner.targetOres, ['diamond_ore', 'deepslate_diamond_ore']);
    assert.deepEqual(ORE_FILTER_MAP.debris, ['ancient_debris']);
});

test('stop halts mining and clears active flag and physical controls', () => {
    const bot = createTestBot();
    let stopDiggingCalled = false;
    let clearControlsCalled = false;
    bot.stopDigging = () => { stopDiggingCalled = true; };
    bot.clearControlStates = () => { clearControlsCalled = true; };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;

    miner.stop('User stopped.');

    assert.equal(miner.active, false);
    assert.equal(miner.state, MinerState.IDLE);
    assert.equal(stopDiggingCalled, true);
    assert.equal(clearControlsCalled, true);
    assert.ok(bot.chatMessages.some((msg) => msg.includes('[Miner] Halted: User stopped.')));
});

test('hazard detection spots lava in forward inspection range', () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);
    miner.active = true;
    miner.miningVector = vec(0, 0, -1); // Facing north (negative Z)

    // Lava block 2 blocks ahead
    const lavaPos = vec(0, 64, -2);
    bot.blockAt = (pos) => {
        if (pos.x === lavaPos.x && pos.y === lavaPos.y && pos.z === lavaPos.z) {
            return { name: 'lava' };
        }
        return { name: 'stone' };
    };

    const hazard = miner._detectHazards();
    assert.ok(hazard);
    assert.equal(hazard.type, 'LAVA');
    assert.equal(hazard.name, 'lava');
});

test('hazard detection spots water in forward inspection range', () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);
    miner.active = true;
    miner.miningVector = vec(1, 0, 0); // Facing east (positive X)

    const waterPos = vec(2, 64, 0);
    bot.blockAt = (pos) => {
        if (pos.x === waterPos.x && pos.y === waterPos.y && pos.z === waterPos.z) {
            return { name: 'water' };
        }
        return { name: 'stone' };
    };

    const hazard = miner._detectHazards();
    assert.ok(hazard);
    assert.equal(hazard.type, 'WATER');
    assert.equal(hazard.name, 'water');
});

test('hazard detection spots hostile mobs within danger radius', () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);
    miner.active = true;

    // Creeper 5 blocks away (danger radius is 8)
    bot.entities = {
        creeper1: {
            name: 'creeper',
            position: vec(3, 64, 4),
        },
    };

    const hazard = miner._detectHazards();
    assert.ok(hazard);
    assert.equal(hazard.type, 'HOSTILE_MOB');
    assert.equal(hazard.name, 'creeper');
});

test('ignores passive mobs outside or inside danger radius', () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);
    miner.active = true;

    // Cow right next to the bot
    bot.entities = {
        cow1: {
            name: 'cow',
            position: vec(1, 64, 0),
        },
    };

    const hazard = miner._detectHazards();
    assert.equal(hazard, null);
});

test('calculates correct cardinal direction from yaw', () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);

    // North (yaw = 0): -sin(0) = 0, -cos(0) = -1 -> (0, 0, -1)
    let dir = miner._getCardinalDirection(0);
    assert.equal(dir.x, 0);
    assert.equal(dir.z, -1);

    // South (yaw = Math.PI): -sin(pi) ≈ 0, -cos(pi) = 1 -> (0, 0, 1)
    dir = miner._getCardinalDirection(Math.PI);
    assert.equal(dir.x, 0);
    assert.equal(dir.z, 1);

    // West (yaw = Math.PI / 2): -sin(pi/2) = -1, -cos(pi/2) ≈ 0 -> (-1, 0, 0)
    dir = miner._getCardinalDirection(Math.PI / 2);
    assert.equal(dir.x, -1);
    assert.equal(dir.z, 0);

    // East (yaw = -Math.PI / 2): -sin(-pi/2) = 1, -cos(-pi/2) ≈ 0 -> (1, 0, 0)
    dir = miner._getCardinalDirection(-Math.PI / 2);
    assert.equal(dir.x, 1);
    assert.equal(dir.z, 0);
});

test('tool tier sorting selects highest tier available', () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);

    bot.inventory.items = () => [
        { name: 'wooden_pickaxe', count: 1 },
        { name: 'diamond_pickaxe', count: 1 },
        { name: 'iron_pickaxe', count: 1 },
    ];

    const pickaxes = miner._getTools('pickaxe');
    assert.equal(pickaxes.length, 3);
    assert.equal(pickaxes[0].name, 'diamond_pickaxe');
    assert.equal(pickaxes[1].name, 'iron_pickaxe');
    assert.equal(pickaxes[2].name, 'wooden_pickaxe');
});

test('runtime depletion halt triggers when pickaxes run out', () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;

    // Has shovel and torch, but 0 pickaxes
    bot.inventory.items = () => [
        { name: 'iron_shovel', count: 1 },
        { name: 'torch', count: 64 },
    ];

    const depleted = miner._checkRuntimeDepletion();
    assert.equal(depleted, 'pickaxe');

    miner._triggerDepletionHalt(depleted);
    assert.equal(miner.active, false);
    assert.equal(miner.state, MinerState.EMERGENCY_STOP);
    assert.ok(
        bot.chatMessages.some((msg) =>
            msg.includes('RUNTIME DEPLETION HALT: Out of pickaxe (0 remaining)!')
        )
    );
});

test('debris pre-check requires a diamond or netherite pickaxe', async () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);

    bot.inventory.items = () => [
        { name: 'iron_pickaxe', count: 1 },
        { name: 'iron_shovel', count: 1 },
        { name: 'torch', count: 64 },
    ];

    await miner.start('debris');

    assert.equal(miner.active, false);
    assert.equal(miner.state, MinerState.IDLE);
    assert.ok(
        bot.chatMessages.some((msg) =>
            msg.includes('Missing required items: diamond or netherite pickaxe')
        )
    );
});

test('debris runtime depletion halts if high-tier pickaxe breaks leaving only iron pickaxe', () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);
    miner.active = true;
    miner.targetOreFilter = 'debris';
    miner.targetOres = ORE_FILTER_MAP.debris;
    miner.state = MinerState.DIG_CORRIDOR;

    bot.inventory.items = () => [
        { name: 'iron_pickaxe', count: 1 },
        { name: 'iron_shovel', count: 1 },
        { name: 'torch', count: 64 },
    ];

    const depleted = miner._checkRuntimeDepletion();
    assert.equal(depleted, 'diamond or netherite pickaxe');
});

test('unfiltered ore ID resolution skips ancient_debris without diamond or netherite pickaxe', () => {
    const bot = createTestBot();
    bot.registry = {
        blocksByName: {
            diamond_ore: { id: 10 },
            ancient_debris: { id: 20 },
        },
    };
    const miner = miningPlugin(bot);

    bot.inventory.items = () => [{ name: 'iron_pickaxe', count: 1 }];
    assert.deepEqual(miner._getOreBlockIds(), [10]);

    bot.inventory.items = () => [{ name: 'netherite_pickaxe', count: 1 }];
    assert.deepEqual(miner._getOreBlockIds(), [10, 20]);
});

test('debris mining staircases to Y=15 before scanning and corridor mining', async () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 18, 0);
    bot.entity.yaw = 0; // Facing north (0, 0, -1)
    bot.inventory.items = () => [
        { name: 'diamond_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];

    const dugPositions = [];
    const visitedGoals = [];
    const cleared = new Set(['0,18,0', '0,19,0']);

    bot.blockAt = (pos) => {
        const k = key(pos);
        if (cleared.has(k)) {
            return { position: pos, name: 'air', boundingBox: 'empty' };
        }
        return { position: pos, name: 'netherrack', boundingBox: 'block' };
    };

    bot.dig = async (block) => {
        dugPositions.push(key(block.position));
        cleared.add(key(block.position));
    };

    const miner = miningPlugin(bot, { stepDelayMs: 1, dropCollectDelayMs: 1 });

    bot.pathfinder.goto = async (goal) => {
        visitedGoals.push([goal.x, goal.y, goal.z]);
        bot.entity.position = vec(goal.x, goal.y, goal.z);
        if (goal.y === 15) {
            // Stop once we verify it reached Y=15 and transitions to SCANNING
            setImmediate(() => miner.stop('Reached Y=15 in test.'));
        }
    };

    await miner.start('ancient debris');

    assert.equal(miner.targetOreFilter, 'debris');
    assert.deepEqual(visitedGoals, [
        [0, 17, -1],
        [0, 16, -2],
        [0, 15, -3],
    ]);
    assert.equal(bot.entity.position.y, 15);
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Adjusting elevation from Y=18 to Y=15')
        )
    );
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Reached target elevation Y=15.')
        )
    );
    assert.ok(dugPositions.length >= 9);
});

test('lava ahead reroutes miner to a safe side direction instead of emergency stopping', () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 15, 0);
    bot.inventory.items = () => [
        { name: 'diamond_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];

    bot.blockAt = (pos) => {
        if (pos.x === 0 && pos.y === 15 && pos.z === -2) {
            return { position: pos, name: 'lava', boundingBox: 'empty' };
        }
        return { position: pos, name: 'netherrack', boundingBox: 'block' };
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;
    miner.miningVector = vec(0, 0, -1); // Facing north

    miner._onPhysicsTick();

    assert.equal(miner.active, true);
    assert.equal(miner.state, MinerState.DIG_CORRIDOR);
    // Right turn from north (0, 0, -1) is east (1, 0, 0)
    assert.deepEqual(
        [miner.miningVector.x, miner.miningVector.z],
        [1, 0],
    );
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Lava detected at (0, 15, -2). Rerouting'),
        ),
    );
});

test('lava ahead and to the right reroutes miner to the left', () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 15, 0);
    bot.inventory.items = () => [
        { name: 'diamond_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];

    bot.blockAt = (pos) => {
        if (
            (pos.x === 0 && pos.y === 15 && pos.z === -2) ||
            (pos.x === 2 && pos.y === 15 && pos.z === 0)
        ) {
            return { position: pos, name: 'lava', boundingBox: 'empty' };
        }
        return { position: pos, name: 'netherrack', boundingBox: 'block' };
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;
    miner.miningVector = vec(0, 0, -1); // Facing north

    miner._onPhysicsTick();

    assert.equal(miner.active, true);
    // Left turn from north (0, 0, -1) is west (-1, 0, 0)
    assert.deepEqual(
        [miner.miningVector.x, miner.miningVector.z],
        [-1, 0],
    );
});

test('miner triggers emergency stop when surrounded by lava on all sides or standing in lava', () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 15, 0);
    bot.inventory.items = () => [
        { name: 'diamond_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];

    // Lava in all 4 cardinal directions
    bot.blockAt = (pos) => {
        if (
            pos.y === 15 &&
            ((Math.abs(pos.x) === 2 && pos.z === 0) ||
                (Math.abs(pos.z) === 2 && pos.x === 0))
        ) {
            return { position: pos, name: 'lava', boundingBox: 'empty' };
        }
        return { position: pos, name: 'netherrack', boundingBox: 'block' };
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;
    miner.miningVector = vec(0, 0, -1);

    miner._onPhysicsTick();

    assert.equal(miner.active, false);
    assert.equal(miner.state, MinerState.EMERGENCY_STOP);
    assert.ok(
        bot.chatMessages.some((m) => m.includes('EMERGENCY STOP! Hazard detected: LAVA')),
    );
});

test('bridges air gap in corridor floor using building blocks from inventory', async () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 15, 0);
    const netherrack = { name: 'netherrack', slot: 39, count: 16 };
    bot.inventory.items = () => [
        { name: 'diamond_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
        netherrack,
    ];

    const airSet = new Set(['0,14,-1']);
    const placed = [];
    bot.blockAt = (pos) => {
        if (airSet.has(key(pos))) {
            return { position: pos, name: 'air', boundingBox: 'empty' };
        }
        return { position: pos, name: 'netherrack', boundingBox: 'block' };
    };
    bot.equip = async () => {};
    bot.placeBlock = async (refBlock, face) => {
        const target = refBlock.position.offset(face.x, face.y, face.z);
        placed.push(key(target));
        airSet.delete(key(target));
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;
    miner.miningVector = vec(0, 0, -1);

    const floorPos = vec(0, 14, -1);
    const status = await miner._handleFloorCheck(floorPos, bot.blockAt(floorPos), 0);

    assert.equal(status, 'ok');
    assert.deepEqual(placed, ['0,14,-1']);
    assert.equal(miner.active, true);
    assert.deepEqual([miner.miningVector.x, miner.miningVector.z], [0, -1]);
    assert.ok(
        bot.chatMessages.some((m) => m.includes('Bridged floor gap at (0, 14, -1)')),
    );
});

test('reroutes around floor air gap when no building blocks are available', async () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 15, 0);
    bot.inventory.items = () => [
        { name: 'diamond_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];

    bot.blockAt = (pos) => {
        if (pos.x === 0 && pos.y === 14 && pos.z === -1) {
            return { position: pos, name: 'air', boundingBox: 'empty' };
        }
        return { position: pos, name: 'netherrack', boundingBox: 'block' };
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;
    miner.miningVector = vec(0, 0, -1);

    const floorPos = vec(0, 14, -1);
    const status = await miner._handleFloorCheck(floorPos, bot.blockAt(floorPos), 0);

    assert.equal(status, 'rerouted');
    assert.equal(miner.active, true);
    assert.deepEqual([miner.miningVector.x, miner.miningVector.z], [1, 0]);
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Floor gap (air) detected at (0, 14, -1). Rerouting'),
        ),
    );
});

test('RETURN_TO_ANCHOR shifts anchor to nearest safe floor when original anchor floor is missing', async () => {
    const bot = createTestBot();
    bot.entity.position = vec(5, 15, 0);
    bot.inventory.items = () => [
        { name: 'diamond_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];

    bot.blockAt = (pos) => {
        // Original anchor (0, 15, 0) has its floor (0, 14, 0) mined out
        if (pos.x === 0 && pos.y === 14 && pos.z === 0) {
            return { position: pos, name: 'air', boundingBox: 'empty' };
        }
        if (pos.y >= 15) {
            return { position: pos, name: 'air', boundingBox: 'empty' };
        }
        return { position: pos, name: 'netherrack', boundingBox: 'block' };
    };

    let reachedGoal = null;
    bot.pathfinder.goto = async (goal) => {
        reachedGoal = [goal.x, goal.y, goal.z];
        bot.entity.position = vec(goal.x, goal.y, goal.z);
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.RETURN_TO_ANCHOR;
    miner.miningVector = vec(0, 0, -1);
    miner.anchorPos = vec(0, 15, 0);

    await miner._handleReturnToAnchorState();

    assert.equal(miner.active, true);
    assert.equal(miner.state, MinerState.DIG_CORRIDOR);
    assert.notDeepEqual(reachedGoal, [0, 15, 0]);
    assert.equal(reachedGoal[1], 15);
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Tunnel anchor floor is missing; adjusting anchor'),
        ),
    );
});

test('cursor selectedItem is counted so mid-equip swaps do not falsely trigger depletion', () => {
    const bot = createTestBot();
    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;

    // Torches temporarily moved to cursor (selectedItem) during bot.equip()
    bot.inventory.items = () => [
        { name: 'diamond_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
    ];
    bot.inventory.selectedItem = { name: 'torch', count: 64 };

    assert.equal(miner._checkRuntimeDepletion(), null);
    assert.equal(miner._getTorchCount(), 64);
});

test('transient inventory slot swap does not halt miner while genuine depletion does after debounce', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const bot = createTestBot();
    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;

    // Simulate 1-packet gap where torches disappear during slot swap
    let hasTorches = false;
    bot.inventory.items = () =>
        hasTorches
            ? [
                  { name: 'diamond_pickaxe', slot: 36, count: 1 },
                  { name: 'iron_shovel', slot: 37, count: 1 },
                  { name: 'torch', slot: 38, count: 32 },
              ]
            : [
                  { name: 'diamond_pickaxe', slot: 36, count: 1 },
                  { name: 'iron_shovel', slot: 37, count: 1 },
              ];

    miner._onInventoryChange();
    t.mock.timers.tick(100);
    // Second packet arrives: torches are back in the target slot
    hasTorches = true;
    miner._onInventoryChange();
    t.mock.timers.tick(500);

    assert.equal(miner.active, true);
    assert.equal(miner.state, MinerState.DIG_CORRIDOR);

    // Now torches genuinely run out and stay at 0 past 400ms
    hasTorches = false;
    miner._onInventoryChange();
    t.mock.timers.tick(450);

    assert.equal(miner.active, false);
    assert.equal(miner.state, MinerState.EMERGENCY_STOP);
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('RUNTIME DEPLETION HALT: Out of torch (0 remaining)!'),
        ),
    );
});

test('goal-changed error triggered by lava reroute during goto does not cause emergency stop', async () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 15, 0);
    bot.inventory.items = () => [
        { name: 'diamond_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];

    let lavaAppeared = false;
    bot.blockAt = (pos) => {
        if (lavaAppeared && pos.x === 0 && pos.y === 15 && pos.z === -2) {
            return { position: pos, name: 'lava', boundingBox: 'empty' };
        }
        return { position: pos, name: 'netherrack', boundingBox: 'block' };
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;
    miner.miningVector = vec(0, 0, -1);

    bot.pathfinder.goto = async () => {
        // Lava appears mid-step; physics tick reroutes and calls setGoal(null)
        lavaAppeared = true;
        miner._onPhysicsTick();
        throw new Error('The goal was changed before it could be completed!');
    };

    const reached = await miner._gotoGoalSafely({ x: 0, y: 15, z: -1 });
    assert.equal(reached, false);
    assert.equal(miner.active, true);
    assert.equal(miner.state, MinerState.DIG_CORRIDOR);
    assert.deepEqual([miner.miningVector.x, miner.miningVector.z], [1, 0]);
});

test('water ahead reroutes miner to a safe side direction instead of emergency stopping', () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 40, 0);
    bot.inventory.items = () => [
        { name: 'iron_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];

    bot.blockAt = (pos) => {
        if (pos.x === 0 && pos.y === 40 && pos.z === -2) {
            return { position: pos, name: 'water', boundingBox: 'empty' };
        }
        return { position: pos, name: 'stone', boundingBox: 'block' };
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;
    miner.miningVector = vec(0, 0, -1); // Facing north

    miner._onPhysicsTick();

    assert.equal(miner.active, true);
    assert.equal(miner.state, MinerState.DIG_CORRIDOR);
    assert.deepEqual([miner.miningVector.x, miner.miningVector.z], [1, 0]);
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Water detected at (0, 40, -2). Rerouting'),
        ),
    );
});

test('water ahead and lava to the right reroutes miner to the left', () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 40, 0);
    bot.inventory.items = () => [
        { name: 'iron_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];

    bot.blockAt = (pos) => {
        if (pos.x === 0 && pos.y === 40 && pos.z === -2) {
            return { position: pos, name: 'flowing_water', boundingBox: 'empty' };
        }
        if (pos.x === 2 && pos.y === 40 && pos.z === 0) {
            return { position: pos, name: 'lava', boundingBox: 'empty' };
        }
        return { position: pos, name: 'stone', boundingBox: 'block' };
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;
    miner.miningVector = vec(0, 0, -1);

    miner._onPhysicsTick();

    assert.equal(miner.active, true);
    assert.deepEqual([miner.miningVector.x, miner.miningVector.z], [-1, 0]);
});

test('water in corridor floor reroutes instead of halting or bridging', async () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 40, 0);
    bot.inventory.items = () => [
        { name: 'iron_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
        { name: 'cobblestone', slot: 39, count: 16 },
    ];

    bot.blockAt = (pos) => {
        if (pos.x === 0 && pos.y === 39 && pos.z === -1) {
            return { position: pos, name: 'water', boundingBox: 'empty' };
        }
        return { position: pos, name: 'stone', boundingBox: 'block' };
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;
    miner.miningVector = vec(0, 0, -1);

    const floorPos = vec(0, 39, -1);
    const status = await miner._handleFloorCheck(floorPos, bot.blockAt(floorPos), 0);

    assert.equal(status, 'rerouted');
    assert.equal(miner.active, true);
    assert.deepEqual([miner.miningVector.x, miner.miningVector.z], [1, 0]);
});

test('miner triggers emergency stop when surrounded by water or already in water', () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 40, 0);
    bot.inventory.items = () => [
        { name: 'iron_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];

    bot.blockAt = (pos) => {
        if (
            pos.y === 40 &&
            ((Math.abs(pos.x) === 2 && pos.z === 0) ||
                (Math.abs(pos.z) === 2 && pos.x === 0))
        ) {
            return { position: pos, name: 'water', boundingBox: 'empty' };
        }
        return { position: pos, name: 'stone', boundingBox: 'block' };
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;
    miner.miningVector = vec(0, 0, -1);

    miner._onPhysicsTick();

    assert.equal(miner.active, false);
    assert.equal(miner.state, MinerState.EMERGENCY_STOP);
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('EMERGENCY STOP! Hazard detected: WATER'),
        ),
    );

    // Also halt immediately when bot is already standing in water (isInWater: true)
    const botInWater = createTestBot();
    botInWater.entity.position = vec(0, 40, 0);
    botInWater.entity.isInWater = true;
    botInWater.inventory.items = () => [
        { name: 'iron_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];
    botInWater.blockAt = (pos) => {
        if (pos.x === 0 && pos.y === 40 && pos.z === -2) {
            return { position: pos, name: 'water', boundingBox: 'empty' };
        }
        return { position: pos, name: 'stone', boundingBox: 'block' };
    };

    const minerInWater = miningPlugin(botInWater);
    minerInWater.active = true;
    minerInWater.state = MinerState.DIG_CORRIDOR;
    minerInWater.miningVector = vec(0, 0, -1);

    minerInWater._onPhysicsTick();

    assert.equal(minerInWater.active, false);
    assert.equal(minerInWater.state, MinerState.EMERGENCY_STOP);
});

test('water wall ahead with lateral water does not block turning into a safe side corridor', () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 40, 0);
    bot.inventory.items = () => [
        { name: 'iron_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];

    // Water directly ahead at (0, 40, -2) plus lateral water at (2, 40, -1)
    // that previously caused _detectHazards(East) to reject East at dist=2, lat=-1.
    bot.blockAt = (pos) => {
        if (
            (pos.x === 0 && pos.y === 40 && pos.z === -2) ||
            (pos.x === 2 && pos.y === 40 && pos.z === -1)
        ) {
            return { position: pos, name: 'water', boundingBox: 'empty' };
        }
        return { position: pos, name: 'stone', boundingBox: 'block' };
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;
    miner.miningVector = vec(0, 0, -1); // Facing north

    miner._onPhysicsTick();

    assert.equal(miner.active, true);
    assert.equal(miner.state, MinerState.DIG_CORRIDOR);
    assert.deepEqual([miner.miningVector.x, miner.miningVector.z], [1, 0]);

    // Subsequent tick along East must not re-detect the lateral water at (2, 40, -1)
    miner._onPhysicsTick();
    assert.equal(miner.active, true);
    assert.deepEqual([miner.miningVector.x, miner.miningVector.z], [1, 0]);
});

test('water reservoir 2 blocks below floor (dy=-2) does not trigger false emergency stop', () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 40, 0);
    bot.inventory.items = () => [
        { name: 'iron_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];

    // Solid stone floor at y=39 everywhere, underground water layer at y=38 (dy=-2),
    // plus water ahead at (0, 40, -2) to force a reroute.
    bot.blockAt = (pos) => {
        if (pos.y === 38) {
            return { position: pos, name: 'water', boundingBox: 'empty' };
        }
        if (pos.x === 0 && pos.y === 40 && pos.z === -2) {
            return { position: pos, name: 'water', boundingBox: 'empty' };
        }
        return { position: pos, name: 'stone', boundingBox: 'block' };
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;
    miner.miningVector = vec(0, 0, -1);

    miner._onPhysicsTick();

    assert.equal(miner.active, true);
    assert.equal(miner.state, MinerState.DIG_CORRIDOR);
    assert.deepEqual([miner.miningVector.x, miner.miningVector.z], [1, 0]);
});

test('lava detection still checks lateral (lat=±1) and deep (dy=-2) blocks unchanged', () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 15, 0);
    const miner = miningPlugin(bot);
    miner.active = true;
    miner.miningVector = vec(0, 0, -1);

    // Lateral lava at (1, 15, -2) (lat=1)
    bot.blockAt = (pos) => {
        if (pos.x === 1 && pos.y === 15 && pos.z === -2) {
            return { position: pos, name: 'lava', boundingBox: 'empty' };
        }
        return { position: pos, name: 'netherrack', boundingBox: 'block' };
    };
    const latLava = miner._detectHazards();
    assert.ok(latLava);
    assert.equal(latLava.type, 'LAVA');

    // Deep lava at (0, 13, -1) (dy=-2)
    bot.blockAt = (pos) => {
        if (pos.x === 0 && pos.y === 13 && pos.z === -1) {
            return { position: pos, name: 'lava', boundingBox: 'empty' };
        }
        return { position: pos, name: 'netherrack', boundingBox: 'block' };
    };
    const deepLava = miner._detectHazards();
    assert.ok(deepLava);
    assert.equal(deepLava.type, 'LAVA');
});

test('pathfinder movements disable scaffolding blocks to avoid toPlace deadlock', () => {
    const bot = createTestBot();
    let appliedMovements = null;
    bot.pathfinder.setMovements = (m) => {
        appliedMovements = m;
    };

    const miner = miningPlugin(bot);
    miner._configurePathfinderMovements();

    assert.ok(appliedMovements);
    assert.deepEqual(appliedMovements.scafoldingBlocks, []);
});

test('_gotoGoalSafely recovers when pathfinder.goto hangs without progress', async () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 40, 0);
    bot.inventory.items = () => [
        { name: 'iron_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];
    bot.blockAt = (pos) => ({ position: pos, name: 'stone', boundingBox: 'block' });

    const goalsSet = [];
    let clearedControls = false;
    bot.pathfinder.setGoal = (g) => goalsSet.push(g);
    bot.clearControlStates = () => {
        clearedControls = true;
    };
    // Simulate a permanently hung pathfinder.goto() promise
    bot.pathfinder.goto = () => new Promise(() => {});

    const miner = miningPlugin(bot, {
        gotoTimeoutMs: 500,
        gotoStallTimeoutMs: 60,
    });
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;

    const reached = await miner._gotoGoalSafely({
        x: 0,
        y: 40,
        z: -1,
        isEnd: (p) => p.x === 0 && p.y === 40 && p.z === -1,
    });

    assert.equal(reached, false);
    assert.equal(miner.active, true);
    assert.ok(goalsSet.includes(null));
    assert.equal(clearedControls, true);
});

test('_gotoGoalSafely returns false when pathfinder.goto resolves silently without reaching goal', async () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 40, 0);
    bot.inventory.items = () => [
        { name: 'iron_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];
    bot.blockAt = (pos) => ({ position: pos, name: 'stone', boundingBox: 'block' });

    // Simulate mineflayer-pathfinder goto() resolving on results.path.length === 0 (noPath)
    bot.pathfinder.goto = async () => {
        bot.emit('path_update', { status: 'noPath', path: [] });
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;

    const reached = await miner._gotoGoalSafely({
        x: 0,
        y: 40,
        z: -1,
        isEnd: (p) => p.x === 0 && p.y === 40 && p.z === -1,
    });

    assert.equal(reached, false);
});

test('_handleDigCorridorState does not fake progress when goto fails to move and halts after bounded reroutes', async () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 40, 0);
    bot.inventory.items = () => [
        { name: 'iron_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];
    bot.blockAt = (pos) => {
        if (pos.y <= 39) {
            return { position: pos, name: 'stone', boundingBox: 'block' };
        }
        return { position: pos, name: 'air', boundingBox: 'empty' };
    };
    // Path resolves silently without moving the bot at all
    bot.pathfinder.goto = async () => {};

    const miner = miningPlugin(bot, {
        stepDelayMs: 1,
        corridorLength: 5,
        maxStuckAttempts: 2,
        maxReroutesPerStep: 2,
    });
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;
    miner.miningVector = vec(0, 0, -1);

    await miner._handleDigCorridorState();

    assert.equal(miner.corridorStepsCompleted, 0);
    assert.equal(miner.active, false);
    assert.equal(miner.state, MinerState.EMERGENCY_STOP);
    assert.ok(
        bot.chatMessages.some((m) => m.includes('EMERGENCY STOP')),
    );
});

test('_digBlockSafely times out and calls stopDigging when bot.dig hangs', async () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 40, 0);
    bot.inventory.items = () => [
        { name: 'iron_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];
    bot.blockAt = (pos) => ({ position: pos, name: 'stone', boundingBox: 'block' });

    let stopDiggingCalled = false;
    bot.stopDigging = () => {
        stopDiggingCalled = true;
    };
    bot.digTime = () => 10;
    bot.dig = () => new Promise(() => {});

    const miner = miningPlugin(bot, { digTimeoutMs: 40 });
    miner.active = true;
    miner.state = MinerState.DIG_CORRIDOR;

    const dug = await miner._digBlockSafely({
        position: vec(0, 40, -1),
        name: 'stone',
        boundingBox: 'block',
    });

    assert.equal(dug, false);
    assert.equal(stopDiggingCalled, true);
    assert.equal(miner.active, true);
});

test('unreachable ore is blacklisted so SCANNING does not loop on it indefinitely', async () => {
    const bot = createTestBot();
    bot.entity.position = vec(0, 40, 0);
    bot.registry = { blocksByName: { iron_ore: { id: 15 } } };
    bot.inventory.items = () => [
        { name: 'iron_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];

    const orePos = vec(10, 40, 0);
    bot.findBlocks = () => [orePos];
    bot.blockAt = (pos) => {
        if (pos.x === 10 && pos.y === 40 && pos.z === 0) {
            return { position: pos, name: 'iron_ore', boundingBox: 'block' };
        }
        return { position: pos, name: 'stone', boundingBox: 'block' };
    };
    bot.canDigBlock = () => false;
    // Pathfinder cannot reach the ore (resolves without moving)
    bot.pathfinder.goto = async () => {};

    const miner = miningPlugin(bot, {
        stepDelayMs: 1,
        dropCollectDelayMs: 1,
    });
    miner.active = true;
    miner.targetOres = ['iron_ore'];
    miner.state = MinerState.SCANNING;

    // First scan queues the ore
    await miner._handleScanningState();
    assert.equal(miner.state, MinerState.MINING_ORES);
    assert.equal(miner.oreQueue.length, 1);

    // Mining fails to reach/dig the ore and blacklists it instead of crashing
    await miner._handleMiningOresState();
    assert.equal(miner.active, true);
    assert.equal(miner.state, MinerState.RETURN_TO_ANCHOR);
    assert.equal(miner._unreachableOres.has('10,40,0'), true);

    // Next scan skips the blacklisted ore and moves on to DIG_CORRIDOR
    miner.state = MinerState.SCANNING;
    await miner._handleScanningState();
    assert.equal(miner.state, MinerState.DIG_CORRIDOR);
});

test('fluid avoidance during MINING_ORES does not overwrite anchorPos or cancel active pathfinder goal', () => {
    const bot = createTestBot();
    bot.entity.position = vec(5, 40, 5);
    bot.inventory.items = () => [
        { name: 'iron_pickaxe', slot: 36, count: 1 },
        { name: 'iron_shovel', slot: 37, count: 1 },
        { name: 'torch', slot: 38, count: 64 },
    ];
    bot.blockAt = (pos) => {
        if (pos.x === 5 && pos.y === 40 && pos.z === 3) {
            return { position: pos, name: 'lava', boundingBox: 'empty' };
        }
        return { position: pos, name: 'stone', boundingBox: 'block' };
    };

    let goalCancelled = false;
    bot.pathfinder.setGoal = () => {
        goalCancelled = true;
    };

    const miner = miningPlugin(bot);
    miner.active = true;
    miner.state = MinerState.MINING_ORES;
    miner.miningVector = vec(0, 0, -1);
    miner.anchorPos = vec(0, 40, 0);

    miner._onPhysicsTick();

    assert.equal(miner.active, true);
    assert.deepEqual([miner.miningVector.x, miner.miningVector.z], [1, 0]);
    assert.deepEqual([miner.anchorPos.x, miner.anchorPos.y, miner.anchorPos.z], [0, 40, 0]);
    assert.equal(goalCancelled, false);
});

test('_haltPhysicalActions calls pathfinder.stop before setGoal(null)', () => {
    const bot = createTestBot();
    const calls = [];
    bot.pathfinder.stop = () => calls.push('stop');
    bot.pathfinder.setGoal = (g) => calls.push(`setGoal:${g}`);

    const miner = miningPlugin(bot);
    miner._haltPhysicalActions();

    assert.deepEqual(calls, ['stop', 'setGoal:null']);
});
