'use strict';

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    Vec3,
    vec,
    key,
    installPathfinderMock,
    createFakeBot,
    addPlayer,
    flush,
} = require('./helpers');

installPathfinderMock();
const lamppostPlugin = require('../builder-bot/lamppost');

const {
    createLamppostPlugin,
    LAMP_RESOURCES,
    SCAFFOLD_REQUIRED_COUNT,
    yawToDirection,
    getBlueprintBlocks,
    calculateResourceStatus,
} = lamppostPlugin;

function makeWorld(entries = {}) {
    const blocks = new Map();
    const setBlock = (pos, name, props = {}, extra = {}) => {
        const floored = pos.floored();
        const block = {
            name,
            position: floored,
            boundingBox:
                name === 'air' || name === 'short_grass' || name === 'poppy'
                    ? 'empty'
                    : 'block',
            properties: { ...props },
            getProperties() {
                return { ...this.properties };
            },
            ...extra,
        };
        blocks.set(key(floored), block);
        return block;
    };

    for (const [coordKey, val] of Object.entries(entries)) {
        const [x, y, z] = coordKey.split(',').map(Number);
        if (typeof val === 'string') {
            setBlock(vec(x, y, z), val);
        } else {
            setBlock(vec(x, y, z), val.name, val.props || {}, val.extra || {});
        }
    }

    return { blocks, setBlock };
}

function makeFlatWorld(minX, maxX, minZ, maxZ, groundY = 63) {
    const world = makeWorld();
    for (let x = minX; x <= maxX; x++) {
        for (let z = minZ; z <= maxZ; z++) {
            world.setBlock(vec(x, groundY, z), 'grass_block');
        }
    }
    return world;
}

function makeLampInventory(lampCount = 1, extraItems = []) {
    const items = Object.entries(LAMP_RESOURCES).map(([name, perLamp], idx) => ({
        type: idx + 1,
        name,
        count: perLamp * lampCount,
    }));
    extraItems.forEach((extra, idx) => {
        items.push({ type: 100 + idx, ...extra });
    });
    return items;
}

