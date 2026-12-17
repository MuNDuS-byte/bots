'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
    vec,
    key,
    installPathfinderMock,
    flush,
    deferred,
} = require('./helpers');

installPathfinderMock();
const farmingModule = require('../farmer-bot/farming');
const {
    createFarmingPlugin,
    pickBestHoe,
    inferNeighborCrop,
    isTrampledFarmlandCandidate,
    NO_HOE_MESSAGE,
} = farmingModule;

const ITEM_IDS = {
    netherite_hoe: 941,
    diamond_hoe: 940,
    iron_hoe: 939,
    wooden_hoe: 938,
    shears: 1105,
    wheat: 952,
    wheat_seeds: 951,
    carrot: 1227,
    potato: 1228,
    poisonous_potato: 1230,
    beetroot: 1287,
    beetroot_seeds: 1288,
    nether_wart: 1119,
    melon_seeds: 1109,
    white_wool: 213,
    bread: 950,
};

const BLOCK_IDS = {
    air: 0,
    farmland: 207,
    soul_sand: 285,
    dirt: 10,
    stone: 1,
    wheat: 206,
    carrots: 439,
    potatoes: 440,
    beetroots: 663,
    nether_wart: 383,
    chest: 200,
    trapped_chest: 468,
};

const SEED_TO_CROP_BLOCK = {
    wheat_seeds: 'wheat',
    carrot: 'carrots',
    potato: 'potatoes',
    beetroot_seeds: 'beetroots',
    nether_wart: 'nether_wart',
};

function createTestWorld() {
    const map = new Map();

    return {
        set(pos, name, props = {}) {
            const p = pos.floored();
            map.set(key(p), { name, props: { ...props } });
        },
        get(pos) {
            return map.get(key(pos.floored())) || { name: 'air', props: {} };
        },
        blockAt(pos) {
            const p = pos.floored();
            const entry = map.get(key(p)) || { name: 'air', props: {} };
            const isSolid = [
                'farmland',
                'soul_sand',
                'dirt',
                'stone',
                'chest',
                'trapped_chest',
            ].includes(entry.name);
            return {
                id: BLOCK_IDS[entry.name] ?? 999,
                type: BLOCK_IDS[entry.name] ?? 999,
                name: entry.name,
                position: p,
                boundingBox: isSolid ? 'block' : 'empty',
                diggable: entry.name !== 'air',
                metadata:
                    entry.props.age !== undefined
                        ? Number(entry.props.age)
                        : 0,
                getProperties: () => ({ ...entry.props }),
            };
        },
        findBlocks({
            matching,
            useExtraInfo = false,
            point,
            maxDistance = 16,
            count = 64,
        }) {
            const center = point.floored();
            const matchFn =
                typeof matching === 'function'
                    ? matching
                    : Array.isArray(matching)
                      ? (b) => matching.includes(b.id)
                      : (b) => b.id === matching;
            const extraFn =
                typeof useExtraInfo === 'function' ? useExtraInfo : null;

            const found = [];
            for (const [k] of map.entries()) {
                const [x, y, z] = k.split(',').map(Number);
                const p = vec(x, y, z);
                if (p.distanceTo(center) > maxDistance) continue;
                const b = this.blockAt(p);
                if (!matchFn(b)) continue;
                if (extraFn && !extraFn(b)) continue;
                found.push(p);
            }
            found.sort((a, b) => a.distanceTo(center) - b.distanceTo(center));
            return found.slice(0, count);
        },
    };
}

