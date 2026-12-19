'use strict';

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const nbt = require('prismarine-nbt');

const {
    vec,
    key,
    installPathfinderMock,
    createFakeBot,
    addPlayer,
    flush,
} = require('./helpers');

installPathfinderMock();
const { yawToDirection } = require('../builder-bot/lamppost');
const schematicBuilderModule = require('../builder-bot/schematicBuilder');
const {
    createSchematicBuilderPlugin,
    isBlockMatchingSchematic,
    getPlacementCandidatesForSchematicBlock,
} = schematicBuilderModule;

function makeNbtFile(dir, filename, size, palette, blocks) {
    const tag = {
        type: 'compound',
        name: '',
        value: {
            size: { type: 'list', value: { type: 'int', value: size } },
            palette: {
                type: 'list',
                value: {
                    type: 'compound',
                    value: palette.map((entry) => {
                        const obj = {
                            Name: { type: 'string', value: entry.Name },
                        };
                        if (entry.Properties) {
                            const props = {};
                            for (const [k, v] of Object.entries(
                                entry.Properties,
                            )) {
                                props[k] = { type: 'string', value: String(v) };
                            }
                            obj.Properties = { type: 'compound', value: props };
                        }
                        return obj;
                    }),
                },
            },
            blocks: {
                type: 'list',
                value: {
                    type: 'compound',
                    value: blocks.map((b) => ({
                        pos: {
                            type: 'list',
                            value: { type: 'int', value: b.pos },
                        },
                        state: { type: 'int', value: b.state },
                    })),
                },
            },
        },
    };
    fs.writeFileSync(
        path.join(dir, filename),
        zlib.gzipSync(nbt.writeUncompressed(tag)),
    );
}