function createSimulatedBuilderBot({
    world = makeFlatWorld(-6, 6, -6, 6, 63),
    inventory = [],
    pluginOptions = {
        persist: false,
        waitPollMs: 10,
        jumpApexTimeoutMs: 120,
        landingTimeoutMs: 120,
        centerTimeoutMs: 40,
    },
    onBeforePlace = null,
} = {}) {
    const bot = createFakeBot('builder');
    bot.entity = { position: vec(0.5, 64, 0.5), yaw: 0, onGround: true };
    bot.entities = {};
    bot.controlStates = { sneak: false, jump: false, forward: false };
    bot.placements = [];
    bot.dug = [];
    bot.lookAtCalls = [];
    bot.heldItem = null;

    const invItems = inventory.map((item) => ({ ...item }));
    bot.inventory = {
        slots: [null, ...invItems],
        items() {
            return invItems.filter((item) => item.count > 0);
        },
        addItem(name, count) {
            const existing = invItems.find((i) => i.name === name);
            if (existing) {
                existing.count += count;
            } else {
                const next = { type: invItems.length + 1, name, count };
                invItems.push(next);
                bot.inventory.slots.push(next);
            }
        },
    };

    let jumpTimer = null;
    function startSimulatedJump() {
        if (jumpTimer || !bot.entity.onGround) return;
        const startY = bot.entity.position.y;
        const arc = [0.42, 0.75, 1.0, 1.16, 1.25, 1.16, 0.95, 0.5, 0];
        let step = 0;
        bot.entity.onGround = false;

        jumpTimer = setInterval(() => {
            if (step >= arc.length) {
                clearInterval(jumpTimer);
                jumpTimer = null;
                bot.entity.onGround = true;
                bot.emit('physicsTick');
                return;
            }
            const candidateY = startY + arc[step++];
            const bx = Math.floor(bot.entity.position.x);
            const bz = Math.floor(bot.entity.position.z);
            const below = world.blocks.get(
                key(vec(bx, Math.floor(candidateY - 0.01), bz)),
            );
            const floorY =
                below && below.boundingBox === 'block'
                    ? below.position.y + 1
                    : startY;

            if (step > 5 && candidateY <= floorY) {
                bot.entity.position = vec(
                    bot.entity.position.x,
                    floorY,
                    bot.entity.position.z,
                );
                bot.entity.onGround = true;
                clearInterval(jumpTimer);
                jumpTimer = null;
                bot.emit('physicsTick');
                return;
            }

            bot.entity.position = vec(
                bot.entity.position.x,
                Math.max(candidateY, floorY),
                bot.entity.position.z,
            );
            bot.emit('physicsTick');
        }, 5);
        if (typeof jumpTimer.unref === 'function') jumpTimer.unref();
    }

    bot.setControlState = mock.fn((control, state) => {
        bot.controlStates[control] = state;
        if (control === 'jump' && state) {
            startSimulatedJump();
        }
    });

    bot.look = mock.fn(async (yaw) => {
        bot.entity.yaw = yaw;
    });

    bot.lookAt = mock.fn(async (target, force) => {
        bot.lookAtCalls.push({ target, force });
    });

    bot.equip = mock.fn(async (item) => {
        bot.heldItem = item;
    });

    bot.blockAt = (pos) => {
        const floored = pos.floored();
        return (
            world.blocks.get(key(floored)) || {
                name: 'air',
                position: floored,
                boundingBox: 'empty',
                getProperties: () => ({}),
            }
        );
    };

    bot.pathfinder.setMovements = mock.fn();
    bot.pathfinder.goto = mock.fn(async (goal) => {
        if (goal && typeof goal.x === 'number') {
            bot.entity.position = vec(goal.x + 0.5, goal.y, goal.z + 0.5);
            bot.entity.onGround = true;
        }
    });

    bot._placeBlockWithOptions = mock.fn(async (refBlock, face, options = {}) => {
        assert.ok(bot.heldItem && bot.heldItem.count > 0, 'Must hold item to place');
        const dest = refBlock.position.offset(face.x, face.y, face.z);
        const itemName = bot.heldItem.name;

        if (typeof onBeforePlace === 'function') {
            onBeforePlace({ refBlock, face, dest, itemName, options, bot });
        }

        // Enforce real Minecraft hitbox check when placing a block in the bot's own column.
        const botBlockX = Math.floor(bot.entity.position.x);
        const botBlockZ = Math.floor(bot.entity.position.z);
        const feetY = bot.entity.position.y;
        const headY = feetY + 1.8;
        if (botBlockX === dest.x && botBlockZ === dest.z) {
            if (!bot.entity.onGround && options.forceLook !== 'ignore') {
                throw new Error(
                    `Server refused to place ${itemName} at ${dest}: the block is still air`,
                );
            }
            if (feetY < dest.y + 1.0 && headY > dest.y) {
                throw new Error(
                    `Server refused to place ${itemName} at ${dest}: the block is still air`,
                );
            }
        }

        bot.heldItem.count -= 1;

        const props = {};
        if (itemName === 'spruce_stairs') {
            props.half = face.y < 0 ? 'top' : 'bottom';
            props.facing = yawToDirection(bot.entity.yaw);
        } else if (itemName === 'spruce_trapdoor') {
            props.half = face.y > 0 ? 'bottom' : options.half || 'bottom';
            props.open = false;
        } else if (itemName === 'spruce_slab') {
            props.type = face.y > 0 ? 'bottom' : options.half || 'bottom';
        } else if (itemName === 'lantern') {
            props.hanging = face.y < 0;
        }

        world.setBlock(dest, itemName, props);
        bot.placements.push({
            pos: dest,
            refPos: refBlock.position,
            face,
            itemName,
            options: { ...options },
            sneak: bot.controlStates.sneak,
            yaw: bot.entity.yaw,
            feetY: bot.entity.position.y,
            props,
        });
    });

    bot.dig = mock.fn(async (block) => {
        const pos = block.position.floored();
        const existing = world.blocks.get(key(pos));
        if (existing) {
            bot.dug.push({ pos, name: existing.name });
            world.blocks.delete(key(pos));
            // Simulate picking up broken scaffold blocks automatically when dismantled.
            if (existing.name === 'dirt') {
                bot.inventory.addItem('dirt', 1);
            }
        }
    });

    bot.loadPlugin(createLamppostPlugin(pluginOptions));
    return { bot, world };
}

