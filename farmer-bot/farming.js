'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
    Movements,
    goals: { GoalNear, GoalFollow },
} = require('mineflayer-pathfinder');
const Vec3 = require('vec3').Vec3 || require('vec3');

const MIN_RESERVE = 16;
const NEAR_FARM_SEARCH_DISTANCE = 16;
const MID_FARM_SEARCH_DISTANCE = 64;
const FARM_SEARCH_MAX_DISTANCE = 256;
const AUTO_FARM_SEARCH_MAX_DISTANCE = 512;
const DEFAULT_HARVEST_RADIUS = 32;
const DEFAULT_PLANT_RADIUS = 32;
const ANIMAL_SEARCH_RADIUS = 32;
const HOME_CHEST_RADIUS = 16;
const FARM_IDLE_POLL_MS = 2000;
const IDLE_HOME_RETURN_POLLS = 3;
const IDLE_HOME_RETURN_DISTANCE = 48;
const UNREACHABLE_COOLDOWN_MS = 60_000;
const RECENTLY_HANDLED_MS = 3000;
const BREED_COOLDOWN_MS = 300_000;
const CONTAINER_OPEN_TIMEOUT_MS = 5000;
const NAVIGATION_STALL_TIMEOUT_MS = 8000;
const MAX_DROP_HEIGHT_DIFF = 2;
const TRAMPLED_LISTEN_RADIUS = 16;
const TRAMPLED_SCAN_RADIUS = 16;
const TRAMPLED_COOLDOWN_MS = 60_000;

const HOME_NOT_SET_MESSAGE = 'Home is not set. Use "sethome" first.';
const NO_HOE_MESSAGE = 'I need a hoe to restore trampled farmland.';

const HOE_TIER_RANK = {
    netherite_hoe: 6,
    diamond_hoe: 5,
    iron_hoe: 4,
    stone_hoe: 3,
    golden_hoe: 2,
    wooden_hoe: 1,
};

const CARDINAL_OFFSETS = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
];

const DIAGONAL_OFFSETS = [
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
];

const CROPS = {
    wheat: {
        key: 'wheat',
        blockName: 'wheat',
        maxAge: 7,
        soil: 'farmland',
        seedItem: 'wheat_seeds',
    },
    carrot: {
        key: 'carrot',
        blockName: 'carrots',
        maxAge: 7,
        soil: 'farmland',
        seedItem: 'carrot',
    },
    potato: {
        key: 'potato',
        blockName: 'potatoes',
        maxAge: 7,
        soil: 'farmland',
        seedItem: 'potato',
    },
    beetroot: {
        key: 'beetroot',
        blockName: 'beetroots',
        maxAge: 3,
        soil: 'farmland',
        seedItem: 'beetroot_seeds',
    },
    nether_wart: {
        key: 'nether_wart',
        blockName: 'nether_wart',
        maxAge: 3,
        soil: 'soul_sand',
        seedItem: 'nether_wart',
    },
};

const CROP_BY_BLOCK_NAME = Object.fromEntries(
    Object.values(CROPS).map((spec) => [spec.blockName, spec]),
);

const PLANT_PRIORITY = ['wheat', 'carrot', 'potato', 'beetroot'];
const SUPPORTED_PLANT_CROPS = new Set(PLANT_PRIORITY);

const ANIMALS = {
    cow: { foods: ['wheat'] },
    sheep: { foods: ['wheat'] },
    pig: { foods: ['carrot'] },
    chicken: {
        foods: [
            'wheat_seeds',
            'beetroot_seeds',
            'melon_seeds',
            'pumpkin_seeds',
            'torchflower_seeds',
            'pitcher_pod',
        ],
    },
};
const ANIMAL_PRIORITY = ['cow', 'sheep', 'pig', 'chicken'];
const SUPPORTED_ANIMALS = new Set(ANIMAL_PRIORITY);

const RESERVE_LIMITS = {
    carrot: MIN_RESERVE,
    potato: MIN_RESERVE,
    wheat: MIN_RESERVE,
    wheat_seeds: MIN_RESERVE,
    beetroot_seeds: MIN_RESERVE,
    nether_wart: MIN_RESERVE,
};

const SEED_CHEST_ITEMS = new Set([
    'wheat_seeds',
    'beetroot_seeds',
    'nether_wart',
    'melon_seeds',
    'pumpkin_seeds',
    'torchflower_seeds',
    'pitcher_pod',
]);

const HARVEST_CHEST_ITEMS = new Set([
    'wheat',
    'carrot',
    'potato',
    'beetroot',
    'poisonous_potato',
]);

const DROPPABLE_CROP_FOODS = new Set([
    'carrot',
    'potato',
    'beetroot',
    'poisonous_potato',
]);

function isSeedChestItem(itemName) {
    if (typeof itemName !== 'string') return false;
    return SEED_CHEST_ITEMS.has(itemName) || itemName.endsWith('_seeds');
}

function isHarvestChestItem(itemName) {
    if (typeof itemName !== 'string') return false;
    return HARVEST_CHEST_ITEMS.has(itemName) || itemName.endsWith('_wool');
}

function isProtectedFarmerTool(itemName) {
    if (typeof itemName !== 'string') return false;
    return (
        itemName.endsWith('_hoe') ||
        itemName === 'shears' ||
        itemName.endsWith('_axe') ||
        itemName.endsWith('_bed')
    );
}

function shouldKeepFarmerItem(item, bot, context = {}) {
    if (!item || typeof item.name !== 'string') return false;
    if (isProtectedFarmerTool(item.name)) return true;

    const maxKeep = RESERVE_LIMITS[item.name];
    if (!maxKeep) return false;

    if (!context.reserved) context.reserved = {};
    const alreadyReserved = context.reserved[item.name] || 0;
    const remainingToKeep = maxKeep - alreadyReserved;
    if (remainingToKeep <= 0) return false;

    const keepFromSlot = Math.min(item.count, remainingToKeep);
    context.reserved[item.name] = alreadyReserved + keepFromSlot;

    if (keepFromSlot >= item.count) return true;
    return { keep: keepFromSlot };
}

function isAirLike(block) {
    if (!block) return false;
    return (
        block.name === 'air' ||
        block.name === 'cave_air' ||
        block.name === 'void_air'
    );
}

function posKey(pos) {
    const p = pos.floored ? pos.floored() : pos;
    return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
}

function getCurrentDimension(bot) {
    const raw = bot.game?.dimension;
    if (typeof raw !== 'string') return null;
    const normalized = raw.trim().replace(/^minecraft:/, '');
    return normalized.length > 0 ? normalized : null;
}

function getCropAge(block) {
    if (!block) return NaN;
    const rawProp = block.getProperties?.()?.age;
    if (rawProp !== undefined && rawProp !== null) {
        return Number(rawProp);
    }
    if (typeof block.metadata === 'number') {
        return block.metadata;
    }
    return NaN;
}

function isMatureCrop(block) {
    if (!block) return false;
    const spec = CROP_BY_BLOCK_NAME[block.name];
    if (!spec) return false;
    return getCropAge(block) === spec.maxAge;
}

function pickBestHoe(items) {
    if (!Array.isArray(items)) return null;
    let best = null;
    let bestRank = -1;
    for (const item of items) {
        if (!item || typeof item.name !== 'string') continue;
        if (!item.name.endsWith('_hoe')) continue;
        const rank = HOE_TIER_RANK[item.name] ?? 0;
        if (rank > bestRank) {
            best = item;
            bestRank = rank;
        }
    }
    return best;
}

function inferNeighborCrop(bot, cropPos, hasSeedFn = () => false) {
    function countNeighbors(offsets) {
        const counts = new Map();
        for (const [dx, dz] of offsets) {
            const neighbor = bot.blockAt(cropPos.offset(dx, 0, dz));
            if (!neighbor) continue;
            const spec = CROP_BY_BLOCK_NAME[neighbor.name];
            if (!spec || spec.soil !== 'farmland') continue;
            counts.set(spec.key, (counts.get(spec.key) || 0) + 1);
        }
        return counts;
    }

    let counts = countNeighbors(CARDINAL_OFFSETS);
    if (counts.size === 0) {
        counts = countNeighbors(DIAGONAL_OFFSETS);
    }
    if (counts.size === 0) return null;

    let bestSpec = null;
    let bestCount = -1;
    let bestHasSeed = false;
    let bestPriority = Infinity;

    for (const [cropKey, count] of counts.entries()) {
        const spec = CROPS[cropKey];
        if (!spec) continue;
        const hasSeed = Boolean(hasSeedFn(spec.seedItem));
        const priority = PLANT_PRIORITY.indexOf(cropKey);
        const normalizedPriority = priority === -1 ? Infinity : priority;

        const better =
            count > bestCount ||
            (count === bestCount && hasSeed && !bestHasSeed) ||
            (count === bestCount &&
                hasSeed === bestHasSeed &&
                normalizedPriority < bestPriority);

        if (better) {
            bestSpec = spec;
            bestCount = count;
            bestHasSeed = hasSeed;
            bestPriority = normalizedPriority;
        }
    }

    return bestSpec;
}

function isTrampledFarmlandCandidate(bot, dirtPos) {
    const soil = bot.blockAt(dirtPos);
    if (!soil || soil.name !== 'dirt') return false;
    const above = bot.blockAt(dirtPos.offset(0, 1, 0));
    if (!isAirLike(above)) return false;

    let adjacentFarmland = 0;
    for (const [dx, dz] of CARDINAL_OFFSETS) {
        const neighborSoil = bot.blockAt(dirtPos.offset(dx, 0, dz));
        if (neighborSoil && neighborSoil.name === 'farmland') {
            adjacentFarmland++;
        }
    }
    if (adjacentFarmland < 2) return false;

    return inferNeighborCrop(bot, dirtPos.offset(0, 1, 0)) !== null;
}

