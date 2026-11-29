const {
    Movements,
    goals: { GoalBlock },
} = require('mineflayer-pathfinder');

const SEARCH_DISTANCE = 10;
const HOSTILE_DISTANCE = 6;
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

    // Four blocks of one column ahead (from feet level up to 4 blocks high).
    function column(origin, direction, distance) {
        return [0, 1, 2, 3].map((height) => {
            const position = origin.offset(
                direction.x * distance,
                height,
                direction.z * distance,
            );
            return (
                bot.blockAt(position) || { position, name: 'air', unknown: true }
            );
        });
    }

    function isDiggable(block) {
        return (
            block &&
            !block.unknown &&
            block.boundingBox === 'block' &&
            !LIQUIDS.includes(block.name) &&
            block.diggable !== false &&
            bot.canDigBlock(block)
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

    function hasHostileAhead(direction) {
        const origin = bot.entity.position;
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
                side <= 3 &&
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

    async function start() {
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

            // Dig forward endlessly until stopped or a stop condition is met.
            while (currentRequest === request) {
                const origin = bot.entity.position.floored();

                if (bot.entity.isInWater || bot.entity.isInLava) {
                    fail(cannotDig);
                    return;
                }

                let first = 0;
                for (
                    let distance = 1;
                    distance <= SEARCH_DISTANCE;
                    distance++
                ) {
                    if (column(origin, direction, distance).some(isDiggable)) {
                        first = distance;
                        break;
                    }
                }

                if (!first) {
                    fail('There are no blocks to break in front of me.');
                    return;
                }

                for (let distance = 1; distance <= first; distance++) {
                    if (
                        column(origin, direction, distance).some((block) =>
                            hasLiquidAround(block.position),
                        )
                    ) {
                        fail(cannotDig);
                        return;
                    }
                }
                if (hasHostileAhead(direction)) {
                    fail(cannotDig);
                    return;
                }

                if (
                    column(origin, direction, first).some(
                        (block) =>
                            isDiggable(block) && needsPickaxe(block),
                    ) &&
                    !hasPickaxe()
                ) {
                    fail(noPickaxe);
                    return;
                }

                // Walk up to the first column that has something to dig.
                if (first > 1) {
                    const standing = origin.offset(
                        direction.x * (first - 1),
                        0,
                        direction.z * (first - 1),
                    );
                    await bot.pathfinder.goto(
                        new GoalBlock(standing.x, standing.y, standing.z),
                    );
                    if (currentRequest !== request) return;
                    continue;
                }

                // Dig the four blocks of the column right in front.
                for (const { position } of column(origin, direction, 1)) {
                    if (currentRequest !== request) return;

                    if (
                        bot.entity.isInWater ||
                        bot.entity.isInLava ||
                        hasLiquidAround(position) ||
                        hasHostileAhead(direction)
                    ) {
                        fail(cannotDig);
                        return;
                    }

                    const block = bot.blockAt(position);
                    if (!isDiggable(block)) continue;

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
                        hasHostileAhead(direction)
                    ) {
                        fail(cannotDig);
                        return;
                    }
                }

                // Step into the freshly dug tunnel.
                const next = origin.offset(direction.x, 0, direction.z);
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