function createFarmerTestBot({
    world,
    homeFilePath = null,
    dimension = 'overworld',
    idlePollMs = 40,
    idleHomeReturnPolls = 3,
    idleHomeReturnDistance = 48,
    openTimeoutMs = 100,
    stallTimeoutMs = 200,
} = {}) {
    const bot = new EventEmitter();
    const invSlots = new Array(45).fill(null);

    function syncItemSlots() {
        for (let i = 0; i < invSlots.length; i++) {
            if (invSlots[i]) invSlots[i].slot = i;
        }
    }

    Object.assign(bot, {
        username: 'farmer',
        isSleeping: false,
        chatMessages: [],
        dugPositions: [],
        placedPositions: [],
        tilledPositions: [],
        activatedEntities: [],
        clickCalls: [],
        currentWindow: null,
        heldItem: null,
        game: dimension === undefined ? {} : { dimension },
        entity: { position: vec(0, 64, 0) },
        entities: {},
        registry: {
            blocksByName: Object.fromEntries(
                Object.entries(BLOCK_IDS).map(([name, id]) => [name, { id, name }]),
            ),
            entitiesByName: {
                cow: { metadataKeys: [...Array(16).fill('x'), 'baby', 'variant'] },
                sheep: { metadataKeys: [...Array(16).fill('x'), 'baby', 'wool'] },
                pig: {
                    metadataKeys: [
                        ...Array(16).fill('x'),
                        'baby',
                        'boost_time',
                        'variant',
                    ],
                },
                chicken: {
                    metadataKeys: [...Array(16).fill('x'), 'baby', 'variant'],
                },
            },
            foodsByName: {
                bread: {},
                carrot: {},
                potato: {},
                beetroot: {},
                poisonous_potato: {},
            },
        },
        inventory: {
            slots: invSlots,
            items() {
                syncItemSlots();
                return invSlots.slice(9, 45).filter(Boolean);
            },
            emptySlotCount() {
                let empty = 0;
                for (let i = 9; i < 45; i++) {
                    if (!invSlots[i]) empty++;
                }
                return empty;
            },
        },
        addItem(name, count, preferredSlot = null) {
            const stackSize = name === 'shears' || name.endsWith('_hoe') ? 1 : 64;
            let rem = count;
            if (preferredSlot !== null && !invSlots[preferredSlot]) {
                const put = Math.min(rem, stackSize);
                invSlots[preferredSlot] = {
                    name,
                    type: ITEM_IDS[name] ?? 500,
                    metadata: 0,
                    count: put,
                    stackSize,
                    slot: preferredSlot,
                };
                rem -= put;
            }
            for (let i = 9; i < 45 && rem > 0; i++) {
                const cur = invSlots[i];
                if (cur && cur.name === name && cur.count < stackSize) {
                    const add = Math.min(rem, stackSize - cur.count);
                    cur.count += add;
                    rem -= add;
                }
            }
            for (let i = 9; i < 45 && rem > 0; i++) {
                if (!invSlots[i]) {
                    const put = Math.min(rem, stackSize);
                    invSlots[i] = {
                        name,
                        type: ITEM_IDS[name] ?? 500,
                        metadata: 0,
                        count: put,
                        stackSize,
                        slot: i,
                    };
                    rem -= put;
                }
            }
            return rem === 0;
        },
        consumeOneItem(name) {
            for (let i = 9; i < 45; i++) {
                const it = invSlots[i];
                if (it && it.name === name && it.count > 0) {
                    it.count -= 1;
                    if (it.count === 0) invSlots[i] = null;
                    return true;
                }
            }
            return false;
        },
        countItem(name) {
            return bot.inventory
                .items()
                .filter((i) => i.name === name)
                .reduce((s, i) => s + i.count, 0);
        },
        chat(msg) {
            bot.chatMessages.push(msg);
        },
        pathfinder: {
            movements: 'initial-movements',
            thinkTimeout: 5000,
            goal: null,
            goals: [],
            setMovements(m) {
                this.movements = m;
            },
            setGoal(g) {
                this.goal = g;
                this.goals.push(g);
            },
            isMoving: () => false,
            goto: async (goal) => {
                if (bot.onGoto) return bot.onGoto(goal);
                if (goal.entity) {
                    const ep = goal.entity.position;
                    bot.entity.position = vec(ep.x, ep.y, ep.z);
                    if (bot.onReachDrop) bot.onReachDrop(goal.entity);
                } else {
                    bot.entity.position = vec(goal.x, goal.y, goal.z);
                }
            },
        },
        blockAt: (pos) => world.blockAt(pos),
        findBlocks: (opts) => world.findBlocks(opts),
        canDigBlock: (block) =>
            Boolean(
                block &&
                    block.diggable &&
                    block.position.distanceTo(bot.entity.position) <= 5,
            ),
        stopDigging() {},
        clearControlStates() {},
        waitForTicks: async () => {},
        equip: async (item) => {
            bot.heldItem = item;
        },
        dig: async (block) => {
            if (bot.onDig) await bot.onDig(block);
            bot.dugPositions.push(block.position.toArray());
            world.set(block.position, 'air');
        },
        placeBlock: async (soilBlock, faceVec) => {
            const targetPos = soilBlock.position.offset(
                faceVec.x,
                faceVec.y,
                faceVec.z,
            );
            const cropBlockName = SEED_TO_CROP_BLOCK[bot.heldItem?.name];
            if (!cropBlockName) throw new Error('Invalid seed in hand');
            bot.consumeOneItem(bot.heldItem.name);
            world.set(targetPos, cropBlockName, { age: '0' });
            bot.placedPositions.push([cropBlockName, ...targetPos.toArray()]);
        },
        activateBlock: async (block) => {
            if (!bot.heldItem?.name?.endsWith('_hoe')) {
                throw new Error('Must hold hoe to till dirt');
            }
            if (world.get(block.position).name === 'dirt') {
                world.set(block.position, 'farmland');
                bot.tilledPositions.push(block.position.toArray());
            }
        },
        activateEntity: async (entity) => {
            bot.activatedEntities.push(entity.id);
            if (bot.onActivateEntity) await bot.onActivateEntity(entity);
        },
        nearestEntity(predicate) {
            let best = null;
            let bestDist = Infinity;
            for (const ent of Object.values(bot.entities)) {
                if (!predicate(ent)) continue;
                const d = ent.position.distanceTo(bot.entity.position);
                if (d < bestDist) {
                    best = ent;
                    bestDist = d;
                }
            }
            return best;
        },
        clickWindow: async (slot, mouseButton, mode) => {
            bot.clickCalls.push([slot, mouseButton, mode]);
            if (bot.onClickWindow) {
                return bot.onClickWindow(slot, mouseButton, mode);
            }
            const win = bot.currentWindow;
            if (!win || !win.selectedItem) return;
            const cur = win.selectedItem;
            const target = win.slots[slot];
            if (!target) {
                win.slots[slot] = { ...cur, slot };
                if (slot >= win.inventoryStart && slot < win.inventoryEnd) {
                    const pSlot = slot - win.inventoryStart + 9;
                    invSlots[pSlot] = { ...cur, slot: pSlot };
                }
                win.selectedItem = null;
            } else if (target.type === cur.type) {
                const max = cur.stackSize || 64;
                const space = max - target.count;
                const move = Math.min(space, cur.count);
                target.count += move;
                cur.count -= move;
                if (slot >= win.inventoryStart && slot < win.inventoryEnd) {
                    const pSlot = slot - win.inventoryStart + 9;
                    if (invSlots[pSlot]) invSlots[pSlot].count = target.count;
                }
                if (cur.count <= 0) win.selectedItem = null;
            }
        },
    });

    const plugin = createFarmingPlugin({
        homeFilePath,
        idlePollMs,
        idleHomeReturnPolls,
        idleHomeReturnDistance,
        openTimeoutMs,
        stallTimeoutMs,
    });
    plugin(bot);
    return bot;
}

function attachChestStorage(bot, chestStorages) {
    bot.openContainer = async (chestBlock) => {
        const k = key(chestBlock.position);
        const containerSlots =
            chestStorages.get(k) || new Array(27).fill(null);
        chestStorages.set(k, containerSlots);

        const win = new EventEmitter();
        win.id = 1;
        win.inventoryStart = containerSlots.length;
        win.inventoryEnd = containerSlots.length + 36;
        win.selectedItem = null;
        win.closeCalls = 0;

        function rebuildWindowSlots() {
            win.slots = [
                ...containerSlots,
                ...bot.inventory.slots.slice(9, 45).map((it, idx) =>
                    it ? { ...it, slot: win.inventoryStart + idx } : null,
                ),
            ];
        }
        rebuildWindowSlots();

        win.deposit = async (itemType, _meta, count) => {
            let rem = count;
            for (let i = 9; i < 45 && rem > 0; i++) {
                const invIt = bot.inventory.slots[i];
                if (!invIt || invIt.type !== itemType) continue;

                const take = Math.min(rem, invIt.count);
                let toPlace = take;

                // Place into partial stacks then empty slots in container
                for (let c = 0; c < containerSlots.length && toPlace > 0; c++) {
                    const cs = containerSlots[c];
                    if (
                        cs &&
                        cs.type === itemType &&
                        cs.count < (invIt.stackSize || 64)
                    ) {
                        const add = Math.min(
                            toPlace,
                            (invIt.stackSize || 64) - cs.count,
                        );
                        cs.count += add;
                        toPlace -= add;
                    }
                }
                for (let c = 0; c < containerSlots.length && toPlace > 0; c++) {
                    if (!containerSlots[c]) {
                        const put = Math.min(toPlace, invIt.stackSize || 64);
                        containerSlots[c] = {
                            name: invIt.name,
                            type: itemType,
                            metadata: 0,
                            count: put,
                            stackSize: invIt.stackSize || 64,
                        };
                        toPlace -= put;
                    }
                }

                const placed = take - toPlace;
                invIt.count -= placed;
                if (invIt.count === 0) bot.inventory.slots[i] = null;
                rem -= placed;
                if (toPlace > 0) {
                    rebuildWindowSlots();
                    throw new Error('destination full');
                }
            }
            rebuildWindowSlots();
        };

        win.close = async () => {
            win.closeCalls++;
            bot.currentWindow = null;
            bot.emit('windowClose', win);
        };

        bot.currentWindow = win;
        return win;
    };
}