test('yawToDirection maps Mineflayer yaw angles to all 4 cardinal directions', () => {
    assert.equal(yawToDirection(0), 'north');
    assert.equal(yawToDirection(Math.PI), 'south');
    assert.equal(yawToDirection(-Math.PI), 'south');
    assert.equal(yawToDirection(-Math.PI / 2), 'east');
    assert.equal(yawToDirection(Math.PI / 2), 'west');
});

test('getBlueprintBlocks generates all 9 reference blocks accurately for every direction', () => {
    const east = getBlueprintBlocks({ x: 10, y: 64, z: 20, direction: 'east' });
    assert.equal(east.length, 9);
    const byKey = Object.fromEntries(east.map((e) => [e.key, e]));

    assert.deepEqual(byKey.base.pos.toArray(), [10, 64, 20]);
    assert.equal(byKey.base.itemName, 'cobblestone');
    assert.deepEqual(byKey.wall_low.pos.toArray(), [10, 65, 20]);
    assert.equal(byKey.wall_low.itemName, 'cobblestone_wall');
    assert.deepEqual(byKey.fence.pos.toArray(), [10, 66, 20]);
    assert.equal(byKey.fence.itemName, 'spruce_fence');
    assert.deepEqual(byKey.wall_high.pos.toArray(), [10, 67, 20]);
    assert.equal(byKey.wall_high.itemName, 'cobblestone_wall');
    assert.deepEqual(byKey.stairs.pos.toArray(), [10, 68, 20]);
    assert.deepEqual(byKey.stairs.expectedProps, {
        half: 'bottom',
        facing: 'east',
    });
    assert.deepEqual(byKey.trapdoor_back.pos.toArray(), [10, 69, 20]);
    assert.deepEqual(byKey.trapdoor_back.expectedProps, {
        half: 'bottom',
        open: false,
    });
    assert.deepEqual(byKey.slab.pos.toArray(), [11, 69, 20]);
    assert.deepEqual(byKey.slab.expectedProps, { type: 'bottom' });
    assert.deepEqual(byKey.trapdoor_front.pos.toArray(), [12, 69, 20]);
    assert.deepEqual(byKey.lantern.pos.toArray(), [12, 68, 20]);
    assert.deepEqual(byKey.lantern.expectedProps, { hanging: true });

    // Check north (-Z), south (+Z), west (-X) overhang positions for lantern.
    const north = Object.fromEntries(
        getBlueprintBlocks({ x: 0, y: 64, z: 0, direction: 'north' }).map((e) => [
            e.key,
            e,
        ]),
    );
    assert.deepEqual(north.lantern.pos.toArray(), [0, 68, -2]);
    assert.equal(north.stairs.expectedProps.facing, 'north');

    const south = Object.fromEntries(
        getBlueprintBlocks({ x: 0, y: 64, z: 0, direction: 'south' }).map((e) => [
            e.key,
            e,
        ]),
    );
    assert.deepEqual(south.lantern.pos.toArray(), [0, 68, 2]);
    assert.equal(south.stairs.expectedProps.facing, 'south');

    const west = Object.fromEntries(
        getBlueprintBlocks({ x: 0, y: 64, z: 0, direction: 'west' }).map((e) => [
            e.key,
            e,
        ]),
    );
    assert.deepEqual(west.lantern.pos.toArray(), [-2, 68, 0]);
    assert.equal(west.stairs.expectedProps.facing, 'west');
});

