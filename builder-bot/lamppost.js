'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
    Movements,
    goals: { GoalNear, GoalBlock },
} = require('mineflayer-pathfinder');
const Vec3 = require('vec3').Vec3 || require('vec3');

const DEFAULT_STORE_PATH = path.join(__dirname, 'lamps.json');

const LAMP_RESOURCES = Object.freeze({
    cobblestone: 1,
    cobblestone_wall: 2,
    spruce_fence: 1,
    spruce_stairs: 1,
    spruce_slab: 1,
    spruce_trapdoor: 2,
    lantern: 1,
});

const SCAFFOLD_REQUIRED_COUNT = 3;
const SCAFFOLD_HEIGHT = 3;
const SCAFFOLD_CLEARANCE_Y = 1.02;
const MAX_SCAFFOLD_ATTEMPTS = 4;
const DEFAULT_JUMP_APEX_TIMEOUT_MS = 700;
const DEFAULT_LANDING_TIMEOUT_MS = 1000;
const DEFAULT_CENTER_TIMEOUT_MS = 250;

const SCAFFOLD_BLOCKS = [
    'dirt',
    'coarse_dirt',
    'rooted_dirt',
    'netherrack',
    'cobbled_deepslate',
    'cobblestone',
    'deepslate',
    'stone',
    'andesite',
    'diorite',
    'granite',
    'tuff',
    'sandstone',
    'oak_planks',
    'spruce_planks',
    'birch_planks',
    'jungle_planks',
    'acacia_planks',
    'dark_oak_planks',
];

const DIRECTIONS = Object.freeze({
    north: Object.freeze({ name: 'north', dx: 0, dz: -1, yaw: 0 }),
    south: Object.freeze({ name: 'south', dx: 0, dz: 1, yaw: Math.PI }),
    east: Object.freeze({ name: 'east', dx: 1, dz: 0, yaw: -Math.PI / 2 }),
    west: Object.freeze({ name: 'west', dx: -1, dz: 0, yaw: Math.PI / 2 }),
});

const DIRECTION_ALIASES = Object.freeze({
    n: 'north',
    north: 'north',
    s: 'south',
    south: 'south',
    e: 'east',
    east: 'east',
    w: 'west',
    west: 'west',
});

const AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air']);

const LIQUID_BLOCKS = new Set([
    'water',
    'flowing_water',
    'lava',
    'flowing_lava',
    'bubble_column',
]);

const SOFT_REPLACEABLE_BLOCKS = new Set([
    'short_grass',
    'tall_grass',
    'grass',
    'fern',
    'large_fern',
    'dead_bush',
    'bush',
    'firefly_bush',
    'short_dry_grass',
    'tall_dry_grass',
    'snow',
    'vine',
    'glow_lichen',
    'pink_petals',
    'wildflowers',
    'leaf_litter',
    'moss_carpet',
    'pale_moss_carpet',
    'dandelion',
    'poppy',
    'blue_orchid',
    'allium',
    'azure_bluet',
    'oxeye_daisy',
    'cornflower',
    'lily_of_the_valley',
    'torchflower',
    'closed_eyeblossom',
    'open_eyeblossom',
    'sunflower',
    'lilac',
    'rose_bush',
    'peony',
    'pitcher_plant',
    'red_mushroom',
    'brown_mushroom',
    'crimson_roots',
    'warped_roots',
    'nether_sprouts',
]);

const DEFAULT_WAIT_POLL_MS = 750;
const WAIT_REMINDER_MS = 30_000;
const ITEM_PICKUP_RADIUS = 12;
const PLAYER_FOLLOW_MAX_RADIUS = 24;
const MAX_CHAT_LINE_LENGTH = 180;
const MAX_PLACE_RETRIES = 2;

const TOOL_TIER_RANKS = {
    netherite: 6,
    diamond: 5,
    golden: 4,
    iron: 3,
    stone: 2,
    wooden: 1,
};

function normalizeDirection(input) {
    if (typeof input !== 'string') return null;
    return DIRECTION_ALIASES[input.trim().toLowerCase()] || null;
}

function yawToDirection(yaw) {
    const angle = Number.isFinite(yaw) ? yaw : 0;
    const fx = -Math.sin(angle);
    const fz = -Math.cos(angle);
    if (Math.abs(fx) >= Math.abs(fz)) {
        return fx > 0 ? 'east' : 'west';
    }
    return fz > 0 ? 'south' : 'north';
}

function isAirBlock(block) {
    if (!block) return true;
    return AIR_BLOCKS.has(block.name);
}

function isLiquidBlock(block) {
    return Boolean(block && LIQUID_BLOCKS.has(block.name));
}

function isSoftReplaceable(block) {
    if (!block || !block.name) return false;
    if (SOFT_REPLACEABLE_BLOCKS.has(block.name)) return true;
    if (block.name.endsWith('_tulip')) return true;
    return false;
}

function isSolidSupport(block) {
    if (!block || isAirBlock(block) || isLiquidBlock(block)) return false;
    if (isSoftReplaceable(block)) return false;
    if (block.boundingBox === 'empty') return false;
    return true;
}

