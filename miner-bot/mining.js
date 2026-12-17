'use strict';

const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const Vec3 = require('vec3').Vec3 || require('vec3');

/**
 * Finite State Machine (FSM) States for the Autonomous Mining Module.
 */
const MinerState = Object.freeze({
    IDLE: 'IDLE',
    PRE_CHECK: 'PRE_CHECK',
    ADJUST_ELEVATION: 'ADJUST_ELEVATION',
    SCANNING: 'SCANNING',
    MINING_ORES: 'MINING_ORES',
    RETURN_TO_ANCHOR: 'RETURN_TO_ANCHOR',
    DIG_CORRIDOR: 'DIG_CORRIDOR',
    PLACE_TORCH: 'PLACE_TORCH',
    EMERGENCY_STOP: 'EMERGENCY_STOP',
});

/**
 * Default configuration constants.
 */
const DEFAULT_CONFIG = Object.freeze({
    scanRadius: 30,
    corridorLength: 30,
    debrisTargetY: 15,
    torchInterval: 7, // Place torch every 7 blocks (within 6-8 blocks requirement)
    maxOresPerCycle: 64,
    forwardHazardRange: 3, // Inspect 2-3 blocks ahead/up/down
    mobDangerRadius: 8, // Hostile entity proximity threshold (blocks)
    dropCollectDelayMs: 350, // Wait time at mined block to collect item drops
    stepDelayMs: 50,
    gotoTimeoutMs: 30000, // Hard cap for any single pathfinder goto call
    corridorStepTimeoutMs: 10000, // Shorter cap for 1-block corridor/stair steps
    gotoStallTimeoutMs: 6000, // Abort goto if position/digging makes no progress
    digTimeoutMs: 10000, // Safety buffer on top of expected block digTime
    maxStuckAttempts: 3, // Consecutive no-progress attempts before reroute/halt
    maxReroutesPerStep: 4, // Consecutive reroutes allowed without advancing
    autoChat: false, // In the main bot, chat commands are routed centrally by index.js
    valuableOres: [
        'coal_ore',
        'deepslate_coal_ore',
        'iron_ore',
        'deepslate_iron_ore',
        'copper_ore',
        'deepslate_copper_ore',
        'gold_ore',
        'deepslate_gold_ore',
        'redstone_ore',
        'deepslate_redstone_ore',
        'emerald_ore',
        'deepslate_emerald_ore',
        'lapis_ore',
        'deepslate_lapis_ore',
        'diamond_ore',
        'deepslate_diamond_ore',
        'nether_gold_ore',
        'nether_quartz_ore',
        'ancient_debris',
    ],
    shovelBlocks: new Set([
        'dirt',
        'coarse_dirt',
        'rooted_dirt',
        'grass_block',
        'podzol',
        'mycelium',
        'sand',
        'red_sand',
        'gravel',
        'clay',
        'soul_sand',
        'soul_soil',
        'mud',
        'farmland',
        'dirt_path',
        'snow',
        'snow_block',
        'powder_snow',
    ]),
    fluidBlocks: new Set([
        'lava',
        'flowing_lava',
        'water',
        'flowing_water',
        'bubble_column',
    ]),
    bridgeBlocks: new Set([
        'netherrack',
        'cobblestone',
        'cobbled_deepslate',
        'stone',
        'deepslate',
        'dirt',
        'basalt',
        'blackstone',
        'tuff',
        'granite',
        'diorite',
        'andesite',
        'end_stone',
    ]),
    hostileMobNames: new Set([
        'zombie',
        'zombie_villager',
        'husk',
        'drowned',
        'skeleton',
        'stray',
        'bogged',
        'creeper',
        'spider',
        'cave_spider',
        'enderman',
        'witch',
        'slime',
        'warden',
        'silverfish',
        'endermite',
        'phantom',
        'Vindicator',
        'vindicator',
        'pillager',
        'evoker',
        'ravager',
        'vex',
        'blaze',
        'ghast',
        'magma_cube',
        'hoglin',
        'zoglin',
        'piglin_brute',
        'wither_skeleton',
        'guardian',
        'elder_guardian',
        'shulker',
    ]),
    toolTierOrder: [
        'netherite',
        'diamond',
        'iron',
        'stone',
        'golden',
        'wooden',
    ],
    highTierPickaxes: new Set(['netherite_pickaxe', 'diamond_pickaxe']),
});

/**
 * Supported ore filter keys and their corresponding Minecraft block names.
 */
const ORE_FILTER_MAP = Object.freeze({
    gold: ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'],
    iron: ['iron_ore', 'deepslate_iron_ore'],
    coal: ['coal_ore', 'deepslate_coal_ore'],
    diamond: ['diamond_ore', 'deepslate_diamond_ore'],
    debris: ['ancient_debris'],
});

const ORE_FILTER_ALIASES = Object.freeze({
    ancient_debris: 'debris',
    'ancient debris': 'debris',
});

function normalizeOreFilterKey(rawKey) {
    const cleaned = String(rawKey).trim().toLowerCase().replace(/\s+/g, ' ');
    return ORE_FILTER_ALIASES[cleaned] || cleaned;
}

/**
 * AutonomousMiner implements the FSM and safety policies for prospecting and corridor excavation.
 */
class AutonomousMiner {
    /**
     * @param {import('mineflayer').Bot} bot
     * @param {Partial<typeof DEFAULT_CONFIG>} [customConfig]
     */
    constructor(bot, customConfig = {}) {
        this.bot = bot;
        this.config = { ...DEFAULT_CONFIG, ...customConfig };

        /** @type {string} */
        this.state = MinerState.IDLE;

        /** @type {boolean} */
        this.active = false;

        /** @type {string | null} */
        this.targetOreFilter = null;

        /** @type {string[]} */
        this.targetOres = [...this.config.valuableOres];

        /** @type {Vec3 | null} */
        this.anchorPos = null;

        /** @type {Vec3} */
        this.miningVector = new Vec3(0, 0, -1);

        /** @type {Vec3[]} */
        this.oreQueue = [];

        /** @type {'ORES_FOUND' | 'NO_ORES'} */
        this.cycleMode = 'NO_ORES';

        /** @type {number} */
        this.corridorStepsCompleted = 0;

        /** @type {number} */
        this.blocksSinceLastTorch = 0;

        /** @type {string} */
        this.postTorchState = MinerState.SCANNING;

        /** @type {string | null} */
        this.abortReason = null;

        /** @type {AbortController | null} */
        this.abortController = null;

        this._depletionTicks = 0;
        this._depletionTimer = null;
        this._rerouteCount = 0;

        /** @type {Set<string>} */
        this._unreachableOres = new Set();

        this._onPhysicsTick = this._onPhysicsTick.bind(this);
        this._onChat = this._onChat.bind(this);
        this._onInventoryChange = this._onInventoryChange.bind(this);
    }

    /**
     * Initializes plugins and binds command/watchdog listeners.
     */
    init() {
        if (!this.bot.pathfinder && typeof pathfinder === 'function') {
            this.bot.loadPlugin(pathfinder);
        }

        if (this.bot.registry) {
            this._patchRegistryMaterials();
        }
        if (typeof this.bot.once === 'function') {
            this.bot.once('spawn', () => this._patchRegistryMaterials());
        }

        if (this.config.autoChat && typeof this.bot.on === 'function') {
            this.bot.on('chat', this._onChat);
        }
        if (typeof this.bot.on === 'function') {
            this.bot.on('physicsTick', this._onPhysicsTick);
        }
        if (this.bot.inventory && typeof this.bot.inventory.on === 'function') {
            this.bot.inventory.on('updateSlot', this._onInventoryChange);
        }
    }

    /**
     * Cleans up event listeners when unloading the plugin.
     */
    dispose() {
        this.stop('Module unloaded.');
        if (typeof this.bot.removeListener === 'function') {
            if (this.config.autoChat) {
                this.bot.removeListener('chat', this._onChat);
            }
            this.bot.removeListener('physicsTick', this._onPhysicsTick);
        }
        if (
            this.bot.inventory &&
            typeof this.bot.inventory.removeListener === 'function'
        ) {
            this.bot.inventory.removeListener(
                'updateSlot',
                this._onInventoryChange,
            );
        }
    }

    /**
     * Handles chat commands: `!mine start [ore]` and `!mine stop`.
     * @param {string} username
     * @param {string} message
     */
    _onChat(username, message) {
        if (username === this.bot.username) return;
        const trimmed = message.trim();
        const parts = trimmed.split(/\s+/);
        if (parts.length === 0) return;

        const command = parts[0].toLowerCase();
        const subCommand = parts[1]?.toLowerCase();

        if (command === '!mine' && subCommand === 'start') {
            if (this.active) {
                this.bot.chat('[Miner] Autonomous mining is already running.');
                return;
            }

            let oreKey = null;
            if (parts.length > 2) {
                const rawOreKey = parts.slice(2).join(' ');
                oreKey = normalizeOreFilterKey(rawOreKey);
                if (!ORE_FILTER_MAP[oreKey]) {
                    const validKeys = Object.keys(ORE_FILTER_MAP).join(', ');
                    this.bot.chat(
                        `[Miner] Unknown ore filter: "${rawOreKey}". Valid keys: ${validKeys}.`,
                    );
                    return;
                }
            }

            this.start(oreKey).catch((err) => {
                this._triggerEmergencyStop(
                    `Unhandled runtime error: ${err.message}`,
                );
            });
        } else if (command === '!mine' && subCommand === 'stop') {
            if (!this.active) {
                this.bot.chat(
                    '[Miner] Autonomous mining is not currently active.',
                );
                return;
            }
            this.stop('Manual stop requested via !mine stop.');
        }
    }

    /**
     * Continuous tick-level watchdog for hazards and tool/torch depletion.
     */
    _onPhysicsTick() {
        if (
            !this.active ||
            this.state === MinerState.IDLE ||
            this.state === MinerState.PRE_CHECK
        ) {
            return;
        }

        // 1. Runtime Depletion Check (require persistent depletion across ticks to ignore slot-swap transients)
        const depletedItem = this._checkRuntimeDepletion();
        if (depletedItem) {
            this._depletionTicks += 1;
            if (this._depletionTicks >= 10) {
                this._triggerDepletionHalt(depletedItem);
                return;
            }
        } else {
            this._depletionTicks = 0;
            this._clearDepletionTimer();
        }

        // 2. Continuous Hazard Detection (Lava, Water, Hostile Mobs)
        const hazard = this._detectHazards();
        if (hazard) {
            if (this._tryAvoidFluid(hazard)) {
                return;
            }
            this._triggerHazardEmergency(hazard);
        }
    }

    _clearDepletionTimer() {
        if (this._depletionTimer) {
            clearTimeout(this._depletionTimer);
            this._depletionTimer = null;
        }
    }

