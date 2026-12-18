const {
    Movements,
    goals: { GoalNear },
} = require('mineflayer-pathfinder');
const Vec3 = require('vec3').Vec3 || require('vec3');

const NON_CLEARABLE_BLOCKS = new Set([
    'air',
    'cave_air',
    'void_air',
    'water',
    'flowing_water',
    'lava',
    'flowing_lava',
    'bubble_column',
]);

const TOOL_TIER_RANKS = {
    netherite: 6,
    diamond: 5,
    golden: 4,
    iron: 3,
    stone: 2,
    wooden: 1,
};

const SHEARS_MATERIALS = new Set([
    'shears',
    'wool',
    'leaves',
    'coweb',
    'cobweb',
    'web',
    'vine',
    'vine_or_glow_lichen',
]);

const FALLBACK_HAND_DIG_TIME = 1000;
const FALLBACK_TOOL_BASE_DIG_TIME = 500;
const FALLBACK_TIER_BONUS = 10;

const USAGE_MESSAGE =
    'Usage: clear <x1> <y1> <z1> <x2> <y2> <z2> (integers in x y z order).';
const BUSY_MESSAGE = 'I am busy clearing a region. Use "stop clear" first.';

/**
 * Returns true if the block is solid/diggable and not air, liquid, or unknown.
 * @param {object | null | undefined} block
 * @returns {boolean}
 */
function isClearable(block) {
    if (!block || block.unknown) return false;
    if (NON_CLEARABLE_BLOCKS.has(block.name)) return false;
    if (block.boundingBox === 'empty') return false;
    if (block.diggable === false) return false;
    return true;
}

function getToolTierRank(itemName) {
    if (typeof itemName !== 'string') return 0;
    for (const [tier, rank] of Object.entries(TOOL_TIER_RANKS)) {
        if (itemName.startsWith(`${tier}_`)) {
            return rank;
        }
    }
    return 0;
}

function matchesMaterial(itemName, material) {
    if (typeof itemName !== 'string' || typeof material !== 'string') {
        return false;
    }
    const tokens = new Set(
        material
            .toLowerCase()
            .split(/[;/,\s]+/)
            .filter(Boolean),
    );
    if (itemName === 'shears') {
        return Array.from(tokens).some((token) => SHEARS_MATERIALS.has(token));
    }
    if (itemName.endsWith('_shovel')) return tokens.has('shovel');
    if (itemName.endsWith('_pickaxe')) return tokens.has('pickaxe');
    if (itemName.endsWith('_axe')) return tokens.has('axe');
    if (itemName.endsWith('_hoe')) return tokens.has('hoe');
    return false;
}

function getDigTime(block, item) {
    if (typeof block.digTime === 'function') {
        const time = block.digTime(
            item ? item.type : null,
            false,
            false,
            false,
            [],
            {},
        );
        if (typeof time === 'number' && !Number.isNaN(time)) {
            return time;
        }
    }
    if (!item) return FALLBACK_HAND_DIG_TIME;
    if (matchesMaterial(item.name, block.material)) {
        return (
            FALLBACK_TOOL_BASE_DIG_TIME -
            getToolTierRank(item.name) * FALLBACK_TIER_BONUS
        );
    }
    return FALLBACK_HAND_DIG_TIME;
}

function pickBestItem(block, items) {
    let bestItem = null;
    let bestTime = Infinity;
    let bestRank = -1;

    for (const item of items) {
        const time = getDigTime(block, item);
        const rank = getToolTierRank(item?.name);
        if (
            bestItem === null ||
            time < bestTime ||
            (time === bestTime && rank > bestRank)
        ) {
            bestItem = item;
            bestTime = time;
            bestRank = rank;
        }
    }

    return { item: bestItem, time: bestTime };
}

/**
 * Selects the fastest available tool for `block`, respecting `harvestTools`.
 * @param {import('mineflayer').Bot} bot
 * @param {object} block
 * @returns {{ status: 'tool' | 'hand' | 'missing_required_tool', item: object | null }}
 */
function selectBestTool(bot, block) {
    const items = bot.inventory?.items?.() || [];
    const harvestTools = block.harvestTools;
    const requiresHarvestTool =
        Boolean(harvestTools) &&
        typeof harvestTools === 'object' &&
        Object.keys(harvestTools).length > 0;

    if (requiresHarvestTool) {
        const candidates = items.filter((item) =>
            Boolean(harvestTools[item.type]),
        );
        if (candidates.length === 0) {
            return { status: 'missing_required_tool', item: null };
        }
        const { item } = pickBestItem(block, candidates);
        return { status: 'tool', item };
    }

    const handTime = getDigTime(block, null);
    const { item, time } = pickBestItem(block, items);
    if (item && time < handTime) {
        return { status: 'tool', item };
    }
    return { status: 'hand', item: null };
}