let tmpDir;
beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farmer-bot-test-'));
});
afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('sethome persists coordinates to home.json, survives corrupted/missing files, and enforces guards', () => {
    const world = createTestWorld();
    const homeFile = path.join(tmpDir, 'home.json');

    // 1. Missing home.json -> home not set
    const bot1 = createFarmerTestBot({ world, homeFilePath: homeFile });
    assert.equal(bot1.farming.hasHome(), false);

    // Refuses when dimension is unknown
    bot1.game.dimension = undefined;
    assert.equal(bot1.farming.setHome(), false);
    assert.deepEqual(bot1.chatMessages, [
        'Cannot set home: current dimension is unknown.',
    ]);

    // Refuses when moving / active goal
    bot1.chatMessages.length = 0;
    bot1.game.dimension = 'minecraft:overworld';
    bot1.pathfinder.setGoal({ x: 5, y: 64, z: 5 });
    assert.equal(bot1.farming.setHome(), false);
    assert.deepEqual(bot1.chatMessages, [
        'Cannot set home while moving. Stop current movement first.',
    ]);
    bot1.pathfinder.setGoal(null);

    // Valid sethome saves normalized dimension & floored coords
    bot1.chatMessages.length = 0;
    bot1.entity.position = vec(12.8, 64.2, -7.1);
    assert.equal(bot1.farming.setHome(), true);
    assert.deepEqual(bot1.farming.getHome(), {
        x: 12,
        y: 64,
        z: -8,
        dimension: 'overworld',
    });
    assert.deepEqual(bot1.chatMessages, ['Home set to (12, 64, -8).']);

    // 2. Reloads across bot restarts
    const bot2 = createFarmerTestBot({ world, homeFilePath: homeFile });
    assert.equal(bot2.farming.hasHome(), true);
    assert.deepEqual(bot2.farming.getHome(), {
        x: 12,
        y: 64,
        z: -8,
        dimension: 'overworld',
    });

    // 3. Corrupted JSON does not crash and resets home to null
    fs.writeFileSync(homeFile, '{bad json', 'utf8');
    const bot3 = createFarmerTestBot({ world, homeFilePath: homeFile });
    assert.equal(bot3.farming.hasHome(), false);
});

test('strictly blocks returning home and farming when dimension is unknown or mismatches saved home', async () => {
    const world = createTestWorld();
    const homeFile = path.join(tmpDir, 'home.json');
    const bot = createFarmerTestBot({
        world,
        homeFilePath: homeFile,
        dimension: 'overworld',
    });
    bot.farming.setHome();
    bot.chatMessages.length = 0;

    // Unknown dimension -> never falls back to overworld
    bot.game.dimension = null;
    await bot.farming.deposit();
    await bot.farming.startFarm();
    assert.deepEqual(bot.chatMessages, [
        'Cannot return home or deposit: current dimension is unknown.',
        'Cannot return home or deposit: current dimension is unknown.',
    ]);

    // Different dimension -> clear mismatch message
    bot.chatMessages.length = 0;
    bot.game.dimension = 'the_nether';
    await bot.farming.harvest();
    assert.deepEqual(bot.chatMessages, [
        'Home is in overworld, but I am in the_nether.',
    ]);
});

