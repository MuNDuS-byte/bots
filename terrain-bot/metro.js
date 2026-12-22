'use strict';

const {
    Movements,
    goals: { GoalBlock },
} = require('mineflayer-pathfinder');
const Vec3 = require('vec3').Vec3 || require('vec3');
const { selectBestTool } = require('./worldEdit');
const {
    DIRECTION_VECTORS,
    normalizeDirection,
    yawToDirection,
    getRightDirection,
} = require('./direction');
const {
    isAirBlock,
    isAirOrLiquid,
    isSolidReference,
    isInteractiveBlock,
    getInventoryItems,
    countItemByName,
    findItemByName,
} = require('./blockUtils');
const {
    hasLiquidAround,
    hasHostileAhead,
    needsPickaxe,
    hasPickaxe,
} = require('./safety');

const TUNNEL_HEIGHT = 3;
const TUNNEL_WIDTH = 2;
const TORCH_INTERVAL = 5;
const ICE_BLOCK = 'packed_ice';
const TORCH_ITEM = 'torch';
const DEFAULT_FALL_SETTLE_MS = 300;
const MAX_FALLING_RETRIES = 20;
const LATERAL_OFFSETS = [0, 1];
const USAGE_MESSAGE =
    'Usage: metro <distance> [<north|south|east|west>] (positive integer distance).';
const BUSY_MESSAGE = 'I am busy building a metro. Use "stop metro" first.';
const UNSAFE_MESSAGE = 'I cannot build a metro in such conditions.';
const UNBREAKABLE_MESSAGE = 'I cannot break an unbreakable block in the way.';
const NO_PICKAXE_MESSAGE =
    'There is stone in front of me, but I do not have a pickaxe. Please give me a pickaxe.';
const MISSING_TOOL_MESSAGE =
    'I do not have the required tool to continue building the metro.';

const GRAVITY_BLOCKS = new Set([
    'gravel',
    'sand',
    'red_sand',
    'anvil',
    'chipped_anvil',
    'damaged_anvil',
    'pointed_dripstone',
    'dragon_egg',
]);

function cellPos(anchor, direction, right, step, lat, y) {
    return anchor.offset(
        direction.x * step + right.x * lat,
        y,
        direction.z * step + right.z * lat,
    );
}

function isGravityBlock(block) {
    if (!block || typeof block.name !== 'string') return false;
    return (
        GRAVITY_BLOCKS.has(block.name) ||
        block.name.endsWith('_concrete_powder')
    );
}

function isBreakableTunnelBlock(block) {
    return Boolean(
        block &&
            !block.unknown &&
            block.boundingBox === 'block' &&
            !isAirOrLiquid(block) &&
            block.diggable !== false,
    );
}

function isUnbreakableTunnelBlock(block) {
    return Boolean(
        block &&
            !block.unknown &&
            block.boundingBox === 'block' &&
            !isAirOrLiquid(block) &&
            block.diggable === false,
    );
}

function isBreakableFloorBlock(block) {
    return Boolean(
        block &&
            !block.unknown &&
            !isAirOrLiquid(block) &&
            block.diggable !== false,
    );
}