function makeWorld() {
    const blocks = new Map();
    const setBlock = (pos, name, props = {}, extra = {}) => {
        const floored = pos.floored();
        const isAir = name === 'air';
        const block = {
            name,
            position: floored,
            boundingBox: isAir ? 'empty' : 'block',
            diggable: name !== 'bedrock' && !isAir,
            properties: { ...props },
            getProperties() {
                return { ...this.properties };
            },
            ...extra,
        };
        blocks.set(key(floored), block);
        return block;
    };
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

function createSchematicTestBot({
    schematicsDir,
    world = makeFlatWorld(-6, 8, -6, 8, 63),
    inventory = [],
    chests = new Map(),
    pluginOptions = {},
    allowWalkAboveGround = false,
    simulateLookLag = false,
    onBeforePlace = null,
} = {}) {
    const bot = createFakeBot('builder');
    bot.entity = { position: vec(-2.5, 64, 0.5), yaw: 0, onGround: true };
    bot.serverYaw = 0;
    bot.entities = {};
    bot.controlStates = { sneak: false, jump: false, forward: false };
    bot.placements = [];
    bot.dug = [];
    bot.heldItem = null;
    bot.openedChests = [];
    bot.closedChests = 0;
    bot.depositedItems = [];
    bot.registry = {
        ...(bot.registry || {}),
        foodsByName: {
            bread: { id: 900, name: 'bread' },
            cooked_beef: { id: 901, name: 'cooked_beef' },
        },
    };

    const itemTypeByName = new Map();
    let nextAutoType = 500;
    function getTypeForName(name, explicitType) {
        if (explicitType !== undefined && explicitType !== null) {
            if (!itemTypeByName.has(name)) {
                itemTypeByName.set(name, explicitType);
            }
            return itemTypeByName.get(name);
        }
        if (!itemTypeByName.has(name)) {
            itemTypeByName.set(name, nextAutoType++);
        }
        return itemTypeByName.get(name);
    }

    const slots = new Array(45).fill(null);
    let nextSlot = 9;
    for (const item of inventory) {
        if (nextSlot < 45) {
            const type = getTypeForName(item.name, item.type);
            slots[nextSlot] = {
                stackSize: 64,
                slot: nextSlot,
                ...item,
                type,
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
            let empty = 0;
            for (let i = 9; i < 45; i++) {
                if (!slots[i] || slots[i].count <= 0) empty++;
            }
            return empty;
        },
        addItem(name, count, explicitType) {
            const type = getTypeForName(name, explicitType);
            let rem = count;
            for (let i = 9; i < 45 && rem > 0; i++) {
                const cur = slots[i];
                if (cur && cur.name === name && cur.count < 64) {
                    const add = Math.min(rem, 64 - cur.count);
                    cur.count += add;
                    rem -= add;
                }
            }
            for (let i = 9; i < 45 && rem > 0; i++) {
                if (!slots[i] || slots[i].count <= 0) {
                    const put = Math.min(rem, 64);
                    slots[i] = {
                        type,
                        name,
                        count: put,
                        stackSize: 64,
                        slot: i,
                    };
                    rem -= put;
                }
            }
        },
    };

    let jumpTimer = null;
    function startJump() {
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
            let candidateY = startY + arc[step++];
            const bx = Math.floor(bot.entity.position.x);
            const bz = Math.floor(bot.entity.position.z);
            const ceiling = world.blocks.get(
                key(vec(bx, Math.floor(candidateY + 1.79), bz)),
            );
            if (ceiling && ceiling.boundingBox === 'block') {
                candidateY = Math.min(candidateY, ceiling.position.y - 1.8);
            }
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

    bot.setControlState = mock.fn((control, val) => {
        bot.controlStates[control] = val;
        if (control === 'jump' && val) startJump();
    });
    let pendingServerYaw = 0;
    bot.look = mock.fn(async (yaw) => {
        bot.entity.yaw = yaw;
        pendingServerYaw = yaw;
        if (!simulateLookLag) {
            bot.serverYaw = yaw;
        }
    });
    if (simulateLookLag) {
        // Mirror Mineflayer physics.js lines 85-89: `updatePosition()` flushes
        // `lastSentYaw` AFTER `physicsTick` listeners have fired.
        const origEmit = bot.emit.bind(bot);
        bot.emit = (event, ...args) => {
            const res = origEmit(event, ...args);
            if (event === 'physicsTick') {
                bot.serverYaw = pendingServerYaw;
            }
            return res;
        };
    }
    bot.lookAt = mock.fn(async () => {});
    bot.equip = mock.fn(async (item) => {
        bot.heldItem = item;
    });
    bot.stopDigging = mock.fn();

    bot.blockAt = (pos) => {
        const floored = pos.floored();
        return (
            world.blocks.get(key(floored)) || {
                name: 'air',
                position: floored,
                boundingBox: 'empty',
                diggable: false,
                getProperties: () => ({}),
            }
        );
    };

    bot.findBlocks = ({ matching, point, maxDistance = 24, count = 32 }) => {
        const matchFn =
            typeof matching === 'function'
                ? matching
                : (b) => matching.includes(b.id);
        const found = [];
        for (const [k] of world.blocks.entries()) {
            const [x, y, z] = k.split(',').map(Number);
            const p = vec(x, y, z);
            if (p.distanceTo(point) > maxDistance) continue;
            if (matchFn(bot.blockAt(p))) found.push(p);
        }
        return found.slice(0, count);
    };

    bot.pathfinder.movements = 'initial-movements';
    bot.pathfinder.setMovements = mock.fn((m) => {
        bot.pathfinder.movements = m;
    });
    bot.pathfinder.goto = mock.fn(async (goal) => {
        if (!goal || typeof goal.x !== 'number') return;
        const targetY = allowWalkAboveGround ? goal.y : Math.min(goal.y, 64);
        bot.entity.position = vec(goal.x + 0.5, targetY, goal.z + 0.5);
        bot.entity.onGround = true;
        if (simulateLookLag) {
            // Simulate pathfinder turning the bot east while walking along the build.
            bot.entity.yaw = -Math.PI / 2;
            bot.serverYaw = -Math.PI / 2;
            pendingServerYaw = -Math.PI / 2;
        }
    });

    const chestSlotsByKey = new Map();
    function getChestSlots(ck) {
        if (!chestSlotsByKey.has(ck)) {
            const rawStock = chests.get(ck) || [];
            const cSlots = new Array(27).fill(null);
            for (let i = 0; i < rawStock.length && i < 27; i++) {
                const item = rawStock[i];
                if (!item || item.count <= 0) continue;
                const type = getTypeForName(item.name, item.type);
                cSlots[i] = {
                    stackSize: 64,
                    ...item,
                    type,
                };
            }
            chestSlotsByKey.set(ck, cSlots);
        }
        return chestSlotsByKey.get(ck);
    }

    bot.openContainer = mock.fn(async (block) => {
        const ck = key(block.position);
        bot.openedChests.push(ck);
        const cSlots = getChestSlots(ck);
        const win = new EventEmitter();
        win.inventoryStart = 27;
        win.slots = cSlots;
        win.containerItems = () => cSlots.filter((s) => s && s.count > 0);
        win.withdraw = mock.fn(async (type, _meta, count) => {
            let rem = count;
            let itemName = null;
            for (let i = 0; i < cSlots.length && rem > 0; i++) {
                const s = cSlots[i];
                if (s && s.type === type && s.count > 0) {
                    itemName = s.name;
                    const take = Math.min(rem, s.count);
                    s.count -= take;
                    rem -= take;
                    if (s.count <= 0) cSlots[i] = null;
                }
            }
            if (rem > 0 || !itemName) {
                throw new Error('Not enough in chest');
            }
            bot.inventory.addItem(itemName, count, type);
        });
        win.deposit = mock.fn(async (type, _meta, count) => {
            let rem = count;
            let itemName = null;
            let stackSize = 64;
            for (let i = 9; i < 45 && rem > 0; i++) {
                const s = slots[i];
                if (s && s.type === type && s.count > 0) {
                    itemName = s.name;
                    stackSize = s.stackSize || 64;
                    const take = Math.min(rem, s.count);
                    s.count -= take;
                    rem -= take;
                    if (s.count <= 0) slots[i] = null;
                }
            }
            if (rem > 0 || !itemName) {
                throw new Error('Not enough in inventory');
            }
            let toStore = count;
            for (let i = 0; i < cSlots.length && toStore > 0; i++) {
                const cs = cSlots[i];
                if (cs && cs.name === itemName && cs.count < stackSize) {
                    const add = Math.min(toStore, stackSize - cs.count);
                    cs.count += add;
                    toStore -= add;
                }
            }
            for (let i = 0; i < cSlots.length && toStore > 0; i++) {
                if (!cSlots[i]) {
                    const put = Math.min(toStore, stackSize);
                    cSlots[i] = {
                        type,
                        name: itemName,
                        count: put,
                        stackSize,
                    };
                    toStore -= put;
                }
            }
            if (toStore > 0) {
                throw new Error('Chest is full');
            }
            bot.depositedItems.push({ chest: ck, name: itemName, count });
        });
        win.close = mock.fn(() => {
            bot.closedChests++;
        });
        return win;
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

        if (typeof onBeforePlace === 'function') {
            const override = onBeforePlace({
                refBlock,
                face,
                dest,
                itemName,
                options,
                world,
                bot,
            });
            if (override === 'handled') return;
        }

        // If placing a second slab onto an existing slab at refBlock, merge to double!
        if (
            itemName.endsWith('_slab') &&
            refBlock.name === itemName &&
            face.y > 0 &&
            options.half === 'top'
        ) {
            bot.heldItem.count -= 1;
            world.setBlock(refBlock.position, itemName, { type: 'double' });
            bot.placements.push({
                pos: refBlock.position,
                itemName,
                doubleMerged: true,
                options: { ...options },
            });
            return;
        }

        // Enforce scaffold jump clearance check when placing in own column
        const bx = Math.floor(bot.entity.position.x);
        const bz = Math.floor(bot.entity.position.z);
        if (
            bx === dest.x &&
            bz === dest.z &&
            bot.entity.position.y < dest.y + 1.0 &&
            bot.entity.position.y + 1.8 > dest.y
        ) {
            throw new Error(
                `Server refused to place ${itemName} at ${dest}: the block is still air`,
            );
        }

        bot.heldItem.count -= 1;
        if (bot.heldItem.count <= 0) {
            slots[bot.heldItem.slot] = null;
        }

        const props = {};
        if (itemName.endsWith('_slab')) {
            props.type =
                face.y > 0
                    ? 'bottom'
                    : face.y < 0
                      ? 'top'
                      : options.half === 'top'
                        ? 'top'
                        : 'bottom';
        }
        if (itemName.endsWith('_stairs')) {
            props.facing = yawToDirection(bot.serverYaw);
            props.half =
                face.y > 0
                    ? 'bottom'
                    : face.y < 0
                      ? 'top'
                      : options.half === 'top'
                        ? 'top'
                        : 'bottom';
        }
        if (itemName.endsWith('_log')) {
            props.axis = face.x !== 0 ? 'x' : face.z !== 0 ? 'z' : 'y';
        }
        if (itemName === 'lantern') {
            props.hanging = face.y < 0;
        }
        world.setBlock(dest, itemName, props);
        bot.placements.push({
            pos: dest,
            refPos: refBlock.position,
            face,
            itemName,
            props: { ...props },
            sneak: bot.controlStates.sneak,
            options: { ...options },
            feetY: bot.entity.position.y,
        });
    });

    bot.loadPlugin(
        createSchematicBuilderPlugin({
            schematicsDir,
            persistState: false,
            waitPollMs: 10,
            jumpApexTimeoutMs: 150,
            landingTimeoutMs: 150,
            centerTimeoutMs: 0,
            postPlaceDelayMs: 0,
            lookSyncTimeoutMs: 0,
            ...pluginOptions,
        }),
    );
    return { bot, world };
}

test('listAvailable and showInfo list schematics and report dimensions and materials', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-info-'));
    try {
        makeNbtFile(
            tmpDir,
            'hut.nbt',
            [2, 2, 1],
            [
                { Name: 'minecraft:cobblestone' },
                { Name: 'minecraft:oak_planks' },
            ],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [1, 0, 0], state: 0 },
                { pos: [0, 1, 0], state: 1 },
            ],
        );
        const { bot } = createSchematicTestBot({ schematicsDir: tmpDir });

        bot.schematicBuilder.listAvailable();
        assert.ok(
            bot.chatMessages.some((m) => m.includes('Schematics (1): hut.nbt')),
        );

        bot.chatMessages.length = 0;
        await bot.schematicBuilder.showInfo('hut');
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('Schematic "hut" (nbt): 2x2x1, 3 blocks.'),
            ),
        );
        assert.ok(
            bot.chatMessages.some(
                (m) =>
                    m.includes('cobblestone x2') && m.includes('oak_planks x1'),
            ),
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('builds schematic with site clearing, structural-then-attached order, double slab, and rotation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-build-'));
    try {
        // 2x3x1 structure:
        // (0,0,0) cobblestone, (0,1,0) oak_planks, (0,2,0) oak_planks,
        // (1,2,0) oak_planks (ceiling), (1,1,0) lantern[hanging=true], (1,0,0) oak_slab[type=double]
        makeNbtFile(
            tmpDir,
            'arch.nbt',
            [2, 3, 1],
            [
                { Name: 'minecraft:cobblestone' },
                { Name: 'minecraft:oak_planks' },
                { Name: 'minecraft:lantern', Properties: { hanging: 'true' } },
                { Name: 'minecraft:oak_slab', Properties: { type: 'double' } },
            ],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [0, 1, 0], state: 1 },
                { pos: [0, 2, 0], state: 1 },
                { pos: [1, 2, 0], state: 1 },
                { pos: [1, 1, 0], state: 2 },
                { pos: [1, 0, 0], state: 3 },
            ],
        );

        const world = makeFlatWorld(-5, 5, -5, 5, 63);
        // Obstructing foreign block inside build footprint!
        world.setBlock(vec(0, 64, 0), 'stone');

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [
                { name: 'iron_pickaxe', count: 1 },
                { name: 'cobblestone', count: 2 },
                { name: 'oak_planks', count: 5 },
                { name: 'lantern', count: 1 },
                { name: 'oak_slab', count: 2 },
            ],
        });

        await bot.schematicBuilder.start(
            'Steve',
            'arch',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        // Obstruction cleared, all blocks built including double slab & hanging lantern
        assert.ok(bot.dug.some((d) => d.name === 'stone'));
        assert.equal(bot.blockAt(vec(0, 64, 0)).name, 'cobblestone');
        assert.equal(bot.blockAt(vec(1, 66, 0)).name, 'oak_planks');
        assert.equal(bot.blockAt(vec(1, 65, 0)).name, 'lantern');
        assert.equal(bot.blockAt(vec(1, 64, 0)).name, 'oak_slab');
        assert.equal(bot.blockAt(vec(1, 64, 0)).getProperties().type, 'double');

        // Structural ceiling (1, 66, 0) MUST be placed before hanging lantern (1, 65, 0)!
        const ceilingIdx = bot.placements.findIndex(
            (p) => p.pos.x === 1 && p.pos.y === 66 && p.itemName === 'oak_planks',
        );
        const lanternIdx = bot.placements.findIndex(
            (p) => p.itemName === 'lantern',
        );
        assert.ok(ceilingIdx !== -1 && lanternIdx > ceilingIdx);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('hybrid refill withdraws from nearby chest first and waits for dropped items when chest lacks material', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-refill-'));
    try {
        makeNbtFile(
            tmpDir,
            'pair.nbt',
            [2, 1, 1],
            [
                { Name: 'minecraft:oak_planks' },
                { Name: 'minecraft:cobblestone' },
            ],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [1, 0, 0], state: 1 },
            ],
        );

        const world = makeFlatWorld(-5, 5, -5, 5, 63);
        const chestPos = vec(-2, 64, 2);
        world.setBlock(chestPos, 'chest');
        const chests = new Map([
            [key(chestPos), [{ type: 101, name: 'oak_planks', count: 4 }]],
        ]);

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [],
            chests,
        });

        // Spawn dropped cobblestone when bot asks for it
        let dropActive = false;
        const dropPos = vec(-1, 64, 0);
        const origChat = bot.chat.bind(bot);
        bot.chat = (msg) => {
            origChat(msg);
            if (msg.startsWith('Need cobblestone') && !dropActive) {
                dropActive = true;
                bot.entities[88] = {
                    id: 88,
                    name: 'item',
                    position: dropPos,
                    isValid: true,
                };
            }
        };
        const origGoto = bot.pathfinder.goto;
        bot.pathfinder.goto = mock.fn(async (goal) => {
            await origGoto(goal);
            if (
                bot.entities[88] &&
                bot.entity.position.distanceTo(dropPos) <= 1.5
            ) {
                bot.inventory.addItem('cobblestone', 1);
                delete bot.entities[88];
            }
        });

        await bot.schematicBuilder.start(
            'Steve',
            'pair',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        assert.ok(bot.openedChests.includes(key(chestPos)));
        assert.ok(bot.closedChests >= 1);
        assert.equal(bot.blockAt(vec(0, 64, 0)).name, 'oak_planks');
        assert.equal(bot.blockAt(vec(1, 64, 0)).name, 'cobblestone');
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('Finished building "pair" (2 placed).'),
            ),
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('auto-scaffolds to reach high blocks and dismantles all temporary scaffold blocks when done', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-scaff-'));
    try {
        // A 7-block tall pillar: y=64..70 -> top block at y=70 is 4.88 blocks above eye (65.62), requiring scaffold!
        makeNbtFile(
            tmpDir,
            'pillar.nbt',
            [1, 7, 1],
            [{ Name: 'minecraft:cobblestone' }],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [0, 1, 0], state: 0 },
                { pos: [0, 2, 0], state: 0 },
                { pos: [0, 3, 0], state: 0 },
                { pos: [0, 4, 0], state: 0 },
                { pos: [0, 5, 0], state: 0 },
                { pos: [0, 6, 0], state: 0 },
            ],
        );

        const world = makeFlatWorld(-4, 4, -4, 4, 63);
        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [
                { name: 'cobblestone', count: 7 },
                { name: 'dirt', count: 10 },
            ],
            allowWalkAboveGround: false,
        });

        await bot.schematicBuilder.start(
            'Steve',
            'pillar',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        // All 7 cobblestone blocks placed (including y=70!)
        for (let y = 64; y <= 70; y++) {
            assert.equal(bot.blockAt(vec(0, y, 0)).name, 'cobblestone');
        }

        // Dirt scaffolds were placed AND dismantled afterwards
        const dirtPlacements = bot.placements.filter(
            (p) => p.itemName === 'dirt',
        );
        assert.ok(dirtPlacements.length >= 1);
        for (const sc of dirtPlacements) {
            assert.equal(sc.options.forceLook, 'ignore');
            assert.equal(bot.blockAt(sc.pos).name, 'air');
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('stop build cancels resource waiting cleanly and restores movements', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-stop-'));
    try {
        makeNbtFile(
            tmpDir,
            'one.nbt',
            [1, 1, 1],
            [{ Name: 'minecraft:stone_bricks' }],
            [{ pos: [0, 0, 0], state: 0 }],
        );

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            inventory: [],
            pluginOptions: { waitPollMs: 500 },
        });
        addPlayer(bot, 'Steve', vec(0, 64, 0));

        const promise = bot.schematicBuilder.start('Steve', 'one');
        for (let i = 0; i < 30 && bot.schematicBuilder.state !== 'waiting'; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }

        assert.equal(bot.schematicBuilder.active, true);
        assert.equal(bot.schematicBuilder.state, 'waiting');

        bot.schematicBuilder.stop(true);
        await promise;

        assert.equal(bot.schematicBuilder.active, false);
        assert.equal(bot.schematicBuilder.state, 'idle');
        assert.equal(bot.pathfinder.movements, 'initial-movements');
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('Stopped building "one"') &&
                m.includes('Use "build resume" to continue.'),
            ),
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('unloads unneeded items into nearby chest when inventory is full to withdraw needed sand while keeping tools/bed/food', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-full-inv-'));
    try {
        makeNbtFile(
            tmpDir,
            'sandwall.nbt',
            [2, 1, 1],
            [{ Name: 'minecraft:sand' }],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [1, 0, 0], state: 0 },
            ],
        );

        const world = makeFlatWorld(-5, 5, -5, 5, 63);
        const chestPos = vec(-2, 64, 2);
        world.setBlock(chestPos, 'chest');
        const chests = new Map([
            [key(chestPos), [{ name: 'sand', count: 16 }]],
        ]);

        // Fill all 36 inventory slots: 3 protected items + 33 stacks of unneeded gravel
        const fullInventory = [
            { name: 'iron_pickaxe', count: 1, stackSize: 1 },
            { name: 'red_bed', count: 1, stackSize: 1 },
            { name: 'bread', count: 16 },
        ];
        for (let i = 0; i < 33; i++) {
            fullInventory.push({ name: 'gravel', count: 64 });
        }

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: fullInventory,
            chests,
        });
        assert.equal(bot.inventory.emptySlotCount(), 0);

        await bot.schematicBuilder.start(
            'Steve',
            'sandwall',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        assert.equal(bot.blockAt(vec(0, 64, 0)).name, 'sand');
        assert.equal(bot.blockAt(vec(1, 64, 0)).name, 'sand');
        assert.ok(bot.depositedItems.some((d) => d.name === 'gravel'));
        // Protected items must never be deposited into chests
        assert.equal(
            bot.depositedItems.some((d) =>
                ['iron_pickaxe', 'red_bed', 'bread'].includes(d.name),
            ),
            false,
        );
        assert.ok(
            bot.inventory.items().some((it) => it.name === 'iron_pickaxe'),
        );
        assert.ok(bot.inventory.items().some((it) => it.name === 'red_bed'));
        assert.ok(bot.inventory.items().some((it) => it.name === 'bread'));
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('Finished building "sandwall" (2 placed).'),
            ),
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('two-chest flow: unloads trash into second chest and returns to full sand chest to withdraw', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-two-chest-'));
    try {
        makeNbtFile(
            tmpDir,
            'onesand.nbt',
            [1, 1, 1],
            [{ Name: 'minecraft:sand' }],
            [{ pos: [0, 0, 0], state: 0 }],
        );

        const world = makeFlatWorld(-6, 6, -6, 6, 63);
        const fullSandChestPos = vec(-2, 64, 1); // Closer to bot (-2.5, 64, 0.5)
        const emptyDumpChestPos = vec(-4, 64, 3); // Farther
        world.setBlock(fullSandChestPos, 'chest');
        world.setBlock(emptyDumpChestPos, 'chest');

        // Chest 1 is completely full (27/27 stacks of sand -> 0 deposit room)
        const fullSandStock = Array.from({ length: 27 }, () => ({
            name: 'sand',
            count: 64,
        }));
        const chests = new Map([
            [key(fullSandChestPos), fullSandStock],
            [key(emptyDumpChestPos), []],
        ]);

        // All 36 inventory slots full with unrelated stone
        const fullInventory = Array.from({ length: 36 }, () => ({
            name: 'andesite',
            count: 64,
        }));

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: fullInventory,
            chests,
        });

        await bot.schematicBuilder.start(
            'Steve',
            'onesand',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        assert.equal(bot.blockAt(vec(0, 64, 0)).name, 'sand');
        assert.ok(
            bot.depositedItems.some(
                (d) =>
                    d.chest === key(emptyDumpChestPos) && d.name === 'andesite',
            ),
        );
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('Finished building "onesand" (1 placed).'),
            ),
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('warns clearly when both inventory and all nearby chests are full instead of asking to drop items', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-all-full-'));
    try {
        makeNbtFile(
            tmpDir,
            'sandblock.nbt',
            [1, 1, 1],
            [{ Name: 'minecraft:sand' }],
            [{ pos: [0, 0, 0], state: 0 }],
        );

        const world = makeFlatWorld(-5, 5, -5, 5, 63);
        const chestPos = vec(-2, 64, 1);
        world.setBlock(chestPos, 'chest');

        const fullSandStock = Array.from({ length: 27 }, () => ({
            name: 'sand',
            count: 64,
        }));
        const chests = new Map([[key(chestPos), fullSandStock]]);
        const fullInventory = Array.from({ length: 36 }, () => ({
            name: 'andesite',
            count: 64,
        }));

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: fullInventory,
            chests,
            pluginOptions: { waitPollMs: 500 },
        });

        const promise = bot.schematicBuilder.start(
            'Steve',
            'sandblock',
            { x: 0, y: 64, z: 0 },
            'north',
        );
        for (let i = 0; i < 30 && bot.schematicBuilder.state !== 'waiting'; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }

        assert.equal(bot.schematicBuilder.state, 'waiting');
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('My inventory and nearby chests are full!'),
            ),
        );
        assert.equal(
            bot.chatMessages.some((m) => m.startsWith('Need sand')),
            false,
        );
        assert.deepEqual(bot.tossed, []);

        bot.schematicBuilder.stop(true);
        await promise;
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('persists build state on stop build, resumes across restart, clears state on completion, and supports build cancel', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-resume-'));
    const statePath = path.join(tmpDir, 'build-state.json');
    try {
        makeNbtFile(
            tmpDir,
            'pair.nbt',
            [2, 1, 1],
            [
                { Name: 'minecraft:oak_planks' },
                { Name: 'minecraft:cobblestone' },
            ],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [1, 0, 0], state: 1 },
            ],
        );

        const world = makeFlatWorld(-5, 5, -5, 5, 63);
        const { bot: bot1 } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [{ name: 'oak_planks', count: 1 }],
            pluginOptions: {
                persistState: true,
                statePath,
                waitPollMs: 500,
            },
        });

        // Start build facing east at (0, 64, 0) -> oak_planks placed, waits for cobblestone
        const p1 = bot1.schematicBuilder.start(
            'Steve',
            'pair',
            { x: 0, y: 64, z: 0 },
            'east',
        );
        for (let i = 0; i < 40 && bot1.schematicBuilder.state !== 'waiting'; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(bot1.schematicBuilder.state, 'waiting');
        assert.equal(bot1.blockAt(vec(0, 64, 0)).name, 'oak_planks');

        bot1.schematicBuilder.stop(true);
        await p1;

        assert.equal(fs.existsSync(statePath), true);
        const savedJson = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        assert.deepEqual(savedJson, {
            ref: 'pair',
            name: 'pair',
            origin: { x: 0, y: 64, z: 0 },
            direction: 'east',
        });

        // Simulate bot restart with a fresh plugin instance reading the same statePath & world
        const { bot: bot2 } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [{ name: 'cobblestone', count: 1 }],
            pluginOptions: {
                persistState: true,
                statePath,
                waitPollMs: 10,
            },
        });

        bot2.schematicBuilder.showStatus();
        assert.ok(
            bot2.chatMessages.some(
                (m) =>
                    m.includes('Paused build "pair"') &&
                    m.includes('facing east'),
            ),
        );

        await bot2.schematicBuilder.resume('Steve');

        // East rotation maps (1,0,0) -> (0,0,1)
        assert.equal(bot2.blockAt(vec(0, 64, 0)).name, 'oak_planks');
        assert.equal(bot2.blockAt(vec(0, 64, 1)).name, 'cobblestone');
        assert.ok(
            bot2.chatMessages.some((m) =>
                m.includes('Finished building "pair" (1 placed).'),
            ),
        );
        // State file removed after successful completion
        assert.equal(fs.existsSync(statePath), false);

        // Verify cancelSaved clears persisted state
        const { bot: bot3 } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world: makeFlatWorld(-5, 5, -5, 5, 63),
            inventory: [],
            pluginOptions: {
                persistState: true,
                statePath,
                waitPollMs: 500,
            },
        });
        const p3 = bot3.schematicBuilder.start(
            'Steve',
            'pair',
            { x: 0, y: 64, z: 0 },
            'north',
        );
        for (let i = 0; i < 40 && bot3.schematicBuilder.state !== 'waiting'; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        bot3.schematicBuilder.stop(true);
        await p3;
        assert.equal(fs.existsSync(statePath), true);

        assert.equal(bot3.schematicBuilder.cancelSaved(), true);
        assert.equal(fs.existsSync(statePath), false);
        assert.ok(
            bot3.chatMessages.some((m) =>
                m.includes('Cancelled saved schematic build "pair".'),
            ),
        );

        bot3.chatMessages.length = 0;
        await bot3.schematicBuilder.resume('Steve');
        assert.ok(
            bot3.chatMessages.some((m) =>
                m.includes('No paused schematic build to resume.'),
            ),
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('isBlockMatchingSchematic verifies facing, half, slab type, axis, and hanging while ignoring auto-computed shape/chest type', () => {
    const mkBlock = (name, props) => ({
        name,
        getProperties: () => ({ ...props }),
    });

    // Stairs: checks facing + half, ignores auto-computed shape
    assert.equal(
        isBlockMatchingSchematic(
            mkBlock('spruce_stairs', {
                facing: 'south',
                half: 'bottom',
                shape: 'outer_left',
            }),
            {
                name: 'spruce_stairs',
                props: { facing: 'south', half: 'bottom', shape: 'straight' },
            },
        ),
        true,
    );
    assert.equal(
        isBlockMatchingSchematic(
            mkBlock('spruce_stairs', { facing: 'east', half: 'bottom' }),
            {
                name: 'spruce_stairs',
                props: { facing: 'south', half: 'bottom' },
            },
        ),
        false,
    );
    assert.equal(
        isBlockMatchingSchematic(
            mkBlock('spruce_stairs', { facing: 'south', half: 'top' }),
            {
                name: 'spruce_stairs',
                props: { facing: 'south', half: 'bottom' },
            },
        ),
        false,
    );

    // Slabs: checks top / bottom / double
    assert.equal(
        isBlockMatchingSchematic(mkBlock('spruce_slab', { type: 'bottom' }), {
            name: 'spruce_slab',
            props: { type: 'top' },
        }),
        false,
    );
    assert.equal(
        isBlockMatchingSchematic(mkBlock('spruce_slab', { type: 'top' }), {
            name: 'spruce_slab',
            props: { type: 'top' },
        }),
        true,
    );

    // Logs: checks axis
    assert.equal(
        isBlockMatchingSchematic(mkBlock('spruce_log', { axis: 'y' }), {
            name: 'spruce_log',
            props: { axis: 'x' },
        }),
        false,
    );

    // Chests: ignores auto-computed single/left/right `type`, still checks `facing`
    assert.equal(
        isBlockMatchingSchematic(
            mkBlock('chest', { facing: 'north', type: 'single' }),
            { name: 'chest', props: { facing: 'north', type: 'left' } },
        ),
        true,
    );
});

test('synchronizes look across physicsTicks so walking along a row of stairs never produces wrong facing', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-look-sync-'));
    let tickTimer = null;
    try {
        // 6-block wide stair row forcing pathfinder movement between placements
        const blocks = [];
        for (let x = 0; x < 6; x++) {
            blocks.push({ pos: [x, 0, 0], state: 0 });
        }
        makeNbtFile(
            tmpDir,
            'stairrow.nbt',
            [6, 1, 1],
            [
                {
                    Name: 'minecraft:spruce_stairs',
                    Properties: {
                        facing: 'south',
                        half: 'bottom',
                        shape: 'straight',
                    },
                },
            ],
            blocks,
        );

        const world = makeFlatWorld(-4, 10, -4, 4, 63);
        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [{ name: 'spruce_stairs', count: 16 }],
            simulateLookLag: true,
            pluginOptions: {
                lookSyncTimeoutMs: 120,
                postPlaceDelayMs: 30,
            },
        });

        tickTimer = setInterval(() => {
            bot.emit('physicsTick');
        }, 5);
        if (typeof tickTimer.unref === 'function') tickTimer.unref();

        await bot.schematicBuilder.start(
            'Steve',
            'stairrow',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        for (let x = 0; x < 6; x++) {
            const b = bot.blockAt(vec(x, 64, 0));
            assert.equal(b.name, 'spruce_stairs');
            assert.equal(
                b.getProperties().facing,
                'south',
                `Stair at x=${x} should face south`,
            );
            assert.equal(
                b.getProperties().half,
                'bottom',
                `Stair at x=${x} should be bottom`,
            );
        }
    } finally {
        if (tickTimer) clearInterval(tickTimer);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('places Y=0 top slabs, upside-down stairs, horizontal axis logs, and isolated top slab via temporary side support', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-top-axis-'));
    try {
        // Mirrors House2.litematic porch + beam pattern:
        // (0,0,0) spruce_log[y], (1,0,0) spruce_slab[top], (2,0,0) spruce_stairs[west,top],
        // (0,1,0) spruce_log[y], (1,1,0) spruce_log[x]
        makeNbtFile(
            tmpDir,
            'porch.nbt',
            [3, 2, 1],
            [
                { Name: 'minecraft:spruce_log', Properties: { axis: 'y' } },
                { Name: 'minecraft:spruce_slab', Properties: { type: 'top' } },
                {
                    Name: 'minecraft:spruce_stairs',
                    Properties: { facing: 'west', half: 'top' },
                },
                { Name: 'minecraft:spruce_log', Properties: { axis: 'x' } },
            ],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [1, 0, 0], state: 1 },
                { pos: [2, 0, 0], state: 2 },
                { pos: [0, 1, 0], state: 0 },
                { pos: [1, 1, 0], state: 3 },
            ],
        );

        const world1 = makeFlatWorld(-4, 6, -4, 4, 63);
        const { bot: bot1 } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world: world1,
            inventory: [
                { name: 'spruce_log', count: 4 },
                { name: 'spruce_slab', count: 4 },
                { name: 'spruce_stairs', count: 4 },
            ],
        });

        await bot1.schematicBuilder.start(
            'Steve',
            'porch',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        assert.equal(bot1.blockAt(vec(0, 64, 0)).getProperties().axis, 'y');
        assert.equal(bot1.blockAt(vec(1, 64, 0)).getProperties().type, 'top');
        assert.equal(bot1.blockAt(vec(2, 64, 0)).getProperties().half, 'top');
        assert.equal(
            bot1.blockAt(vec(2, 64, 0)).getProperties().facing,
            'west',
        );
        assert.equal(bot1.blockAt(vec(1, 65, 0)).getProperties().axis, 'x');

        // Verify strict face filtering rejects [0,-1,0] for top slab
        const emptyWorld = makeFlatWorld(-4, 4, -4, 4, 63);
        const { bot: emptyBot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world: emptyWorld,
        });
        assert.equal(
            getPlacementCandidatesForSchematicBlock(emptyBot, vec(0, 64, 0), {
                name: 'spruce_slab',
                props: { type: 'top' },
            }).length,
            0,
        );

        // Isolated top slab with NO pillars: bot places temporary dirt side-support, places top slab, dismantles dirt!
        makeNbtFile(
            tmpDir,
            'solotop.nbt',
            [1, 1, 1],
            [{ Name: 'minecraft:spruce_slab', Properties: { type: 'top' } }],
            [{ pos: [0, 0, 0], state: 0 }],
        );

        const world2 = makeFlatWorld(-4, 4, -4, 4, 63);
        const { bot: bot2 } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world: world2,
            inventory: [
                { name: 'spruce_slab', count: 1 },
                { name: 'dirt', count: 4 },
            ],
        });

        await bot2.schematicBuilder.start(
            'Steve',
            'solotop',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        assert.equal(bot2.blockAt(vec(0, 64, 0)).name, 'spruce_slab');
        assert.equal(bot2.blockAt(vec(0, 64, 0)).getProperties().type, 'top');
        // Temporary dirt support was used and dismantled afterwards
        const dirtPlaced = bot2.placements.filter((p) => p.itemName === 'dirt');
        assert.ok(dirtPlaced.length >= 1);
        for (const d of dirtPlaced) {
            assert.equal(bot2.blockAt(d.pos).name, 'air');
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('auto-breaks misoriented stairs and retries transient placement rejections until verified', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-retry-fix-'));
    try {
        makeNbtFile(
            tmpDir,
            'retrytest.nbt',
            [2, 1, 1],
            [
                {
                    Name: 'minecraft:spruce_stairs',
                    Properties: { facing: 'south', half: 'bottom' },
                },
                { Name: 'minecraft:oak_planks' },
            ],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [1, 0, 0], state: 1 },
            ],
        );

        const world = makeFlatWorld(-4, 6, -4, 4, 63);
        let stairAttempts = 0;
        let plankAttempts = 0;

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [
                { name: 'iron_axe', count: 1, stackSize: 1 },
                { name: 'spruce_stairs', count: 4 },
                { name: 'oak_planks', count: 4 },
            ],
            onBeforePlace({ dest, itemName, world: w, bot: b }) {
                if (itemName === 'spruce_stairs') {
                    stairAttempts++;
                    if (stairAttempts === 1) {
                        // Simulate lag glitch placing the stair with WRONG facing ('east')
                        b.heldItem.count -= 1;
                        w.setBlock(dest, 'spruce_stairs', {
                            facing: 'east',
                            half: 'bottom',
                        });
                        return 'handled';
                    }
                }
                if (itemName === 'oak_planks') {
                    plankAttempts++;
                    if (plankAttempts === 1) {
                        // Simulate transient server refusal on 1st attempt
                        throw new Error('Transient server refusal');
                    }
                }
                return null;
            },
        });

        await bot.schematicBuilder.start(
            'Steve',
            'retrytest',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        // Misoriented stair was dug and replaced with exact south facing
        assert.equal(stairAttempts, 2);
        assert.equal(plankAttempts, 2);
        assert.ok(bot.dug.some((d) => d.name === 'spruce_stairs'));
        assert.equal(bot.blockAt(vec(0, 64, 0)).name, 'spruce_stairs');
        assert.equal(
            bot.blockAt(vec(0, 64, 0)).getProperties().facing,
            'south',
        );
        assert.equal(bot.blockAt(vec(1, 64, 0)).name, 'oak_planks');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Phase 3 verification pass repairs blocks that failed all attempts during Phase 2', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-phase3-'));
    try {
        makeNbtFile(
            tmpDir,
            'repair.nbt',
            [2, 1, 1],
            [{ Name: 'minecraft:cobblestone' }],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [1, 0, 0], state: 0 },
            ],
        );

        const world = makeFlatWorld(-4, 6, -4, 4, 63);
        let secondBlockFails = 0;

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [{ name: 'cobblestone', count: 8 }],
            onBeforePlace({ dest }) {
                // Fail all 3 Phase-2 attempts at (1, 64, 0), then allow Phase 3 to succeed!
                if (dest.x === 1 && dest.y === 64 && dest.z === 0) {
                    secondBlockFails++;
                    if (secondBlockFails <= 3) {
                        throw new Error('Temporary failure in Phase 2');
                    }
                }
                return null;
            },
        });

        await bot.schematicBuilder.start(
            'Steve',
            'repair',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        // 3 failures in Phase 2 + 1 succeeding repair in Phase 3 = 4 calls
        assert.equal(secondBlockFails, 4);
        assert.equal(bot.blockAt(vec(0, 64, 0)).name, 'cobblestone');
        assert.equal(bot.blockAt(vec(1, 64, 0)).name, 'cobblestone');
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('Finished building "repair" (2 placed).'),
            ),
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('skips ceiling-blocked scaffold columns and chooses an open-sky column to finish tall builds', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-headroom-'));
    try {
        // 7-block pillar y=64..70 (requires scaffold up to desiredFeetY = 68).
        makeNbtFile(
            tmpDir,
            'tall.nbt',
            [1, 7, 1],
            [{ Name: 'minecraft:cobblestone' }],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [0, 1, 0], state: 0 },
                { pos: [0, 2, 0], state: 0 },
                { pos: [0, 3, 0], state: 0 },
                { pos: [0, 4, 0], state: 0 },
                { pos: [0, 5, 0], state: 0 },
                { pos: [0, 6, 0], state: 0 },
            ],
        );

        const world = makeFlatWorld(-4, 4, -4, 4, 63);
        // Place overhanging ceiling blocks at y=70 (desiredFeetY + 2!) over (1,z=0), (0,z=1), (0,z=-1)
        // leaving (-1, 0) as the closest open-sky column!
        world.setBlock(vec(1, 70, 0), 'oak_planks');
        world.setBlock(vec(0, 70, 1), 'oak_planks');
        world.setBlock(vec(0, 70, -1), 'oak_planks');

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [
                { name: 'cobblestone', count: 7 },
                { name: 'dirt', count: 10 },
            ],
            allowWalkAboveGround: false,
        });

        await bot.schematicBuilder.start(
            'Steve',
            'tall',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        // All 7 blocks placed
        for (let y = 64; y <= 70; y++) {
            assert.equal(bot.blockAt(vec(0, y, 0)).name, 'cobblestone');
        }
        // Dirt scaffolds were ONLY placed in open-sky columns (never under the y=70 ceiling blocks!)
        const dirtPlacements = bot.placements.filter(
            (p) => p.itemName === 'dirt',
        );
        assert.ok(dirtPlacements.length >= 1);
        for (const sc of dirtPlacements) {
            assert.notEqual(
                `${sc.pos.x},${sc.pos.z}`,
                '1,0',
                'Must not pillar under y=70 ceiling at (1,0)',
            );
            assert.notEqual(`${sc.pos.x},${sc.pos.z}`, '0,1');
            assert.notEqual(`${sc.pos.x},${sc.pos.z}`, '0,-1');
            assert.equal(bot.blockAt(sc.pos).name, 'air');
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('gotoSafe aborts stuck jumping on path_reset stuck and opens nearby closed wooden door to escape', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-door-escape-'));
    try {
        makeNbtFile(
            tmpDir,
            'farblock.nbt',
            [1, 1, 1],
            [{ Name: 'minecraft:cobblestone' }],
            [{ pos: [0, 0, 0], state: 0 }],
        );

        const world = makeFlatWorld(-6, 8, -6, 8, 63);
        // Closed wooden door right beside the bot at (-1, 64, 0)
        const doorPos = vec(-1, 64, 0);
        world.setBlock(doorPos, 'oak_door', {
            facing: 'east',
            half: 'lower',
            open: 'false',
        });

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [{ name: 'cobblestone', count: 2 }],
            pluginOptions: {
                gotoTimeoutMs: 400,
                stuckTimeoutMs: 120,
            },
        });
        // Bot starts far from target (5, 64, 0) and trapped behind the closed door
        bot.entity.position = vec(-2.5, 64, 0.5);
        let doorOpened = false;
        bot.activateBlock = mock.fn(async (blk) => {
            if (blk.name === 'oak_door') {
                doorOpened = true;
                world.setBlock(doorPos, 'oak_door', {
                    facing: 'east',
                    half: 'lower',
                    open: 'true',
                });
            }
        });

        const origGoto = bot.pathfinder.goto;
        bot.pathfinder.goto = mock.fn(async (goal) => {
            if (!doorOpened) {
                // Simulate pathfinder stuck jumping forever while door is closed!
                bot.setControlState('jump', true);
                setTimeout(() => bot.emit('path_reset', 'stuck'), 5);
                setTimeout(() => bot.emit('path_reset', 'stuck'), 15);
                return new Promise(() => {}); // Never resolves on its own
            }
            return origGoto(goal);
        });

        await bot.schematicBuilder.start(
            'Steve',
            'farblock',
            { x: 5, y: 64, z: 0 },
            'north',
        );

        assert.equal(doorOpened, true);
        assert.equal(bot.activateBlock.mock.callCount(), 1);
        assert.equal(bot.dug.length, 0);
        assert.equal(bot.controlStates.jump, false);
        assert.equal(bot.blockAt(vec(5, 64, 0)).name, 'cobblestone');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('temporarily breaks overhead schematic block trapping the bot and automatically repairs it in Phase 3', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-overhead-escape-'));
    try {
        // Two schematic blocks:
        // - (0, 2, 0) oak_planks (already built overhead at y=66 directly above bot at (0, 64, 0))
        // - (0, 5, 0) cobblestone (high block at y=69 on top of an existing column at (0, 64..68, 0) -> wait, place high block at (1, 5, 0) above existing pillar at (1, 64..68, 0)!)
        makeNbtFile(
            tmpDir,
            'trapped.nbt',
            [2, 7, 1],
            [
                { Name: 'minecraft:oak_planks' },
                { Name: 'minecraft:cobblestone' },
                { Name: 'minecraft:stone' },
            ],
            [
                { pos: [0, 2, 0], state: 0 },
                { pos: [1, 0, 0], state: 2 },
                { pos: [1, 1, 0], state: 2 },
                { pos: [1, 2, 0], state: 2 },
                { pos: [1, 3, 0], state: 2 },
                { pos: [1, 4, 0], state: 2 },
                { pos: [1, 5, 0], state: 2 },
                { pos: [1, 6, 0], state: 1 },
            ],
        );

        const world = makeFlatWorld(-4, 6, -4, 4, 63);
        // Existing support pillar under (1, 70, 0) and overhead oak_planks already placed at (0, 66, 0)
        for (let y = 64; y <= 69; y++) {
            world.setBlock(vec(1, y, 0), 'stone');
        }
        world.setBlock(vec(0, 66, 0), 'oak_planks');

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [
                { name: 'iron_axe', count: 1, stackSize: 1 },
                { name: 'cobblestone', count: 2 },
                { name: 'oak_planks', count: 2 },
                { name: 'dirt', count: 10 },
            ],
            allowWalkAboveGround: false,
            pluginOptions: {
                gotoTimeoutMs: 400,
                stuckTimeoutMs: 120,
            },
        });
        // Bot is stuck directly underneath its own oak_planks ceiling at (0, 66, 0)!
        bot.entity.position = vec(0.5, 64, 0.5);

        const origGoto = bot.pathfinder.goto;
        bot.pathfinder.goto = mock.fn(async (goal) => {
            // While overhead block at (0, 66, 0) exists and bot stands at (0, 64, 0), pathfinder is trapped jumping!
            const overheadStillThere =
                bot.blockAt(vec(0, 66, 0)).name === 'oak_planks';
            const atTrapPos =
                Math.floor(bot.entity.position.x) === 0 &&
                bot.entity.position.y < 66 &&
                Math.floor(bot.entity.position.z) === 0;
            if (overheadStillThere && atTrapPos) {
                bot.setControlState('jump', true);
                setTimeout(() => bot.emit('path_reset', 'stuck'), 5);
                setTimeout(() => bot.emit('path_reset', 'stuck'), 15);
                return new Promise(() => {});
            }
            return origGoto(goal);
        });

        await bot.schematicBuilder.start(
            'Steve',
            'trapped',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        // Overhead oak_planks was temporarily dug to escape, then rebuilt in Phase 3!
        assert.ok(
            bot.dug.some(
                (d) =>
                    d.name === 'oak_planks' &&
                    d.pos.x === 0 &&
                    d.pos.y === 66 &&
                    d.pos.z === 0,
            ),
        );
        assert.equal(bot.blockAt(vec(1, 70, 0)).name, 'cobblestone');
        assert.equal(bot.blockAt(vec(0, 66, 0)).name, 'oak_planks');
        assert.equal(
            bot.chatMessages.some((m) => m.includes('missing/mismatched')),
            false,
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
