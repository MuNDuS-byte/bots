'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Vec3 = require('vec3').Vec3 || require('vec3');

const MAX_CHAT_LINE_LENGTH = 180;
const SPARE_SCAFFOLD_KEEP = 6;
const PROTECTED_TOOL_SUFFIXES = ['_pickaxe', '_shovel', '_axe', '_hoe'];
const CONTAINER_BLOCKS = new Set(['chest', 'trapped_chest', 'barrel']);
const PROTECTED_STORAGE_BLOCKS = new Set([
    'chest',
    'trapped_chest',
    'barrel',
    'ender_chest',
]);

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

const TOOL_TIER_RANKS = Object.freeze({
    netherite: 6,
    diamond: 5,
    golden: 4,
    iron: 3,
    stone: 2,
    wooden: 1,
});

let atomicWriteCounter = 0;

function writeJsonAtomic(filePath, data) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const serialized = `${JSON.stringify(data, null, 2)}\n`;
    const tmpPath = `${filePath}.${process.pid}.${++atomicWriteCounter}.tmp`;
    try {
        fs.writeFileSync(tmpPath, serialized, 'utf8');
        fs.renameSync(tmpPath, filePath);
    } catch (error) {
        try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
            // Ignore temp cleanup failure.
        }
        if (error && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EXDEV')) {
            fs.writeFileSync(filePath, serialized, 'utf8');
            return;
        }
        throw error;
    }
}

function posKey(pos) {
    return `${pos.x},${pos.y},${pos.z}`;
}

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