test('calculateResourceStatus computes exact totals for N lamps and separates scaffold reserve from cobblestone', () => {
    // Exactly enough for 10 lamps, but 0 spare scaffold blocks.
    const exactBot = createFakeBot('builder');
    exactBot.inventory.slots = [null, ...makeLampInventory(10)];
    const exactStatus = calculateResourceStatus(10, exactBot);
    assert.equal(exactStatus.ok, false);
    assert.equal(exactStatus.required.cobblestone, 10);
    assert.equal(exactStatus.required.cobblestone_wall, 20);
    assert.equal(exactStatus.required.spruce_fence, 10);
    assert.equal(exactStatus.required.spruce_stairs, 10);
    assert.equal(exactStatus.required.spruce_slab, 10);
    assert.equal(exactStatus.required.spruce_trapdoor, 20);
    assert.equal(exactStatus.required.lantern, 10);
    assert.equal(exactStatus.missing.length, 1);
    assert.equal(exactStatus.missing[0].scaffold, true);
    assert.equal(exactStatus.missing[0].needed, SCAFFOLD_REQUIRED_COUNT);

    // Adding 3 surplus cobblestone satisfies the scaffold reserve.
    exactBot.inventory.slots[1].count += 3;
    assert.equal(calculateResourceStatus(10, exactBot).ok, true);

    // Missing specific lamp items are reported accurately.
    const partialBot = createFakeBot('builder');
    partialBot.inventory.slots = [
        null,
        { name: 'cobblestone', count: 2 },
        { name: 'dirt', count: 4 },
        { name: 'lantern', count: 1 },
    ];
    const partialStatus = calculateResourceStatus(2, partialBot);
    assert.equal(partialStatus.ok, false);
    const missingMap = Object.fromEntries(
        partialStatus.missing.map((m) => [m.name, m.needed]),
    );
    assert.deepEqual(missingMap, {
        cobblestone_wall: 4,
        spruce_fence: 2,
        spruce_stairs: 2,
        spruce_slab: 2,
        spruce_trapdoor: 4,
        lantern: 1,
    });
});

