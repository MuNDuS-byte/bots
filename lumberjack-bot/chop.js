const {
    Movements,
    goals: { GoalNear, GoalFollow },
} = require('mineflayer-pathfinder');

const DEFAULT_RADIUS = 10;
const MIN_RADIUS = 0;
const MAX_RADIUS = 300;
// Dropped logs resting higher than this above the tree base (e.g. stuck on
// leaves) are not chased: the pathfinder cannot reach them without blocks.
const MAX_DROP_HEIGHT = 2;

function horizontalDistance(a, b) {
    return Math.hypot(a.x - b.x, a.z - b.z);
}

function treeKey(position) {
    return `${position.x},${position.y},${position.z}`;
}

function findNearestTree(bot, logs, radius, skippedTrees = new Set()) {
    const origin = bot.entity.position.floored();
    const withinCircle = (block) =>
        !skippedTrees.has(treeKey(block.position)) &&
        horizontalDistance(origin, block.position) <= radius &&
        isSmallTree(bot, block);

    if (typeof bot.findBlocks === 'function') {
        const searchMaxDistance =
            radius === 0 ? 16 : Math.ceil(radius * Math.SQRT2) + 32;
        const positions = bot.findBlocks({
            point: origin,
            matching: logs,
            useExtraInfo: withinCircle,
            maxDistance: searchMaxDistance,
            count: Infinity,
        });
        if (positions.length === 0) return null;

        positions.sort(
            (a, b) =>
                horizontalDistance(origin, a) - horizontalDistance(origin, b) ||
                a.distanceTo(origin) - b.distanceTo(origin),
        );
        return bot.blockAt(positions[0]);
    }

    return bot.findBlock({
        point: origin,
        matching: logs,
        useExtraInfo: withinCircle,
        maxDistance: radius,
    });
}

function isSmallTree(bot, block) {
    const ground = bot.blockAt(block.position.offset(0, -1, 0));
    if (
        !ground ||
        ![
            'grass_block',
            'dirt',
            'coarse_dirt',
            'podzol',
            'rooted_dirt',
            'moss_block',
            'mud',
            'mycelium',
        ].includes(ground.name)
    )
        return false;

    let height = 0;
    while (height <= 8) {
        const trunk = bot.blockAt(block.position.offset(0, height, 0));
        if (!trunk || trunk.name !== block.name) break;

        for (const [x, z] of [
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
        ]) {
            if (
                bot.blockAt(trunk.position.offset(x, 0, z))?.name === block.name
            )
                return false;
        }
        height++;
    }
    if (height < 3 || height > 8) return false;

    const leaves = block.name.replace('_log', '_leaves');
    for (let x = -2; x <= 2; x++) {
        for (let z = -2; z <= 2; z++) {
            for (let y = height - 1; y <= height + 1; y++) {
                if (
                    bot.blockAt(block.position.offset(x, y, z))?.name === leaves
                )
                    return true;
            }
        }
    }
    return false;
}