function createMetroPlugin(options = {}) {
    const { fallSettleMs = DEFAULT_FALL_SETTLE_MS } = options;

    return function metroPlugin(bot) {
        let request = 0;
        let previousMovements;
        let movementsSaved = false;
        let cancelWaitTimer = null;

        bot.metro = { active: false, start, stop };

        function sleep(ms, req) {
            return new Promise((resolve) => {
                if (req !== request) {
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
            });
        }

        function applyMetroMovements() {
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

        function fail(message) {
            stop(false);
            bot.chat(message);
        }

        function hasLiquidAroundSlice(ctx, step) {
            for (const lat of LATERAL_OFFSETS) {
                for (let y = -1; y < TUNNEL_HEIGHT; y++) {
                    const pos = cellPos(
                        ctx.startOrigin,
                        ctx.direction,
                        ctx.right,
                        step,
                        lat,
                        y,
                    );
                    if (hasLiquidAround(bot, pos)) return true;
                }
            }
            return false;
        }

        function isSliceUnsafe(ctx, step) {
            return (
                bot.entity.isInWater ||
                bot.entity.isInLava ||
                hasHostileAhead(bot, ctx.direction, TUNNEL_WIDTH) ||
                hasLiquidAroundSlice(ctx, step)
            );
        }

        function isUnsafeAt(position, direction) {
            return (
                bot.entity.isInWater ||
                bot.entity.isInLava ||
                hasLiquidAround(bot, position) ||
                hasHostileAhead(bot, direction, TUNNEL_WIDTH)
            );
        }

        function checkTool(block) {
            const toolBot =
                typeof bot.inventory?.items === 'function'
                    ? bot
                    : { inventory: { items: () => getInventoryItems(bot) } };
            const toolChoice = selectBestTool(toolBot, block);
            const pickaxeNeeded = needsPickaxe(bot, block);
            const hasAnyPickaxe = hasPickaxe(bot);
            if (
                toolChoice.status === 'missing_required_tool' ||
                (pickaxeNeeded && !hasAnyPickaxe)
            ) {
                return {
                    ok: false,
                    message:
                        pickaxeNeeded && !hasAnyPickaxe
                            ? NO_PICKAXE_MESSAGE
                            : MISSING_TOOL_MESSAGE,
                };
            }
            return { ok: true, toolChoice };
        }

        function findFloorReference(floorPos, direction, right) {
            const offsets = [
                [0, -1, 0],
                [-direction.x, 0, -direction.z],
                [-right.x, 0, -right.z],
                [right.x, 0, right.z],
                [direction.x, 0, direction.z],
            ];
            for (const [dx, dy, dz] of offsets) {
                const neighbor = bot.blockAt(floorPos.offset(dx, dy, dz));
                if (isSolidReference(neighbor)) {
                    return {
                        refBlock: neighbor,
                        face: new Vec3(-dx || 0, -dy || 0, -dz || 0),
                    };
                }
            }
            return null;
        }

        function findTorchPlacements(ctx, step) {
            const { startOrigin, direction, right } = ctx;
            const candidates = [
                {
                    target: cellPos(startOrigin, direction, right, step, 0, 1),
                    ref: cellPos(startOrigin, direction, right, step, -1, 1),
                    face: new Vec3(right.x || 0, 0, right.z || 0),
                },
                {
                    target: cellPos(startOrigin, direction, right, step, 1, 1),
                    ref: cellPos(startOrigin, direction, right, step, 2, 1),
                    face: new Vec3(-right.x || 0, 0, -right.z || 0),
                },
                {
                    target: cellPos(startOrigin, direction, right, step, 1, 0),
                    ref: cellPos(startOrigin, direction, right, step, 1, -1),
                    face: new Vec3(0, 1, 0),
                },
                {
                    target: cellPos(startOrigin, direction, right, step, 0, 0),
                    ref: cellPos(startOrigin, direction, right, step, 0, -1),
                    face: new Vec3(0, 1, 0),
                },
            ];
            const valid = [];
            for (const candidate of candidates) {
                if (!isAirBlock(bot.blockAt(candidate.target))) continue;
                const refBlock = bot.blockAt(candidate.ref);
                if (isSolidReference(refBlock)) {
                    valid.push({ refBlock, face: candidate.face });
                }
            }
            return valid;
        }

        async function placeOnReference(ref, currentRequest) {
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
            } finally {
                if (
                    useSneak &&
                    currentRequest === request &&
                    typeof bot.setControlState === 'function'
                ) {
                    bot.setControlState('sneak', false);
                }
            }
            return currentRequest === request;
        }

        async function digBlockWithTool(pos, block, direction, currentRequest) {
            if (
                typeof bot.canDigBlock === 'function' &&
                !bot.canDigBlock(block)
            ) {
                fail('I cannot continue building the metro.');
                return false;
            }

            const toolResult = checkTool(block);
            if (!toolResult.ok) {
                fail(toolResult.message);
                return false;
            }

            if (
                toolResult.toolChoice.status === 'tool' &&
                toolResult.toolChoice.item
            ) {
                await bot.equip(toolResult.toolChoice.item, 'hand');
                if (currentRequest !== request) return false;
            }

            if (typeof bot.lookAt === 'function') {
                await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true);
                if (currentRequest !== request) return false;
            }

            await bot.dig(block, 'ignore');
            if (currentRequest !== request) return false;

            if (isUnsafeAt(pos, direction)) {
                fail(UNSAFE_MESSAGE);
                return false;
            }
            return true;
        }

        function hasRemainingBreakableTunnelBlock(ctx, step) {
            for (const lat of LATERAL_OFFSETS) {
                for (let y = 0; y < TUNNEL_HEIGHT; y++) {
                    const pos = cellPos(
                        ctx.startOrigin,
                        ctx.direction,
                        ctx.right,
                        step,
                        lat,
                        y,
                    );
                    if (isBreakableTunnelBlock(bot.blockAt(pos))) return true;
                }
            }
            return false;
        }

        function precheckStep(ctx, step) {
            const { startOrigin, direction, right, distance } = ctx;

            if (isSliceUnsafe(ctx, step)) {
                fail(UNSAFE_MESSAGE);
                return false;
            }

            // Pre-check packed_ice needed for this step before digging.
            let neededForStep = 0;
            for (const lat of LATERAL_OFFSETS) {
                const floorPos = cellPos(
                    startOrigin,
                    direction,
                    right,
                    step,
                    lat,
                    -1,
                );
                const floorBlock = bot.blockAt(floorPos);
                if (!floorBlock || floorBlock.name !== ICE_BLOCK) {
                    neededForStep++;
                }
            }
            if (countItemByName(bot, ICE_BLOCK) < neededForStep) {
                fail(
                    `Out of ${ICE_BLOCK}! Built ${step - 1}/${distance} blocks of metro.`,
                );
                return false;
            }

            // Pre-check unbreakable blocks and tools across tunnel and floor cells.
            for (const lat of LATERAL_OFFSETS) {
                for (let y = 0; y < TUNNEL_HEIGHT; y++) {
                    const pos = cellPos(
                        startOrigin,
                        direction,
                        right,
                        step,
                        lat,
                        y,
                    );
                    const block = bot.blockAt(pos);
                    if (isUnbreakableTunnelBlock(block)) {
                        fail(UNBREAKABLE_MESSAGE);
                        return false;
                    }
                    if (!isBreakableTunnelBlock(block)) continue;
                    const toolResult = checkTool(block);
                    if (!toolResult.ok) {
                        fail(toolResult.message);
                        return false;
                    }
                }

                const floorPos = cellPos(
                    startOrigin,
                    direction,
                    right,
                    step,
                    lat,
                    -1,
                );
                const floorBlock = bot.blockAt(floorPos);
                if (floorBlock && floorBlock.name === ICE_BLOCK) continue;
                if (
                    floorBlock &&
                    !floorBlock.unknown &&
                    !isAirOrLiquid(floorBlock) &&
                    floorBlock.diggable === false
                ) {
                    fail(UNBREAKABLE_MESSAGE);
                    return false;
                }
                if (!isBreakableFloorBlock(floorBlock)) continue;
                const toolResult = checkTool(floorBlock);
                if (!toolResult.ok) {
                    fail(toolResult.message);
                    return false;
                }
            }

            return true;
        }

        async function digTunnelSlice(ctx, step, currentRequest) {
            const { startOrigin, direction, right } = ctx;

            for (let attempt = 0; attempt < MAX_FALLING_RETRIES; attempt++) {
                const hadGravityAbove = LATERAL_OFFSETS.some((lat) =>
                    isGravityBlock(
                        bot.blockAt(
                            cellPos(
                                startOrigin,
                                direction,
                                right,
                                step,
                                lat,
                                TUNNEL_HEIGHT,
                            ),
                        ),
                    ),
                );
                let dugAnyGravity = false;

                for (const lat of LATERAL_OFFSETS) {
                    for (let y = 0; y < TUNNEL_HEIGHT; y++) {
                        if (currentRequest !== request) return false;

                        const pos = cellPos(
                            startOrigin,
                            direction,
                            right,
                            step,
                            lat,
                            y,
                        );
                        if (isUnsafeAt(pos, direction)) {
                            fail(UNSAFE_MESSAGE);
                            return false;
                        }

                        const block = bot.blockAt(pos);
                        if (isUnbreakableTunnelBlock(block)) {
                            fail(UNBREAKABLE_MESSAGE);
                            return false;
                        }
                        if (!isBreakableTunnelBlock(block)) continue;

                        const wasGravity = isGravityBlock(block);
                        const ok = await digBlockWithTool(
                            pos,
                            block,
                            direction,
                            currentRequest,
                        );
                        if (!ok) return false;

                        if (wasGravity) dugAnyGravity = true;
                    }
                }

                if (dugAnyGravity || hadGravityAbove) {
                    await sleep(fallSettleMs, currentRequest);
                    if (currentRequest !== request) return false;
                    if (isSliceUnsafe(ctx, step)) {
                        fail(UNSAFE_MESSAGE);
                        return false;
                    }
                }

                if (!hasRemainingBreakableTunnelBlock(ctx, step)) {
                    return true;
                }
            }

            if (hasRemainingBreakableTunnelBlock(ctx, step)) {
                fail('I could not clear falling blocks ahead.');
                return false;
            }
            return true;
        }

        async function layFloorSlice(ctx, step, currentRequest) {
            const { startOrigin, direction, right, distance } = ctx;

            // Lay packed_ice floor strictly lat=0 first, then lat=1.
            for (const lat of LATERAL_OFFSETS) {
                if (currentRequest !== request) return false;

                const floorPos = cellPos(
                    startOrigin,
                    direction,
                    right,
                    step,
                    lat,
                    -1,
                );
                if (isUnsafeAt(floorPos, direction)) {
                    fail(UNSAFE_MESSAGE);
                    return false;
                }

                let floorBlock = bot.blockAt(floorPos);
                if (floorBlock && floorBlock.name === ICE_BLOCK) continue;

                if (!findItemByName(bot, ICE_BLOCK)) {
                    fail(
                        `Out of ${ICE_BLOCK}! Built ${step - 1}/${distance} blocks of metro.`,
                    );
                    return false;
                }

                if (
                    floorBlock &&
                    !floorBlock.unknown &&
                    !isAirOrLiquid(floorBlock)
                ) {
                    if (floorBlock.diggable === false) {
                        fail(UNBREAKABLE_MESSAGE);
                        return false;
                    }

                    const ok = await digBlockWithTool(
                        floorPos,
                        floorBlock,
                        direction,
                        currentRequest,
                    );
                    if (!ok) return false;

                    floorBlock = bot.blockAt(floorPos);
                    if (floorBlock && floorBlock.name === ICE_BLOCK) continue;
                }

                const ref = findFloorReference(floorPos, direction, right);
                if (!ref) {
                    fail(`I cannot find a surface to place ${ICE_BLOCK}.`);
                    return false;
                }

                const iceItem = findItemByName(bot, ICE_BLOCK);
                if (!iceItem) {
                    fail(
                        `Out of ${ICE_BLOCK}! Built ${step - 1}/${distance} blocks of metro.`,
                    );
                    return false;
                }

                await bot.equip(iceItem, 'hand');
                if (currentRequest !== request) return false;

                const stillActive = await placeOnReference(ref, currentRequest);
                if (!stillActive) return false;
            }

            return true;
        }

        async function stepForward(ctx, step, currentRequest) {
            if (isSliceUnsafe(ctx, step)) {
                fail(UNSAFE_MESSAGE);
                return false;
            }
            const next = cellPos(
                ctx.startOrigin,
                ctx.direction,
                ctx.right,
                step,
                0,
                0,
            );
            await bot.pathfinder.goto(new GoalBlock(next.x, next.y, next.z));
            return currentRequest === request;
        }

        async function placeStepTorch(ctx, step, currentRequest) {
            if (step % TORCH_INTERVAL !== 0) return true;

            const torchItem = findItemByName(bot, TORCH_ITEM);
            if (!torchItem) return true;

            const torchRefs = findTorchPlacements(ctx, step);
            for (const torchRef of torchRefs) {
                if (currentRequest !== request) return false;
                try {
                    await bot.equip(torchItem, 'hand');
                    if (currentRequest !== request) return false;
                    const stillActive = await placeOnReference(
                        torchRef,
                        currentRequest,
                    );
                    if (!stillActive) return false;
                    break;
                } catch {
                    if (currentRequest !== request) return false;
                }
            }
            return true;
        }

        async function start(distance, directionName = null) {
            if (bot.metro.active) {
                bot.chat(BUSY_MESSAGE);
                return;
            }

            if (!Number.isSafeInteger(distance) || distance < 1) {
                bot.chat(USAGE_MESSAGE);
                return;
            }

            let resolvedDirection = null;
            if (directionName !== null && directionName !== undefined) {
                resolvedDirection = normalizeDirection(directionName);
                if (!resolvedDirection) {
                    bot.chat(USAGE_MESSAGE);
                    return;
                }
            }

            const currentRequest = ++request;

            try {
                bot.metro.active = true;
                applyMetroMovements();

                const direction = {
                    ...DIRECTION_VECTORS[
                        resolvedDirection || yawToDirection(bot.entity.yaw)
                    ],
                };
                const ctx = {
                    startOrigin: bot.entity.position.floored(),
                    direction,
                    right: getRightDirection(direction),
                    distance,
                };

                for (let step = 1; step <= distance; step++) {
                    if (currentRequest !== request) return;
                    if (!precheckStep(ctx, step)) return;
                    if (!(await digTunnelSlice(ctx, step, currentRequest))) {
                        return;
                    }
                    if (!(await layFloorSlice(ctx, step, currentRequest))) {
                        return;
                    }
                    if (!(await stepForward(ctx, step, currentRequest))) {
                        return;
                    }
                    if (!(await placeStepTorch(ctx, step, currentRequest))) {
                        return;
                    }
                }

                if (currentRequest !== request) return;
                stop(false);
                const unit = distance === 1 ? 'block' : 'blocks';
                bot.chat(`Finished building metro (${distance} ${unit}).`);
            } catch (error) {
                if (currentRequest !== request) return;

                stop(false);
                console.error('Could not build metro:', error);
                bot.chat('I could not continue building the metro.');
            }
        }

        function stop(announce = true) {
            if (!bot.metro.active) {
                if (announce) bot.chat('I am not building a metro.');
                return;
            }

            request++;
            bot.metro.active = false;
            if (cancelWaitTimer) {
                cancelWaitTimer();
                cancelWaitTimer = null;
            }
            if (typeof bot.setControlState === 'function') {
                bot.setControlState('sneak', false);
            }
            if (typeof bot.stopDigging === 'function') bot.stopDigging();
            if (typeof bot.pathfinder?.setGoal === 'function') {
                bot.pathfinder.setGoal(null);
            }
            restoreMovements();

            if (announce) bot.chat('Stopped building metro.');
        }
    };
}

const metroPlugin = createMetroPlugin();

Object.assign(metroPlugin, {
    createMetroPlugin,
    TUNNEL_HEIGHT,
    TUNNEL_WIDTH,
    TORCH_INTERVAL,
    ICE_BLOCK,
    TORCH_ITEM,
    USAGE_MESSAGE,
    BUSY_MESSAGE,
});

module.exports = metroPlugin;