test('farm harvests only mature crops (including nether_wart), collects drops, replants, polls when idle, and stops cleanly', async () => {
    const world = createTestWorld();
    const bot = createFarmerTestBot({ world, idlePollMs: 30 });
    bot.farming.setHome();
    bot.chatMessages.length = 0;

    // Soils & crops: mature wheat ('7'), immature wheat ('4'), mature nether_wart ('3'), mature beetroot ('3') without seeds
    world.set(vec(2, 63, 0), 'farmland');
    world.set(vec(2, 64, 0), 'wheat', { age: '7' });

    world.set(vec(3, 63, 0), 'farmland');
    world.set(vec(3, 64, 0), 'wheat', { age: '4' }); // immature -> must NOT break

    world.set(vec(4, 63, 0), 'soul_sand');
    world.set(vec(4, 64, 0), 'nether_wart', { age: '3' });

    world.set(vec(5, 63, 0), 'farmland');
    world.set(vec(5, 64, 0), 'beetroots', { age: '3' }); // no beetroot_seeds -> harvest & skip replant

    bot.addItem('wheat_seeds', 2);
    bot.addItem('nether_wart', 2);

    // Spawn drop when digging wheat
    bot.onDig = async (block) => {
        if (block.name === 'wheat') {
            bot.entities[101] = {
                id: 101,
                name: 'item',
                position: vec(2.2, 64, 0.2),
                getDroppedItem: () => ({ name: 'wheat', count: 1 }),
            };
        }
    };
    bot.onReachDrop = (dropEnt) => {
        delete bot.entities[dropEnt.id];
        bot.addItem('wheat', 1);
    };

    const farmPromise = bot.farming.startFarm();

    // Wait enough for initial pass + 1 idle poll cycle
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(bot.farming.active, true);

    // Verify immature crop untouched, mature crops harvested, wheat & nether_wart replanted, beetroot left air
    assert.equal(world.get(vec(3, 64, 0)).name, 'wheat');
    assert.equal(world.get(vec(3, 64, 0)).props.age, '4');
    assert.equal(world.get(vec(2, 64, 0)).name, 'wheat');
    assert.equal(world.get(vec(2, 64, 0)).props.age, '0');
    assert.equal(world.get(vec(4, 64, 0)).name, 'nether_wart');
    assert.equal(world.get(vec(4, 64, 0)).props.age, '0');
    assert.equal(world.get(vec(5, 64, 0)).name, 'air');
    assert.equal(bot.countItem('wheat'), 1);

    // Mature the crop at (3, 64, 0) while farm is polling -> bot picks it up automatically!
    world.set(vec(3, 64, 0), 'wheat', { age: '7' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(world.get(vec(3, 64, 0)).props.age, '0');

    // stop farm cancels idle wait immediately
    await bot.farming.stop(true);
    await farmPromise;
    assert.equal(bot.farming.active, false);
    assert.equal(bot.pathfinder.movements, 'initial-movements');
    assert.equal(bot.chatMessages.at(-1), 'Stopped farming.');
});

test('harvest [radius] harvests mature crops within radius without replanting', async () => {
    const world = createTestWorld();
    const bot = createFarmerTestBot({ world });
    bot.farming.setHome();
    bot.chatMessages.length = 0;

    world.set(vec(3, 63, 0), 'farmland');
    world.set(vec(3, 64, 0), 'carrots', { age: '7' });

    world.set(vec(15, 63, 0), 'farmland');
    world.set(vec(15, 64, 0), 'potatoes', { age: '7' }); // outside radius 5

    bot.addItem('carrot', 5);
    await bot.farming.harvest(5);

    assert.equal(world.get(vec(3, 64, 0)).name, 'air'); // not replanted!
    assert.equal(world.get(vec(15, 64, 0)).name, 'potatoes'); // untouched
    assert.equal(bot.countItem('carrot'), 5);
    assert.deepEqual(bot.chatMessages, [
        'Finished harvesting (1 crops harvested).',
    ]);
});

test('plant uses wheat -> carrot -> potato -> beetroot priority and plants only on empty farmland', async () => {
    const world = createTestWorld();
    const bot = createFarmerTestBot({ world });
    bot.farming.setHome();
    bot.chatMessages.length = 0;

    world.set(vec(1, 63, 0), 'farmland');
    world.set(vec(2, 63, 0), 'farmland');
    world.set(vec(3, 63, 0), 'farmland');
    world.set(vec(4, 63, 0), 'dirt'); // must ignore non-farmland
    world.set(vec(5, 63, 0), 'farmland');
    world.set(vec(5, 64, 0), 'wheat', { age: '2' }); // occupied farmland -> ignore

    bot.addItem('wheat_seeds', 1);
    bot.addItem('potato', 1);
    bot.addItem('beetroot_seeds', 1);

    await bot.farming.plant(null);

    assert.equal(world.get(vec(1, 64, 0)).name, 'wheat');
    assert.equal(world.get(vec(2, 64, 0)).name, 'potatoes');
    assert.equal(world.get(vec(3, 64, 0)).name, 'beetroots');
    assert.equal(world.get(vec(4, 64, 0)).name, 'air');
    assert.deepEqual(bot.chatMessages, ['Finished planting (3 planted).']);
});

test('breed works without home, checks MC 1.21.11 baby metadata[16], feeds only pairs, and tracks cooldown', async () => {
    const world = createTestWorld();
    const bot = createFarmerTestBot({ world });
    assert.equal(bot.farming.hasHome(), false);

    // 3 adult cows + 1 baby cow + 1 lone adult pig -> should feed exactly 2 adult cows and 0 pigs!
    bot.entities = {
        1: { id: 1, name: 'cow', position: vec(2, 64, 0), metadata: { 16: false } },
        2: { id: 2, name: 'cow', position: vec(3, 64, 0), metadata: { 16: true } }, // baby!
        3: { id: 3, name: 'cow', position: vec(4, 64, 0), metadata: { 16: false } },
        4: { id: 4, name: 'cow', position: vec(5, 64, 0), metadata: { 16: false } }, // 3rd adult (unpaired)
        5: { id: 5, name: 'pig', position: vec(2, 64, 2), metadata: { 16: false } }, // lone pig -> don't waste carrot
    };

    bot.addItem('wheat', 5);
    bot.addItem('carrot', 5);

    bot.onActivateEntity = async () => {
        bot.consumeOneItem(bot.heldItem.name);
    };

    await bot.farming.breed(null);

    assert.deepEqual(bot.activatedEntities, [1, 3]);
    assert.equal(bot.countItem('wheat'), 3);
    assert.equal(bot.countItem('carrot'), 5); // 0 carrots wasted on lone pig!
    assert.deepEqual(bot.chatMessages, ['Fed 2 animals for breeding.']);

    // Immediate second breed skips cows on 5-min cooldown (leaving only cow #4 unpaired -> 0 fed)
    bot.chatMessages.length = 0;
    await bot.farming.breed('cow');
    assert.deepEqual(bot.activatedEntities, [1, 3]);
    assert.deepEqual(bot.chatMessages, [
        'No eligible animal pairs or matching breeding food found nearby.',
    ]);
});

test('shear checks shears, MC 1.21.11 metadata[16] baby and metadata[17] wool sheared bit (0x10), and collects wool', async () => {
    const world = createTestWorld();
    const bot = createFarmerTestBot({ world });
    bot.farming.setHome();
    bot.chatMessages.length = 0;

    // Without shears
    await bot.farming.shear();
    assert.deepEqual(bot.chatMessages, ['I do not have shears.']);

    bot.chatMessages.length = 0;
    bot.addItem('shears', 1);

    bot.entities = {
        10: {
            id: 10,
            name: 'sheep',
            position: vec(2, 64, 0),
            metadata: { 16: false, 17: 0x00 }, // white unsheared adult
        },
        11: {
            id: 11,
            name: 'sheep',
            position: vec(3, 64, 0),
            metadata: { 16: false, 17: 0x10 }, // already sheared!
        },
        12: {
            id: 12,
            name: 'sheep',
            position: vec(4, 64, 0),
            metadata: { 16: true, 17: 0x00 }, // baby!
        },
    };

    bot.onActivateEntity = async (sheep) => {
        sheep.metadata[17] |= 0x10;
        bot.entities[99] = {
            id: 99,
            name: 'item',
            position: vec(2.3, 64, 0),
            getDroppedItem: () => ({ name: 'white_wool', count: 2 }),
        };
    };
    bot.onReachDrop = (drop) => {
        delete bot.entities[drop.id];
        bot.addItem('white_wool', 2);
    };

    await bot.farming.shear();

    assert.deepEqual(bot.activatedEntities, [10]);
    assert.equal(bot.countItem('white_wool'), 2);
    assert.deepEqual(bot.chatMessages, [
        'Finished shearing (1 sheep sheared).',
    ]);
});

test('deposit separates harvest into chest and seeds into trapped_chest while preserving 16-item reserves (including wheat for breed)', async () => {
    const world = createTestWorld();
    const chestStorages = new Map();
    const bot = createFarmerTestBot({ world });
    attachChestStorage(bot, chestStorages);

    // Home at (0, 64, 0); chest at (2, 64, 0); trapped_chest at (-2, 64, 0)
    bot.farming.setHome();
    world.set(vec(2, 64, 0), 'chest');
    world.set(vec(-2, 64, 0), 'trapped_chest');

    bot.entity.position = vec(20, 64, 20); // start away from home
    bot.addItem('diamond_hoe', 1);
    bot.addItem('shears', 1);
    bot.addItem('bread', 5);
    bot.addItem('wheat', 50); // keep 16 -> deposit 34 into chest
    bot.addItem('carrot', 30); // keep 16 -> deposit 14 into chest
    bot.addItem('potato', 20); // keep 16 -> deposit 4 into chest
    bot.addItem('beetroot', 10); // keep 0 -> deposit 10 into chest
    bot.addItem('white_wool', 4); // keep 0 -> deposit 4 into chest
    bot.addItem('wheat_seeds', 40); // keep 16 -> deposit 24 into trapped_chest
    bot.addItem('beetroot_seeds', 18); // keep 16 -> deposit 2 into trapped_chest
    bot.addItem('nether_wart', 25); // keep 16 -> deposit 9 into trapped_chest
    bot.addItem('melon_seeds', 7); // keep 0 -> deposit 7 into trapped_chest

    bot.chatMessages.length = 0;
    await bot.farming.deposit();

    // Reserves in bot inventory
    assert.equal(bot.countItem('diamond_hoe'), 1);
    assert.equal(bot.countItem('shears'), 1);
    assert.equal(bot.countItem('bread'), 5);
    assert.equal(bot.countItem('wheat'), 16); // Kept for breed!
    assert.equal(bot.countItem('carrot'), 16);
    assert.equal(bot.countItem('potato'), 16);
    assert.equal(bot.countItem('beetroot'), 0);
    assert.equal(bot.countItem('white_wool'), 0);
    assert.equal(bot.countItem('wheat_seeds'), 16);
    assert.equal(bot.countItem('beetroot_seeds'), 16);
    assert.equal(bot.countItem('nether_wart'), 16);
    assert.equal(bot.countItem('melon_seeds'), 0);

    // Regular chest has ONLY harvest items, zero seeds
    const harvestSlots = chestStorages.get('2,64,0').filter(Boolean);
    const harvestByName = Object.fromEntries(
        harvestSlots.map((s) => [s.name, s.count]),
    );
    assert.deepEqual(harvestByName, {
        wheat: 34,
        carrot: 14,
        potato: 4,
        beetroot: 10,
        white_wool: 4,
    });

    // Trapped chest has ONLY seeds, zero harvest
    const seedSlots = chestStorages.get('-2,64,0').filter(Boolean);
    const seedsByName = Object.fromEntries(
        seedSlots.map((s) => [s.name, s.count]),
    );
    assert.deepEqual(seedsByName, {
        wheat_seeds: 24,
        beetroot_seeds: 2,
        nether_wart: 9,
        melon_seeds: 7,
    });

    assert.deepEqual(bot.chatMessages, [
        'Finished depositing (108 items stored).',
    ]);
});

test('continues depositing into trapped_chest when regular chest is full or missing, keeping unstored items in inventory', async () => {
    const world = createTestWorld();
    const chestStorages = new Map();
    const bot = createFarmerTestBot({ world });
    attachChestStorage(bot, chestStorages);

    bot.farming.setHome();
    // Only trapped_chest exists; regular chest is missing!
    world.set(vec(-2, 64, 0), 'trapped_chest');

    bot.addItem('wheat', 30); // needs chest (missing -> stays in inventory!)
    bot.addItem('wheat_seeds', 30); // needs trapped_chest -> 14 deposited!
    bot.chatMessages.length = 0;

    await bot.farming.deposit();

    assert.equal(bot.countItem('wheat'), 30);
    assert.equal(bot.countItem('wheat_seeds'), 16);
    assert.deepEqual(bot.chatMessages, [
        'No harvest chest (chest) found near home.',
        'Finished depositing (14 items stored).',
    ]);
});

test('safeCloseContainer restores cursor item to sourceSlot first, never closes container if cursor cannot be restored, and never double-closes on close error', async () => {
    // Subtest A: restores cursor item into original sourceSlot before closing
    {
        const world = createTestWorld();
        const bot = createFarmerTestBot({ world });
        bot.farming.setHome();
        world.set(vec(2, 64, 0), 'chest');
        bot.addItem('wheat', 30, 9); // placed in player slot 9 -> window slot 27

        let closedWhileCursorFull = false;
        bot.openContainer = async () => {
            const win = new EventEmitter();
            win.id = 1;
            win.inventoryStart = 27;
            win.inventoryEnd = 63;
            win.slots = new Array(63).fill(null);
            win.slots[27] = {
                name: 'wheat',
                type: ITEM_IDS.wheat,
                metadata: 0,
                count: 30,
                stackSize: 64,
                slot: 27,
            };
            win.selectedItem = null;
            win.deposit = async () => {
                // Simulate item picked up from slot 27 onto cursor, then error mid-transfer!
                win.selectedItem = { ...win.slots[27] };
                win.slots[27] = null;
                bot.inventory.slots[9] = null;
                throw new Error('Simulated transfer interruption');
            };
            win.close = async () => {
                if (win.selectedItem) closedWhileCursorFull = true;
                bot.currentWindow = null;
                bot.emit('windowClose', win);
            };
            bot.currentWindow = win;
            return win;
        };

        await bot.farming.deposit();

        assert.equal(closedWhileCursorFull, false);
        assert.deepEqual(bot.clickCalls[0], [27, 0, 0]); // Restored directly to original sourceSlot 27!
        assert.equal(bot.countItem('wheat'), 30);
    }

    // Subtest B: if neither player inventory nor chest has space for cursor item, NEVER close window!
    {
        const world = createTestWorld();
        const bot = createFarmerTestBot({ world });
        bot.farming.setHome();
        world.set(vec(2, 64, 0), 'chest');
        bot.addItem('wheat', 30, 9);

        let closeCalled = 0;
        let closeWindowCalled = 0;
        bot.closeWindow = async () => {
            closeWindowCalled++;
        };

        let heldWin;
        bot.openContainer = async () => {
            const win = new EventEmitter();
            heldWin = win;
            win.id = 2;
            win.inventoryStart = 27;
            win.inventoryEnd = 63;
            // Every single chest & player slot is completely full of stone!
            win.slots = Array.from({ length: 63 }, (_, idx) => ({
                name: 'stone',
                type: BLOCK_IDS.stone,
                metadata: 0,
                count: 64,
                stackSize: 64,
                slot: idx,
            }));
            win.slots[0] = null; // 1 free slot initially so deposit() is attempted
            win.slots[27] = {
                name: 'wheat',
                type: ITEM_IDS.wheat,
                metadata: 0,
                count: 30,
                stackSize: 64,
                slot: 27,
            };
            win.selectedItem = null;
            win.deposit = async () => {
                // Item lifted onto cursor AND both slots 0 & 27 became full of stone simultaneously
                win.selectedItem = {
                    name: 'wheat',
                    type: ITEM_IDS.wheat,
                    metadata: 0,
                    count: 14,
                    stackSize: 64,
                };
                win.slots[0] = {
                    name: 'stone',
                    type: BLOCK_IDS.stone,
                    metadata: 0,
                    count: 64,
                    stackSize: 64,
                    slot: 0,
                };
                win.slots[27] = {
                    name: 'stone',
                    type: BLOCK_IDS.stone,
                    metadata: 0,
                    count: 64,
                    stackSize: 64,
                    slot: 27,
                };
                throw new Error('Transfer failed with all slots full');
            };
            win.close = async () => {
                closeCalled++;
            };
            bot.currentWindow = win;
            return win;
        };

        bot.chatMessages.length = 0;
        await bot.farming.deposit();

        assert.equal(closeCalled, 0);
        assert.equal(closeWindowCalled, 0);
        assert.equal(bot.currentWindow, heldWin); // Not forcefully overwritten to null!
        assert.equal(bot.farming.active, false);
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('an item is still on the cursor'),
            ),
        );
    }

    // Subtest C: if chestWindow.close() throws when cursor is empty, bot.closeWindow() is NOT called as a duplicate close
    {
        const world = createTestWorld();
        const bot = createFarmerTestBot({ world });
        bot.farming.setHome();
        world.set(vec(2, 64, 0), 'chest');
        bot.addItem('wheat', 20);

        let closeCount = 0;
        let fallbackCloseCount = 0;
        bot.closeWindow = async () => {
            fallbackCloseCount++;
        };
        bot.openContainer = async () => {
            const win = new EventEmitter();
            win.id = 3;
            win.inventoryStart = 27;
            win.inventoryEnd = 63;
            win.slots = new Array(63).fill(null);
            win.slots[27] = {
                name: 'wheat',
                type: ITEM_IDS.wheat,
                metadata: 0,
                count: 20,
                stackSize: 64,
                slot: 27,
            };
            win.selectedItem = null;
            win.deposit = async () => {};
            win.close = async () => {
                closeCount++;
                throw new Error('Close network glitch');
            };
            bot.currentWindow = win;
            return win;
        };

        bot.chatMessages.length = 0;
        await bot.farming.deposit();

        assert.equal(closeCount, 1);
        assert.equal(fallbackCloseCount, 0);
        assert.ok(
            bot.chatMessages.some((m) =>
                m.includes('Failed to close chest safely'),
            ),
        );
    }
});

