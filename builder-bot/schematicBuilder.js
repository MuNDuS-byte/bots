'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
    Movements,
    goals: { GoalNear, GoalBlock },
} = require('mineflayer-pathfinder');
const Vec3 = require('vec3').Vec3 || require('vec3');

const {
    DEFAULT_SCHEMATICS_DIR,
    listSchematics,
    loadSchematicReference,
    rotateSchematic,
} = require('./schematicParser');

const {
    SCAFFOLD_BLOCKS,
    DIRECTIONS,
    yawToDirection,
    normalizeDirection,
} = require('./lamppost');

const DEFAULT_STATE_PATH = path.join(__dirname, 'build-state.json');
const VERTICAL_BAND_HEIGHT = 4;
const EYE_HEIGHT = 1.62;
const PLACE_REACH_DISTANCE = 4.0;
const CHEST_SEARCH_RADIUS = 24;
const CHEST_OPEN_TIMEOUT_MS = 5000;
const SECONDARY_RESERVE_SLOTS = 4;
const SPARE_SCAFFOLD_KEEP = 6;
const PROTECTED_TOOL_SUFFIXES = ['_pickaxe', '_shovel', '_axe', '_hoe'];
const SCAFFOLD_CLEARANCE_Y = 1.02;
const MAX_SCAFFOLD_ATTEMPTS = 4;
const MAX_SCAFFOLD_COLUMN_TRIES = 6;
const MAX_PLACE_ATTEMPTS = 3;
const MAX_REPAIR_PASSES = 2;
const CEILING_HIT_MIN_RISE = 0.6;
const STUCK_MIN_DISTANCE = 0.4;
const MAX_STUCK_RESETS = 2;
const MAX_ESCAPE_BREACHES = 12;
const DEFAULT_JUMP_APEX_TIMEOUT_MS = 700;
const DEFAULT_LANDING_TIMEOUT_MS = 1000;
const DEFAULT_CENTER_TIMEOUT_MS = 250;
const DEFAULT_GOTO_TIMEOUT_MS = 6000;
const DEFAULT_STUCK_TIMEOUT_MS = 2500;
const DEFAULT_POST_PLACE_DELAY_MS = 60;
const DEFAULT_LOOK_SYNC_TIMEOUT_MS = 120;
const DEFAULT_WAIT_POLL_MS = 750;
const WAIT_REMINDER_MS = 30_000;
const ITEM_PICKUP_RADIUS = 12;
const PLAYER_FOLLOW_MAX_RADIUS = 24;
const MAX_CHAT_LINE_LENGTH = 180;
const BUSY_MESSAGE = 'I am busy building a schematic. Use "stop build" first.';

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

const CONTAINER_BLOCKS = new Set(['chest', 'trapped_chest', 'barrel']);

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

const ATTACHED_EXACT_BLOCKS = new Set([
    'torch',
    'wall_torch',
    'soul_torch',
    'soul_wall_torch',
    'redstone_torch',
    'redstone_wall_torch',
    'lantern',
    'soul_lantern',
    'lever',
    'ladder',
    'vine',
    'tripwire_hook',
    'snow',
    'rail',
    'powered_rail',
    'detector_rail',
    'activator_rail',
    'redstone_wire',
    'repeater',
    'comparator',
    'flower_pot',
    'candle',
    'bell',
    'painting',
    'scaffolding',
]);

const ATTACHED_SUFFIXES = [
    '_door',
    '_trapdoor',
    '_button',
    '_pressure_plate',
    '_carpet',
    '_sign',
    '_hanging_sign',
    '_banner',
    '_bed',
    '_head',
    '_skull',
    '_candle',
];

const OPPOSITE_FACING = Object.freeze({
    north: 'south',
    south: 'north',
    east: 'west',
    west: 'east',
});

const FACING_VECTORS = Object.freeze({
    north: [0, 0, -1],
    south: [0, 0, 1],
    east: [1, 0, 0],
    west: [-1, 0, 0],
});

const SAME_AS_LOOK_SUFFIXES = ['_stairs', '_door', '_fence_gate', '_bed'];
const SAME_AS_LOOK_EXACT = new Set(['repeater', 'comparator']);

const TOOL_TIER_RANKS = {
    netherite: 6,
    diamond: 5,
    golden: 4,
    iron: 3,
    stone: 2,
    wooden: 1,
};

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

function posKey(pos) {
    return `${pos.x},${pos.y},${pos.z}`;
}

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