    /**
     * Inventory slot change listener with short debounce so mid-equip cursor/slot
     * swaps do not trigger false runtime depletion halts.
     */
    _onInventoryChange() {
        if (
            !this.active ||
            this.state === MinerState.IDLE ||
            this.state === MinerState.PRE_CHECK
        ) {
            return;
        }
        const depletedItem = this._checkRuntimeDepletion();
        if (!depletedItem) {
            this._depletionTicks = 0;
            this._clearDepletionTimer();
            return;
        }

        if (this._depletionTimer) return;
        this._depletionTimer = setTimeout(() => {
            this._depletionTimer = null;
            if (
                !this.active ||
                this.state === MinerState.IDLE ||
                this.state === MinerState.PRE_CHECK ||
                this.state === MinerState.EMERGENCY_STOP
            ) {
                return;
            }
            const stillDepleted = this._checkRuntimeDepletion();
            if (stillDepleted) {
                this._triggerDepletionHalt(stillDepleted);
            }
        }, 400);
        if (typeof this._depletionTimer.unref === 'function') {
            this._depletionTimer.unref();
        }
    }

    /**
     * Transitions the FSM to a new state.
     * @param {string} nextState
     */
    _transition(nextState) {
        if (
            this.state === MinerState.EMERGENCY_STOP &&
            nextState !== MinerState.IDLE
        ) {
            return; // Lock out transitions once EMERGENCY_STOP is triggered
        }
        this.state = nextState;
    }

    /**
     * Starts the autonomous mining FSM loop with an optional ore filter.
     * @param {string | null} [oreFilterKey=null]
     */
    async start(oreFilterKey = null) {
        if (oreFilterKey !== null && oreFilterKey !== undefined) {
            const normalizedKey = normalizeOreFilterKey(oreFilterKey);
            if (!ORE_FILTER_MAP[normalizedKey]) {
                const validKeys = Object.keys(ORE_FILTER_MAP).join(', ');
                this.bot.chat(
                    `[Miner] Unknown ore filter: "${oreFilterKey}". Valid keys: ${validKeys}.`,
                );
                return;
            }
            this.targetOreFilter = normalizedKey;
            this.targetOres = ORE_FILTER_MAP[normalizedKey];
        } else {
            this.targetOreFilter = null;
            this.targetOres = [...this.config.valuableOres];
        }

        this.active = true;
        this.abortReason = null;
        this.abortController = new AbortController();
        this._elevationAnnounced = false;
        this._unreachableOres.clear();
        this._transition(MinerState.PRE_CHECK);

        // Lock in cardinal mining vector from current bot orientation
        const currentYaw = this.bot.entity?.yaw || 0;
        this.miningVector = this._getCardinalDirection(currentYaw);
        this._configurePathfinderMovements();

        // Execute FSM Main Loop
        while (
            this.active &&
            this.state !== MinerState.IDLE &&
            this.state !== MinerState.EMERGENCY_STOP
        ) {
            try {
                switch (this.state) {
                    case MinerState.PRE_CHECK:
                        await this._handlePreCheckState();
                        break;

                    case MinerState.ADJUST_ELEVATION:
                        await this._handleAdjustElevationState();
                        break;

                    case MinerState.SCANNING:
                        await this._handleScanningState();
                        break;

                    case MinerState.MINING_ORES:
                        await this._handleMiningOresState();
                        break;

                    case MinerState.RETURN_TO_ANCHOR:
                        await this._handleReturnToAnchorState();
                        break;

                    case MinerState.DIG_CORRIDOR:
                        await this._handleDigCorridorState();
                        break;

                    case MinerState.PLACE_TORCH:
                        await this._handlePlaceTorchState();
                        break;

                    default:
                        this.stop(`Unknown state: ${this.state}`);
                        break;
                }
            } catch (err) {
                if (!this.active || this.state === MinerState.EMERGENCY_STOP) {
                    break;
                }
                this._triggerEmergencyStop(
                    `Execution error in state ${this.state}: ${err.message}`,
                );
                break;
            }

            await this._sleep(this.config.stepDelayMs);
        }

        if (this.state === MinerState.EMERGENCY_STOP) {
            this._transition(MinerState.IDLE);
        }
    }

    /**
     * Gracefully stops all bot actions and resets to IDLE.
     * @param {string} [reason]
     */
    stop(reason = 'Stopped.') {
        if (!this.active && this.state === MinerState.IDLE) {
            return;
        }
        this.active = false;
        this.abortReason = reason;
        if (this.abortController) {
            this.abortController.abort();
        }
        this._haltPhysicalActions();
        this._transition(MinerState.IDLE);
        this.bot.chat(`[Miner] Halted: ${reason}`);
    }

    /**
     * Immediately stops digging, pathfinding, and movement controls.
     */
    _haltPhysicalActions() {
        this._depletionTicks = 0;
        this._clearDepletionTimer();
        try {
            if (typeof this.bot.stopDigging === 'function') {
                this.bot.stopDigging();
            }
        } catch (_) {
            // Ignore if not currently digging
        }
        try {
            if (this.bot.pathfinder) {
                if (typeof this.bot.pathfinder.stop === 'function') {
                    this.bot.pathfinder.stop();
                }
                if (typeof this.bot.pathfinder.setGoal === 'function') {
                    this.bot.pathfinder.setGoal(null);
                }
            }
        } catch (_) {
            // Ignore pathfinder stop errors
        }
        if (typeof this.bot.clearControlStates === 'function') {
            this.bot.clearControlStates();
        }
    }

    // ===========================================================================
    // STATE HANDLERS
    // ===========================================================================

    /**
     * State 1: PRE_CHECK
     * Verifies at least 1 pickaxe, 1 shovel, and 1 torch exist in inventory.
     */
    async _handlePreCheckState() {
        const missing = [];
        const pickaxes = this._getTools('pickaxe');
        if (pickaxes.length === 0) {
            missing.push('pickaxe');
        } else if (
            this.targetOreFilter === 'debris' &&
            !this._hasHighTierPickaxe()
        ) {
            missing.push('diamond or netherite pickaxe');
        }
        if (this._getTools('shovel').length === 0) missing.push('shovel');
        if (this._getTorchCount() === 0) missing.push('torch');

        if (missing.length > 0) {
            this.active = false;
            this._transition(MinerState.IDLE);
            this.bot.chat(
                `[Miner] Pre-flight check failed! Missing required items: ${missing.join(', ')}. Aborting.`,
            );
            return;
        }

        const filterMsg = this.targetOreFilter
            ? `Target ore filter: [${this.targetOreFilter}] (${this.targetOres.join(', ')}).`
            : 'Target ore filter: [all valuable ores].';
        this.bot.chat(
            `[Miner] Pre-flight check passed. Starting autonomous mining heading (${this.miningVector.x}, ${this.miningVector.z}). ${filterMsg}`,
        );

        if (this._needsDebrisElevationAdjustment()) {
            this.blocksSinceLastTorch = 0;
            this._transition(MinerState.ADJUST_ELEVATION);
        } else {
            this._transition(MinerState.SCANNING);
        }
    }

    /**
     * Checks whether the bot should staircase to `config.debrisTargetY` (Y = 15) before mining debris.
     * @returns {boolean}
     */
    _needsDebrisElevationAdjustment() {
        if (this.targetOreFilter !== 'debris') return false;
        const entityPos = this.bot.entity?.position;
        if (!entityPos) return false;
        const currentY = entityPos.floored
            ? entityPos.floored().y
            : Math.floor(entityPos.y);
        return currentY !== this.config.debrisTargetY;
    }

    /**
     * State 1b: ADJUST_ELEVATION
     * Safely staircases (1 forward, 1 down/up) to `config.debrisTargetY` (Y = 15) before corridor mining.
     */
    async _handleAdjustElevationState() {
        const targetY = this.config.debrisTargetY;
        let stuckAttempts = 0;
        let consecutiveReroutes = 0;

        while (this.active && this.state === MinerState.ADJUST_ELEVATION) {
            this._assertSafeToContinue();

            const currentFootPos = this._getFlooredPos();

            if (currentFootPos.y === targetY) {
                this._elevationAnnounced = false;
                this.bot.chat(
                    `[Miner] Reached target elevation Y=${targetY}.`,
                );
                this._transition(MinerState.SCANNING);
                return;
            }

            if (!this._elevationAnnounced) {
                this._elevationAnnounced = true;
                this.bot.chat(
                    `[Miner] Adjusting elevation from Y=${currentFootPos.y} to Y=${targetY} before corridor mining.`,
                );
            }

            const dy = currentFootPos.y > targetY ? -1 : 1;
            const nextFootPos = new Vec3(
                currentFootPos.x + this.miningVector.x,
                currentFootPos.y + dy,
                currentFootPos.z + this.miningVector.z,
            );
            const nextHeadPos = new Vec3(
                nextFootPos.x,
                nextFootPos.y + 1,
                nextFootPos.z,
            );
            const nextFloorPos = new Vec3(
                nextFootPos.x,
                nextFootPos.y - 1,
                nextFootPos.z,
            );
            // Clearance block needed to step down (in front of current head) or jump up (above current head)
            const clearancePos =
                dy === -1
                    ? new Vec3(nextFootPos.x, nextFootPos.y + 2, nextFootPos.z)
                    : new Vec3(
                          currentFootPos.x,
                          currentFootPos.y + 2,
                          currentFootPos.z,
                      );

            const stepBlocks = [clearancePos, nextHeadPos, nextFootPos];
            let stepBlockedByFluid = false;
            for (const pos of stepBlocks) {
                if (this._hasAdjacentFluid(pos)) {
                    const fluidHazard = this._findAdjacentFluidDetails(pos) || {
                        type: 'FLUID',
                        name: 'water/lava',
                        position: pos,
                    };
                    if (this._tryAvoidFluid(fluidHazard, dy)) {
                        stepBlockedByFluid = true;
                        break;
                    }
                    this._triggerHazardEmergency(fluidHazard);
                    return;
                }
            }
            if (stepBlockedByFluid) {
                consecutiveReroutes += 1;
                if (consecutiveReroutes > this.config.maxReroutesPerStep) {
                    this._triggerEmergencyStop(
                        `Unable to reach target elevation Y=${targetY} after repeated reroutes.`,
                    );
                    return;
                }
                await this._sleep(this.config.stepDelayMs);
                continue;
            }

            const floorBlock = this.bot.blockAt(nextFloorPos);
            const floorStatus = await this._handleFloorCheck(
                nextFloorPos,
                floorBlock,
                dy,
            );
            if (floorStatus === 'rerouted') {
                consecutiveReroutes += 1;
                if (consecutiveReroutes > this.config.maxReroutesPerStep) {
                    this._triggerEmergencyStop(
                        `Unable to reach target elevation Y=${targetY} after repeated reroutes.`,
                    );
                    return;
                }
                await this._sleep(this.config.stepDelayMs);
                continue;
            }
            if (floorStatus === 'halted') {
                return;
            }

            const reroutesBeforeExcavate = this._rerouteCount;
            const excavated = await this._excavateStairStep(stepBlocks, dy);
            if (!excavated) {
                if (this._rerouteCount !== reroutesBeforeExcavate) {
                    consecutiveReroutes += 1;
                    if (consecutiveReroutes > this.config.maxReroutesPerStep) {
                        this._triggerEmergencyStop(
                            `Unable to reach target elevation Y=${targetY} after repeated reroutes.`,
                        );
                        return;
                    }
                } else {
                    stuckAttempts += 1;
                    if (stuckAttempts >= this.config.maxStuckAttempts) {
                        this._triggerEmergencyStop(
                            `Unable to excavate stair step toward Y=${targetY}.`,
                        );
                        return;
                    }
                }
                await this._sleep(this.config.stepDelayMs);
                continue;
            }
            this._assertSafeToContinue();

            if (goals && goals.GoalBlock) {
                const reroutesBeforeGoto = this._rerouteCount;
                const stepGoal = new goals.GoalBlock(
                    nextFootPos.x,
                    nextFootPos.y,
                    nextFootPos.z,
                );
                const reached = await this._gotoGoalSafely(stepGoal, {
                    timeoutMs: this.config.corridorStepTimeoutMs,
                });
                if (!reached) {
                    if (this._rerouteCount !== reroutesBeforeGoto) {
                        consecutiveReroutes += 1;
                        if (
                            consecutiveReroutes > this.config.maxReroutesPerStep
                        ) {
                            this._triggerEmergencyStop(
                                `Unable to reach target elevation Y=${targetY} after repeated reroutes.`,
                            );
                            return;
                        }
                    } else {
                        stuckAttempts += 1;
                        if (stuckAttempts >= this.config.maxStuckAttempts) {
                            this._triggerEmergencyStop(
                                `Unable to reach target elevation Y=${targetY}.`,
                            );
                            return;
                        }
                    }
                    await this._sleep(this.config.stepDelayMs);
                    continue;
                }
            }
            this._assertSafeToContinue();

            const afterY = this._getFlooredPos().y;
            if (afterY === currentFootPos.y) {
                stuckAttempts += 1;
                if (stuckAttempts >= this.config.maxStuckAttempts) {
                    this._triggerEmergencyStop(
                        `Unable to reach target elevation Y=${targetY}.`,
                    );
                    return;
                }
            } else {
                stuckAttempts = 0;
                consecutiveReroutes = 0;
            }

            this.blocksSinceLastTorch += 1;
            if (
                this.blocksSinceLastTorch >= this.config.torchInterval &&
                afterY !== targetY
            ) {
                this.postTorchState = MinerState.ADJUST_ELEVATION;
                this._transition(MinerState.PLACE_TORCH);
                return;
            }
        }
    }

