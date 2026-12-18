'use strict';

const {
    Movements,
    goals: { GoalNear, GoalBlock },
} = require('mineflayer-pathfinder');
const Vec3 = require('vec3').Vec3 || require('vec3');
const { isClearable, selectBestTool } = require('./worldEdit');

const AIR_AND_LIQUID_BLOCKS = new Set([
    'air',
    'cave_air',
    'void_air',
    'water',
    'flowing_water',
    'lava',
    'flowing_lava',
    'bubble_column',
]);

const NON_PLACEABLE_BLOCKS = new Set([
    'air',
    'cave_air',
    'void_air',
    'water',
    'flowing_water',
    'lava',
    'flowing_lava',
    'bubble_column',
    'fire',
    'soul_fire',
    'nether_portal',
    'end_portal',
    'end_gateway',
    'bedrock',
    'barrier',
    'command_block',
    'chain_command_block',
    'repeating_command_block',
    'structure_block',
    'structure_void',
    'jigsaw',
    'light',
]);

const INTERACTIVE_EXACT_BLOCKS = new Set([
    'chest',
    'trapped_chest',
    'ender_chest',
    'barrel',
    'furnace',
    'blast_furnace',
    'smoker',
    'crafting_table',
    'anvil',
    'chipped_anvil',
    'damaged_anvil',
    'enchanting_table',
    'brewing_stand',
    'beacon',
    'hopper',
    'dropper',
    'dispenser',
    'lever',
    'lectern',
    'loom',
    'cartography_table',
    'grindstone',
    'smithing_table',
    'stonecutter',
    'composter',
    'note_block',
    'jukebox',
    'repeater',
    'comparator',
    'daylight_detector',
    'crafter',
]);

const INTERACTIVE_SUFFIXES = [
    '_door',
    '_trapdoor',
    '_fence_gate',
    '_button',
    '_bed',
    '_shulker_box',
    '_sign',
    '_hanging_sign',
];

const PLACEMENT_OFFSETS = [
    [0, -1, 0],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
    [0, 1, 0],
];

const STEP_OFF_CANDIDATES = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
    [1, 0, 1],
    [1, 0, -1],
    [-1, 0, 1],
    [-1, 0, -1],
    [1, 1, 0],
    [-1, 1, 0],
    [0, 1, 1],
    [0, 1, -1],
    [1, -1, 0],
    [-1, -1, 0],
    [0, -1, 1],
    [0, -1, -1],
    [2, 0, 0],
    [-2, 0, 0],
    [0, 0, 2],
    [0, 0, -2],
];

const DEFAULT_WAIT_POLL_MS = 750;
const WAIT_REMINDER_MS = 30_000;
const ITEM_PICKUP_RADIUS = 12;
const PLAYER_FOLLOW_MAX_RADIUS = 24;
const DEFAULT_INVENTORY_SLOTS = 36;
const BUSY_MESSAGE = 'I am busy filling a region. Use "stop fill" first.';

function isAirOrLiquid(block) {
    if (!block) return false;
    return AIR_AND_LIQUID_BLOCKS.has(block.name);
}

function isSolidReference(block) {
    if (!block || isAirOrLiquid(block)) return false;
    if (block.boundingBox === 'empty') return false;
    return true;
}

function isInteractiveBlock(block) {
    if (!block || typeof block.name !== 'string') return false;
    if (INTERACTIVE_EXACT_BLOCKS.has(block.name)) return true;
    return INTERACTIVE_SUFFIXES.some((suffix) => block.name.endsWith(suffix));
}

function isDroppedItemEntity(entity) {
    if (!entity || !entity.position) return false;
    if (entity.name === 'item') return true;
    if (entity.type === 'object' && entity.displayName === 'Item') return true;
    if (entity.objectType === 'Item') return true;
    return false;
}

function getInventoryItems(bot) {
    if (typeof bot.inventory?.items === 'function') {
        return bot.inventory.items().filter(Boolean);
    }
    return (bot.inventory?.slots || []).slice(1).filter(Boolean);
}

function countItemByName(bot, itemName) {
    let total = 0;
    for (const item of getInventoryItems(bot)) {
        if (item && item.name === itemName) {
            total += item.count || 0;
        }
    }
    return total;
}

function findItemByName(bot, itemName) {
    return (
        getInventoryItems(bot).find(
            (item) => item && item.name === itemName && (item.count || 0) > 0,
        ) || null
    );
}

