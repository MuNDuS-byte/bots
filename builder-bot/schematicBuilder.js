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
    resolveLocalSchematicPath,
    validateSchematicUrl,
    loadSchematicReference,
    rotateSchematic,
} = require('./schematicParser');

const {
    SPARE_SCAFFOLD_KEEP,
    CONTAINER_BLOCKS,
    SCAFFOLD_BLOCKS,
    writeJsonAtomic,
    posKey,
    normalizeDirection,
    yawToDirection,
    normalizeRadians,
    getBlockProperties,
    isDroppedItemEntity,
    buildInventoryCountsMap,
    countItemByName,
    findItemByName,
    getEmptySlotCount,
    getFreeRoomForItem,
    getContainerFreeRoom,
    snapshotContainerContents,
    getCanonicalContainerPos,
    pickDepositCandidates,
    pickToolForBlock,
    sendWrappedChat,
    formatMaterialsSummary,
} = require('./builderUtils');

const {
    EYE_HEIGHT,
    PLACE_REACH_DISTANCE,
    STEP_OFF_CANDIDATES,
    isProtectedStorageBlock,
    classifySchematicBlockSupport,
    partitionSupportedSchematicBlocks,
    isAirOrLiquid,
    isSolidReference,
    isInteractiveBlock,
    isAttachedBlock,
    isWallAttachedBlock,
    isCeilingAttachedBlock,
    isFloorAttachedBlock,
    getEyePosition,
    isWithinReach,
    findBlockingEntitiesAtBlock,
    isHandToggleableOpenBlock,
    getStandingRotationYaw,
    getDoorHingeDelta,
    getIncrementalTargetClicks,
    isBlockMatchingSchematic,
    getLookYawForBlock,
    getRequiredPlacementOffsets,
    getPlacementClickPoint,
    isPlacementWithinReach,
    getPlacementCandidatesForSchematicBlock,
    choosePlacementForSchematicBlock,
    botOverlapsBlock,
} = require('./blockPlacement');

const DEFAULT_STATE_PATH = path.join(__dirname, 'build-state.json');
const DEFAULT_CHEST_STORE_PATH = path.join(__dirname, 'build-chests.json');
const VERTICAL_BAND_HEIGHT = 4;
const CHEST_SEARCH_RADIUS = 100;
const CHEST_SEARCH_COUNT = 128;
const CHEST_OPEN_TIMEOUT_MS = 5000;
const CHEST_DISCOVERY_CACHE_MS = 10_000;
const CHEST_FRESH_SKIP_MS = 3_000;
const CHEST_UNREACHABLE_COOLDOWN_MS = 20_000;
const DEFAULT_CHEST_RECHECK_INTERVAL_MS = 30_000;
const MAX_CHEST_RECHECK_BACKOFF_MS = 180_000;
const CHEST_GOTO_MIN_TIMEOUT_MS = 8000;
const CHEST_GOTO_MAX_TIMEOUT_MS = 45_000;
const MAX_SCALED_GOTO_TIMEOUT_MS = 60_000;
const CHEST_GOTO_MS_PER_BLOCK = 600;
const CHEST_GOTO_STUCK_TIMEOUT_MS = 4000;
const SITE_APPROACH_TRIGGER_DISTANCE = 16;
const SITE_APPROACH_HOP_DISTANCE = 40;
const MAX_SITE_APPROACH_HOPS = 6;
const DEFAULT_MAX_AUTO_CLEAR_BLOCKS = 32;
const MAX_CLEAR_DROP_PICKUPS = 8;
const SECONDARY_RESERVE_SLOTS = 4;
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
const DEFAULT_ENTITY_CLEAR_TIMEOUT_MS = 1500;
const ENTITY_WARN_COOLDOWN_MS = 5000;
const DEFAULT_WAIT_POLL_MS = 750;
const WAIT_REMINDER_MS = 30_000;
const ITEM_PICKUP_RADIUS = 12;
const PLAYER_FOLLOW_MAX_RADIUS = 24;
const BUSY_MESSAGE = 'I am busy building a schematic. Use "stop build" first.';