    /**
     * State 2: SCANNING
     * Scans for valuable ores within a 30-block radius.
     */
    async _handleScanningState() {
        this._assertSafeToContinue();

        const oreBlockIds = this._getOreBlockIds();
        let foundPositions = [];
        if (typeof this.bot.findBlocks === 'function') {
            foundPositions = this.bot.findBlocks({
                matching: oreBlockIds,
                maxDistance: this.config.scanRadius,
                count: this.config.maxOresPerCycle,
            });
        }

        // Filter out ores adjacent to fluids or already known to be unreachable
        const safeOres = foundPositions.filter(
            (pos) =>
                !this._hasAdjacentFluid(pos) &&
                !this._unreachableOres.has(this._posKey(pos)),
        );

        if (safeOres.length > 0) {
            // Ore Found Flow:
            // a. Cache current tunnel anchor position
            this.anchorPos = this._getFlooredPos();
            this.oreQueue = safeOres;
            this.cycleMode = 'ORES_FOUND';
            const filterLabel = this.targetOreFilter
                ? `${this.targetOreFilter} `
                : '';
            this.bot.chat(
                `[Miner] Found ${safeOres.length} ${filterLabel}ore block(s) within ${this.config.scanRadius}m. Caching anchor at (${this.anchorPos.x}, ${this.anchorPos.y}, ${this.anchorPos.z}).`,
            );
            this._transition(MinerState.MINING_ORES);
        } else {
            // No Ores Found Flow:
            if (this._needsDebrisElevationAdjustment()) {
                this.blocksSinceLastTorch = 0;
                this._transition(MinerState.ADJUST_ELEVATION);
                return;
            }
            this.cycleMode = 'NO_ORES';
            this.corridorStepsCompleted = 0;
            this.blocksSinceLastTorch = 0;
            const filterLabel = this.targetOreFilter
                ? `${this.targetOreFilter} `
                : '';
            this.bot.chat(
                `[Miner] No ${filterLabel}ores found within ${this.config.scanRadius}m. Excavating 1x2 corridor for ${this.config.corridorLength} blocks.`,
            );
            this._transition(MinerState.DIG_CORRIDOR);
        }
    }

    /**
     * State 3: MINING_ORES
     * Strictly separates:
     *   Phase 1: Approach within mining reach (GoalGetToBlock / GoalNear) and full movement halt.
     *   Phase 2: Tool equip and uninterrupted `bot.dig(block, true)` with pathfinder idle.
     *   Phase 3: Post-break navigation onto the mined block space (`goals.GoalBlock`) to collect drops.
     */
    async _handleMiningOresState() {
        while (
            this.oreQueue.length > 0 &&
            this.active &&
            this.state === MinerState.MINING_ORES
        ) {
            this._assertSafeToContinue();

            // Sort remaining ores by distance to current bot position for efficient vein clearing
            const currentPos = this.bot.entity?.position || new Vec3(0, 64, 0);
            this.oreQueue.sort(
                (a, b) => a.distanceTo(currentPos) - b.distanceTo(currentPos),
            );

            const targetOrePos = this.oreQueue.shift();
            const targetBlock = this.bot.blockAt(targetOrePos);

            // Skip if already mined or no longer a target ore
            const targetOres = this.targetOres || this.config.valuableOres;
            if (
                !targetBlock ||
                !targetOres.includes(targetBlock.name) ||
                (targetBlock.name === 'ancient_debris' &&
                    !this._hasHighTierPickaxe())
            ) {
                continue;
            }

            // Inspect target ore neighborhood for hidden fluids before excavating
            if (this._hasAdjacentFluid(targetOrePos)) {
                continue;
            }

            // PHASE 1: Navigate adjacent to the ore block
            const wasInReach = this._canDigFromCurrentPos(targetBlock);
            let approached = wasInReach;
            if (!wasInReach) {
                if (goals && typeof goals.GoalGetToBlock === 'function') {
                    try {
                        const adjacentGoal = new goals.GoalGetToBlock(
                            targetOrePos.x,
                            targetOrePos.y,
                            targetOrePos.z,
                        );
                        approached = await this._gotoGoalSafely(adjacentGoal);
                    } catch (err) {
                        if (
                            !this.active ||
                            this.state === MinerState.EMERGENCY_STOP
                        ) {
                            throw err;
                        }
                        approached = false;
                    }
                }
                if (
                    !approached &&
                    goals &&
                    typeof goals.GoalNear === 'function'
                ) {
                    this._assertSafeToContinue();
                    try {
                        const nearGoal = new goals.GoalNear(
                            targetOrePos.x,
                            targetOrePos.y,
                            targetOrePos.z,
                            2,
                        );
                        approached = await this._gotoGoalSafely(nearGoal);
                    } catch (err) {
                        if (
                            !this.active ||
                            this.state === MinerState.EMERGENCY_STOP
                        ) {
                            throw err;
                        }
                        approached = false;
                    }
                }
            }

            // Fully stop pathfinder and movement before mining
            if (this.bot.pathfinder) {
                this.bot.pathfinder.setGoal(null);
            }
            if (typeof this.bot.clearControlStates === 'function') {
                this.bot.clearControlStates();
            }
            await this._waitForBotStable();
            this._assertSafeToContinue();

            // PHASE 2: Equip pickaxe & break the ore block with pathfinder idle
            const blockToMine = this.bot.blockAt(targetOrePos);
            if (
                blockToMine &&
                blockToMine.boundingBox !== 'empty' &&
                targetOres.includes(blockToMine.name)
            ) {
                if (this._hasAdjacentFluid(targetOrePos)) {
                    this._triggerHazardEmergency({
                        type: 'FLUID',
                        name: 'adjacent_fluid_at_ore',
                        position: targetOrePos,
                    });
                    return;
                }

                const canDig =
                    typeof this.bot.canDigBlock === 'function'
                        ? this.bot.canDigBlock(blockToMine)
                        : true;
                if (
                    !canDig ||
                    (!approached && !this._canDigFromCurrentPos(blockToMine))
                ) {
                    this._unreachableOres.add(this._posKey(targetOrePos));
                    continue;
                }

                await this._equipBestToolForBlock(blockToMine);
                this._assertSafeToContinue();

                if (typeof this.bot.dig === 'function') {
                    const dug = await this._digBlockSafely(blockToMine);
                    if (!dug) {
                        this._unreachableOres.add(this._posKey(targetOrePos));
                        continue;
                    }
                }
            }

            // PHASE 3: Collect drops using GoalBlock
            const afterMineBlock = this.bot.blockAt(targetOrePos);
            if (!afterMineBlock || afterMineBlock.boundingBox === 'empty') {
                const collectPos = this._getSafeDropCollectionPos(targetOrePos);
                if (collectPos && goals && goals.GoalBlock) {
                    const collectGoal = new goals.GoalBlock(
                        collectPos.x,
                        collectPos.y,
                        collectPos.z,
                    );
                    try {
                        await this._gotoGoalSafely(collectGoal, {
                            timeoutMs: this.config.corridorStepTimeoutMs,
                        });
                    } catch (_) {
                        // Ignore if pathfinder cannot reach high ceiling pockets
                    }
                    if (this.bot.pathfinder) {
                        this.bot.pathfinder.setGoal(null);
                    }
                    if (typeof this.bot.clearControlStates === 'function') {
                        this.bot.clearControlStates();
                    }
                }
            }

            await this._sleep(this.config.dropCollectDelayMs);
            this._assertSafeToContinue();
        }

        if (this.active && this.state === MinerState.MINING_ORES) {
            this._transition(MinerState.RETURN_TO_ANCHOR);
        }
    }