function loadHomeFromDisk(filePath) {
    if (!filePath) return null;
    let raw;
    try {
        raw = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
        if (error && error.code === 'ENOENT') return null;
        console.warn('Could not read home.json, ignoring saved home:', error);
        return null;
    }

    try {
        const parsed = JSON.parse(raw);
        if (
            !parsed ||
            typeof parsed !== 'object' ||
            !Number.isSafeInteger(parsed.x) ||
            !Number.isSafeInteger(parsed.y) ||
            !Number.isSafeInteger(parsed.z) ||
            typeof parsed.dimension !== 'string'
        ) {
            console.warn('Invalid home.json structure, ignoring saved home.');
            return null;
        }
        const dimension = parsed.dimension.trim().replace(/^minecraft:/, '');
        if (!dimension) {
            console.warn('Empty dimension in home.json, ignoring saved home.');
            return null;
        }
        return {
            x: parsed.x || 0,
            y: parsed.y || 0,
            z: parsed.z || 0,
            dimension,
        };
    } catch (error) {
        console.warn('Corrupted home.json, ignoring saved home:', error);
        return null;
    }
}

function saveHomeToDisk(filePath, home) {
    if (!filePath) return;
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    try {
        fs.writeFileSync(tmpPath, `${JSON.stringify(home, null, 2)}\n`, 'utf8');
        fs.renameSync(tmpPath, filePath);
    } catch (error) {
        try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
            // Ignore temp cleanup failure.
        }
        throw error;
    }
}

function getMetadataIndex(bot, entityName, keyName, fallbackIndex) {
    const keys = bot.registry?.entitiesByName?.[entityName]?.metadataKeys;
    if (Array.isArray(keys)) {
        const idx = keys.indexOf(keyName);
        if (idx >= 0) return idx;
    }
    return fallbackIndex;
}

function canSlotAcceptCursorItem(slotItem, cursorItem) {
    if (!cursorItem) return false;
    if (!slotItem) return true;
    const sameType =
        slotItem.type === cursorItem.type &&
        (slotItem.metadata ?? 0) === (cursorItem.metadata ?? 0);
    if (!sameType) return false;
    const maxStack = cursorItem.stackSize || slotItem.stackSize || 64;
    return slotItem.count < maxStack;
}