function normalizeRadians(angle) {
    let a = angle;
    while (a <= -Math.PI) a += 2 * Math.PI;
    while (a > Math.PI) a -= 2 * Math.PI;
    return a;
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

function isDroppedItemEntity(entity) {
    if (!entity || !entity.position) return false;
    if (entity.name === 'item') return true;
    if (entity.type === 'object' && entity.displayName === 'Item') return true;
    if (entity.objectType === 'Item') return true;
    return false;
}

function shouldKeepBuilderItem(item) {
    if (!item || typeof item.name !== 'string') return false;
    return (
        item.name.endsWith('_pickaxe') ||
        item.name.endsWith('_shovel') ||
        item.name.endsWith('_axe')
    );
}

function isProtectedKeepItem(bot, itemName) {
    if (typeof itemName !== 'string' || !itemName) return true;
    if (shouldKeepBuilderItem({ name: itemName })) return true;
    if (itemName === 'shears') return true;
    if (PROTECTED_TOOL_SUFFIXES.some((suffix) => itemName.endsWith(suffix))) {
        return true;
    }
    if (itemName.endsWith('_bed')) return true;
    if (bot?.registry?.foodsByName?.[itemName]) return true;
    return false;
}

function getInventoryItems(bot) {
    if (typeof bot.inventory?.items === 'function') {
        return bot.inventory.items().filter(Boolean);
    }
    return (bot.inventory?.slots || []).slice(1).filter(Boolean);
}

function buildInventoryCountsMap(bot) {
    const counts = new Map();
    for (const item of getInventoryItems(bot)) {
        if (item && item.name && (item.count || 0) > 0) {
            counts.set(item.name, (counts.get(item.name) || 0) + item.count);
        }
    }
    return counts;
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

function snapshotContainerContents(win) {
    const items = new Map();
    if (!win) return { items, hasFreeSpace: false };

    const slotCount =
        Number.isInteger(win.inventoryStart) && win.inventoryStart > 0
            ? win.inventoryStart
            : 27;
    let hasFreeSpace = false;

    if (Array.isArray(win.slots) && win.slots.length >= slotCount) {
        for (let i = 0; i < slotCount; i++) {
            const slotItem = win.slots[i];
            if (!slotItem || (slotItem.count || 0) <= 0) {
                hasFreeSpace = true;
            } else if (slotItem.name) {
                items.set(
                    slotItem.name,
                    (items.get(slotItem.name) || 0) + slotItem.count,
                );
                const maxStack = slotItem.stackSize || 64;
                if (slotItem.count < maxStack) hasFreeSpace = true;
            }
        }
        return { items, hasFreeSpace };
    }

    const raw =
        typeof win.containerItems === 'function'
            ? win.containerItems().filter((it) => it && it.count > 0)
            : [];
    if (raw.length < slotCount) hasFreeSpace = true;
    for (const item of raw) {
        if (!item.name) continue;
        items.set(item.name, (items.get(item.name) || 0) + item.count);
        if (item.count < (item.stackSize || 64)) hasFreeSpace = true;
    }
    return { items, hasFreeSpace };
}

function getCanonicalContainerPos(bot, pos) {
    const base =
        pos instanceof Vec3
            ? pos.floored()
            : new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
    const block = bot.blockAt?.(base);
    if (!block || (block.name !== 'chest' && block.name !== 'trapped_chest')) {
        return base;
    }

    const props = getBlockProperties(block);
    const chestType = String(props.type || '').toLowerCase();
    const facing = String(props.facing || '').toLowerCase();
    if (chestType !== 'left' && chestType !== 'right') {
        return base;
    }

    const partnerType = chestType === 'left' ? 'right' : 'left';
    const neighborOffsets =
        facing === 'north' || facing === 'south'
            ? [
                  [1, 0, 0],
                  [-1, 0, 0],
              ]
            : facing === 'east' || facing === 'west'
              ? [
                    [0, 0, 1],
                    [0, 0, -1],
                ]
              : [
                    [1, 0, 0],
                    [-1, 0, 0],
                    [0, 0, 1],
                    [0, 0, -1],
                ];

    for (const [dx, dy, dz] of neighborOffsets) {
        const np = base.offset(dx, dy, dz);
        const nb = bot.blockAt?.(np);
        if (!nb || nb.name !== block.name) continue;
        const nProps = getBlockProperties(nb);
        const nType = String(nProps.type || '').toLowerCase();
        const nFacing = String(nProps.facing || '').toLowerCase();
        if (
            nType === partnerType &&
            (!facing || !nFacing || nFacing === facing)
        ) {
            if (np.x < base.x || (np.x === base.x && np.z < base.z)) {
                return np;
            }
            return base;
        }
    }

    return base;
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
        .filter(
            (item) =>
                typeof item.name === 'string' && item.name.endsWith(suffix),
        )
        .sort((a, b) => getToolTierRank(b.name) - getToolTierRank(a.name));
    return { missingRequired: false, item: candidates[0] || null };
}

function sendWrappedChat(bot, prefix, parts, separator = ', ') {
    let line = prefix;
    for (const part of parts) {
        const sep = line === prefix ? (prefix ? ' ' : '') : separator;
        const addition = `${sep}${part}`;
        if (
            line.length + addition.length > MAX_CHAT_LINE_LENGTH &&
            line !== prefix
        ) {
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

module.exports = {
    MAX_CHAT_LINE_LENGTH,
    SPARE_SCAFFOLD_KEEP,
    PROTECTED_TOOL_SUFFIXES,
    CONTAINER_BLOCKS,
    PROTECTED_STORAGE_BLOCKS,
    SCAFFOLD_BLOCKS,
    DIRECTIONS,
    DIRECTION_ALIASES,
    TOOL_TIER_RANKS,
    writeJsonAtomic,
    posKey,
    normalizeDirection,
    yawToDirection,
    normalizeRadians,
    getBlockProperties,
    isDroppedItemEntity,
    shouldKeepBuilderItem,
    isProtectedKeepItem,
    getInventoryItems,
    buildInventoryCountsMap,
    countItemByName,
    findItemByName,
    getEmptySlotCount,
    getFreeRoomForItem,
    getContainerFreeRoom,
    snapshotContainerContents,
    getCanonicalContainerPos,
    pickDepositCandidates,
    getToolTierRank,
    pickToolForBlock,
    sendWrappedChat,
    formatMaterialsSummary,
};