function getBlueprintBlocks(point) {
    const dir = DIRECTIONS[point.direction];
    if (!dir) {
        throw new Error(`Invalid direction: ${point.direction}`);
    }

    const at = (d, dy) =>
        new Vec3(point.x + dir.dx * d, point.y + dy, point.z + dir.dz * d);
    const forwardFace = new Vec3(dir.dx, 0, dir.dz);
    const upFace = new Vec3(0, 1, 0);
    const downFace = new Vec3(0, -1, 0);

    return [
        {
            key: 'base',
            d: 0,
            dy: 0,
            pos: at(0, 0),
            itemName: 'cobblestone',
            expectedProps: null,
            refPos: at(0, -1),
            face: upFace,
            placeOptions: {},
            stage: 'ground_pillar',
        },
        {
            key: 'wall_low',
            d: 0,
            dy: 1,
            pos: at(0, 1),
            itemName: 'cobblestone_wall',
            expectedProps: null,
            refPos: at(0, 0),
            face: upFace,
            placeOptions: {},
            stage: 'ground_pillar',
        },
        {
            key: 'fence',
            d: 0,
            dy: 2,
            pos: at(0, 2),
            itemName: 'spruce_fence',
            expectedProps: null,
            refPos: at(0, 1),
            face: upFace,
            placeOptions: {},
            stage: 'ground_pillar',
        },
        {
            key: 'wall_high',
            d: 0,
            dy: 3,
            pos: at(0, 3),
            itemName: 'cobblestone_wall',
            expectedProps: null,
            refPos: at(0, 2),
            face: upFace,
            placeOptions: {},
            stage: 'ground_pillar',
        },
        {
            key: 'stairs',
            d: 0,
            dy: 4,
            pos: at(0, 4),
            itemName: 'spruce_stairs',
            expectedProps: { half: 'bottom', facing: dir.name },
            refPos: at(0, 3),
            face: upFace,
            placeOptions: { lookYaw: dir.yaw, forceLook: 'ignore' },
            stage: 'top_scaffold',
        },
        {
            key: 'trapdoor_back',
            d: 0,
            dy: 5,
            pos: at(0, 5),
            itemName: 'spruce_trapdoor',
            expectedProps: { half: 'bottom', open: false },
            refPos: at(0, 4),
            face: upFace,
            placeOptions: { half: 'bottom' },
            stage: 'top_scaffold',
        },
        {
            key: 'slab',
            d: 1,
            dy: 5,
            pos: at(1, 5),
            itemName: 'spruce_slab',
            expectedProps: { type: 'bottom' },
            refPos: at(0, 5),
            face: forwardFace,
            placeOptions: { half: 'bottom', sneak: true },
            stage: 'top_scaffold',
        },
        {
            key: 'trapdoor_front',
            d: 2,
            dy: 5,
            pos: at(2, 5),
            itemName: 'spruce_trapdoor',
            expectedProps: { half: 'bottom', open: false },
            refPos: at(1, 5),
            face: forwardFace,
            placeOptions: { half: 'bottom' },
            stage: 'top_scaffold',
        },
        {
            key: 'lantern',
            d: 2,
            dy: 4,
            pos: at(2, 4),
            itemName: 'lantern',
            expectedProps: { hanging: true },
            refPos: at(2, 5),
            face: downFace,
            placeOptions: { sneak: true },
            stage: 'ground_lantern',
        },
    ];
}

function getInventoryItems(bot) {
    if (typeof bot.inventory?.items === 'function') {
        return bot.inventory.items().filter(Boolean);
    }
    return (bot.inventory?.slots || []).slice(1).filter(Boolean);
}

function countInventory(bot) {
    const counts = {};
    for (const item of getInventoryItems(bot)) {
        if (!item || typeof item.name !== 'string') continue;
        counts[item.name] = (counts[item.name] || 0) + (item.count || 0);
    }
    return counts;
}

function calculateResourceStatus(lampCount, bot) {
    const counts = countInventory(bot);
    const required = {};
    const missing = [];

    for (const [name, perLamp] of Object.entries(LAMP_RESOURCES)) {
        const totalNeeded = perLamp * lampCount;
        required[name] = totalNeeded;
        const have = counts[name] || 0;
        if (have < totalNeeded) {
            missing.push({
                name,
                needed: totalNeeded - have,
                have,
                required: totalNeeded,
                scaffold: false,
            });
        }
    }

    const reservedCobble = required.cobblestone || 0;
    let availableScaffold = 0;
    for (const blockName of SCAFFOLD_BLOCKS) {
        const have = counts[blockName] || 0;
        if (blockName === 'cobblestone') {
            availableScaffold += Math.max(0, have - reservedCobble);
        } else {
            availableScaffold += have;
        }
    }

    if (lampCount > 0 && availableScaffold < SCAFFOLD_REQUIRED_COUNT) {
        missing.push({
            name: 'dirt',
            needed: SCAFFOLD_REQUIRED_COUNT - availableScaffold,
            have: availableScaffold,
            required: SCAFFOLD_REQUIRED_COUNT,
            scaffold: true,
        });
    }

    return {
        ok: missing.length === 0,
        lampCount,
        required,
        counts,
        availableScaffold,
        missing,
    };
}

function formatMissingItems(missing) {
    return missing
        .map((entry) =>
            entry.scaffold
                ? `${entry.name} x${entry.needed} (scaffold)`
                : `${entry.name} x${entry.needed}`,
        )
        .join(', ');
}

function formatRequiredResources(lampCount) {
    return Object.entries(LAMP_RESOURCES)
        .map(([name, perLamp]) => `${name} x${perLamp * lampCount}`)
        .join(', ');
}

function sendWrappedChat(bot, prefix, parts, separator = ', ') {
    let line = prefix;
    for (const part of parts) {
        const sep = line === prefix ? (prefix ? ' ' : '') : separator;
        const addition = `${sep}${part}`;
        if (line.length + addition.length > MAX_CHAT_LINE_LENGTH && line !== prefix) {
            bot.chat(line);
            line = part;
        } else {
            line += addition;
        }
    }
    if (line) {
        bot.chat(line);
    }
}

function getBlockProperties(block) {
    if (!block) return {};
    if (typeof block.getProperties === 'function') {
        return block.getProperties() || {};
    }
    if (block.properties && typeof block.properties === 'object') {
        return block.properties;
    }
    return {};
}

function matchesExpectedProperties(block, expectedProps) {
    if (!expectedProps) return true;
    const props = getBlockProperties(block);
    // If the server/test block exposes no properties at all, trust the name match.
    if (Object.keys(props).length === 0) return true;
    for (const [propKey, expectedValue] of Object.entries(expectedProps)) {
        if (props[propKey] === undefined) continue;
        if (String(props[propKey]) !== String(expectedValue)) {
            return false;
        }
    }
    return true;
}