test('auto-deposits at home when inventory fills during farm and resumes from saved position with fresh block scan', async () => {
    const world = createTestWorld();
    const chestStorages = new Map();
    const bot = createFarmerTestBot({ world, idlePollMs: 40 });
    attachChestStorage(bot, chestStorages);

    // Home at (0, 64, 0) with two harvest chests (27 slots = 1728 capacity each, covering 35*64 = 2240 wheat) and a seed chest
    bot.farming.setHome();
    world.set(vec(1, 64, 0), 'chest');
    world.set(vec(2, 64, 0), 'chest');
    world.set(vec(-1, 64, 0), 'trapped_chest');

    // Distant field at x = 30..31
    world.set(vec(30, 63, 0), 'farmland');
    world.set(vec(30, 64, 0), 'wheat', { age: '7' });
    world.set(vec(31, 63, 0), 'farmland');
    world.set(vec(31, 64, 0), 'wheat', { age: '7' });

    // Fill 35 slots with wheat (64 each) and 1 slot with wheat_seeds (20) -> 0 empty slots!
    for (let s = 9; s < 44; s++) {
        bot.addItem('wheat', 64, s);
    }
    bot.addItem('wheat_seeds', 20, 44);
    assert.equal(bot.inventory.emptySlotCount(), 0);

    bot.entity.position = vec(29, 64, 0);
    const visitedHome = [];
    const origGoto = bot.pathfinder.goto;
    bot.pathfinder.goto = async (goal) => {
        if (goal.x === 0 && goal.z === 0) visitedHome.push(true);
        return origGoto(goal);
    };

    const farmPromise = bot.farming.startFarm();
    await new Promise((r) => setTimeout(r, 80));
    await bot.farming.stop(false);
    await farmPromise;

    assert.ok(visitedHome.length >= 1, 'Expected bot to visit home for auto-deposit');
    assert.ok(bot.inventory.emptySlotCount() > 0);
    assert.equal(bot.countItem('wheat'), 16);
    assert.equal(world.get(vec(30, 64, 0)).props.age, '0');
    assert.equal(world.get(vec(31, 64, 0)).props.age, '0');
    // Harvested plots were NOT harvested twice
    assert.equal(bot.dugPositions.length, 2);
});