test('queue operations manage points, reject duplicates, and persist across restarts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'builder-lamps-'));
    const storePath = path.join(tmpDir, 'lamps.json');
    try {
        const { bot } = createSimulatedBuilderBot({
            pluginOptions: { storePath, persist: true, waitPollMs: 10 },
        });
        const player = addPlayer(bot, 'Steve', vec(10.8, 64.2, -3.1));
        player.yaw = -Math.PI / 2; // east

        assert.equal(bot.lamppost.addPointFromPlayer('Steve').ok, true);
        assert.equal(bot.lamppost.addPoint(10, 64, -4, 'east').duplicate, true);
        assert.equal(bot.lamppost.addPoint(20, 64, 5, 'n').ok, true);
        assert.equal(bot.lamppost.addPoint(30, 64, 5, 's').ok, true);

        assert.equal(bot.lamppost.getPoints().length, 3);
        bot.lamppost.listPoints();
        assert.ok(bot.chatMessages.some((m) => m.includes('Lamps (3):')));
        assert.ok(
            bot.chatMessages.some((m) => m.includes('Required for 3 lamp(s):')),
        );

        assert.equal(bot.lamppost.removePoint(2), true);
        assert.equal(bot.lamppost.getPoints().length, 2);

        assert.equal(bot.lamppost.undoPoint(), true);
        assert.equal(bot.lamppost.getPoints().length, 1);

        // Reload a fresh plugin pointing at the same storePath.
        const { bot: reloaded } = createSimulatedBuilderBot({
            pluginOptions: { storePath, persist: true, waitPollMs: 10 },
        });
        assert.deepEqual(reloaded.lamppost.getPoints(), [
            { x: 10, y: 64, z: -4, direction: 'east' },
        ]);

        assert.equal(reloaded.lamppost.clearPoints(), 1);
        assert.deepEqual(reloaded.lamppost.getPoints(), []);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('builds complete lamppost with soft grass clearing, scaffold teardown, sneak clicks, and exact orientations', async () => {
    const world = makeFlatWorld(-5, 5, -5, 5, 63);
    world.setBlock(vec(0, 64, 0), 'short_grass');

    const { bot } = createSimulatedBuilderBot({
        world,
        inventory: makeLampInventory(1, [{ name: 'dirt', count: 3 }]),
    });

    bot.lamppost.addPoint(0, 64, 0, 'east');
    await bot.lamppost.startBuild('Steve');

    // Queue cleared after successful build.
    assert.deepEqual(bot.lamppost.getPoints(), []);
    assert.equal(bot.lamppost.active, false);
    assert.equal(bot.controlStates.sneak, false);
    assert.equal(bot.controlStates.jump, false);

    // Verify all 9 lamppost blocks exist with exact expected properties.
    assert.equal(bot.blockAt(vec(0, 64, 0)).name, 'cobblestone');
    assert.equal(bot.blockAt(vec(0, 65, 0)).name, 'cobblestone_wall');
    assert.equal(bot.blockAt(vec(0, 66, 0)).name, 'spruce_fence');
    assert.equal(bot.blockAt(vec(0, 67, 0)).name, 'cobblestone_wall');

    const stairs = bot.blockAt(vec(0, 68, 0));
    assert.equal(stairs.name, 'spruce_stairs');
    assert.deepEqual(stairs.getProperties(), { half: 'bottom', facing: 'east' });

    const trapdoorBack = bot.blockAt(vec(0, 69, 0));
    assert.equal(trapdoorBack.name, 'spruce_trapdoor');
    assert.deepEqual(trapdoorBack.getProperties(), {
        half: 'bottom',
        open: false,
    });

    const slab = bot.blockAt(vec(1, 69, 0));
    assert.equal(slab.name, 'spruce_slab');
    assert.deepEqual(slab.getProperties(), { type: 'bottom' });

    const trapdoorFront = bot.blockAt(vec(2, 69, 0));
    assert.equal(trapdoorFront.name, 'spruce_trapdoor');
    assert.deepEqual(trapdoorFront.getProperties(), {
        half: 'bottom',
        open: false,
    });

    const lantern = bot.blockAt(vec(2, 68, 0));
    assert.equal(lantern.name, 'lantern');
    assert.deepEqual(lantern.getProperties(), { hanging: true });

    // Verify critical placement options (sneak on trapdoor clicks, forceLook ignore on stairs).
    const stairsPlacement = bot.placements.find(
        (p) => p.itemName === 'spruce_stairs',
    );
    assert.equal(stairsPlacement.options.forceLook, 'ignore');

    const slabPlacement = bot.placements.find(
        (p) => p.itemName === 'spruce_slab',
    );
    assert.equal(slabPlacement.sneak, true);
    assert.equal(slabPlacement.options.half, 'bottom');

    const lanternPlacement = bot.placements.find(
        (p) => p.itemName === 'lantern',
    );
    assert.equal(lanternPlacement.sneak, true);
    assert.deepEqual(lanternPlacement.face.toArray(), [0, -1, 0]);

    // Verify soft grass was cleared and all temporary scaffold blocks were dismantled.
    assert.ok(bot.dug.some((d) => d.name === 'short_grass'));
    const scaffoldPlacements = bot.placements.filter((p) => p.itemName === 'dirt');
    assert.equal(scaffoldPlacements.length, 3);
    for (const sc of scaffoldPlacements) {
        assert.equal(bot.blockAt(sc.pos).name, 'air');
    }
});

test('skips points with solid obstacles or missing ground support and keeps them in queue', async () => {
    const world = makeFlatWorld(-5, 5, -5, 5, 63);
    // Solid obstacle at lamp 1 overhang.
    world.setBlock(vec(2, 68, 0), 'oak_log');
    // Missing ground support under lamp 2.
    world.blocks.delete(key(vec(0, 63, 4)));

    const { bot } = createSimulatedBuilderBot({
        world,
        inventory: makeLampInventory(2, [{ name: 'dirt', count: 3 }]),
    });

    bot.lamppost.addPoint(0, 64, 0, 'east');
    bot.lamppost.addPoint(0, 64, 4, 'north');
    await bot.lamppost.startBuild('Steve');

    assert.equal(bot.lamppost.getPoints().length, 2);
    assert.equal(bot.placements.length, 0);
    assert.ok(
        bot.chatMessages.some((m) => m.includes('blocked by oak_log')),
    );
    assert.ok(
        bot.chatMessages.some((m) => m.includes('no solid ground')),
    );
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('built 0 lamp(s), skipped 2 (kept in queue)'),
        ),
    );
});

test('waits for missing resources, picks up dropped items, and auto-starts building once complete', async () => {
    const world = makeFlatWorld(-5, 5, -5, 5, 63);
    // Start missing lantern and dirt.
    const initialInventory = makeLampInventory(1).filter(
        (i) => i.name !== 'lantern',
    );
    const { bot } = createSimulatedBuilderBot({
        world,
        inventory: initialInventory,
        pluginOptions: { persist: false, waitPollMs: 10 },
    });

    bot.lamppost.addPoint(0, 64, 0, 'south');

    // Place a dropped item entity nearby; when bot walks to it, simulate pickup.
    const dropPos = vec(2, 64, 0);
    bot.entities[99] = {
        id: 99,
        name: 'item',
        position: dropPos,
        isValid: true,
    };
    const origGoto = bot.pathfinder.goto;
    bot.pathfinder.goto = mock.fn(async (goal) => {
        await origGoto(goal);
        if (
            bot.entities[99] &&
            bot.entity.position.distanceTo(dropPos) <= 1
        ) {
            bot.inventory.addItem('lantern', 1);
            bot.inventory.addItem('dirt', 3);
            delete bot.entities[99];
        }
    });

    await bot.lamppost.startBuild('Steve');

    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Need resources for 1 lamp(s): lantern x1, dirt x3 (scaffold)'),
        ),
    );
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('All resources collected! Building 1 lamp(s)...'),
        ),
    );
    assert.equal(bot.blockAt(vec(0, 68, 2)).name, 'lantern');
    assert.deepEqual(bot.lamppost.getPoints(), []);
});

