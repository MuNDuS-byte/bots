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
    getStandingRotationYaw,
    getDoorHingeDelta,
    findBlockingEntitiesAtBlock,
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

    bot.addChestItem = (pos, name, count) => {
        const cSlots = getChestSlots(key(pos));
        const type = getTypeForName(name);
        let rem = count;
        for (let i = 0; i < cSlots.length && rem > 0; i++) {
            const s = cSlots[i];
            if (s && s.name === name && s.count < (s.stackSize || 64)) {
                const put = Math.min(rem, (s.stackSize || 64) - s.count);
                s.count += put;
                rem -= put;
            }
        }
        for (let i = 0; i < cSlots.length && rem > 0; i++) {
            if (!cSlots[i] || cSlots[i].count <= 0) {
                const put = Math.min(rem, 64);
                cSlots[i] = { type, name, count: put, stackSize: 64 };
                rem -= put;
            }
        }
    };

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
            if (bot.heldItem.count <= 0) {
                slots[bot.heldItem.slot] = null;
            }
            world.setBlock(refBlock.position, itemName, { type: 'double' });
            bot.placements.push({
                pos: refBlock.position,
                itemName,
                doubleMerged: true,
                options: { ...options },
            });
            return;
        }

        // Incremental multi-layer snow clicks onto existing snow block!
        if (itemName === 'snow' && refBlock.name === 'snow' && face.y > 0) {
            bot.heldItem.count -= 1;
            if (bot.heldItem.count <= 0) {
                slots[bot.heldItem.slot] = null;
            }
            const curLayers =
                Number(refBlock.getProperties().layers || '1') || 1;
            world.setBlock(refBlock.position, 'snow', {
                layers: String(Math.min(8, curLayers + 1)),
            });
            bot.placements.push({
                pos: refBlock.position,
                itemName,
                layersIncremented: true,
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
        if (itemName === 'snow') {
            props.layers = '1';
        }
        if (itemName.endsWith('_trapdoor')) {
            props.open = 'false';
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

test('finds and withdraws from a distant chest 80 blocks away without asking the player', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-distant-chest-'));
    try {
        makeNbtFile(
            tmpDir,
            'remote.nbt',
            [2, 1, 1],
            [{ Name: 'minecraft:spruce_planks' }],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [1, 0, 0], state: 0 },
            ],
        );

        const world = makeFlatWorld(-4, 4, -4, 4, 63);
        // Chest located 80 blocks away (well past the old 24-block radius!)
        const distantChestPos = vec(80, 64, 0);
        world.setBlock(vec(80, 63, 0), 'grass_block');
        world.setBlock(distantChestPos, 'chest');
        const chests = new Map([
            [key(distantChestPos), [{ name: 'spruce_planks', count: 16 }]],
        ]);

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [],
            chests,
        });

        await bot.schematicBuilder.start(
            'Steve',
            'remote',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        assert.ok(bot.openedChests.includes(key(distantChestPos)));
        assert.equal(bot.blockAt(vec(0, 64, 0)).name, 'spruce_planks');
        assert.equal(bot.blockAt(vec(1, 64, 0)).name, 'spruce_planks');
        // Never bothered the player!
        assert.equal(
            bot.chatMessages.some((m) => m.startsWith('Need ')),
            false,
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('chestIndex remembers later-band materials in chest 2 instead of marking it exhausted during band 1', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-chest-index-'));
    try {
        // 5-block tall pillar spanning Band 0 (y=0..3 cobblestone) and Band 1 (y=4 oak_planks)
        makeNbtFile(
            tmpDir,
            'twoband.nbt',
            [1, 5, 1],
            [
                { Name: 'minecraft:cobblestone' },
                { Name: 'minecraft:oak_planks' },
            ],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [0, 1, 0], state: 0 },
                { pos: [0, 2, 0], state: 0 },
                { pos: [0, 3, 0], state: 0 },
                { pos: [0, 4, 0], state: 1 },
            ],
        );

        const world = makeFlatWorld(-5, 5, -5, 5, 63);
        // Chest 2 (closer!) only contains Band 1's oak_planks; Chest 1 (farther) contains Band 0's cobblestone.
        // Previously, opening Chest 2 during Band 0 saw 0 cobblestone and permanently poisoned Chest 2!
        const chest2Pos = vec(-2, 64, 1);
        const chest1Pos = vec(-4, 64, 1);
        world.setBlock(chest2Pos, 'chest');
        world.setBlock(chest1Pos, 'chest');

        const chests = new Map([
            [key(chest2Pos), [{ name: 'oak_planks', count: 8 }]],
            [key(chest1Pos), [{ name: 'cobblestone', count: 8 }]],
        ]);

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [{ name: 'dirt', count: 10 }],
            chests,
            allowWalkAboveGround: true,
        });

        await bot.schematicBuilder.start(
            'Steve',
            'twoband',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        for (let y = 64; y <= 67; y++) {
            assert.equal(bot.blockAt(vec(0, y, 0)).name, 'cobblestone');
        }
        assert.equal(bot.blockAt(vec(0, 68, 0)).name, 'oak_planks');
        // Never asked the player for oak_planks!
        assert.equal(
            bot.chatMessages.some((m) => m.startsWith('Need ')),
            false,
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('deduplicates double chest halves so the same double chest is only opened once', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-double-chest-'));
    try {
        makeNbtFile(
            tmpDir,
            'oneblock.nbt',
            [1, 1, 1],
            [{ Name: 'minecraft:white_wool' }],
            [{ pos: [0, 0, 0], state: 0 }],
        );

        const world = makeFlatWorld(-5, 5, -5, 5, 63);
        const leftHalf = vec(-2, 64, 1);
        const rightHalf = vec(-1, 64, 1);
        world.setBlock(leftHalf, 'chest', { facing: 'south', type: 'left' });
        world.setBlock(rightHalf, 'chest', { facing: 'south', type: 'right' });

        // Empty double chest -> bot checks it once (NOT twice!) before pausing
        const chests = new Map([
            [key(leftHalf), []],
            [key(rightHalf), []],
        ]);

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [],
            chests,
            pluginOptions: { waitPollMs: 500, chestRecheckIntervalMs: 60_000 },
        });

        const promise = bot.schematicBuilder.start(
            'Steve',
            'oneblock',
            { x: 0, y: 64, z: 0 },
            'north',
        );
        for (let i = 0; i < 40 && bot.schematicBuilder.state !== 'waiting'; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        bot.schematicBuilder.stop(true);
        await promise;

        // Only canonical leftHalf (-2, 64, 1) was opened; rightHalf (-1, 64, 1) was deduplicated!
        assert.equal(bot.openedChests.includes(key(leftHalf)), true);
        assert.equal(bot.openedChests.includes(key(rightHalf)), false);
        assert.equal(bot.openedChests.length, 1);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('bound build chests persist across restarts and restrict chest search exclusively to bound chests until cleared', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-bound-chests-'));
    const chestStorePath = path.join(tmpDir, 'build-chests.json');
    try {
        makeNbtFile(
            tmpDir,
            'houseblock.nbt',
            [1, 1, 1],
            [{ Name: 'minecraft:dark_oak_planks' }],
            [{ pos: [0, 0, 0], state: 0 }],
        );

        const world = makeFlatWorld(-5, 25, -5, 5, 63);
        const personalChestPos = vec(-2, 64, 0); // Close personal chest (must be ignored!)
        const buildChestPos = vec(20, 64, 0); // Bound build chest
        world.setBlock(personalChestPos, 'chest');
        world.setBlock(buildChestPos, 'chest');

        const chests = new Map([
            [key(personalChestPos), [{ name: 'dark_oak_planks', count: 64 }]],
            [key(buildChestPos), [{ name: 'dark_oak_planks', count: 4 }]],
        ]);

        // Instance 1: bind chest near player + reject duplicate & non-container
        const { bot: bot1 } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            chests,
            pluginOptions: {
                persistChests: true,
                chestStorePath,
            },
        });
        addPlayer(bot1, 'Steve', vec(19, 64, 0));

        assert.equal(bot1.schematicBuilder.addBuildChest(0, 63, 0).ok, false); // grass_block
        assert.equal(
            bot1.schematicBuilder.addBuildChestFromPlayer('Steve').ok,
            true,
        );
        // Duplicate rejected
        assert.equal(bot1.schematicBuilder.addBuildChest(20, 64, 0).ok, false);
        assert.equal(fs.existsSync(chestStorePath), true);

        // Instance 2: fresh bot reloads bound chests from disk, uses ONLY buildChestPos!
        const { bot: bot2 } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [],
            chests,
            pluginOptions: {
                persistChests: true,
                chestStorePath,
            },
        });

        assert.deepEqual(bot2.schematicBuilder.getBuildChests(), [
            { x: 20, y: 64, z: 0 },
        ]);
        bot2.schematicBuilder.listBuildChests();
        assert.ok(
            bot2.chatMessages.some((m) =>
                m.includes('Build chests (1): #1 (20, 64, 0)'),
            ),
        );

        await bot2.schematicBuilder.start(
            'Steve',
            'houseblock',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        assert.equal(bot2.blockAt(vec(0, 64, 0)).name, 'dark_oak_planks');
        assert.equal(bot2.openedChests.includes(key(buildChestPos)), true);
        assert.equal(
            bot2.openedChests.includes(key(personalChestPos)),
            false,
            'Must NOT open unbound personal chest when build chests are bound',
        );

        // Clear bound chests -> re-enables automatic search
        assert.equal(bot2.schematicBuilder.clearBuildChests(), 1);
        assert.deepEqual(bot2.schematicBuilder.getBuildChests(), []);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('C1: persists temporary scaffolds across death/restart in build-state.json and dismantles them on resume', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-c1-scaff-'));
    const statePath = path.join(tmpDir, 'build-state.json');
    try {
        // 8-block tall pillar: blocks 0..6 cobblestone (y=70 forces dirt scaffold!), block 7 (y=71) oak_planks (missing -> waits while scaffold is standing!)
        makeNbtFile(
            tmpDir,
            'tallresume.nbt',
            [1, 8, 1],
            [
                { Name: 'minecraft:cobblestone' },
                { Name: 'minecraft:oak_planks' },
            ],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [0, 1, 0], state: 0 },
                { pos: [0, 2, 0], state: 0 },
                { pos: [0, 3, 0], state: 0 },
                { pos: [0, 4, 0], state: 0 },
                { pos: [0, 5, 0], state: 0 },
                { pos: [0, 6, 0], state: 0 },
                { pos: [0, 7, 0], state: 1 },
            ],
        );

        const world = makeFlatWorld(-4, 4, -4, 4, 63);
        const { bot: bot1 } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            // 7 cobblestone (y=70 requires dirt scaffold!) + 10 dirt scaffolds, 0 oak_planks -> pillars up, places y=70, then waits for oak_planks!
            inventory: [
                { name: 'cobblestone', count: 7 },
                { name: 'dirt', count: 10 },
            ],
            allowWalkAboveGround: false,
            pluginOptions: {
                persistState: true,
                statePath,
                waitPollMs: 500,
            },
        });

        const run1 = bot1.schematicBuilder.start(
            'Steve',
            'tallresume',
            { x: 0, y: 64, z: 0 },
            'north',
        );
        for (let i = 0; i < 80 && bot1.schematicBuilder.state !== 'waiting'; i++) {
            await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(bot1.schematicBuilder.state, 'waiting');

        // Verify temporary dirt scaffolds were placed in world AND persisted to build-state.json!
        const savedBeforeDeath = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        assert.ok(
            Array.isArray(savedBeforeDeath.scaffolds) &&
                savedBeforeDeath.scaffolds.length >= 1,
            'Expected scaffolds array persisted in build-state.json',
        );
        for (const sc of savedBeforeDeath.scaffolds) {
            assert.equal(bot1.blockAt(vec(sc.x, sc.y, sc.z)).name, 'dirt');
        }

        // Simulate sudden death while building/waiting -> saves state cleanly without wiping scaffolds
        bot1.emit('death');
        await run1;
        assert.equal(bot1.schematicBuilder.active, false);
        assert.ok(
            bot1.chatMessages.some((m) => m.includes('Died while building')),
        );

        // Fresh bot instance after restart resumes with oak_planks, finishes top block, and dismantles ALL inherited scaffolds!
        const { bot: bot2 } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [
                { name: 'oak_planks', count: 2 },
                { name: 'dirt', count: 6 },
            ],
            allowWalkAboveGround: false,
            pluginOptions: {
                persistState: true,
                statePath,
            },
        });

        await bot2.schematicBuilder.resume('Steve');

        assert.equal(bot2.blockAt(vec(0, 71, 0)).name, 'oak_planks');
        for (const sc of savedBeforeDeath.scaffolds) {
            assert.equal(
                bot2.blockAt(vec(sc.x, sc.y, sc.z)).name,
                'air',
                `Inherited scaffold at (${sc.x},${sc.y},${sc.z}) must be dismantled after resume`,
            );
        }
        assert.equal(fs.existsSync(statePath), false);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('C2: protects storage containers, supports preview + maxAutoClearBlocks confirm gate, and restricts escape breaches to buildBounds', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-c2-safety-'));
    try {
        makeNbtFile(
            tmpDir,
            'platform.nbt',
            [4, 1, 1],
            [{ Name: 'minecraft:oak_planks' }],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [1, 0, 0], state: 0 },
                { pos: [2, 0, 0], state: 0 },
                { pos: [3, 0, 0], state: 0 },
            ],
        );

        const world = makeFlatWorld(-5, 6, -5, 5, 63);
        // Put 3 foreign dirt blocks + 1 chest inside the 4x1x1 footprint:
        // (0,64,0) = chest (MUST NOT BE BROKEN!), (1..3,64,0) = dirt
        world.setBlock(vec(0, 64, 0), 'chest');
        world.setBlock(vec(1, 64, 0), 'dirt');
        world.setBlock(vec(2, 64, 0), 'dirt');
        world.setBlock(vec(3, 64, 0), 'dirt');

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [{ name: 'oak_planks', count: 8 }],
            pluginOptions: {
                maxAutoClearBlocks: 2, // 3 dirt blocks > limit 2 -> triggers build confirm!
            },
        });

        // 1) Dry-run preview does not dig anything and reports 3 to clear + 1 protected container + needs confirm
        const previewRes = await bot.schematicBuilder.preview(
            'Steve',
            'platform',
            { x: 0, y: 64, z: 0 },
            'north',
        );
        assert.ok(previewRes);
        assert.equal(previewRes.site.blocksToClear, 3);
        assert.equal(previewRes.site.protectedContainers.length, 1);
        assert.equal(previewRes.needsConfirm, true);
        assert.equal(bot.dug.length, 0);

        // 2) Unconfirmed start pauses at safety gate without breaking a single block
        await bot.schematicBuilder.start(
            'Steve',
            'platform',
            { x: 0, y: 64, z: 0 },
            'north',
        );
        assert.equal(bot.dug.length, 0);
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('Run "build confirm" to proceed'),
            ),
        );

        // 3) Confirming runs the build: clears the 3 dirt blocks, places oak_planks at (1,64,0), and NEVER breaks the chest at (0,64,0)!
        await bot.schematicBuilder.confirmPendingBuild('Steve');
        assert.equal(bot.blockAt(vec(0, 64, 0)).name, 'chest');
        assert.equal(bot.blockAt(vec(1, 64, 0)).name, 'oak_planks');
        assert.equal(
            bot.dug.some((d) => d.name === 'chest'),
            false,
            'Protected chest must never be dug',
        );
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('Skipping protected storage block chest'),
            ),
        );

        // 4) Escape breach guard: trapped bot outside/at edge of buildBounds must NEVER breach neighbor blocks outside buildBounds!
        makeNbtFile(
            tmpDir,
            'onehigh.nbt',
            [1, 1, 1],
            [{ Name: 'minecraft:cobblestone' }],
            [{ pos: [0, 0, 0], state: 0 }],
        );
        const world2 = makeFlatWorld(-6, 8, -6, 8, 63);
        // Neighbor house wall surrounding bot at (-3, 64, 0) — completely outside buildBounds (5, 64, 0)!
        const neighborBlocks = [
            vec(-2, 64, 0),
            vec(-2, 65, 0),
            vec(-4, 64, 0),
            vec(-4, 65, 0),
            vec(-3, 64, 1),
            vec(-3, 65, 1),
            vec(-3, 64, -1),
            vec(-3, 65, -1),
            vec(-3, 66, 0),
        ];
        for (const np of neighborBlocks) {
            world2.setBlock(np, 'spruce_planks');
        }
        const { bot: trappedBot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world: world2,
            inventory: [{ name: 'cobblestone', count: 2 }],
            pluginOptions: {
                gotoTimeoutMs: 250,
                stuckTimeoutMs: 80,
            },
        });
        trappedBot.entity.position = vec(-2.5, 64, 0.5); // floors to (-3, 64, 0)
        trappedBot.pathfinder.goto = mock.fn(async () => {
            setTimeout(() => trappedBot.emit('path_reset', 'stuck'), 5);
            setTimeout(() => trappedBot.emit('path_reset', 'stuck'), 15);
            return new Promise(() => {});
        });

        await trappedBot.schematicBuilder.start(
            'Steve',
            'onehigh',
            { x: 5, y: 64, z: 0 },
            'north',
        );
        // Zero neighbor blocks broken!
        assert.equal(trappedBot.dug.length, 0);
        for (const np of neighborBlocks) {
            assert.equal(trappedBot.blockAt(np).name, 'spruce_planks');
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('C4: skips unobtainable and transform-only schematic blocks upfront instead of waiting forever', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-c4-support-'));
    try {
        makeNbtFile(
            tmpDir,
            'mixed.nbt',
            [4, 1, 1],
            [
                { Name: 'minecraft:bedrock' },
                { Name: 'minecraft:farmland' },
                { Name: 'minecraft:potted_oak_sapling' },
                { Name: 'minecraft:oak_planks' },
            ],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [1, 0, 0], state: 1 },
                { pos: [2, 0, 0], state: 2 },
                { pos: [3, 0, 0], state: 3 },
            ],
        );

        const world = makeFlatWorld(-4, 8, -4, 4, 63);
        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [{ name: 'oak_planks', count: 2 }],
        });

        await bot.schematicBuilder.showInfo('mixed');
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('Unsupported/skipped (3):'),
            ),
        );

        bot.chatMessages.length = 0;
        await bot.schematicBuilder.start(
            'Steve',
            'mixed',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        assert.equal(bot.blockAt(vec(3, 64, 0)).name, 'oak_planks');
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('Skipping 3 unsupported block(s) in "mixed"'),
            ),
        );
        assert.equal(
            bot.chatMessages.some((m) => m.startsWith('Need ')),
            false,
            'Must never ask player for bedrock/farmland/potted_oak_sapling',
        );
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('Finished building "mixed" (1 placed).'),
            ),
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('C5 & C6: keeps gotoSafe alive during partial A* thinking, approaches distant build sites, and wakes immediately on build recheck', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-c5-c6-'));
    try {
        makeNbtFile(
            tmpDir,
            'distant.nbt',
            [1, 1, 1],
            [{ Name: 'minecraft:stone_bricks' }],
            [{ pos: [0, 0, 0], state: 0 }],
        );

        // 1) C5: Distant build site (x=65) + multi-tick partial A* path_update taking longer than stuckTimeoutMs (80ms)
        const world = makeFlatWorld(-5, 72, -5, 5, 63);
        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [{ name: 'stone_bricks', count: 2 }],
            pluginOptions: {
                stuckTimeoutMs: 80,
                gotoTimeoutMs: 2000,
            },
        });
        const origGoto = bot.pathfinder.goto;
        let firstCall = true;
        bot.pathfinder.goto = mock.fn(async (goal) => {
            if (firstCall) {
                firstCall = false;
                // Stand completely still for 160ms (> 80ms stuckTimeoutMs!) while emitting A* partial updates every 25ms
                for (let t = 0; t < 6; t++) {
                    await new Promise((r) => setTimeout(r, 25));
                    bot.emit('path_update', { status: 'partial' });
                }
            }
            return origGoto(goal);
        });

        await bot.schematicBuilder.start(
            'Steve',
            'distant',
            { x: 65, y: 64, z: 0 },
            'north',
        );
        assert.equal(bot.blockAt(vec(65, 64, 0)).name, 'stone_bricks');
        // Approached progressively in hops (>1 goto call for x=65)
        assert.ok(bot.pathfinder.goto.mock.callCount() >= 2);

        // 2) C6: Event-driven waiting mode + immediate `recheckChests()` wakeup
        const world2 = makeFlatWorld(-5, 6, -5, 6, 63);
        const chestPos = vec(-2, 64, 1);
        world2.setBlock(chestPos, 'chest');
        const chestStock = [];
        const chests = new Map([[key(chestPos), chestStock]]);

        const { bot: waitBot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world: world2,
            inventory: [],
            chests,
            pluginOptions: {
                waitPollMs: 5000, // Long sleep to prove recheckChests() wakes sleep immediately!
                chestRecheckIntervalMs: 120_000,
            },
        });

        const buildPromise = waitBot.schematicBuilder.start(
            'Steve',
            'distant',
            { x: 0, y: 64, z: 0 },
            'north',
        );
        for (let i = 0; i < 40 && waitBot.schematicBuilder.state !== 'waiting'; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(waitBot.schematicBuilder.state, 'waiting');

        // Player puts stone_bricks into the chest and runs `build recheck`
        waitBot.addChestItem(chestPos, 'stone_bricks', 4);
        const t0 = Date.now();
        assert.equal(waitBot.schematicBuilder.recheckChests(), true);
        await buildPromise;
        const elapsed = Date.now() - t0;

        assert.ok(
            elapsed < 2000,
            `recheckChests() should wake waiting sleep immediately (took ${elapsed}ms)`,
        );
        assert.equal(waitBot.blockAt(vec(0, 64, 0)).name, 'stone_bricks');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('M1 & M6: caches per-step inventory counts and skips redundant lookAndSync when yaw/pitch are unchanged', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m1-m6-'));
    try {
        // 20-block cluster + 3-layer snow at same click point (identical yaw & pitch for extra clicks!)
        const blocks = [];
        for (let x = 0; x < 4; x++) {
            for (let z = 0; z < 5; z++) {
                blocks.push({ pos: [x, 0, z], state: 0 });
            }
        }
        blocks.push({ pos: [0, 1, 0], state: 1 });
        makeNbtFile(
            tmpDir,
            'perf.nbt',
            [4, 2, 5],
            [
                { Name: 'minecraft:oak_planks' },
                { Name: 'minecraft:snow', Properties: { layers: '4' } },
            ],
            blocks,
        );

        const world = makeFlatWorld(-5, 8, -5, 8, 63);
        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [
                { name: 'oak_planks', count: 32 },
                { name: 'snow', count: 8 },
            ],
        });

        let invItemsCalls = 0;
        const origItems = bot.inventory.items.bind(bot.inventory);
        bot.inventory.items = () => {
            invItemsCalls++;
            return origItems();
        };

        await bot.schematicBuilder.start(
            'Steve',
            'perf',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        assert.equal(bot.blockAt(vec(0, 65, 0)).name, 'snow');
        assert.equal(bot.blockAt(vec(0, 65, 0)).getProperties().layers, '4');
        // Without M1, 20 blocks would scan inventory >210 times in the selection loop alone; with M1 it stays linear (~80 total including equip/material checks).
        assert.ok(
            invItemsCalls < 130,
            `Expected linear inventory scans, got ${invItemsCalls}`,
        );
        // 20 planks + 4 snow passes = 24 placements; snow clicks 3 & 4 share identical clickPoint (yaw, pitch) as click 2 so they skip bot.look!
        assert.equal(bot.placements.length, 24);
        assert.equal(bot.look.mock.callCount(), 22);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('M2: toggles open state on trapdoors, computes standing rotation yaw & door hinge delta, and verifies extended properties', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m2-props-'));
    try {
        // Verify pure rotation yaw & door hinge delta math
        assert.ok(Math.abs(getStandingRotationYaw('oak_sign', '0') - 0) < 1e-6);
        assert.ok(
            Math.abs(getStandingRotationYaw('oak_sign', '4') + Math.PI / 2) <
                1e-6,
        );
        assert.ok(
            Math.abs(getStandingRotationYaw('skeleton_skull', '8') - 0) < 1e-6,
        );
        const leftDelta = getDoorHingeDelta('north', 'left');
        const rightDelta = getDoorHingeDelta('north', 'right');
        assert.deepEqual(
            { x: leftDelta.x, y: leftDelta.y, z: leftDelta.z },
            { x: 0.25, y: 1, z: 0.5 },
        );
        assert.deepEqual(
            { x: rightDelta.x, y: rightDelta.y, z: rightDelta.z },
            { x: 0.75, y: 1, z: 0.5 },
        );
        assert.equal(
            isBlockMatchingSchematic(
                {
                    name: 'spruce_trapdoor',
                    getProperties: () => ({ open: 'false' }),
                },
                { name: 'spruce_trapdoor', props: { open: 'true' } },
            ),
            false,
        );

        makeNbtFile(
            tmpDir,
            'openhatches.nbt',
            [1, 1, 1],
            [
                {
                    Name: 'minecraft:spruce_trapdoor',
                    Properties: { open: 'true' },
                },
            ],
            [{ pos: [0, 0, 0], state: 0 }],
        );

        const world = makeFlatWorld(-4, 4, -4, 4, 63);
        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [{ name: 'spruce_trapdoor', count: 2 }],
        });
        bot.activateBlock = mock.fn(async (blk) => {
            const cur = blk.getProperties().open === 'true';
            world.setBlock(blk.position, blk.name, {
                ...blk.getProperties(),
                open: cur ? 'false' : 'true',
            });
        });

        await bot.schematicBuilder.start(
            'Steve',
            'openhatches',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        assert.equal(bot.activateBlock.mock.callCount(), 1);
        assert.equal(
            bot.blockAt(vec(0, 64, 0)).getProperties().open,
            'true',
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('M3 & M7: asks blocking player to step aside, reports entity_blocked diagnostics, and preserves build-state.json on incomplete build', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m3-m7-'));
    const statePath = path.join(tmpDir, 'build-state.json');
    try {
        makeNbtFile(
            tmpDir,
            'twospots.nbt',
            [2, 1, 1],
            [{ Name: 'minecraft:cobblestone' }],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [1, 0, 0], state: 0 },
            ],
        );

        const world = makeFlatWorld(-5, 6, -5, 5, 63);
        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [{ name: 'cobblestone', count: 6 }],
            pluginOptions: {
                persistState: true,
                statePath,
                entityClearTimeoutMs: 60,
            },
        });

        // Player stands inside (0, 64, 0) initially, then steps aside when warned; immovable cow stands inside (1, 64, 0)!
        bot.entities[10] = {
            id: 10,
            type: 'player',
            username: 'Alex',
            position: vec(0.5, 64, 0.5),
            width: 0.6,
            height: 1.8,
        };
        bot.entities[11] = {
            id: 11,
            type: 'mob',
            name: 'cow',
            position: vec(1.5, 64, 0.5),
            width: 0.9,
            height: 1.4,
        };
        assert.equal(findBlockingEntitiesAtBlock(bot, vec(0, 64, 0)).length, 1);

        const origChat = bot.chat.bind(bot);
        bot.chat = (msg) => {
            origChat(msg);
            if (msg.includes('Please step aside from (0, 64, 0)')) {
                setTimeout(() => {
                    bot.entities[10].position = vec(-3.5, 64, -3.5);
                }, 10);
            }
        };

        await bot.schematicBuilder.start(
            'Steve',
            'twospots',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        // (0,64,0) succeeded after player stepped aside; (1,64,0) reported entity_blocked AND kept statePath!
        assert.equal(bot.blockAt(vec(0, 64, 0)).name, 'cobblestone');
        assert.equal(bot.blockAt(vec(1, 64, 0)).name, 'air');
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('Please step aside from (0, 64, 0)'),
            ),
        );
        assert.ok(
            bot.chatMessages.some(
                (m) =>
                    m.includes('Unfinished details:') &&
                    m.includes('entity_blocked x1'),
            ),
        );
        assert.equal(
            fs.existsSync(statePath),
            true,
            'State file must remain saved when mismatchedCount > 0 so build resume can finish',
        );

        // Once the cow walks away, `build resume` places the final block and deletes statePath!
        delete bot.entities[11];
        await bot.schematicBuilder.resume('Steve');
        assert.equal(bot.blockAt(vec(1, 64, 0)).name, 'cobblestone');
        assert.equal(fs.existsSync(statePath), false);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('M4 & M5: pulls temporary scaffold blocks from nearby chest when inventory has none and pauses autoEat during placement', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m4-m5-'));
    try {
        makeNbtFile(
            tmpDir,
            'highpillar.nbt',
            [1, 7, 1],
            [{ Name: 'minecraft:stone_bricks' }],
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

        const world = makeFlatWorld(-5, 5, -5, 5, 63);
        const chestPos = vec(-2, 64, 1);
        world.setBlock(chestPos, 'chest');
        const chests = new Map([
            [key(chestPos), [{ name: 'dirt', count: 16 }]],
        ]);

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            // Inventory ONLY has stone_bricks x7 + bread (0 scaffold blocks!)
            inventory: [
                { name: 'stone_bricks', count: 7 },
                { name: 'bread', count: 4 },
            ],
            chests,
            allowWalkAboveGround: false,
        });

        let disableCalls = 0;
        let enableCalls = 0;
        bot.autoEat = {
            enabled: true,
            isEating: false,
            disableAuto() {
                this.enabled = false;
                disableCalls++;
            },
            enableAuto() {
                this.enabled = true;
                enableCalls++;
            },
        };

        // Simulate external slot glitch swapping heldItem to bread during the very first bot.look!
        let hijackedOnce = false;
        const origLook = bot.look;
        bot.look = mock.fn(async (...args) => {
            assert.equal(
                bot.autoEat.enabled,
                false,
                'autoEat must be paused while looking/placing',
            );
            const res = await origLook(...args);
            if (!hijackedOnce) {
                hijackedOnce = true;
                bot.heldItem = bot.inventory
                    .items()
                    .find((it) => it.name === 'bread');
            }
            return res;
        });

        await bot.schematicBuilder.start(
            'Steve',
            'highpillar',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        for (let y = 64; y <= 70; y++) {
            assert.equal(bot.blockAt(vec(0, y, 0)).name, 'stone_bricks');
        }
        assert.ok(bot.openedChests.includes(key(chestPos)));
        assert.ok(disableCalls >= 7);
        assert.equal(disableCalls, enableCalls);
        assert.equal(bot.autoEat.enabled, true);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('M8, M10, M11, M12: respects allowOpenDoors=false, logs world bounds, blocks wrong-dimension resume, and loads unloaded chunks before placing', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m8-m12-'));
    const statePath = path.join(tmpDir, 'build-state.json');
    try {
        makeNbtFile(
            tmpDir,
            'chunkbox.nbt',
            [3, 2, 1],
            [{ Name: 'minecraft:oak_planks' }],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [2, 1, 0], state: 0 },
                { pos: [2, 0, 0], state: 0 },
            ],
        );

        const world = makeFlatWorld(-5, 16, -5, 5, 63);
        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [{ name: 'oak_planks', count: 6 }],
            pluginOptions: {
                allowOpenDoors: false,
                persistState: true,
                statePath,
            },
        });
        bot.game = { dimension: 'overworld' };

        // Simulate x >= 10 being in an unloaded chunk (`blockAt` returns null) until bot walks within 5 blocks of x=10!
        const origBlockAt = bot.blockAt.bind(bot);
        bot.blockAt = (pos) => {
            if (
                pos.x >= 10 &&
                Math.abs(bot.entity.position.x - pos.x) > 5
            ) {
                return null;
            }
            return origBlockAt(pos);
        };

        let capturedCanOpenDoors = null;
        const origSetMovements = bot.pathfinder.setMovements;
        bot.pathfinder.setMovements = mock.fn((m) => {
            if (m && typeof m === 'object' && 'canOpenDoors' in m) {
                capturedCanOpenDoors = m.canOpenDoors;
            }
            return origSetMovements(m);
        });

        await bot.schematicBuilder.start(
            'Steve',
            'chunkbox',
            { x: 9, y: 64, z: 0 },
            'north',
        );

        assert.equal(capturedCanOpenDoors, false);
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('at (9, 64, 0) -> (11, 65, 0) facing north.'),
            ),
        );
        assert.equal(bot.blockAt(vec(9, 64, 0)).name, 'oak_planks');
        assert.equal(bot.blockAt(vec(11, 64, 0)).name, 'oak_planks');
        assert.equal(bot.blockAt(vec(11, 65, 0)).name, 'oak_planks');

        // Verify wrong-dimension guard on resume()
        fs.writeFileSync(
            statePath,
            JSON.stringify({
                ref: 'chunkbox',
                name: 'chunkbox',
                origin: { x: 0, y: 64, z: 0 },
                direction: 'north',
                dimension: 'overworld',
            }),
            'utf8',
        );
        const { bot: netherBot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world: makeFlatWorld(-5, 5, -5, 5, 63),
            inventory: [{ name: 'oak_planks', count: 6 }],
            pluginOptions: {
                persistState: true,
                statePath,
            },
        });
        netherBot.game = { dimension: 'the_nether' };

        await netherBot.schematicBuilder.resume('Steve');
        assert.ok(
            netherBot.chatMessages.some((m) =>
                m.includes(
                    'Cannot resume "chunkbox": saved in overworld, currently in the_nether.',
                ),
            ),
        );
        assert.equal(netherBot.placements.length, 0);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('L1, L2, L6: validates preconditions via canStartBuild/canResume, writes atomic JSON without temp leftovers, and shares builderUtils/blockPlacement exports', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-l1-l2-l6-'));
    try {
        // L2: writeJsonAtomic writes formatted JSON and leaves no .tmp files
        const targetJson = path.join(tmpDir, 'nested', 'state.json');
        schematicBuilderModule.writeJsonAtomic(targetJson, { a: 1, b: 'ok' });
        schematicBuilderModule.writeJsonAtomic(targetJson, { a: 2, b: 'updated' });
        assert.deepEqual(JSON.parse(fs.readFileSync(targetJson, 'utf8')), {
            a: 2,
            b: 'updated',
        });
        const filesInNested = fs.readdirSync(path.dirname(targetJson));
        assert.deepEqual(filesInNested, ['state.json']);

        // L6: shared builderUtils and blockPlacement exports match plugin re-exports
        const builderUtils = require('../builder-bot/builderUtils');
        const blockPlacement = require('../builder-bot/blockPlacement');
        const lamppostModule = require('../builder-bot/lamppost');
        assert.equal(
            lamppostModule.shouldKeepBuilderItem,
            builderUtils.shouldKeepBuilderItem,
        );
        assert.equal(
            schematicBuilderModule.isBlockMatchingSchematic,
            blockPlacement.isBlockMatchingSchematic,
        );
        assert.equal(
            schematicBuilderModule.choosePlacementForSchematicBlock,
            blockPlacement.choosePlacementForSchematicBlock,
        );

        // L1: canStartBuild & canResume synchronous validation
        makeNbtFile(
            tmpDir,
            'valid.nbt',
            [1, 1, 1],
            [{ Name: 'minecraft:stone' }],
            [{ pos: [0, 0, 0], state: 0 }],
        );
        const { bot } = createSchematicTestBot({ schematicsDir: tmpDir });
        assert.equal(bot.schematicBuilder.canResume(), false);
        assert.equal(
            bot.schematicBuilder.canStartBuild('InvisibleUser', 'valid'),
            false,
        );
        addPlayer(bot, 'Steve', vec(0, 64, 0));
        assert.equal(
            bot.schematicBuilder.canStartBuild('Steve', 'nonexistent'),
            false,
        );
        assert.equal(
            bot.schematicBuilder.canStartBuild(
                'Steve',
                'http://example.com/house.nbt',
            ),
            false,
        );
        assert.equal(
            bot.schematicBuilder.canStartBuild('Steve', 'valid'),
            true,
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('L3, L4, L5: recovers active=false on early init error, aborts pending container open immediately via cancel Set, and collects cleared Phase-1 drops', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-l3-l5-'));
    try {
        makeNbtFile(
            tmpDir,
            'twoblock.nbt',
            [2, 1, 1],
            [
                { Name: 'minecraft:cobblestone' },
                { Name: 'minecraft:oak_planks' },
            ],
            [
                { pos: [0, 0, 0], state: 0 },
                { pos: [1, 0, 0], state: 1 },
            ],
        );

        // 1) L3: If applyBuildMovements throws right after active=true, finally guarantees active resets to false!
        const { bot: errBot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            inventory: [
                { name: 'cobblestone', count: 2 },
                { name: 'oak_planks', count: 2 },
            ],
        });
        errBot.pathfinder.setMovements = () => {
            throw new Error('Movements init failure');
        };
        await errBot.schematicBuilder.start(
            'Steve',
            'twoblock',
            { x: 0, y: 64, z: 0 },
            'north',
        );
        assert.equal(
            errBot.schematicBuilder.active,
            false,
            'active must never stay wedged true after an initialization throw',
        );

        // 2) L4: stop() flushes activeCancelCallbacks Set and aborts hanging openContainer immediately!
        const worldHang = makeFlatWorld(-5, 5, -5, 5, 63);
        const hangChest = vec(-2, 64, 1);
        worldHang.setBlock(hangChest, 'chest');
        const { bot: hangBot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world: worldHang,
            inventory: [],
            pluginOptions: {
                chestOpenTimeoutMs: 15_000,
                waitPollMs: 5000,
            },
        });
        let containerAttempted = false;
        hangBot.openContainer = mock.fn(() => {
            containerAttempted = true;
            return new Promise(() => {}); // Never resolves
        });

        const hangRun = hangBot.schematicBuilder.start(
            'Steve',
            'twoblock',
            { x: 0, y: 64, z: 0 },
            'north',
        );
        for (let i = 0; i < 40 && !containerAttempted; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(containerAttempted, true);

        const t0 = Date.now();
        hangBot.schematicBuilder.stop(true);
        await hangRun;
        const stopElapsed = Date.now() - t0;
        assert.ok(
            stopElapsed < 1000,
            `stop() should abort hanging openContainer immediately via cancel Set (took ${stopElapsed}ms)`,
        );
        assert.equal(hangBot.schematicBuilder.active, false);

        // 3) L5: Phase 1 clearing spawns dropped oak_planks item -> bot collects it after clearing and builds without asking player!
        const worldDrop = makeFlatWorld(-5, 6, -5, 6, 63);
        worldDrop.setBlock(vec(0, 64, 0), 'oak_planks'); // Foreign block dug in Phase 1 (schematic wants cobblestone at (0,64,0) and oak_planks at (1,64,0)!)
        const { bot: dropBot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world: worldDrop,
            // Bot starts with cobblestone + axe, 0 oak_planks!
            inventory: [
                { name: 'iron_axe', count: 1, stackSize: 1 },
                { name: 'cobblestone', count: 2 },
            ],
            pluginOptions: {
                collectClearedDrops: true,
            },
        });

        const dropPos = vec(0.5, 64, 1.5);
        const origDig = dropBot.dig;
        dropBot.dig = mock.fn(async (blk) => {
            const dugName = blk.name;
            await origDig(blk);
            if (dugName === 'oak_planks') {
                dropBot.entities[77] = {
                    id: 77,
                    name: 'item',
                    position: dropPos,
                    isValid: true,
                };
            }
        });
        const origGoto = dropBot.pathfinder.goto;
        dropBot.pathfinder.goto = mock.fn(async (goal) => {
            await origGoto(goal);
            if (
                dropBot.entities[77] &&
                dropBot.entity.position.distanceTo(dropPos) <= 1.5
            ) {
                dropBot.inventory.addItem('oak_planks', 1);
                delete dropBot.entities[77];
            }
        });

        await dropBot.schematicBuilder.start(
            'Steve',
            'twoblock',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        assert.equal(dropBot.blockAt(vec(0, 64, 0)).name, 'cobblestone');
        assert.equal(dropBot.blockAt(vec(1, 64, 0)).name, 'oak_planks');
        assert.equal(
            dropBot.chatMessages.some((m) => m.startsWith('Need ')),
            false,
            'Picked up cleared oak_planks drop automatically so never needed to ask player',
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

function installRealisticDropLimitAndGravity(
    bot,
    world,
    { maxDropDown = 4, refundDugScaffolds = true } = {},
) {
    function highestFloorTopAt(x, z, maxY) {
        for (let y = maxY; y >= 0; y--) {
            const blk = world.blocks.get(key(vec(x, y, z)));
            if (blk && blk.boundingBox === 'block') {
                return y + 1;
            }
        }
        return 64;
    }

    const origDig = bot.dig;
    bot.dig = mock.fn(async (block) => {
        const dugName = block.name;
        await origDig(block);
        if (refundDugScaffolds && dugName === 'dirt') {
            bot.inventory.addItem('dirt', 1);
        }
        const bx = Math.floor(bot.entity.position.x);
        const bz = Math.floor(bot.entity.position.z);
        const curFeetY = Math.floor(bot.entity.position.y + 0.05);
        const nextTop = highestFloorTopAt(bx, bz, curFeetY - 1);
        if (nextTop < bot.entity.position.y) {
            bot.entity.position = vec(
                bot.entity.position.x,
                nextTop,
                bot.entity.position.z,
            );
            bot.entity.onGround = true;
            bot.emit('physicsTick');
        }
    });

    bot.pathfinder.goto = mock.fn(async (goal) => {
        if (!goal || typeof goal.x !== 'number') return;
        const curY = bot.entity.position.y;
        const isExactBlockGoal = goal.range === undefined;

        let destY;
        if (isExactBlockGoal) {
            const support = world.blocks.get(
                key(vec(goal.x, goal.y - 1, goal.z)),
            );
            if (!support || support.boundingBox !== 'block') {
                throw new Error('No solid floor at GoalBlock');
            }
            if (goal.y - curY > 1.2 || curY - goal.y > maxDropDown) {
                throw new Error(
                    `No path to GoalBlock (${curY} -> ${goal.y}, maxDropDown=${maxDropDown})`,
                );
            }
            destY = goal.y;
        } else {
            const groundNearGoal = highestFloorTopAt(
                Math.floor(goal.x),
                Math.floor(goal.z),
                Math.floor(goal.y),
            );
            if (curY - groundNearGoal > maxDropDown) {
                throw new Error(
                    `No path to GoalNear (${curY} -> ${groundNearGoal}, maxDropDown=${maxDropDown})`,
                );
            }
            if (goal.y > curY + 1) {
                // Target is higher than current standing height: walk closer on current ground level (<=64).
                if (curY > 64 + maxDropDown) {
                    throw new Error(
                        `No path to lower ground (${curY} -> 64, maxDropDown=${maxDropDown})`,
                    );
                }
                destY = Math.min(curY, 64);
            } else {
                destY = Math.min(groundNearGoal, 64);
            }
        }

        bot.entity.position = vec(goal.x + 0.5, destY, goal.z + 0.5);
        bot.entity.onGround = true;
        bot.emit('physicsTick');
    });
}

test('descends tall scaffold pillar (> maxDropDown=4) to restock from ground chest, climbs back up, and finishes build', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-descend-pillar-'));
    try {
        // 10-block tall tower (y=64..73); bottom 8 blocks built, bot perched at y=70 on a 6-block dirt scaffold pillar.
        const towerBlocks = [];
        for (let y = 0; y < 10; y++) {
            towerBlocks.push({ pos: [0, y, 0], state: 0 });
        }
        makeNbtFile(
            tmpDir,
            'talltower.nbt',
            [1, 10, 1],
            [{ Name: 'minecraft:smooth_stone' }],
            towerBlocks,
        );

        const statePath = path.join(tmpDir, 'build-state.json');
        const savedScaffolds = [];
        const world = makeFlatWorld(-6, 6, -6, 6, 63);
        for (let y = 64; y <= 71; y++) {
            world.setBlock(vec(0, y, 0), 'smooth_stone');
        }
        for (let y = 64; y <= 69; y++) {
            world.setBlock(vec(1, y, 0), 'dirt');
            savedScaffolds.push({ x: 1, y, z: 0 });
        }
        fs.writeFileSync(
            statePath,
            JSON.stringify({
                ref: 'talltower',
                name: 'talltower',
                origin: { x: 0, y: 64, z: 0 },
                direction: 'north',
                scaffolds: savedScaffolds,
            }),
            'utf8',
        );

        const chestPos = vec(-4, 64, 3);
        world.setBlock(chestPos, 'chest');
        const chests = new Map([
            [key(chestPos), [{ name: 'smooth_stone', count: 10 }]],
        ]);

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            // 0 smooth_stone in inventory -> must descend 6-block dirt pillar to ground chest!
            inventory: [{ name: 'dirt', count: 6 }],
            chests,
            allowWalkAboveGround: true,
            pluginOptions: { persistState: true, statePath },
        });
        bot.entity.position = vec(1.5, 70, 0.5);
        installRealisticDropLimitAndGravity(bot, world, { maxDropDown: 4 });

        await bot.schematicBuilder.resume('Steve');

        for (let y = 64; y <= 73; y++) {
            assert.equal(
                bot.blockAt(vec(0, y, 0)).name,
                'smooth_stone',
                `Expected smooth_stone at y=${y}`,
            );
        }
        assert.ok(
            bot.openedChests.includes(key(chestPos)),
            'Bot must descend scaffold pillar and open ground chest',
        );
        assert.equal(
            bot.chatMessages.some((m) => m.startsWith('Need smooth_stone')),
            false,
            'Must not ask player when ground chest has smooth_stone after descending',
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('descends from high schematic roof via side-step scaffold brackets without breaking schematic blocks', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-descend-roof-'));
    try {
        // Pre-built 7-block tall 2x2 platform (y=64..70), missing 1 block on top (0, 7, 0 -> y=71).
        const blocks = [];
        for (let y = 0; y < 7; y++) {
            for (let x = 0; x < 2; x++) {
                for (let z = 0; z < 2; z++) {
                    blocks.push({ pos: [x, y, z], state: 0 });
                }
            }
        }
        blocks.push({ pos: [0, 7, 0], state: 0 });
        makeNbtFile(
            tmpDir,
            'rooftop.nbt',
            [2, 8, 2],
            [{ Name: 'minecraft:smooth_stone' }],
            blocks,
        );

        const world = makeFlatWorld(-6, 6, -6, 6, 63);
        for (let y = 64; y <= 70; y++) {
            for (let x = 0; x < 2; x++) {
                for (let z = 0; z < 2; z++) {
                    world.setBlock(vec(x, y, z), 'smooth_stone');
                }
            }
        }
        const chestPos = vec(-4, 64, -3);
        world.setBlock(chestPos, 'chest');
        const chests = new Map([
            [key(chestPos), [{ name: 'smooth_stone', count: 4 }]],
        ]);

        // Start bot stranded directly ON TOP of the 7-block schematic roof (y=71) with 0 smooth_stone and only 2 dirt!
        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [{ name: 'dirt', count: 2 }],
            chests,
            allowWalkAboveGround: true,
        });
        bot.entity.position = vec(0.5, 71, 0.5);
        installRealisticDropLimitAndGravity(bot, world, { maxDropDown: 4 });

        await bot.schematicBuilder.start(
            'Steve',
            'rooftop',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        assert.equal(bot.blockAt(vec(0, 71, 0)).name, 'smooth_stone');
        // No smooth_stone schematic block was ever broken to descend!
        assert.equal(
            bot.dug.some((d) => d.name === 'smooth_stone'),
            false,
            'Must not break schematic blocks when descending via side-step brackets',
        );
        assert.ok(bot.openedChests.includes(key(chestPos)));
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('descends to ground level before entering waiting state when chests are empty so dropped items can be collected', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-descend-wait-'));
    try {
        const towerBlocks = [];
        for (let y = 0; y < 9; y++) {
            towerBlocks.push({ pos: [0, y, 0], state: 0 });
        }
        makeNbtFile(
            tmpDir,
            'waittower.nbt',
            [1, 9, 1],
            [{ Name: 'minecraft:smooth_stone' }],
            towerBlocks,
        );

        const world = makeFlatWorld(-6, 6, -6, 6, 63);
        const chestPos = vec(-3, 64, 2);
        world.setBlock(chestPos, 'chest');
        const chests = new Map([[key(chestPos), []]]);

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: [
                { name: 'smooth_stone', count: 8 },
                { name: 'dirt', count: 10 },
            ],
            chests,
            allowWalkAboveGround: true,
            pluginOptions: { waitPollMs: 15 },
        });
        installRealisticDropLimitAndGravity(bot, world, { maxDropDown: 4 });

        const origGoto = bot.pathfinder.goto;
        const dropPos = vec(-1.5, 64, 1.5);
        bot.pathfinder.goto = mock.fn(async (goal) => {
            await origGoto(goal);
            if (
                bot.entities[501] &&
                bot.entity.position.distanceTo(dropPos) <= 1.5
            ) {
                bot.inventory.addItem('smooth_stone', 4);
                delete bot.entities[501];
            }
        });

        const buildPromise = bot.schematicBuilder.start(
            'Steve',
            'waittower',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        for (let i = 0; i < 60 && bot.schematicBuilder.state !== 'waiting'; i++) {
            await new Promise((r) => setTimeout(r, 15));
        }

        assert.equal(bot.schematicBuilder.state, 'waiting');
        assert.ok(
            bot.entity.position.y <= 67,
            `Expected bot to descend near ground (<=67) before waiting, got y=${bot.entity.position.y}`,
        );

        // Player drops smooth_stone on ground level -> bot walks to it, picks it up, climbs back up, and finishes!
        bot.entities[501] = {
            id: 501,
            name: 'item',
            position: dropPos,
            isValid: true,
        };

        await buildPromise;

        for (let y = 64; y <= 72; y++) {
            assert.equal(bot.blockAt(vec(0, y, 0)).name, 'smooth_stone');
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('reserves 1 slot for scaffolds and pulls spare scaffold blocks during bulk priority withdrawal on tall builds', async () => {
    const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'sb-scaffold-reserve-'),
    );
    try {
        const towerBlocks = [];
        for (let y = 0; y < 7; y++) {
            towerBlocks.push({ pos: [0, y, 0], state: 0 });
        }
        makeNbtFile(
            tmpDir,
            'reservetower.nbt',
            [1, 7, 1],
            [{ Name: 'minecraft:smooth_stone' }],
            towerBlocks,
        );

        const world = makeFlatWorld(-5, 5, -5, 5, 63);
        const chestPos = vec(-2, 64, 1);
        world.setBlock(chestPos, 'chest');
        // Chest has more than 2 stacks of smooth_stone PLUS dirt for scaffolding.
        const chests = new Map([
            [
                key(chestPos),
                [
                    { name: 'smooth_stone', count: 64 },
                    { name: 'smooth_stone', count: 64 },
                    { name: 'dirt', count: 16 },
                ],
            ],
        ]);

        // Fill 34 of 36 slots with protected food (bread), leaving ONLY 2 free slots and 0 dirt!
        const inv = Array.from({ length: 34 }, () => ({
            name: 'bread',
            count: 64,
        }));

        const { bot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world,
            inventory: inv,
            chests,
            allowWalkAboveGround: false,
        });
        assert.equal(bot.inventory.emptySlotCount(), 2);

        // Make schematic need > 64 smooth_stone? Here 7 is < 64, so also add 60 extra columns at y=0 to demand 67 smooth_stone (> 1 stack)!
        const bigBlocks = [...towerBlocks];
        for (let x = 1; x <= 6; x++) {
            for (let z = 0; z < 10; z++) {
                bigBlocks.push({ pos: [x, 0, z], state: 0 });
            }
        }
        makeNbtFile(
            tmpDir,
            'reservetower.nbt',
            [7, 7, 10],
            [{ Name: 'minecraft:smooth_stone' }],
            bigBlocks,
        );
        const bigWorld = makeFlatWorld(-5, 12, -5, 14, 63);
        bigWorld.setBlock(chestPos, 'chest');
        const { bot: bigBot } = createSchematicTestBot({
            schematicsDir: tmpDir,
            world: bigWorld,
            inventory: inv,
            chests,
            allowWalkAboveGround: false,
        });

        await bigBot.schematicBuilder.start(
            'Steve',
            'reservetower',
            { x: 0, y: 64, z: 0 },
            'north',
        );

        for (let y = 64; y <= 70; y++) {
            assert.equal(
                bigBot.blockAt(vec(0, y, 0)).name,
                'smooth_stone',
                `Expected smooth_stone at y=${y}`,
            );
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