function worldEdit(bot) {
    let request = 0;
    let previousMovements;

    bot.worldEdit = { active: false, start, stop };

    async function start(x1, y1, z1, x2, y2, z2) {
        if (bot.worldEdit.active) {
            bot.chat(BUSY_MESSAGE);
            return;
        }

        const coords = [x1, y1, z1, x2, y2, z2];
        if (
            !coords.every(
                (n) => Number.isInteger(n) && Number.isSafeInteger(n),
            )
        ) {
            bot.chat(USAGE_MESSAGE);
            return;
        }

        const minX = Math.min(x1, x2) || 0;
        const maxX = Math.max(x1, x2) || 0;
        const minY = Math.min(y1, y2) || 0;
        const maxY = Math.max(y1, y2) || 0;
        const minZ = Math.min(z1, z2) || 0;
        const maxZ = Math.max(z1, z2) || 0;
        const totalBlocks =
            (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);

        const currentRequest = ++request;
        let cleared = 0;
        let skipped = 0;

        try {
            bot.worldEdit.active = true;
            previousMovements = bot.pathfinder.movements;

            const movements = new Movements(bot);
            movements.canDig = false;
            movements.allowParkour = false;
            movements.allow1by1towers = false;
            movements.scafoldingBlocks = [];
            bot.pathfinder.setMovements(movements);

            bot.chat(`Selected ${totalBlocks} blocks. Starting clearing.`);

            for (let y = maxY; y >= minY; y--) {
                if (currentRequest !== request) return;
                for (let x = minX; x <= maxX; x++) {
                    if (currentRequest !== request) return;
                    for (let z = minZ; z <= maxZ; z++) {
                        if (currentRequest !== request) return;

                        const pos = new Vec3(x, y, z);
                        let block = bot.blockAt(pos);
                        if (!isClearable(block)) continue;

                        let toolChoice = selectBestTool(bot, block);
                        if (toolChoice.status === 'missing_required_tool') {
                            skipped++;
                            continue;
                        }

                        if (!bot.canDigBlock(block)) {
                            try {
                                await bot.pathfinder.goto(
                                    new GoalNear(pos.x, pos.y, pos.z, 3),
                                );
                            } catch (error) {
                                if (currentRequest !== request) return;
                                skipped++;
                                continue;
                            }
                            if (currentRequest !== request) return;

                            block = bot.blockAt(pos);
                            if (!isClearable(block)) continue;
                            if (!bot.canDigBlock(block)) {
                                skipped++;
                                continue;
                            }

                            toolChoice = selectBestTool(bot, block);
                            if (toolChoice.status === 'missing_required_tool') {
                                skipped++;
                                continue;
                            }
                        }

                        if (toolChoice.status === 'tool' && toolChoice.item) {
                            await bot.equip(toolChoice.item, 'hand');
                            if (currentRequest !== request) return;
                        }

                        if (typeof bot.lookAt === 'function') {
                            await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true);
                            if (currentRequest !== request) return;
                        }

                        try {
                            await bot.dig(block, 'ignore');
                        } catch (error) {
                            if (currentRequest !== request) return;
                            skipped++;
                            continue;
                        }
                        if (currentRequest !== request) return;

                        cleared++;
                    }
                }
            }

            if (currentRequest !== request) return;

            bot.worldEdit.active = false;
            bot.pathfinder.setGoal(null);
            bot.pathfinder.setMovements(previousMovements);

            if (skipped > 0) {
                bot.chat(
                    `Finished clearing region (${cleared} cleared, ${skipped} skipped).`,
                );
            } else {
                bot.chat(`Finished clearing region (${cleared} blocks cleared).`);
            }
        } catch (error) {
            if (currentRequest !== request) return;

            stop(false);
            console.error('Could not finish clearing region:', error);
            bot.chat('I could not finish clearing the region.');
        }
    }

    function stop(announce = true) {
        if (!bot.worldEdit.active) {
            if (announce) bot.chat('I am not clearing a region.');
            return;
        }

        request++;
        bot.worldEdit.active = false;
        if (typeof bot.stopDigging === 'function') bot.stopDigging();
        bot.pathfinder.setGoal(null);
        bot.pathfinder.setMovements(previousMovements);

        if (announce) bot.chat('Stopped clearing.');
    }
}

worldEdit.isClearable = isClearable;
worldEdit.selectBestTool = selectBestTool;

module.exports = worldEdit;