function getEmptyInventorySlotCount(bot) {
    if (typeof bot.inventory?.emptySlotCount === 'function') {
        return bot.inventory.emptySlotCount();
    }
    const slots = bot.inventory?.slots;
    if (Array.isArray(slots) && slots.length >= 45) {
        let empty = 0;
        for (let i = 9; i < 45; i++) {
            if (!slots[i]) empty++;
        }
        return empty;
    }
    const used = getInventoryItems(bot).length;
    return Math.max(0, DEFAULT_INVENTORY_SLOTS - used);
}

function getMaxItemCapacity(bot, itemName) {
    const stackSize = bot.registry?.itemsByName?.[itemName]?.stackSize || 64;
    const items = getInventoryItems(bot);
    let have = 0;
    let partialRoom = 0;
    for (const item of items) {
        if (item && item.name === itemName) {
            const count = item.count || 0;
            have += count;
            partialRoom += Math.max(0, stackSize - count);
        }
    }
    const emptySlots = getEmptyInventorySlotCount(bot);
    return have + partialRoom + emptySlots * stackSize;
}

function normalizeBlockName(raw) {
    if (typeof raw !== 'string') return '';
    return raw.trim().toLowerCase().replace(/^minecraft:/, '');
}

function validatePlaceableBlockName(bot, rawName) {
    const name = normalizeBlockName(rawName);
    if (!name || !/^[a-z0-9_]+$/.test(name)) {
        return {
            ok: false,
            message: `Invalid block name "${rawName || ''}".`,
        };
    }
    if (NON_PLACEABLE_BLOCKS.has(name)) {
        return {
            ok: false,
            message: `"${name}" cannot be used to fill a region.`,
        };
    }
    const blocksByName = bot.registry?.blocksByName;
    if (blocksByName && !blocksByName[name]) {
        return {
            ok: false,
            message: `"${name}" is not a placeable block.`,
        };
    }
    const itemsByName = bot.registry?.itemsByName;
    if (itemsByName && !itemsByName[name]) {
        return {
            ok: false,
            message: `"${name}" is not a placeable block item.`,
        };
    }
    return { ok: true, blockName: name };
}

function resolveTargetBlockName(bot, username, explicitName) {
    if (explicitName !== null && explicitName !== undefined) {
        return validatePlaceableBlockName(bot, explicitName);
    }

    const player = bot.players?.[username]?.entity;
    if (!player) {
        return { ok: false, message: `I cannot see ${username} right now.` };
    }

    const held = player.heldItem || player.equipment?.[0] || null;
    if (!held || !held.name) {
        return {
            ok: false,
            message:
                'You are not holding a block. Hold a block or use "fill <block>".',
        };
    }

    return validatePlaceableBlockName(bot, held.name);
}

function getCuboidBounds(pos1, pos2) {
    const minX = Math.min(pos1.x, pos2.x) || 0;
    const maxX = Math.max(pos1.x, pos2.x) || 0;
    const minY = Math.min(pos1.y, pos2.y) || 0;
    const maxY = Math.max(pos1.y, pos2.y) || 0;
    const minZ = Math.min(pos1.z, pos2.z) || 0;
    const maxZ = Math.max(pos1.z, pos2.z) || 0;
    const width = maxX - minX + 1;
    const height = maxY - minY + 1;
    const depth = maxZ - minZ + 1;
    return {
        minX,
        maxX,
        minY,
        maxY,
        minZ,
        maxZ,
        width,
        height,
        depth,
        volume: width * height * depth,
    };
}

function computeFillPlan(bot, pos1, pos2, targetBlock) {
    const bounds = getCuboidBounds(pos1, pos2);
    let alreadyMatching = 0;
    let unbreakable = 0;
    let required = 0;

    for (let y = bounds.minY; y <= bounds.maxY; y++) {
        for (let x = bounds.minX; x <= bounds.maxX; x++) {
            for (let z = bounds.minZ; z <= bounds.maxZ; z++) {
                const block = bot.blockAt(new Vec3(x, y, z));
                if (block && block.name === targetBlock) {
                    alreadyMatching++;
                    continue;
                }
                if (
                    block &&
                    !isAirOrLiquid(block) &&
                    block.diggable === false
                ) {
                    unbreakable++;
                    continue;
                }
                if (
                    block &&
                    isClearable(block) &&
                    selectBestTool(bot, block).status ===
                        'missing_required_tool'
                ) {
                    unbreakable++;
                    continue;
                }
                required++;
            }
        }
    }

    const have = countItemByName(bot, targetBlock);
    const maxCapacity = getMaxItemCapacity(bot, targetBlock);

    return {
        bounds,
        totalBlocks: bounds.volume,
        alreadyMatching,
        unbreakable,
        required,
        have,
        missing: Math.max(0, required - have),
        maxCapacity,
    };
}