test('manual deposit cancels active farm operation (including nested navigation wait) without stale actions continuing', async () => {
    const world = createTestWorld();
    const chestStorages = new Map();
    const bot = createFarmerTestBot({ world });
    attachChestStorage(bot, chestStorages);

    bot.farming.setHome();
    world.set(vec(1, 64, 0), 'chest');

    world.set(vec(20, 63, 0), 'farmland');
    world.set(vec(20, 64, 0), 'wheat', { age: '7' });
    bot.addItem('wheat', 30);

    const navGate = deferred();
    let firstNav = true;
    bot.onGoto = async (goal) => {
        if (firstNav) {
            firstNav = false;
            await navGate.promise;
            return;
        }
        bot.entity.position = vec(goal.x, goal.y, goal.z);
    };

    const farmTask = bot.farming.startFarm();
    await flush();
    assert.equal(bot.farming.active, true);
    assert.equal(bot.farming.currentTask, 'farm');

    // Trigger manual deposit while farm is mid-navigation!
    const depositTask = bot.farming.deposit();
    // Resolve stale navigation promise afterward -> must NOT dig crop at (20, 64, 0)!
    navGate.resolve();

    await Promise.all([farmTask, depositTask]);

    assert.equal(bot.dugPositions.length, 0);
    assert.equal(bot.countItem('wheat'), 16);
    assert.equal(bot.farming.active, false);
    assert.equal(bot.farming.currentTask, null);
});