function createFarmingPlugin(pluginOptions = {}) {
    const homeFilePath =
        pluginOptions.homeFilePath === undefined
            ? path.join(__dirname, 'home.json')
            : pluginOptions.homeFilePath;
    const idlePollMs = pluginOptions.idlePollMs ?? FARM_IDLE_POLL_MS;
    const idleHomeReturnPolls =
        pluginOptions.idleHomeReturnPolls ?? IDLE_HOME_RETURN_POLLS;
    const idleHomeReturnDistance =
        pluginOptions.idleHomeReturnDistance ?? IDLE_HOME_RETURN_DISTANCE;
    const openTimeoutMs =
        pluginOptions.openTimeoutMs ?? CONTAINER_OPEN_TIMEOUT_MS;
    const stallTimeoutMs =
        pluginOptions.stallTimeoutMs ?? NAVIGATION_STALL_TIMEOUT_MS;

    return function farming(bot) {
        let request = 0;
        let previousMovements;
        let movementsSaved = false;
        let home = loadHomeFromDisk(homeFilePath);

        const activeCancels = new Set();
        const bredCooldownMap = new Map();
        const unreachableCrops = new Map();
        const recentlyHandled = new Map();
        const trampledQueue = new Map();
        const trampledCooldown = new Map();
        let warnedMissingHoe = false;

        let activeWindow = null;
        let activeWindowTracksBotCurrent = false;
        let activeWindowClosed = false;
        let lastCursorSourceSlot = null;
        let cleanupChain = Promise.resolve({ ok: true });

        if (typeof bot.on === 'function') {
            bot.on('windowClose', (closedWin) => {
                if (closedWin && closedWin === activeWindow) {
                    activeWindowClosed = true;
                }
            });
        }

        bot.farming = {
            active: false,
            currentTask: null,
            getHome: () => (home ? { ...home } : null),
            hasHome: () => Boolean(home),
            setHome,
            startFarm,
            harvest,
            plant,
            breed,
            shear,
            deposit,
            stop,
        };

        function registerCancel(fn) {
            activeCancels.add(fn);
            return () => activeCancels.delete(fn);
        }

        function fireAllCancels() {
            const snapshot = Array.from(activeCancels);
            activeCancels.clear();
            for (const cancelFn of snapshot) {
                try {
                    cancelFn();
                } catch {
                    // Ignore individual cancel callback errors.
                }
            }
        }

        function cancellableSleep(ms, currentRequest) {
            if (currentRequest !== request) return Promise.resolve(false);
            return new Promise((resolve) => {
                let settled = false;
                let unregister = () => {};
                const finish = (completed) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    unregister();
                    resolve(completed && currentRequest === request);
                };
                const timer = setTimeout(() => finish(true), ms);
                if (typeof timer.unref === 'function') timer.unref();
                unregister = registerCancel(() => finish(false));
            });
        }

        async function waitTicks(ticks, currentRequest) {
            if (currentRequest !== request) return false;
            if (typeof bot.waitForTicks === 'function') {
                return new Promise((resolve) => {
                    let settled = false;
                    let unregister = () => {};
                    const finish = (ok) => {
                        if (settled) return;
                        settled = true;
                        unregister();
                        resolve(ok && currentRequest === request);
                    };
                    unregister = registerCancel(() => finish(false));
                    Promise.resolve(bot.waitForTicks(ticks)).then(
                        () => finish(true),
                        () => finish(false),
                    );
                });
            }
            return cancellableSleep(ticks * 50, currentRequest);
        }

        function getInventoryItems() {
            if (typeof bot.inventory?.items === 'function') {
                return bot.inventory.items();
            }
            return (bot.inventory?.slots || []).slice(1).filter(Boolean);
        }

        function isInventoryFull() {
            if (typeof bot.inventory?.emptySlotCount === 'function') {
                return bot.inventory.emptySlotCount() === 0;
            }
            const slots = bot.inventory?.slots;
            if (Array.isArray(slots) && slots.length >= 45) {
                for (let i = 9; i < 45; i++) {
                    if (!slots[i]) return false;
                }
                return true;
            }
            return getInventoryItems().length >= 36;
        }

        function countItemsByName(itemName) {
            let total = 0;
            for (const item of getInventoryItems()) {
                if (item && item.name === itemName) {
                    total += item.count;
                }
            }
            return total;
        }

        function findInventoryItemByName(itemName) {
            return (
                getInventoryItems().find(
                    (item) => item && item.name === itemName && item.count > 0,
                ) || null
            );
        }

        function applyFarmerMovements() {
            if (!movementsSaved) {
                previousMovements = bot.pathfinder.movements;
                movementsSaved = true;
            }
            const movements = new Movements(bot);
            movements.canDig = false;
            movements.allowParkour = false;
            movements.allow1by1towers = false;
            movements.scafoldingBlocks = [];
            bot.pathfinder.setMovements(movements);
        }

        function restoreMovements() {
            if (movementsSaved) {
                bot.pathfinder.setMovements(previousMovements);
                previousMovements = undefined;
                movementsSaved = false;
            }
        }

        function verifyHomeAccess() {
            if (!home) {
                bot.chat(HOME_NOT_SET_MESSAGE);
                return false;
            }
            const currentDim = getCurrentDimension(bot);
            if (currentDim === null) {
                bot.chat(
                    'Cannot return home or deposit: current dimension is unknown.',
                );
                return false;
            }
            if (currentDim !== home.dimension) {
                bot.chat(
                    `Home is in ${home.dimension}, but I am in ${currentDim}.`,
                );
                return false;
            }
            return true;
        }

        function setHome() {
            if (bot.isSleeping) {
                bot.chat('I cannot set home while sleeping.');
                return false;
            }
            if (bot.farming.active) {
                bot.chat('I am busy. Use "stop farm" first.');
                return false;
            }
            const currentGoal =
                bot.pathfinder?.goal !== undefined
                    ? bot.pathfinder.goal
                    : Array.isArray(bot.pathfinder?.goals) &&
                        bot.pathfinder.goals.length > 0
                      ? bot.pathfinder.goals.at(-1).goal
                      : null;

            if (bot.pathfinder?.isMoving?.() || currentGoal !== null) {
                bot.chat(
                    'Cannot set home while moving. Stop current movement first.',
                );
                return false;
            }

            const currentDim = getCurrentDimension(bot);
            if (currentDim === null) {
                bot.chat('Cannot set home: current dimension is unknown.');
                return false;
            }

            const floored = bot.entity.position.floored();
            const nextHome = {
                x: floored.x || 0,
                y: floored.y || 0,
                z: floored.z || 0,
                dimension: currentDim,
            };

            try {
                saveHomeToDisk(homeFilePath, nextHome);
            } catch (error) {
                console.error('Could not save home.json:', error);
                bot.chat('Could not save home coordinates.');
                return false;
            }

            home = nextHome;
            bot.chat(`Home set to (${home.x}, ${home.y}, ${home.z}).`);
            return true;
        }

        async function navigateTo(goal, currentRequest, options = {}) {
            if (currentRequest !== request) return false;

            const prevThinkTimeout = bot.pathfinder.thinkTimeout;
            if (options.thinkTimeout !== undefined) {
                bot.pathfinder.thinkTimeout = options.thinkTimeout;
            }

            let lastPos = bot.entity.position.floored
                ? new Vec3(
                      bot.entity.position.x,
                      bot.entity.position.y,
                      bot.entity.position.z,
                  )
                : bot.entity.position;
            let lastProgressAt = Date.now();
            let unregister = () => {};
            let stallTimer = null;

            try {
                const outcome = await new Promise((resolve) => {
                    let settled = false;
                    const finish = (ok) => {
                        if (settled) return;
                        settled = true;
                        if (stallTimer) clearInterval(stallTimer);
                        unregister();
                        resolve(ok && currentRequest === request);
                    };

                    unregister = registerCancel(() => {
                        bot.pathfinder.setGoal(null);
                        finish(false);
                    });

                    stallTimer = setInterval(() => {
                        const cur = bot.entity.position;
                        const moved = cur.distanceTo(lastPos);
                        if (moved >= 0.4) {
                            lastPos = new Vec3(cur.x, cur.y, cur.z);
                            lastProgressAt = Date.now();
                        } else if (
                            Date.now() - lastProgressAt >
                            stallTimeoutMs
                        ) {
                            bot.pathfinder.setGoal(null);
                            finish(false);
                        }
                    }, 500);
                    if (typeof stallTimer.unref === 'function') {
                        stallTimer.unref();
                    }

                    Promise.resolve(bot.pathfinder.goto(goal)).then(
                        () => finish(true),
                        () => finish(false),
                    );
                });

                return outcome;
            } finally {
                if (options.thinkTimeout !== undefined) {
                    bot.pathfinder.thinkTimeout = prevThinkTimeout;
                }
            }
        }

        function isContainerCurrentlyOpen(chestWindow) {
            if (!chestWindow) return false;
            if (activeWindow === chestWindow && activeWindowClosed) {
                return false;
            }
            if (activeWindowTracksBotCurrent && activeWindow === chestWindow) {
                return bot.currentWindow === chestWindow;
            }
            if (bot.currentWindow === chestWindow) return true;
            return activeWindow === chestWindow && !activeWindowClosed;
        }

        async function safeCloseContainer(chestWindow, preferredSourceSlot) {
            if (!chestWindow) return { ok: true };

            if (!isContainerCurrentlyOpen(chestWindow)) {
                if (activeWindow === chestWindow) {
                    activeWindow = null;
                    activeWindowTracksBotCurrent = false;
                    activeWindowClosed = false;
                    lastCursorSourceSlot = null;
                }
                return { ok: true };
            }

            const invStart = chestWindow.inventoryStart ?? 27;
            const invEnd = chestWindow.inventoryEnd ?? invStart + 36;

            async function tryClickSlot(slotIndex) {
                if (!chestWindow.selectedItem) return true;
                const beforeCount = chestWindow.selectedItem.count;
                const beforeType = chestWindow.selectedItem.type;
                await bot.clickWindow(slotIndex, 0, 0);
                if (!chestWindow.selectedItem) return true;
                return (
                    chestWindow.selectedItem.type !== beforeType ||
                    chestWindow.selectedItem.count < beforeCount
                );
            }

            if (chestWindow.selectedItem) {
                try {
                    // Priority 1: restore into the exact original source slot.
                    if (
                        Number.isInteger(preferredSourceSlot) &&
                        preferredSourceSlot >= invStart &&
                        preferredSourceSlot < invEnd &&
                        canSlotAcceptCursorItem(
                            chestWindow.slots?.[preferredSourceSlot],
                            chestWindow.selectedItem,
                        )
                    ) {
                        await tryClickSlot(preferredSourceSlot);
                    }

                    // Priority 2a: merge into compatible partial stacks in player inventory.
                    for (
                        let s = invStart;
                        s < invEnd && chestWindow.selectedItem;
                        s++
                    ) {
                        const slotItem = chestWindow.slots?.[s];
                        if (
                            slotItem &&
                            canSlotAcceptCursorItem(
                                slotItem,
                                chestWindow.selectedItem,
                            )
                        ) {
                            const progressed = await tryClickSlot(s);
                            if (!progressed) break;
                        }
                    }

                    // Priority 2b: place into empty slot in player inventory.
                    for (
                        let s = invStart;
                        s < invEnd && chestWindow.selectedItem;
                        s++
                    ) {
                        if (!chestWindow.slots?.[s]) {
                            const progressed = await tryClickSlot(s);
                            if (!progressed) break;
                        }
                    }

                    // Priority 3: place into compatible/empty slot in the open container.
                    for (
                        let s = 0;
                        s < invStart && chestWindow.selectedItem;
                        s++
                    ) {
                        const slotItem = chestWindow.slots?.[s];
                        if (
                            slotItem &&
                            canSlotAcceptCursorItem(
                                slotItem,
                                chestWindow.selectedItem,
                            )
                        ) {
                            const progressed = await tryClickSlot(s);
                            if (!progressed) break;
                        }
                    }
                    for (
                        let s = 0;
                        s < invStart && chestWindow.selectedItem;
                        s++
                    ) {
                        if (!chestWindow.slots?.[s]) {
                            const progressed = await tryClickSlot(s);
                            if (!progressed) break;
                        }
                    }
                } catch (recoverError) {
                    console.error(
                        'Failed while restoring cursor item:',
                        recoverError,
                    );
                }
            }

            // Never close the container or send close_window while an item remains on cursor.
            if (chestWindow.selectedItem) {
                console.error(
                    'Refusing to close container: item remains on cursor and no safe slot is available.',
                );
                bot.chat(
                    'Cannot safely close chest: an item is still on the cursor and no free slot is available. Stopping operation.',
                );
                return { ok: false, reason: 'cursor_not_restored' };
            }

            if (!isContainerCurrentlyOpen(chestWindow)) {
                if (activeWindow === chestWindow) {
                    activeWindow = null;
                    activeWindowTracksBotCurrent = false;
                    activeWindowClosed = false;
                    lastCursorSourceSlot = null;
                }
                return { ok: true };
            }

            // Invoke exactly one close method to avoid duplicate close_window packets.
            try {
                if (typeof chestWindow.close === 'function') {
                    await chestWindow.close();
                } else if (typeof bot.closeWindow === 'function') {
                    await bot.closeWindow(chestWindow);
                }
                if (activeWindow === chestWindow) {
                    activeWindow = null;
                    activeWindowTracksBotCurrent = false;
                    activeWindowClosed = true;
                    lastCursorSourceSlot = null;
                }
                return { ok: true };
            } catch (closeError) {
                if (activeWindow === chestWindow) {
                    activeWindow = null;
                    activeWindowTracksBotCurrent = false;
                    lastCursorSourceSlot = null;
                }
                console.error('Container close failed:', closeError);
                bot.chat('Failed to close chest safely. Stopping operation.');
                return { ok: false, reason: 'close_failed', error: closeError };
            }
        }

        function enqueueCloseActiveWindow() {
            const win = activeWindow;
            const srcSlot = lastCursorSourceSlot;
            if (!win) return cleanupChain;

            cleanupChain = cleanupChain
                .catch(() => ({ ok: false }))
                .then(() => safeCloseContainer(win, srcSlot));
            return cleanupChain;
        }

        async function openContainerSafely(chestBlock, currentRequest) {
            if (currentRequest !== request) return null;

            let timedOutOrCancelled = false;
            let unregister = () => {};
            let timer = null;

            const openPromise = Promise.resolve().then(() =>
                bot.openContainer(chestBlock),
            );

            openPromise.then(
                (lateWin) => {
                    if (
                        (timedOutOrCancelled || currentRequest !== request) &&
                        lateWin
                    ) {
                        activeWindow = lateWin;
                        activeWindowClosed = false;
                        activeWindowTracksBotCurrent =
                            bot.currentWindow === lateWin;
                        void enqueueCloseActiveWindow();
                    }
                },
                () => {},
            );

            try {
                const win = await new Promise((resolve, reject) => {
                    let settled = false;
                    const finish = (err, res) => {
                        if (settled) return;
                        settled = true;
                        if (timer) clearTimeout(timer);
                        unregister();
                        if (err) reject(err);
                        else resolve(res);
                    };

                    unregister = registerCancel(() => {
                        timedOutOrCancelled = true;
                        finish(new Error('Container open cancelled'));
                    });

                    timer = setTimeout(() => {
                        timedOutOrCancelled = true;
                        finish(new Error('Timed out opening container'));
                    }, openTimeoutMs);
                    if (typeof timer.unref === 'function') timer.unref();

                    openPromise.then(
                        (w) => finish(null, w),
                        (err) => finish(err),
                    );
                });

                if (currentRequest !== request) {
                    if (win) {
                        activeWindow = win;
                        activeWindowClosed = false;
                        activeWindowTracksBotCurrent =
                            bot.currentWindow === win;
                        await enqueueCloseActiveWindow();
                    }
                    return null;
                }

                activeWindow = win;
                activeWindowClosed = false;
                activeWindowTracksBotCurrent = bot.currentWindow === win;
                lastCursorSourceSlot = null;
                return win;
            } catch {
                return null;
            }
        }

        function getDoubleChestPartnerOffset(props) {
            const chestType = props?.type;
            const facing = props?.facing;
            if (
                !chestType ||
                chestType === 'single' ||
                !['left', 'right'].includes(chestType)
            ) {
                return null;
            }
            // In Minecraft 1.13+: when looking at the chest front (opposite facing),
            // 'left' half connects to 'right' half along a perpendicular axis.
            const offsets = {
                north: chestType === 'left' ? [1, 0] : [-1, 0],
                south: chestType === 'left' ? [-1, 0] : [1, 0],
                west: chestType === 'left' ? [0, -1] : [0, 1],
                east: chestType === 'left' ? [0, 1] : [0, -1],
            };
            return offsets[facing] || null;
        }

        function isChestBlockedAbove(pos) {
            const above = bot.blockAt(pos.offset(0, 1, 0));
            if (!above) return false;
            return (
                above.boundingBox === 'block' &&
                above.name !== 'chest' &&
                above.name !== 'trapped_chest'
            );
        }

        function findChestsNearHome(targetBlockName) {
            if (!home) return [];
            const homeVec = new Vec3(home.x, home.y, home.z);
            const targetId = bot.registry?.blocksByName?.[targetBlockName]?.id;
            const rawPositions =
                typeof bot.findBlocks === 'function'
                    ? bot.findBlocks({
                          matching:
                              targetId !== undefined
                                  ? targetId
                                  : (b) => b && b.name === targetBlockName,
                          point: homeVec,
                          maxDistance: HOME_CHEST_RADIUS,
                          count: 64,
                      })
                    : [];

            const sorted = rawPositions
                .map((p) =>
                    p instanceof Vec3 ? p : new Vec3(p.x, p.y, p.z),
                )
                .sort((a, b) => a.distanceTo(homeVec) - b.distanceTo(homeVec));

            const seenContainers = new Set();
            const result = [];

            for (const pos of sorted) {
                const block = bot.blockAt(pos);
                if (!block || block.name !== targetBlockName) continue;
                if (isChestBlockedAbove(pos)) continue;

                const props = block.getProperties?.() || {};
                const partnerDelta = getDoubleChestPartnerOffset(props);
                let canonical = posKey(pos);

                if (partnerDelta) {
                    const partnerPos = pos.offset(
                        partnerDelta[0],
                        0,
                        partnerDelta[1],
                    );
                    const partnerBlock = bot.blockAt(partnerPos);
                    if (
                        partnerBlock &&
                        partnerBlock.name === targetBlockName
                    ) {
                        if (isChestBlockedAbove(partnerPos)) continue;
                        const k1 = posKey(pos);
                        const k2 = posKey(partnerPos);
                        canonical = k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`;
                    }
                }

                if (seenContainers.has(canonical)) continue;
                seenContainers.add(canonical);
                result.push(block);
            }

            return result;
        }

        function computeExcessByCategory(category) {
            const totals = new Map();
            for (const item of getInventoryItems()) {
                if (!item || typeof item.name !== 'string' || item.count <= 0) {
                    continue;
                }
                if (isProtectedFarmerTool(item.name)) continue;

                if (
                    category === 'harvest' &&
                    isHarvestChestItem(item.name) &&
                    !isSeedChestItem(item.name)
                ) {
                    totals.set(
                        item.name,
                        (totals.get(item.name) || 0) + item.count,
                    );
                } else if (
                    category === 'seeds' &&
                    isSeedChestItem(item.name)
                ) {
                    totals.set(
                        item.name,
                        (totals.get(item.name) || 0) + item.count,
                    );
                }
            }

            const excess = new Map();
            for (const [name, count] of totals.entries()) {
                const reserve = RESERVE_LIMITS[name] || 0;
                if (count > reserve) {
                    excess.set(name, count - reserve);
                }
            }
            return excess;
        }

        function getChestFreeCapacity(chestWindow, sampleItem) {
            const invStart = chestWindow.inventoryStart ?? 27;
            const maxStack = sampleItem.stackSize || 64;
            let capacity = 0;

            for (let i = 0; i < invStart; i++) {
                const slotItem = chestWindow.slots?.[i];
                if (!slotItem) {
                    capacity += maxStack;
                } else if (
                    slotItem.type === sampleItem.type &&
                    (slotItem.metadata ?? 0) === (sampleItem.metadata ?? 0) &&
                    slotItem.count < maxStack
                ) {
                    capacity += maxStack - slotItem.count;
                }
            }
            return capacity;
        }

        function findPlayerSlotInWindow(chestWindow, itemName) {
            const invStart = chestWindow.inventoryStart ?? 27;
            const invEnd = chestWindow.inventoryEnd ?? invStart + 36;
            if (Array.isArray(chestWindow.slots)) {
                for (let s = invStart; s < invEnd; s++) {
                    const it = chestWindow.slots[s];
                    if (it && it.name === itemName && it.count > 0) {
                        return { item: it, slot: s };
                    }
                }
            }
            const invItem = findInventoryItemByName(itemName);
            if (!invItem) return null;
            return { item: invItem, slot: invItem.slot ?? null };
        }

        async function depositCategoryAtHome(
            category,
            targetBlockName,
            chestLabel,
            currentRequest,
        ) {
            const initialExcess = computeExcessByCategory(category);
            let initialTotal = 0;
            for (const c of initialExcess.values()) initialTotal += c;
            if (initialTotal === 0) {
                return {
                    hadItems: false,
                    deposited: 0,
                    remaining: 0,
                    fatal: false,
                };
            }

            const chests = findChestsNearHome(targetBlockName);
            if (chests.length === 0) {
                bot.chat(
                    `No ${chestLabel} (${targetBlockName}) found near home.`,
                );
                return {
                    hadItems: true,
                    deposited: 0,
                    remaining: initialTotal,
                    missingChest: true,
                    fatal: false,
                };
            }

            let depositedTotal = 0;

            for (const chestBlock of chests) {
                if (currentRequest !== request) {
                    return {
                        hadItems: true,
                        deposited: depositedTotal,
                        remaining: 0,
                        cancelled: true,
                        fatal: false,
                    };
                }

                const pendingNow = computeExcessByCategory(category);
                let pendingSum = 0;
                for (const c of pendingNow.values()) pendingSum += c;
                if (pendingSum === 0) break;

                if (
                    bot.entity.position.distanceTo(
                        chestBlock.position.offset(0.5, 0.5, 0.5),
                    ) > 4
                ) {
                    const reached = await navigateTo(
                        new GoalNear(
                            chestBlock.position.x,
                            chestBlock.position.y,
                            chestBlock.position.z,
                            3,
                        ),
                        currentRequest,
                    );
                    if (currentRequest !== request) {
                        return {
                            hadItems: true,
                            deposited: depositedTotal,
                            remaining: pendingSum,
                            cancelled: true,
                            fatal: false,
                        };
                    }
                    if (!reached) continue;
                }

                const liveChest = bot.blockAt(chestBlock.position);
                if (!liveChest || liveChest.name !== targetBlockName) continue;

                const chestWindow = await openContainerSafely(
                    liveChest,
                    currentRequest,
                );
                if (!chestWindow) {
                    if (currentRequest !== request) {
                        return {
                            hadItems: true,
                            deposited: depositedTotal,
                            remaining: pendingSum,
                            cancelled: true,
                            fatal: false,
                        };
                    }
                    continue;
                }

                let closeResult = { ok: true };
                try {
                    const excessEntries = Array.from(
                        computeExcessByCategory(category).entries(),
                    );
                    for (const [itemName, totalExcess] of excessEntries) {
                        let leftToDeposit = totalExcess;
                        while (leftToDeposit > 0) {
                            if (currentRequest !== request) break;

                            const found = findPlayerSlotInWindow(
                                chestWindow,
                                itemName,
                            );
                            if (!found) break;

                            const freeCap = getChestFreeCapacity(
                                chestWindow,
                                found.item,
                            );
                            if (freeCap <= 0) break;

                            const moveCount = Math.min(
                                leftToDeposit,
                                found.item.count,
                                freeCap,
                            );
                            if (moveCount <= 0) break;

                            lastCursorSourceSlot = found.slot;
                            await chestWindow.deposit(
                                found.item.type,
                                null,
                                moveCount,
                            );
                            if (!chestWindow.selectedItem) {
                                lastCursorSourceSlot = null;
                            }
                            depositedTotal += moveCount;
                            leftToDeposit -= moveCount;
                        }
                        if (currentRequest !== request) break;
                    }
                } catch (depositError) {
                    console.error(
                        `Error depositing into ${targetBlockName}:`,
                        depositError,
                    );
                } finally {
                    closeResult = await safeCloseContainer(
                        chestWindow,
                        lastCursorSourceSlot,
                    );
                }

                if (!closeResult.ok) {
                    return {
                        hadItems: true,
                        deposited: depositedTotal,
                        remaining: 0,
                        fatal: true,
                    };
                }
            }

            const remainingMap = computeExcessByCategory(category);
            let remainingTotal = 0;
            for (const c of remainingMap.values()) remainingTotal += c;

            if (remainingTotal > 0 && currentRequest === request) {
                bot.chat(
                    `The ${chestLabel} (${targetBlockName}) near home is full; kept remaining items in inventory.`,
                );
            }

            return {
                hadItems: true,
                deposited: depositedTotal,
                remaining: remainingTotal,
                fatal: false,
            };
        }

        async function performDepositAtHome(currentRequest) {
            if (!verifyHomeAccess()) {
                return { ok: false, reason: 'invalid_home' };
            }

            const harvestExcess = computeExcessByCategory('harvest');
            const seedExcess = computeExcessByCategory('seeds');
            let totalToDeposit = 0;
            for (const c of harvestExcess.values()) totalToDeposit += c;
            for (const c of seedExcess.values()) totalToDeposit += c;

            const homeVec = new Vec3(home.x, home.y, home.z);
            if (bot.entity.position.distanceTo(homeVec) > 3) {
                const reachedHome = await navigateTo(
                    new GoalNear(home.x, home.y, home.z, 2),
                    currentRequest,
                    { thinkTimeout: 10_000 },
                );
                if (currentRequest !== request) {
                    return { ok: false, cancelled: true };
                }
                if (!reachedHome) {
                    bot.chat('Could not reach home base to deposit items.');
                    return { ok: false, reason: 'unreachable_home' };
                }
            }

            if (!verifyHomeAccess()) {
                return { ok: false, reason: 'invalid_home' };
            }

            if (totalToDeposit === 0) {
                return { ok: true, deposited: 0, nothingToDeposit: true };
            }

            const harvestRes = await depositCategoryAtHome(
                'harvest',
                'chest',
                'harvest chest',
                currentRequest,
            );
            if (harvestRes.fatal) {
                return { ok: false, fatal: true };
            }
            if (currentRequest !== request) {
                return { ok: false, cancelled: true };
            }

            const seedsRes = await depositCategoryAtHome(
                'seeds',
                'trapped_chest',
                'seed chest',
                currentRequest,
            );
            if (seedsRes.fatal) {
                return { ok: false, fatal: true };
            }
            if (currentRequest !== request) {
                return { ok: false, cancelled: true };
            }

            return {
                ok: true,
                deposited: harvestRes.deposited + seedsRes.deposited,
                nothingToDeposit: false,
            };
        }

        async function collectNearbyDrops(
            centerPos,
            currentRequest,
            itemFilter = null,
        ) {
            const attemptedDrops = new Set();
            while (currentRequest === request && !isInventoryFull()) {
                const drop = bot.nearestEntity((entity) => {
                    if (!entity || attemptedDrops.has(entity.id)) return false;
                    const dropped =
                        entity.getDroppedItem?.() ||
                        (entity.name === 'item' ? entity.droppedItem : null);
                    if (!dropped) {
                        if (entity.name !== 'item' || itemFilter) return false;
                    } else if (itemFilter && !itemFilter(dropped)) {
                        return false;
                    }
                    if (entity.position.distanceTo(centerPos) > 5) return false;
                    if (
                        Math.abs(entity.position.y - bot.entity.position.y) >
                        MAX_DROP_HEIGHT_DIFF
                    ) {
                        return false;
                    }
                    return true;
                });

                if (!drop) break;
                attemptedDrops.add(drop.id);

                await navigateTo(new GoalFollow(drop, 1), currentRequest);
                if (currentRequest !== request) return;
                if (drop.isValid !== false && bot.entities?.[drop.id]) {
                    await waitTicks(1, currentRequest);
                }
            }
        }

        function findHoe() {
            return pickBestHoe(getInventoryItems());
        }

        async function tillSoilIfPossible(soilPos, currentRequest) {
            if (currentRequest !== request) return false;
            const soilBlock = bot.blockAt(soilPos);
            const aboveBlock = bot.blockAt(soilPos.offset(0, 1, 0));
            if (!isAirLike(aboveBlock)) return false;
            if (soilBlock && soilBlock.name === 'farmland') return true;
            if (!soilBlock || soilBlock.name !== 'dirt') return false;

            const hoe = findHoe();
            if (!hoe) {
                if (!warnedMissingHoe) {
                    warnedMissingHoe = true;
                    bot.chat(NO_HOE_MESSAGE);
                }
                return false;
            }

            if (
                bot.entity.position.distanceTo(soilPos.offset(0.5, 1, 0.5)) >
                4.5
            ) {
                const reached = await navigateTo(
                    new GoalNear(soilPos.x, soilPos.y + 1, soilPos.z, 2),
                    currentRequest,
                );
                if (!reached || currentRequest !== request) return false;
            }

            const recheckSoil = bot.blockAt(soilPos);
            const recheckAbove = bot.blockAt(soilPos.offset(0, 1, 0));
            const liveHoe = findHoe();
            if (!isAirLike(recheckAbove)) return false;
            if (recheckSoil && recheckSoil.name === 'farmland') return true;
            if (!recheckSoil || recheckSoil.name !== 'dirt' || !liveHoe) {
                return false;
            }

            try {
                if (bot.heldItem?.name !== liveHoe.name) {
                    await bot.equip(liveHoe, 'hand');
                    if (currentRequest !== request) return false;
                }
                if (typeof bot.lookAt === 'function') {
                    await bot.lookAt(
                        recheckSoil.position.offset(0.5, 1, 0.5),
                        true,
                    );
                    if (currentRequest !== request) return false;
                }
                if (typeof bot.activateBlock === 'function') {
                    await bot.activateBlock(
                        recheckSoil,
                        new Vec3(0, 1, 0),
                        new Vec3(0.5, 1, 0.5),
                    );
                } else {
                    return false;
                }
                if (currentRequest !== request) return false;

                for (let i = 0; i < 6; i++) {
                    if (bot.blockAt(soilPos)?.name === 'farmland') {
                        return true;
                    }
                    await waitTicks(1, currentRequest);
                    if (currentRequest !== request) return false;
                }
                return bot.blockAt(soilPos)?.name === 'farmland';
            } catch {
                return false;
            }
        }

        async function replantIfPossible(pos, spec, currentRequest) {
            if (currentRequest !== request) return false;
            const aboveBlock = bot.blockAt(pos);
            let soilBlock = bot.blockAt(pos.offset(0, -1, 0));
            if (!isAirLike(aboveBlock) || !soilBlock) {
                return false;
            }
            if (spec.soil === 'farmland' && soilBlock.name === 'dirt') {
                const tilled = await tillSoilIfPossible(
                    soilBlock.position,
                    currentRequest,
                );
                if (!tilled || currentRequest !== request) return false;
                soilBlock = bot.blockAt(pos.offset(0, -1, 0));
            }
            if (!soilBlock || soilBlock.name !== spec.soil) {
                return false;
            }

            const seedItem = findInventoryItemByName(spec.seedItem);
            if (!seedItem) return false;

            if (
                bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 4.5
            ) {
                const reached = await navigateTo(
                    new GoalNear(pos.x, pos.y, pos.z, 2),
                    currentRequest,
                );
                if (!reached || currentRequest !== request) return false;
            }

            const recheckAbove = bot.blockAt(pos);
            let recheckSoil = bot.blockAt(pos.offset(0, -1, 0));
            if (
                spec.soil === 'farmland' &&
                isAirLike(recheckAbove) &&
                recheckSoil?.name === 'dirt'
            ) {
                const tilled = await tillSoilIfPossible(
                    recheckSoil.position,
                    currentRequest,
                );
                if (!tilled || currentRequest !== request) return false;
                recheckSoil = bot.blockAt(pos.offset(0, -1, 0));
            }
            const liveSeed = findInventoryItemByName(spec.seedItem);
            if (
                !isAirLike(recheckAbove) ||
                !recheckSoil ||
                recheckSoil.name !== spec.soil ||
                !liveSeed
            ) {
                return false;
            }

            try {
                if (bot.heldItem?.name !== liveSeed.name) {
                    await bot.equip(liveSeed, 'hand');
                    if (currentRequest !== request) return false;
                }
                if (typeof bot.lookAt === 'function') {
                    await bot.lookAt(
                        recheckSoil.position.offset(0.5, 1, 0.5),
                        true,
                    );
                    if (currentRequest !== request) return false;
                }
                await bot.placeBlock(recheckSoil, new Vec3(0, 1, 0));
                if (currentRequest !== request) return false;
                const planted = bot.blockAt(pos);
                return Boolean(planted && planted.name === spec.blockName);
            } catch {
                return false;
            }
        }

        async function autoDepositAndReturn(
            currentRequest,
            resumePos,
            pendingReplant = null,
        ) {
            const depositRes = await performDepositAtHome(currentRequest);
            if (currentRequest !== request) return false;

            if (!depositRes.ok) {
                if (depositRes.fatal) {
                    request++;
                    bot.farming.active = false;
                    bot.farming.currentTask = null;
                    restoreMovements();
                    return false;
                }
                await finishTaskCleanly();
                return false;
            }

            if (isInventoryFull()) {
                bot.chat(
                    'Inventory is still full after checking home chests. Stopping task.',
                );
                await finishTaskCleanly();
                return false;
            }

            const returned = await navigateTo(
                new GoalNear(resumePos.x, resumePos.y, resumePos.z, 2),
                currentRequest,
                { thinkTimeout: 10_000 },
            );
            if (currentRequest !== request) return false;
            if (!returned) {
                bot.chat('Could not return to the field after depositing.');
                await finishTaskCleanly();
                return false;
            }

            await collectNearbyDrops(resumePos, currentRequest);
            if (currentRequest !== request) return false;

            if (pendingReplant) {
                await replantIfPossible(
                    pendingReplant.pos,
                    pendingReplant.spec,
                    currentRequest,
                );
                if (currentRequest !== request) return false;
            }

            return true;
        }

        function pruneMaps() {
            const now = Date.now();
            for (const [k, ts] of unreachableCrops.entries()) {
                if (now - ts >= UNREACHABLE_COOLDOWN_MS) {
                    unreachableCrops.delete(k);
                }
            }
            for (const [k, ts] of recentlyHandled.entries()) {
                if (now - ts >= RECENTLY_HANDLED_MS) {
                    recentlyHandled.delete(k);
                }
            }
            for (const [id, until] of bredCooldownMap.entries()) {
                if (now >= until) {
                    bredCooldownMap.delete(id);
                }
            }
            for (const [k, ts] of trampledCooldown.entries()) {
                if (now - ts >= TRAMPLED_COOLDOWN_MS) {
                    trampledCooldown.delete(k);
                }
            }
        }

        function findTrampledFarmland(centerPos, radius) {
            pruneMaps();
            const dirtId = bot.registry?.blocksByName?.dirt?.id;
            const isEligibleTrampled = (block) => {
                if (!block || !block.position) return false;
                const k = posKey(block.position);
                if (trampledCooldown.has(k) || trampledQueue.has(k)) {
                    return false;
                }
                return isTrampledFarmlandCandidate(bot, block.position);
            };
            const rawPositions =
                typeof bot.findBlocks === 'function'
                    ? bot.findBlocks({
                          matching:
                              dirtId !== undefined
                                  ? dirtId
                                  : (b) => b && b.name === 'dirt',
                          useExtraInfo: isEligibleTrampled,
                          point: centerPos,
                          maxDistance: radius,
                          count: 128,
                      })
                    : [];

            const botPos = bot.entity.position;
            return rawPositions
                .map((p) =>
                    p instanceof Vec3 ? p : new Vec3(p.x, p.y, p.z),
                )
                .filter((p) => {
                    if (p.distanceTo(centerPos) > radius) return false;
                    const k = posKey(p);
                    if (trampledCooldown.has(k) || trampledQueue.has(k)) {
                        return false;
                    }
                    return isTrampledFarmlandCandidate(bot, p);
                })
                .sort((a, b) => a.distanceTo(botPos) - b.distanceTo(botPos));
        }

        async function restoreTrampledSpot(soilPos, currentRequest) {
            if (currentRequest !== request) return false;
            const k = posKey(soilPos);
            const cropPos = soilPos.offset(0, 1, 0);
            const soilBlock = bot.blockAt(soilPos);
            const aboveBlock = bot.blockAt(cropPos);
            if (
                !isAirLike(aboveBlock) ||
                !soilBlock ||
                (soilBlock.name !== 'dirt' && soilBlock.name !== 'farmland')
            ) {
                return false;
            }

            if (
                bot.entity.position.distanceTo(cropPos.offset(0.5, 0.5, 0.5)) >
                4.5
            ) {
                const reached = await navigateTo(
                    new GoalNear(cropPos.x, cropPos.y, cropPos.z, 2),
                    currentRequest,
                );
                if (!reached || currentRequest !== request) {
                    if (currentRequest === request) {
                        trampledCooldown.set(k, Date.now());
                    }
                    return false;
                }
            }

            await collectNearbyDrops(cropPos, currentRequest);
            if (currentRequest !== request) return false;

            const spec = inferNeighborCrop(bot, cropPos, (seedName) =>
                Boolean(findInventoryItemByName(seedName)),
            );

            if (bot.blockAt(soilPos)?.name === 'dirt') {
                const tilled = await tillSoilIfPossible(
                    soilPos,
                    currentRequest,
                );
                if (!tilled || currentRequest !== request) {
                    if (currentRequest === request) {
                        trampledCooldown.set(k, Date.now());
                    }
                    return false;
                }
            }

            if (!spec) {
                trampledCooldown.set(k, Date.now());
                return true;
            }

            const planted = await replantIfPossible(
                cropPos,
                spec,
                currentRequest,
            );
            if (currentRequest !== request) return false;

            if (!planted) {
                trampledCooldown.set(k, Date.now());
            } else {
                recentlyHandled.set(posKey(cropPos), Date.now());
            }
            return true;
        }

        function findMatureCropsInRadius(
            centerPos,
            radius,
            countLimit,
            skippedSet = null,
        ) {
            const isEligibleMatureCrop = (block) => {
                if (!isMatureCrop(block)) return false;
                if (!block.position) return true;
                const k = posKey(block.position);
                if (skippedSet && skippedSet.has(k)) return false;
                if (unreachableCrops.has(k) || recentlyHandled.has(k)) {
                    return false;
                }
                return true;
            };

            const rawPositions =
                typeof bot.findBlocks === 'function'
                    ? bot.findBlocks({
                          matching: (block) => isMatureCrop(block),
                          useExtraInfo: isEligibleMatureCrop,
                          point: centerPos,
                          maxDistance: radius,
                          count: countLimit,
                      })
                    : [];

            const botPos = bot.entity.position;
            return rawPositions
                .map((p) =>
                    p instanceof Vec3 ? p : new Vec3(p.x, p.y, p.z),
                )
                .filter((p) => {
                    if (p.distanceTo(centerPos) > radius) return false;
                    const k = posKey(p);
                    if (skippedSet && skippedSet.has(k)) return false;
                    if (unreachableCrops.has(k) || recentlyHandled.has(k)) {
                        return false;
                    }
                    const b = bot.blockAt(p);
                    return isMatureCrop(b);
                })
                .sort((a, b) => a.distanceTo(botPos) - b.distanceTo(botPos));
        }

        function findMatureCrops(centerPos, maxDistance, skippedSet = null) {
            pruneMaps();
            if (maxDistance > NEAR_FARM_SEARCH_DISTANCE) {
                const near = findMatureCropsInRadius(
                    centerPos,
                    NEAR_FARM_SEARCH_DISTANCE,
                    64,
                    skippedSet,
                );
                if (near.length > 0) return near;
            }
            if (maxDistance > MID_FARM_SEARCH_DISTANCE) {
                const mid = findMatureCropsInRadius(
                    centerPos,
                    MID_FARM_SEARCH_DISTANCE,
                    128,
                    skippedSet,
                );
                if (mid.length > 0) return mid;
            }
            if (maxDistance > FARM_SEARCH_MAX_DISTANCE) {
                const far = findMatureCropsInRadius(
                    centerPos,
                    FARM_SEARCH_MAX_DISTANCE,
                    256,
                    skippedSet,
                );
                if (far.length > 0) return far;
            }
            return findMatureCropsInRadius(
                centerPos,
                maxDistance,
                256,
                skippedSet,
            );
        }

        async function finishTaskCleanly() {
            const closeRes = await enqueueCloseActiveWindow();
            bot.pathfinder.setGoal(null);
            if (typeof bot.clearControlStates === 'function') {
                bot.clearControlStates();
            }
            bot.farming.active = false;
            bot.farming.currentTask = null;
            restoreMovements();
            return closeRes;
        }

        async function stop(announce = true) {
            if (!bot.farming.active && !activeWindow) {
                if (announce) bot.chat('I am not farming.');
                return;
            }

            request++;
            fireAllCancels();
            if (typeof bot.stopDigging === 'function') bot.stopDigging();
            bot.pathfinder.setGoal(null);
            if (typeof bot.clearControlStates === 'function') {
                bot.clearControlStates();
            }

            const closeRes = await enqueueCloseActiveWindow();
            bot.farming.active = false;
            bot.farming.currentTask = null;
            restoreMovements();

            if (announce && closeRes?.ok !== false) {
                bot.chat('Stopped farming.');
            }
        }

        async function startFarm() {
            if (bot.farming.active) {
                bot.chat('I am busy. Use "stop farm" first.');
                return;
            }
            if (!verifyHomeAccess()) return;

            await cleanupChain;
            const currentRequest = ++request;
            unreachableCrops.clear();
            recentlyHandled.clear();
            trampledQueue.clear();
            trampledCooldown.clear();
            warnedMissingHoe = false;

            const onBlockUpdate = (oldBlock, newBlock) => {
                if (currentRequest !== request) return;
                if (
                    oldBlock?.name !== 'farmland' ||
                    newBlock?.name !== 'dirt' ||
                    !newBlock.position
                ) {
                    return;
                }
                const soilPos = newBlock.position.floored
                    ? newBlock.position.floored()
                    : new Vec3(
                          Math.floor(newBlock.position.x),
                          Math.floor(newBlock.position.y),
                          Math.floor(newBlock.position.z),
                      );
                if (
                    bot.entity?.position &&
                    soilPos.distanceTo(bot.entity.position) >
                        TRAMPLED_LISTEN_RADIUS
                ) {
                    return;
                }
                const k = posKey(soilPos);
                trampledQueue.set(k, soilPos);
                trampledCooldown.delete(k);
            };

            let removeBlockListener = () => {};
            if (typeof bot.on === 'function') {
                bot.on('blockUpdate', onBlockUpdate);
                const cleanupListener = () => {
                    if (typeof bot.removeListener === 'function') {
                        bot.removeListener('blockUpdate', onBlockUpdate);
                    }
                };
                const unregister = registerCancel(cleanupListener);
                removeBlockListener = () => {
                    unregister();
                    cleanupListener();
                };
            }

            try {
                bot.farming.active = true;
                bot.farming.currentTask = 'farm';
                applyFarmerMovements();
                bot.chat('Starting autonomous farming.');

                let idlePolls = 0;

                while (currentRequest === request) {
                    if (isInventoryFull()) {
                        const resumed = await autoDepositAndReturn(
                            currentRequest,
                            bot.entity.position.floored(),
                            null,
                        );
                        if (!resumed || currentRequest !== request) return;
                    }

                    if (trampledQueue.size > 0) {
                        const botPos = bot.entity.position;
                        let nearestKey = null;
                        let nearestPos = null;
                        let nearestDist = Infinity;
                        for (const [tk, tPos] of trampledQueue.entries()) {
                            const d = tPos.distanceTo(botPos);
                            if (d < nearestDist) {
                                nearestDist = d;
                                nearestKey = tk;
                                nearestPos = tPos;
                            }
                        }
                        if (nearestKey !== null) {
                            idlePolls = 0;
                            trampledQueue.delete(nearestKey);
                            await restoreTrampledSpot(
                                nearestPos,
                                currentRequest,
                            );
                            if (currentRequest !== request) return;
                            continue;
                        }
                    }

                    const candidates = findMatureCrops(
                        bot.entity.position.floored(),
                        AUTO_FARM_SEARCH_MAX_DISTANCE,
                    );

                    if (candidates.length === 0) {
                        const trampledSpots = findTrampledFarmland(
                            bot.entity.position.floored(),
                            TRAMPLED_SCAN_RADIUS,
                        );
                        if (trampledSpots.length > 0) {
                            idlePolls = 0;
                            await restoreTrampledSpot(
                                trampledSpots[0],
                                currentRequest,
                            );
                            if (currentRequest !== request) return;
                            continue;
                        }

                        idlePolls++;
                        if (idlePolls >= idleHomeReturnPolls && home) {
                            const homePos = new Vec3(home.x, home.y, home.z);
                            const currentDim = getCurrentDimension(bot);
                            if (
                                currentDim === home.dimension &&
                                bot.entity.position.distanceTo(homePos) >
                                    idleHomeReturnDistance
                            ) {
                                idlePolls = 0;
                                await navigateTo(
                                    new GoalNear(home.x, home.y, home.z, 3),
                                    currentRequest,
                                );
                                if (currentRequest !== request) return;
                                continue;
                            }
                        }

                        const waited = await cancellableSleep(
                            idlePollMs,
                            currentRequest,
                        );
                        if (!waited || currentRequest !== request) return;
                        continue;
                    }

                    idlePolls = 0;

                    const pos = candidates[0];
                    const k = posKey(pos);
                    let block = bot.blockAt(pos);
                    if (!isMatureCrop(block)) continue;
                    const spec = CROP_BY_BLOCK_NAME[block.name];

                    if (!bot.canDigBlock(block)) {
                        const reached = await navigateTo(
                            new GoalNear(pos.x, pos.y, pos.z, 2),
                            currentRequest,
                        );
                        if (currentRequest !== request) return;
                        if (!reached) {
                            unreachableCrops.set(k, Date.now());
                            continue;
                        }
                    }

                    block = bot.blockAt(pos);
                    if (!isMatureCrop(block)) continue;
                    if (!bot.canDigBlock(block)) {
                        unreachableCrops.set(k, Date.now());
                        continue;
                    }

                    try {
                        await bot.dig(block, true);
                    } catch {
                        if (currentRequest !== request) return;
                        unreachableCrops.set(k, Date.now());
                        continue;
                    }
                    if (currentRequest !== request) return;

                    if (!isAirLike(bot.blockAt(pos))) {
                        unreachableCrops.set(k, Date.now());
                        continue;
                    }

                    let replanted = false;
                    if (findInventoryItemByName(spec.seedItem)) {
                        replanted = await replantIfPossible(
                            pos,
                            spec,
                            currentRequest,
                        );
                        if (currentRequest !== request) return;
                    }

                    await waitTicks(2, currentRequest);
                    if (currentRequest !== request) return;

                    await collectNearbyDrops(pos, currentRequest);
                    if (currentRequest !== request) return;

                    if (!replanted) {
                        replanted = await replantIfPossible(
                            pos,
                            spec,
                            currentRequest,
                        );
                        if (currentRequest !== request) return;
                    }

                    recentlyHandled.set(k, Date.now());

                    if (isInventoryFull()) {
                        const resumed = await autoDepositAndReturn(
                            currentRequest,
                            pos.floored ? pos.floored() : pos,
                            replanted ? null : { pos, spec },
                        );
                        if (!resumed || currentRequest !== request) return;
                    }
                }
            } catch (error) {
                if (currentRequest !== request) return;
                console.error('Farming error:', error);
                await stop(false);
                bot.chat('An error occurred while farming.');
            } finally {
                removeBlockListener();
            }
        }

        async function harvest(radius = DEFAULT_HARVEST_RADIUS) {
            if (bot.farming.active) {
                bot.chat('I am busy. Use "stop farm" first.');
                return;
            }
            if (
                !Number.isInteger(radius) ||
                radius < 1 ||
                radius > FARM_SEARCH_MAX_DISTANCE
            ) {
                bot.chat(
                    `Usage: harvest [radius] (integer from 1 to ${FARM_SEARCH_MAX_DISTANCE}).`,
                );
                return;
            }
            if (!verifyHomeAccess()) return;

            await cleanupChain;
            const currentRequest = ++request;
            const origin = bot.entity.position.floored();
            const skipped = new Set();
            let harvestedCount = 0;

            try {
                bot.farming.active = true;
                bot.farming.currentTask = 'harvest';
                applyFarmerMovements();

                while (currentRequest === request) {
                    if (isInventoryFull()) {
                        const resumed = await autoDepositAndReturn(
                            currentRequest,
                            bot.entity.position.floored(),
                            null,
                        );
                        if (!resumed || currentRequest !== request) return;
                    }

                    const candidates = findMatureCrops(origin, radius, skipped);
                    if (candidates.length === 0) break;

                    const pos = candidates[0];
                    const k = posKey(pos);
                    let block = bot.blockAt(pos);
                    if (!isMatureCrop(block)) {
                        skipped.add(k);
                        continue;
                    }

                    if (!bot.canDigBlock(block)) {
                        const reached = await navigateTo(
                            new GoalNear(pos.x, pos.y, pos.z, 2),
                            currentRequest,
                        );
                        if (currentRequest !== request) return;
                        if (!reached) {
                            skipped.add(k);
                            continue;
                        }
                    }

                    block = bot.blockAt(pos);
                    if (!isMatureCrop(block)) continue;
                    if (!bot.canDigBlock(block)) {
                        skipped.add(k);
                        continue;
                    }

                    try {
                        await bot.dig(block, true);
                    } catch {
                        if (currentRequest !== request) return;
                        skipped.add(k);
                        continue;
                    }
                    if (currentRequest !== request) return;

                    if (!isAirLike(bot.blockAt(pos))) {
                        skipped.add(k);
                        continue;
                    }

                    harvestedCount++;
                    recentlyHandled.set(k, Date.now());

                    await waitTicks(8, currentRequest);
                    if (currentRequest !== request) return;

                    await collectNearbyDrops(pos, currentRequest);
                    if (currentRequest !== request) return;

                    if (isInventoryFull()) {
                        const resumed = await autoDepositAndReturn(
                            currentRequest,
                            pos.floored ? pos.floored() : pos,
                            null,
                        );
                        if (!resumed || currentRequest !== request) return;
                    }
                }

                if (currentRequest !== request) return;
                await finishTaskCleanly();
                bot.chat(
                    `Finished harvesting (${harvestedCount} crops harvested).`,
                );
            } catch (error) {
                if (currentRequest !== request) return;
                console.error('Harvest error:', error);
                await stop(false);
                bot.chat('An error occurred while harvesting.');
            }
        }

        function pickCropToPlant(requestedCropKey) {
            if (requestedCropKey) {
                const spec = CROPS[requestedCropKey];
                return findInventoryItemByName(spec.seedItem) ? spec : null;
            }
            for (const keyName of PLANT_PRIORITY) {
                const spec = CROPS[keyName];
                if (findInventoryItemByName(spec.seedItem)) {
                    return spec;
                }
            }
            return null;
        }

        function findEmptyFarmland(origin, radius, skipped) {
            const farmlandId = bot.registry?.blocksByName?.farmland?.id;
            const rawPositions =
                typeof bot.findBlocks === 'function'
                    ? bot.findBlocks({
                          matching:
                              farmlandId !== undefined
                                  ? farmlandId
                                  : (b) => b && b.name === 'farmland',
                          point: origin,
                          maxDistance: radius,
                          count: 256,
                      })
                    : [];

            const botPos = bot.entity.position;
            return rawPositions
                .map((p) =>
                    p instanceof Vec3 ? p : new Vec3(p.x, p.y, p.z),
                )
                .filter((p) => {
                    if (p.distanceTo(origin) > radius) return false;
                    if (skipped.has(posKey(p))) return false;
                    const soil = bot.blockAt(p);
                    if (!soil || soil.name !== 'farmland') return false;
                    const above = bot.blockAt(p.offset(0, 1, 0));
                    return isAirLike(above);
                })
                .sort((a, b) => a.distanceTo(botPos) - b.distanceTo(botPos));
        }

        async function plant(cropKey = null) {
            if (bot.farming.active) {
                bot.chat('I am busy. Use "stop farm" first.');
                return;
            }
            if (cropKey !== null && !SUPPORTED_PLANT_CROPS.has(cropKey)) {
                bot.chat(
                    `Unknown crop "${cropKey}". Valid crops: ${PLANT_PRIORITY.join(', ')}.`,
                );
                return;
            }
            if (!verifyHomeAccess()) return;

            if (!pickCropToPlant(cropKey)) {
                if (cropKey) {
                    bot.chat(
                        `I do not have planting material for ${cropKey} (${CROPS[cropKey].seedItem}).`,
                    );
                } else {
                    bot.chat('I do not have any seeds or crops to plant.');
                }
                return;
            }

            await cleanupChain;
            const currentRequest = ++request;
            const origin = bot.entity.position.floored();
            const skipped = new Set();
            let plantedCount = 0;

            try {
                bot.farming.active = true;
                bot.farming.currentTask = 'plant';
                applyFarmerMovements();

                while (currentRequest === request) {
                    const spec = pickCropToPlant(cropKey);
                    if (!spec) break;

                    const targets = findEmptyFarmland(
                        origin,
                        DEFAULT_PLANT_RADIUS,
                        skipped,
                    );
                    if (targets.length === 0) break;

                    const soilPos = targets[0];
                    const cropPos = soilPos.offset(0, 1, 0);
                    const k = posKey(soilPos);

                    if (
                        bot.entity.position.distanceTo(
                            cropPos.offset(0.5, 0.5, 0.5),
                        ) > 4.5
                    ) {
                        const reached = await navigateTo(
                            new GoalNear(cropPos.x, cropPos.y, cropPos.z, 2),
                            currentRequest,
                        );
                        if (currentRequest !== request) return;
                        if (!reached) {
                            skipped.add(k);
                            continue;
                        }
                    }

                    const planted = await replantIfPossible(
                        cropPos,
                        spec,
                        currentRequest,
                    );
                    if (currentRequest !== request) return;

                    if (planted) {
                        plantedCount++;
                    } else {
                        skipped.add(k);
                    }
                }

                if (currentRequest !== request) return;
                await finishTaskCleanly();
                bot.chat(`Finished planting (${plantedCount} planted).`);
            } catch (error) {
                if (currentRequest !== request) return;
                console.error('Planting error:', error);
                await stop(false);
                bot.chat('An error occurred while planting.');
            }
        }

        function findAnimalFoodItem(animalType) {
            const foods = ANIMALS[animalType]?.foods || [];
            for (const foodName of foods) {
                const item = findInventoryItemByName(foodName);
                if (item) return item;
            }
            return null;
        }

        function countAnimalFood(animalType) {
            const foods = new Set(ANIMALS[animalType]?.foods || []);
            let total = 0;
            for (const item of getInventoryItems()) {
                if (item && foods.has(item.name)) {
                    total += item.count;
                }
            }
            return total;
        }

        function isEligibleAdultAnimal(entity, animalType, attemptedIds) {
            if (!entity || entity.name !== animalType) return false;
            if (entity.isValid === false) return false;
            if (attemptedIds.has(entity.id)) return false;

            const cooldownUntil = bredCooldownMap.get(entity.id);
            if (cooldownUntil && Date.now() < cooldownUntil) return false;

            const babyIdx = getMetadataIndex(bot, animalType, 'baby', 16);
            if (entity.metadata?.[babyIdx] === true) return false;

            const healthIdx = getMetadataIndex(bot, animalType, 'health', 9);
            const hp = entity.metadata?.[healthIdx];
            if (typeof hp === 'number' && hp <= 0) return false;

            return (
                entity.position.distanceTo(bot.entity.position) <=
                ANIMAL_SEARCH_RADIUS
            );
        }

        async function breed(animalType = null) {
            if (bot.farming.active) {
                bot.chat('I am busy. Use "stop farm" first.');
                return;
            }
            if (animalType !== null && !SUPPORTED_ANIMALS.has(animalType)) {
                bot.chat(
                    `Unknown animal "${animalType}". Valid animals: ${ANIMAL_PRIORITY.join(', ')}.`,
                );
                return;
            }

            pruneMaps();
            await cleanupChain;
            const currentRequest = ++request;
            const typesToBreed = animalType ? [animalType] : ANIMAL_PRIORITY;
            const attemptedIds = new Set();
            let fedAnimals = 0;

            try {
                bot.farming.active = true;
                bot.farming.currentTask = 'breed';
                applyFarmerMovements();

                for (const type of typesToBreed) {
                    if (currentRequest !== request) return;

                    const foodAvailable = countAnimalFood(type);
                    if (foodAvailable < 2) continue;

                    const entities = Object.values(bot.entities || {})
                        .filter((e) =>
                            isEligibleAdultAnimal(e, type, attemptedIds),
                        )
                        .sort(
                            (a, b) =>
                                a.position.distanceTo(bot.entity.position) -
                                b.position.distanceTo(bot.entity.position),
                        );

                    const pairCount = Math.min(
                        Math.floor(entities.length / 2),
                        Math.floor(foodAvailable / 2),
                    );
                    if (pairCount === 0) continue;

                    const selected = entities.slice(0, pairCount * 2);

                    for (const animal of selected) {
                        if (currentRequest !== request) return;
                        attemptedIds.add(animal.id);

                        if (animal.isValid === false) continue;
                        const babyIdx = getMetadataIndex(bot, type, 'baby', 16);
                        if (animal.metadata?.[babyIdx] === true) continue;

                        const foodItem = findAnimalFoodItem(type);
                        if (!foodItem) break;

                        if (
                            bot.entity.position.distanceTo(animal.position) > 3
                        ) {
                            const reached = await navigateTo(
                                new GoalNear(
                                    animal.position.x,
                                    animal.position.y,
                                    animal.position.z,
                                    2,
                                ),
                                currentRequest,
                            );
                            if (currentRequest !== request) return;
                            if (!reached) continue;
                        }

                        if (animal.isValid === false) continue;
                        const liveFood = findAnimalFoodItem(type);
                        if (!liveFood) break;

                        const foodBefore = countAnimalFood(type);
                        await bot.equip(liveFood, 'hand');
                        if (currentRequest !== request) return;

                        await bot.activateEntity(animal);
                        if (currentRequest !== request) return;

                        await waitTicks(6, currentRequest);
                        if (currentRequest !== request) return;

                        const foodAfter = countAnimalFood(type);
                        if (foodAfter < foodBefore) {
                            bredCooldownMap.set(
                                animal.id,
                                Date.now() + BREED_COOLDOWN_MS,
                            );
                            fedAnimals++;
                        }
                    }
                }

                if (currentRequest !== request) return;
                await finishTaskCleanly();

                if (fedAnimals === 0) {
                    bot.chat(
                        'No eligible animal pairs or matching breeding food found nearby.',
                    );
                } else {
                    bot.chat(`Fed ${fedAnimals} animals for breeding.`);
                }
            } catch (error) {
                if (currentRequest !== request) return;
                console.error('Breeding error:', error);
                await stop(false);
                bot.chat('An error occurred while breeding animals.');
            }
        }

        function isShearableSheep(entity, attemptedSheep) {
            if (!entity || entity.name !== 'sheep') return false;
            if (entity.isValid === false) return false;
            if (attemptedSheep.has(entity.id)) return false;

            const babyIdx = getMetadataIndex(bot, 'sheep', 'baby', 16);
            if (entity.metadata?.[babyIdx] === true) return false;

            const woolIdx = getMetadataIndex(bot, 'sheep', 'wool', 17);
            const woolByte = entity.metadata?.[woolIdx] ?? 0;
            if ((woolByte & 0x10) !== 0) return false;

            return (
                entity.position.distanceTo(bot.entity.position) <=
                ANIMAL_SEARCH_RADIUS
            );
        }

        async function shear() {
            if (bot.farming.active) {
                bot.chat('I am busy. Use "stop farm" first.');
                return;
            }
            if (!verifyHomeAccess()) return;

            if (!findInventoryItemByName('shears')) {
                bot.chat('I do not have shears.');
                return;
            }

            await cleanupChain;
            const currentRequest = ++request;
            const attemptedSheep = new Set();
            let shearedCount = 0;

            try {
                bot.farming.active = true;
                bot.farming.currentTask = 'shear';
                applyFarmerMovements();

                while (currentRequest === request) {
                    const shearsItem = findInventoryItemByName('shears');
                    if (!shearsItem) break;

                    if (isInventoryFull()) {
                        const resumed = await autoDepositAndReturn(
                            currentRequest,
                            bot.entity.position.floored(),
                            null,
                        );
                        if (!resumed || currentRequest !== request) return;
                    }

                    const sheepList = Object.values(bot.entities || {})
                        .filter((e) => isShearableSheep(e, attemptedSheep))
                        .sort(
                            (a, b) =>
                                a.position.distanceTo(bot.entity.position) -
                                b.position.distanceTo(bot.entity.position),
                        );

                    if (sheepList.length === 0) break;
                    const sheep = sheepList[0];
                    attemptedSheep.add(sheep.id);

                    if (bot.entity.position.distanceTo(sheep.position) > 3) {
                        const reached = await navigateTo(
                            new GoalNear(
                                sheep.position.x,
                                sheep.position.y,
                                sheep.position.z,
                                2,
                            ),
                            currentRequest,
                        );
                        if (currentRequest !== request) return;
                        if (!reached) continue;
                    }

                    const woolIdx = getMetadataIndex(bot, 'sheep', 'wool', 17);
                    if (
                        sheep.isValid === false ||
                        ((sheep.metadata?.[woolIdx] ?? 0) & 0x10) !== 0
                    ) {
                        continue;
                    }

                    const liveShears = findInventoryItemByName('shears');
                    if (!liveShears) break;

                    const woolBefore = getInventoryItems()
                        .filter((it) => it.name.endsWith('_wool'))
                        .reduce((sum, it) => sum + it.count, 0);

                    await bot.equip(liveShears, 'hand');
                    if (currentRequest !== request) return;

                    await bot.activateEntity(sheep);
                    if (currentRequest !== request) return;

                    shearedCount++;
                    const sheepPos = new Vec3(
                        sheep.position.x,
                        sheep.position.y,
                        sheep.position.z,
                    );

                    await waitTicks(8, currentRequest);
                    if (currentRequest !== request) return;

                    await collectNearbyDrops(sheepPos, currentRequest, (item) =>
                        Boolean(item?.name?.endsWith('_wool')),
                    );
                    if (currentRequest !== request) return;

                    void woolBefore;
                }

                if (currentRequest !== request) return;
                await finishTaskCleanly();

                if (shearedCount === 0) {
                    bot.chat('No shearable sheep found nearby.');
                } else {
                    bot.chat(
                        `Finished shearing (${shearedCount} sheep sheared).`,
                    );
                }
            } catch (error) {
                if (currentRequest !== request) return;
                console.error('Shearing error:', error);
                await stop(false);
                bot.chat('An error occurred while shearing sheep.');
            }
        }

        async function deposit() {
            if (
                bot.farming.active &&
                bot.farming.currentTask === 'deposit'
            ) {
                bot.chat('I am already depositing items.');
                return;
            }
            if (!verifyHomeAccess()) return;

            if (bot.farming.active || activeWindow) {
                await stop(false);
            }
            await cleanupChain;

            const currentRequest = ++request;

            try {
                bot.farming.active = true;
                bot.farming.currentTask = 'deposit';
                applyFarmerMovements();

                const res = await performDepositAtHome(currentRequest);
                if (currentRequest !== request) return;

                if (res.fatal) {
                    request++;
                    bot.farming.active = false;
                    bot.farming.currentTask = null;
                    restoreMovements();
                    return;
                }

                await finishTaskCleanly();
                if (!res.ok) return;

                if (res.nothingToDeposit) {
                    bot.chat('Nothing to deposit.');
                } else {
                    bot.chat(
                        `Finished depositing (${res.deposited} items stored).`,
                    );
                }
            } catch (error) {
                if (currentRequest !== request) return;
                console.error('Deposit error:', error);
                await stop(false);
                bot.chat('An error occurred while depositing items.');
            }
        }

        void countItemsByName;
    };
}

const defaultFarmingPlugin = createFarmingPlugin();
defaultFarmingPlugin.createFarmingPlugin = createFarmingPlugin;
defaultFarmingPlugin.MIN_RESERVE = MIN_RESERVE;
defaultFarmingPlugin.FARM_SEARCH_MAX_DISTANCE = FARM_SEARCH_MAX_DISTANCE;
defaultFarmingPlugin.DEFAULT_HARVEST_RADIUS = DEFAULT_HARVEST_RADIUS;
defaultFarmingPlugin.HOME_NOT_SET_MESSAGE = HOME_NOT_SET_MESSAGE;
defaultFarmingPlugin.PLANT_PRIORITY = PLANT_PRIORITY;
defaultFarmingPlugin.SUPPORTED_PLANT_CROPS = SUPPORTED_PLANT_CROPS;
defaultFarmingPlugin.SUPPORTED_ANIMALS = SUPPORTED_ANIMALS;
defaultFarmingPlugin.RESERVE_LIMITS = RESERVE_LIMITS;
defaultFarmingPlugin.DROPPABLE_CROP_FOODS = DROPPABLE_CROP_FOODS;
defaultFarmingPlugin.NO_HOE_MESSAGE = NO_HOE_MESSAGE;
defaultFarmingPlugin.shouldKeepFarmerItem = shouldKeepFarmerItem;
defaultFarmingPlugin.pickBestHoe = pickBestHoe;
defaultFarmingPlugin.inferNeighborCrop = inferNeighborCrop;
defaultFarmingPlugin.isTrampledFarmlandCandidate = isTrampledFarmlandCandidate;

module.exports = defaultFarmingPlugin;