function isEntryAlreadyBuilt(block, entry) {
    if (!block || block.name !== entry.itemName) return false;
    return matchesExpectedProperties(block, entry.expectedProps);
}

function isDroppedItemEntity(entity) {
    if (!entity || !entity.position) return false;
    if (entity.name === 'item') return true;
    if (entity.type === 'object' && entity.displayName === 'Item') return true;
    if (entity.objectType === 'Item') return true;
    return false;
}

function getToolTierRank(itemName) {
    if (typeof itemName !== 'string') return 0;
    for (const [tier, rank] of Object.entries(TOOL_TIER_RANKS)) {
        if (itemName.startsWith(`${tier}_`)) return rank;
    }
    return 0;
}

function pickToolForBlock(bot, blockName) {
    const items = getInventoryItems(bot);
    let wantedSuffix = null;
    if (
        blockName === 'dirt' ||
        blockName === 'coarse_dirt' ||
        blockName === 'rooted_dirt' ||
        blockName === 'snow'
    ) {
        wantedSuffix = '_shovel';
    } else if (
        blockName.includes('spruce_') ||
        blockName.includes('_planks') ||
        blockName.includes('_fence')
    ) {
        wantedSuffix = '_axe';
    } else if (
        blockName.includes('cobblestone') ||
        blockName.includes('stone') ||
        blockName.includes('deepslate') ||
        blockName === 'netherrack' ||
        blockName === 'andesite' ||
        blockName === 'diorite' ||
        blockName === 'granite' ||
        blockName === 'tuff' ||
        blockName === 'lantern'
    ) {
        wantedSuffix = '_pickaxe';
    }

    if (!wantedSuffix) return null;

    let best = null;
    let bestRank = -1;
    for (const item of items) {
        if (!item || typeof item.name !== 'string') continue;
        if (!item.name.endsWith(wantedSuffix)) continue;
        const rank = getToolTierRank(item.name);
        if (rank > bestRank) {
            best = item;
            bestRank = rank;
        }
    }
    return best;
}

function sanitizeStoredPoints(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const valid = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== 'object') continue;
        const { x, y, z } = entry;
        const direction = normalizeDirection(entry.direction);
        if (
            !Number.isSafeInteger(x) ||
            !Number.isSafeInteger(y) ||
            !Number.isSafeInteger(z) ||
            !direction
        ) {
            continue;
        }
        const coordKey = `${x},${y},${z}`;
        if (seen.has(coordKey)) continue;
        seen.add(coordKey);
        valid.push({ x, y, z, direction });
    }
    return valid;
}

function shouldKeepBuilderItem(item) {
    if (!item || typeof item.name !== 'string') return false;
    return (
        item.name.endsWith('_pickaxe') ||
        item.name.endsWith('_shovel') ||
        item.name.endsWith('_axe')
    );
}