test('pickBestHoe prefers highest tier hoe and returns null when none exists', () => {
    assert.equal(pickBestHoe([]), null);
    assert.equal(pickBestHoe([{ name: 'diamond_pickaxe' }]), null);
    const best = pickBestHoe([
        { name: 'wooden_hoe' },
        { name: 'diamond_hoe' },
        { name: 'iron_hoe' },
        { name: 'netherite_hoe' },
    ]);
    assert.equal(best.name, 'netherite_hoe');
});

test('inferNeighborCrop selects majority farmland crop, tie-breaks by seed availability, falls back to diagonals, and ignores nether_wart', () => {
    const world = createTestWorld();
    const bot = createFarmerTestBot({ world });

    // Majority vote: 2 carrots vs 1 wheat -> carrot
    world.set(vec(1, 64, 0), 'carrots', { age: '3' });
    world.set(vec(-1, 64, 0), 'carrots', { age: '2' });
    world.set(vec(0, 64, 1), 'wheat', { age: '5' });
    assert.equal(inferNeighborCrop(bot, vec(0, 64, 0)).key, 'carrot');

    // Tie: 1 potato vs 1 beetroot -> prefers the one with seeds in inventory
    const world2 = createTestWorld();
    const bot2 = createFarmerTestBot({ world: world2 });
    world2.set(vec(1, 64, 0), 'potatoes', { age: '2' });
    world2.set(vec(-1, 64, 0), 'beetroots', { age: '1' });
    assert.equal(
        inferNeighborCrop(bot2, vec(0, 64, 0), (seed) => seed === 'beetroot_seeds')
            .key,
        'beetroot',
    );
    // Without seeds, falls back to PLANT_PRIORITY (potato before beetroot)
    assert.equal(inferNeighborCrop(bot2, vec(0, 64, 0)).key, 'potato');

    // Diagonal fallback & ignoring nether_wart
    const world3 = createTestWorld();
    const bot3 = createFarmerTestBot({ world: world3 });
    world3.set(vec(1, 64, 0), 'nether_wart', { age: '3' });
    assert.equal(inferNeighborCrop(bot3, vec(0, 64, 0)), null);
    world3.set(vec(1, 64, 1), 'potatoes', { age: '4' });
    assert.equal(inferNeighborCrop(bot3, vec(0, 64, 0)).key, 'potato');
});

test('startFarm reacts to trampled farmland (blockUpdate), collects dropped seeds, tills with hoe, and replants neighbor crop', async () => {
    const world = createTestWorld();
    const bot = createFarmerTestBot({ world, idlePollMs: 25 });
    bot.farming.setHome();
    bot.addItem('iron_hoe', 1);

    // 3x1 carrot patch where middle tile gets trampled into dirt
    world.set(vec(2, 63, 0), 'farmland');
    world.set(vec(2, 64, 0), 'carrots', { age: '3' });
    world.set(vec(3, 63, 0), 'farmland');
    world.set(vec(3, 64, 0), 'carrots', { age: '3' });
    world.set(vec(4, 63, 0), 'farmland');
    world.set(vec(4, 64, 0), 'carrots', { age: '3' });

    const farmTask = bot.farming.startFarm();
    await flush();

    // Simulate trampling tile (3, 63, 0): farmland -> dirt, crop drops carrot
    const oldSoil = world.blockAt(vec(3, 63, 0));
    world.set(vec(3, 63, 0), 'dirt');
    world.set(vec(3, 64, 0), 'air');
    const newSoil = world.blockAt(vec(3, 63, 0));
    bot.entities[77] = {
        id: 77,
        name: 'item',
        position: vec(3, 64, 0),
        isValid: true,
    };
    bot.onReachDrop = (ent) => {
        if (ent.id === 77) {
            bot.addItem('carrot', 1);
            ent.isValid = false;
            delete bot.entities[77];
        }
    };
    bot.emit('blockUpdate', oldSoil, newSoil);

    await new Promise((r) => setTimeout(r, 80));
    await bot.farming.stop(false);
    await farmTask;

    assert.equal(world.get(vec(3, 63, 0)).name, 'farmland');
    assert.equal(world.get(vec(3, 64, 0)).name, 'carrots');
    assert.equal(world.get(vec(3, 64, 0)).props.age, '0');
    assert.deepEqual(bot.tilledPositions, [[3, 63, 0]]);
    assert.equal(bot.listenerCount('blockUpdate'), 0);
});

test('startFarm automatically re-tills dirt under a just-harvested crop before replanting', async () => {
    const world = createTestWorld();
    const bot = createFarmerTestBot({ world, idlePollMs: 25 });
    bot.farming.setHome();
    bot.addItem('diamond_hoe', 1);
    bot.addItem('wheat_seeds', 5);

    world.set(vec(2, 63, 0), 'farmland');
    world.set(vec(2, 64, 0), 'wheat', { age: '7' });

    // Simulate soil getting trampled into dirt during/right after digging the mature wheat
    bot.onDig = async () => {
        world.set(vec(2, 63, 0), 'dirt');
    };

    const farmTask = bot.farming.startFarm();
    await new Promise((r) => setTimeout(r, 70));
    await bot.farming.stop(false);
    await farmTask;

    assert.equal(world.get(vec(2, 63, 0)).name, 'farmland');
    assert.equal(world.get(vec(2, 64, 0)).name, 'wheat');
    assert.equal(world.get(vec(2, 64, 0)).props.age, '0');
    assert.deepEqual(bot.tilledPositions, [[2, 63, 0]]);
});