function findPlacementReference(bot, pos) {
    for (const [dx, dy, dz] of PLACEMENT_OFFSETS) {
        const neighbor = bot.blockAt(pos.offset(dx, dy, dz));
        if (isSolidReference(neighbor)) {
            return {
                refBlock: neighbor,
                face: new Vec3(-dx, -dy, -dz),
            };
        }
    }
    return null;
}

function botOverlapsBlock(bot, pos) {
    const entityPos = bot.entity?.position;
    if (!entityPos) return false;
    const feetY = entityPos.y;
    const headY = feetY + 1.8;
    const overlapsY = feetY < pos.y + 1.0 && headY > pos.y;
    if (!overlapsY) return false;

    const halfWidth = 0.3;
    const overlapsX =
        entityPos.x + halfWidth > pos.x &&
        entityPos.x - halfWidth < pos.x + 1.0;
    const overlapsZ =
        entityPos.z + halfWidth > pos.z &&
        entityPos.z - halfWidth < pos.z + 1.0;
    return overlapsX && overlapsZ;
}

function createFillPlugin(options = {}) {
    const {
        waitPollMs = DEFAULT_WAIT_POLL_MS,
        reminderIntervalMs = WAIT_REMINDER_MS,
    } = options;

    return function fillPlugin(bot) {
        let pos1 = null;
        let pos2 = null;
        let active = false;
        let state = 'idle'; // 'idle' | 'waiting' | 'filling'
        let request = 0;
        let previousMovements;
        let movementsSaved = false;
        let cancelWaitTimer = null;

        function isCurrent(req) {
            return active && req === request;
        }

        function sleep(ms, req) {
            return new Promise((resolve) => {
                if (!isCurrent(req)) {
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
            }
        }

        function applyFillMovements() {
            if (typeof bot.pathfinder?.setMovements !== 'function') return;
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
            if (
                movementsSaved &&
                typeof bot.pathfinder?.setMovements === 'function'
            ) {
                bot.pathfinder.setMovements(previousMovements);
                previousMovements = undefined;
                movementsSaved = false;
            }
        }

        function setPos(slot, x, y, z) {
            const point = {
                x: Math.floor(x) || 0,
                y: Math.floor(y) || 0,
                z: Math.floor(z) || 0,
            };
            if (slot === 1) {
                pos1 = point;
            } else {
                pos2 = point;
            }

            const label = `pos${slot}`;
            if (pos1 && pos2) {
                const b = getCuboidBounds(pos1, pos2);
                bot.chat(
                    `${label} set to (${point.x}, ${point.y}, ${point.z}). Selection: ${b.width}x${b.height}x${b.depth} (${b.volume} blocks).`,
                );
            } else {
                bot.chat(
                    `${label} set to (${point.x}, ${point.y}, ${point.z}).`,
                );
            }
            return point;
        }

        function setPosFromPlayer(slot, username, under = false) {
            const player = bot.players?.[username]?.entity;
            if (!player || !player.position) {
                bot.chat(`I cannot see ${username} right now.`);
                return null;
            }
            const floored = player.position.floored();
            return setPos(
                slot,
                floored.x,
                under ? floored.y - 1 : floored.y,
                floored.z,
            );
        }

        function showSelection() {
            if (!pos1 && !pos2) {
                bot.chat(
                    'No selection set. Use "pos1" and "pos2" to mark two corners.',
                );
                return;
            }
            const p1 = pos1
                ? `(${pos1.x}, ${pos1.y}, ${pos1.z})`
                : 'not set';
            const p2 = pos2
                ? `(${pos2.x}, ${pos2.y}, ${pos2.z})`
                : 'not set';
            if (pos1 && pos2) {
                const b = getCuboidBounds(pos1, pos2);
                bot.chat(
                    `Selection: pos1 ${p1}, pos2 ${p2} — ${b.width}x${b.height}x${b.depth} (${b.volume} blocks).`,
                );
            } else {
                bot.chat(`Selection: pos1 ${p1}, pos2 ${p2}.`);
            }
        }

        function clearSelection() {
            pos1 = null;
            pos2 = null;
            bot.chat('Selection cleared.');
        }

        function getSelection() {
            return {
                pos1: pos1 ? { ...pos1 } : null,
                pos2: pos2 ? { ...pos2 } : null,
            };
        }

        async function waitForResources(req, targetBlock, required, requester) {
            state = 'waiting';
            let have = countItemByName(bot, targetBlock);
            if (have >= required) return true;

            let lastMissing = required - have;
            let lastReminderAt = Date.now();
            bot.chat(
                `Need ${lastMissing} more ${targetBlock} (${have}/${required}). Drop them for me (or "stop fill").`,
            );

            while (isCurrent(req)) {
                have = countItemByName(bot, targetBlock);
                if (have >= required) {
                    bot.chat(
                        `Collected ${have}/${required} ${targetBlock}! Starting fill.`,
                    );
                    return true;
                }

                const missing = required - have;
                const now = Date.now();
                if (missing !== lastMissing) {
                    lastMissing = missing;
                    lastReminderAt = now;
                    bot.chat(
                        `Still need ${missing} more ${targetBlock} (${have}/${required}).`,
                    );
                } else if (now - lastReminderAt >= reminderIntervalMs) {
                    lastReminderAt = now;
                    bot.chat(
                        `Still waiting for ${missing} more ${targetBlock} (${have}/${required}).`,
                    );
                }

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
                    await bot.pathfinder
                        .goto(new GoalNear(x, y, z, 0))
                        .catch(() => {});
                } else if (requester) {
                    const player = bot.players?.[requester]?.entity;
                    if (player && player.position) {
                        const dist = player.position.distanceTo(
                            bot.entity.position,
                        );
                        if (dist > 3 && dist <= PLAYER_FOLLOW_MAX_RADIUS) {
                            const { x, y, z } = player.position;
                            await bot.pathfinder
                                .goto(new GoalNear(x, y, z, 2))
                                .catch(() => {});
                        }
                    }
                }

                await sleep(waitPollMs, req);
            }

            return false;
        }

        async function stepOffTargetIfNeeded(req, pos) {
            if (!isCurrent(req)) return false;
            if (!botOverlapsBlock(bot, pos)) return true;

            for (const [dx, dy, dz] of STEP_OFF_CANDIDATES) {
                const candidate = pos.offset(dx, dy, dz);
                if (
                    candidate.x === pos.x &&
                    candidate.y === pos.y &&
                    candidate.z === pos.z
                ) {
                    continue;
                }
                const floor = bot.blockAt(candidate.offset(0, -1, 0));
                const feet = bot.blockAt(candidate);
                const head = bot.blockAt(candidate.offset(0, 1, 0));
                if (
                    isSolidReference(floor) &&
                    (!feet || isAirOrLiquid(feet)) &&
                    (!head || isAirOrLiquid(head))
                ) {
                    try {
                        await bot.pathfinder.goto(
                            new GoalBlock(
                                candidate.x,
                                candidate.y,
                                candidate.z,
                            ),
                        );
                    } catch {
                        if (!isCurrent(req)) return false;
                        continue;
                    }
                    if (!isCurrent(req)) return false;
                    if (!botOverlapsBlock(bot, pos)) return true;
                }
            }

            return !botOverlapsBlock(bot, pos);
        }

        async function digForeignBlock(req, pos, block) {
            if (!isCurrent(req)) return { ok: false, cancelled: true };

            let current = block;
            if (current.diggable === false) {
                return { ok: false, cancelled: false };
            }

            let toolChoice = selectBestTool(bot, current);
            if (toolChoice.status === 'missing_required_tool') {
                return { ok: false, cancelled: false };
            }

            const canDigNow =
                typeof bot.canDigBlock === 'function'
                    ? bot.canDigBlock(current)
                    : bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) <=
                      4.5;

            if (!canDigNow) {
                try {
                    await bot.pathfinder.goto(
                        new GoalNear(pos.x, pos.y, pos.z, 3),
                    );
                } catch {
                    if (!isCurrent(req)) return { ok: false, cancelled: true };
                    return { ok: false, cancelled: false };
                }
                if (!isCurrent(req)) return { ok: false, cancelled: true };

                current = bot.blockAt(pos);
                if (!current || isAirOrLiquid(current)) {
                    return { ok: true, cancelled: false };
                }
                if (current.diggable === false) {
                    return { ok: false, cancelled: false };
                }
                if (
                    typeof bot.canDigBlock === 'function' &&
                    !bot.canDigBlock(current)
                ) {
                    return { ok: false, cancelled: false };
                }
                toolChoice = selectBestTool(bot, current);
                if (toolChoice.status === 'missing_required_tool') {
                    return { ok: false, cancelled: false };
                }
            }

            if (toolChoice.status === 'tool' && toolChoice.item) {
                await bot.equip(toolChoice.item, 'hand');
                if (!isCurrent(req)) return { ok: false, cancelled: true };
            }

            if (typeof bot.lookAt === 'function') {
                await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true);
                if (!isCurrent(req)) return { ok: false, cancelled: true };
            }

            try {
                await bot.dig(current, 'ignore');
            } catch {
                if (!isCurrent(req)) return { ok: false, cancelled: true };
                return { ok: false, cancelled: false };
            }
            if (!isCurrent(req)) return { ok: false, cancelled: true };

            const after = bot.blockAt(pos);
            return {
                ok: !after || isAirOrLiquid(after),
                cancelled: false,
            };
        }

        async function placeTargetBlock(req, pos, targetBlock) {
            if (!isCurrent(req)) return { status: 'cancelled' };

            let ref = findPlacementReference(bot, pos);
            if (!ref) return { status: 'deferred' };

            const dist = bot.entity.position.distanceTo(
                pos.offset(0.5, 0.5, 0.5),
            );
            if (dist > 4.2) {
                try {
                    await bot.pathfinder.goto(
                        new GoalNear(pos.x, pos.y, pos.z, 3),
                    );
                } catch {
                    if (!isCurrent(req)) return { status: 'cancelled' };
                    return { status: 'skipped' };
                }
                if (!isCurrent(req)) return { status: 'cancelled' };
            }

            const steppedOff = await stepOffTargetIfNeeded(req, pos);
            if (!isCurrent(req)) return { status: 'cancelled' };
            if (!steppedOff) return { status: 'skipped' };

            ref = findPlacementReference(bot, pos);
            if (!ref) return { status: 'deferred' };

            const item = findItemByName(bot, targetBlock);
            if (!item) return { status: 'out_of_items' };

            await bot.equip(item, 'hand');
            if (!isCurrent(req)) return { status: 'cancelled' };

            const useSneak = isInteractiveBlock(ref.refBlock);
            try {
                if (useSneak && typeof bot.setControlState === 'function') {
                    bot.setControlState('sneak', true);
                }

                if (typeof bot._placeBlockWithOptions === 'function') {
                    await bot._placeBlockWithOptions(ref.refBlock, ref.face, {
                        forceLook: true,
                        swingArm: 'right',
                    });
                } else {
                    await bot.placeBlock(ref.refBlock, ref.face);
                }
            } catch {
                if (!isCurrent(req)) return { status: 'cancelled' };
                return { status: 'skipped' };
            } finally {
                if (useSneak && typeof bot.setControlState === 'function') {
                    bot.setControlState('sneak', false);
                }
            }

            if (!isCurrent(req)) return { status: 'cancelled' };
            const placedBlock = bot.blockAt(pos);
            if (placedBlock && placedBlock.name === targetBlock) {
                return { status: 'placed' };
            }
            return { status: 'skipped' };
        }

        function stop(announce = true) {
            if (!active) {
                if (announce) bot.chat('I am not filling a region.');
                return;
            }

            request++;
            active = false;
            state = 'idle';
            if (cancelWaitTimer) {
                cancelWaitTimer();
                cancelWaitTimer = null;
            }
            safeReleaseControls();
            if (typeof bot.stopDigging === 'function') bot.stopDigging();
            if (typeof bot.pathfinder?.setGoal === 'function') {
                bot.pathfinder.setGoal(null);
            }
            restoreMovements();

            if (announce) bot.chat('Stopped filling.');
        }

        async function start(username, explicitBlockName = null) {
            if (active) {
                bot.chat(BUSY_MESSAGE);
                return;
            }

            if (!pos1 || !pos2) {
                bot.chat(
                    'Selection is incomplete. Set both "pos1" and "pos2" first.',
                );
                return;
            }

            const resolved = resolveTargetBlockName(
                bot,
                username,
                explicitBlockName,
            );
            if (!resolved.ok) {
                bot.chat(resolved.message);
                return;
            }
            const targetBlock = resolved.blockName;

            const plan = computeFillPlan(bot, pos1, pos2, targetBlock);
            if (plan.required === 0) {
                bot.chat(`Region is already filled with ${targetBlock}.`);
                return;
            }

            if (plan.required > plan.maxCapacity) {
                bot.chat(
                    `Need ${plan.required} ${targetBlock}, which exceeds my inventory capacity (${plan.maxCapacity} max). Please split the region.`,
                );
                return;
            }

            const currentRequest = ++request;
            active = true;
            state = 'waiting';

            let placed = 0;
            let replaced = 0;
            let skipped = 0;

            try {
                applyFillMovements();

                const ready = await waitForResources(
                    currentRequest,
                    targetBlock,
                    plan.required,
                    username,
                );
                if (!ready || !isCurrent(currentRequest)) return;

                state = 'filling';
                bot.chat(
                    `Filling ${plan.totalBlocks} blocks with ${targetBlock} (${plan.required} to place).`,
                );

                const { minX, maxX, minY, maxY, minZ, maxZ } = plan.bounds;

                for (let y = minY; y <= maxY; y++) {
                    if (!isCurrent(currentRequest)) return;

                    let pending = [];
                    let reverseZ = false;
                    for (let x = minX; x <= maxX; x++) {
                        if (reverseZ) {
                            for (let z = maxZ; z >= minZ; z--) {
                                pending.push(new Vec3(x, y, z));
                            }
                        } else {
                            for (let z = minZ; z <= maxZ; z++) {
                                pending.push(new Vec3(x, y, z));
                            }
                        }
                        reverseZ = !reverseZ;
                    }

                    while (pending.length > 0 && isCurrent(currentRequest)) {
                        let madeProgress = false;
                        const nextPending = [];

                        for (const pos of pending) {
                            if (!isCurrent(currentRequest)) return;

                            let block = bot.blockAt(pos);
                            if (!block) {
                                try {
                                    await bot.pathfinder.goto(
                                        new GoalNear(pos.x, pos.y, pos.z, 3),
                                    );
                                } catch {
                                    if (!isCurrent(currentRequest)) return;
                                    skipped++;
                                    continue;
                                }
                                if (!isCurrent(currentRequest)) return;
                                block = bot.blockAt(pos);
                                if (!block) {
                                    skipped++;
                                    continue;
                                }
                            }

                            if (block.name === targetBlock) continue;

                            let wasReplaced = false;
                            if (!isAirOrLiquid(block)) {
                                // Only dig if we either have a placement ref already,
                                // or the block itself can be replaced once cleared.
                                const digResult = await digForeignBlock(
                                    currentRequest,
                                    pos,
                                    block,
                                );
                                if (digResult.cancelled) return;
                                if (!digResult.ok) {
                                    skipped++;
                                    continue;
                                }
                                wasReplaced = true;
                            }

                            const placeResult = await placeTargetBlock(
                                currentRequest,
                                pos,
                                targetBlock,
                            );
                            if (placeResult.status === 'cancelled') return;

                            if (placeResult.status === 'placed') {
                                placed++;
                                if (wasReplaced) replaced++;
                                madeProgress = true;
                            } else if (placeResult.status === 'deferred') {
                                nextPending.push(pos);
                            } else {
                                skipped++;
                            }
                        }

                        if (!madeProgress) {
                            skipped += nextPending.length;
                            break;
                        }
                        pending = nextPending;
                    }
                }

                if (!isCurrent(currentRequest)) return;

                const details = [`${placed} placed`];
                if (replaced > 0) details.push(`${replaced} replaced`);
                if (skipped > 0) details.push(`${skipped} skipped`);
                bot.chat(
                    `Finished filling region with ${targetBlock} (${details.join(', ')}).`,
                );
            } catch (error) {
                if (!isCurrent(currentRequest)) return;
                console.error('Could not finish filling region:', error);
                bot.chat('I could not finish filling the region.');
            } finally {
                if (currentRequest === request) {
                    active = false;
                    state = 'idle';
                    safeReleaseControls();
                    if (typeof bot.pathfinder?.setGoal === 'function') {
                        bot.pathfinder.setGoal(null);
                    }
                    restoreMovements();
                }
            }
        }

        bot.fill = {
            get active() {
                return active;
            },
            get state() {
                return state;
            },
            getSelection,
            setPos,
            setPosFromPlayer,
            showSelection,
            clearSelection,
            start,
            stop,
        };
    };
}

const fillPlugin = createFillPlugin();

Object.assign(fillPlugin, {
    createFillPlugin,
    BUSY_MESSAGE,
    isAirOrLiquid,
    isSolidReference,
    isInteractiveBlock,
    normalizeBlockName,
    validatePlaceableBlockName,
    resolveTargetBlockName,
    getCuboidBounds,
    computeFillPlan,
    findPlacementReference,
    botOverlapsBlock,
});

module.exports = fillPlugin;