test('stop lamp cancels resource waiting immediately and preserves queued points', async () => {
    const { bot } = createSimulatedBuilderBot({
        inventory: [],
        pluginOptions: { persist: false, waitPollMs: 500 },
    });

    bot.lamppost.addPoint(5, 64, 5, 'west');
    const buildPromise = bot.lamppost.startBuild('Steve');
    await flush();

    assert.equal(bot.lamppost.active, true);
    assert.equal(bot.lamppost.state, 'waiting');

    bot.lamppost.stop(true);
    await buildPromise;

    assert.equal(bot.lamppost.active, false);
    assert.equal(bot.lamppost.state, 'idle');
    assert.equal(bot.lamppost.getPoints().length, 1);
    assert.ok(
        bot.chatMessages.some((m) =>
            m.includes('Stopped lamp task. 1 point(s) remain in queue.'),
        ),
    );
});

test('scaffold looks down with force before jumping, uses forceLook ignore, and retries after a refused jump', async () => {
    const world = makeFlatWorld(-5, 5, -5, 5, 63);
    let refusedOnce = false;

    const { bot } = createSimulatedBuilderBot({
        world,
        inventory: makeLampInventory(1, [{ name: 'dirt', count: 3 }]),
        onBeforePlace({ itemName, dest }) {
            if (itemName === 'dirt' && dest.y === 65 && !refusedOnce) {
                refusedOnce = true;
                throw new Error(
                    `Server refused to place dirt at (${dest.x}, ${dest.y}, ${dest.z}): the block is still air`,
                );
            }
        },
    });

    bot.lamppost.addPoint(0, 64, 0, 'east');
    await bot.lamppost.startBuild('Steve');

    assert.equal(refusedOnce, true);
    assert.deepEqual(bot.lamppost.getPoints(), []);
    assert.equal(bot.blockAt(vec(2, 68, 0)).name, 'lantern');

    const scaffoldPlacements = bot.placements.filter((p) => p.itemName === 'dirt');
    assert.equal(scaffoldPlacements.length, 3);
    for (const sc of scaffoldPlacements) {
        assert.equal(sc.options.forceLook, 'ignore');
        assert.ok(
            sc.feetY >= sc.pos.y + 1.0,
            `Expected feetY (${sc.feetY}) >= block top (${sc.pos.y + 1.0})`,
        );
        assert.equal(bot.blockAt(sc.pos).name, 'air');
    }
    assert.ok(bot.lookAtCalls.some((call) => call.force === true));
});

test('dismantles partial scaffold blocks when a higher scaffold level fails all retries', async () => {
    const world = makeFlatWorld(-5, 5, -5, 5, 63);

    const { bot } = createSimulatedBuilderBot({
        world,
        inventory: makeLampInventory(1, [{ name: 'dirt', count: 3 }]),
        onBeforePlace({ itemName, dest }) {
            if (itemName === 'dirt' && dest.y === 66) {
                throw new Error(
                    `Server refused to place dirt at (${dest.x}, ${dest.y}, ${dest.z}): the block is still air`,
                );
            }
        },
    });

    bot.lamppost.addPoint(0, 64, 0, 'east');
    await bot.lamppost.startBuild('Steve');

    // Lamp failed and stays in queue, but partial dirt blocks at y=64 and y=65 were dismantled!
    assert.equal(bot.lamppost.getPoints().length, 1);
    const placedDirt = bot.placements.filter((p) => p.itemName === 'dirt');
    assert.equal(placedDirt.length, 2);
    for (const sc of placedDirt) {
        assert.equal(bot.blockAt(sc.pos).name, 'air');
    }
    assert.ok(
        bot.chatMessages.some((m) => m.includes('the block is still air')),
    );
});