    /**
     * State 4: RETURN_TO_ANCHOR
     * Pathfinds back to cached tunnel anchor position after clearing all detected ores.
     */
    async _handleReturnToAnchorState() {
        this._assertSafeToContinue();

        if (!this.anchorPos) {
            this.anchorPos = this._getFlooredPos();
        }

        if (!this._isSafeStandPosition(this.anchorPos)) {
            const safeAnchor = this._findSafeAnchorNear(this.anchorPos);
            if (safeAnchor) {
                this.bot.chat(
                    `[Miner] Tunnel anchor floor is missing; adjusting anchor to (${safeAnchor.x}, ${safeAnchor.y}, ${safeAnchor.z}).`,
                );
                this.anchorPos = safeAnchor;
            }
        }

        this.bot.chat(
            `[Miner] Returning to tunnel anchor (${this.anchorPos.x}, ${this.anchorPos.y}, ${this.anchorPos.z}).`,
        );

        if (goals && goals.GoalBlock) {
            const anchorGoal = new goals.GoalBlock(
                this.anchorPos.x,
                this.anchorPos.y,
                this.anchorPos.z,
            );
            let reachedAnchor = false;
            try {
                reachedAnchor = await this._gotoGoalSafely(anchorGoal);
            } catch (err) {
                if (
                    !this.active ||
                    this.state === MinerState.EMERGENCY_STOP
                ) {
                    throw err;
                }
                reachedAnchor = false;
            }
            if (!reachedAnchor) {
                this._assertSafeToContinue();
                this.anchorPos = this._getFlooredPos();
                this.bot.chat(
                    `[Miner] Could not reach old anchor; continuing from (${this.anchorPos.x}, ${this.anchorPos.y}, ${this.anchorPos.z}).`,
                );
            }
        }
        this._assertSafeToContinue();

        // Restore look orientation along the primary mining vector
        if (this.bot.entity && typeof this.bot.lookAt === 'function') {
            const lookTarget = this.bot.entity.position.offset(
                this.miningVector.x,
                this.bot.entity.height || 1.6,
                this.miningVector.z,
            );
            await this.bot.lookAt(lookTarget, true).catch(() => {});
        }

        // Prepare to excavate the 1x2 corridor forward
        this.corridorStepsCompleted = 0;
        this.blocksSinceLastTorch = 0;
        this._transition(MinerState.DIG_CORRIDOR);
    }

    /**
     * State 5: DIG_CORRIDOR
     * Excavates a 1x2 corridor forward by `config.corridorLength` blocks along `this.miningVector`.
     */
    async _handleDigCorridorState() {
        let stuckAttempts = 0;
        let consecutiveReroutes = 0;

        while (
            this.corridorStepsCompleted < this.config.corridorLength &&
            this.active &&
            this.state === MinerState.DIG_CORRIDOR
        ) {
            this._assertSafeToContinue();

            const currentFootPos = this._getFlooredPos();
            const nextFootPos = new Vec3(
                currentFootPos.x + this.miningVector.x,
                currentFootPos.y,
                currentFootPos.z + this.miningVector.z,
            );
            const nextHeadPos = new Vec3(nextFootPos.x, nextFootPos.y + 1, nextFootPos.z);
            const nextFloorPos = new Vec3(nextFootPos.x, nextFootPos.y - 1, nextFootPos.z);

            // Verify next column does not expose fluids before digging
            if (
                this._hasAdjacentFluid(nextFootPos) ||
                this._hasAdjacentFluid(nextHeadPos)
            ) {
                const fluidHazard =
                    this._findAdjacentFluidDetails(nextFootPos) ||
                    this._findAdjacentFluidDetails(nextHeadPos) || {
                        type: 'FLUID',
                        name: 'water/lava',
                        position: nextFootPos,
                    };
                if (this._tryAvoidFluid(fluidHazard, 0)) {
                    consecutiveReroutes += 1;
                    if (consecutiveReroutes > this.config.maxReroutesPerStep) {
                        this._triggerEmergencyStop(
                            'Unable to find a clear corridor path after repeated reroutes.',
                        );
                        return;
                    }
                    await this._sleep(this.config.stepDelayMs);
                    continue;
                }
                this._triggerHazardEmergency(fluidHazard);
                return;
            }

            // Verify solid floor exists beneath the next step
            const floorBlock = this.bot.blockAt(nextFloorPos);
            const floorStatus = await this._handleFloorCheck(
                nextFloorPos,
                floorBlock,
                0,
            );
            if (floorStatus === 'rerouted') {
                consecutiveReroutes += 1;
                if (consecutiveReroutes > this.config.maxReroutesPerStep) {
                    this._triggerEmergencyStop(
                        'Unable to find a clear corridor path after repeated reroutes.',
                    );
                    return;
                }
                await this._sleep(this.config.stepDelayMs);
                continue;
            }
            if (floorStatus === 'halted') {
                return;
            }

            // Excavate upper (head) and lower (foot) blocks
            const reroutesBeforeExcavate = this._rerouteCount;
            const excavated = await this._excavateCorridorSlice(
                nextFootPos,
                nextHeadPos,
            );
            if (!excavated) {
                if (this._rerouteCount !== reroutesBeforeExcavate) {
                    consecutiveReroutes += 1;
                    if (consecutiveReroutes > this.config.maxReroutesPerStep) {
                        this._triggerEmergencyStop(
                            'Unable to find a clear corridor path after repeated reroutes.',
                        );
                        return;
                    }
                } else {
                    stuckAttempts += 1;
                    if (stuckAttempts >= this.config.maxStuckAttempts) {
                        const rerouted = this._tryAvoidObstacle(
                            {
                                type: 'OBSTACLE',
                                name: 'blocked_corridor',
                                position: nextFootPos,
                            },
                            0,
                        );
                        if (rerouted) {
                            stuckAttempts = 0;
                            consecutiveReroutes += 1;
                            if (
                                consecutiveReroutes >
                                this.config.maxReroutesPerStep
                            ) {
                                this._triggerEmergencyStop(
                                    'Unable to advance corridor after repeated reroutes.',
                                );
                                return;
                            }
                        } else {
                            this._triggerEmergencyStop(
                                `Unable to excavate corridor at (${nextFootPos.x}, ${nextFootPos.y}, ${nextFootPos.z}).`,
                            );
                            return;
                        }
                    }
                }
                await this._sleep(this.config.stepDelayMs);
                continue;
            }
            this._assertSafeToContinue();

            // Advance 1 block forward into the cleared 1x2 slice
            if (goals && goals.GoalBlock) {
                const reroutesBeforeGoto = this._rerouteCount;
                const stepGoal = new goals.GoalBlock(
                    nextFootPos.x,
                    nextFootPos.y,
                    nextFootPos.z,
                );
                const reached = await this._gotoGoalSafely(stepGoal, {
                    timeoutMs: this.config.corridorStepTimeoutMs,
                });
                const afterPos = this._getFlooredPos();
                const moved =
                    afterPos.x !== currentFootPos.x ||
                    afterPos.y !== currentFootPos.y ||
                    afterPos.z !== currentFootPos.z;

                if (!reached || !moved) {
                    if (this._rerouteCount !== reroutesBeforeGoto) {
                        consecutiveReroutes += 1;
                        if (
                            consecutiveReroutes > this.config.maxReroutesPerStep
                        ) {
                            this._triggerEmergencyStop(
                                'Unable to find a clear corridor path after repeated reroutes.',
                            );
                            return;
                        }
                    } else {
                        stuckAttempts += 1;
                        if (stuckAttempts >= this.config.maxStuckAttempts) {
                            const rerouted = this._tryAvoidObstacle(
                                {
                                    type: 'OBSTACLE',
                                    name: 'unreachable_step',
                                    position: nextFootPos,
                                },
                                0,
                            );
                            if (rerouted) {
                                stuckAttempts = 0;
                                consecutiveReroutes += 1;
                                if (
                                    consecutiveReroutes >
                                    this.config.maxReroutesPerStep
                                ) {
                                    this._triggerEmergencyStop(
                                        'Unable to advance corridor after repeated reroutes.',
                                    );
                                    return;
                                }
                            } else {
                                this._triggerEmergencyStop(
                                    `Unable to move into corridor step (${nextFootPos.x}, ${nextFootPos.y}, ${nextFootPos.z}).`,
                                );
                                return;
                            }
                        }
                    }
                    await this._sleep(this.config.stepDelayMs);
                    continue;
                }
            }
            this._assertSafeToContinue();

            stuckAttempts = 0;
            consecutiveReroutes = 0;
            this.corridorStepsCompleted += 1;
            this.blocksSinceLastTorch += 1;

            // Check if an interval torch placement is due (every 6-8 blocks in NO_ORES flow)
            if (
                this.cycleMode === 'NO_ORES' &&
                this.blocksSinceLastTorch >= this.config.torchInterval &&
                this.corridorStepsCompleted < this.config.corridorLength
            ) {
                this.postTorchState = MinerState.DIG_CORRIDOR;
                this._transition(MinerState.PLACE_TORCH);
                return;
            }
        }

        // Completed corridor run
        if (this.active && this.state === MinerState.DIG_CORRIDOR) {
            if (this.corridorStepsCompleted > 0) {
                this._unreachableOres.clear();
            }
            if (
                this.cycleMode === 'ORES_FOUND' ||
                this.blocksSinceLastTorch > 0
            ) {
                this.postTorchState = MinerState.SCANNING;
                this._transition(MinerState.PLACE_TORCH);
            } else {
                this._transition(MinerState.SCANNING);
            }
        }
    }

    /**
     * State 6: PLACE_TORCH
     * Places a torch at the bot's current standing position (floor or tunnel wall).
     */
    async _handlePlaceTorchState() {
        this._assertSafeToContinue();

        const items = this.bot.inventory?.items?.() || [];
        const torchItem = items.find((item) => item.name === 'torch');
        if (!torchItem) {
            this._triggerDepletionHalt('torch');
            return;
        }

        if (typeof this.bot.equip === 'function') {
            await this.bot.equip(torchItem, 'hand');
        }

        const entityPos = this.bot.entity?.position || new Vec3(0, 64, 0);
        const footPos = entityPos.floored();
        const placed = await this._tryPlaceTorchAtStandingPos(footPos);

        if (!placed) {
            this.bot.chat(
                `[Miner] Warning: Could not find valid surface for torch at (${footPos.x}, ${footPos.y}, ${footPos.z}).`,
            );
        }

        this.blocksSinceLastTorch = 0;

        // Verify torch inventory did not drop to 0 after placement
        const depletedItem = this._checkRuntimeDepletion();
        if (depletedItem) {
            this._triggerDepletionHalt(depletedItem);
            return;
        }

        this._transition(this.postTorchState || MinerState.SCANNING);
    }

    // ===========================================================================
    // EXCAVATION, TORCH & NAVIGATION HELPERS
    // ===========================================================================