module.exports = function chop(bot) {
    let request = 0;
    let previousMovements;

    bot.chop = { active: false, start, stop, isValidRadius };

    function isValidRadius(radius) {
        return (
            Number.isInteger(radius) &&
            radius >= MIN_RADIUS &&
            radius <= MAX_RADIUS
        );
    }

    async function start(radius = DEFAULT_RADIUS) {
        if (!isValidRadius(radius)) {
            bot.chat(
                `Usage: chop [radius] (radius is an integer from ${MIN_RADIUS} to ${MAX_RADIUS}).`,
            );
            return;
        }

        const currentRequest = ++request;
        // Trees that failed during this run. Created per start() call, so it
        // is empty again on every new "chop" command.
        const skippedTrees = new Set();

        try {
            const logs = Object.values(bot.registry.blocksByName)
                .filter(
                    (block) =>
                        block.name.endsWith('_log') &&
                        !block.name.startsWith('stripped_'),
                )
                .map((block) => block.id);

            while (currentRequest === request) {
                const tree = findNearestTree(bot, logs, radius, skippedTrees);

                if (!tree) {
                    stop(false);
                    bot.chat(
                        skippedTrees.size > 0
                            ? `I cannot find another reachable tree within ${radius} blocks.`
                            : `I cannot find a suitable tree within ${radius} blocks.`,
                    );
                    return;
                }

                if (
                    !bot.inventory
                        .items()
                        .some((item) => item.name.endsWith('_axe'))
                ) {
                    stop(false);
                    bot.chat('I do not have an axe.');
                    return;
                }

                const trunk = [];
                for (let height = 0; height < 8; height++) {
                    const block = bot.blockAt(
                        tree.position.offset(0, height, 0),
                    );
                    if (!block || block.name !== tree.name) break;
                    trunk.push(block.position);
                }

                const woodType = bot.registry.itemsByName[tree.name].id;
                const woodBefore = bot.inventory.count(woodType, null);

                if (!bot.chop.active) {
                    bot.chop.active = true;
                    previousMovements = bot.pathfinder.movements;

                    const movements = new Movements(bot);
                    movements.canDig = true;

                    for (const block of bot.registry.blocksArray) {
                        if (!block.name.endsWith('_leaves')) {
                            movements.blocksCantBreak.add(block.id);
                        }
                    }

                    bot.pathfinder.setMovements(movements);
                }

                bot.chat('I found a tree. Going to it.');

                try {
                    const { x, y, z } = tree.position;
                    const goal = new GoalNear(x, y, z, 1);
                    await bot.pathfinder.goto(goal);

                    if (currentRequest !== request) return;
                    if (!goal.isEnd(bot.entity.position.floored())) {
                        throw new Error('Tree was not reached');
                    }

                    for (const position of trunk) {
                        if (currentRequest !== request) return;

                        let block = bot.blockAt(position);
                        if (!block || block.name !== tree.name) {
                            throw new Error('The trunk has changed');
                        }

                        if (!bot.canDigBlock(block)) {
                            await bot.pathfinder.goto(
                                new GoalNear(
                                    position.x,
                                    Math.max(tree.position.y, position.y - 3),
                                    position.z,
                                    1,
                                ),
                            );

                            if (currentRequest !== request) return;

                            block = bot.blockAt(position);
                            if (
                                !block ||
                                block.name !== tree.name ||
                                !bot.canDigBlock(block)
                            ) {
                                throw new Error('An upper log cannot be reached');
                            }
                        }

                        const axe = bot.inventory
                            .items()
                            .find((item) => item.name.endsWith('_axe'));
                        if (!axe) {
                            stop(false);
                            bot.chat('I do not have an axe anymore.');
                            return;
                        }

                        await bot.equip(axe, 'hand');
                        if (currentRequest !== request) return;

                        await bot.lookAt(position.offset(0.5, 0.5, 0.5), true);
                        if (currentRequest !== request) return;

                        await bot.dig(block, 'ignore');
                        if (currentRequest !== request) return;
                    }

                    // A tree that is still standing would be picked again
                    // forever, so treat it as a failure and skip it.
                    if (bot.blockAt(tree.position)?.name === tree.name) {
                        throw new Error('The tree was not removed');
                    }

                    bot.chat('The tree is down. Collecting the wood.');

                    const collected = await collectWood(
                        tree,
                        woodType,
                        woodBefore + trunk.length,
                        currentRequest,
                    );

                    if (currentRequest !== request) return;

                    if (!collected) {
                        if (!hasInventorySpace(woodType)) {
                            stop(false);
                            bot.chat(
                                'I chopped down one tree, but could not collect all the wood. Check inventory space and access to the drops.',
                            );
                            return;
                        }

                        bot.chat(
                            'I could not collect all the logs of this tree. Looking for the next tree.',
                        );
                    } else {
                        bot.chat(
                            'I collected the wood. Looking for the next tree.',
                        );
                    }
                } catch (error) {
                    if (currentRequest !== request) return;

                    skippedTrees.add(treeKey(tree.position));
                    bot.pathfinder.setGoal(null);
                    console.error('Could not chop a tree:', error);
                    bot.chat(
                        'I could not finish chopping the tree. It may be unreachable or require dirt or cobblestone to climb. Skipping it.',
                    );
                }
            }
        } catch (error) {
            if (currentRequest !== request) return;

            stop(false);
            console.error('Could not chop a tree:', error);
            bot.chat(
                'I could not finish chopping the tree. It may be unreachable or require dirt or cobblestone to climb.',
            );
        }
    }

    // True when the inventory can still take more logs of this type: either a
    // free slot or a partially filled stack. If the bot cannot report free
    // slots, assume there is room.
    function hasInventorySpace(woodType) {
        if (typeof bot.inventory.emptySlotCount !== 'function') return true;
        if (bot.inventory.emptySlotCount() > 0) return true;
        return bot.inventory
            .items()
            .some(
                (item) =>
                    item.type === woodType &&
                    item.count < (item.stackSize ?? 64),
            );
    }

    async function collectWood(tree, woodType, targetCount, currentRequest) {
        await bot.waitForTicks(20);
        const attempted = new Set();

        while (
            currentRequest === request &&
            bot.inventory.count(woodType, null) < targetCount
        ) {
            const drop = bot.nearestEntity(
                (entity) =>
                    !attempted.has(entity.id) &&
                    entity.getDroppedItem?.()?.name === tree.name &&
                    entity.position.distanceTo(tree.position) <= 10 &&
                    entity.position.y - tree.position.y <= MAX_DROP_HEIGHT,
            );

            if (!drop) break;
            attempted.add(drop.id);

            try {
                await bot.pathfinder.goto(new GoalFollow(drop, 0));
            } catch (error) {
                if (currentRequest !== request) return false;
                console.error('Could not reach dropped wood:', error);
            }

            if (currentRequest !== request) return false;
            await bot.waitForTicks(10);
        }

        return bot.inventory.count(woodType, null) >= targetCount;
    }

    function stop(announce = true) {
        if (!bot.chop.active) {
            if (announce) bot.chat('I am not chopping.');
            return;
        }

        request++;
        bot.chop.active = false;
        bot.stopDigging();
        bot.pathfinder.setGoal(null);
        bot.pathfinder.setMovements(previousMovements);

        if (announce) bot.chat('Stopped chopping.');
    }
};