function createLamppostPlugin(options = {}) {
    const {
        storePath = DEFAULT_STORE_PATH,
        persist = true,
        waitPollMs = DEFAULT_WAIT_POLL_MS,
        reminderIntervalMs = WAIT_REMINDER_MS,
        jumpApexTimeoutMs = DEFAULT_JUMP_APEX_TIMEOUT_MS,
        landingTimeoutMs = DEFAULT_LANDING_TIMEOUT_MS,
        centerTimeoutMs = DEFAULT_CENTER_TIMEOUT_MS,
    } = options;

    return function lamppostPlugin(bot) {
        let points = [];
        let active = false;
        let state = 'idle'; // 'idle' | 'waiting' | 'building'
        let buildRequest = 0;
        let cancelWaitTimer = null;

        function loadPoints() {
            if (!persist) return [];
            try {
                if (!fs.existsSync(storePath)) return [];
                const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
                return sanitizeStoredPoints(raw);
            } catch (error) {
                console.error('Could not load lamps queue:', error);
                return [];
            }
        }

        function savePoints() {
            if (!persist) return;
            try {
                fs.mkdirSync(path.dirname(storePath), { recursive: true });
                fs.writeFileSync(
                    storePath,
                    `${JSON.stringify(points, null, 2)}\n`,
                    'utf8',
                );
            } catch (error) {
                console.error('Could not save lamps queue:', error);
            }
        }

        points = loadPoints();

        function isCurrent(request) {
            return active && request === buildRequest;
        }

        function sleep(ms, request) {
            return new Promise((resolve) => {
                if (!isCurrent(request)) {
                    resolve();
                    return;
                }
                const finish = () => {
                    clearTimeout(timer);
                    if (cancelWaitTimer === finish) {
                        cancelWaitTimer = null;
                    }
                    resolve();
                };
                cancelWaitTimer = finish;
                const timer = setTimeout(finish, ms);
                if (typeof timer.unref === 'function') timer.unref();
            });
        }

        function safeReleaseControls() {
            if (typeof bot.setControlState === 'function') {
                bot.setControlState('sneak', false);
                bot.setControlState('jump', false);
                bot.setControlState('forward', false);
            }
        }

        function waitUntilCondition(request, predicate, timeoutMs) {
            return new Promise((resolve) => {
                if (!isCurrent(request)) {
                    resolve(false);
                    return;
                }
                if (predicate()) {
                    resolve(true);
                    return;
                }

                let settled = false;
                const finish = (matched) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timeoutTimer);
                    clearInterval(fallbackInterval);
                    if (typeof bot.removeListener === 'function') {
                        bot.removeListener('physicsTick', check);
                    }
                    if (cancelWaitTimer === onCancel) {
                        cancelWaitTimer = null;
                    }
                    resolve(matched);
                };
                const onCancel = () => finish(false);
                const check = () => {
                    if (!isCurrent(request)) {
                        finish(false);
                        return;
                    }
                    if (predicate()) {
                        finish(true);
                    }
                };

                cancelWaitTimer = onCancel;
                if (typeof bot.on === 'function') {
                    bot.on('physicsTick', check);
                }
                const fallbackInterval = setInterval(check, 25);
                if (typeof fallbackInterval.unref === 'function') {
                    fallbackInterval.unref();
                }
                const timeoutTimer = setTimeout(() => finish(false), timeoutMs);
                if (typeof timeoutTimer.unref === 'function') {
                    timeoutTimer.unref();
                }
            });
        }

        function configureMovements() {
            if (typeof bot.pathfinder?.setMovements !== 'function') return;
            const movements = new Movements(bot);
            movements.canDig = false;
            movements.allow1by1towers = false;
            movements.allowParkour = false;
            bot.pathfinder.setMovements(movements);
        }

        function findItemByName(name) {
            return getInventoryItems(bot).find((item) => item.name === name) || null;
        }

        function findSpareScaffoldItem(remainingLamps) {
            const counts = countInventory(bot);
            const reservedCobble = remainingLamps * LAMP_RESOURCES.cobblestone;
            for (const blockName of SCAFFOLD_BLOCKS) {
                const have = counts[blockName] || 0;
                const usable =
                    blockName === 'cobblestone'
                        ? Math.max(0, have - reservedCobble)
                        : have;
                if (usable > 0) {
                    return findItemByName(blockName);
                }
            }
            return null;
        }

        async function gotoGoal(request, goal) {
            if (!isCurrent(request)) return false;
            configureMovements();
            await bot.pathfinder.goto(goal);
            return isCurrent(request);
        }

        async function digBlockSafe(request, pos) {
            if (!isCurrent(request)) return false;
            const block = bot.blockAt(pos);
            if (!block || isAirBlock(block)) return true;

            const tool = pickToolForBlock(bot, block.name);
            if (tool && typeof bot.equip === 'function') {
                await bot.equip(tool, 'hand').catch(() => {});
                if (!isCurrent(request)) return false;
            }
            await bot.dig(block, true);
            return isCurrent(request);
        }

        async function placeSingleBlock(request, refPos, face, itemName, placeOptions = {}) {
            if (!isCurrent(request)) return false;

            const item = findItemByName(itemName);
            if (!item) {
                throw new Error(`Missing item in inventory: ${itemName}`);
            }

            const refBlock = bot.blockAt(refPos);
            if (!refBlock || isAirBlock(refBlock)) {
                throw new Error(
                    `Missing reference block at (${refPos.x}, ${refPos.y}, ${refPos.z})`,
                );
            }

            await bot.equip(item, 'hand');
            if (!isCurrent(request)) return false;

            const useSneak = Boolean(placeOptions.sneak);
            try {
                if (useSneak && typeof bot.setControlState === 'function') {
                    bot.setControlState('sneak', true);
                }

                if (
                    Number.isFinite(placeOptions.lookYaw) &&
                    typeof bot.look === 'function'
                ) {
                    const eyePos = bot.entity.position.offset(0, 1.62, 0);
                    const targetCenter = refPos.offset(
                        0.5 + face.x * 0.5,
                        0.5 + face.y * 0.5,
                        0.5 + face.z * 0.5,
                    );
                    const horiz = Math.hypot(
                        targetCenter.x - eyePos.x,
                        targetCenter.z - eyePos.z,
                    );
                    const pitch = Math.atan2(targetCenter.y - eyePos.y, horiz);
                    await bot.look(placeOptions.lookYaw, pitch, true);
                    if (!isCurrent(request)) return false;
                }

                if (typeof bot._placeBlockWithOptions === 'function') {
                    const opts = {
                        swingArm: 'right',
                        forceLook:
                            placeOptions.forceLook !== undefined
                                ? placeOptions.forceLook
                                : true,
                    };
                    if (placeOptions.half) opts.half = placeOptions.half;
                    await bot._placeBlockWithOptions(refBlock, face, opts);
                } else {
                    await bot.placeBlock(refBlock, face);
                }
            } finally {
                if (useSneak && typeof bot.setControlState === 'function') {
                    bot.setControlState('sneak', false);
                }
            }

            return isCurrent(request);
        }

        async function placeBlueprintEntry(request, entry) {
            for (let attempt = 0; attempt <= MAX_PLACE_RETRIES; attempt++) {
                if (!isCurrent(request)) return false;

                const existing = bot.blockAt(entry.pos);
                if (isEntryAlreadyBuilt(existing, entry)) {
                    return true;
                }
                if (existing && !isAirBlock(existing)) {
                    if (isSoftReplaceable(existing)) {
                        const dug = await digBlockSafe(request, entry.pos);
                        if (!dug) return false;
                    } else {
                        throw new Error(
                            `Target (${entry.pos.x}, ${entry.pos.y}, ${entry.pos.z}) is blocked by ${existing.name}`,
                        );
                    }
                }

                const placedOk = await placeSingleBlock(
                    request,
                    entry.refPos,
                    entry.face,
                    entry.itemName,
                    entry.placeOptions,
                );
                if (!placedOk) return false;

                const placedBlock = bot.blockAt(entry.pos);
                if (!placedBlock || placedBlock.name !== entry.itemName) {
                    if (attempt < MAX_PLACE_RETRIES) continue;
                    throw new Error(
                        `Block ${entry.itemName} did not appear at (${entry.pos.x}, ${entry.pos.y}, ${entry.pos.z})`,
                    );
                }

                // If a trapdoor opened accidentally, toggle it closed without breaking.
                if (
                    entry.itemName === 'spruce_trapdoor' &&
                    getBlockProperties(placedBlock).open === true &&
                    typeof bot.activateBlock === 'function'
                ) {
                    await bot.activateBlock(placedBlock).catch(() => {});
                    if (!isCurrent(request)) return false;
                }

                const verified = bot.blockAt(entry.pos);
                if (matchesExpectedProperties(verified, entry.expectedProps)) {
                    return true;
                }

                if (attempt < MAX_PLACE_RETRIES) {
                    const dug = await digBlockSafe(request, entry.pos);
                    if (!dug) return false;
                } else {
                    throw new Error(
                        `Placed ${entry.itemName} at (${entry.pos.x}, ${entry.pos.y}, ${entry.pos.z}) with wrong properties`,
                    );
                }
            }

            return false;
        }

        function checkLamppostArea(point, blueprint) {
            const supportPos = new Vec3(point.x, point.y - 1, point.z);
            const supportBlock = bot.blockAt(supportPos);
            if (!isSolidSupport(supportBlock)) {
                return {
                    ok: false,
                    reason: `no solid ground at (${supportPos.x}, ${supportPos.y}, ${supportPos.z})`,
                };
            }

            const softToClear = [];
            for (const entry of blueprint) {
                const block = bot.blockAt(entry.pos);
                if (!block || isAirBlock(block)) continue;
                if (isEntryAlreadyBuilt(block, entry)) continue;
                if (isSoftReplaceable(block)) {
                    softToClear.push(entry.pos);
                    continue;
                }
                return {
                    ok: false,
                    reason: `blocked by ${block.name} at (${entry.pos.x}, ${entry.pos.y}, ${entry.pos.z})`,
                };
            }

            return { ok: true, softToClear };
        }

        function findScaffoldColumn(point) {
            const dir = DIRECTIONS[point.direction];
            const candidates = [
                { dx: -dir.dx, dz: -dir.dz },
                { dx: -dir.dz, dz: dir.dx },
                { dx: dir.dz, dz: -dir.dx },
                { dx: dir.dx - dir.dz, dz: dir.dz + dir.dx },
                { dx: dir.dx + dir.dz, dz: dir.dz - dir.dx },
            ];

            for (const { dx, dz } of candidates) {
                const sx = point.x + dx;
                const sz = point.z + dz;
                const ground = bot.blockAt(new Vec3(sx, point.y - 1, sz));
                if (!isSolidSupport(ground)) continue;

                let clear = true;
                for (let h = 0; h <= SCAFFOLD_HEIGHT + 1; h++) {
                    const cell = bot.blockAt(new Vec3(sx, point.y + h, sz));
                    if (
                        cell &&
                        !isAirBlock(cell) &&
                        !isSoftReplaceable(cell)
                    ) {
                        clear = false;
                        break;
                    }
                }
                if (clear) {
                    return new Vec3(sx, point.y, sz);
                }
            }

            return null;
        }

        async function centerOnColumn(request, columnBase) {
            if (!isCurrent(request)) return false;
            const centerX = columnBase.x + 0.5;
            const centerZ = columnBase.z + 0.5;
            const distToCenter = () =>
                Math.hypot(
                    bot.entity.position.x - centerX,
                    bot.entity.position.z - centerZ,
                );
            if (distToCenter() <= 0.25) return true;
            if (
                typeof bot.lookAt !== 'function' ||
                typeof bot.setControlState !== 'function'
            ) {
                return true;
            }

            try {
                await bot.lookAt(
                    new Vec3(centerX, bot.entity.position.y, centerZ),
                    true,
                );
                if (!isCurrent(request)) return false;
                bot.setControlState('sneak', true);
                bot.setControlState('forward', true);
                await waitUntilCondition(
                    request,
                    () => distToCenter() <= 0.2,
                    centerTimeoutMs,
                );
            } finally {
                bot.setControlState('forward', false);
                bot.setControlState('sneak', false);
            }
            return isCurrent(request);
        }

        async function buildScaffoldPillar(
            request,
            columnBase,
            remainingLamps,
            placedScaffolds = [],
        ) {
            // Clear any soft vegetation in the scaffold column first.
            for (let h = 0; h <= SCAFFOLD_HEIGHT + 1; h++) {
                const pos = columnBase.offset(0, h, 0);
                const block = bot.blockAt(pos);
                if (block && isSoftReplaceable(block)) {
                    const ok = await digBlockSafe(request, pos);
                    if (!ok) return placedScaffolds;
                }
            }

            const reached = await gotoGoal(
                request,
                new GoalBlock(columnBase.x, columnBase.y, columnBase.z),
            );
            if (!reached) return placedScaffolds;

            const centered = await centerOnColumn(request, columnBase);
            if (!centered) return placedScaffolds;

            for (let h = 0; h < SCAFFOLD_HEIGHT; h++) {
                if (!isCurrent(request)) break;
                const targetPos = columnBase.offset(0, h, 0);
                const refPos = columnBase.offset(0, h - 1, 0);

                if (isSolidSupport(bot.blockAt(targetPos))) {
                    continue;
                }

                let placedLevel = false;
                let lastError = null;

                for (let attempt = 0; attempt < MAX_SCAFFOLD_ATTEMPTS; attempt++) {
                    if (!isCurrent(request)) return placedScaffolds;

                    if (bot.entity.onGround === false) {
                        await waitUntilCondition(
                            request,
                            () => bot.entity.onGround !== false,
                            landingTimeoutMs,
                        );
                        if (!isCurrent(request)) return placedScaffolds;
                    }

                    if (isSolidSupport(bot.blockAt(targetPos))) {
                        placedScaffolds.push(targetPos);
                        placedLevel = true;
                        break;
                    }

                    const scaffoldItem = findSpareScaffoldItem(remainingLamps);
                    if (!scaffoldItem) {
                        throw new Error('Ran out of temporary scaffold blocks');
                    }

                    await bot.equip(scaffoldItem, 'hand');
                    if (!isCurrent(request)) return placedScaffolds;

                    const refBlock = bot.blockAt(refPos);
                    if (!refBlock || isAirBlock(refBlock)) {
                        throw new Error('Scaffold support disappeared');
                    }

                    if (typeof bot.lookAt === 'function') {
                        await bot.lookAt(refPos.offset(0.5, 1, 0.5), true);
                        if (!isCurrent(request)) return placedScaffolds;
                    }

                    let placedThisAttempt = false;
                    try {
                        if (typeof bot.setControlState === 'function') {
                            bot.setControlState('jump', true);
                        }
                        const cleared = await waitUntilCondition(
                            request,
                            () =>
                                bot.entity.position.y >=
                                targetPos.y + SCAFFOLD_CLEARANCE_Y,
                            jumpApexTimeoutMs,
                        );
                        if (!isCurrent(request)) return placedScaffolds;

                        if (!cleared) {
                            lastError = new Error(
                                `Did not reach jump height for scaffold at (${targetPos.x}, ${targetPos.y}, ${targetPos.z})`,
                            );
                        } else if (
                            typeof bot._placeBlockWithOptions === 'function'
                        ) {
                            await bot._placeBlockWithOptions(
                                refBlock,
                                new Vec3(0, 1, 0),
                                { forceLook: 'ignore', swingArm: 'right' },
                            );
                            placedThisAttempt = true;
                        } else {
                            await bot.placeBlock(refBlock, new Vec3(0, 1, 0));
                            placedThisAttempt = true;
                        }
                    } catch (error) {
                        lastError = error;
                        if (isSolidSupport(bot.blockAt(targetPos))) {
                            placedThisAttempt = true;
                        }
                    } finally {
                        if (typeof bot.setControlState === 'function') {
                            bot.setControlState('jump', false);
                        }
                    }

                    if (placedThisAttempt) {
                        placedScaffolds.push(targetPos);
                        placedLevel = true;
                        await waitUntilCondition(
                            request,
                            () =>
                                bot.entity.position.y >= targetPos.y + 0.99 &&
                                bot.entity.onGround !== false,
                            landingTimeoutMs,
                        );
                        break;
                    }

                    if (bot.entity.onGround === false) {
                        await waitUntilCondition(
                            request,
                            () => bot.entity.onGround !== false,
                            landingTimeoutMs,
                        );
                    }
                }

                if (!placedLevel) {
                    throw (
                        lastError ||
                        new Error(
                            `Failed to place scaffold at (${targetPos.x}, ${targetPos.y}, ${targetPos.z})`,
                        )
                    );
                }
            }

            return placedScaffolds;
        }

        async function collectNearbyDrops(request, center, radius = 4) {
            if (!isCurrent(request)) return;
            const entities = Object.values(bot.entities || {});
            const drops = entities.filter(
                (entity) =>
                    isDroppedItemEntity(entity) &&
                    entity.position.distanceTo(center) <= radius,
            );
            drops.sort(
                (a, b) =>
                    a.position.distanceTo(bot.entity.position) -
                    b.position.distanceTo(bot.entity.position),
            );

            for (const drop of drops) {
                if (!isCurrent(request)) return;
                if (drop.isValid === false) continue;
                const { x, y, z } = drop.position;
                await gotoGoal(request, new GoalNear(x, y, z, 0)).catch(
                    () => {},
                );
            }
        }

        async function dismantleScaffoldPillar(request, placedScaffolds) {
            if (!placedScaffolds || placedScaffolds.length === 0) return;

            for (let i = placedScaffolds.length - 1; i >= 0; i--) {
                if (!isCurrent(request)) return;
                const pos = placedScaffolds[i];
                const block = bot.blockAt(pos);
                if (!block || isAirBlock(block)) continue;
                await digBlockSafe(request, pos).catch(() => {});
            }

            if (!isCurrent(request)) return;
            const base = placedScaffolds[0];
            await sleep(250, request);
            await collectNearbyDrops(request, base, 4);
        }

        async function waitForResources(request, requester) {
            state = 'waiting';
            let status = calculateResourceStatus(points.length, bot);
            if (status.ok) return true;

            let lastMissingSignature = formatMissingItems(status.missing);
            let lastReminderAt = Date.now();
            bot.chat(
                `Need resources for ${points.length} lamp(s): ${lastMissingSignature}. Drop them for me (or "stop lamp").`,
            );

            while (isCurrent(request)) {
                status = calculateResourceStatus(points.length, bot);
                if (status.ok) {
                    bot.chat(
                        `All resources collected! Building ${points.length} lamp(s)...`,
                    );
                    return true;
                }

                const sig = formatMissingItems(status.missing);
                const now = Date.now();
                if (sig !== lastMissingSignature) {
                    lastMissingSignature = sig;
                    lastReminderAt = now;
                    bot.chat(`Still need: ${sig}.`);
                } else if (now - lastReminderAt >= reminderIntervalMs) {
                    lastReminderAt = now;
                    bot.chat(`Still waiting for: ${sig}.`);
                }

                // Pick up nearby dropped items.
                const drops = Object.values(bot.entities || {})
                    .filter(
                        (entity) =>
                            isDroppedItemEntity(entity) &&
                            entity.position.distanceTo(bot.entity.position) <=
                                ITEM_PICKUP_RADIUS,
                    )
                    .sort(
                        (a, b) =>
                            a.position.distanceTo(bot.entity.position) -
                            b.position.distanceTo(bot.entity.position),
                    );

                if (drops.length > 0) {
                    const { x, y, z } = drops[0].position;
                    await gotoGoal(request, new GoalNear(x, y, z, 0)).catch(
                        () => {},
                    );
                } else if (requester) {
                    const player = bot.players[requester]?.entity;
                    if (player && player.position) {
                        const dist = player.position.distanceTo(
                            bot.entity.position,
                        );
                        if (dist > 3 && dist <= PLAYER_FOLLOW_MAX_RADIUS) {
                            const { x, y, z } = player.position;
                            await gotoGoal(
                                request,
                                new GoalNear(x, y, z, 2),
                            ).catch(() => {});
                        }
                    }
                }

                await sleep(waitPollMs, request);
            }

            return false;
        }

        async function buildSingleLamp(request, point, remainingLamps) {
            const blueprint = getBlueprintBlocks(point);

            // Walk near the lamppost site first so chunks/blocks are in reach.
            const approached = await gotoGoal(
                request,
                new GoalNear(point.x, point.y, point.z, 2),
            );
            if (!approached) return { status: 'cancelled' };

            const check = checkLamppostArea(point, blueprint);
            if (!check.ok) {
                return { status: 'skipped', reason: check.reason };
            }

            // Clear soft vegetation/snow in the 9 blueprint cells.
            for (const softPos of check.softToClear) {
                if (!isCurrent(request)) return { status: 'cancelled' };
                await gotoGoal(
                    request,
                    new GoalNear(softPos.x, point.y, softPos.z, 2),
                ).catch(() => {});
                if (!isCurrent(request)) return { status: 'cancelled' };
                await digBlockSafe(request, softPos);
            }

            const groundPillarEntries = blueprint.filter(
                (entry) => entry.stage === 'ground_pillar',
            );
            const topScaffoldEntries = blueprint.filter(
                (entry) => entry.stage === 'top_scaffold',
            );
            const groundLanternEntries = blueprint.filter(
                (entry) => entry.stage === 'ground_lantern',
            );

            // Stage 1: Pillar y=0..3 from the ground.
            const needsPillar = groundPillarEntries.some(
                (entry) => !isEntryAlreadyBuilt(bot.blockAt(entry.pos), entry),
            );
            if (needsPillar) {
                // Stand on an adjacent cell so the bot is never inside (0, 0).
                const dir = DIRECTIONS[point.direction];
                const standCandidates = [
                    [dir.dx, dir.dz],
                    [-dir.dx, -dir.dz],
                    [-dir.dz, dir.dx],
                    [dir.dz, -dir.dx],
                ];
                let standTarget = null;
                for (const [sdx, sdz] of standCandidates) {
                    const sx = point.x + sdx;
                    const sz = point.z + sdz;
                    const ground = bot.blockAt(new Vec3(sx, point.y - 1, sz));
                    const feet = bot.blockAt(new Vec3(sx, point.y, sz));
                    const head = bot.blockAt(new Vec3(sx, point.y + 1, sz));
                    if (
                        isSolidSupport(ground) &&
                        (!feet || isAirBlock(feet) || isSoftReplaceable(feet)) &&
                        (!head || isAirBlock(head) || isSoftReplaceable(head))
                    ) {
                        standTarget = new Vec3(sx, point.y, sz);
                        break;
                    }
                }
                if (standTarget) {
                    await gotoGoal(
                        request,
                        new GoalBlock(standTarget.x, standTarget.y, standTarget.z),
                    ).catch(() => {});
                    if (!isCurrent(request)) return { status: 'cancelled' };
                }

                for (const entry of groundPillarEntries) {
                    const ok = await placeBlueprintEntry(request, entry);
                    if (!ok) return { status: 'cancelled' };
                }
            }

            // Stage 2: Top overhang y=4..5 using a temporary scaffold pillar.
            const needsTop = topScaffoldEntries.some(
                (entry) => !isEntryAlreadyBuilt(bot.blockAt(entry.pos), entry),
            );
            if (needsTop) {
                const scaffoldCol = findScaffoldColumn(point);
                if (!scaffoldCol) {
                    return {
                        status: 'skipped',
                        reason: 'no free adjacent column for temporary scaffold',
                    };
                }

                const placedScaffolds = [];
                try {
                    await buildScaffoldPillar(
                        request,
                        scaffoldCol,
                        remainingLamps,
                        placedScaffolds,
                    );
                    if (!isCurrent(request)) return { status: 'cancelled' };

                    for (const entry of topScaffoldEntries) {
                        const ok = await placeBlueprintEntry(request, entry);
                        if (!ok) return { status: 'cancelled' };
                    }
                } finally {
                    if (isCurrent(request) && placedScaffolds.length > 0) {
                        await dismantleScaffoldPillar(request, placedScaffolds);
                    }
                }
            }

            // Stage 4: Hang the lantern from the ground looking up at (2, 5).
            for (const entry of groundLanternEntries) {
                if (isEntryAlreadyBuilt(bot.blockAt(entry.pos), entry)) continue;
                const reachedUnder = await gotoGoal(
                    request,
                    new GoalNear(entry.pos.x, point.y, entry.pos.z, 1),
                );
                if (!reachedUnder) return { status: 'cancelled' };

                const ok = await placeBlueprintEntry(request, entry);
                if (!ok) return { status: 'cancelled' };
            }

            return { status: 'built' };
        }

        function pickNextPointIndex(skippedKeys) {
            const origin = bot.entity?.position || new Vec3(0, 0, 0);
            let bestIdx = -1;
            let bestDist = Infinity;
            for (let i = 0; i < points.length; i++) {
                const p = points[i];
                const coordKey = `${p.x},${p.y},${p.z}`;
                if (skippedKeys.has(coordKey)) continue;
                const dist = origin.distanceTo(new Vec3(p.x, p.y, p.z));
                if (dist < bestDist) {
                    bestDist = dist;
                    bestIdx = i;
                }
            }
            return bestIdx;
        }

        function addPoint(x, y, z, directionInput) {
            const direction = normalizeDirection(directionInput);
            if (!direction) {
                return { ok: false, error: 'Invalid direction.' };
            }
            const ix = Math.floor(x);
            const iy = Math.floor(y);
            const iz = Math.floor(z);

            const duplicateIndex = points.findIndex(
                (p) => p.x === ix && p.y === iy && p.z === iz,
            );
            if (duplicateIndex !== -1) {
                bot.chat(
                    `Lamp point already exists at (${ix}, ${iy}, ${iz}) (#${duplicateIndex + 1}).`,
                );
                return { ok: false, duplicate: true };
            }

            const point = { x: ix, y: iy, z: iz, direction };
            points.push(point);
            savePoints();
            bot.chat(
                `Added lamp #${points.length} at (${ix}, ${iy}, ${iz}) facing ${direction} (total: ${points.length}).`,
            );
            return { ok: true, point, index: points.length };
        }

        function addPointFromPlayer(username) {
            const player = bot.players[username]?.entity;
            if (!player || !player.position) {
                bot.chat(`I cannot see ${username} right now.`);
                return { ok: false };
            }

            const pos = player.position.floored();
            const direction = yawToDirection(player.yaw);
            return addPoint(pos.x, pos.y, pos.z, direction);
        }

        function listPoints() {
            if (points.length === 0) {
                bot.chat(
                    'No lamp points queued. Stand where you want a lamp and use "lamp add".',
                );
                return;
            }

            const entries = points.map(
                (p, idx) => `#${idx + 1} (${p.x}, ${p.y}, ${p.z}) -> ${p.direction}`,
            );
            sendWrappedChat(bot, `Lamps (${points.length}):`, entries);
            bot.chat(
                `Required for ${points.length} lamp(s): ${formatRequiredResources(points.length)} + ${SCAFFOLD_REQUIRED_COUNT} scaffold blocks.`,
            );
        }

        function undoPoint() {
            if (points.length === 0) {
                bot.chat('No lamp points to undo.');
                return false;
            }
            const removed = points.pop();
            savePoints();
            bot.chat(
                `Removed lamp at (${removed.x}, ${removed.y}, ${removed.z}) facing ${removed.direction} (remaining: ${points.length}).`,
            );
            return true;
        }

        function removePoint(index) {
            if (!Number.isSafeInteger(index) || index < 1 || index > points.length) {
                bot.chat(
                    points.length === 0
                        ? 'No lamp points to remove.'
                        : `Invalid lamp index. Choose a number from 1 to ${points.length}.`,
                );
                return false;
            }
            const [removed] = points.splice(index - 1, 1);
            savePoints();
            bot.chat(
                `Removed lamp #${index} at (${removed.x}, ${removed.y}, ${removed.z}) (remaining: ${points.length}).`,
            );
            return true;
        }

        function clearPoints() {
            if (points.length === 0) {
                bot.chat('Lamp queue is already empty.');
                return 0;
            }
            const cleared = points.length;
            points = [];
            savePoints();
            bot.chat(`Cleared ${cleared} lamp point(s).`);
            return cleared;
        }

        function stop(announce = true) {
            const wasActive = active;
            buildRequest++;
            active = false;
            state = 'idle';
            if (cancelWaitTimer) {
                cancelWaitTimer();
                cancelWaitTimer = null;
            }
            safeReleaseControls();
            if (typeof bot.pathfinder?.setGoal === 'function') {
                bot.pathfinder.setGoal(null);
            }
            if (announce) {
                bot.chat(
                    wasActive
                        ? `Stopped lamp task. ${points.length} point(s) remain in queue.`
                        : 'No lamp task is currently running.',
                );
            }
        }

        async function startBuild(requester) {
            if (points.length === 0) {
                bot.chat(
                    'No lamp points queued. Use "lamp add" first.',
                );
                return;
            }

            if (active) {
                bot.chat(
                    'I am already working on lamps. Use "stop lamp" first.',
                );
                return;
            }

            const request = ++buildRequest;
            active = true;
            state = 'waiting';

            let builtCount = 0;
            let skippedCount = 0;
            const skippedKeys = new Set();

            try {
                const ready = await waitForResources(request, requester);
                if (!ready || !isCurrent(request)) return;

                state = 'building';

                while (isCurrent(request)) {
                    const nextIdx = pickNextPointIndex(skippedKeys);
                    if (nextIdx === -1) break;

                    const point = points[nextIdx];
                    const remainingCount = points.length - skippedKeys.size;
                    const coordKey = `${point.x},${point.y},${point.z}`;

                    try {
                        const result = await buildSingleLamp(
                            request,
                            point,
                            remainingCount,
                        );
                        if (!isCurrent(request) || result.status === 'cancelled') {
                            return;
                        }

                        if (result.status === 'built') {
                            const removeIdx = points.indexOf(point);
                            if (removeIdx !== -1) {
                                points.splice(removeIdx, 1);
                                savePoints();
                            }
                            builtCount++;
                            bot.chat(
                                `Built lamp at (${point.x}, ${point.y}, ${point.z}) (${builtCount} done, ${points.length - skippedKeys.size} left).`,
                            );
                        } else {
                            skippedKeys.add(coordKey);
                            skippedCount++;
                            bot.chat(
                                `Skipping lamp at (${point.x}, ${point.y}, ${point.z}): ${result.reason}.`,
                            );
                        }
                    } catch (error) {
                        if (!isCurrent(request)) return;
                        skippedKeys.add(coordKey);
                        skippedCount++;
                        console.error('Error building lamp:', error);
                        bot.chat(
                            `Could not build lamp at (${point.x}, ${point.y}, ${point.z}): ${error.message}`,
                        );
                    }
                }

                if (isCurrent(request)) {
                    if (skippedCount > 0) {
                        bot.chat(
                            `Finished: built ${builtCount} lamp(s), skipped ${skippedCount} (kept in queue).`,
                        );
                    } else {
                        bot.chat(
                            `Finished building all ${builtCount} lamp(s)!`,
                        );
                    }
                }
            } finally {
                if (request === buildRequest) {
                    active = false;
                    state = 'idle';
                    safeReleaseControls();
                    if (typeof bot.pathfinder?.setGoal === 'function') {
                        bot.pathfinder.setGoal(null);
                    }
                }
            }
        }

        bot.lamppost = {
            get active() {
                return active;
            },
            get state() {
                return state;
            },
            getPoints() {
                return points.map((p) => ({ ...p }));
            },
            addPoint,
            addPointFromPlayer,
            listPoints,
            undoPoint,
            removePoint,
            clearPoints,
            startBuild,
            stop,
        };
    };
}

const lamppostPlugin = createLamppostPlugin();

Object.assign(lamppostPlugin, {
    createLamppostPlugin,
    LAMP_RESOURCES,
    SCAFFOLD_REQUIRED_COUNT,
    SCAFFOLD_HEIGHT,
    SCAFFOLD_BLOCKS,
    DIRECTIONS,
    DIRECTION_ALIASES,
    normalizeDirection,
    yawToDirection,
    isAirBlock,
    isLiquidBlock,
    isSoftReplaceable,
    isSolidSupport,
    getBlueprintBlocks,
    calculateResourceStatus,
    formatMissingItems,
    formatRequiredResources,
    matchesExpectedProperties,
    shouldKeepBuilderItem,
});

module.exports = lamppostPlugin;
