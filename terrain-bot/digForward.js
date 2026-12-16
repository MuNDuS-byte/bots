const {
    Movements,
    goals: { GoalBlock },
} = require('mineflayer-pathfinder');

const DEFAULT_HEIGHT = 4;
const DEFAULT_WIDTH = 1;
const MIN_HEIGHT = 1;
const MAX_HEIGHT = 6;
const MIN_WIDTH = 1;
const MAX_WIDTH = 7;
const SEARCH_DISTANCE = 10;
const HOSTILE_DISTANCE = 6;
const USAGE_MESSAGE =
    'Usage: dig forward [<height> <width> <distance>] (positive integers, height 1-6, width 1-7).';
const LIQUIDS = ['water', 'lava', 'bubble_column'];
const NEIGHBORS = [
    [0, 0, 0],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
];

module.exports = function digForward(bot) {
    let request = 0;
    let previousMovements;

    bot.digForward = { active: false, start, stop };

    function getDirection() {
        const dx = -Math.sin(bot.entity.yaw);
        const dz = -Math.cos(bot.entity.yaw);
        if (Math.abs(dx) > Math.abs(dz)) return { x: Math.sign(dx), z: 0 };
        return { x: 0, z: Math.sign(dz) };
    }

    function getRightDirection(direction) {
        return { x: -direction.z || 0, z: direction.x || 0 };
    }

    function getLateralOffsets(width) {
        const offsets = [0];
        for (let offset = 1; offsets.length < width; offset++) {
            offsets.push(offset);
            if (offsets.length < width) offsets.push(-offset);
        }
        return offsets;
    }

    // Blocks of one vertical slice at `step` blocks ahead of `anchor` (width x height, center-outward).
    function slice(anchor, direction, right, step, height, width) {
        const blocks = [];
        for (const lat of getLateralOffsets(width)) {
            for (let y = 0; y < height; y++) {
                const position = anchor.offset(
                    direction.x * step + right.x * lat,
                    y,
                    direction.z * step + right.z * lat,
                );
                const block = bot.blockAt(position) || {
                    position,
                    name: 'air',
                    unknown: true,
                };
                blocks.push({ block, position, lat, y });
            }
        }
        return blocks;
    }

    function isBreakableBlock(block) {
        return Boolean(
            block &&
                !block.unknown &&
                block.boundingBox === 'block' &&
                !LIQUIDS.includes(block.name) &&
                block.diggable !== false,
        );
    }

    function isLiquid(block) {
        if (!block) return false;
        if (LIQUIDS.includes(block.name)) return true;
        return block.getProperties?.().waterlogged === true;
    }

    function hasLiquidAround(position) {
        return NEIGHBORS.some(([x, y, z]) =>
            isLiquid(bot.blockAt(position.offset(x, y, z))),
        );
    }

    function hasHostileAhead(direction, width = DEFAULT_WIDTH) {
        const origin = bot.entity.position;
        const sideLimit = Math.max(3, Math.ceil(width / 2) + 1);
        return Object.values(bot.entities).some((entity) => {
            if (entity === bot.entity) return false;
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

    function bestTool(block) {
        let best;
        let bestTime = Infinity;
        for (const item of bot.inventory.items()) {
            const time = block.digTime(item.type, false, false, false, [], {});
            if (time < bestTime) {
                best = item;
                bestTime = time;
            }
        }
        const handTime = block.digTime(null, false, false, false, [], {});
        return handTime <= bestTime ? null : best;
    }

    function needsPickaxe(block) {
        if (block.material?.includes('pickaxe')) return true;
        return Object.keys(block.harvestTools || {}).some((id) =>
            bot.registry.items[id]?.name.endsWith('_pickaxe'),
        );
    }

    function hasPickaxe() {
        return bot.inventory
            .items()
            .some((item) => item.name.endsWith('_pickaxe'));
    }

    function fail(message) {
        stop(false);
        bot.chat(message);
    }

    function formatFinishedMessage(maxDistance) {
        const unit = maxDistance === 1 ? 'block' : 'blocks';
        return `Finished digging forward (${maxDistance} ${unit}).`;
    }

    async function start(
        height = DEFAULT_HEIGHT,
        width = DEFAULT_WIDTH,
        maxDistance = null,
    ) {
        if (
            !Number.isSafeInteger(height) ||
            height < MIN_HEIGHT ||
            height > MAX_HEIGHT ||
            !Number.isSafeInteger(width) ||
            width < MIN_WIDTH ||
            width > MAX_WIDTH ||
            (maxDistance !== null &&
                (!Number.isSafeInteger(maxDistance) || maxDistance < 1))
        ) {
            bot.chat(USAGE_MESSAGE);
            return;
        }

        const currentRequest = ++request;
        const cannotDig = 'I cannot dig in such conditions.';
        const noPickaxe =
            'There is stone in front of me, but I do not have a pickaxe. Please give me a pickaxe.';

        try {
            bot.digForward.active = true;
            previousMovements = bot.pathfinder.movements;

            const movements = new Movements(bot);
            movements.canDig = false;
            movements.allowParkour = false;
            movements.allow1by1towers = false;
            movements.scafoldingBlocks = [];
            bot.pathfinder.setMovements(movements);

            const direction = getDirection();
            const right = getRightDirection(direction);
            const startOrigin = bot.entity.position.floored();

            // Dig forward until maxDistance is reached (if set), stopped, or a stop condition is met.
            while (currentRequest === request) {
                const origin = bot.entity.position.floored();
                const traveled =
                    (origin.x - startOrigin.x) * direction.x +
                    (origin.z - startOrigin.z) * direction.z;

                if (maxDistance !== null && traveled >= maxDistance) {
                    stop(false);
                    bot.chat(formatFinishedMessage(maxDistance));
                    return;
                }

                if (bot.entity.isInWater || bot.entity.isInLava) {
                    fail(cannotDig);
                    return;
                }

                const remaining =
                    maxDistance !== null ? maxDistance - traveled : Infinity;
                const scanLimit = Math.min(SEARCH_DISTANCE, remaining);

                let first = 0;
                for (let distance = 1; distance <= scanLimit; distance++) {
                    const targetStep = traveled + distance;
                    if (
                        slice(
                            startOrigin,
                            direction,
                            right,
                            targetStep,
                            height,
                            width,
                        ).some(({ block }) => isBreakableBlock(block))
                    ) {
                        first = distance;
                        break;
                    }
                }

                if (!first) {
                    if (
                        maxDistance !== null &&
                        traveled > 0 &&
                        remaining <= SEARCH_DISTANCE
                    ) {
                        stop(false);
                        bot.chat(formatFinishedMessage(maxDistance));
                        return;
                    }
                    fail('There are no blocks to break in front of me.');
                    return;
                }

                for (let distance = 1; distance <= first; distance++) {
                    const targetStep = traveled + distance;
                    if (
                        slice(
                            startOrigin,
                            direction,
                            right,
                            targetStep,
                            height,
                            width,
                        ).some(({ position }) => hasLiquidAround(position))
                    ) {
                        fail(cannotDig);
                        return;
                    }
                }
                if (hasHostileAhead(direction, width)) {
                    fail(cannotDig);
                    return;
                }

                const targetStep = traveled + first;
                if (
                    slice(
                        startOrigin,
                        direction,
                        right,
                        targetStep,
                        height,
                        width,
                    ).some(
                        ({ block }) =>
                            isBreakableBlock(block) && needsPickaxe(block),
                    ) &&
                    !hasPickaxe()
                ) {
                    fail(noPickaxe);
                    return;
                }

                // Walk up to the first slice that has something to dig along the anchored centerline.
                if (first > 1) {
                    const standingStep = targetStep - 1;
                    const standing = startOrigin.offset(
                        direction.x * standingStep,
                        0,
                        direction.z * standingStep,
                    );
                    await bot.pathfinder.goto(
                        new GoalBlock(standing.x, standing.y, standing.z),
                    );
                    if (currentRequest !== request) return;
                    continue;
                }

                // Dig the slice right in front (width x height, strictly at targetStep).
                for (const { position, lat } of slice(
                    startOrigin,
                    direction,
                    right,
                    targetStep,
                    height,
                    width,
                )) {
                    if (currentRequest !== request) return;

                    if (
                        bot.entity.isInWater ||
                        bot.entity.isInLava ||
                        hasLiquidAround(position) ||
                        hasHostileAhead(direction, width)
                    ) {
                        fail(cannotDig);
                        return;
                    }

                    let block = bot.blockAt(position);
                    if (!isBreakableBlock(block)) continue;

                    if (!bot.canDigBlock(block)) {
                        if (lat !== 0) {
                            const shiftLat =
                                Math.sign(lat) * Math.max(0, Math.abs(lat) - 1);
                            const sideStand = startOrigin.offset(
                                direction.x * traveled + right.x * shiftLat,
                                0,
                                direction.z * traveled + right.z * shiftLat,
                            );
                            try {
                                await bot.pathfinder.goto(
                                    new GoalBlock(
                                        sideStand.x,
                                        sideStand.y,
                                        sideStand.z,
                                    ),
                                );
                            } catch {
                                if (currentRequest !== request) return;
                                continue;
                            }
                            if (currentRequest !== request) return;
                            block = bot.blockAt(position);
                        }
                        if (!isBreakableBlock(block) || !bot.canDigBlock(block)) {
                            continue;
                        }
                    }

                    if (needsPickaxe(block) && !hasPickaxe()) {
                        fail(noPickaxe);
                        return;
                    }

                    const tool = bestTool(block);
                    if (tool) await bot.equip(tool, 'hand');
                    if (currentRequest !== request) return;

                    await bot.lookAt(position.offset(0.5, 0.5, 0.5), true);
                    if (currentRequest !== request) return;

                    await bot.dig(block, 'ignore');
                    if (currentRequest !== request) return;

                    if (
                        hasLiquidAround(position) ||
                        hasHostileAhead(direction, width)
                    ) {
                        fail(cannotDig);
                        return;
                    }
                }

                // Step into the freshly dug tunnel along the anchored centerline.
                const next = startOrigin.offset(
                    direction.x * targetStep,
                    0,
                    direction.z * targetStep,
                );
                await bot.pathfinder.goto(
                    new GoalBlock(next.x, next.y, next.z),
                );
                if (currentRequest !== request) return;
            }
        } catch (error) {
            if (currentRequest !== request) return;

            stop(false);
            console.error('Could not dig forward:', error);
            bot.chat('I could not continue digging forward.');
        }
    }

    function stop(announce = true) {
        if (!bot.digForward.active) {
            if (announce) bot.chat('I am not digging.');
            return;
        }

        request++;
        bot.digForward.active = false;
        bot.stopDigging();
        bot.pathfinder.setGoal(null);
        bot.pathfinder.setMovements(previousMovements);

        if (announce) bot.chat('Stopped digging.');
    }
};

module.exports.DEFAULT_HEIGHT = DEFAULT_HEIGHT;
module.exports.DEFAULT_WIDTH = DEFAULT_WIDTH;
module.exports.MIN_HEIGHT = MIN_HEIGHT;
module.exports.MAX_HEIGHT = MAX_HEIGHT;
module.exports.MIN_WIDTH = MIN_WIDTH;
module.exports.MAX_WIDTH = MAX_WIDTH;
module.exports.USAGE_MESSAGE = USAGE_MESSAGE;