test('startFarm idle scan restores already-trampled dirt inside a field and ignores plain dirt outside the field', async () => {
    const world = createTestWorld();
    const bot = createFarmerTestBot({ world, idlePollMs: 25 });
    bot.farming.setHome();
    bot.addItem('diamond_hoe', 1);
    bot.addItem('potato', 4);

    // Interior trampled dirt at (3, 63, 0) surrounded by 2 farmland tiles with potatoes
    world.set(vec(2, 63, 0), 'farmland');
    world.set(vec(2, 64, 0), 'potatoes', { age: '4' });
    world.set(vec(3, 63, 0), 'dirt');
    world.set(vec(4, 63, 0), 'farmland');
    world.set(vec(4, 64, 0), 'potatoes', { age: '2' });

    // Plain dirt outside the field (0 farmland neighbors) -> must NOT be tilled
    world.set(vec(0, 63, 4), 'dirt');
    assert.equal(isTrampledFarmlandCandidate(bot, vec(3, 63, 0)), true);
    assert.equal(isTrampledFarmlandCandidate(bot, vec(0, 63, 4)), false);

    const farmTask = bot.farming.startFarm();
    await new Promise((r) => setTimeout(r, 80));
    await bot.farming.stop(false);
    await farmTask;

    assert.equal(world.get(vec(3, 63, 0)).name, 'farmland');
    assert.equal(world.get(vec(3, 64, 0)).name, 'potatoes');
    assert.equal(world.get(vec(0, 63, 4)).name, 'dirt');
    assert.equal(world.get(vec(0, 64, 4)).name, 'air');
});

test('startFarm warns once when no hoe is available and continues harvesting intact crops', async () => {
    const world = createTestWorld();
    const bot = createFarmerTestBot({ world, idlePollMs: 25 });
    bot.farming.setHome();
    bot.addItem('wheat_seeds', 5);

    // Trampled dirt inside wheat patch + intact mature wheat nearby
    world.set(vec(2, 63, 0), 'farmland');
    world.set(vec(2, 64, 0), 'wheat', { age: '7' });
    world.set(vec(3, 63, 0), 'dirt');
    world.set(vec(4, 63, 0), 'farmland');
    world.set(vec(4, 64, 0), 'wheat', { age: '3' });

    const farmTask = bot.farming.startFarm();
    await new Promise((r) => setTimeout(r, 100));
    await bot.farming.stop(false);
    await farmTask;

    // Intact mature wheat was harvested and replanted
    assert.equal(world.get(vec(2, 64, 0)).name, 'wheat');
    assert.equal(world.get(vec(2, 64, 0)).props.age, '0');
    // Trampled dirt stayed dirt without a hoe, and warning was sent exactly once
    assert.equal(world.get(vec(3, 63, 0)).name, 'dirt');
    const hoeWarnings = bot.chatMessages.filter((m) => m === NO_HOE_MESSAGE);
    assert.equal(hoeWarnings.length, 1);
});

test('startFarm finds distant mature crop beyond 256 blocks even when >300 unripe crops surround the bot', async () => {
    const world = createTestWorld();
    const bot = createFarmerTestBot({ world, idlePollMs: 25 });
    bot.farming.setHome();
    bot.addItem('wheat_seeds', 5);

    // 18x18 = 324 unripe wheat blocks directly around the bot (would previously exhaust count: 256!)
    for (let x = -9; x < 9; x++) {
        for (let z = -9; z < 9; z++) {
            world.set(vec(x, 63, z), 'farmland');
            world.set(vec(x, 64, z), 'wheat', { age: '2' });
        }
    }

    // One distant mature wheat at x = 300 (beyond 256, within 512)
    world.set(vec(300, 63, 0), 'farmland');
    world.set(vec(300, 64, 0), 'wheat', { age: '7' });

    const farmTask = bot.farming.startFarm();
    await new Promise((r) => setTimeout(r, 80));
    await bot.farming.stop(false);
    await farmTask;

    assert.deepEqual(bot.dugPositions, [[300, 64, 0]]);
    assert.equal(world.get(vec(300, 64, 0)).name, 'wheat');
    assert.equal(world.get(vec(300, 64, 0)).props.age, '0');
});

test('findTrampledFarmland ignores >150 underground dirt blocks and restores surface trampled tile', async () => {
    const world = createTestWorld();
    const bot = createFarmerTestBot({ world, idlePollMs: 25 });
    bot.farming.setHome();
    bot.addItem('diamond_hoe', 1);
    bot.addItem('carrot', 4);

    // 160 underground dirt blocks closer to bot than the trampled patch
    for (let x = -4; x < 4; x++) {
        for (let z = -4; z < 4; z++) {
            for (let y = 59; y < 62; y++) {
                world.set(vec(x, y, z), 'dirt');
            }
        }
    }

    // Surface trampled tile at (10, 63, 0) surrounded by carrot farmland
    world.set(vec(9, 63, 0), 'farmland');
    world.set(vec(9, 64, 0), 'carrots', { age: '3' });
    world.set(vec(10, 63, 0), 'dirt');
    world.set(vec(11, 63, 0), 'farmland');
    world.set(vec(11, 64, 0), 'carrots', { age: '4' });

    const farmTask = bot.farming.startFarm();
    await new Promise((r) => setTimeout(r, 80));
    await bot.farming.stop(false);
    await farmTask;

    assert.equal(world.get(vec(10, 63, 0)).name, 'farmland');
    assert.equal(world.get(vec(10, 64, 0)).name, 'carrots');
});

test('startFarm returns toward home after prolonged idle far from base', async () => {
    const world = createTestWorld();
    const bot = createFarmerTestBot({
        world,
        idlePollMs: 15,
        idleHomeReturnPolls: 2,
        idleHomeReturnDistance: 48,
    });
    bot.farming.setHome(); // (0, 64, 0)
    bot.addItem('wheat_seeds', 5);

    // Harvest a single mature crop 80 blocks away from home, then wait idle
    world.set(vec(80, 63, 0), 'farmland');
    world.set(vec(80, 64, 0), 'wheat', { age: '7' });

    const farmTask = bot.farming.startFarm();
    await new Promise((r) => setTimeout(r, 120));
    await bot.farming.stop(false);
    await farmTask;

    assert.deepEqual(bot.dugPositions, [[80, 64, 0]]);
    assert.ok(
        bot.entity.position.distanceTo(vec(0, 64, 0)) <= 4,
        `Expected bot to return near home, ended at ${bot.entity.position.toArray()}`,
    );
});
