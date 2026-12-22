'use strict';

const AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air']);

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

function isAirBlock(block) {
    return Boolean(block && !block.unknown && AIR_BLOCKS.has(block.name));
}

function isAirOrLiquid(block) {
    if (!block) return false;
    return AIR_AND_LIQUID_BLOCKS.has(block.name);
}

function isSolidReference(block) {
    if (!block || block.unknown || isAirOrLiquid(block)) return false;
    if (block.boundingBox === 'empty') return false;
    return true;
}

function isInteractiveBlock(block) {
    if (!block || typeof block.name !== 'string') return false;
    if (INTERACTIVE_EXACT_BLOCKS.has(block.name)) return true;
    return INTERACTIVE_SUFFIXES.some((suffix) => block.name.endsWith(suffix));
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

module.exports = {
    AIR_BLOCKS,
    AIR_AND_LIQUID_BLOCKS,
    INTERACTIVE_EXACT_BLOCKS,
    INTERACTIVE_SUFFIXES,
    isAirBlock,
    isAirOrLiquid,
    isSolidReference,
    isInteractiveBlock,
    getInventoryItems,
    countItemByName,
    findItemByName,
};
