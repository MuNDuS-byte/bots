'use strict';

const { getInventoryItems } = require('./blockUtils');

const HOSTILE_DISTANCE = 6;

const LIQUID_BLOCKS = new Set([
    'water',
    'flowing_water',
    'lava',
    'flowing_lava',
    'bubble_column',
]);

const NEIGHBORS = [
    [0, 0, 0],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
];

function isLiquid(block) {
    if (!block) return false;
    if (LIQUID_BLOCKS.has(block.name)) return true;
    return block.getProperties?.().waterlogged === true;
}

function hasLiquidAround(bot, position) {
    return NEIGHBORS.some(([x, y, z]) =>
        isLiquid(bot.blockAt(position.offset(x, y, z))),
    );
}

function hasHostileAhead(bot, direction, width = 1) {
    const origin = bot.entity?.position;
    if (!origin) return false;
    const sideLimit = Math.max(3, Math.ceil(width / 2) + 1);
    return Object.values(bot.entities || {}).some((entity) => {
        if (!entity || entity === bot.entity || !entity.position) return false;
        if (entity.type !== 'hostile' && entity.kind !== 'Hostile mobs') {
            return false;
        }
        const dx = entity.position.x - origin.x;
        const dy = entity.position.y - origin.y;
        const dz = entity.position.z - origin.z;
        const forward = dx * direction.x + dz * direction.z;
        const side = Math.abs(dx * direction.z - dz * direction.x);
        return (
            forward >= -1 &&
            forward <= HOSTILE_DISTANCE &&
            side <= sideLimit &&
            Math.abs(dy) <= 3
        );
    });
}

function needsPickaxe(bot, block) {
    if (block.material?.includes('pickaxe')) return true;
    return Object.keys(block.harvestTools || {}).some((id) =>
        bot.registry?.items?.[id]?.name?.endsWith('_pickaxe'),
    );
}

function hasPickaxe(bot) {
    return getInventoryItems(bot).some(
        (item) =>
            typeof item.name === 'string' && item.name.endsWith('_pickaxe'),
    );
}

module.exports = {
    HOSTILE_DISTANCE,
    LIQUID_BLOCKS,
    NEIGHBORS,
    isLiquid,
    hasLiquidAround,
    hasHostileAhead,
    needsPickaxe,
    hasPickaxe,
};