function isAttachedBlock(entry) {
    const name = entry?.name || '';
    if (ATTACHED_EXACT_BLOCKS.has(name)) return true;
    return ATTACHED_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function isWallAttachedBlock(entry) {
    const name = entry?.name || '';
    const props = entry?.props || {};
    if (
        name === 'wall_torch' ||
        name === 'soul_wall_torch' ||
        name === 'redstone_wall_torch' ||
        name === 'ladder' ||
        name === 'tripwire_hook' ||
        name.endsWith('_wall_sign') ||
        name.endsWith('_wall_hanging_sign') ||
        name.endsWith('_wall_banner') ||
        name.endsWith('_wall_head') ||
        name.endsWith('_wall_skull')
    ) {
        return true;
    }
    if (
        (name.endsWith('_button') || name === 'lever') &&
        props.face === 'wall'
    ) {
        return true;
    }
    return false;
}

function isCeilingAttachedBlock(entry) {
    const name = entry?.name || '';
    const props = entry?.props || {};
    if ((name === 'lantern' || name === 'soul_lantern') && props.hanging === 'true') {
        return true;
    }
    if (
        (name.endsWith('_button') || name === 'lever') &&
        props.face === 'ceiling'
    ) {
        return true;
    }
    if (name === 'bell' && props.attachment === 'ceiling') {
        return true;
    }
    return false;
}

function isFloorAttachedBlock(entry) {
    const name = entry?.name || '';
    const props = entry?.props || {};
    if (
        name === 'torch' ||
        name === 'soul_torch' ||
        name === 'redstone_torch' ||
        name === 'flower_pot' ||
        name === 'redstone_wire' ||
        name === 'repeater' ||
        name === 'comparator' ||
        name === 'rail' ||
        name === 'powered_rail' ||
        name === 'detector_rail' ||
        name === 'activator_rail' ||
        name.endsWith('_door') ||
        name.endsWith('_bed') ||
        name.endsWith('_carpet') ||
        name.endsWith('_pressure_plate')
    ) {
        return true;
    }
    if ((name === 'lantern' || name === 'soul_lantern') && props.hanging !== 'true') {
        return true;
    }
    if (
        (name.endsWith('_button') || name === 'lever') &&
        props.face === 'floor'
    ) {
        return true;
    }
    return false;
}

function getEyePosition(bot) {
    const p = bot.entity?.position;
    if (!p) return new Vec3(0, EYE_HEIGHT, 0);
    return p.offset(0, EYE_HEIGHT, 0);
}

function isWithinReach(bot, pos, maxDist = PLACE_REACH_DISTANCE) {
    return (
        getEyePosition(bot).distanceTo(pos.offset(0.5, 0.5, 0.5)) <= maxDist
    );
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

function getEmptySlotCount(bot) {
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
    return Math.max(0, 36 - getInventoryItems(bot).length);
}

function getFreeRoomForItem(bot, itemName, reserveEmptySlots = 2) {
    const stackSize = bot.registry?.itemsByName?.[itemName]?.stackSize || 64;
    let partialRoom = 0;
    for (const item of getInventoryItems(bot)) {
        if (item && item.name === itemName) {
            partialRoom += Math.max(0, stackSize - (item.count || 0));
        }
    }
    const usableEmpty = Math.max(0, getEmptySlotCount(bot) - reserveEmptySlots);
    return partialRoom + usableEmpty * stackSize;
}

function isProtectedKeepItem(bot, itemName) {
    if (typeof itemName !== 'string' || !itemName) return true;
    if (itemName === 'shears') return true;
    if (PROTECTED_TOOL_SUFFIXES.some((suffix) => itemName.endsWith(suffix))) {
        return true;
    }
    if (itemName.endsWith('_bed')) return true;
    if (bot.registry?.foodsByName?.[itemName]) return true;
    return false;
}

function getContainerFreeRoom(win, itemName, stackSize = 64) {
    if (!win) return 0;
    const slotCount =
        Number.isInteger(win.inventoryStart) && win.inventoryStart > 0
            ? win.inventoryStart
            : 27;
    if (Array.isArray(win.slots) && win.slots.length >= slotCount) {
        let room = 0;
        for (let i = 0; i < slotCount; i++) {
            const slotItem = win.slots[i];
            if (!slotItem || (slotItem.count || 0) <= 0) {
                room += stackSize;
            } else if (slotItem.name === itemName) {
                room += Math.max(0, stackSize - (slotItem.count || 0));
            }
        }
        return room;
    }
    if (typeof win.containerItems === 'function') {
        const items = win.containerItems().filter((it) => it && it.count > 0);
        let room = Math.max(0, slotCount - items.length) * stackSize;
        for (const item of items) {
            if (item.name === itemName) {
                room += Math.max(0, stackSize - (item.count || 0));
            }
        }
        return room;
    }
    return 0;
}

function pickDepositCandidates(bot, priorityItem, bandNeeds, remainingMaterials) {
    const items = getInventoryItems(bot);
    const byName = new Map();

    for (const item of items) {
        if (!item || !item.name || (item.count || 0) <= 0) continue;
        let entry = byName.get(item.name);
        if (!entry) {
            entry = {
                name: item.name,
                type: item.type,
                metadata: item.metadata ?? null,
                stackSize:
                    item.stackSize ||
                    bot.registry?.itemsByName?.[item.name]?.stackSize ||
                    64,
                total: 0,
            };
            byName.set(item.name, entry);
        }
        entry.total += item.count;
    }

    let keptScaffoldName = null;
    for (const scName of SCAFFOLD_BLOCKS) {
        const entry = byName.get(scName);
        if (!entry) continue;
        const reserved = remainingMaterials?.[scName] || 0;
        if (entry.total > reserved) {
            keptScaffoldName = scName;
            break;
        }
    }

    const candidates = [];
    for (const entry of byName.values()) {
        const { name, total } = entry;
        if (name === priorityItem) continue;
        if (isProtectedKeepItem(bot, name)) continue;

        const rem = remainingMaterials?.[name] || 0;
        const band = bandNeeds?.get?.(name) || 0;

        if (rem <= 0) {
            const keep =
                name === keptScaffoldName
                    ? Math.min(SPARE_SCAFFOLD_KEEP, total)
                    : 0;
            const freeQty = total - keep;
            if (freeQty > 0) {
                candidates.push({
                    ...entry,
                    count: freeQty,
                    tier: 1,
                    sortKey: -freeQty,
                });
            }
            if (keep > 0) {
                candidates.push({
                    ...entry,
                    count: keep,
                    tier: 3,
                    sortKey: 0,
                });
            }
            continue;
        }

        const keepScaffold =
            name === keptScaffoldName
                ? Math.min(SPARE_SCAFFOLD_KEEP, Math.max(0, total - rem))
                : 0;
        const excessTotal = Math.max(0, total - rem - keepScaffold);
        if (excessTotal > 0) {
            candidates.push({
                ...entry,
                count: excessTotal,
                tier: 2,
                sortKey: -1_000_000 - excessTotal,
            });
        }

        const usableForBuild = total - excessTotal - keepScaffold;
        if (band <= 0) {
            if (usableForBuild > 0) {
                candidates.push({
                    ...entry,
                    count: usableForBuild,
                    tier: 2,
                    sortKey: rem,
                });
            }
        } else {
            const excessBand = Math.max(0, usableForBuild - band);
            if (excessBand > 0) {
                candidates.push({
                    ...entry,
                    count: excessBand,
                    tier: 2,
                    sortKey: 500_000 + band,
                });
            }
            const inBandQty = Math.min(usableForBuild, band);
            if (inBandQty > 0) {
                candidates.push({
                    ...entry,
                    count: inBandQty,
                    tier: 3,
                    sortKey: band,
                });
            }
        }

        if (keepScaffold > 0) {
            candidates.push({
                ...entry,
                count: keepScaffold,
                tier: 3,
                sortKey: 0,
            });
        }
    }

    candidates.sort((a, b) => a.tier - b.tier || a.sortKey - b.sortKey);
    return candidates;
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

const VERIFIED_BLOCK_PROPERTIES = [
    'facing',
    'half',
    'axis',
    'hanging',
    'face',
];

function isBlockMatchingSchematic(liveBlock, entry) {
    if (!liveBlock || liveBlock.name !== entry.name) return false;
    const liveProps = getBlockProperties(liveBlock);
    if (Object.keys(liveProps).length === 0) return true;

    const props = entry.props || {};
    if (
        entry.name.endsWith('_slab') &&
        props.type !== undefined &&
        liveProps.type !== undefined &&
        String(liveProps.type).toLowerCase() !==
            String(props.type).toLowerCase()
    ) {
        return false;
    }

    for (const key of VERIFIED_BLOCK_PROPERTIES) {
        if (props[key] === undefined || liveProps[key] === undefined) continue;
        if (
            String(liveProps[key]).toLowerCase() !==
            String(props[key]).toLowerCase()
        ) {
            return false;
        }
    }
    return true;
}

function getLookYawForBlock(name, facing) {
    if (!facing || !DIRECTIONS[facing]) return null;
    const sameAsLook =
        SAME_AS_LOOK_EXACT.has(name) ||
        SAME_AS_LOOK_SUFFIXES.some((s) => name.endsWith(s));
    const lookDir = sameAsLook ? facing : OPPOSITE_FACING[facing];
    return DIRECTIONS[lookDir]?.yaw ?? null;
}

function getRequiredPlacementOffsets(entry) {
    const name = entry.name || '';
    const props = entry.props || {};
    const isDoor = name.endsWith('_door');
    const isSlab = name.endsWith('_slab');

    let candidateOffsets = PLACEMENT_OFFSETS;
    let halfOption;

    if (
        isWallAttachedBlock(entry) &&
        props.facing &&
        FACING_VECTORS[props.facing]
    ) {
        const [fx, fy, fz] = FACING_VECTORS[props.facing];
        candidateOffsets = [[-fx, -fy, -fz]];
    } else if (isCeilingAttachedBlock(entry)) {
        candidateOffsets = [[0, 1, 0]];
    } else if (isFloorAttachedBlock(entry)) {
        candidateOffsets = [[0, -1, 0]];
    } else if (props.axis === 'x') {
        candidateOffsets = [
            [-1, 0, 0],
            [1, 0, 0],
        ];
    } else if (props.axis === 'z') {
        candidateOffsets = [
            [0, 0, -1],
            [0, 0, 1],
        ];
    } else if (props.axis === 'y') {
        candidateOffsets = [
            [0, -1, 0],
            [0, 1, 0],
        ];
    } else if (isSlab && props.type === 'double') {
        halfOption = 'bottom';
        candidateOffsets = [
            [0, -1, 0],
            [1, 0, 0],
            [-1, 0, 0],
            [0, 0, 1],
            [0, 0, -1],
        ];
    } else if (!isDoor && (props.half === 'top' || props.type === 'top')) {
        halfOption = 'top';
        candidateOffsets = [
            [0, 1, 0],
            [1, 0, 0],
            [-1, 0, 0],
            [0, 0, 1],
            [0, 0, -1],
        ];
    } else if (
        !isDoor &&
        (props.half === 'bottom' || props.type === 'bottom')
    ) {
        halfOption = 'bottom';
        candidateOffsets = [
            [0, -1, 0],
            [1, 0, 0],
            [-1, 0, 0],
            [0, 0, 1],
            [0, 0, -1],
        ];
    }

    return { candidateOffsets, halfOption, isSlab };
}

function isFullCubeBlock(block) {
    if (!block || !block.name) return false;
    const n = block.name;
    if (n.endsWith('_slab')) {
        return String(getBlockProperties(block).type || '') === 'double';
    }
    if (n.endsWith('_stairs')) return false;
    if (
        n.endsWith('_trapdoor') ||
        n.endsWith('_door') ||
        n.endsWith('_fence') ||
        n.endsWith('_wall') ||
        n.endsWith('_pane') ||
        n.endsWith('_carpet')
    ) {
        return false;
    }
    return isSolidReference(block);
}

function getPlacementClickPoint(placement, halfOverride = undefined) {
    const half = halfOverride ?? placement.half;
    let dx = 0.5 + placement.face.x * 0.5;
    let dy = 0.5 + placement.face.y * 0.5;
    let dz = 0.5 + placement.face.z * 0.5;
    if (dy === 0.5) {
        if (half === 'top') dy += 0.25;
        else if (half === 'bottom') dy -= 0.25;
    }
    return placement.refBlock.position.offset(dx, dy, dz);
}

function isPlacementWithinReach(
    bot,
    pos,
    placement,
    maxDist = PLACE_REACH_DISTANCE,
    halfOverride = undefined,
) {
    const eye = getEyePosition(bot);
    if (placement?.refBlock?.position && placement?.face) {
        const clickPoint = getPlacementClickPoint(placement, halfOverride);
        if (eye.distanceTo(clickPoint) > maxDist) return false;
    }
    return eye.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= maxDist + 0.35;
}

function getPlacementCandidatesForSchematicBlock(bot, pos, entry) {
    const name = entry.name;
    const props = entry.props || {};
    const { candidateOffsets, halfOption, isSlab } =
        getRequiredPlacementOffsets(entry);

    const lookYaw =
        !isWallAttachedBlock(entry) && props.facing
            ? getLookYawForBlock(name, props.facing)
            : null;

    const results = [];
    for (let idx = 0; idx < candidateOffsets.length; idx++) {
        const [dx, dy, dz] = candidateOffsets[idx];
        const neighbor = bot.blockAt(pos.offset(dx, dy, dz));
        if (!isSolidReference(neighbor)) continue;

        const face = new Vec3(-dx, -dy, -dz);

        // Prevent clicking an existing half slab of the same material on the face that merges into a double slab.
        if (isSlab && neighbor.name === name) {
            const neighborType = String(
                getBlockProperties(neighbor).type || '',
            ).toLowerCase();
            if (face.y > 0 && neighborType === 'bottom') continue;
            if (face.y < 0 && neighborType === 'top') continue;
        }

        // Prefer non-interactive full-cube blocks for side-face half-sensitive placements.
        let priority = idx;
        if (halfOption && face.y === 0) {
            if (isFullCubeBlock(neighbor) && !isInteractiveBlock(neighbor)) {
                priority -= 100;
            } else if (!isInteractiveBlock(neighbor)) {
                priority -= 50;
            }
        } else if (!isInteractiveBlock(neighbor)) {
            priority -= 20;
        }

        results.push({
            refBlock: neighbor,
            face,
            half: halfOption,
            lookYaw,
            offsetKey: `${dx},${dy},${dz}`,
            priority,
        });
    }

    results.sort((a, b) => a.priority - b.priority);
    return results;
}

function choosePlacementForSchematicBlock(bot, pos, entry) {
    const candidates = getPlacementCandidatesForSchematicBlock(bot, pos, entry);
    return candidates[0] || null;
}

function botOverlapsBlock(bot, pos) {
    const entityPos = bot.entity?.position;
    if (!entityPos) return false;
    const feetY = entityPos.y;
    const headY = feetY + 1.8;
    if (!(feetY < pos.y + 1.0 && headY > pos.y)) return false;

    const halfWidth = 0.3;
    return (
        entityPos.x + halfWidth > pos.x &&
        entityPos.x - halfWidth < pos.x + 1.0 &&
        entityPos.z + halfWidth > pos.z &&
        entityPos.z - halfWidth < pos.z + 1.0
    );
}

function getToolTierRank(itemName) {
    if (typeof itemName !== 'string') return 0;
    for (const [tier, rank] of Object.entries(TOOL_TIER_RANKS)) {
        if (itemName.startsWith(`${tier}_`)) return rank;
    }
    return 0;
}

function pickToolForBlock(bot, block) {
    if (!block || !block.name) return null;
    const items = getInventoryItems(bot);
    const harvestTools = block.harvestTools;
    const requiresTool =
        Boolean(harvestTools) &&
        typeof harvestTools === 'object' &&
        Object.keys(harvestTools).length > 0;

    if (requiresTool) {
        const eligible = items
            .filter((item) => Boolean(harvestTools[item.type]))
            .sort((a, b) => getToolTierRank(b.name) - getToolTierRank(a.name));
        if (eligible.length === 0) return { missingRequired: true, item: null };
        return { missingRequired: false, item: eligible[0] };
    }

    const name = block.name;
    let suffix = null;
    if (
        name.includes('dirt') ||
        name.includes('sand') ||
        name.includes('gravel') ||
        name.includes('grass_block') ||
        name === 'clay' ||
        name === 'snow' ||
        name === 'snow_block'
    ) {
        suffix = '_shovel';
    } else if (
        name.includes('log') ||
        name.includes('wood') ||
        name.includes('planks') ||
        name.includes('fence') ||
        name.includes('chest') ||
        name.includes('door') ||
        name.includes('trapdoor') ||
        name.includes('sign')
    ) {
        suffix = '_axe';
    } else if (
        name.includes('stone') ||
        name.includes('brick') ||
        name.includes('ore') ||
        name.includes('deepslate') ||
        name.includes('iron') ||
        name.includes('copper') ||
        name.includes('terracotta') ||
        name.includes('concrete') ||
        name.includes('lantern') ||
        name.includes('netherrack')
    ) {
        suffix = '_pickaxe';
    }

    if (!suffix) return { missingRequired: false, item: null };
    const candidates = items
        .filter((item) => typeof item.name === 'string' && item.name.endsWith(suffix))
        .sort((a, b) => getToolTierRank(b.name) - getToolTierRank(a.name));
    return { missingRequired: false, item: candidates[0] || null };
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
    if (line) bot.chat(line);
}

function formatMaterialsSummary(materials, maxItems = 12) {
    const entries = Object.entries(materials)
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1]);
    const shown = entries.slice(0, maxItems).map(([n, c]) => `${n} x${c}`);
    if (entries.length > maxItems) {
        shown.push(`+${entries.length - maxItems} more`);
    }
    return shown;
}

function createSchematicBuilderPlugin(options = {}) {
    const {
        schematicsDir = DEFAULT_SCHEMATICS_DIR,
        statePath = DEFAULT_STATE_PATH,
        persistState = true,
        fetchImpl = globalThis.fetch,
        waitPollMs = DEFAULT_WAIT_POLL_MS,
        reminderIntervalMs = WAIT_REMINDER_MS,
        chestOpenTimeoutMs = CHEST_OPEN_TIMEOUT_MS,
        jumpApexTimeoutMs = DEFAULT_JUMP_APEX_TIMEOUT_MS,
        landingTimeoutMs = DEFAULT_LANDING_TIMEOUT_MS,
        centerTimeoutMs = DEFAULT_CENTER_TIMEOUT_MS,
        gotoTimeoutMs = DEFAULT_GOTO_TIMEOUT_MS,
        stuckTimeoutMs = DEFAULT_STUCK_TIMEOUT_MS,
        postPlaceDelayMs = DEFAULT_POST_PLACE_DELAY_MS,
        lookSyncTimeoutMs = DEFAULT_LOOK_SYNC_TIMEOUT_MS,
    } = options;

    return function schematicBuilderPlugin(bot) {
        let active = false;
        let state = 'idle'; // 'idle' | 'clearing' | 'building' | 'refilling' | 'waiting' | 'scaffolding' | 'verifying'
        let currentName = null;
        let progressPlaced = 0;
        let progressTotal = 0;
        let request = 0;
        let previousMovements;
        let movementsSaved = false;
        let cancelWaitTimer = null;
        let activeWindow = null;

        function loadSavedBuildState() {
            if (!persistState || !statePath) return null;
            try {
                if (!fs.existsSync(statePath)) return null;
                const raw = fs.readFileSync(statePath, 'utf8');
                const parsed = JSON.parse(raw);
                const dir = normalizeDirection(parsed?.direction);
                if (
                    !parsed ||
                    typeof parsed.ref !== 'string' ||
                    !parsed.ref ||
                    !parsed.origin ||
                    !Number.isFinite(parsed.origin.x) ||
                    !Number.isFinite(parsed.origin.y) ||
                    !Number.isFinite(parsed.origin.z) ||
                    !dir
                ) {
                    return null;
                }
                return {
                    ref: parsed.ref,
                    name:
                        typeof parsed.name === 'string' && parsed.name
                            ? parsed.name
                            : parsed.ref,
                    origin: {
                        x: Math.floor(parsed.origin.x),
                        y: Math.floor(parsed.origin.y),
                        z: Math.floor(parsed.origin.z),
                    },
                    direction: dir,
                };
            } catch {
                return null;
            }
        }

        function saveBuildState(nextState) {
            savedBuild = nextState;
            if (!persistState || !statePath) return;
            try {
                fs.mkdirSync(path.dirname(statePath), { recursive: true });
                fs.writeFileSync(
                    statePath,
                    `${JSON.stringify(nextState, null, 2)}\n`,
                    'utf8',
                );
            } catch (error) {
                console.error('Failed to save build state:', error);
            }
        }

        function clearSavedBuildState() {
            savedBuild = null;
            if (!persistState || !statePath) return;
            try {
                if (fs.existsSync(statePath)) {
                    fs.unlinkSync(statePath);
                }
            } catch (error) {
                console.error('Failed to clear build state:', error);
            }
        }

        let savedBuild = loadSavedBuildState();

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
                    if (cancelWaitTimer === finish) cancelWaitTimer = null;
                    resolve();
                };
                cancelWaitTimer = finish;
                const timer = setTimeout(finish, ms);
                if (typeof timer.unref === 'function') timer.unref();
            });
        }

        function waitUntilCondition(req, predicate, timeoutMs) {
            return new Promise((resolve) => {
                if (!isCurrent(req)) {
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
                    if (cancelWaitTimer === onCancel) cancelWaitTimer = null;
                    resolve(matched);
                };
                const onCancel = () => finish(false);
                const check = () => {
                    if (!isCurrent(req)) {
                        finish(false);
                        return;
                    }
                    if (predicate()) finish(true);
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

        function waitPhysicsTicks(req, tickCount, timeoutMs) {
            return new Promise((resolve) => {
                if (!isCurrent(req) || tickCount <= 0 || timeoutMs <= 0) {
                    resolve();
                    return;
                }
                let seen = 0;
                let settled = false;
                const finish = () => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    if (typeof bot.removeListener === 'function') {
                        bot.removeListener('physicsTick', onTick);
                    }
                    if (cancelWaitTimer === finish) cancelWaitTimer = null;
                    resolve();
                };
                const onTick = () => {
                    if (!isCurrent(req)) {
                        finish();
                        return;
                    }
                    seen++;
                    if (seen >= tickCount) finish();
                };
                cancelWaitTimer = finish;
                if (typeof bot.on === 'function') {
                    bot.on('physicsTick', onTick);
                }
                const timer = setTimeout(finish, timeoutMs);
                if (typeof timer.unref === 'function') timer.unref();
            });
        }

        function stopMovementBeforeAction() {
            if (typeof bot.pathfinder?.setGoal === 'function') {
                bot.pathfinder.setGoal(null);
            }
            if (typeof bot.setControlState === 'function') {
                for (const ctrl of [
                    'jump',
                    'forward',
                    'back',
                    'left',
                    'right',
                    'sprint',
                ]) {
                    try {
                        bot.setControlState(ctrl, false);
                    } catch {
                        // Ignore unsupported mock controls.
                    }
                }
            }
        }

        function gotoSafe(req, goal, opts = {}) {
            if (
                !isCurrent(req) ||
                typeof bot.pathfinder?.goto !== 'function'
            ) {
                return Promise.resolve({ ok: false, stuck: false });
            }

            const maxTimeoutMs = opts.timeoutMs ?? gotoTimeoutMs;
            const maxStuckMs = opts.stuckTimeoutMs ?? stuckTimeoutMs;

            return new Promise((resolve) => {
                let settled = false;
                let stuckResets = 0;
                const clonePos = (p) =>
                    p ? new Vec3(p.x, p.y, p.z) : null;
                let lastProgressPos = clonePos(bot.entity?.position);
                let lastProgressAt = Date.now();
                let timeoutTimer = null;
                let stuckTimer = null;

                const cleanup = () => {
                    if (timeoutTimer) clearTimeout(timeoutTimer);
                    if (stuckTimer) clearInterval(stuckTimer);
                    if (typeof bot.removeListener === 'function') {
                        bot.removeListener('path_reset', onPathReset);
                    }
                    if (cancelWaitTimer === onCancel) cancelWaitTimer = null;
                };

                const finish = (result) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    if (!result.ok) {
                        stopMovementBeforeAction();
                    }
                    resolve(result);
                };

                const onCancel = () => finish({ ok: false, stuck: false });

                const onPathReset = (reason) => {
                    if (settled) return;
                    if (!isCurrent(req)) {
                        finish({ ok: false, stuck: false });
                        return;
                    }
                    if (reason === 'stuck') {
                        stuckResets++;
                        if (stuckResets >= MAX_STUCK_RESETS) {
                            finish({ ok: false, stuck: true });
                        }
                    }
                };

                cancelWaitTimer = onCancel;
                if (typeof bot.on === 'function') {
                    bot.on('path_reset', onPathReset);
                }

                if (maxTimeoutMs > 0) {
                    timeoutTimer = setTimeout(() => {
                        finish({ ok: false, stuck: true });
                    }, maxTimeoutMs);
                    if (typeof timeoutTimer.unref === 'function') {
                        timeoutTimer.unref();
                    }
                }

                if (maxStuckMs > 0) {
                    const checkEvery = Math.min(
                        250,
                        Math.max(20, Math.floor(maxStuckMs / 4)),
                    );
                    stuckTimer = setInterval(() => {
                        if (settled) return;
                        if (!isCurrent(req)) {
                            finish({ ok: false, stuck: false });
                            return;
                        }
                        const cur = bot.entity?.position;
                        if (cur && lastProgressPos) {
                            if (cur.distanceTo(lastProgressPos) >= STUCK_MIN_DISTANCE) {
                                lastProgressPos = clonePos(cur);
                                lastProgressAt = Date.now();
                            } else if (Date.now() - lastProgressAt >= maxStuckMs) {
                                finish({ ok: false, stuck: true });
                            }
                        } else if (cur) {
                            lastProgressPos = clonePos(cur);
                            lastProgressAt = Date.now();
                        }
                    }, checkEvery);
                    if (typeof stuckTimer.unref === 'function') {
                        stuckTimer.unref();
                    }
                }

                Promise.resolve(bot.pathfinder.goto(goal)).then(
                    () => {
                        if (!isCurrent(req)) {
                            finish({ ok: false, stuck: false });
                            return;
                        }
                        finish({ ok: true, stuck: false });
                    },
                    () => {
                        finish({ ok: false, stuck: stuckResets > 0 });
                    },
                );
            });
        }

        async function lookAndSync(req, yaw, pitch) {
            if (!isCurrent(req)) return false;
            if (typeof bot.look !== 'function') return true;
            await bot.look(yaw, pitch, true);
            if (!isCurrent(req)) return false;
            // Mineflayer's `bot.look(..., true)` updates `lastSentYaw` locally without
            // sending a packet until the next physicsTick's `updatePosition()`.
            // Waiting 2 physicsTicks guarantees `updatePosition()` flushed the look packet
            // over TCP before we send `block_place`.
            if (lookSyncTimeoutMs > 0) {
                await waitPhysicsTicks(req, 2, lookSyncTimeoutMs);
            }
            return isCurrent(req);
        }

        function safeReleaseControls() {
            if (typeof bot.setControlState === 'function') {
                for (const ctrl of [
                    'sneak',
                    'jump',
                    'forward',
                    'back',
                    'left',
                    'right',
                    'sprint',
                ]) {
                    try {
                        bot.setControlState(ctrl, false);
                    } catch {
                        // Ignore unsupported mock controls.
                    }
                }
            }
        }

        function safeCloseActiveWindow() {
            const win = activeWindow;
            activeWindow = null;
            if (!win) return;
            try {
                if (typeof win.close === 'function') {
                    win.close();
                } else if (typeof bot.closeWindow === 'function') {
                    bot.closeWindow(win);
                }
            } catch {
                // Ignore close errors during cleanup.
            }
        }

        function applyBuildMovements() {
            if (typeof bot.pathfinder?.setMovements !== 'function') return;
            if (!movementsSaved) {
                previousMovements = bot.pathfinder.movements;
                movementsSaved = true;
            }
            const movements = new Movements(bot);
            movements.canDig = false;
            movements.canOpenDoors = true;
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

        function listAvailable() {
            const files = listSchematics(schematicsDir);
            if (files.length === 0) {
                bot.chat(
                    'No schematics found in builder-bot/schematics/. Add .litematic, .schem, or .nbt files (or pass an https:// URL).',
                );
                return files;
            }
            sendWrappedChat(bot, `Schematics (${files.length}):`, files);
            return files;
        }

        async function showInfo(ref) {
            try {
                const schematic = await loadSchematicReference(ref, {
                    schematicsDir,
                    fetchImpl,
                });
                const { x, y, z } = schematic.size;
                bot.chat(
                    `Schematic "${schematic.name}" (${schematic.format}): ${x}x${y}x${z}, ${schematic.blocks.length} blocks.`,
                );
                const matParts = formatMaterialsSummary(schematic.materials, 24);
                if (matParts.length > 0) {
                    sendWrappedChat(bot, 'Materials:', matParts);
                }
                return schematic;
            } catch (error) {
                bot.chat(`Could not load schematic: ${error.message}`);
                return null;
            }
        }

        function showStatus() {
            if (!active) {
                const paused = savedBuild || loadSavedBuildState();
                if (paused) {
                    savedBuild = paused;
                    bot.chat(
                        `Paused build "${paused.name}" at (${paused.origin.x}, ${paused.origin.y}, ${paused.origin.z}) facing ${paused.direction}. Use "build resume" to continue or "build cancel" to discard.`,
                    );
                    return;
                }
                bot.chat('No schematic build is currently running.');
                return;
            }
            const pct =
                progressTotal > 0
                    ? Math.floor((progressPlaced / progressTotal) * 100)
                    : 0;
            bot.chat(
                `Building "${currentName}": ${progressPlaced}/${progressTotal} (${pct}%), state: ${state}.`,
            );
        }

        function findSpareScaffoldItem(reservedMaterials) {
            for (const blockName of SCAFFOLD_BLOCKS) {
                const have = countItemByName(bot, blockName);
                const reserved = reservedMaterials[blockName] || 0;
                if (have - reserved > 0) {
                    return findItemByName(bot, blockName);
                }
            }
            return null;
        }

        function findNearbyContainers(origin) {
            if (typeof bot.findBlocks !== 'function') return [];
            const containerIds = Array.from(CONTAINER_BLOCKS)
                .map((n) => bot.registry?.blocksByName?.[n]?.id)
                .filter((id) => id !== undefined);
            const raw = bot.findBlocks({
                matching:
                    containerIds.length > 0
                        ? containerIds
                        : (b) => Boolean(b && CONTAINER_BLOCKS.has(b.name)),
                point: origin,
                maxDistance: CHEST_SEARCH_RADIUS,
                count: 32,
            });
            const botPos = bot.entity?.position || origin;
            return raw
                .map((p) => (p instanceof Vec3 ? p : new Vec3(p.x, p.y, p.z)))
                .sort((a, b) => a.distanceTo(botPos) - b.distanceTo(botPos));
        }

        async function openContainerSafely(block, req) {
            if (!isCurrent(req) || typeof bot.openContainer !== 'function') {
                return null;
            }
            let timer = null;
            try {
                const win = await Promise.race([
                    bot.openContainer(block),
                    new Promise((_, reject) => {
                        timer = setTimeout(
                            () => reject(new Error('Container open timeout')),
                            chestOpenTimeoutMs,
                        );
                        if (typeof timer.unref === 'function') timer.unref();
                    }),
                ]);
                if (!isCurrent(req)) {
                    try {
                        win?.close?.();
                    } catch {
                        // Ignore close error on cancellation.
                    }
                    return null;
                }
                activeWindow = win;
                return win;
            } catch {
                return null;
            } finally {
                if (timer) clearTimeout(timer);
            }
        }

        async function depositIntoOpenWindow(
            win,
            req,
            priorityItem,
            bandNeeds,
            remainingMaterials,
            targetEmptySlots = 2,
        ) {
            if (!isCurrent(req) || typeof win?.deposit !== 'function') return 0;

            let depositedTotal = 0;
            const candidates = pickDepositCandidates(
                bot,
                priorityItem,
                bandNeeds,
                remainingMaterials,
            );

            for (const candidate of candidates) {
                if (!isCurrent(req)) break;

                const emptySlots = getEmptySlotCount(bot);
                const priorityHasRoom =
                    !priorityItem ||
                    getFreeRoomForItem(bot, priorityItem, 0) > 0;

                if (candidate.tier < 3) {
                    if (emptySlots >= targetEmptySlots && priorityHasRoom) {
                        break;
                    }
                } else {
                    if (!priorityItem || priorityHasRoom) break;
                }

                const currentHave = countItemByName(bot, candidate.name);
                if (currentHave <= 0) continue;

                let desired = Math.min(candidate.count, currentHave);
                if (candidate.tier === 2) {
                    const slotsNeeded = Math.max(
                        1,
                        targetEmptySlots - emptySlots,
                    );
                    desired = Math.min(
                        desired,
                        slotsNeeded * candidate.stackSize,
                    );
                } else if (candidate.tier === 3) {
                    const stacks = getInventoryItems(bot)
                        .filter(
                            (it) =>
                                it &&
                                it.name === candidate.name &&
                                it.count > 0,
                        )
                        .sort((a, b) => a.count - b.count);
                    if (stacks.length === 0) continue;
                    desired = Math.min(desired, stacks[0].count);
                }

                const containerRoom = getContainerFreeRoom(
                    win,
                    candidate.name,
                    candidate.stackSize,
                );
                if (containerRoom <= 0) continue;
                if (candidate.tier === 3 && containerRoom < desired) continue;

                const qty = Math.min(desired, containerRoom);
                if (qty <= 0) continue;

                try {
                    await win.deposit(
                        candidate.type,
                        candidate.metadata ?? null,
                        qty,
                    );
                    if (!isCurrent(req)) break;
                    depositedTotal += qty;
                } catch {
                    // Ignore single-item deposit failure and try next candidate.
                }
            }

            return depositedTotal;
        }

        async function restockFromChests(
            req,
            origin,
            neededMap,
            exhaustedChests,
            restockOptions = {},
        ) {
            if (!isCurrent(req)) return 0;
            const {
                priorityItem = null,
                bandNeeds = null,
                remainingMaterials = null,
            } = restockOptions;
            const prevState = state;
            state = 'refilling';
            let withdrawnTotal = 0;

            try {
                const containers = findNearbyContainers(origin);
                for (let pass = 0; pass < 2; pass++) {
                    let depositedThisPass = 0;
                    let skippedAnyForNoRoom = false;

                    for (const cPos of containers) {
                        if (!isCurrent(req)) return withdrawnTotal;
                        const ck = posKey(cPos);
                        const needsUnloadForPriority = Boolean(
                            priorityItem &&
                                getFreeRoomForItem(bot, priorityItem, 0) === 0,
                        );
                        if (exhaustedChests.has(ck) && !needsUnloadForPriority) {
                            continue;
                        }

                        const remainingEntries = Array.from(
                            neededMap.entries(),
                        ).filter(([, qty]) => qty > 0);
                        if (remainingEntries.length === 0) break;

                        const cBlock = bot.blockAt(cPos);
                        if (!cBlock || !CONTAINER_BLOCKS.has(cBlock.name)) {
                            continue;
                        }

                        if (!isWithinReach(bot, cPos)) {
                            const nav = await gotoSafe(
                                req,
                                new GoalNear(cPos.x, cPos.y, cPos.z, 2),
                            );
                            if (!isCurrent(req)) return withdrawnTotal;
                            if (!nav.ok && !isWithinReach(bot, cPos)) {
                                exhaustedChests.add(ck);
                                continue;
                            }
                        }

                        const win = await openContainerSafely(cBlock, req);
                        if (!win) {
                            exhaustedChests.add(ck);
                            continue;
                        }

                        let tookFromThisChest = 0;
                        let depositedFromThisChest = 0;
                        let skippedForNoRoom = false;
                        try {
                            const shouldUnload =
                                (priorityItem &&
                                    getFreeRoomForItem(bot, priorityItem, 0) ===
                                        0) ||
                                getEmptySlotCount(bot) < 2;
                            if (shouldUnload) {
                                depositedFromThisChest =
                                    await depositIntoOpenWindow(
                                        win,
                                        req,
                                        priorityItem,
                                        bandNeeds,
                                        remainingMaterials,
                                        2,
                                    );
                                depositedThisPass += depositedFromThisChest;
                                if (!isCurrent(req)) break;
                            }

                            const rawContainerItems =
                                typeof win.containerItems === 'function'
                                    ? win.containerItems()
                                    : (win.slots || [])
                                          .slice(0, win.inventoryStart || 27)
                                          .filter(Boolean);

                            const orderedItems = priorityItem
                                ? [
                                      ...rawContainerItems.filter(
                                          (it) =>
                                              it && it.name === priorityItem,
                                      ),
                                      ...rawContainerItems.filter(
                                          (it) =>
                                              it && it.name !== priorityItem,
                                      ),
                                  ]
                                : rawContainerItems;

                            for (const item of orderedItems) {
                                if (!isCurrent(req)) break;
                                if (!item || !item.name) continue;
                                const want = neededMap.get(item.name) || 0;
                                if (want <= 0) continue;

                                const isPriority = Boolean(
                                    priorityItem && item.name === priorityItem,
                                );
                                const reserveSlots = isPriority
                                    ? 0
                                    : SECONDARY_RESERVE_SLOTS;
                                const room = getFreeRoomForItem(
                                    bot,
                                    item.name,
                                    reserveSlots,
                                );
                                if (room <= 0) {
                                    skippedForNoRoom = true;
                                    continue;
                                }

                                const take = Math.min(
                                    item.count || 0,
                                    want,
                                    room,
                                );
                                if (take <= 0) continue;

                                if (typeof win.withdraw === 'function') {
                                    await win.withdraw(
                                        item.type,
                                        item.metadata ?? null,
                                        take,
                                    );
                                    if (!isCurrent(req)) break;
                                    neededMap.set(item.name, want - take);
                                    withdrawnTotal += take;
                                    tookFromThisChest += take;
                                }
                            }
                        } catch {
                            // Ignore partial withdraw error and safely close chest.
                        } finally {
                            safeCloseActiveWindow();
                        }

                        if (skippedForNoRoom) {
                            skippedAnyForNoRoom = true;
                        }
                        if (
                            tookFromThisChest === 0 &&
                            depositedFromThisChest === 0 &&
                            !skippedForNoRoom
                        ) {
                            exhaustedChests.add(ck);
                        }
                    }

                    const stillNeedItems = Array.from(neededMap.values()).some(
                        (qty) => qty > 0,
                    );
                    if (
                        !skippedAnyForNoRoom ||
                        depositedThisPass === 0 ||
                        !stillNeedItems
                    ) {
                        break;
                    }
                }
            } finally {
                if (isCurrent(req)) state = prevState;
            }

            return withdrawnTotal;
        }

        async function ensureMaterialAvailable(
            req,
            origin,
            itemName,
            neededCount,
            bandNeeds,
            remainingMaterials,
            requester,
            exhaustedChests,
        ) {
            if (!isCurrent(req)) return false;
            if (countItemByName(bot, itemName) >= neededCount) return true;

            // Step 1: Try nearby chests/barrels first (priority item first, subtracting current inventory).
            const requestMap = new Map();
            const priorityDeficit = Math.max(
                0,
                neededCount - countItemByName(bot, itemName),
            );
            if (priorityDeficit > 0) {
                requestMap.set(itemName, priorityDeficit);
            }
            if (bandNeeds) {
                for (const [mat, qty] of bandNeeds.entries()) {
                    const deficit = qty - countItemByName(bot, mat);
                    if (mat === itemName) {
                        requestMap.set(
                            mat,
                            Math.max(priorityDeficit, deficit),
                        );
                    } else if (deficit > 0) {
                        requestMap.set(mat, deficit);
                    }
                }
            }

            if (getFreeRoomForItem(bot, itemName, 0) === 0) {
                exhaustedChests.clear();
            }

            await restockFromChests(req, origin, requestMap, exhaustedChests, {
                priorityItem: itemName,
                bandNeeds,
                remainingMaterials,
            });
            if (!isCurrent(req)) return false;
            if (countItemByName(bot, itemName) >= neededCount) return true;

            // Step 2: Pause and wait for player drops, chest refill, or free space.
            state = 'waiting';
            const sendWaitPrompt = () => {
                if (getFreeRoomForItem(bot, itemName, 0) === 0) {
                    bot.chat(
                        `My inventory and nearby chests are full! Free 1 slot or place an empty chest so I can take ${itemName} (or "stop build").`,
                    );
                } else {
                    const remainingList = formatMaterialsSummary(
                        remainingMaterials,
                        6,
                    );
                    bot.chat(
                        `Need ${itemName} x${neededCount} (remaining: ${remainingList.join(', ')}). Put in nearby chest or drop for me (or "stop build").`,
                    );
                }
            };
            sendWaitPrompt();

            let lastReminderAt = Date.now();
            let pollCount = 0;
            const attemptedDrops = new Set();

            while (isCurrent(req)) {
                if (countItemByName(bot, itemName) >= neededCount) {
                    state = 'building';
                    bot.chat(`Got ${itemName}! Resuming "${currentName}".`);
                    return true;
                }

                // Collect nearby dropped items only if we actually have room to pick them up.
                if (getFreeRoomForItem(bot, itemName, 0) > 0) {
                    const drops = Object.values(bot.entities || {})
                        .filter(
                            (entity) =>
                                isDroppedItemEntity(entity) &&
                                entity.isValid !== false &&
                                !attemptedDrops.has(entity.id) &&
                                entity.position.distanceTo(
                                    bot.entity.position,
                                ) <= ITEM_PICKUP_RADIUS,
                        )
                        .sort(
                            (a, b) =>
                                a.position.distanceTo(bot.entity.position) -
                                b.position.distanceTo(bot.entity.position),
                        );

                    if (drops.length > 0) {
                        const drop = drops[0];
                        attemptedDrops.add(drop.id);
                        const { x, y, z } = drop.position;
                        await gotoSafe(req, new GoalNear(x, y, z, 0));
                        if (!isCurrent(req)) return false;
                        continue;
                    }
                }

                // Periodically re-check nearby chests in case player restocked or placed an empty chest.
                pollCount++;
                if (pollCount % 3 === 0) {
                    exhaustedChests.clear();
                    const deficit = Math.max(
                        1,
                        neededCount - countItemByName(bot, itemName),
                    );
                    const retryMap = new Map([[itemName, deficit]]);
                    await restockFromChests(
                        req,
                        origin,
                        retryMap,
                        exhaustedChests,
                        {
                            priorityItem: itemName,
                            bandNeeds,
                            remainingMaterials,
                        },
                    );
                    if (!isCurrent(req)) return false;
                    if (countItemByName(bot, itemName) >= neededCount) {
                        state = 'building';
                        bot.chat(`Got ${itemName}! Resuming "${currentName}".`);
                        return true;
                    }
                }

                const now = Date.now();
                if (now - lastReminderAt >= reminderIntervalMs) {
                    lastReminderAt = now;
                    attemptedDrops.clear();
                    if (getFreeRoomForItem(bot, itemName, 0) === 0) {
                        bot.chat(
                            `My inventory and nearby chests are full! Free 1 slot or place an empty chest so I can take ${itemName} (or "stop build").`,
                        );
                    } else {
                        bot.chat(
                            `Still waiting for ${itemName} x${neededCount} (or "stop build").`,
                        );
                    }
                }

                if (requester) {
                    const player = bot.players?.[requester]?.entity;
                    if (player && player.position) {
                        const dist = player.position.distanceTo(
                            bot.entity.position,
                        );
                        if (dist > 3 && dist <= PLAYER_FOLLOW_MAX_RADIUS) {
                            const { x, y, z } = player.position;
                            await gotoSafe(req, new GoalNear(x, y, z, 2));
                        }
                    }
                }

                await sleep(waitPollMs, req);
            }

            return false;
        }

        async function digBlockSafe(req, pos) {
            if (!isCurrent(req)) return false;
            let block = bot.blockAt(pos);
            if (!block || isAirOrLiquid(block)) return true;
            if (block.diggable === false) return false;

            const toolChoice = pickToolForBlock(bot, block);
            if (toolChoice?.missingRequired) return false;

            const canDig =
                typeof bot.canDigBlock === 'function'
                    ? bot.canDigBlock(block)
                    : isWithinReach(bot, pos, 4.5);

            if (!canDig) {
                const nav = await gotoSafe(
                    req,
                    new GoalNear(pos.x, pos.y, pos.z, 3),
                );
                if (!isCurrent(req)) return false;

                block = bot.blockAt(pos);
                if (!block || isAirOrLiquid(block)) return true;
                if (block.diggable === false) return false;
                const canDigNow =
                    typeof bot.canDigBlock === 'function'
                        ? bot.canDigBlock(block)
                        : isWithinReach(bot, pos, 4.5);
                if (!nav.ok && !canDigNow) {
                    return false;
                }
                if (!canDigNow) {
                    return false;
                }
            }

            if (toolChoice?.item && typeof bot.equip === 'function') {
                await bot.equip(toolChoice.item, 'hand').catch(() => {});
                if (!isCurrent(req)) return false;
            }
            if (typeof bot.lookAt === 'function') {
                await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true);
                if (!isCurrent(req)) return false;
            }

            try {
                await bot.dig(block, 'ignore');
            } catch {
                if (!isCurrent(req)) return false;
                return false;
            }
            if (!isCurrent(req)) return false;
            const after = bot.blockAt(pos);
            return !after || isAirOrLiquid(after);
        }

        function hasClearHeadroom(pos, height = 3) {
            for (let dy = 0; dy < height; dy++) {
                const b = bot.blockAt(pos.offset(0, dy, 0));
                if (b && !isAirOrLiquid(b)) return false;
            }
            return true;
        }

        function isOutsideHorizontalBounds(x, z, bounds) {
            if (!bounds) return false;
            return (
                x < bounds.minX ||
                x > bounds.maxX ||
                z < bounds.minZ ||
                z > bounds.maxZ
            );
        }

        function isSafeEscapeBreakable(block) {
            if (!block || isAirOrLiquid(block)) return false;
            if (block.diggable === false) return false;
            if (CONTAINER_BLOCKS.has(block.name)) return false;
            if (
                typeof block.name === 'string' &&
                (block.name.endsWith('_shulker_box') ||
                    block.name === 'ender_chest' ||
                    block.name.endsWith('_bed'))
            ) {
                return false;
            }
            return true;
        }

        function markBlockForRepair(pos, buildCtx) {
            if (!buildCtx) return;
            const k = posKey(pos);
            const entry = buildCtx.entryByPosKey?.get(k);
            if (!entry) return;
            if (buildCtx.preMatchedKeys?.has(k)) {
                buildCtx.preMatchedKeys.delete(k);
                progressPlaced = Math.max(0, progressPlaced - 1);
            }
            if (buildCtx.remainingMaterials) {
                buildCtx.remainingMaterials[entry.itemName] =
                    (buildCtx.remainingMaterials[entry.itemName] || 0) +
                    entry.itemCount;
            }
            if (buildCtx.escapeState?.breachedKeys) {
                buildCtx.escapeState.breachedKeys.add(k);
            }
        }

        async function centerOnColumn(req, columnBase) {
            if (
                !isCurrent(req) ||
                centerTimeoutMs <= 0 ||
                !bot.entity?.position ||
                typeof bot.look !== 'function' ||
                typeof bot.setControlState !== 'function'
            ) {
                return;
            }
            const cx = columnBase.x + 0.5;
            const cz = columnBase.z + 0.5;
            const dx0 = cx - bot.entity.position.x;
            const dz0 = cz - bot.entity.position.z;
            if (Math.hypot(dx0, dz0) <= 0.15) return;

            try {
                await bot.look(Math.atan2(-dx0, -dz0), 0, true);
                if (!isCurrent(req)) return;
                bot.setControlState('forward', true);
                await waitUntilCondition(
                    req,
                    () =>
                        !bot.entity?.position ||
                        Math.hypot(
                            cx - bot.entity.position.x,
                            cz - bot.entity.position.z,
                        ) <= 0.15,
                    centerTimeoutMs,
                );
            } finally {
                try {
                    bot.setControlState('forward', false);
                } catch {
                    // Ignore mock control errors.
                }
            }
        }

        async function tryEscapeEnclosure(
            req,
            targetPos,
            buildCtx,
            placedScaffolds,
            scaffoldSet,
        ) {
            if (!isCurrent(req) || !bot.entity?.position) return false;
            const botFeet = bot.entity.position.floored();
            const targetKey = targetPos ? posKey(targetPos) : null;

            // Step 1: Open any nearby closed wooden door (0 blocks broken).
            if (typeof bot.activateBlock === 'function') {
                for (let dx = -2; dx <= 2; dx++) {
                    for (let dz = -2; dz <= 2; dz++) {
                        for (let dy = 0; dy <= 1; dy++) {
                            const dp = botFeet.offset(dx, dy, dz);
                            const db = bot.blockAt(dp);
                            if (
                                db &&
                                typeof db.name === 'string' &&
                                db.name.endsWith('_door') &&
                                db.name !== 'iron_door' &&
                                String(getBlockProperties(db).open) !== 'true'
                            ) {
                                try {
                                    await bot.activateBlock(db);
                                    if (!isCurrent(req)) return false;
                                    return true;
                                } catch {
                                    // Try other escape options.
                                }
                            }
                        }
                    }
                }
            }

            // Step 2: Break any directly blocking temporary scaffold block (0 schematic blocks broken).
            const immediateBlockers = [
                botFeet.offset(0, 2, 0),
                botFeet.offset(1, 0, 0),
                botFeet.offset(1, 1, 0),
                botFeet.offset(-1, 0, 0),
                botFeet.offset(-1, 1, 0),
                botFeet.offset(0, 0, 1),
                botFeet.offset(0, 1, 1),
                botFeet.offset(0, 0, -1),
                botFeet.offset(0, 1, -1),
            ];
            for (const bp of immediateBlockers) {
                const bk = posKey(bp);
                if (scaffoldSet?.has(bk)) {
                    const blk = bot.blockAt(bp);
                    if (blk && !isAirOrLiquid(blk)) {
                        const dug = await digBlockSafe(req, bp);
                        if (!isCurrent(req)) return false;
                        if (dug) {
                            scaffoldSet.delete(bk);
                            return true;
                        }
                    }
                }
            }

            // Step 3: Controlled temporary breach of 1-2 blocking blocks (auto-repaired in Phase 3).
            const esc = buildCtx?.escapeState;
            if (!esc || esc.breachCount >= MAX_ESCAPE_BREACHES) return false;
            const canBreachPos = (p) => {
                const k = posKey(p);
                if (k === targetKey) return false;
                if (esc.inRepairPhase && esc.phase3BreachedKeys.has(k)) {
                    return false;
                }
                return isSafeEscapeBreakable(bot.blockAt(p));
            };
            const recordBreach = (p) => {
                esc.breachCount++;
                if (esc.inRepairPhase) {
                    esc.phase3BreachedKeys.add(posKey(p));
                }
                markBlockForRepair(p, buildCtx);
            };

            // 3a: Overhead ceiling block trapping the bot while trying to climb up.
            const overhead = botFeet.offset(0, 2, 0);
            if (targetPos && targetPos.y > botFeet.y && canBreachPos(overhead)) {
                const dug = await digBlockSafe(req, overhead);
                if (!isCurrent(req)) return false;
                if (dug) {
                    recordBreach(overhead);
                    return true;
                }
            }

            // 3b: Horizontal 1x2 doorway out of an enclosed space, preferring directions toward outside / target.
            const bounds = buildCtx?.buildBounds || null;
            const horizDirs = [
                [1, 0],
                [-1, 0],
                [0, 1],
                [0, -1],
            ].map(([dx, dz]) => {
                const feetPos = botFeet.offset(dx, 0, dz);
                const headPos = botFeet.offset(dx, 1, dz);
                const beyondFeet = botFeet.offset(dx * 2, 0, dz * 2);
                const beyondHead = botFeet.offset(dx * 2, 1, dz * 2);
                const feetBlk = bot.blockAt(feetPos);
                const headBlk = bot.blockAt(headPos);
                const opensToClear =
                    (!bot.blockAt(beyondFeet) ||
                        isAirOrLiquid(bot.blockAt(beyondFeet))) &&
                    (!bot.blockAt(beyondHead) ||
                        isAirOrLiquid(bot.blockAt(beyondHead)));
                const leadsOutside = isOutsideHorizontalBounds(
                    beyondFeet.x,
                    beyondFeet.z,
                    bounds,
                );
                const blocksToBreak = [];
                if (feetBlk && !isAirOrLiquid(feetBlk)) {
                    blocksToBreak.push(feetPos);
                }
                if (headBlk && !isAirOrLiquid(headBlk)) {
                    blocksToBreak.push(headPos);
                }
                const distToTarget = targetPos
                    ? feetPos.distanceTo(targetPos)
                    : 0;
                return {
                    dx,
                    dz,
                    feetPos,
                    beyondFeet,
                    blocksToBreak,
                    opensToClear,
                    leadsOutside,
                    distToTarget,
                };
            });

            horizDirs.sort((a, b) => {
                if (a.leadsOutside !== b.leadsOutside) {
                    return a.leadsOutside ? -1 : 1;
                }
                if (a.opensToClear !== b.opensToClear) {
                    return a.opensToClear ? -1 : 1;
                }
                if (a.blocksToBreak.length !== b.blocksToBreak.length) {
                    return a.blocksToBreak.length - b.blocksToBreak.length;
                }
                return a.distToTarget - b.distToTarget;
            });

            for (const dir of horizDirs) {
                if (dir.blocksToBreak.length === 0) continue;
                if (!dir.blocksToBreak.every((p) => canBreachPos(p))) continue;

                let brokeAny = false;
                let allBroken = true;
                for (const p of dir.blocksToBreak) {
                    const dug = await digBlockSafe(req, p);
                    if (!isCurrent(req)) return false;
                    if (dug) {
                        brokeAny = true;
                        recordBreach(p);
                    } else {
                        allBroken = false;
                        break;
                    }
                }
                if (allBroken && brokeAny) {
                    const stepTarget = dir.opensToClear
                        ? dir.beyondFeet
                        : dir.feetPos;
                    await gotoSafe(
                        req,
                        new GoalBlock(stepTarget.x, stepTarget.y, stepTarget.z),
                        { timeoutMs: 3000, stuckTimeoutMs: 1500 },
                    );
                    if (!isCurrent(req)) return false;
                    return true;
                }
                if (brokeAny) return true;
            }

            // 3c: Last resort — if overhead block is diggable even when targetPos.y <= botFeet.y.
            if (canBreachPos(overhead)) {
                const dug = await digBlockSafe(req, overhead);
                if (!isCurrent(req)) return false;
                if (dug) {
                    recordBreach(overhead);
                    return true;
                }
            }

            return false;
        }

        async function stepOffTargetIfNeeded(req, pos, buildBounds = null) {
            if (!isCurrent(req)) return false;
            if (!botOverlapsBlock(bot, pos)) return true;

            const validCandidates = [];
            for (let idx = 0; idx < STEP_OFF_CANDIDATES.length; idx++) {
                const [dx, dy, dz] = STEP_OFF_CANDIDATES[idx];
                const candidate = pos.offset(dx, dy, dz);
                const floor = bot.blockAt(candidate.offset(0, -1, 0));
                const feet = bot.blockAt(candidate);
                const head = bot.blockAt(candidate.offset(0, 1, 0));
                if (
                    isSolidReference(floor) &&
                    (!feet || isAirOrLiquid(feet)) &&
                    (!head || isAirOrLiquid(head))
                ) {
                    const extraHead = bot.blockAt(candidate.offset(0, 2, 0));
                    const hasHeadroom = !extraHead || isAirOrLiquid(extraHead);
                    const outside = isOutsideHorizontalBounds(
                        candidate.x,
                        candidate.z,
                        buildBounds,
                    );
                    validCandidates.push({
                        candidate,
                        hasHeadroom,
                        outside,
                        idx,
                    });
                }
            }

            validCandidates.sort((a, b) => {
                if (a.hasHeadroom !== b.hasHeadroom) {
                    return a.hasHeadroom ? -1 : 1;
                }
                if (a.outside !== b.outside) {
                    return a.outside ? -1 : 1;
                }
                return a.idx - b.idx;
            });

            for (const { candidate } of validCandidates) {
                await gotoSafe(
                    req,
                    new GoalBlock(candidate.x, candidate.y, candidate.z),
                    { timeoutMs: 3000, stuckTimeoutMs: 1500 },
                );
                if (!isCurrent(req)) return false;
                if (!botOverlapsBlock(bot, pos)) return true;
            }

            return !botOverlapsBlock(bot, pos);
        }

        async function pillarUpScaffold(
            req,
            columnBase,
            targetFeetY,
            reservedMaterials,
            placedScaffolds,
            scaffoldSet,
        ) {
            const levels = targetFeetY - columnBase.y;
            if (levels <= 0) return true;

            const prevState = state;
            state = 'scaffolding';
            try {
                const nav = await gotoSafe(
                    req,
                    new GoalBlock(columnBase.x, columnBase.y, columnBase.z),
                );
                if (!isCurrent(req)) return false;
                const posNow = bot.entity?.position;
                const onColumn =
                    posNow &&
                    Math.floor(posNow.x) === columnBase.x &&
                    Math.floor(posNow.z) === columnBase.z &&
                    Math.abs(posNow.y - columnBase.y) <= 0.6;
                if (!onColumn) {
                    return false;
                }

                for (let h = 0; h < levels; h++) {
                    if (!isCurrent(req)) return false;
                    const targetPos = columnBase.offset(0, h, 0);
                    const refPos = columnBase.offset(0, h - 1, 0);
                    if (isSolidReference(bot.blockAt(targetPos))) continue;

                    // Verify full 3-block headroom (targetPos, +1, +2) before jumping!
                    if (!hasClearHeadroom(targetPos, 3)) {
                        return false;
                    }

                    await centerOnColumn(req, columnBase);
                    if (!isCurrent(req)) return false;

                    let placedLevel = false;
                    for (
                        let attempt = 0;
                        attempt < MAX_SCAFFOLD_ATTEMPTS;
                        attempt++
                    ) {
                        if (!isCurrent(req)) return false;
                        if (bot.entity.onGround === false) {
                            await waitUntilCondition(
                                req,
                                () => bot.entity.onGround !== false,
                                landingTimeoutMs,
                            );
                            if (!isCurrent(req)) return false;
                        }

                        if (isSolidReference(bot.blockAt(targetPos))) {
                            placedLevel = true;
                            break;
                        }
                        if (!hasClearHeadroom(targetPos, 3)) {
                            return false;
                        }

                        const item = findSpareScaffoldItem(reservedMaterials);
                        if (!item) return false;
                        const refBlock = bot.blockAt(refPos);
                        if (!refBlock || isAirOrLiquid(refBlock)) return false;

                        await bot.equip(item, 'hand');
                        if (!isCurrent(req)) return false;
                        if (typeof bot.lookAt === 'function') {
                            await bot.lookAt(refPos.offset(0.5, 1, 0.5), true);
                            if (!isCurrent(req)) return false;
                        }

                        let okThisAttempt = false;
                        let maxJumpY = bot.entity.position.y;
                        let cleared = false;
                        try {
                            if (typeof bot.setControlState === 'function') {
                                bot.setControlState('jump', true);
                            }
                            cleared = await waitUntilCondition(
                                req,
                                () => {
                                    if (bot.entity.position.y > maxJumpY) {
                                        maxJumpY = bot.entity.position.y;
                                    }
                                    return (
                                        bot.entity.position.y >=
                                        targetPos.y + SCAFFOLD_CLEARANCE_Y
                                    );
                                },
                                jumpApexTimeoutMs,
                            );
                            if (!isCurrent(req)) return false;
                            if (cleared) {
                                if (
                                    typeof bot._placeBlockWithOptions ===
                                    'function'
                                ) {
                                    await bot._placeBlockWithOptions(
                                        refBlock,
                                        new Vec3(0, 1, 0),
                                        {
                                            forceLook: 'ignore',
                                            swingArm: 'right',
                                        },
                                    );
                                } else {
                                    await bot.placeBlock(
                                        refBlock,
                                        new Vec3(0, 1, 0),
                                    );
                                }
                                okThisAttempt = true;
                            }
                        } catch {
                            if (isSolidReference(bot.blockAt(targetPos))) {
                                okThisAttempt = true;
                            }
                        } finally {
                            if (typeof bot.setControlState === 'function') {
                                bot.setControlState('jump', false);
                            }
                        }

                        if (okThisAttempt) {
                            const k = posKey(targetPos);
                            if (!scaffoldSet.has(k)) {
                                scaffoldSet.add(k);
                                placedScaffolds.push(targetPos);
                            }
                            placedLevel = true;
                            await waitUntilCondition(
                                req,
                                () =>
                                    bot.entity.position.y >=
                                        targetPos.y + 0.99 &&
                                    bot.entity.onGround !== false,
                                landingTimeoutMs,
                            );
                            break;
                        }

                        // If the bot hit a ceiling/overhang and barely rose at all, stop jumping on this column!
                        if (
                            !cleared &&
                            maxJumpY - targetPos.y < CEILING_HIT_MIN_RISE
                        ) {
                            return false;
                        }
                    }

                    if (!placedLevel) return false;
                }
                return true;
            } catch {
                return false;
            } finally {
                if (isCurrent(req)) state = prevState;
            }
        }

        async function ensureReachOrScaffold(
            req,
            pos,
            origin,
            occupiedKeys,
            reservedMaterials,
            placedScaffolds,
            scaffoldSet,
            placement = null,
            forceCloser = false,
            buildCtx = null,
        ) {
            if (!isCurrent(req)) return false;
            const checkReach = () =>
                placement
                    ? isPlacementWithinReach(bot, pos, placement)
                    : isWithinReach(bot, pos);

            if (!forceCloser && checkReach()) {
                stopMovementBeforeAction();
                return true;
            }

            const tryReachAttempt = async () => {
                let encounteredStuck = false;
                const nearRadii = forceCloser ? [2, 1] : [3, 2];
                for (const radius of nearRadii) {
                    const nav = await gotoSafe(
                        req,
                        new GoalNear(pos.x, pos.y, pos.z, radius),
                    );
                    if (!isCurrent(req)) return { ok: false, stuck: false };
                    if (nav.stuck) encounteredStuck = true;
                    if (checkReach()) {
                        stopMovementBeforeAction();
                        return { ok: true, stuck: false };
                    }
                }

                // Build candidate scaffold / elevated standing columns in [-3..3].
                const desiredFeetY = Math.max(origin.y, pos.y - 2);
                const bounds = buildCtx?.buildBounds || null;
                const skyTopY = Math.max(
                    desiredFeetY + 2,
                    (bounds?.maxY ?? desiredFeetY) + 2,
                );
                const columnCandidates = [];
                for (let dx = -3; dx <= 3; dx++) {
                    for (let dz = -3; dz <= 3; dz++) {
                        if (dx === 0 && dz === 0) continue;
                        const sx = pos.x + dx;
                        const sz = pos.z + dz;
                        let openSky = true;
                        for (let y = desiredFeetY; y <= skyTopY; y++) {
                            const b = bot.blockAt(new Vec3(sx, y, sz));
                            if (b && !isAirOrLiquid(b)) {
                                openSky = false;
                                break;
                            }
                        }
                        columnCandidates.push({
                            dx,
                            dz,
                            sx,
                            sz,
                            openSky,
                            outside: isOutsideHorizontalBounds(sx, sz, bounds),
                            distSq: dx * dx + dz * dz,
                        });
                    }
                }
                columnCandidates.sort((a, b) => {
                    if (a.openSky !== b.openSky) return a.openSky ? -1 : 1;
                    if (a.outside !== b.outside) return a.outside ? -1 : 1;
                    return a.distSq - b.distSq;
                });

                let triedColumns = 0;
                for (const col of columnCandidates) {
                    if (!isCurrent(req)) return { ok: false, stuck: false };
                    if (triedColumns >= MAX_SCAFFOLD_COLUMN_TRIES) break;
                    const { sx, sz } = col;

                    // Find highest solid floor at or below pos.y - 1 in this column.
                    let floorY = null;
                    for (
                        let y = Math.max(desiredFeetY, pos.y - 1);
                        y >= origin.y - 4;
                        y--
                    ) {
                        const b = bot.blockAt(new Vec3(sx, y, sz));
                        if (isSolidReference(b)) {
                            floorY = y;
                            break;
                        }
                    }
                    if (floorY === null) continue;
                    const baseY = floorY + 1;

                    // If an existing elevated surface (e.g. roof/attic) is already at/above desiredFeetY, walk onto it.
                    if (baseY >= desiredFeetY) {
                        const needJumpHeadroom =
                            bot.entity?.position &&
                            baseY > Math.floor(bot.entity.position.y)
                                ? 3
                                : 2;
                        const standEye = new Vec3(
                            sx + 0.5,
                            baseY + EYE_HEIGHT,
                            sz + 0.5,
                        );
                        if (
                            hasClearHeadroom(
                                new Vec3(sx, baseY, sz),
                                needJumpHeadroom,
                            ) &&
                            standEye.distanceTo(pos.offset(0.5, 0.5, 0.5)) <=
                                PLACE_REACH_DISTANCE + 0.35
                        ) {
                            triedColumns++;
                            const nav = await gotoSafe(
                                req,
                                new GoalBlock(sx, baseY, sz),
                            );
                            if (!isCurrent(req)) {
                                return { ok: false, stuck: false };
                            }
                            if (nav.stuck) encounteredStuck = true;
                            if (checkReach()) {
                                stopMovementBeforeAction();
                                return { ok: true, stuck: false };
                            }
                        }
                        continue;
                    }

                    // Full headroom check: baseY .. desiredFeetY + 2 must be clear of blocks,
                    // and baseY .. desiredFeetY + 1 must not collide with occupiedKeys.
                    let clear = true;
                    for (let y = baseY; y <= desiredFeetY + 2; y++) {
                        const cell = new Vec3(sx, y, sz);
                        if (
                            y <= desiredFeetY + 1 &&
                            occupiedKeys.has(posKey(cell))
                        ) {
                            clear = false;
                            break;
                        }
                        const b = bot.blockAt(cell);
                        if (b && !isAirOrLiquid(b)) {
                            clear = false;
                            break;
                        }
                    }
                    if (!clear) continue;

                    triedColumns++;
                    const built = await pillarUpScaffold(
                        req,
                        new Vec3(sx, baseY, sz),
                        desiredFeetY,
                        reservedMaterials,
                        placedScaffolds,
                        scaffoldSet,
                    );
                    if (!isCurrent(req)) return { ok: false, stuck: false };
                    if (built) {
                        if (checkReach()) {
                            stopMovementBeforeAction();
                            return { ok: true, stuck: false };
                        }
                        // From elevated scaffold height, try stepping onto the roof toward `pos`.
                        const roofNav = await gotoSafe(
                            req,
                            new GoalNear(pos.x, pos.y, pos.z, 2),
                        );
                        if (!isCurrent(req)) return { ok: false, stuck: false };
                        if (roofNav.stuck) encounteredStuck = true;
                        if (checkReach()) {
                            stopMovementBeforeAction();
                            return { ok: true, stuck: false };
                        }
                    } else {
                        encounteredStuck = true;
                    }
                }

                if (checkReach()) {
                    stopMovementBeforeAction();
                    return { ok: true, stuck: false };
                }
                return { ok: false, stuck: encounteredStuck };
            };

            const first = await tryReachAttempt();
            if (!isCurrent(req)) return false;
            if (first.ok) return true;

            // If navigation/pillaring got stuck (e.g. boxed in or overhead ceiling), try controlled escape and retry once.
            if (first.stuck && buildCtx) {
                const escaped = await tryEscapeEnclosure(
                    req,
                    pos,
                    buildCtx,
                    placedScaffolds,
                    scaffoldSet,
                );
                if (!isCurrent(req)) return false;
                if (escaped) {
                    const second = await tryReachAttempt();
                    if (!isCurrent(req)) return false;
                    if (second.ok) return true;
                }
            }

            return checkReach();
        }

        async function dismantleScaffolds(req, placedScaffolds) {
            if (!placedScaffolds || placedScaffolds.length === 0) return;
            for (let i = placedScaffolds.length - 1; i >= 0; i--) {
                if (!isCurrent(req)) return;
                const pos = placedScaffolds[i];
                const b = bot.blockAt(pos);
                if (!b || isAirOrLiquid(b)) continue;
                await digBlockSafe(req, pos).catch(() => {});
            }
            placedScaffolds.length = 0;
        }

        async function placeSinglePass(
            req,
            pos,
            entry,
            placement,
            itemName,
            halfOverride = undefined,
        ) {
            const item = findItemByName(bot, itemName);
            if (!item) return { status: 'out_of_items' };

            stopMovementBeforeAction();
            await bot.equip(item, 'hand');
            if (!isCurrent(req)) return { status: 'cancelled' };

            const useSneak = isInteractiveBlock(placement.refBlock);
            const half = halfOverride ?? placement.half;

            try {
                if (useSneak && typeof bot.setControlState === 'function') {
                    bot.setControlState('sneak', true);
                }

                const targetCenter = getPlacementClickPoint(placement, half);
                const eyePos = getEyePosition(bot);
                const dx = targetCenter.x - eyePos.x;
                const dy = targetCenter.y - eyePos.y;
                const dz = targetCenter.z - eyePos.z;
                const horiz = Math.hypot(dx, dz);
                const pitch = Math.atan2(dy, horiz);
                const yaw = Number.isFinite(placement.lookYaw)
                    ? placement.lookYaw
                    : Math.atan2(-dx, -dz);

                if (typeof bot.look === 'function') {
                    const synced = await lookAndSync(req, yaw, pitch);
                    if (!synced) return { status: 'cancelled' };
                }

                if (typeof bot._placeBlockWithOptions === 'function') {
                    const opts = { forceLook: 'ignore', swingArm: 'right' };
                    if (half) opts.half = half;
                    await bot._placeBlockWithOptions(
                        placement.refBlock,
                        placement.face,
                        opts,
                    );
                } else {
                    await bot.placeBlock(placement.refBlock, placement.face);
                }
            } catch {
                if (!isCurrent(req)) return { status: 'cancelled' };
                return { status: 'retry' };
            } finally {
                if (useSneak && typeof bot.setControlState === 'function') {
                    bot.setControlState('sneak', false);
                }
            }

            if (!isCurrent(req)) return { status: 'cancelled' };
            if (postPlaceDelayMs > 0) {
                await waitPhysicsTicks(req, 1, postPlaceDelayMs);
                if (!isCurrent(req)) return { status: 'cancelled' };
            }
            return { status: 'placed' };
        }

        async function placeTemporarySupportForEntry(
            req,
            entry,
            origin,
            occupiedKeys,
            reservedMaterials,
            placedScaffolds,
            scaffoldSet,
            buildCtx = null,
        ) {
            if (!isCurrent(req)) return false;
            const scaffoldItem = findSpareScaffoldItem(reservedMaterials);
            if (!scaffoldItem) return false;

            const { candidateOffsets } = getRequiredPlacementOffsets(entry);
            for (const [dx, dy, dz] of candidateOffsets) {
                if (!isCurrent(req)) return false;
                const supportPos = entry.worldPos.offset(dx, dy, dz);
                const sk = posKey(supportPos);
                if (occupiedKeys.has(sk)) continue;

                const existing = bot.blockAt(supportPos);
                if (isSolidReference(existing)) return true;
                if (existing && !isAirOrLiquid(existing)) continue;

                const supportPlacement = choosePlacementForSchematicBlock(
                    bot,
                    supportPos,
                    { name: scaffoldItem.name, props: {} },
                );
                if (!supportPlacement) continue;

                const reachable = await ensureReachOrScaffold(
                    req,
                    supportPos,
                    origin,
                    occupiedKeys,
                    reservedMaterials,
                    placedScaffolds,
                    scaffoldSet,
                    supportPlacement,
                    false,
                    buildCtx,
                );
                if (!isCurrent(req)) return false;
                if (!reachable) continue;

                const steppedOff = await stepOffTargetIfNeeded(
                    req,
                    supportPos,
                    buildCtx?.buildBounds || null,
                );
                if (!isCurrent(req)) return false;
                if (!steppedOff) continue;

                const refreshed = choosePlacementForSchematicBlock(
                    bot,
                    supportPos,
                    { name: scaffoldItem.name, props: {} },
                );
                if (!refreshed) continue;

                const res = await placeSinglePass(
                    req,
                    supportPos,
                    { name: scaffoldItem.name, props: {} },
                    refreshed,
                    scaffoldItem.name,
                );
                if (res.status === 'cancelled') return false;
                if (isSolidReference(bot.blockAt(supportPos))) {
                    if (!scaffoldSet.has(sk)) {
                        scaffoldSet.add(sk);
                        placedScaffolds.push(supportPos);
                    }
                    return true;
                }
            }
            return false;
        }

        async function placeSchematicEntry(
            req,
            pos,
            entry,
            origin,
            occupiedKeys,
            reservedMaterials,
            placedScaffolds,
            scaffoldSet,
            buildCtx = null,
        ) {
            if (!isCurrent(req)) return { status: 'cancelled' };

            const isDoubleSlab =
                entry.name.endsWith('_slab') && entry.props?.type === 'double';

            for (let attempt = 0; attempt < MAX_PLACE_ATTEMPTS; attempt++) {
                if (!isCurrent(req)) return { status: 'cancelled' };

                const currentLive = bot.blockAt(pos);
                if (currentLive && !isAirOrLiquid(currentLive)) {
                    if (isBlockMatchingSchematic(currentLive, entry)) {
                        return { status: 'placed' };
                    }
                    if (currentLive.diggable === false) {
                        return { status: 'skipped' };
                    }
                    const dug = await digBlockSafe(req, pos);
                    if (!isCurrent(req)) return { status: 'cancelled' };
                    if (!dug) continue;
                    if (postPlaceDelayMs > 0) {
                        await waitPhysicsTicks(req, 1, postPlaceDelayMs);
                        if (!isCurrent(req)) return { status: 'cancelled' };
                    }
                }

                if (countItemByName(bot, entry.itemName) < entry.itemCount) {
                    return { status: 'out_of_items' };
                }

                let candidates = getPlacementCandidatesForSchematicBlock(
                    bot,
                    pos,
                    entry,
                );
                if (candidates.length === 0) return { status: 'deferred' };

                let placement = candidates[attempt % candidates.length];

                const reachable = await ensureReachOrScaffold(
                    req,
                    pos,
                    origin,
                    occupiedKeys,
                    reservedMaterials,
                    placedScaffolds,
                    scaffoldSet,
                    placement,
                    attempt > 0,
                    buildCtx,
                );
                if (!isCurrent(req)) return { status: 'cancelled' };
                if (!reachable) continue;

                const steppedOff = await stepOffTargetIfNeeded(
                    req,
                    pos,
                    buildCtx?.buildBounds || null,
                );
                if (!isCurrent(req)) return { status: 'cancelled' };
                if (!steppedOff) continue;

                candidates = getPlacementCandidatesForSchematicBlock(
                    bot,
                    pos,
                    entry,
                );
                if (candidates.length === 0) return { status: 'deferred' };
                placement =
                    candidates.find(
                        (c) => c.offsetKey === placement.offsetKey,
                    ) || candidates[attempt % candidates.length];

                const firstHalf = isDoubleSlab ? 'bottom' : placement.half;
                const firstRes = await placeSinglePass(
                    req,
                    pos,
                    entry,
                    placement,
                    entry.itemName,
                    firstHalf,
                );
                if (
                    firstRes.status === 'cancelled' ||
                    firstRes.status === 'out_of_items'
                ) {
                    return firstRes;
                }
                if (firstRes.status !== 'placed') continue;

                if (isDoubleSlab) {
                    const live = bot.blockAt(pos);
                    const liveType = getBlockProperties(live).type;
                    if (
                        live &&
                        live.name === entry.name &&
                        String(liveType) !== 'double'
                    ) {
                        const secondRes = await placeSinglePass(
                            req,
                            pos,
                            entry,
                            {
                                refBlock: live,
                                face: new Vec3(0, 1, 0),
                                half: 'top',
                                lookYaw: null,
                            },
                            entry.itemName,
                            'top',
                        );
                        if (
                            secondRes.status === 'cancelled' ||
                            secondRes.status === 'out_of_items'
                        ) {
                            return secondRes;
                        }
                        if (secondRes.status !== 'placed') continue;
                    }
                }

                const after = bot.blockAt(pos);
                if (isBlockMatchingSchematic(after, entry)) {
                    return { status: 'placed' };
                }
                // Otherwise (still air OR wrong facing/half/type/axis): loop will dig & retry!
            }

            return { status: 'skipped' };
        }

        function stop(announce = true) {
            if (!active) {
                if (announce) bot.chat('No schematic build is currently running.');
                return;
            }

            const stoppedName = currentName;
            request++;
            active = false;
            state = 'idle';
            currentName = null;
            if (cancelWaitTimer) {
                cancelWaitTimer();
                cancelWaitTimer = null;
            }
            safeReleaseControls();
            safeCloseActiveWindow();
            if (typeof bot.stopDigging === 'function') bot.stopDigging();
            if (typeof bot.pathfinder?.setGoal === 'function') {
                bot.pathfinder.setGoal(null);
            }
            restoreMovements();

            if (announce) {
                bot.chat(
                    `Stopped building "${stoppedName}" (${progressPlaced}/${progressTotal} placed). Use "build resume" to continue.`,
                );
            }
        }

        async function start(
            username,
            ref,
            explicitCoords = null,
            explicitDirection = null,
        ) {
            if (active) {
                bot.chat(BUSY_MESSAGE);
                return;
            }

            let origin;
            let direction;
            if (explicitCoords) {
                origin = new Vec3(
                    Math.floor(explicitCoords.x),
                    Math.floor(explicitCoords.y),
                    Math.floor(explicitCoords.z),
                );
                direction = normalizeDirection(explicitDirection || 'north');
                if (!direction) {
                    bot.chat(
                        'Invalid direction. Use north, south, east, or west.',
                    );
                    return;
                }
            } else {
                const player = bot.players?.[username]?.entity;
                if (!player || !player.position) {
                    bot.chat(`I cannot see ${username} right now.`);
                    return;
                }
                origin = player.position.floored();
                direction = explicitDirection
                    ? normalizeDirection(explicitDirection)
                    : yawToDirection(player.yaw);
                if (!direction) {
                    bot.chat(
                        'Invalid direction. Use north, south, east, or west.',
                    );
                    return;
                }
            }

            let loaded;
            try {
                loaded = await loadSchematicReference(ref, {
                    schematicsDir,
                    fetchImpl,
                });
            } catch (error) {
                bot.chat(`Could not load schematic: ${error.message}`);
                return;
            }

            const rotated = rotateSchematic(loaded, direction);
            if (rotated.blocks.length === 0) {
                bot.chat(`Schematic "${rotated.name}" has no blocks to place.`);
                return;
            }

            const currentRequest = ++request;
            active = true;
            state = 'clearing';
            currentName = rotated.name;
            progressPlaced = 0;
            progressTotal = rotated.blocks.length;

            saveBuildState({
                ref,
                name: rotated.name,
                origin: { x: origin.x, y: origin.y, z: origin.z },
                direction,
            });

            const worldEntries = rotated.blocks.map((b) => ({
                ...b,
                worldPos: origin.offset(b.x, b.y, b.z),
            }));
            const entryByPosKey = new Map(
                worldEntries.map((e) => [posKey(e.worldPos), e]),
            );
            const occupiedKeys = new Set(entryByPosKey.keys());

            const remainingMaterials = {};
            const preMatchedKeys = new Set();
            for (const e of worldEntries) {
                const live = bot.blockAt(e.worldPos);
                if (isBlockMatchingSchematic(live, e)) {
                    preMatchedKeys.add(posKey(e.worldPos));
                    continue;
                }
                remainingMaterials[e.itemName] =
                    (remainingMaterials[e.itemName] || 0) + e.itemCount;
            }
            progressPlaced = preMatchedKeys.size;

            const placedScaffolds = [];
            const scaffoldSet = new Set();
            const exhaustedChests = new Set();
            const buildCtx = {
                buildBounds: {
                    minX: origin.x,
                    maxX: origin.x + rotated.size.x - 1,
                    minY: origin.y,
                    maxY: origin.y + rotated.size.y - 1,
                    minZ: origin.z,
                    maxZ: origin.z + rotated.size.z - 1,
                },
                entryByPosKey,
                preMatchedKeys,
                remainingMaterials,
                escapeState: {
                    breachCount: 0,
                    inRepairPhase: false,
                    breachedKeys: new Set(),
                    phase3BreachedKeys: new Set(),
                },
            };

            let placed = 0;
            let replaced = 0;
            let skipped = 0;

            try {
                applyBuildMovements();
                bot.chat(
                    `Starting build "${rotated.name}" (${rotated.size.x}x${rotated.size.y}x${rotated.size.z}, ${rotated.blocks.length} blocks) at (${origin.x}, ${origin.y}, ${origin.z}) facing ${direction}.`,
                );

                // Phase 1: Clear obstructing foreign blocks inside bounding box (top-to-bottom).
                for (let ly = rotated.size.y - 1; ly >= 0; ly--) {
                    if (!isCurrent(currentRequest)) return;
                    for (let lx = 0; lx < rotated.size.x; lx++) {
                        if (!isCurrent(currentRequest)) return;
                        for (let lz = 0; lz < rotated.size.z; lz++) {
                            if (!isCurrent(currentRequest)) return;
                            const pos = origin.offset(lx, ly, lz);
                            const live = bot.blockAt(pos);
                            if (!live || isAirOrLiquid(live)) continue;
                            const expected = entryByPosKey.get(posKey(pos));
                            if (
                                expected &&
                                isBlockMatchingSchematic(live, expected)
                            ) {
                                continue;
                            }
                            const dug = await digBlockSafe(currentRequest, pos);
                            if (!isCurrent(currentRequest)) return;
                            if (dug && expected) {
                                replaced++;
                            }
                        }
                    }
                }

                // Phase 2: Build in 4-block vertical bands (structural pass -> attached pass).
                state = 'building';
                const minY = origin.y;
                const maxY = origin.y + rotated.size.y - 1;

                for (
                    let bandMinY = minY;
                    bandMinY <= maxY;
                    bandMinY += VERTICAL_BAND_HEIGHT
                ) {
                    if (!isCurrent(currentRequest)) return;
                    const bandMaxY = Math.min(
                        maxY,
                        bandMinY + VERTICAL_BAND_HEIGHT - 1,
                    );

                    const bandEntries = worldEntries.filter(
                        (e) =>
                            e.worldPos.y >= bandMinY &&
                            e.worldPos.y <= bandMaxY,
                    );
                    if (bandEntries.length === 0) continue;

                    const bandNeeds = new Map();
                    for (const e of bandEntries) {
                        const live = bot.blockAt(e.worldPos);
                        if (isBlockMatchingSchematic(live, e)) continue;
                        bandNeeds.set(
                            e.itemName,
                            (bandNeeds.get(e.itemName) || 0) + e.itemCount,
                        );
                    }

                    // Proactively pull missing materials for this band from nearby chests.
                    const chestRequest = new Map();
                    for (const [mat, qty] of bandNeeds.entries()) {
                        const deficit = qty - countItemByName(bot, mat);
                        if (deficit > 0) chestRequest.set(mat, deficit);
                    }
                    if (chestRequest.size > 0) {
                        await restockFromChests(
                            currentRequest,
                            origin,
                            chestRequest,
                            exhaustedChests,
                            {
                                bandNeeds,
                                remainingMaterials,
                            },
                        );
                        if (!isCurrent(currentRequest)) return;
                    }

                    const passes = [
                        bandEntries.filter((e) => !isAttachedBlock(e)),
                        bandEntries.filter((e) => isAttachedBlock(e)),
                    ];

                    for (const passList of passes) {
                        const pending = [...passList];
                        const deferredKeys = new Set();
                        const tempSupportTried = new Set();
                        let clearedDeferredSinceProgress = false;

                        while (
                            pending.length > 0 &&
                            isCurrent(currentRequest)
                        ) {
                            const botPos =
                                bot.entity?.position || new Vec3(0, 0, 0);
                            let bestIdx = -1;
                            let bestInReach = false;
                            let bestHasMat = false;
                            let bestY = Infinity;
                            let bestHoriz = Infinity;

                            for (let i = 0; i < pending.length; i++) {
                                const entry = pending[i];
                                const k = posKey(entry.worldPos);
                                if (deferredKeys.has(k)) continue;

                                const live = bot.blockAt(entry.worldPos);
                                if (isBlockMatchingSchematic(live, entry)) {
                                    bestIdx = i;
                                    break;
                                }

                                if (
                                    live &&
                                    isAirOrLiquid(live) &&
                                    !choosePlacementForSchematicBlock(
                                        bot,
                                        entry.worldPos,
                                        entry,
                                    )
                                ) {
                                    continue;
                                }

                                const hasMat =
                                    countItemByName(bot, entry.itemName) >=
                                    entry.itemCount;
                                const inReach = isWithinReach(
                                    bot,
                                    entry.worldPos,
                                );
                                const horiz = Math.hypot(
                                    entry.worldPos.x + 0.5 - botPos.x,
                                    entry.worldPos.z + 0.5 - botPos.z,
                                );

                                let better = false;
                                if (bestIdx === -1) {
                                    better = true;
                                } else if (hasMat !== bestHasMat) {
                                    better = hasMat;
                                } else if (inReach !== bestInReach) {
                                    better = inReach;
                                } else if (inReach) {
                                    if (entry.worldPos.y !== bestY) {
                                        better = entry.worldPos.y < bestY;
                                    } else if (
                                        Math.abs(horiz - bestHoriz) > 1e-6
                                    ) {
                                        better = horiz < bestHoriz;
                                    }
                                } else {
                                    if (Math.abs(horiz - bestHoriz) > 1e-6) {
                                        better = horiz < bestHoriz;
                                    } else if (entry.worldPos.y !== bestY) {
                                        better = entry.worldPos.y < bestY;
                                    }
                                }

                                if (better) {
                                    bestIdx = i;
                                    bestHasMat = hasMat;
                                    bestInReach = inReach;
                                    bestY = entry.worldPos.y;
                                    bestHoriz = horiz;
                                }
                            }

                            if (bestIdx === -1) {
                                if (
                                    deferredKeys.size > 0 &&
                                    !clearedDeferredSinceProgress
                                ) {
                                    deferredKeys.clear();
                                    clearedDeferredSinceProgress = true;
                                    continue;
                                }
                                let unblocked = false;
                                const orderedPending = [...pending].sort(
                                    (a, b) => a.worldPos.y - b.worldPos.y,
                                );
                                for (const candidateEntry of orderedPending) {
                                    const ck = posKey(candidateEntry.worldPos);
                                    if (tempSupportTried.has(ck)) continue;
                                    tempSupportTried.add(ck);
                                    const supported =
                                        await placeTemporarySupportForEntry(
                                            currentRequest,
                                            candidateEntry,
                                            origin,
                                            occupiedKeys,
                                            remainingMaterials,
                                            placedScaffolds,
                                            scaffoldSet,
                                            buildCtx,
                                        );
                                    if (!isCurrent(currentRequest)) return;
                                    if (supported) {
                                        deferredKeys.clear();
                                        clearedDeferredSinceProgress = false;
                                        unblocked = true;
                                        break;
                                    }
                                }
                                if (unblocked) continue;
                                skipped += pending.length;
                                break;
                            }

                            const [entry] = pending.splice(bestIdx, 1);
                            const entryKey = posKey(entry.worldPos);
                            const live = bot.blockAt(entry.worldPos);
                            if (isBlockMatchingSchematic(live, entry)) {
                                if (!preMatchedKeys.has(entryKey)) {
                                    preMatchedKeys.add(entryKey);
                                    progressPlaced++;
                                    remainingMaterials[entry.itemName] =
                                        Math.max(
                                            0,
                                            (remainingMaterials[
                                                entry.itemName
                                            ] || 0) - entry.itemCount,
                                        );
                                }
                                continue;
                            }

                            // If an unbreakable block sits on target, skip without requesting materials.
                            if (live && !isAirOrLiquid(live)) {
                                if (live.diggable === false) {
                                    skipped++;
                                    continue;
                                }
                                const dug = await digBlockSafe(
                                    currentRequest,
                                    entry.worldPos,
                                );
                                if (!isCurrent(currentRequest)) return;
                                if (!dug) {
                                    skipped++;
                                    continue;
                                }
                                replaced++;
                            }

                            const hasEnough = await ensureMaterialAvailable(
                                currentRequest,
                                origin,
                                entry.itemName,
                                entry.itemCount,
                                bandNeeds,
                                remainingMaterials,
                                username,
                                exhaustedChests,
                            );
                            if (!hasEnough || !isCurrent(currentRequest)) {
                                return;
                            }

                            const res = await placeSchematicEntry(
                                currentRequest,
                                entry.worldPos,
                                entry,
                                origin,
                                occupiedKeys,
                                remainingMaterials,
                                placedScaffolds,
                                scaffoldSet,
                                buildCtx,
                            );
                            if (res.status === 'cancelled') return;

                            if (res.status === 'placed') {
                                placed++;
                                if (!preMatchedKeys.has(entryKey)) {
                                    preMatchedKeys.add(entryKey);
                                    progressPlaced++;
                                }
                                deferredKeys.clear();
                                clearedDeferredSinceProgress = false;
                                remainingMaterials[entry.itemName] = Math.max(
                                    0,
                                    (remainingMaterials[entry.itemName] || 0) -
                                        entry.itemCount,
                                );
                            } else if (res.status === 'out_of_items') {
                                pending.push(entry);
                            } else if (res.status === 'deferred') {
                                deferredKeys.add(posKey(entry.worldPos));
                                pending.push(entry);
                            } else {
                                skipped++;
                            }
                        }
                    }
                }

                if (!isCurrent(currentRequest)) return;

                // Phase 3: Final verification & repair pass for any missing or misoriented blocks.
                state = 'verifying';
                buildCtx.escapeState.inRepairPhase = true;
                for (
                    let repairPass = 0;
                    repairPass < MAX_REPAIR_PASSES;
                    repairPass++
                ) {
                    if (!isCurrent(currentRequest)) return;
                    const broken = worldEntries
                        .filter(
                            (e) =>
                                !isBlockMatchingSchematic(
                                    bot.blockAt(e.worldPos),
                                    e,
                                ),
                        )
                        .sort((a, b) => {
                            if (a.worldPos.y !== b.worldPos.y) {
                                return a.worldPos.y - b.worldPos.y;
                            }
                            const attA = isAttachedBlock(a) ? 1 : 0;
                            const attB = isAttachedBlock(b) ? 1 : 0;
                            return attA - attB;
                        });
                    if (broken.length === 0) break;

                    const repairNeeds = new Map();
                    for (const e of broken) {
                        const live = bot.blockAt(e.worldPos);
                        if (live && !isAirOrLiquid(live) && live.diggable === false) {
                            continue;
                        }
                        repairNeeds.set(
                            e.itemName,
                            (repairNeeds.get(e.itemName) || 0) + e.itemCount,
                        );
                    }
                    if (repairNeeds.size === 0) break;

                    for (const k of Object.keys(remainingMaterials)) {
                        delete remainingMaterials[k];
                    }
                    for (const [mat, qty] of repairNeeds.entries()) {
                        remainingMaterials[mat] = qty;
                    }

                    let repairedThisPass = 0;
                    for (const entry of broken) {
                        if (!isCurrent(currentRequest)) return;
                        const live = bot.blockAt(entry.worldPos);
                        if (isBlockMatchingSchematic(live, entry)) continue;
                        if (live && !isAirOrLiquid(live)) {
                            if (live.diggable === false) continue;
                            const dug = await digBlockSafe(
                                currentRequest,
                                entry.worldPos,
                            );
                            if (!isCurrent(currentRequest)) return;
                            if (!dug) continue;
                            replaced++;
                        }

                        if (
                            getPlacementCandidatesForSchematicBlock(
                                bot,
                                entry.worldPos,
                                entry,
                            ).length === 0
                        ) {
                            await placeTemporarySupportForEntry(
                                currentRequest,
                                entry,
                                origin,
                                occupiedKeys,
                                remainingMaterials,
                                placedScaffolds,
                                scaffoldSet,
                                buildCtx,
                            );
                            if (!isCurrent(currentRequest)) return;
                        }

                        const hasEnough = await ensureMaterialAvailable(
                            currentRequest,
                            origin,
                            entry.itemName,
                            entry.itemCount,
                            repairNeeds,
                            remainingMaterials,
                            username,
                            exhaustedChests,
                        );
                        if (!hasEnough || !isCurrent(currentRequest)) return;

                        let res = await placeSchematicEntry(
                            currentRequest,
                            entry.worldPos,
                            entry,
                            origin,
                            occupiedKeys,
                            remainingMaterials,
                            placedScaffolds,
                            scaffoldSet,
                            buildCtx,
                        );
                        if (res.status === 'cancelled') return;
                        if (res.status === 'out_of_items') {
                            const restocked = await ensureMaterialAvailable(
                                currentRequest,
                                origin,
                                entry.itemName,
                                entry.itemCount,
                                repairNeeds,
                                remainingMaterials,
                                username,
                                exhaustedChests,
                            );
                            if (!restocked || !isCurrent(currentRequest)) return;
                            res = await placeSchematicEntry(
                                currentRequest,
                                entry.worldPos,
                                entry,
                                origin,
                                occupiedKeys,
                                remainingMaterials,
                                placedScaffolds,
                                scaffoldSet,
                                buildCtx,
                            );
                            if (res.status === 'cancelled') return;
                        }
                        if (res.status === 'placed') {
                            placed++;
                            repairedThisPass++;
                            const entryKey = posKey(entry.worldPos);
                            if (!preMatchedKeys.has(entryKey)) {
                                preMatchedKeys.add(entryKey);
                                progressPlaced++;
                            }
                            remainingMaterials[entry.itemName] = Math.max(
                                0,
                                (remainingMaterials[entry.itemName] || 0) -
                                    entry.itemCount,
                            );
                        }
                    }

                    if (repairedThisPass === 0) break;
                }

                if (!isCurrent(currentRequest)) return;

                if (placedScaffolds.length > 0) {
                    await dismantleScaffolds(currentRequest, placedScaffolds);
                    if (!isCurrent(currentRequest)) return;
                }

                let verifiedCount = 0;
                let mismatchedCount = 0;
                for (const e of worldEntries) {
                    if (isBlockMatchingSchematic(bot.blockAt(e.worldPos), e)) {
                        verifiedCount++;
                    } else {
                        mismatchedCount++;
                    }
                }

                clearSavedBuildState();
                const summary = [`${placed} placed`];
                if (replaced > 0) summary.push(`${replaced} cleared/replaced`);
                if (mismatchedCount > 0) {
                    summary.push(
                        `${mismatchedCount} missing/mismatched (${verifiedCount}/${worldEntries.length} verified)`,
                    );
                }
                bot.chat(
                    `Finished building "${rotated.name}" (${summary.join(', ')}).`,
                );
            } catch (error) {
                if (!isCurrent(currentRequest)) return;
                console.error('Schematic build error:', error);
                bot.chat(
                    `Could not finish building "${rotated.name}": ${error.message}`,
                );
            } finally {
                if (isCurrent(currentRequest) && placedScaffolds.length > 0) {
                    await dismantleScaffolds(
                        currentRequest,
                        placedScaffolds,
                    ).catch(() => {});
                }
                if (currentRequest === request) {
                    active = false;
                    state = 'idle';
                    currentName = null;
                    safeReleaseControls();
                    safeCloseActiveWindow();
                    if (typeof bot.pathfinder?.setGoal === 'function') {
                        bot.pathfinder.setGoal(null);
                    }
                    restoreMovements();
                }
            }
        }

        async function resume(username) {
            if (active) {
                bot.chat(BUSY_MESSAGE);
                return;
            }
            const saved = savedBuild || loadSavedBuildState();
            if (!saved) {
                bot.chat(
                    'No paused schematic build to resume. Start one with "build <name|url>".',
                );
                return;
            }
            savedBuild = saved;
            bot.chat(
                `Resuming "${saved.name}" at (${saved.origin.x}, ${saved.origin.y}, ${saved.origin.z}) facing ${saved.direction}.`,
            );
            return start(username, saved.ref, saved.origin, saved.direction);
        }

        function cancelSaved() {
            if (active) {
                bot.chat(BUSY_MESSAGE);
                return false;
            }
            const saved = savedBuild || loadSavedBuildState();
            if (!saved) {
                bot.chat('No paused schematic build to cancel.');
                return false;
            }
            const name = saved.name;
            clearSavedBuildState();
            bot.chat(`Cancelled saved schematic build "${name}".`);
            return true;
        }

        function getSavedBuild() {
            const saved = savedBuild || loadSavedBuildState();
            return saved
                ? {
                      ...saved,
                      origin: { ...saved.origin },
                  }
                : null;
        }

        bot.schematicBuilder = {
            get active() {
                return active;
            },
            get state() {
                return state;
            },
            listAvailable,
            showInfo,
            showStatus,
            start,
            resume,
            cancelSaved,
            getSavedBuild,
            stop,
        };
    };
}

const schematicBuilderPlugin = createSchematicBuilderPlugin();

Object.assign(schematicBuilderPlugin, {
    createSchematicBuilderPlugin,
    BUSY_MESSAGE,
    isBlockMatchingSchematic,
    isAttachedBlock,
    isWallAttachedBlock,
    isCeilingAttachedBlock,
    isFloorAttachedBlock,
    getPlacementCandidatesForSchematicBlock,
    choosePlacementForSchematicBlock,
    getLookYawForBlock,
    isWithinReach,
});

module.exports = schematicBuilderPlugin;