function createSchematicBuilderPlugin(options = {}) {
    const {
        schematicsDir = DEFAULT_SCHEMATICS_DIR,
        statePath = DEFAULT_STATE_PATH,
        chestStorePath = DEFAULT_CHEST_STORE_PATH,
        persistState = true,
        persistChests = persistState,
        fetchImpl = globalThis.fetch,
        waitPollMs = DEFAULT_WAIT_POLL_MS,
        reminderIntervalMs = WAIT_REMINDER_MS,
        chestSearchRadius = CHEST_SEARCH_RADIUS,
        chestOpenTimeoutMs = CHEST_OPEN_TIMEOUT_MS,
        chestRecheckIntervalMs = DEFAULT_CHEST_RECHECK_INTERVAL_MS,
        maxAutoClearBlocks = DEFAULT_MAX_AUTO_CLEAR_BLOCKS,
        jumpApexTimeoutMs = DEFAULT_JUMP_APEX_TIMEOUT_MS,
        landingTimeoutMs = DEFAULT_LANDING_TIMEOUT_MS,
        centerTimeoutMs = DEFAULT_CENTER_TIMEOUT_MS,
        gotoTimeoutMs = DEFAULT_GOTO_TIMEOUT_MS,
        stuckTimeoutMs = DEFAULT_STUCK_TIMEOUT_MS,
        postPlaceDelayMs = DEFAULT_POST_PLACE_DELAY_MS,
        lookSyncTimeoutMs = DEFAULT_LOOK_SYNC_TIMEOUT_MS,
        entityClearTimeoutMs = DEFAULT_ENTITY_CLEAR_TIMEOUT_MS,
        allowOpenDoors = true,
        collectClearedDrops = true,
    } = options;

    return function schematicBuilderPlugin(bot) {
        let active = false;
        let state = 'idle'; // 'idle' | 'approaching' | 'clearing' | 'building' | 'refilling' | 'waiting' | 'scaffolding' | 'verifying'
        let currentName = null;
        let progressPlaced = 0;
        let progressTotal = 0;
        let request = 0;
        let previousMovements;
        let movementsSaved = false;
        const activeCancelCallbacks = new Set();
        let wakeWaitSleep = null;
        let manualRecheckRequested = false;
        let pendingConfirmBuild = null;
        let orphanedScaffolds = [];
        let activeWindow = null;
        let lastSyncedYaw = null;
        let lastSyncedPitch = null;
        let lastEntityWarnAt = 0;
        let autoEatPausedByBuilder = false;

        function flushCancelCallbacks() {
            const cbs = [...activeCancelCallbacks];
            activeCancelCallbacks.clear();
            for (const fn of cbs) {
                try {
                    fn();
                } catch {
                    // Ignore cancel cleanup errors.
                }
            }
        }

        function invalidateSyncedLook() {
            lastSyncedYaw = null;
            lastSyncedPitch = null;
        }

        async function withAutoEatPaused(req, fn) {
            const autoEat = bot.autoEat;
            if (!autoEat) {
                return fn();
            }
            if (autoEat.isEating) {
                await waitUntilCondition(req, () => !autoEat.isEating, 3200);
                if (!isCurrent(req)) return { status: 'cancelled' };
            }
            const wasEnabled = Boolean(autoEat.enabled);
            if (wasEnabled && typeof autoEat.disableAuto === 'function') {
                try {
                    autoEat.disableAuto();
                    autoEatPausedByBuilder = true;
                } catch {
                    // Ignore mock autoEat errors.
                }
            }
            try {
                return await fn();
            } finally {
                if (
                    autoEatPausedByBuilder &&
                    typeof autoEat.enableAuto === 'function'
                ) {
                    autoEatPausedByBuilder = false;
                    try {
                        autoEat.enableAuto();
                    } catch {
                        // Ignore mock autoEat errors.
                    }
                }
            }
        }

        function normalizeSavedScaffolds(rawList) {
            if (!Array.isArray(rawList)) return [];
            const out = [];
            const seen = new Set();
            for (const item of rawList) {
                if (
                    !item ||
                    !Number.isFinite(item.x) ||
                    !Number.isFinite(item.y) ||
                    !Number.isFinite(item.z)
                ) {
                    continue;
                }
                const entry = {
                    x: Math.floor(item.x),
                    y: Math.floor(item.y),
                    z: Math.floor(item.z),
                };
                const k = `${entry.x},${entry.y},${entry.z}`;
                if (!seen.has(k)) {
                    seen.add(k);
                    out.push(entry);
                }
            }
            return out;
        }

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
                const result = {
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
                if (
                    typeof parsed.dimension === 'string' &&
                    parsed.dimension.trim()
                ) {
                    result.dimension = parsed.dimension.trim();
                }
                const scaffolds = normalizeSavedScaffolds(parsed.scaffolds);
                if (scaffolds.length > 0) {
                    result.scaffolds = scaffolds;
                }
                return result;
            } catch {
                return null;
            }
        }

        function saveBuildState(nextState) {
            const clean = {
                ref: nextState.ref,
                name: nextState.name,
                origin: {
                    x: Math.floor(nextState.origin.x),
                    y: Math.floor(nextState.origin.y),
                    z: Math.floor(nextState.origin.z),
                },
                direction: nextState.direction,
            };
            const dim =
                typeof nextState.dimension === 'string' &&
                nextState.dimension.trim()
                    ? nextState.dimension.trim()
                    : typeof bot.game?.dimension === 'string' &&
                        bot.game.dimension.trim()
                      ? bot.game.dimension.trim()
                      : null;
            if (dim) {
                clean.dimension = dim;
            }
            const scaffolds = normalizeSavedScaffolds(nextState.scaffolds);
            if (scaffolds.length > 0) {
                clean.scaffolds = scaffolds;
            }
            savedBuild = clean;
            if (!persistState || !statePath) return;
            try {
                writeJsonAtomic(statePath, clean);
            } catch (error) {
                console.error('Failed to save build state:', error);
            }
        }

        function persistScaffoldsList(placedScaffolds) {
            if (!savedBuild) return;
            saveBuildState({
                ...savedBuild,
                scaffolds: (placedScaffolds || []).map((p) => ({
                    x: Math.floor(p.x),
                    y: Math.floor(p.y),
                    z: Math.floor(p.z),
                })),
            });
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

        function loadSavedChests() {
            if (!persistChests || !chestStorePath) return [];
            try {
                if (!fs.existsSync(chestStorePath)) return [];
                const raw = fs.readFileSync(chestStorePath, 'utf8');
                const parsed = JSON.parse(raw);
                if (!Array.isArray(parsed)) return [];
                const out = [];
                const seen = new Set();
                for (const entry of parsed) {
                    if (
                        !entry ||
                        !Number.isFinite(entry.x) ||
                        !Number.isFinite(entry.y) ||
                        !Number.isFinite(entry.z)
                    ) {
                        continue;
                    }
                    const item = {
                        x: Math.floor(entry.x),
                        y: Math.floor(entry.y),
                        z: Math.floor(entry.z),
                    };
                    const k = `${item.x},${item.y},${item.z}`;
                    if (!seen.has(k)) {
                        seen.add(k);
                        out.push(item);
                    }
                }
                return out;
            } catch {
                return [];
            }
        }

        function saveChests(nextChests) {
            boundChests = nextChests;
            if (!persistChests || !chestStorePath) return;
            try {
                writeJsonAtomic(chestStorePath, nextChests);
            } catch (error) {
                console.error('Failed to save build chests:', error);
            }
        }

        let boundChests = loadSavedChests();

        function addBuildChest(x, y, z) {
            const rawPos = new Vec3(
                Math.floor(x),
                Math.floor(y),
                Math.floor(z),
            );
            const live = bot.blockAt?.(rawPos);
            if (live && live.name && !CONTAINER_BLOCKS.has(live.name)) {
                bot.chat(
                    `Block at (${rawPos.x}, ${rawPos.y}, ${rawPos.z}) is ${live.name}, not a chest or barrel.`,
                );
                return { ok: false };
            }

            const canon = getCanonicalContainerPos(bot, rawPos);
            const canonKey = posKey(canon);
            const duplicate = boundChests.some((c) => {
                const cCanon = getCanonicalContainerPos(
                    bot,
                    new Vec3(c.x, c.y, c.z),
                );
                return posKey(cCanon) === canonKey;
            });
            if (duplicate) {
                bot.chat(
                    `Chest at (${canon.x}, ${canon.y}, ${canon.z}) is already in the build chest list.`,
                );
                return { ok: false };
            }

            const next = [
                ...boundChests,
                { x: canon.x, y: canon.y, z: canon.z },
            ];
            saveChests(next);
            bot.chat(
                `Added build chest #${next.length} at (${canon.x}, ${canon.y}, ${canon.z}).`,
            );
            return { ok: true, pos: { x: canon.x, y: canon.y, z: canon.z } };
        }

        function addBuildChestFromPlayer(username) {
            const player = bot.players?.[username]?.entity;
            if (!player || !player.position) {
                bot.chat(
                    `I cannot see ${username} right now. Use "build chest add <x> <y> <z>".`,
                );
                return { ok: false };
            }
            if (typeof bot.findBlocks !== 'function') {
                bot.chat(
                    `Could not search for nearby chests. Use "build chest add <x> <y> <z>".`,
                );
                return { ok: false };
            }
            const containerIds = Array.from(CONTAINER_BLOCKS)
                .map((n) => bot.registry?.blocksByName?.[n]?.id)
                .filter((id) => id !== undefined);
            const found = bot.findBlocks({
                matching:
                    containerIds.length > 0
                        ? containerIds
                        : (b) => Boolean(b && CONTAINER_BLOCKS.has(b.name)),
                point: player.position,
                maxDistance: 6,
                count: 16,
            });
            if (!found || found.length === 0) {
                bot.chat(
                    `No chest or barrel found within 6 blocks of ${username}. Stand near one or use "build chest add <x> <y> <z>".`,
                );
                return { ok: false };
            }
            const sorted = found
                .map((p) => (p instanceof Vec3 ? p : new Vec3(p.x, p.y, p.z)))
                .sort(
                    (a, b) =>
                        a.offset(0.5, 0.5, 0.5).distanceTo(player.position) -
                        b.offset(0.5, 0.5, 0.5).distanceTo(player.position),
                );
            const nearest = sorted[0];
            return addBuildChest(nearest.x, nearest.y, nearest.z);
        }

        function listBuildChests() {
            if (boundChests.length === 0) {
                bot.chat(
                    `No build chests set (automatic search within ${chestSearchRadius} blocks). Stand near a chest and use "build chest add".`,
                );
                return [];
            }
            const parts = boundChests.map(
                (c, i) => `#${i + 1} (${c.x}, ${c.y}, ${c.z})`,
            );
            sendWrappedChat(
                bot,
                `Build chests (${boundChests.length}):`,
                parts,
            );
            return boundChests.map((c) => ({ ...c }));
        }

        function clearBuildChests() {
            const count = boundChests.length;
            if (count === 0) {
                bot.chat('No build chests to clear.');
                return 0;
            }
            saveChests([]);
            bot.chat(
                `Cleared ${count} build chest(s). Automatic ${chestSearchRadius}-block search re-enabled.`,
            );
            return count;
        }

        function getBuildChests() {
            return boundChests.map((c) => ({ ...c }));
        }

        function isProtectedWorldContainer(block, pos = null) {
            if (isProtectedStorageBlock(block)) return true;
            if (pos && boundChests.length > 0) {
                const canon = getCanonicalContainerPos(bot, pos);
                const ck = posKey(canon);
                return boundChests.some((c) => {
                    const cCanon = getCanonicalContainerPos(
                        bot,
                        new Vec3(c.x, c.y, c.z),
                    );
                    return posKey(cCanon) === ck;
                });
            }
            return false;
        }

        function isCurrent(req) {
            return active && req === request;
        }

        function sleep(ms, req, { wakeable = false } = {}) {
            return new Promise((resolve) => {
                if (!isCurrent(req)) {
                    resolve();
                    return;
                }
                const finish = () => {
                    clearTimeout(timer);
                    activeCancelCallbacks.delete(finish);
                    if (wakeWaitSleep === finish) wakeWaitSleep = null;
                    resolve();
                };
                activeCancelCallbacks.add(finish);
                if (wakeable) wakeWaitSleep = finish;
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
                    activeCancelCallbacks.delete(onCancel);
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

                activeCancelCallbacks.add(onCancel);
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
                    activeCancelCallbacks.delete(finish);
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
                activeCancelCallbacks.add(finish);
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

        function computeScaledGoalTimeoutMs(goal, baseTimeoutMs) {
            if (
                baseTimeoutMs <= 0 ||
                baseTimeoutMs < DEFAULT_GOTO_TIMEOUT_MS ||
                !goal ||
                !Number.isFinite(goal.x) ||
                !Number.isFinite(goal.z) ||
                !bot.entity?.position
            ) {
                return baseTimeoutMs;
            }
            const dist = Math.hypot(
                goal.x - bot.entity.position.x,
                goal.z - bot.entity.position.z,
            );
            return Math.min(
                MAX_SCALED_GOTO_TIMEOUT_MS,
                Math.max(
                    baseTimeoutMs,
                    Math.ceil(dist * CHEST_GOTO_MS_PER_BLOCK + baseTimeoutMs),
                ),
            );
        }

        function gotoSafe(req, goal, opts = {}) {
            if (
                !isCurrent(req) ||
                typeof bot.pathfinder?.goto !== 'function'
            ) {
                return Promise.resolve({ ok: false, stuck: false });
            }
            invalidateSyncedLook();

            const maxTimeoutMs =
                opts.timeoutMs !== undefined
                    ? opts.timeoutMs
                    : computeScaledGoalTimeoutMs(goal, gotoTimeoutMs);
            const maxStuckMs = opts.stuckTimeoutMs ?? stuckTimeoutMs;

            return new Promise((resolve) => {
                let settled = false;
                let stuckResets = 0;
                const startedAt = Date.now();
                const maxThinkGraceMs = Math.min(
                    maxTimeoutMs > 0 ? maxTimeoutMs : 6000,
                    (bot.pathfinder?.thinkTimeout || 5000) + 500,
                );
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
                        bot.removeListener('path_update', onPathUpdate);
                    }
                    activeCancelCallbacks.delete(onCancel);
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

                const onPathUpdate = (results) => {
                    if (settled || !isCurrent(req)) return;
                    // While A* is actively computing across ticks (`partial`), do not mistake thinking for physical immobility.
                    if (
                        results?.status === 'partial' &&
                        Date.now() - startedAt < maxThinkGraceMs
                    ) {
                        lastProgressAt = Date.now();
                    }
                };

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

                activeCancelCallbacks.add(onCancel);
                if (typeof bot.on === 'function') {
                    bot.on('path_reset', onPathReset);
                    bot.on('path_update', onPathUpdate);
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
            if (
                lastSyncedYaw !== null &&
                lastSyncedPitch !== null &&
                Math.abs(normalizeRadians(yaw - lastSyncedYaw)) <= 1e-4 &&
                Math.abs(pitch - lastSyncedPitch) <= 1e-4 &&
                (typeof bot.entity?.yaw !== 'number' ||
                    Math.abs(normalizeRadians(yaw - bot.entity.yaw)) <= 1e-3)
            ) {
                return isCurrent(req);
            }
            await bot.look(yaw, pitch, true);
            if (!isCurrent(req)) return false;
            // Mineflayer's `bot.look(..., true)` updates `lastSentYaw` locally without
            // sending a packet until the next physicsTick's `updatePosition()`.
            // Waiting 2 physicsTicks guarantees `updatePosition()` flushed the look packet
            // over TCP before we send `block_place`.
            if (lookSyncTimeoutMs > 0) {
                await waitPhysicsTicks(req, 2, lookSyncTimeoutMs);
            }
            if (!isCurrent(req)) return false;
            lastSyncedYaw = yaw;
            lastSyncedPitch = pitch;
            return true;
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
            const prev = bot.pathfinder.movements;
            const movements = new Movements(bot);
            movements.canDig = false;
            movements.canOpenDoors = Boolean(allowOpenDoors);
            movements.allowParkour = false;
            movements.allow1by1towers = false;
            movements.scafoldingBlocks = [];
            bot.pathfinder.setMovements(movements);
            if (!movementsSaved) {
                previousMovements = prev;
                movementsSaved = true;
            }
        }

        function restoreMovements() {
            if (!movementsSaved) return;
            const prev = previousMovements;
            previousMovements = undefined;
            movementsSaved = false;
            if (typeof bot.pathfinder?.setMovements === 'function') {
                try {
                    bot.pathfinder.setMovements(prev);
                } catch {
                    // Ignore pathfinder teardown errors during cleanup.
                }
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
                const support = partitionSupportedSchematicBlocks(
                    schematic.blocks,
                    bot.registry,
                );
                bot.chat(
                    `Schematic "${schematic.name}" (${schematic.format}): ${x}x${y}x${z}, ${schematic.blocks.length} blocks.`,
                );
                const matParts = formatMaterialsSummary(
                    support.supportedMaterials,
                    24,
                );
                if (matParts.length > 0) {
                    sendWrappedChat(bot, 'Materials:', matParts);
                }
                if (support.unsupported.length > 0) {
                    const unsupParts = formatMaterialsSummary(
                        support.unsupportedCounts,
                        12,
                    );
                    sendWrappedChat(
                        bot,
                        `Unsupported/skipped (${support.unsupported.length}):`,
                        unsupParts,
                    );
                }
                return schematic;
            } catch (error) {
                bot.chat(`Could not load schematic: ${error.message}`);
                return null;
            }
        }

        function showStatus() {
            if (!active) {
                if (pendingConfirmBuild) {
                    const { name, coords, direction, blocksToClear } =
                        pendingConfirmBuild;
                    bot.chat(
                        `Build "${name}" at (${coords.x}, ${coords.y}, ${coords.z}) facing ${direction} is waiting for confirmation (${blocksToClear} blocks to clear). Use "build confirm" or "build cancel".`,
                    );
                    return;
                }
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

        async function tryWithdrawScaffoldFromChests(
            req,
            origin,
            reservedMaterials,
            buildCtx,
        ) {
            if (!isCurrent(req) || !buildCtx?.chestIndex) return null;
            const existing = findSpareScaffoldItem(reservedMaterials);
            if (existing) return existing;
            if (buildCtx.scaffoldChestExhausted) return null;

            const { chestIndex, discoveryCache } = buildCtx;
            let preferred = null;
            for (const scName of SCAFFOLD_BLOCKS) {
                for (const meta of chestIndex.values()) {
                    if ((meta?.items?.get(scName) || 0) > 0) {
                        preferred = scName;
                        break;
                    }
                }
                if (preferred) break;
            }

            const reqMap = new Map();
            if (preferred) {
                const have = countItemByName(bot, preferred);
                const reserved = reservedMaterials[preferred] || 0;
                const target = reserved + SPARE_SCAFFOLD_KEEP;
                if (target > have) {
                    reqMap.set(preferred, target - have);
                }
            } else {
                for (const scName of SCAFFOLD_BLOCKS) {
                    const have = countItemByName(bot, scName);
                    const reserved = reservedMaterials[scName] || 0;
                    const target = reserved + SPARE_SCAFFOLD_KEEP;
                    if (target > have) {
                        reqMap.set(scName, target - have);
                    }
                }
            }
            if (reqMap.size === 0) {
                return findSpareScaffoldItem(reservedMaterials);
            }

            await restockFromChests(
                req,
                origin,
                reqMap,
                chestIndex,
                discoveryCache,
                {
                    priorityItem: preferred,
                    remainingMaterials: reservedMaterials,
                    buildCtx,
                    skipScaffoldReserve: true,
                    stopWhen: () =>
                        Boolean(findSpareScaffoldItem(reservedMaterials)),
                },
            );
            if (!isCurrent(req)) return null;
            const found = findSpareScaffoldItem(reservedMaterials);
            if (!found) {
                buildCtx.scaffoldChestExhausted = true;
            }
            return found;
        }

        function findNearbyContainers(
            origin,
            discoveryCache = null,
            forceRefresh = false,
        ) {
            const botPos = bot.entity?.position || origin;

            // If the user explicitly bound build chests, only search those designated chests.
            if (boundChests.length > 0) {
                const seen = new Set();
                const unique = [];
                for (const c of boundChests) {
                    const canon = getCanonicalContainerPos(
                        bot,
                        new Vec3(c.x, c.y, c.z),
                    );
                    const ck = posKey(canon);
                    if (!seen.has(ck)) {
                        seen.add(ck);
                        unique.push(canon);
                    }
                }
                return unique.sort(
                    (a, b) => a.distanceTo(botPos) - b.distanceTo(botPos),
                );
            }

            const now = Date.now();
            if (
                !forceRefresh &&
                discoveryCache &&
                Array.isArray(discoveryCache.containers) &&
                now - discoveryCache.at < CHEST_DISCOVERY_CACHE_MS
            ) {
                return [...discoveryCache.containers].sort(
                    (a, b) => a.distanceTo(botPos) - b.distanceTo(botPos),
                );
            }

            if (typeof bot.findBlocks !== 'function') return [];
            const containerIds = Array.from(CONTAINER_BLOCKS)
                .map((n) => bot.registry?.blocksByName?.[n]?.id)
                .filter((id) => id !== undefined);
            const matching =
                containerIds.length > 0
                    ? containerIds
                    : (b) => Boolean(b && CONTAINER_BLOCKS.has(b.name));

            const rawPoints = [
                ...bot.findBlocks({
                    matching,
                    point: origin,
                    maxDistance: chestSearchRadius,
                    count: CHEST_SEARCH_COUNT,
                }),
            ];

            if (botPos && botPos.distanceTo(origin) > 16) {
                rawPoints.push(
                    ...bot.findBlocks({
                        matching,
                        point: botPos,
                        maxDistance: chestSearchRadius,
                        count: CHEST_SEARCH_COUNT,
                    }),
                );
            }

            const seen = new Set();
            const unique = [];
            for (const p of rawPoints) {
                const canon = getCanonicalContainerPos(bot, p);
                const ck = posKey(canon);
                if (!seen.has(ck)) {
                    seen.add(ck);
                    unique.push(canon);
                }
            }

            unique.sort((a, b) => a.distanceTo(botPos) - b.distanceTo(botPos));
            if (discoveryCache) {
                discoveryCache.containers = unique;
                discoveryCache.at = now;
            }
            return unique;
        }

        function computeChestGotoOptions(targetPos) {
            const botPos = bot.entity?.position;
            const dist = botPos ? botPos.distanceTo(targetPos) : 0;
            const scaledTimeout = Math.min(
                CHEST_GOTO_MAX_TIMEOUT_MS,
                Math.max(
                    gotoTimeoutMs,
                    Math.ceil(dist * CHEST_GOTO_MS_PER_BLOCK + gotoTimeoutMs),
                ),
            );
            const timeoutMs =
                gotoTimeoutMs >= DEFAULT_GOTO_TIMEOUT_MS
                    ? Math.max(CHEST_GOTO_MIN_TIMEOUT_MS, scaledTimeout)
                    : scaledTimeout;
            const chestStuckMs =
                stuckTimeoutMs >= DEFAULT_STUCK_TIMEOUT_MS
                    ? Math.max(stuckTimeoutMs, CHEST_GOTO_STUCK_TIMEOUT_MS)
                    : stuckTimeoutMs;
            return { timeoutMs, stuckTimeoutMs: chestStuckMs };
        }

        async function openContainerSafely(block, req) {
            if (!isCurrent(req) || typeof bot.openContainer !== 'function') {
                return null;
            }
            let timer = null;
            let onCancel = null;
            try {
                const win = await Promise.race([
                    bot.openContainer(block),
                    new Promise((_, reject) => {
                        onCancel = () =>
                            reject(new Error('Container open cancelled'));
                        activeCancelCallbacks.add(onCancel);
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
                if (onCancel) activeCancelCallbacks.delete(onCancel);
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
            chestIndex,
            discoveryCache,
            restockOptions = {},
        ) {
            if (!isCurrent(req)) return 0;
            const {
                priorityItem = null,
                bandNeeds = null,
                remainingMaterials = null,
                forceRefresh = false,
                forceRecheck = false,
                ignoreFreshness = false,
                visitedKeys = null,
                stopWhen = null,
                buildCtx = null,
                skipScaffoldReserve = false,
            } = restockOptions;
            if (buildCtx && forceRecheck) {
                buildCtx.scaffoldChestExhausted = false;
            }
            const prevState = state;
            state = 'refilling';
            let withdrawnTotal = 0;

            try {
                const containers = findNearbyContainers(
                    origin,
                    discoveryCache,
                    forceRefresh,
                );
                if (containers.length === 0) return 0;

                for (let pass = 0; pass < 2; pass++) {
                    let depositedThisPass = 0;
                    let skippedAnyForNoRoom = false;

                    const now = Date.now();
                    const botPos = bot.entity?.position || origin;
                    const needsUnload = Boolean(
                        (priorityItem &&
                            getFreeRoomForItem(bot, priorityItem, 0) === 0) ||
                            getEmptySlotCount(bot) < 2,
                    );

                    // Partition containers into priority buckets using chestIndex:
                    // Bucket 0: known to contain priorityItem, a wanted item, or free space when unloading.
                    // Bucket 1: unopened / never inspected yet.
                    // Bucket 2: previously inspected without a match (only checked on forceRecheck).
                    const orderedContainers = [];
                    for (const cPos of containers) {
                        const ck = posKey(cPos);
                        if (pass === 0 && visitedKeys && visitedKeys.has(ck)) {
                            continue;
                        }
                        const meta = chestIndex.get(ck);
                        if (
                            !forceRecheck &&
                            meta &&
                            meta.unreachableUntil > now
                        ) {
                            continue;
                        }

                        const dist = cPos.distanceTo(botPos);
                        if (!meta) {
                            orderedContainers.push({
                                cPos,
                                ck,
                                bucket: 1,
                                hasPriority: false,
                                lastCheckedAt: 0,
                                dist,
                            });
                            continue;
                        }

                        const hasPriority = Boolean(
                            priorityItem &&
                                (meta.items.get(priorityItem) || 0) > 0,
                        );
                        let hasAnyWanted = hasPriority;
                        if (!hasAnyWanted) {
                            for (const [mat, qty] of neededMap.entries()) {
                                if (qty > 0 && (meta.items.get(mat) || 0) > 0) {
                                    hasAnyWanted = true;
                                    break;
                                }
                            }
                        }
                        const usefulForUnload =
                            needsUnload && meta.hasFreeSpace;

                        if (hasAnyWanted || usefulForUnload) {
                            orderedContainers.push({
                                cPos,
                                ck,
                                bucket: 0,
                                hasPriority,
                                lastCheckedAt: meta.lastCheckedAt || 0,
                                dist,
                            });
                        } else if (
                            forceRecheck &&
                            (ignoreFreshness ||
                                now - (meta.lastCheckedAt || 0) >=
                                    CHEST_FRESH_SKIP_MS)
                        ) {
                            orderedContainers.push({
                                cPos,
                                ck,
                                bucket: 2,
                                hasPriority: false,
                                lastCheckedAt: meta.lastCheckedAt || 0,
                                dist,
                            });
                        }
                    }

                    orderedContainers.sort((a, b) => {
                        if (a.bucket !== b.bucket) return a.bucket - b.bucket;
                        if (a.bucket === 0 && a.hasPriority !== b.hasPriority) {
                            return a.hasPriority ? -1 : 1;
                        }
                        if (
                            a.bucket === 2 &&
                            a.lastCheckedAt !== b.lastCheckedAt
                        ) {
                            return a.lastCheckedAt - b.lastCheckedAt;
                        }
                        return a.dist - b.dist;
                    });

                    for (const { cPos, ck } of orderedContainers) {
                        if (!isCurrent(req)) return withdrawnTotal;
                        if (typeof stopWhen === 'function' && stopWhen()) {
                            return withdrawnTotal;
                        }

                        const remainingEntries = Array.from(
                            neededMap.entries(),
                        ).filter(([, qty]) => qty > 0);
                        if (remainingEntries.length === 0) break;

                        const cBlock = bot.blockAt(cPos);
                        if (!cBlock || !CONTAINER_BLOCKS.has(cBlock.name)) {
                            chestIndex.delete(ck);
                            continue;
                        }

                        if (!isWithinReach(bot, cPos)) {
                            let nav = await gotoSafe(
                                req,
                                new GoalNear(cPos.x, cPos.y, cPos.z, 2),
                                computeChestGotoOptions(cPos),
                            );
                            if (!isCurrent(req)) return withdrawnTotal;

                            if (
                                !nav.ok &&
                                !isWithinReach(bot, cPos) &&
                                buildCtx
                            ) {
                                let recovered = false;
                                if (
                                    bot.entity?.position &&
                                    bot.entity.position.y > cPos.y + 3
                                ) {
                                    recovered = await descendForGroundAccess(
                                        req,
                                        cPos.y,
                                        buildCtx,
                                    );
                                    if (!isCurrent(req)) return withdrawnTotal;
                                }
                                if (
                                    !recovered &&
                                    (nav.stuck ||
                                        (bot.entity?.position &&
                                            bot.entity.position.y > cPos.y + 3))
                                ) {
                                    recovered = await tryEscapeEnclosure(
                                        req,
                                        cPos,
                                        buildCtx,
                                        buildCtx.placedScaffolds,
                                        buildCtx.scaffoldSet,
                                    );
                                    if (!isCurrent(req)) return withdrawnTotal;
                                }
                                if (recovered) {
                                    for (const meta of chestIndex.values()) {
                                        if (meta && meta.unreachableUntil > 0) {
                                            meta.unreachableUntil = 0;
                                        }
                                    }
                                    nav = await gotoSafe(
                                        req,
                                        new GoalNear(cPos.x, cPos.y, cPos.z, 2),
                                        computeChestGotoOptions(cPos),
                                    );
                                    if (!isCurrent(req)) return withdrawnTotal;
                                }
                            }

                            if (!nav.ok && !isWithinReach(bot, cPos)) {
                                const prev = chestIndex.get(ck);
                                chestIndex.set(ck, {
                                    items: prev?.items || new Map(),
                                    hasFreeSpace: prev?.hasFreeSpace ?? false,
                                    lastCheckedAt: Date.now(),
                                    unreachableUntil:
                                        Date.now() +
                                        CHEST_UNREACHABLE_COOLDOWN_MS,
                                });
                                continue;
                            }
                        }

                        const win = await openContainerSafely(cBlock, req);
                        if (!win) {
                            const prev = chestIndex.get(ck);
                            chestIndex.set(ck, {
                                items: prev?.items || new Map(),
                                hasFreeSpace: prev?.hasFreeSpace ?? false,
                                lastCheckedAt: Date.now(),
                                unreachableUntil:
                                    Date.now() + CHEST_UNREACHABLE_COOLDOWN_MS,
                            });
                            continue;
                        }

                        if (visitedKeys) visitedKeys.add(ck);

                        let skippedForNoRoom = false;
                        try {
                            const shouldUnload =
                                (priorityItem &&
                                    getFreeRoomForItem(bot, priorityItem, 0) ===
                                        0) ||
                                getEmptySlotCount(bot) < 2;
                            if (shouldUnload) {
                                const depositedFromThisChest =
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
                                const needsTallScaffolds = Boolean(
                                    !skipScaffoldReserve &&
                                        buildCtx?.buildBounds &&
                                        buildCtx.buildBounds.maxY >
                                            origin.y + 3 &&
                                        !findSpareScaffoldItem(
                                            remainingMaterials || {},
                                        ),
                                );
                                const canReserveScaffoldSlot =
                                    needsTallScaffolds &&
                                    (countItemByName(bot, item.name) > 0 ||
                                        getEmptySlotCount(bot) > 1);
                                const reserveSlots = isPriority
                                    ? canReserveScaffoldSlot
                                        ? 1
                                        : 0
                                    : SECONDARY_RESERVE_SLOTS;
                                const room = getFreeRoomForItem(
                                    bot,
                                    item.name,
                                    reserveSlots,
                                );
                                if (room <= 0) {
                                    if (!isPriority || !canReserveScaffoldSlot) {
                                        skippedForNoRoom = true;
                                    }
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
                                }
                            }

                            if (
                                isCurrent(req) &&
                                !skipScaffoldReserve &&
                                typeof win.withdraw === 'function' &&
                                buildCtx?.buildBounds &&
                                buildCtx.buildBounds.maxY > origin.y + 3 &&
                                !findSpareScaffoldItem(remainingMaterials || {})
                            ) {
                                const liveContainerItems =
                                    typeof win.containerItems === 'function'
                                        ? win.containerItems()
                                        : (win.slots || [])
                                              .slice(0, win.inventoryStart || 27)
                                              .filter(Boolean);
                                for (const scName of SCAFFOLD_BLOCKS) {
                                    const cItem = liveContainerItems.find(
                                        (it) =>
                                            it &&
                                            it.name === scName &&
                                            (it.count || 0) > 0,
                                    );
                                    if (!cItem) continue;
                                    const have = countItemByName(bot, scName);
                                    const reserved =
                                        remainingMaterials?.[scName] || 0;
                                    const wantSc = Math.max(
                                        0,
                                        reserved + SPARE_SCAFFOLD_KEEP - have,
                                    );
                                    const roomSc = getFreeRoomForItem(
                                        bot,
                                        scName,
                                        0,
                                    );
                                    const takeSc = Math.min(
                                        cItem.count || 0,
                                        wantSc,
                                        roomSc,
                                    );
                                    if (takeSc <= 0) continue;
                                    try {
                                        await win.withdraw(
                                            cItem.type,
                                            cItem.metadata ?? null,
                                            takeSc,
                                        );
                                        if (!isCurrent(req)) break;
                                        buildCtx.scaffoldChestExhausted = false;
                                        if (
                                            findSpareScaffoldItem(
                                                remainingMaterials || {},
                                            )
                                        ) {
                                            break;
                                        }
                                    } catch {
                                        // Ignore opportunistic scaffold pull error.
                                    }
                                }
                            }

                            // Update chestIndex with exact post-interaction contents & free space.
                            const snap = snapshotContainerContents(win);
                            chestIndex.set(ck, {
                                items: snap.items,
                                hasFreeSpace: snap.hasFreeSpace,
                                lastCheckedAt: Date.now(),
                                unreachableUntil: 0,
                            });
                        } catch {
                            // Ignore partial withdraw error and safely close chest.
                        } finally {
                            safeCloseActiveWindow();
                        }

                        if (skippedForNoRoom) {
                            skippedAnyForNoRoom = true;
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

        function buildRestockRequestMap(
            priorityItem,
            neededCount,
            bandNeeds,
            remainingMaterials,
        ) {
            const requestMap = new Map();
            if (priorityItem) {
                const have = countItemByName(bot, priorityItem);
                const remNeed = remainingMaterials?.[priorityItem] || 0;
                const bandNeed = bandNeeds?.get?.(priorityItem) || 0;
                const targetQty = Math.max(neededCount, bandNeed, remNeed);
                const deficit = Math.max(0, targetQty - have);
                if (deficit > 0) requestMap.set(priorityItem, deficit);
            }
            if (bandNeeds) {
                for (const [mat, qty] of bandNeeds.entries()) {
                    if (mat === priorityItem) continue;
                    const have = countItemByName(bot, mat);
                    const remNeed = remainingMaterials?.[mat] || 0;
                    const deficit = Math.max(0, Math.max(qty, remNeed) - have);
                    if (deficit > 0) requestMap.set(mat, deficit);
                }
            }
            return requestMap;
        }

        async function ensureMaterialAvailable(
            req,
            origin,
            itemName,
            neededCount,
            bandNeeds,
            remainingMaterials,
            requester,
            chestIndex,
            discoveryCache,
            buildCtx = null,
        ) {
            if (!isCurrent(req)) return false;
            if (countItemByName(bot, itemName) >= neededCount) return true;

            // Step 1: Try indexed & unopened chests/barrels first (with bulk remaining pull).
            const visitedThisCheck = new Set();
            const requestMap = buildRestockRequestMap(
                itemName,
                neededCount,
                bandNeeds,
                remainingMaterials,
            );

            await restockFromChests(
                req,
                origin,
                requestMap,
                chestIndex,
                discoveryCache,
                {
                    priorityItem: itemName,
                    bandNeeds,
                    remainingMaterials,
                    visitedKeys: visitedThisCheck,
                    buildCtx,
                },
            );
            if (!isCurrent(req)) return false;
            if (countItemByName(bot, itemName) >= neededCount) return true;

            // Step 1b: Before bothering the player, refresh container discovery and re-check any
            // chests that weren't visited yet in this check (e.g. player refilled or placed a new chest).
            const retryRequestMap = buildRestockRequestMap(
                itemName,
                neededCount,
                bandNeeds,
                remainingMaterials,
            );
            await restockFromChests(
                req,
                origin,
                retryRequestMap,
                chestIndex,
                discoveryCache,
                {
                    priorityItem: itemName,
                    bandNeeds,
                    remainingMaterials,
                    forceRefresh: true,
                    forceRecheck: true,
                    visitedKeys: visitedThisCheck,
                    buildCtx,
                },
            );
            if (!isCurrent(req)) return false;
            if (countItemByName(bot, itemName) >= neededCount) return true;

            // Before waiting idle for player drops or chest refills, descend from high scaffolds/roofs to ground level.
            if (
                buildCtx &&
                bot.entity?.position &&
                bot.entity.position.y > origin.y + 3
            ) {
                await descendForGroundAccess(req, origin.y, buildCtx);
                if (!isCurrent(req)) return false;
                if (countItemByName(bot, itemName) >= neededCount) {
                    return true;
                }
            }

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
            let lastChestRecheckAt = Date.now();
            let currentBackoffMs = chestRecheckIntervalMs;
            let lastApproachedPlayerPos = null;
            const attemptedDrops = new Set();
            const playerTouchedChestKeys = new Set();
            manualRecheckRequested = false;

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

                // Detect event-driven chest changes without blindly walking 100 blocks on a tight timer:
                // 1) `build recheck` command (`manualRecheckRequested`)
                // 2) newly placed unopened chest discovered in loaded chunks
                // 3) visible player walked within 6 blocks of a known chest
                // 4) exponential backoff fallback (30s -> 60s -> 120s -> 180s)
                const now = Date.now();
                const knownContainers = findNearbyContainers(
                    origin,
                    discoveryCache,
                    true,
                );
                let hasUnopenedChest = false;
                for (const cPos of knownContainers) {
                    const ck = posKey(cPos);
                    if (!chestIndex.has(ck)) {
                        hasUnopenedChest = true;
                    }
                    for (const pInfo of Object.values(bot.players || {})) {
                        if (
                            !pInfo ||
                            pInfo.username === bot.username ||
                            !pInfo.entity?.position
                        ) {
                            continue;
                        }
                        if (
                            pInfo.entity.position.distanceTo(
                                cPos.offset(0.5, 0.5, 0.5),
                            ) <= 6
                        ) {
                            playerTouchedChestKeys.add(ck);
                        }
                    }
                }

                const backoffDue =
                    now - lastChestRecheckAt >= currentBackoffMs;
                const shouldRecheckNow =
                    manualRecheckRequested ||
                    hasUnopenedChest ||
                    playerTouchedChestKeys.size > 0 ||
                    backoffDue;

                if (shouldRecheckNow) {
                    const doFullRecheck =
                        manualRecheckRequested || backoffDue;
                    manualRecheckRequested = false;
                    if (playerTouchedChestKeys.size > 0) {
                        for (const ck of playerTouchedChestKeys) {
                            chestIndex.delete(ck);
                        }
                        playerTouchedChestKeys.clear();
                    }
                    if (backoffDue) {
                        currentBackoffMs = Math.min(
                            MAX_CHEST_RECHECK_BACKOFF_MS,
                            Math.max(chestRecheckIntervalMs, currentBackoffMs * 2),
                        );
                    }
                    lastChestRecheckAt = now;

                    const waitRetryMap = buildRestockRequestMap(
                        itemName,
                        neededCount,
                        bandNeeds,
                        remainingMaterials,
                    );
                    await restockFromChests(
                        req,
                        origin,
                        waitRetryMap,
                        chestIndex,
                        discoveryCache,
                        {
                            priorityItem: itemName,
                            bandNeeds,
                            remainingMaterials,
                            forceRefresh: true,
                            forceRecheck: doFullRecheck,
                            ignoreFreshness: doFullRecheck,
                            buildCtx,
                        },
                    );
                    if (!isCurrent(req)) return false;
                    if (countItemByName(bot, itemName) >= neededCount) {
                        state = 'building';
                        bot.chat(`Got ${itemName}! Resuming "${currentName}".`);
                        return true;
                    }
                }

                if (now - lastReminderAt >= reminderIntervalMs) {
                    lastReminderAt = now;
                    attemptedDrops.clear();
                    if (getFreeRoomForItem(bot, itemName, 0) === 0) {
                        bot.chat(
                            `My inventory and nearby chests are full! Free 1 slot or place an empty chest so I can take ${itemName} (or "stop build").`,
                        );
                    } else {
                        bot.chat(
                            `Still waiting for ${itemName} x${neededCount} (use "build recheck" after refilling chests, or "stop build").`,
                        );
                    }
                }

                if (requester) {
                    const player = bot.players?.[requester]?.entity;
                    if (player && player.position) {
                        const dist = player.position.distanceTo(
                            bot.entity.position,
                        );
                        const playerMovedSinceApproach =
                            !lastApproachedPlayerPos ||
                            player.position.distanceTo(
                                lastApproachedPlayerPos,
                            ) >= 4;
                        if (
                            dist > 4 &&
                            dist <= PLAYER_FOLLOW_MAX_RADIUS &&
                            playerMovedSinceApproach
                        ) {
                            const { x, y, z } = player.position;
                            lastApproachedPlayerPos = new Vec3(x, y, z);
                            await gotoSafe(req, new GoalNear(x, y, z, 2));
                        }
                    }
                }

                await sleep(waitPollMs, req, { wakeable: true });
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
                invalidateSyncedLook();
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
                invalidateSyncedLook();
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
            if (allowOpenDoors && typeof bot.activateBlock === 'function') {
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
                            if (Array.isArray(placedScaffolds)) {
                                const idx = placedScaffolds.findIndex(
                                    (p) => posKey(p) === bk,
                                );
                                if (idx !== -1) placedScaffolds.splice(idx, 1);
                                persistScaffoldsList(placedScaffolds);
                            }
                            return true;
                        }
                    }
                }
            }

            // Step 3: Controlled temporary breach of 1-2 blocking schematic blocks inside buildBounds (auto-repaired in Phase 3).
            const esc = buildCtx?.escapeState;
            const bounds = buildCtx?.buildBounds || null;
            if (!esc || !bounds || esc.breachCount >= MAX_ESCAPE_BREACHES) {
                return false;
            }
            const canBreachPos = (p) => {
                const k = posKey(p);
                if (k === targetKey) return false;
                if (
                    isOutsideHorizontalBounds(p.x, p.z, bounds) ||
                    p.y < bounds.minY ||
                    p.y > bounds.maxY
                ) {
                    return false;
                }
                if (!buildCtx?.entryByPosKey?.has(k)) return false;
                if (esc.inRepairPhase && esc.phase3BreachedKeys.has(k)) {
                    return false;
                }
                const blk = bot.blockAt(p);
                if (isProtectedWorldContainer(blk, p)) return false;
                return isSafeEscapeBreakable(blk);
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
            origin = null,
            buildCtx = null,
        ) {
            const levels = targetFeetY - columnBase.y;
            if (levels <= 0) return true;

            if (!findSpareScaffoldItem(reservedMaterials) && buildCtx) {
                await tryWithdrawScaffoldFromChests(
                    req,
                    origin || columnBase,
                    reservedMaterials,
                    buildCtx,
                );
                if (!isCurrent(req)) return false;
            }
            if (!findSpareScaffoldItem(reservedMaterials)) return false;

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

                        const placedOk = await withAutoEatPaused(
                            req,
                            async () => {
                                await bot.equip(item, 'hand');
                                if (!isCurrent(req)) return false;
                                if (typeof bot.lookAt === 'function') {
                                    invalidateSyncedLook();
                                    await bot.lookAt(
                                        refPos.offset(0.5, 1, 0.5),
                                        true,
                                    );
                                    if (!isCurrent(req)) return false;
                                }

                                let okThisAttempt = false;
                                let maxJumpY = bot.entity.position.y;
                                let cleared = false;
                                try {
                                    if (
                                        typeof bot.setControlState ===
                                        'function'
                                    ) {
                                        bot.setControlState('jump', true);
                                    }
                                    cleared = await waitUntilCondition(
                                        req,
                                        () => {
                                            if (
                                                bot.entity.position.y > maxJumpY
                                            ) {
                                                maxJumpY =
                                                    bot.entity.position.y;
                                            }
                                            return (
                                                bot.entity.position.y >=
                                                targetPos.y +
                                                    SCAFFOLD_CLEARANCE_Y
                                            );
                                        },
                                        jumpApexTimeoutMs,
                                    );
                                    if (!isCurrent(req)) {
                                        return {
                                            ok: false,
                                            cleared,
                                            maxJumpY,
                                        };
                                    }
                                    if (cleared) {
                                        if (
                                            !bot.heldItem ||
                                            bot.heldItem.name !== item.name
                                        ) {
                                            const fresh = findItemByName(
                                                bot,
                                                item.name,
                                            );
                                            if (!fresh) {
                                                return {
                                                    ok: false,
                                                    cleared,
                                                    maxJumpY,
                                                };
                                            }
                                            await bot.equip(fresh, 'hand');
                                            if (!isCurrent(req)) {
                                                return {
                                                    ok: false,
                                                    cleared,
                                                    maxJumpY,
                                                };
                                            }
                                        }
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
                                    if (
                                        isSolidReference(bot.blockAt(targetPos))
                                    ) {
                                        okThisAttempt = true;
                                    }
                                } finally {
                                    if (
                                        typeof bot.setControlState ===
                                        'function'
                                    ) {
                                        bot.setControlState('jump', false);
                                    }
                                }
                                return {
                                    ok: okThisAttempt,
                                    cleared,
                                    maxJumpY,
                                };
                            },
                        );
                        if (!isCurrent(req) || !placedOk) return false;

                        if (placedOk.ok) {
                            const k = posKey(targetPos);
                            if (!scaffoldSet.has(k)) {
                                scaffoldSet.add(k);
                                placedScaffolds.push(targetPos);
                                persistScaffoldsList(placedScaffolds);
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
                            !placedOk.cleared &&
                            placedOk.maxJumpY - targetPos.y <
                                CEILING_HIT_MIN_RISE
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
                        origin,
                        buildCtx,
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

        function removeTrackedScaffold(pos, placedScaffolds, scaffoldSet) {
            const k = posKey(pos);
            if (scaffoldSet) scaffoldSet.delete(k);
            if (Array.isArray(placedScaffolds)) {
                const idx = placedScaffolds.findIndex((p) => posKey(p) === k);
                if (idx !== -1) {
                    placedScaffolds.splice(idx, 1);
                    persistScaffoldsList(placedScaffolds);
                }
            }
        }

        async function digBlockInPlace(req, pos) {
            if (!isCurrent(req)) return false;
            const block = bot.blockAt(pos);
            if (!block || isAirOrLiquid(block)) return true;
            if (block.diggable === false || isProtectedWorldContainer(block, pos)) {
                return false;
            }
            const canDig =
                typeof bot.canDigBlock === 'function'
                    ? bot.canDigBlock(block) && isWithinReach(bot, pos, 4.5)
                    : isWithinReach(bot, pos, 4.5);
            if (!canDig) return false;

            const toolChoice = pickToolForBlock(bot, block);
            if (toolChoice?.missingRequired) return false;

            stopMovementBeforeAction();
            if (toolChoice?.item && typeof bot.equip === 'function') {
                await bot.equip(toolChoice.item, 'hand').catch(() => {});
                if (!isCurrent(req)) return false;
            }
            if (typeof bot.lookAt === 'function') {
                invalidateSyncedLook();
                await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true);
                if (!isCurrent(req)) return false;
            }
            try {
                await bot.dig(block, 'ignore');
            } catch {
                return false;
            }
            if (!isCurrent(req)) return false;
            const after = bot.blockAt(pos);
            return !after || isAirOrLiquid(after);
        }

        async function trimAdjacentHigherScaffolds(
            req,
            feetPos,
            placedScaffolds,
            scaffoldSet,
        ) {
            if (!Array.isArray(placedScaffolds) || placedScaffolds.length === 0) {
                return;
            }
            const candidates = placedScaffolds
                .filter(
                    (sc) =>
                        Math.abs(sc.x - feetPos.x) <= 1 &&
                        Math.abs(sc.z - feetPos.z) <= 1 &&
                        !(sc.x === feetPos.x && sc.z === feetPos.z) &&
                        sc.y >= feetPos.y - 1,
                )
                .sort((a, b) => b.y - a.y);

            for (const sc of candidates) {
                if (!isCurrent(req)) return;
                const live = bot.blockAt(sc);
                if (!live || isAirOrLiquid(live)) {
                    removeTrackedScaffold(sc, placedScaffolds, scaffoldSet);
                    continue;
                }
                if (await digBlockInPlace(req, sc)) {
                    removeTrackedScaffold(sc, placedScaffolds, scaffoldSet);
                }
            }
        }

        function hasSafeLandingBelowBlock(underPos, targetY, maxDrop = 3) {
            if (underPos.y + 1 - targetY <= maxDrop) return true;
            for (let dy = 1; dy <= maxDrop; dy++) {
                if (isSolidReference(bot.blockAt(underPos.offset(0, -dy, 0)))) {
                    return true;
                }
            }
            return false;
        }

        async function collectNearbyScaffoldDrops(req) {
            if (!isCurrent(req) || !bot.entity?.position) return;
            const hasRoom =
                getEmptySlotCount(bot) > 0 ||
                SCAFFOLD_BLOCKS.some(
                    (sc) => getFreeRoomForItem(bot, sc, 0) > 0,
                );
            if (!hasRoom) return;

            const visited = new Set();
            for (let i = 0; i < 3 && isCurrent(req); i++) {
                const botPos = bot.entity?.position;
                if (!botPos) break;
                const drops = Object.values(bot.entities || {})
                    .filter(
                        (e) =>
                            isDroppedItemEntity(e) &&
                            e.isValid !== false &&
                            !visited.has(e.id) &&
                            e.position.distanceTo(botPos) <= 5,
                    )
                    .sort(
                        (a, b) =>
                            a.position.distanceTo(botPos) -
                            b.position.distanceTo(botPos),
                    );
                if (drops.length === 0) break;
                const drop = drops[0];
                visited.add(drop.id);
                await gotoSafe(
                    req,
                    new GoalNear(
                        drop.position.x,
                        drop.position.y,
                        drop.position.z,
                        0,
                    ),
                    { timeoutMs: 2500, stuckTimeoutMs: 1200 },
                );
            }
        }

        async function descendForGroundAccess(req, targetY, buildCtx) {
            if (!isCurrent(req) || !bot.entity?.position) return false;
            const SAFE_DROP = 3;
            if (bot.entity.position.y <= targetY + SAFE_DROP) return true;

            const {
                placedScaffolds = null,
                scaffoldSet = null,
                occupiedKeys = null,
                remainingMaterials = null,
                buildBounds = null,
            } = buildCtx || {};

            const prevState = state;
            state = 'scaffolding';
            let lastStepBracket = null;

            const cleanupLastBracketIfSafe = async (excludeKey = null) => {
                if (!lastStepBracket) return;
                const bk = posKey(lastStepBracket);
                if (bk === excludeKey) return;
                if (await digBlockInPlace(req, lastStepBracket)) {
                    removeTrackedScaffold(
                        lastStepBracket,
                        placedScaffolds,
                        scaffoldSet,
                    );
                    lastStepBracket = null;
                }
            };

            try {
                const neighborDirs = [
                    [1, 0, true],
                    [-1, 0, true],
                    [0, 1, true],
                    [0, -1, true],
                    [1, 1, false],
                    [1, -1, false],
                    [-1, 1, false],
                    [-1, -1, false],
                ];

                for (let step = 0; step < 96 && isCurrent(req); step++) {
                    if (bot.entity.onGround === false) {
                        await waitUntilCondition(
                            req,
                            () => bot.entity.onGround !== false,
                            landingTimeoutMs,
                        );
                        if (!isCurrent(req)) return false;
                    }
                    const curPos = bot.entity?.position;
                    if (!curPos) return false;
                    const botFeet = new Vec3(
                        Math.floor(curPos.x),
                        Math.floor(curPos.y + 0.05),
                        Math.floor(curPos.z),
                    );
                    const underPos = botFeet.offset(0, -1, 0);
                    const underKey = posKey(underPos);

                    if (curPos.y <= targetY + SAFE_DROP) {
                        await cleanupLastBracketIfSafe(underKey);
                        if (!isCurrent(req)) return false;
                        await collectNearbyScaffoldDrops(req);
                        return true;
                    }

                    // Branch A: Dig straight down our own tracked scaffold pillar when landing below is safe.
                    if (
                        scaffoldSet?.has(underKey) &&
                        isSolidReference(bot.blockAt(underPos)) &&
                        hasSafeLandingBelowBlock(underPos, targetY, SAFE_DROP)
                    ) {
                        await trimAdjacentHigherScaffolds(
                            req,
                            botFeet,
                            placedScaffolds,
                            scaffoldSet,
                        );
                        if (!isCurrent(req)) return false;
                        await cleanupLastBracketIfSafe(underKey);
                        if (!isCurrent(req)) return false;

                        await centerOnColumn(req, botFeet);
                        if (!isCurrent(req)) return false;

                        const beforeY = bot.entity.position.y;
                        const dug = await digBlockInPlace(req, underPos);
                        if (!isCurrent(req)) return false;
                        if (dug) {
                            removeTrackedScaffold(
                                underPos,
                                placedScaffolds,
                                scaffoldSet,
                            );
                            await waitUntilCondition(
                                req,
                                () =>
                                    Boolean(bot.entity?.position) &&
                                    bot.entity.position.y <= underPos.y + 0.1 &&
                                    bot.entity.onGround !== false,
                                landingTimeoutMs,
                            );
                            if (!isCurrent(req)) return false;
                            if (
                                bot.entity?.position &&
                                bot.entity.position.y < beforeY - 0.3
                            ) {
                                continue;
                            }
                        }
                    }

                    // Branch B: Standing on a schematic/world block — walk onto a nearby tracked scaffold pillar top.
                    if (
                        !scaffoldSet?.has(underKey) &&
                        Array.isArray(placedScaffolds) &&
                        placedScaffolds.length > 0
                    ) {
                        const pillarTops = [];
                        for (const sc of placedScaffolds) {
                            if (!isSolidReference(bot.blockAt(sc))) continue;
                            const standPos = sc.offset(0, 1, 0);
                            if (
                                standPos.x === botFeet.x &&
                                standPos.z === botFeet.z
                            ) {
                                continue;
                            }
                            if (
                                standPos.y > botFeet.y + 1 ||
                                standPos.y < botFeet.y - SAFE_DROP
                            ) {
                                continue;
                            }
                            if (!hasClearHeadroom(standPos, 2)) continue;
                            const horiz = Math.hypot(
                                standPos.x - botFeet.x,
                                standPos.z - botFeet.z,
                            );
                            pillarTops.push({ sc, standPos, horiz });
                        }
                        pillarTops.sort(
                            (a, b) =>
                                a.horiz - b.horiz ||
                                b.standPos.y - a.standPos.y,
                        );

                        let movedToPillar = false;
                        for (const { sc, standPos } of pillarTops.slice(0, 3)) {
                            await gotoSafe(
                                req,
                                new GoalBlock(
                                    standPos.x,
                                    standPos.y,
                                    standPos.z,
                                ),
                                { timeoutMs: 3500, stuckTimeoutMs: 1500 },
                            );
                            if (!isCurrent(req)) return false;
                            const p = bot.entity?.position;
                            if (
                                p &&
                                Math.floor(p.x) === standPos.x &&
                                Math.floor(p.z) === standPos.z &&
                                Math.abs(p.y - standPos.y) <= 0.6
                            ) {
                                await cleanupLastBracketIfSafe(posKey(sc));
                                movedToPillar = true;
                                break;
                            }
                        }
                        if (movedToPillar) continue;
                    }

                    // Branch C: Step down onto an existing safe adjacent ledge (1..3 blocks lower, 0 fall damage).
                    const ledgeCandidates = [];
                    for (const [dx, dz, isCardinal] of neighborDirs) {
                        const nx = botFeet.x + dx;
                        const nz = botFeet.z + dz;
                        for (let drop = 1; drop <= SAFE_DROP; drop++) {
                            const standY = botFeet.y - drop;
                            const floorPos = new Vec3(nx, standY - 1, nz);
                            if (!isSolidReference(bot.blockAt(floorPos))) {
                                continue;
                            }
                            let shaftClear = true;
                            for (let y = standY; y <= botFeet.y + 1; y++) {
                                const b = bot.blockAt(new Vec3(nx, y, nz));
                                if (b && !isAirOrLiquid(b)) {
                                    shaftClear = false;
                                    break;
                                }
                            }
                            if (!shaftClear) continue;
                            ledgeCandidates.push({
                                nx,
                                nz,
                                standY,
                                floorPos,
                                drop,
                                isScaffold: Boolean(
                                    scaffoldSet?.has(posKey(floorPos)),
                                ),
                                outside: isOutsideHorizontalBounds(
                                    nx,
                                    nz,
                                    buildBounds,
                                ),
                                isCardinal,
                            });
                            break;
                        }
                    }
                    ledgeCandidates.sort((a, b) => {
                        if (a.isScaffold !== b.isScaffold) {
                            return a.isScaffold ? -1 : 1;
                        }
                        if (a.outside !== b.outside) return a.outside ? -1 : 1;
                        if (a.isCardinal !== b.isCardinal) {
                            return a.isCardinal ? -1 : 1;
                        }
                        return b.drop - a.drop;
                    });

                    let steppedLedge = false;
                    for (const cand of ledgeCandidates.slice(0, 3)) {
                        const beforeY = bot.entity.position.y;
                        await gotoSafe(
                            req,
                            new GoalBlock(cand.nx, cand.standY, cand.nz),
                            { timeoutMs: 3500, stuckTimeoutMs: 1500 },
                        );
                        if (!isCurrent(req)) return false;
                        if (
                            bot.entity?.position &&
                            bot.entity.position.y < beforeY - 0.5
                        ) {
                            await cleanupLastBracketIfSafe(
                                posKey(cand.floorPos),
                            );
                            steppedLedge = true;
                            break;
                        }
                    }
                    if (steppedLedge) continue;

                    // Branch D: Sheer cliff — place a temporary side-step scaffold bracket 1..2 blocks down & step onto it.
                    let scItem = findSpareScaffoldItem(
                        remainingMaterials || {},
                    );
                    if (!scItem) {
                        for (const scName of SCAFFOLD_BLOCKS) {
                            const found = findItemByName(bot, scName);
                            if (found) {
                                scItem = found;
                                break;
                            }
                        }
                    }
                    if (scItem) {
                        const bracketCandidates = [];
                        for (const stepDrop of [2, 1]) {
                            const standY = botFeet.y - stepDrop;
                            const placeY = standY - 1;
                            for (const [dx, dz, isCardinal] of neighborDirs) {
                                const nx = botFeet.x + dx;
                                const nz = botFeet.z + dz;
                                const placePos = new Vec3(nx, placeY, nz);
                                const pk = posKey(placePos);
                                if (occupiedKeys?.has(pk)) continue;
                                const live = bot.blockAt(placePos);
                                if (live && !isAirOrLiquid(live)) continue;

                                let shaftClear = true;
                                for (let y = standY; y <= botFeet.y + 1; y++) {
                                    const b = bot.blockAt(new Vec3(nx, y, nz));
                                    if (b && !isAirOrLiquid(b)) {
                                        shaftClear = false;
                                        break;
                                    }
                                }
                                if (!shaftClear) continue;

                                const placement =
                                    choosePlacementForSchematicBlock(
                                        bot,
                                        placePos,
                                        { name: scItem.name, props: {} },
                                    );
                                if (
                                    !placement ||
                                    !isPlacementWithinReach(
                                        bot,
                                        placePos,
                                        placement,
                                    )
                                ) {
                                    continue;
                                }
                                bracketCandidates.push({
                                    placePos,
                                    pk,
                                    standY,
                                    stepDrop,
                                    placement,
                                    outside: isOutsideHorizontalBounds(
                                        nx,
                                        nz,
                                        buildBounds,
                                    ),
                                    isCardinal,
                                });
                            }
                        }
                        bracketCandidates.sort((a, b) => {
                            if (a.outside !== b.outside) {
                                return a.outside ? -1 : 1;
                            }
                            if (a.isCardinal !== b.isCardinal) {
                                return a.isCardinal ? -1 : 1;
                            }
                            return b.stepDrop - a.stepDrop;
                        });

                        let steppedBracket = false;
                        for (const cand of bracketCandidates.slice(0, 3)) {
                            const res = await placeSinglePass(
                                req,
                                cand.placePos,
                                { name: scItem.name, props: {} },
                                cand.placement,
                                scItem.name,
                            );
                            if (!isCurrent(req)) return false;
                            if (
                                res.status !== 'placed' ||
                                !isSolidReference(bot.blockAt(cand.placePos))
                            ) {
                                continue;
                            }
                            if (scaffoldSet && !scaffoldSet.has(cand.pk)) {
                                scaffoldSet.add(cand.pk);
                                if (Array.isArray(placedScaffolds)) {
                                    placedScaffolds.push(cand.placePos);
                                    persistScaffoldsList(placedScaffolds);
                                }
                            }

                            const beforeY = bot.entity.position.y;
                            await gotoSafe(
                                req,
                                new GoalBlock(
                                    cand.placePos.x,
                                    cand.standY,
                                    cand.placePos.z,
                                ),
                                { timeoutMs: 3500, stuckTimeoutMs: 1500 },
                            );
                            if (!isCurrent(req)) return false;
                            if (
                                bot.entity?.position &&
                                bot.entity.position.y < beforeY - 0.5
                            ) {
                                await cleanupLastBracketIfSafe(cand.pk);
                                lastStepBracket = cand.placePos;
                                steppedBracket = true;
                                break;
                            }
                        }
                        if (steppedBracket) continue;
                    }

                    // Branch E: Enclosed horizontally up high — attempt controlled escape breach.
                    if (buildCtx) {
                        const escaped = await tryEscapeEnclosure(
                            req,
                            new Vec3(botFeet.x, targetY, botFeet.z),
                            buildCtx,
                            placedScaffolds,
                            scaffoldSet,
                        );
                        if (!isCurrent(req)) return false;
                        if (escaped) continue;
                    }

                    break;
                }

                const finalY = bot.entity?.position?.y;
                if (
                    Number.isFinite(finalY) &&
                    finalY <= targetY + SAFE_DROP + 1
                ) {
                    const feetNow = bot.entity.position.floored();
                    await cleanupLastBracketIfSafe(
                        posKey(feetNow.offset(0, -1, 0)),
                    );
                    if (!isCurrent(req)) return false;
                    await collectNearbyScaffoldDrops(req);
                    return true;
                }
                return false;
            } finally {
                if (isCurrent(req)) state = prevState;
            }
        }

        async function dismantleScaffolds(req, placedScaffolds) {
            if (!placedScaffolds || placedScaffolds.length === 0) return;
            for (let i = placedScaffolds.length - 1; i >= 0; i--) {
                if (!isCurrent(req)) return;
                const pos = placedScaffolds[i];
                const b = bot.blockAt(pos);
                if (
                    !b ||
                    isAirOrLiquid(b) ||
                    isProtectedWorldContainer(b, pos)
                ) {
                    placedScaffolds.splice(i, 1);
                    persistScaffoldsList(placedScaffolds);
                    continue;
                }
                const dug = await digBlockSafe(req, pos).catch(() => false);
                if (!isCurrent(req)) return;
                const after = bot.blockAt(pos);
                if (dug || !after || isAirOrLiquid(after)) {
                    placedScaffolds.splice(i, 1);
                    persistScaffoldsList(placedScaffolds);
                }
            }
        }

        async function placeSinglePass(
            req,
            pos,
            entry,
            placement,
            itemName,
            halfOverride = undefined,
        ) {
            return withAutoEatPaused(req, async () => {
                let item = findItemByName(bot, itemName);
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

                    const targetCenter = getPlacementClickPoint(
                        placement,
                        half,
                    );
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

                    // Re-verify held item right before sending block_place in case slot sync changed hand.
                    if (!bot.heldItem || bot.heldItem.name !== itemName) {
                        item = findItemByName(bot, itemName);
                        if (!item) return { status: 'out_of_items' };
                        await bot.equip(item, 'hand');
                        if (!isCurrent(req)) return { status: 'cancelled' };
                    }

                    if (typeof bot._placeBlockWithOptions === 'function') {
                        const opts = { forceLook: 'ignore', swingArm: 'right' };
                        if (half) opts.half = half;
                        if (placement.delta) opts.delta = placement.delta;
                        await bot._placeBlockWithOptions(
                            placement.refBlock,
                            placement.face,
                            opts,
                        );
                    } else {
                        await bot.placeBlock(
                            placement.refBlock,
                            placement.face,
                        );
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
            });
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
            let scaffoldItem = findSpareScaffoldItem(reservedMaterials);
            if (!scaffoldItem && buildCtx) {
                scaffoldItem = await tryWithdrawScaffoldFromChests(
                    req,
                    origin,
                    reservedMaterials,
                    buildCtx,
                );
                if (!isCurrent(req)) return false;
            }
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
                        persistScaffoldsList(placedScaffolds);
                    }
                    return true;
                }
            }
            return false;
        }

        async function ensureChunkLoadedForPos(req, pos) {
            if (!isCurrent(req)) return false;
            if (bot.blockAt(pos) !== null) return true;
            await gotoSafe(req, new GoalNear(pos.x, pos.y, pos.z, 4));
            if (!isCurrent(req)) return false;
            return bot.blockAt(pos) !== null;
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
            const incrementalClicks = getIncrementalTargetClicks(entry);
            let lastSkipReason = 'placement_failed';

            for (let attempt = 0; attempt < MAX_PLACE_ATTEMPTS; attempt++) {
                if (!isCurrent(req)) return { status: 'cancelled' };

                if (!(await ensureChunkLoadedForPos(req, pos))) {
                    if (!isCurrent(req)) return { status: 'cancelled' };
                    return { status: 'skipped', reason: 'unloaded_chunk' };
                }

                const currentLive = bot.blockAt(pos);
                if (currentLive && !isAirOrLiquid(currentLive)) {
                    if (isBlockMatchingSchematic(currentLive, entry)) {
                        return { status: 'placed' };
                    }
                    if (isProtectedWorldContainer(currentLive, pos)) {
                        return {
                            status: 'skipped',
                            reason: 'protected_container',
                        };
                    }
                    if (currentLive.diggable === false) {
                        return {
                            status: 'skipped',
                            reason: 'unbreakable_obstruction',
                        };
                    }
                    // If same block only differs by `open` state on a toggleable door/trapdoor/gate, toggle in place!
                    if (
                        currentLive.name === entry.name &&
                        isHandToggleableOpenBlock(entry.name) &&
                        entry.props?.open !== undefined &&
                        typeof bot.activateBlock === 'function'
                    ) {
                        const withoutOpen = {
                            ...entry,
                            props: { ...entry.props, open: undefined },
                        };
                        if (isBlockMatchingSchematic(currentLive, withoutOpen)) {
                            try {
                                await bot.activateBlock(currentLive);
                            } catch {
                                // Fall through to dig & replace if activateBlock failed.
                            }
                            if (!isCurrent(req)) return { status: 'cancelled' };
                            if (
                                isBlockMatchingSchematic(
                                    bot.blockAt(pos),
                                    entry,
                                )
                            ) {
                                return { status: 'placed' };
                            }
                        }
                    }

                    const dug = await digBlockSafe(req, pos);
                    if (!isCurrent(req)) return { status: 'cancelled' };
                    if (!dug) {
                        lastSkipReason = 'obstruction_dig_failed';
                        continue;
                    }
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
                if (!reachable) {
                    lastSkipReason = 'unreachable';
                    continue;
                }

                const steppedOff = await stepOffTargetIfNeeded(
                    req,
                    pos,
                    buildCtx?.buildBounds || null,
                );
                if (!isCurrent(req)) return { status: 'cancelled' };
                if (!steppedOff) {
                    lastSkipReason = 'self_overlap';
                    continue;
                }

                let blockers = findBlockingEntitiesAtBlock(bot, pos);
                if (blockers.length > 0) {
                    const playerBlocker = blockers.find(
                        (e) => e.type === 'player' || Boolean(e.username),
                    );
                    const now = Date.now();
                    if (
                        playerBlocker &&
                        now - lastEntityWarnAt >= ENTITY_WARN_COOLDOWN_MS
                    ) {
                        lastEntityWarnAt = now;
                        bot.chat(
                            `Please step aside from (${pos.x}, ${pos.y}, ${pos.z}) so I can place ${entry.name}.`,
                        );
                    }
                    if (entityClearTimeoutMs > 0) {
                        await waitUntilCondition(
                            req,
                            () =>
                                findBlockingEntitiesAtBlock(bot, pos).length ===
                                0,
                            entityClearTimeoutMs,
                        );
                        if (!isCurrent(req)) return { status: 'cancelled' };
                        blockers = findBlockingEntitiesAtBlock(bot, pos);
                    }
                    if (blockers.length > 0) {
                        lastSkipReason = 'entity_blocked';
                        continue;
                    }
                }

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
                if (firstRes.status !== 'placed') {
                    lastSkipReason = 'placement_failed';
                    continue;
                }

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
                        if (secondRes.status !== 'placed') {
                            lastSkipReason = 'placement_failed';
                            continue;
                        }
                    }
                } else if (incrementalClicks > 1) {
                    for (let c = 1; c < incrementalClicks; c++) {
                        const live = bot.blockAt(pos);
                        if (!live || live.name !== entry.name) break;
                        const extraRes = await placeSinglePass(
                            req,
                            pos,
                            entry,
                            {
                                refBlock: live,
                                face: new Vec3(0, 1, 0),
                                half: undefined,
                                lookYaw: placement.lookYaw,
                            },
                            entry.itemName,
                        );
                        if (
                            extraRes.status === 'cancelled' ||
                            extraRes.status === 'out_of_items'
                        ) {
                            return extraRes;
                        }
                        if (extraRes.status !== 'placed') break;
                    }
                }

                let after = bot.blockAt(pos);
                if (
                    after &&
                    after.name === entry.name &&
                    isHandToggleableOpenBlock(entry.name) &&
                    entry.props?.open !== undefined &&
                    typeof bot.activateBlock === 'function'
                ) {
                    const liveOpen = getBlockProperties(after).open;
                    if (
                        liveOpen !== undefined &&
                        String(liveOpen).toLowerCase() !==
                            String(entry.props.open).toLowerCase()
                    ) {
                        try {
                            await bot.activateBlock(after);
                        } catch {
                            // Ignore activateBlock error; verification check below handles mismatch.
                        }
                        if (!isCurrent(req)) return { status: 'cancelled' };
                        after = bot.blockAt(pos);
                    }
                }

                if (isBlockMatchingSchematic(after, entry)) {
                    return { status: 'placed' };
                }
                lastSkipReason = 'property_mismatch';
                // Otherwise (still air OR wrong facing/half/type/axis): loop will dig & retry!
            }

            return { status: 'skipped', reason: lastSkipReason };
        }

        function stop(announce = true, customMessage = null) {
            if (!active) {
                if (announce) bot.chat('No schematic build is currently running.');
                return;
            }

            const stoppedName = currentName;
            const stoppedPlaced = progressPlaced;
            const stoppedTotal = progressTotal;
            request++;
            active = false;
            state = 'idle';
            currentName = null;
            wakeWaitSleep = null;
            manualRecheckRequested = false;
            invalidateSyncedLook();
            if (
                autoEatPausedByBuilder &&
                typeof bot.autoEat?.enableAuto === 'function'
            ) {
                autoEatPausedByBuilder = false;
                try {
                    bot.autoEat.enableAuto();
                } catch {
                    // Ignore mock autoEat errors.
                }
            }
            flushCancelCallbacks();
            safeReleaseControls();
            safeCloseActiveWindow();
            if (typeof bot.stopDigging === 'function') bot.stopDigging();
            if (typeof bot.pathfinder?.setGoal === 'function') {
                bot.pathfinder.setGoal(null);
            }
            restoreMovements();

            if (customMessage) {
                bot.chat(customMessage);
            } else if (announce) {
                bot.chat(
                    `Stopped building "${stoppedName}" (${stoppedPlaced}/${stoppedTotal} placed). Use "build resume" to continue.`,
                );
            }
        }

        if (typeof bot.on === 'function') {
            bot.on('death', () => {
                if (!active) return;
                const diedName = currentName;
                stop(
                    false,
                    `Died while building "${diedName}" (${progressPlaced}/${progressTotal} placed). Progress and scaffolds saved — use "build resume" to continue.`,
                );
            });
            bot.on('end', () => {
                if (!active) return;
                stop(false);
            });
        }

        function resolveOriginAndDirection(
            username,
            explicitCoords = null,
            explicitDirection = null,
        ) {
            if (explicitCoords) {
                const origin = new Vec3(
                    Math.floor(explicitCoords.x),
                    Math.floor(explicitCoords.y),
                    Math.floor(explicitCoords.z),
                );
                const direction = normalizeDirection(
                    explicitDirection || 'north',
                );
                if (!direction) {
                    bot.chat(
                        'Invalid direction. Use north, south, east, or west.',
                    );
                    return null;
                }
                return { origin, direction };
            }

            const player = bot.players?.[username]?.entity;
            if (!player || !player.position) {
                bot.chat(`I cannot see ${username} right now.`);
                return null;
            }
            const origin = player.position.floored();
            const direction = explicitDirection
                ? normalizeDirection(explicitDirection)
                : yawToDirection(player.yaw);
            if (!direction) {
                bot.chat(
                    'Invalid direction. Use north, south, east, or west.',
                );
                return null;
            }
            return { origin, direction };
        }

        async function approachBuildSite(req, origin, size) {
            if (!isCurrent(req) || !bot.entity?.position) return;
            const minX = origin.x;
            const maxX = origin.x + Math.max(0, size.x - 1);
            const minZ = origin.z;
            const maxZ = origin.z + Math.max(0, size.z - 1);

            for (let hop = 0; hop < MAX_SITE_APPROACH_HOPS; hop++) {
                if (!isCurrent(req) || !bot.entity?.position) return;
                const cur = bot.entity.position;
                const clampedX = Math.max(minX, Math.min(maxX, cur.x));
                const clampedZ = Math.max(minZ, Math.min(maxZ, cur.z));
                const dx = clampedX - cur.x;
                const dz = clampedZ - cur.z;
                const dist = Math.hypot(dx, dz);
                if (dist <= SITE_APPROACH_TRIGGER_DISTANCE) return;

                state = 'approaching';
                const step = Math.min(dist, SITE_APPROACH_HOP_DISTANCE);
                const hx = Math.round(cur.x + (dx / dist) * step);
                const hz = Math.round(cur.z + (dz / dist) * step);
                const nav = await gotoSafe(
                    req,
                    new GoalNear(hx, origin.y, hz, 4),
                );
                if (!isCurrent(req)) return;
                if (!nav.ok) return;
            }
        }

        function inspectBuildSite(
            rotated,
            origin,
            entryByPosKey,
            unsupportedByPosKey = null,
        ) {
            let alreadyMatching = 0;
            let blocksToClear = 0;
            let unbreakableBlocks = 0;
            let unloadedCount = 0;
            const protectedContainers = [];

            for (let ly = rotated.size.y - 1; ly >= 0; ly--) {
                for (let lx = 0; lx < rotated.size.x; lx++) {
                    for (let lz = 0; lz < rotated.size.z; lz++) {
                        const pos = origin.offset(lx, ly, lz);
                        const live = bot.blockAt(pos);
                        if (!live) {
                            unloadedCount++;
                            continue;
                        }
                        if (isAirOrLiquid(live)) continue;
                        const pk = posKey(pos);
                        const expected = entryByPosKey.get(pk);
                        if (
                            expected &&
                            isBlockMatchingSchematic(live, expected)
                        ) {
                            alreadyMatching++;
                            continue;
                        }
                        const unsup = unsupportedByPosKey?.get(pk);
                        if (unsup && live.name === unsup.name) {
                            continue;
                        }
                        if (isProtectedWorldContainer(live, pos)) {
                            protectedContainers.push({
                                pos,
                                name: live.name,
                            });
                            continue;
                        }
                        if (live.diggable === false) {
                            unbreakableBlocks++;
                            continue;
                        }
                        blocksToClear++;
                    }
                }
            }

            return {
                alreadyMatching,
                blocksToClear,
                unbreakableBlocks,
                unloadedCount,
                protectedContainers,
            };
        }

        async function preview(
            username,
            ref,
            explicitCoords = null,
            explicitDirection = null,
        ) {
            const resolved = resolveOriginAndDirection(
                username,
                explicitCoords,
                explicitDirection,
            );
            if (!resolved) return null;
            const { origin, direction } = resolved;

            let loaded;
            try {
                loaded = await loadSchematicReference(ref, {
                    schematicsDir,
                    fetchImpl,
                });
            } catch (error) {
                bot.chat(`Could not load schematic: ${error.message}`);
                return null;
            }

            const rotated = rotateSchematic(loaded, direction);
            const support = partitionSupportedSchematicBlocks(
                rotated.blocks,
                bot.registry,
            );
            const worldEntries = support.supported.map((b) => ({
                ...b,
                worldPos: origin.offset(b.x, b.y, b.z),
            }));
            const unsupportedByPosKey = new Map(
                support.unsupported.map((b) => [
                    posKey(origin.offset(b.x, b.y, b.z)),
                    b,
                ]),
            );
            const entryByPosKey = new Map(
                worldEntries.map((e) => [posKey(e.worldPos), e]),
            );
            const site = inspectBuildSite(
                rotated,
                origin,
                entryByPosKey,
                unsupportedByPosKey,
            );

            const maxX = origin.x + Math.max(0, rotated.size.x - 1);
            const maxY = origin.y + Math.max(0, rotated.size.y - 1);
            const maxZ = origin.z + Math.max(0, rotated.size.z - 1);
            bot.chat(
                `Preview "${rotated.name}" facing ${direction}: (${origin.x}, ${origin.y}, ${origin.z}) -> (${maxX}, ${maxY}, ${maxZ}) [${rotated.size.x}x${rotated.size.y}x${rotated.size.z}].`,
            );

            const statusParts = [
                `${support.supported.length} placeable (${site.alreadyMatching} already match)`,
                `${site.blocksToClear} to clear`,
            ];
            if (site.protectedContainers.length > 0) {
                statusParts.push(
                    `${site.protectedContainers.length} protected container(s) preserved`,
                );
            }
            if (support.unsupported.length > 0) {
                statusParts.push(
                    `${support.unsupported.length} unsupported skipped`,
                );
            }
            if (site.unloadedCount > 0) {
                statusParts.push(`${site.unloadedCount} unloaded`);
            }
            const needsConfirm =
                Number.isFinite(maxAutoClearBlocks) &&
                maxAutoClearBlocks >= 0 &&
                site.blocksToClear > maxAutoClearBlocks;
            bot.chat(
                `Site check: ${statusParts.join(', ')}.${needsConfirm ? ` Requires "build confirm" (limit ${maxAutoClearBlocks}).` : ''}`,
            );

            const neededMaterials = {};
            for (const e of worldEntries) {
                if (isBlockMatchingSchematic(bot.blockAt(e.worldPos), e)) {
                    continue;
                }
                neededMaterials[e.itemName] =
                    (neededMaterials[e.itemName] || 0) + e.itemCount;
            }
            const matParts = formatMaterialsSummary(neededMaterials, 16);
            if (matParts.length > 0) {
                sendWrappedChat(bot, 'Materials needed:', matParts);
            }
            if (support.unsupported.length > 0) {
                sendWrappedChat(
                    bot,
                    `Unsupported/skipped (${support.unsupported.length}):`,
                    formatMaterialsSummary(support.unsupportedCounts, 12),
                );
            }

            return {
                schematic: rotated,
                origin,
                direction,
                support,
                site,
                needsConfirm,
            };
        }

        function recheckChests() {
            if (!active) {
                bot.chat('No schematic build is currently running.');
                return false;
            }
            if (state !== 'waiting') {
                bot.chat(
                    `Build "${currentName}" is currently ${state} (not waiting for materials).`,
                );
                return false;
            }
            manualRecheckRequested = true;
            if (wakeWaitSleep) {
                const wake = wakeWaitSleep;
                wakeWaitSleep = null;
                wake();
            }
            bot.chat('Re-checking chests for missing materials...');
            return true;
        }

        function canStartBuild(
            username,
            ref,
            explicitCoords = null,
            explicitDirection = null,
        ) {
            if (active) {
                bot.chat(BUSY_MESSAGE);
                return false;
            }
            const resolved = resolveOriginAndDirection(
                username,
                explicitCoords,
                explicitDirection,
            );
            if (!resolved) return false;

            const trimmedRef = String(ref || '').trim();
            if (!trimmedRef) {
                bot.chat('Could not load schematic: Missing schematic reference.');
                return false;
            }
            if (/^https?:\/\//i.test(trimmedRef)) {
                const urlCheck = validateSchematicUrl(trimmedRef);
                if (!urlCheck.ok) {
                    bot.chat(`Could not load schematic: ${urlCheck.error}`);
                    return false;
                }
                return true;
            }
            const localPath = resolveLocalSchematicPath(
                trimmedRef,
                schematicsDir,
            );
            if (!localPath) {
                bot.chat(
                    `Could not load schematic: Schematic "${trimmedRef}" not found in builder-bot/schematics/.`,
                );
                return false;
            }
            return true;
        }

        function canResume() {
            if (active) {
                bot.chat(BUSY_MESSAGE);
                return false;
            }
            const saved = savedBuild || loadSavedBuildState();
            if (!saved) {
                bot.chat(
                    'No paused schematic build to resume. Start one with "build <name|url>".',
                );
                return false;
            }
            const currentDim =
                typeof bot.game?.dimension === 'string' &&
                bot.game.dimension.trim()
                    ? bot.game.dimension.trim()
                    : null;
            if (saved.dimension && currentDim && saved.dimension !== currentDim) {
                bot.chat(
                    `Cannot resume "${saved.name}": saved in ${saved.dimension}, currently in ${currentDim}.`,
                );
                return false;
            }
            return true;
        }

        function hasPendingConfirm() {
            return Boolean(pendingConfirmBuild);
        }

        async function collectNearbyClearingDrops(req, bounds) {
            if (!isCurrent(req) || !bounds || !bot.entity?.position) return 0;
            const visitedDropIds = new Set();
            let collected = 0;

            for (let step = 0; step < MAX_CLEAR_DROP_PICKUPS; step++) {
                if (!isCurrent(req) || getEmptySlotCount(bot) === 0) break;
                const botPos = bot.entity?.position;
                if (!botPos) break;

                const drops = Object.values(bot.entities || {})
                    .filter((entity) => {
                        if (
                            !isDroppedItemEntity(entity) ||
                            entity.isValid === false ||
                            visitedDropIds.has(entity.id)
                        ) {
                            return false;
                        }
                        const ep = entity.position;
                        if (ep.distanceTo(botPos) > ITEM_PICKUP_RADIUS) {
                            return false;
                        }
                        return (
                            ep.x >= bounds.minX - 3 &&
                            ep.x <= bounds.maxX + 4 &&
                            ep.y >= bounds.minY - 2 &&
                            ep.y <= bounds.maxY + 4 &&
                            ep.z >= bounds.minZ - 3 &&
                            ep.z <= bounds.maxZ + 4
                        );
                    })
                    .sort(
                        (a, b) =>
                            a.position.distanceTo(botPos) -
                            b.position.distanceTo(botPos),
                    );

                if (drops.length === 0) break;
                const targetDrop = drops[0];
                visitedDropIds.add(targetDrop.id);
                const { x, y, z } = targetDrop.position;
                const nav = await gotoSafe(
                    req,
                    new GoalNear(x, y, z, 0),
                    { timeoutMs: 3500, stuckTimeoutMs: 1500 },
                );
                if (!isCurrent(req)) break;
                if (nav.ok) collected++;
            }

            return collected;
        }

        async function start(
            username,
            ref,
            explicitCoords = null,
            explicitDirection = null,
            startOptions = {},
        ) {
            if (active) {
                bot.chat(BUSY_MESSAGE);
                return;
            }

            pendingConfirmBuild = null;

            const resolved = resolveOriginAndDirection(
                username,
                explicitCoords,
                explicitDirection,
            );
            if (!resolved) return;
            const { origin, direction } = resolved;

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

            const support = partitionSupportedSchematicBlocks(
                rotated.blocks,
                bot.registry,
            );
            if (support.supported.length === 0) {
                const unsupSummary = formatMaterialsSummary(
                    support.unsupportedCounts,
                    8,
                ).join(', ');
                bot.chat(
                    `Schematic "${rotated.name}" has no supported placeable blocks (${unsupSummary || 'unsupported'}).`,
                );
                return;
            }
            if (support.unsupported.length > 0) {
                const unsupSummary = formatMaterialsSummary(
                    support.unsupportedCounts,
                    8,
                ).join(', ');
                bot.chat(
                    `Skipping ${support.unsupported.length} unsupported block(s) in "${rotated.name}": ${unsupSummary}.`,
                );
            }

            const previousSaved = savedBuild || loadSavedBuildState();
            const effectiveRef = loaded.savedFilename || ref;

            const currentRequest = ++request;
            active = true;
            const placedScaffolds = [];

            try {
                const worldEntries = support.supported.map((b) => ({
                    ...b,
                    worldPos: origin.offset(b.x, b.y, b.z),
                }));
                const unsupportedByPosKey = new Map(
                    support.unsupported.map((b) => [
                        posKey(origin.offset(b.x, b.y, b.z)),
                        b,
                    ]),
                );
                const entryByPosKey = new Map(
                    worldEntries.map((e) => [posKey(e.worldPos), e]),
                );
                const occupiedKeys = new Set(entryByPosKey.keys());

                state = 'approaching';
                currentName = rotated.name;
                progressPlaced = 0;
                progressTotal = worldEntries.length;
                invalidateSyncedLook();

                const remainingMaterials = {};
                const preMatchedKeys = new Set();
                const scaffoldSet = new Set();
                const chestIndex = new Map();
                const discoveryCache = { containers: null, at: 0 };
                const failureReasons = new Map();
                const recordFailureReason = (pos, entryName, reason) => {
                    failureReasons.set(posKey(pos), {
                        reason,
                        name: entryName,
                        pos,
                    });
                };
                const clearFailureReason = (pos) => {
                    failureReasons.delete(posKey(pos));
                };
                const warnedProtectedKeys = new Set();
                const warnProtectedOnce = (pos, blockName) => {
                    const pk = posKey(pos);
                    if (warnedProtectedKeys.has(pk)) return;
                    warnedProtectedKeys.add(pk);
                    bot.chat(
                        `Skipping protected storage block ${blockName} at (${pos.x}, ${pos.y}, ${pos.z}) to avoid destroying items.`,
                    );
                };
                const buildCtx = {
                    origin,
                    occupiedKeys,
                    placedScaffolds,
                    scaffoldSet,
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
                    chestIndex,
                    discoveryCache,
                    scaffoldChestExhausted: false,
                    failureReasons,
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
                let dugInPhase1 = 0;

                applyBuildMovements();

                await approachBuildSite(currentRequest, origin, rotated.size);
                if (!isCurrent(currentRequest)) return;

                const siteReport = inspectBuildSite(
                    rotated,
                    origin,
                    entryByPosKey,
                    unsupportedByPosKey,
                );
                if (
                    !startOptions.confirmed &&
                    Number.isFinite(maxAutoClearBlocks) &&
                    maxAutoClearBlocks >= 0 &&
                    siteReport.blocksToClear > maxAutoClearBlocks
                ) {
                    pendingConfirmBuild = {
                        username,
                        ref: effectiveRef,
                        name: rotated.name,
                        coords: { x: origin.x, y: origin.y, z: origin.z },
                        direction,
                        blocksToClear: siteReport.blocksToClear,
                    };
                    bot.chat(
                        `Safety check: building "${rotated.name}" at (${origin.x}, ${origin.y}, ${origin.z}) facing ${direction} will clear ${siteReport.blocksToClear} existing blocks (limit ${maxAutoClearBlocks}). Run "build confirm" to proceed or "build cancel" to abort.`,
                    );
                    return;
                }

                // Reconcile any leftover scaffolds from a previous interrupted or cancelled build.
                const isSameSavedBuild = Boolean(
                    previousSaved &&
                        previousSaved.origin.x === origin.x &&
                        previousSaved.origin.y === origin.y &&
                        previousSaved.origin.z === origin.z &&
                        previousSaved.direction === direction &&
                        (previousSaved.name === rotated.name ||
                            previousSaved.ref === ref ||
                            previousSaved.ref === effectiveRef),
                );
                if (orphanedScaffolds.length > 0) {
                    const toClean = orphanedScaffolds.splice(
                        0,
                        orphanedScaffolds.length,
                    );
                    await dismantleScaffolds(currentRequest, toClean);
                    if (!isCurrent(currentRequest)) return;
                }
                if (Array.isArray(previousSaved?.scaffolds)) {
                    if (isSameSavedBuild) {
                        for (const s of previousSaved.scaffolds) {
                            const sp = new Vec3(s.x, s.y, s.z);
                            const sk = posKey(sp);
                            if (occupiedKeys.has(sk) || scaffoldSet.has(sk)) {
                                continue;
                            }
                            const liveBlk = bot.blockAt(sp);
                            if (
                                liveBlk &&
                                !isAirOrLiquid(liveBlk) &&
                                !isProtectedWorldContainer(liveBlk, sp)
                            ) {
                                scaffoldSet.add(sk);
                                placedScaffolds.push(sp);
                            }
                        }
                    } else {
                        const oldScaffolds = previousSaved.scaffolds.map(
                            (s) => new Vec3(s.x, s.y, s.z),
                        );
                        await dismantleScaffolds(currentRequest, oldScaffolds);
                        if (!isCurrent(currentRequest)) return;
                    }
                }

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

                saveBuildState({
                    ref: effectiveRef,
                    name: rotated.name,
                    origin: { x: origin.x, y: origin.y, z: origin.z },
                    direction,
                    scaffolds: placedScaffolds,
                });

                state = 'clearing';
                const { buildBounds } = buildCtx;
                bot.chat(
                    `Starting build "${rotated.name}" (${rotated.size.x}x${rotated.size.y}x${rotated.size.z}, ${worldEntries.length} blocks) at (${origin.x}, ${origin.y}, ${origin.z}) -> (${buildBounds.maxX}, ${buildBounds.maxY}, ${buildBounds.maxZ}) facing ${direction}.`,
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
                            const pk = posKey(pos);
                            const expected = entryByPosKey.get(pk);
                            if (
                                expected &&
                                isBlockMatchingSchematic(live, expected)
                            ) {
                                continue;
                            }
                            const unsup = unsupportedByPosKey.get(pk);
                            if (unsup && live.name === unsup.name) {
                                continue;
                            }
                            if (isProtectedWorldContainer(live, pos)) {
                                warnProtectedOnce(pos, live.name);
                                continue;
                            }
                            const dug = await digBlockSafe(currentRequest, pos);
                            if (!isCurrent(currentRequest)) return;
                            if (dug) {
                                dugInPhase1++;
                            }
                            if (dug && scaffoldSet.has(pk)) {
                                scaffoldSet.delete(pk);
                                const sIdx = placedScaffolds.findIndex(
                                    (p) => posKey(p) === pk,
                                );
                                if (sIdx !== -1) {
                                    placedScaffolds.splice(sIdx, 1);
                                }
                                persistScaffoldsList(placedScaffolds);
                            }
                            if (dug && expected) {
                                replaced++;
                            }
                        }
                    }
                }

                if (collectClearedDrops && dugInPhase1 > 0) {
                    await collectNearbyClearingDrops(
                        currentRequest,
                        buildCtx.buildBounds,
                    );
                    if (!isCurrent(currentRequest)) return;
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

                    // Proactively pull missing materials for this band (with remaining-schematic bulk pull).
                    const chestRequest = buildRestockRequestMap(
                        null,
                        0,
                        bandNeeds,
                        remainingMaterials,
                    );
                    if (chestRequest.size > 0) {
                        await restockFromChests(
                            currentRequest,
                            origin,
                            chestRequest,
                            chestIndex,
                            discoveryCache,
                            {
                                bandNeeds,
                                remainingMaterials,
                                buildCtx,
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
                        const unloadedTried = new Set();
                        let clearedDeferredSinceProgress = false;

                        while (
                            pending.length > 0 &&
                            isCurrent(currentRequest)
                        ) {
                            const botPos =
                                bot.entity?.position || new Vec3(0, 0, 0);
                            const invCounts = buildInventoryCountsMap(bot);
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
                                if (live === null) continue;
                                if (isBlockMatchingSchematic(live, entry)) {
                                    bestIdx = i;
                                    break;
                                }

                                const hasMat =
                                    (invCounts.get(entry.itemName) || 0) >=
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

                                if (!better) continue;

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

                                bestIdx = i;
                                bestHasMat = hasMat;
                                bestInReach = inReach;
                                bestY = entry.worldPos.y;
                                bestHoriz = horiz;
                            }

                            if (bestIdx === -1) {
                                // If any pending entries lie in unloaded chunks, walk close once to load them.
                                const unloadedCandidate = pending.find((e) => {
                                    const uk = posKey(e.worldPos);
                                    return (
                                        !unloadedTried.has(uk) &&
                                        bot.blockAt(e.worldPos) === null
                                    );
                                });
                                if (unloadedCandidate) {
                                    unloadedTried.add(
                                        posKey(unloadedCandidate.worldPos),
                                    );
                                    const loadedOk =
                                        await ensureChunkLoadedForPos(
                                            currentRequest,
                                            unloadedCandidate.worldPos,
                                        );
                                    if (!isCurrent(currentRequest)) return;
                                    if (loadedOk) continue;
                                }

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
                                for (const remEntry of pending) {
                                    const remLive = bot.blockAt(
                                        remEntry.worldPos,
                                    );
                                    recordFailureReason(
                                        remEntry.worldPos,
                                        remEntry.name,
                                        remLive === null
                                            ? 'unloaded_chunk'
                                            : 'no_support',
                                    );
                                }
                                skipped += pending.length;
                                break;
                            }

                            const [entry] = pending.splice(bestIdx, 1);
                            const entryKey = posKey(entry.worldPos);
                            const live = bot.blockAt(entry.worldPos);
                            if (isBlockMatchingSchematic(live, entry)) {
                                clearFailureReason(entry.worldPos);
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

                            // If an unbreakable block or protected storage container sits on target, skip without requesting materials.
                            if (live && !isAirOrLiquid(live)) {
                                if (isProtectedWorldContainer(live, entry.worldPos)) {
                                    warnProtectedOnce(entry.worldPos, live.name);
                                    recordFailureReason(
                                        entry.worldPos,
                                        entry.name,
                                        'protected_container',
                                    );
                                    skipped++;
                                    continue;
                                }
                                if (live.diggable === false) {
                                    recordFailureReason(
                                        entry.worldPos,
                                        entry.name,
                                        'unbreakable_obstruction',
                                    );
                                    skipped++;
                                    continue;
                                }
                                const dug = await digBlockSafe(
                                    currentRequest,
                                    entry.worldPos,
                                );
                                if (!isCurrent(currentRequest)) return;
                                if (!dug) {
                                    recordFailureReason(
                                        entry.worldPos,
                                        entry.name,
                                        'obstruction_dig_failed',
                                    );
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
                                chestIndex,
                                discoveryCache,
                                buildCtx,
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
                                clearFailureReason(entry.worldPos);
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
                                recordFailureReason(
                                    entry.worldPos,
                                    entry.name,
                                    res.reason || 'placement_failed',
                                );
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
                        if (
                            live &&
                            !isAirOrLiquid(live) &&
                            (live.diggable === false ||
                                isProtectedWorldContainer(live, e.worldPos))
                        ) {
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
                        if (
                            !(await ensureChunkLoadedForPos(
                                currentRequest,
                                entry.worldPos,
                            ))
                        ) {
                            if (!isCurrent(currentRequest)) return;
                            recordFailureReason(
                                entry.worldPos,
                                entry.name,
                                'unloaded_chunk',
                            );
                            continue;
                        }
                        const live = bot.blockAt(entry.worldPos);
                        if (isBlockMatchingSchematic(live, entry)) {
                            clearFailureReason(entry.worldPos);
                            continue;
                        }
                        if (live && !isAirOrLiquid(live)) {
                            if (
                                isProtectedWorldContainer(live, entry.worldPos)
                            ) {
                                recordFailureReason(
                                    entry.worldPos,
                                    entry.name,
                                    'protected_container',
                                );
                                continue;
                            }
                            if (live.diggable === false) {
                                recordFailureReason(
                                    entry.worldPos,
                                    entry.name,
                                    'unbreakable_obstruction',
                                );
                                continue;
                            }
                            const dug = await digBlockSafe(
                                currentRequest,
                                entry.worldPos,
                            );
                            if (!isCurrent(currentRequest)) return;
                            if (!dug) {
                                recordFailureReason(
                                    entry.worldPos,
                                    entry.name,
                                    'obstruction_dig_failed',
                                );
                                continue;
                            }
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
                            chestIndex,
                            discoveryCache,
                            buildCtx,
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
                                chestIndex,
                                discoveryCache,
                                buildCtx,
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
                            clearFailureReason(entry.worldPos);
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
                        } else if (res.reason) {
                            recordFailureReason(
                                entry.worldPos,
                                entry.name,
                                res.reason,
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
                const mismatchedEntries = [];
                for (const e of worldEntries) {
                    if (isBlockMatchingSchematic(bot.blockAt(e.worldPos), e)) {
                        verifiedCount++;
                    } else {
                        mismatchedEntries.push(e);
                    }
                }
                const mismatchedCount = mismatchedEntries.length;

                if (mismatchedCount === 0) {
                    clearSavedBuildState();
                } else {
                    persistScaffoldsList(placedScaffolds);
                }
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
                if (mismatchedCount > 0) {
                    const reasonCounts = {};
                    for (const me of mismatchedEntries) {
                        const info = failureReasons.get(posKey(me.worldPos));
                        const r = info?.reason || 'unverified';
                        reasonCounts[r] = (reasonCounts[r] || 0) + 1;
                    }
                    const reasonSummary = Object.entries(reasonCounts)
                        .sort((a, b) => b[1] - a[1])
                        .map(([r, c]) => `${r} x${c}`)
                        .join(', ');
                    const sampleCoords = mismatchedEntries
                        .slice(0, 3)
                        .map(
                            (me) =>
                                `${me.name}@(${me.worldPos.x},${me.worldPos.y},${me.worldPos.z})`,
                        )
                        .join(', ');
                    bot.chat(
                        `Unfinished details: ${reasonSummary} [e.g. ${sampleCoords}]. Use "build resume" to retry or "build cancel" to discard.`,
                    );
                }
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
                        try {
                            bot.pathfinder.setGoal(null);
                        } catch {
                            // Ignore pathfinder teardown errors during cleanup.
                        }
                    }
                    restoreMovements();
                }
            }
        }

        async function confirmPendingBuild(username) {
            if (active) {
                bot.chat(BUSY_MESSAGE);
                return false;
            }
            if (!pendingConfirmBuild) {
                bot.chat('No build is waiting for confirmation.');
                return false;
            }
            const pending = pendingConfirmBuild;
            pendingConfirmBuild = null;
            await start(
                username || pending.username,
                pending.ref,
                pending.coords,
                pending.direction,
                { confirmed: true },
            );
            return true;
        }

        async function resume(username) {
            if (!canResume()) {
                return;
            }
            const saved = savedBuild || loadSavedBuildState();
            savedBuild = saved;
            bot.chat(
                `Resuming "${saved.name}" at (${saved.origin.x}, ${saved.origin.y}, ${saved.origin.z}) facing ${saved.direction}.`,
            );
            return start(username, saved.ref, saved.origin, saved.direction, {
                confirmed: true,
            });
        }

        function cancelSaved() {
            if (active) {
                bot.chat(BUSY_MESSAGE);
                return false;
            }
            const saved = savedBuild || loadSavedBuildState();
            if (!saved && !pendingConfirmBuild) {
                bot.chat('No paused schematic build to cancel.');
                return false;
            }
            if (pendingConfirmBuild && !saved) {
                const pendingName = pendingConfirmBuild.name;
                pendingConfirmBuild = null;
                bot.chat(`Cancelled pending schematic build "${pendingName}".`);
                return true;
            }
            pendingConfirmBuild = null;
            const name = saved.name;
            if (Array.isArray(saved.scaffolds)) {
                for (const s of saved.scaffolds) {
                    orphanedScaffolds.push(new Vec3(s.x, s.y, s.z));
                }
            }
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
            preview,
            canStartBuild,
            canResume,
            hasPendingConfirm,
            start,
            confirmPendingBuild,
            recheckChests,
            resume,
            cancelSaved,
            getSavedBuild,
            addBuildChest,
            addBuildChestFromPlayer,
            listBuildChests,
            clearBuildChests,
            getBuildChests,
            stop,
        };
    };
}

const schematicBuilderPlugin = createSchematicBuilderPlugin();

Object.assign(schematicBuilderPlugin, {
    createSchematicBuilderPlugin,
    BUSY_MESSAGE,
    CHEST_SEARCH_RADIUS,
    writeJsonAtomic,
    getCanonicalContainerPos,
    isProtectedStorageBlock,
    classifySchematicBlockSupport,
    partitionSupportedSchematicBlocks,
    findBlockingEntitiesAtBlock,
    buildInventoryCountsMap,
    getStandingRotationYaw,
    getDoorHingeDelta,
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