    /**
     * Excavates a list of positions (top-down) for a staircase step, looping until clear of falling blocks.
     * @param {Vec3[]} positions
     */
    async _excavateStairStep(positions, dy = 0) {
        let attempts = 0;
        const maxAttempts = 12;

        if (this.bot.pathfinder) {
            this.bot.pathfinder.setGoal(null);
        }
        if (typeof this.bot.clearControlStates === 'function') {
            this.bot.clearControlStates();
        }
        await this._waitForBotStable();

        while (
            attempts < maxAttempts &&
            this.active &&
            this.state !== MinerState.EMERGENCY_STOP
        ) {
            this._assertSafeToContinue();

            let dugAny = false;
            for (const pos of positions) {
                const block = this.bot.blockAt(pos);
                const needsDig =
                    block &&
                    block.boundingBox !== 'empty' &&
                    block.name !== 'torch' &&
                    block.name !== 'wall_torch';
                if (!needsDig) continue;

                if (this._hasAdjacentFluid(pos)) {
                    const hazard = this._findAdjacentFluidDetails(pos) || {
                        type: 'FLUID',
                        name: 'water/lava',
                        position: pos,
                    };
                    if (this._tryAvoidFluid(hazard, dy)) {
                        return false;
                    }
                    this._triggerHazardEmergency(hazard);
                    return false;
                }

                await this._equipBestToolForBlock(block);
                if (typeof this.bot.dig === 'function') {
                    const dug = await this._digBlockSafely(block);
                    if (!dug) {
                        return false;
                    }
                }
                dugAny = true;
            }

            if (!dugAny) {
                return true;
            }

            attempts += 1;
            await this._sleep(100);
        }

        return positions.every((pos) => {
            const block = this.bot.blockAt(pos);
            return (
                !block ||
                block.boundingBox === 'empty' ||
                block.name === 'torch' ||
                block.name === 'wall_torch'
            );
        });
    }

    /**
     * Excavates the 1x2 column at (footPos, headPos), looping until clear of falling blocks.
     * @param {Vec3} footPos
     * @param {Vec3} headPos
     * @returns {Promise<boolean>} false if rerouted around lava or aborted
     */
    async _excavateCorridorSlice(footPos, headPos) {
        let attempts = 0;
        const maxAttempts = 12;

        if (this.bot.pathfinder) {
            this.bot.pathfinder.setGoal(null);
        }
        if (typeof this.bot.clearControlStates === 'function') {
            this.bot.clearControlStates();
        }
        await this._waitForBotStable();

        while (
            attempts < maxAttempts &&
            this.active &&
            this.state !== MinerState.EMERGENCY_STOP
        ) {
            this._assertSafeToContinue();

            const headBlock = this.bot.blockAt(headPos);
            const footBlock = this.bot.blockAt(footPos);

            const headNeedsDig =
                headBlock &&
                headBlock.boundingBox !== 'empty' &&
                headBlock.name !== 'torch' &&
                headBlock.name !== 'wall_torch';
            const footNeedsDig =
                footBlock &&
                footBlock.boundingBox !== 'empty' &&
                footBlock.name !== 'torch' &&
                footBlock.name !== 'wall_torch';

            if (!headNeedsDig && !footNeedsDig) {
                return true;
            }

            if (headNeedsDig) {
                if (this._hasAdjacentFluid(headPos)) {
                    const hazard = this._findAdjacentFluidDetails(headPos);
                    if (this._tryAvoidFluid(hazard, 0)) {
                        return false;
                    }
                    this._triggerHazardEmergency(hazard);
                    return false;
                }
                await this._equipBestToolForBlock(headBlock);
                if (typeof this.bot.dig === 'function') {
                    const dug = await this._digBlockSafely(headBlock);
                    if (!dug) {
                        return false;
                    }
                }
            }

            if (footNeedsDig) {
                const refreshedFoot = this.bot.blockAt(footPos);
                if (refreshedFoot && refreshedFoot.boundingBox !== 'empty') {
                    if (this._hasAdjacentFluid(footPos)) {
                        const hazard = this._findAdjacentFluidDetails(footPos);
                        if (this._tryAvoidFluid(hazard, 0)) {
                            return false;
                        }
                        this._triggerHazardEmergency(hazard);
                        return false;
                    }
                    await this._equipBestToolForBlock(refreshedFoot);
                    if (typeof this.bot.dig === 'function') {
                        const dug = await this._digBlockSafely(refreshedFoot);
                        if (!dug) {
                            return false;
                        }
                    }
                }
            }

            attempts += 1;
            await this._sleep(100);
        }

        const remainingHead = this.bot.blockAt(headPos);
        const remainingFoot = this.bot.blockAt(footPos);
        const headClear =
            !remainingHead ||
            remainingHead.boundingBox === 'empty' ||
            remainingHead.name === 'torch' ||
            remainingHead.name === 'wall_torch';
        const footClear =
            !remainingFoot ||
            remainingFoot.boundingBox === 'empty' ||
            remainingFoot.name === 'torch' ||
            remainingFoot.name === 'wall_torch';
        return headClear && footClear;
    }

    /**
     * Checks if the bot can dig and see `block` from its current standing position without moving.
     * @param {import('prismarine-block').Block} block
     * @returns {boolean}
     */
    _canDigFromCurrentPos(block) {
        if (!block || !this.bot.entity || !this.bot.entity.position) return false;
        const eyePos = this.bot.entity.position.offset(
            0,
            this.bot.entity.height || 1.6,
            0,
        );
        const blockCenter = block.position.offset(0.5, 0.5, 0.5);
        if (eyePos.distanceTo(blockCenter) > 4.2) return false;
        const canDig = typeof this.bot.canDigBlock === 'function'
            ? this.bot.canDigBlock(block)
            : true;
        const canSee = typeof this.bot.canSeeBlock === 'function'
            ? this.bot.canSeeBlock(block)
            : true;
        return canDig && canSee;
    }

    /**
     * Waits briefly until the bot velocity has settled.
     */
    async _waitForBotStable() {
        const maxChecks = 6;
        for (let i = 0; i < maxChecks; i++) {
            if (!this.bot.entity) return;
            const vel = this.bot.entity.velocity || { x: 0, z: 0 };
            const horizSpeedSq = vel.x * vel.x + vel.z * vel.z;
            if (this.bot.entity.onGround !== false && horizSpeedSq < 0.005) {
                return;
            }
            await this._sleep(35);
        }
    }

    /**
     * Finds a safe standing block at or directly beneath `orePos` for drop collection.
     * @param {Vec3} orePos
     * @returns {Vec3 | null}
     */
    _getSafeDropCollectionPos(orePos) {
        for (let dy = 0; dy >= -3; dy--) {
            const standPos = orePos.offset(0, dy, 0);
            const floorPos = standPos.offset(0, -1, 0);
            const standBlock = this.bot.blockAt(standPos);
            const floorBlock = this.bot.blockAt(floorPos);

            if (
                standBlock &&
                standBlock.boundingBox === 'empty' &&
                floorBlock &&
                floorBlock.boundingBox === 'block' &&
                !this.config.fluidBlocks.has(floorBlock.name)
            ) {
                return standPos;
            }
        }
        return null;
    }

    /**
     * Attempts to place a torch on the floor or adjacent wall at `footPos`.
     * @param {Vec3} footPos
     * @returns {Promise<boolean>}
     */
    async _tryPlaceTorchAtStandingPos(footPos) {
        const currentBlock = this.bot.blockAt(footPos);
        if (
            currentBlock &&
            (currentBlock.name === 'torch' ||
                currentBlock.name === 'wall_torch')
        ) {
            return true;
        }

        const leftX = -this.miningVector.z;
        const leftZ = this.miningVector.x;
        const rightX = this.miningVector.z;
        const rightZ = -this.miningVector.x;

        const candidates = [
            [new Vec3(footPos.x, footPos.y - 1, footPos.z), new Vec3(0, 1, 0)],
            [new Vec3(footPos.x + leftX, footPos.y, footPos.z + leftZ), new Vec3(rightX, 0, rightZ)],
            [new Vec3(footPos.x + rightX, footPos.y, footPos.z + rightZ), new Vec3(leftX, 0, leftZ)],
            [
                new Vec3(footPos.x - this.miningVector.x, footPos.y - 1, footPos.z - this.miningVector.z),
                new Vec3(0, 1, 0),
            ],
        ];

        for (const [refPos, faceVec] of candidates) {
            const refBlock = this.bot.blockAt(refPos);
            if (refBlock && refBlock.boundingBox === 'block') {
                try {
                    if (typeof this.bot.placeBlock === 'function') {
                        await this.bot.placeBlock(refBlock, faceVec);
                        return true;
                    }
                } catch (_) {
                    // Try next candidate surface
                }
            }
        }

        return false;
    }

    /**
     * Fixes minecraft-data 1.20.5+/1.21+ ore material discrepancy.
     */
    _patchRegistryMaterials() {
        const registry = this.bot.registry;
        if (!registry || !registry.materials) return;

        const pickaxeMultipliers = registry.materials['mineable/pickaxe'];
        if (!pickaxeMultipliers) return;

        for (const key of Object.keys(registry.materials)) {
            if (key.startsWith('incorrect_for_')) {
                registry.materials[key] = { ...pickaxeMultipliers };
            }
        }

        for (const oreName of this.config.valuableOres) {
            const blockDef = registry.blocksByName?.[oreName];
            if (blockDef) {
                blockDef.material = 'mineable/pickaxe';
            }
        }
    }

    /**
     * Configures mineflayer-pathfinder Movements for safe underground navigation.
     */
    _configurePathfinderMovements() {
        this._patchRegistryMaterials();
        if (!this.bot.pathfinder) return;

        this.bot.pathfinder.bestHarvestTool = (block) => {
            if (!block) return null;
            const category = this.config.shovelBlocks.has(block.name)
                ? 'shovel'
                : 'pickaxe';
            const tools = this._getTools(category);
            if (tools.length > 0) {
                return tools[0];
            }

            const availableTools = this.bot.inventory?.items?.() || [];
            const effects = this.bot.entity?.effects || {};
            let fastest = Number.MAX_VALUE;
            let bestTool = null;

            for (const tool of availableTools) {
                const rawEnchants = tool?.enchants;
                const enchants = Array.isArray(rawEnchants)
                    ? rawEnchants
                    : Array.isArray(rawEnchants?.enchantments)
                      ? rawEnchants.enchantments.map((e) => ({
                            name:
                                this.bot.registry?.enchantments?.[e.id]?.name ||
                                null,
                            lvl: e.level ?? e.lvl ?? 1,
                        }))
                      : [];
                if (typeof block.digTime === 'function') {
                    const digTime = block.digTime(
                        tool ? tool.type : null,
                        false,
                        false,
                        false,
                        enchants,
                        effects,
                    );
                    if (digTime < fastest) {
                        fastest = digTime;
                        bestTool = tool;
                    }
                }
            }
            return bestTool;
        };

        if (typeof Movements === 'function') {
            const movements = new Movements(this.bot);
            movements.canDig = true;
            movements.allow1by1towers = false;
            movements.allowFreeMotion = false;
            movements.allowParkour = false;
            movements.allowSprinting = false;
            movements.dontCreateFlow = true;
            movements.dontMineUnderFallingBlock = false;
            movements.scafoldingBlocks = [];
            if (typeof this.bot.pathfinder.setMovements === 'function') {
                this.bot.pathfinder.setMovements(movements);
            }
        }
    }

    /**
     * Returns the bot's current floored block coordinates as a fresh Vec3.
     * @returns {Vec3}
     */
    _getFlooredPos() {
        const entityPos = this.bot.entity?.position || new Vec3(0, 64, 0);
        if (typeof entityPos.floored === 'function') {
            const floored = entityPos.floored();
            return new Vec3(floored.x, floored.y, floored.z);
        }
        return new Vec3(
            Math.floor(entityPos.x),
            Math.floor(entityPos.y),
            Math.floor(entityPos.z),
        );
    }

    /**
     * Converts a Vec3 position to a stable integer coordinate key.
     * @param {Vec3} pos
     * @returns {string}
     */
    _posKey(pos) {
        const floored = typeof pos?.floored === 'function' ? pos.floored() : pos;
        return `${Math.floor(floored.x)},${Math.floor(floored.y)},${Math.floor(floored.z)}`;
    }

    /**
     * Wraps `bot.dig(block, true)` with a timeout and abort awareness so a missed
     * blockUpdate (e.g. chunk unload) cannot freeze the FSM indefinitely.
     * @param {import('prismarine-block').Block} block
     * @returns {Promise<boolean>} true if digging completed, false if timed out
     */
    async _digBlockSafely(block) {
        this._assertSafeToContinue();
        if (!block || typeof this.bot.dig !== 'function') {
            return true;
        }

        let expectedMs = 0;
        if (typeof this.bot.digTime === 'function') {
            try {
                const computed = this.bot.digTime(block);
                if (
                    typeof computed === 'number' &&
                    Number.isFinite(computed) &&
                    computed > 0
                ) {
                    expectedMs = computed;
                }
            } catch (_) {
                // Fall back to default buffer
            }
        }

        const timeoutMs = expectedMs + this.config.digTimeoutMs;
        let timedOut = false;
        let settled = false;
        let timeoutId = null;
        const signal = this.abortController?.signal;

        const cancelDig = () => {
            try {
                if (typeof this.bot.stopDigging === 'function') {
                    this.bot.stopDigging();
                }
            } catch (_) {
                // Ignore stopDigging errors
            }
        };

        await new Promise((resolve, reject) => {
            let onAbort = null;

            const cleanup = () => {
                if (timeoutId) {
                    clearTimeout(timeoutId);
                    timeoutId = null;
                }
                if (signal && onAbort) {
                    signal.removeEventListener('abort', onAbort);
                    onAbort = null;
                }
            };

            const finish = (err = null) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (err) {
                    reject(err);
                } else {
                    resolve();
                }
            };

            onAbort = () => {
                cancelDig();
                finish(new Error('Mining operation aborted.'));
            };
            if (signal) {
                if (signal.aborted) {
                    onAbort();
                    return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
            }

            if (timeoutMs > 0) {
                timeoutId = setTimeout(() => {
                    timedOut = true;
                    cancelDig();
                    finish();
                }, timeoutMs);
                if (typeof timeoutId.unref === 'function') {
                    timeoutId.unref();
                }
            }

            Promise.resolve()
                .then(() => this.bot.dig(block, true))
                .then(
                    () => finish(),
                    (err) => finish(err),
                );
        });

        this._assertSafeToContinue();
        return !timedOut;
    }

    /**
     * Wraps pathfinder goto with emergency check, timeout/stall recovery, and
     * post-completion goal verification (handling pathfinder's silent `path: []`
     * resolution and stuck locks).
     * Returns false if navigation was rerouted, stalled, timed out, or did not reach the goal.
     * @param {import('mineflayer-pathfinder').goals.Goal} goal
     * @param {{ timeoutMs?: number, stallTimeoutMs?: number }} [options]
     * @returns {Promise<boolean>}
     */
    async _gotoGoalSafely(goal, options = {}) {
        this._assertSafeToContinue();
        const reroutesBefore = this._rerouteCount;
        if (
            !this.bot.pathfinder ||
            typeof this.bot.pathfinder.goto !== 'function'
        ) {
            return true;
        }

        const timeoutMs = options.timeoutMs ?? this.config.gotoTimeoutMs;
        const stallTimeoutMs =
            options.stallTimeoutMs ?? this.config.gotoStallTimeoutMs;

        let noPathStatus = null;
        const onPathUpdate = (results) => {
            if (
                results &&
                (results.status === 'noPath' || results.status === 'timeout')
            ) {
                noPathStatus = results.status;
            }
        };
        if (typeof this.bot.on === 'function') {
            this.bot.on('path_update', onPathUpdate);
        }

        let timedOut = false;
        let settled = false;
        let timeoutId = null;
        let stallIntervalId = null;
        const signal = this.abortController?.signal;

        const clearPathfinder = () => {
            try {
                if (typeof this.bot.pathfinder.setGoal === 'function') {
                    this.bot.pathfinder.setGoal(null);
                }
            } catch (_) {
                // Ignore pathfinder cleanup errors
            }
            if (typeof this.bot.clearControlStates === 'function') {
                this.bot.clearControlStates();
            }
        };

        try {
            await new Promise((resolve, reject) => {
                let onAbort = null;

                const cleanup = () => {
                    if (timeoutId) {
                        clearTimeout(timeoutId);
                        timeoutId = null;
                    }
                    if (stallIntervalId) {
                        clearInterval(stallIntervalId);
                        stallIntervalId = null;
                    }
                    if (signal && onAbort) {
                        signal.removeEventListener('abort', onAbort);
                        onAbort = null;
                    }
                };

                const finish = (err = null) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    if (err) {
                        reject(err);
                    } else {
                        resolve();
                    }
                };

                onAbort = () => {
                    clearPathfinder();
                    finish(new Error('Mining operation aborted.'));
                };
                if (signal) {
                    if (signal.aborted) {
                        onAbort();
                        return;
                    }
                    signal.addEventListener('abort', onAbort, { once: true });
                }

                if (timeoutMs > 0) {
                    timeoutId = setTimeout(() => {
                        timedOut = true;
                        clearPathfinder();
                        finish();
                    }, timeoutMs);
                    if (typeof timeoutId.unref === 'function') {
                        timeoutId.unref();
                    }
                }

                if (stallTimeoutMs > 0 && this.bot.entity?.position) {
                    let lastPos = new Vec3(
                        this.bot.entity.position.x,
                        this.bot.entity.position.y,
                        this.bot.entity.position.z,
                    );
                    let lastDigKey = this.bot.targetDigBlock?.position
                        ? this._posKey(this.bot.targetDigBlock.position)
                        : null;
                    let lastProgressAt = Date.now();
                    const pollMs = Math.min(
                        500,
                        Math.max(50, Math.floor(stallTimeoutMs / 4)),
                    );

                    stallIntervalId = setInterval(() => {
                        if (
                            !this.active ||
                            this.state === MinerState.EMERGENCY_STOP
                        ) {
                            clearPathfinder();
                            finish(new Error('Mining operation aborted.'));
                            return;
                        }
                        const curPos = this.bot.entity?.position;
                        if (curPos) {
                            const dx = curPos.x - lastPos.x;
                            const dy = curPos.y - lastPos.y;
                            const dz = curPos.z - lastPos.z;
                            if (dx * dx + dy * dy + dz * dz > 0.0225) {
                                lastPos = new Vec3(
                                    curPos.x,
                                    curPos.y,
                                    curPos.z,
                                );
                                lastProgressAt = Date.now();
                            }
                        }
                        const curDigKey = this.bot.targetDigBlock?.position
                            ? this._posKey(this.bot.targetDigBlock.position)
                            : null;
                        if (curDigKey && curDigKey !== lastDigKey) {
                            lastDigKey = curDigKey;
                            lastProgressAt = Date.now();
                        } else if (!curDigKey) {
                            lastDigKey = null;
                        }

                        if (Date.now() - lastProgressAt >= stallTimeoutMs) {
                            timedOut = true;
                            clearPathfinder();
                            finish();
                        }
                    }, pollMs);
                    if (typeof stallIntervalId.unref === 'function') {
                        stallIntervalId.unref();
                    }
                }

                Promise.resolve()
                    .then(() => this.bot.pathfinder.goto(goal))
                    .then(
                        () => finish(),
                        (err) => finish(err),
                    );
            });
        } catch (err) {
            if (
                this._rerouteCount !== reroutesBefore &&
                this.active &&
                this.state !== MinerState.EMERGENCY_STOP &&
                err?.message?.includes('goal was changed')
            ) {
                return false;
            }
            if (
                this.active &&
                this.state !== MinerState.EMERGENCY_STOP &&
                (err?.name === 'NoPath' ||
                    err?.name === 'Timeout' ||
                    err?.name === 'PathStopped')
            ) {
                clearPathfinder();
                return false;
            }
            throw err;
        } finally {
            if (typeof this.bot.removeListener === 'function') {
                this.bot.removeListener('path_update', onPathUpdate);
            }
        }

        this._assertSafeToContinue();

        if (timedOut || noPathStatus) {
            clearPathfinder();
            return false;
        }

        if (typeof goal?.isEnd === 'function' && this.bot.entity?.position) {
            const floored = this._getFlooredPos();
            const atGoal =
                goal.isEnd(floored) ||
                goal.isEnd(new Vec3(floored.x, floored.y + 1, floored.z));
            if (!atGoal) {
                clearPathfinder();
                return false;
            }
        }

        return true;
    }

    // ===========================================================================
    // SAFETY POLICIES: TOOL/TORCH DEPLETION & HAZARD DETECTION
    // ===========================================================================

    /**
     * Checks if any mandatory resource has dropped to 0.
     * @returns {string | null}
     */
    _checkRuntimeDepletion() {
        if (this._getTools('pickaxe').length === 0) return 'pickaxe';
        if (
            this.targetOreFilter === 'debris' &&
            !this._hasHighTierPickaxe()
        ) {
            return 'diamond or netherite pickaxe';
        }
        if (this._getTools('shovel').length === 0) return 'shovel';
        if (this._getTorchCount() === 0) return 'torch';
        return null;
    }

    /**
     * Halts all actions upon tool breakage or torch depletion.
     * @param {string} depletedResource
     */
    _triggerDepletionHalt(depletedResource) {
        if (this.state === MinerState.EMERGENCY_STOP || !this.active) return;
        this.active = false;
        this._transition(MinerState.EMERGENCY_STOP);
        this._haltPhysicalActions();
        this.bot.chat(
            `[Miner] RUNTIME DEPLETION HALT: Out of ${depletedResource} (0 remaining)! Aborting mining command immediately.`,
        );
    }

    /**
     * Inspects forward volume for lava, water, or hostile mobs.
     * @param {Vec3} [vector]
     * @returns {{ type: string, name: string, position: Vec3 } | null}
     */
    _detectHazards(vector = this.miningVector) {
        if (!this.bot.entity || !this.bot.entity.position) return null;

        const botPos = this.bot.entity.position.floored ? this.bot.entity.position.floored() : this.bot.entity.position;
        const forward = vector || new Vec3(0, 0, -1);
        const forwardX = forward.x || 0;
        const forwardZ = forward.z || 0;
        const lateralX = -forwardZ;
        const lateralZ = forwardX;
        const range = this.config.forwardHazardRange;

        for (let dist = 1; dist <= range; dist++) {
            for (let dy = -2; dy <= 2; dy++) {
                for (let lat = -1; lat <= 1; lat++) {
                    const checkPos = new Vec3(
                        botPos.x + forwardX * dist + lateralX * lat,
                        botPos.y + dy,
                        botPos.z + forwardZ * dist + lateralZ * lat,
                    );

                    const block = typeof this.bot.blockAt === 'function' ? this.bot.blockAt(checkPos) : null;
                    if (block && this.config.fluidBlocks.has(block.name)) {
                        const isLava = block.name.includes('lava');
                        if (!isLava && (lat !== 0 || dy < -1)) {
                            continue;
                        }
                        return {
                            type: isLava ? 'LAVA' : 'WATER',
                            name: block.name,
                            position: checkPos,
                        };
                    }
                }
            }
        }

        const entities = Object.values(this.bot.entities || {});
        for (const entity of entities) {
            if (!entity || entity === this.bot.entity || !entity.position)
                continue;
            if (!this._isHostileEntity(entity)) continue;

            const distance = entity.position.distanceTo(
                this.bot.entity.position,
            );
            if (distance <= this.config.mobDangerRadius) {
                return {
                    type: 'HOSTILE_MOB',
                    name: entity.name || entity.displayName || 'hostile_mob',
                    position: entity.position.floored ? entity.position.floored() : entity.position,
                };
            }
        }

        return null;
    }

    /**
     * Checks whether pos or adjacent neighbors have fluid.
     * @param {Vec3} pos
     * @returns {boolean}
     */
    _hasAdjacentFluid(pos) {
        return this._findAdjacentFluidDetails(pos) !== null;
    }

    /**
     * Returns fluid hazard details if present.
     * @param {Vec3} pos
     * @returns {{ type: string, name: string, position: Vec3 } | null}
     */
    _findAdjacentFluidDetails(pos) {
        const offsets = [
            [0, 0, 0],
            [1, 0, 0],
            [-1, 0, 0],
            [0, 1, 0],
            [0, -1, 0],
            [0, 0, 1],
            [0, 0, -1],
        ];

        for (const [dx, dy, dz] of offsets) {
            const checkPos = new Vec3(pos.x + dx, pos.y + dy, pos.z + dz);
            const block = typeof this.bot.blockAt === 'function' ? this.bot.blockAt(checkPos) : null;
            if (block && this.config.fluidBlocks.has(block.name)) {
                return {
                    type: block.name.includes('lava') ? 'LAVA' : 'WATER',
                    name: block.name,
                    position: checkPos,
                };
            }
        }
        return null;
    }

    /**
     * Determines whether an entity is hostile.
     * @param {import('prismarine-entity').Entity} entity
     * @returns {boolean}
     */
    _isHostileEntity(entity) {
        if (entity.type === 'hostile' || entity.kind === 'Hostile mobs') {
            return true;
        }
        const name = (entity.name || entity.username || '').toLowerCase();
        return this.config.hostileMobNames.has(name);
    }

    /**
     * Triggers hazard emergency stop.
     * @param {{ type: string, name: string, position: Vec3 }} hazard
     */
    _triggerHazardEmergency(hazard) {
        if (this.state === MinerState.EMERGENCY_STOP || !this.active) return;
        this.active = false;
        this._transition(MinerState.EMERGENCY_STOP);
        this._haltPhysicalActions();

        const { x, y, z } = hazard.position;
        this.bot.chat(
            `[Miner] EMERGENCY STOP! Hazard detected: ${hazard.type} (${hazard.name}) at (${x}, ${y}, ${z}). Entering safe idle state.`,
        );
    }

    /**
     * Generic emergency stop.
     * @param {string} reason
     */
    _triggerEmergencyStop(reason) {
        if (this.state === MinerState.EMERGENCY_STOP || !this.active) return;
        this.active = false;
        this._transition(MinerState.EMERGENCY_STOP);
        this._haltPhysicalActions();
        this.bot.chat(`[Miner] EMERGENCY STOP: ${reason}`);
    }

    /**
     * Finds a safe cardinal detour direction (right, left, or reverse) free of
     * lava, water, hostile mobs, and unsafe floors.
     * @param {Vec3} currentFootPos
     * @param {number} [dy=0]
     * @returns {Vec3 | null}
     */
    _findSafeBypassDirection(currentFootPos, dy = 0) {
        const cur = this.miningVector || new Vec3(0, 0, -1);
        const fx = cur.x || 0;
        const fz = cur.z || 0;

        const candidates = [
            new Vec3(-fz || 0, 0, fx || 0), // right turn
            new Vec3(fz || 0, 0, -fx || 0), // left turn
            new Vec3(-fx || 0, 0, -fz || 0), // reverse
        ];

        for (const dir of candidates) {
            if (this._detectHazards(dir)) continue;

            const nextFoot = new Vec3(
                currentFootPos.x + dir.x,
                currentFootPos.y + dy,
                currentFootPos.z + dir.z,
            );
            const nextHead = new Vec3(nextFoot.x, nextFoot.y + 1, nextFoot.z);
            const nextFloor = new Vec3(nextFoot.x, nextFoot.y - 1, nextFoot.z);

            if (
                this._hasAdjacentFluid(nextFoot) ||
                this._hasAdjacentFluid(nextHead)
            ) {
                continue;
            }

            if (dy !== 0) {
                const clearancePos =
                    dy === -1
                        ? new Vec3(nextFoot.x, nextFoot.y + 2, nextFoot.z)
                        : new Vec3(
                              currentFootPos.x,
                              currentFootPos.y + 2,
                              currentFootPos.z,
                          );
                if (this._hasAdjacentFluid(clearancePos)) continue;
            }

            const floorBlock =
                typeof this.bot.blockAt === 'function'
                    ? this.bot.blockAt(nextFloor)
                    : null;
            if (
                !floorBlock ||
                floorBlock.boundingBox === 'empty' ||
                this.config.fluidBlocks.has(floorBlock.name)
            ) {
                continue;
            }

            return dir;
        }

        return null;
    }

    /**
     * Checks whether a standing position has a solid non-fluid floor and no adjacent fluids.
     * @param {Vec3} pos
     * @returns {boolean}
     */
    _isSafeStandPosition(pos) {
        if (!pos || typeof this.bot.blockAt !== 'function') return true;
        const floor = this.bot.blockAt(new Vec3(pos.x, pos.y - 1, pos.z));
        if (
            !floor ||
            floor.boundingBox === 'empty' ||
            this.config.fluidBlocks.has(floor.name)
        ) {
            return false;
        }
        const foot = this.bot.blockAt(pos);
        const head = this.bot.blockAt(new Vec3(pos.x, pos.y + 1, pos.z));
        if (
            (foot && this.config.fluidBlocks.has(foot.name)) ||
            (head && this.config.fluidBlocks.has(head.name))
        ) {
            return false;
        }
        if (
            this._hasAdjacentFluid(pos) ||
            this._hasAdjacentFluid(new Vec3(pos.x, pos.y + 1, pos.z))
        ) {
            return false;
        }
        return true;
    }

    /**
     * Finds the nearest safe standing position around `center` when the anchor floor is missing.
     * @param {Vec3} center
     * @param {number} [maxRadius=4]
     * @returns {Vec3 | null}
     */
    _findSafeAnchorNear(center, maxRadius = 4) {
        let best = null;
        let bestDist = Infinity;

        for (const dy of [0, -1, 1]) {
            for (let dx = -maxRadius; dx <= maxRadius; dx++) {
                for (let dz = -maxRadius; dz <= maxRadius; dz++) {
                    if (dx === 0 && dy === 0 && dz === 0) continue;
                    const candidate = new Vec3(
                        center.x + dx,
                        center.y + dy,
                        center.z + dz,
                    );
                    if (!this._isSafeStandPosition(candidate)) continue;
                    const dist = dx * dx + dy * dy + dz * dz;
                    if (dist < bestDist) {
                        bestDist = dist;
                        best = candidate;
                    }
                }
            }
            if (best) return best;
        }

        return null;
    }

    /**
     * Finds a cheap solid building block in inventory suitable for bridging floor gaps.
     */
    _findBridgeBlock() {
        const items = this.bot.inventory?.items?.() || [];
        return (
            items.find(
                (item) =>
                    item &&
                    item.count > 0 &&
                    this.config.bridgeBlocks.has(item.name),
            ) || null
        );
    }

    /**
     * Attempts to place a building block from inventory into an empty floor gap.
     * @param {Vec3} targetFloorPos
     * @returns {Promise<boolean>}
     */
    async _tryBridgeFloor(targetFloorPos) {
        if (
            typeof this.bot.blockAt !== 'function' ||
            typeof this.bot.placeBlock !== 'function'
        ) {
            return false;
        }

        const existing = this.bot.blockAt(targetFloorPos);
        if (!existing) return false;
        if (
            existing.boundingBox !== 'empty' &&
            !this.config.fluidBlocks.has(existing.name)
        ) {
            return true;
        }

        const bridgeItem = this._findBridgeBlock();
        if (!bridgeItem) return false;

        const dir = this.miningVector || new Vec3(0, 0, -1);
        const bx = -(dir.x || 0);
        const bz = -(dir.z || 0);

        // Prefer placing against the block directly beneath the gap or under the bot's feet
        const neighborOffsets = [
            [0, -1, 0],
            [bx, 0, bz],
            [1, 0, 0],
            [-1, 0, 0],
            [0, 0, 1],
            [0, 0, -1],
        ];

        let refBlock = null;
        let faceVector = null;
        const seen = new Set();

        for (const [dx, dy, dz] of neighborOffsets) {
            const k = `${dx},${dy},${dz}`;
            if (seen.has(k) || (dx === 0 && dy === 0 && dz === 0)) continue;
            seen.add(k);

            const neighbor = this.bot.blockAt(
                new Vec3(
                    targetFloorPos.x + dx,
                    targetFloorPos.y + dy,
                    targetFloorPos.z + dz,
                ),
            );
            if (
                neighbor &&
                neighbor.boundingBox !== 'empty' &&
                !this.config.fluidBlocks.has(neighbor.name)
            ) {
                refBlock = neighbor;
                faceVector = new Vec3(-dx || 0, -dy || 0, -dz || 0);
                break;
            }
        }

        if (!refBlock || !faceVector) return false;

        try {
            if (typeof this.bot.equip === 'function') {
                await this.bot.equip(bridgeItem, 'hand');
            }
            this._assertSafeToContinue();
            await this.bot.placeBlock(refBlock, faceVector);
            this._assertSafeToContinue();
        } catch (_) {
            return false;
        }

        const after = this.bot.blockAt(targetFloorPos);
        return Boolean(
            after &&
                after.boundingBox !== 'empty' &&
                !this.config.fluidBlocks.has(after.name),
        );
    }

    /**
     * Validates the floor beneath the next step. Bridges air gaps when possible,
     * falls back to rerouting around air/lava, and halts only if no safe option exists.
     * @param {Vec3} nextFloorPos
     * @param {import('prismarine-block').Block | null} floorBlock
     * @param {number} [dy=0]
     * @returns {Promise<'ok' | 'rerouted' | 'halted'>}
     */
    async _handleFloorCheck(nextFloorPos, floorBlock, dy = 0) {
        if (
            floorBlock &&
            floorBlock.boundingBox !== 'empty' &&
            !this.config.fluidBlocks.has(floorBlock.name)
        ) {
            return 'ok';
        }

        const isLava = Boolean(floorBlock?.name?.includes('lava'));
        const isFluid = Boolean(
            floorBlock && this.config.fluidBlocks.has(floorBlock.name),
        );
        const floorHazard = {
            type: isLava ? 'LAVA' : isFluid ? 'WATER' : 'FLOOR_HAZARD',
            name: floorBlock ? floorBlock.name : 'void',
            position: nextFloorPos,
        };

        if (isFluid) {
            if (this._tryAvoidObstacle(floorHazard, dy)) {
                return 'rerouted';
            }
            this._triggerHazardEmergency(floorHazard);
            return 'halted';
        }

        // Empty air gap (not unloaded chunk and not water)
        if (floorBlock && !isFluid && floorBlock.boundingBox === 'empty') {
            const bridged = await this._tryBridgeFloor(nextFloorPos);
            if (bridged) {
                this.bot.chat(
                    `[Miner] Bridged floor gap at (${nextFloorPos.x}, ${nextFloorPos.y}, ${nextFloorPos.z}).`,
                );
                return 'ok';
            }

            if (this._tryAvoidObstacle(floorHazard, dy)) {
                return 'rerouted';
            }
        }

        this._triggerHazardEmergency(floorHazard);
        return 'halted';
    }

    /**
     * Attempts to reroute around detected lava or an unbridgeable floor gap instead of halting.
     * Returns true if a safe bypass direction was found and applied.
     * @param {{ type: string, name: string, position: Vec3 }} hazard
     * @param {number} [dy=0]
     * @returns {boolean}
     */
    _tryAvoidObstacle(hazard, dy = 0) {
        if (!this.active || this.state === MinerState.EMERGENCY_STOP) {
            return false;
        }

        if (this.bot.entity?.isInLava || this.bot.entity?.isInWater) {
            return false;
        }

        const entityPos = this.bot.entity?.position || new Vec3(0, 64, 0);
        const currentFootPos = entityPos.floored
            ? entityPos.floored()
            : entityPos;

        const footBlock =
            typeof this.bot.blockAt === 'function'
                ? this.bot.blockAt(currentFootPos)
                : null;
        const headBlock =
            typeof this.bot.blockAt === 'function'
                ? this.bot.blockAt(
                      new Vec3(
                          currentFootPos.x,
                          currentFootPos.y + 1,
                          currentFootPos.z,
                      ),
                  )
                : null;
        if (
            (footBlock && this.config.fluidBlocks.has(footBlock.name)) ||
            (headBlock && this.config.fluidBlocks.has(headBlock.name))
        ) {
            return false;
        }

        const safeDir = this._findSafeBypassDirection(currentFootPos, dy);
        if (!safeDir) {
            return false;
        }

        this._rerouteCount += 1;
        this.miningVector = safeDir;
        const interruptActiveGoal =
            this.state !== MinerState.MINING_ORES &&
            this.state !== MinerState.RETURN_TO_ANCHOR;
        if (interruptActiveGoal) {
            this.anchorPos = new Vec3(
                currentFootPos.x,
                currentFootPos.y,
                currentFootPos.z,
            );
            if (this.bot.pathfinder) {
                this.bot.pathfinder.setGoal(null);
            }
        }

        const { x, y, z } = hazard.position;
        const label =
            hazard.type === 'LAVA'
                ? 'Lava'
                : hazard.type === 'WATER'
                  ? 'Water'
                  : hazard.type === 'OBSTACLE'
                    ? `Blocked path (${hazard.name})`
                    : `Floor gap (${hazard.name})`;
        this.bot.chat(
            `[Miner] ${label} detected at (${x}, ${y}, ${z}). Rerouting to direction (${safeDir.x}, ${safeDir.z}).`,
        );
        return true;
    }

    /**
     * Attempts to reroute around detected lava or water instead of halting.
     * @param {{ type: string, name: string, position: Vec3 }} hazard
     * @param {number} [dy=0]
     * @returns {boolean}
     */
    _tryAvoidFluid(hazard, dy = 0) {
        if (hazard?.type !== 'LAVA' && hazard?.type !== 'WATER') {
            return false;
        }
        return this._tryAvoidObstacle(hazard, dy);
    }

    /**
     * Attempts to reroute around detected lava instead of halting.
     * @param {{ type: string, name: string, position: Vec3 }} hazard
     * @param {number} [dy=0]
     * @returns {boolean}
     */
    _tryAvoidLava(hazard, dy = 0) {
        return this._tryAvoidObstacle(hazard, dy);
    }

    /**
     * Assertion check for emergency conditions.
     */
    _assertSafeToContinue() {
        if (!this.active || this.state === MinerState.EMERGENCY_STOP) {
            throw new Error('Mining operation aborted.');
        }

        const depleted = this._checkRuntimeDepletion();
        if (depleted) {
            this._triggerDepletionHalt(depleted);
            throw new Error(`Resource depleted: ${depleted}`);
        }

        const hazard = this._detectHazards();
        if (hazard) {
            if (this._tryAvoidFluid(hazard)) {
                return;
            }
            this._triggerHazardEmergency(hazard);
            throw new Error(`Hazard detected: ${hazard.type} (${hazard.name})`);
        }
    }

    // ===========================================================================
    // INVENTORY & UTILITY HELPERS
    // ===========================================================================

    /**
     * Returns all items currently owned by the bot, including any item held on
     * the cursor (`selectedItem`) or active hand during slot swaps.
     */
    _getInventoryItems() {
        const items = [...(this.bot.inventory?.items?.() || [])];
        const seenSlots = new Set(
            items
                .filter((item) => item && item.slot !== undefined)
                .map((item) => item.slot),
        );

        const extraItems = [
            this.bot.currentWindow?.selectedItem,
            this.bot.inventory?.selectedItem,
            this.bot.heldItem,
        ];
        for (const extra of extraItems) {
            if (!extra || !extra.name) continue;
            if (extra.slot !== undefined && seenSlots.has(extra.slot)) continue;
            if (extra.slot !== undefined) seenSlots.add(extra.slot);
            items.push(extra);
        }
        return items;
    }

    /**
     * Retrieves all tools of a category sorted from highest tier to lowest.
     * @param {'pickaxe' | 'shovel'} category
     */
    _getTools(category) {
        const items = this._getInventoryItems();
        const suffix = `_${category}`;
        const matching = items.filter(
            (item) => item.name && item.name.endsWith(suffix),
        );

        return matching.sort((a, b) => {
            const tierA = this.config.toolTierOrder.findIndex((t) =>
                a.name.startsWith(t),
            );
            const tierB = this.config.toolTierOrder.findIndex((t) =>
                b.name.startsWith(t),
            );
            return (tierA === -1 ? 99 : tierA) - (tierB === -1 ? 99 : tierB);
        });
    }

    /**
     * Checks whether the bot holds a diamond or netherite pickaxe required for ancient debris.
     * @returns {boolean}
     */
    _hasHighTierPickaxe() {
        const pickaxes = this._getTools('pickaxe');
        return pickaxes.some((item) =>
            this.config.highTierPickaxes.has(item.name),
        );
    }

    /**
     * Counts total torches in the bot's inventory.
     * @returns {number}
     */
    _getTorchCount() {
        const items = this._getInventoryItems();
        return items
            .filter((item) => item.name === 'torch')
            .reduce((sum, item) => sum + (item.count || 1), 0);
    }

    /**
     * Equips best tool for the target block.
     * @param {import('prismarine-block').Block} block
     */
    async _equipBestToolForBlock(block) {
        if (!block) return;

        const category = this.config.shovelBlocks.has(block.name)
            ? 'shovel'
            : 'pickaxe';
        const tools = this._getTools(category);

        if (tools.length === 0) {
            this._triggerDepletionHalt(category);
            throw new Error(`Missing required tool: ${category}`);
        }

        const bestTool = tools[0];
        if (this.bot.heldItem?.slot === bestTool.slot) {
            return;
        }

        if (typeof this.bot.equip === 'function') {
            await this.bot.equip(bestTool, 'hand');
        }
        await this._sleep(50);
    }

    /**
     * Resolves numeric block IDs for active target ores in current version.
     * @returns {number[]}
     */
    _getOreBlockIds() {
        const ids = [];
        const targetOres = this.targetOres || this.config.valuableOres;
        const canMineDebris = this._hasHighTierPickaxe();
        for (const oreName of targetOres) {
            if (oreName === 'ancient_debris' && !canMineDebris) {
                continue;
            }
            const blockDef = this.bot.registry?.blocksByName?.[oreName];
            if (blockDef) {
                ids.push(blockDef.id);
            }
        }
        return ids;
    }

    /**
     * Snaps yaw to nearest cardinal unit vector.
     * @param {number} yaw
     * @returns {Vec3}
     */
    _getCardinalDirection(yaw) {
        const dx = -Math.sin(yaw);
        const dz = -Math.cos(yaw);

        if (Math.abs(dx) > Math.abs(dz)) {
            return new Vec3(Math.sign(dx) || 1, 0, 0);
        }
        return new Vec3(0, 0, Math.sign(dz) || -1);
    }

    /**
     * Sleep helper.
     * @param {number} ms
     * @returns {Promise<void>}
     */
    _sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }
}

/**
 * Mineflayer plugin injector function.
 * @param {import('mineflayer').Bot} bot
 * @param {Partial<typeof DEFAULT_CONFIG>} [options]
 */
function miningPlugin(bot, options = {}) {
    const miner = new AutonomousMiner(bot, options);
    miner.init();
    bot.mining = miner;
    bot.autonomousMiner = miner;
    return miner;
}

miningPlugin.AutonomousMiner = AutonomousMiner;
miningPlugin.MinerState = MinerState;
miningPlugin.DEFAULT_CONFIG = DEFAULT_CONFIG;
miningPlugin.ORE_FILTER_MAP = ORE_FILTER_MAP;

module.exports = miningPlugin;
