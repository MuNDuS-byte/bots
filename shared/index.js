'use strict';

const mineflayer = require('mineflayer');
const { pathfinder, goals } = require('mineflayer-pathfinder');
const { GoalNear, GoalFollow, GoalBlock } = goals;

const DEFAULT_CONNECTION = {
    host: 'MooNDuS.aternos.me',
    port: 17125,
    auth: 'offline',
    version: '1.21.11',
};

const SHARED_COMMANDS = [
    'come',
    'follow',
    'stop follow',
    'sleep',
    'give',
    'boat',
    'cart',
    'portal',
    'inventory',
];

const PORTAL_TIMEOUT_MS = 15000;

function isSharedCommand(command) {
    return SHARED_COMMANDS.includes(command);
}

function isBoat(entity) {
    if (!entity || !entity.name) return false;
    return entity.name.includes('boat') || entity.name.includes('raft');
}

function maxPassengersFor(entity) {
    return entity?.name?.includes('chest') ? 1 : 2;
}

function isAvailableBoat(entity) {
    if (!isBoat(entity)) return false;
    const max = maxPassengersFor(entity);
    if (Array.isArray(entity.passengers) && entity.passengers.length >= max) {
        return false;
    }
    return true;
}

function isMinecart(entity) {
    if (!entity || !entity.name) return false;
    return entity.name === 'minecart';
}

function isAvailableMinecart(entity) {
    if (!isMinecart(entity)) return false;
    if (Array.isArray(entity.passengers) && entity.passengers.length >= 1) {
        return false;
    }
    return true;
}

function createBaseBot(connection, options = {}) {
    const {
        plugins = [],
        helpCommands = [],
        isBotCommand = () => false,
        onCommand = null,
    } = options;

    const fullConnection = { ...DEFAULT_CONNECTION, ...connection };
    const bot = mineflayer.createBot(fullConnection);
    bot.loadPlugin(pathfinder);
    for (const plugin of plugins) {
        bot.loadPlugin(plugin);
    }

    const allHelpCommands = [...SHARED_COMMANDS, ...helpCommands, 'help'];

    let following = false;
    let sleepRequest = 0;
    let giveRequest = 0;
    let giveTask = Promise.resolve();
    let inventoryRequest = 0;
    let boatRequest = 0;
    let minecartRequest = 0;
    let portalRequest = 0;
    let cleanupPortalWait = null;

    function cancelPortal() {
        portalRequest++;
        if (cleanupPortalWait) {
            cleanupPortalWait();
            cleanupPortalWait = null;
        }
    }

    function cancelTasks() {
        giveRequest++;
        sleepRequest++;
        boatRequest++;
        minecartRequest++;
        cancelPortal();
        inventoryRequest++;
        following = false;
        bot.pathfinder.setGoal(null);
    }

    function showHelp() {
        let line = 'Commands:';
        for (const cmd of allHelpCommands) {
            const addition = `${line === 'Commands:' ? ' ' : ', '}${cmd}`;
            if (line.length + addition.length > 180) {
                bot.chat(line);
                line = cmd;
            } else {
                line += addition;
            }
        }
        bot.chat(line);
    }

    async function enterVehicle(
        request,
        username,
        {
            label,
            isMatch,
            isAvailable,
            getRequest,
            bumpRequest,
            prioritizePlayerVehicle = true,
        },
    ) {
        const playerVehicle =
            prioritizePlayerVehicle && username
                ? bot.players[username]?.entity?.vehicle
                : null;
        let vehicle = null;

        if (playerVehicle && isMatch(playerVehicle)) {
            if (playerVehicle.position.distanceTo(bot.entity.position) <= 32) {
                if (!isAvailable(playerVehicle)) {
                    bot.chat(`Your ${label} is already full.`);
                    return;
                }
                vehicle = playerVehicle;
            }
        }

        if (!vehicle) {
            vehicle = bot.nearestEntity(
                (entity) =>
                    isAvailable(entity) &&
                    entity.position.distanceTo(bot.entity.position) <= 32,
            );
        }

        if (!vehicle) {
            bot.chat(`I cannot find a ${label} within 32 blocks.`);
            return;
        }

        try {
            const distance = bot.entity.position.distanceTo(vehicle.position);
            if (distance > 2) {
                const { x, y, z } = vehicle.position;
                await bot.pathfinder.goto(new GoalNear(x, y, z, 2));
                if (request !== getRequest()) return;
            }

            if (vehicle.isValid === false) {
                bot.chat(`The ${label} disappeared.`);
                return;
            }

            if (typeof bot.lookAt === 'function') {
                await bot
                    .lookAt(vehicle.position.offset(0, 0.5, 0), true)
                    .catch(() => {});
            }
            if (request !== getRequest()) return;

            bot.mount(vehicle);
            bot.chat(`I got into the ${label}.`);

            // The command is finished once the bot has sat down: end the task and
            // drop any leftover pathfinder goal so the bot does not keep moving.
            bumpRequest();
            bot.pathfinder.setGoal(null);
        } catch (error) {
            if (request !== getRequest()) return;
            console.error(`Could not get into the ${label}:`, error);
            bot.chat(`I could not reach the ${label}.`);
        }
    }

    function findPortalTarget() {
        const portalBlock = bot.findBlock({
            matching: (block) => block && block.name === 'nether_portal',
            maxDistance: 32,
        });
        if (!portalBlock) return null;

        let targetPos = portalBlock.position;
        for (let i = 0; i < 24; i++) {
            const belowPos = targetPos.offset(0, -1, 0);
            const below = bot.blockAt(belowPos);
            if (below && below.name === 'nether_portal') {
                targetPos = belowPos;
            } else {
                break;
            }
        }
        return targetPos;
    }

    function waitForPortalTeleport(request) {
        return new Promise((resolve) => {
            let settled = false;
            const finish = (teleported) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (typeof bot.removeListener === 'function') {
                    bot.removeListener('spawn', onTeleport);
                    bot.removeListener('respawn', onTeleport);
                }
                if (cleanupPortalWait === onCancel) {
                    cleanupPortalWait = null;
                }
                resolve(teleported);
            };
            const onTeleport = () => finish(true);
            const onCancel = () => finish(false);

            cleanupPortalWait = onCancel;
            bot.on('spawn', onTeleport);
            bot.on('respawn', onTeleport);

            const timer = setTimeout(() => finish(false), PORTAL_TIMEOUT_MS);
            if (typeof timer.unref === 'function') timer.unref();

            if (request !== portalRequest) {
                finish(false);
            }
        });
    }

    async function enterPortal(request) {
        const targetPos = findPortalTarget();
        if (!targetPos) {
            bot.chat('I cannot find a Nether portal within 32 blocks.');
            return;
        }

        try {
            const { x, y, z } = targetPos;
            await bot.pathfinder.goto(new GoalBlock(x, y, z));
            if (request !== portalRequest) return;

            const currentBlock = bot.blockAt(targetPos);
            if (currentBlock && currentBlock.name !== 'nether_portal') {
                bot.chat('The Nether portal disappeared.');
                return;
            }

            bot.pathfinder.setGoal(null);
            if (typeof bot.clearControlStates === 'function') {
                bot.clearControlStates();
            }
            bot.chat('Entering the Nether portal...');

            const teleported = await waitForPortalTeleport(request);
            if (request !== portalRequest) return;

            cancelPortal();
            bot.pathfinder.setGoal(null);
            if (teleported) {
                bot.chat('I went through the Nether portal.');
            } else {
                bot.chat('Portal teleportation timed out.');
            }
        } catch (error) {
            if (request !== portalRequest) return;
            console.error('Could not enter the Nether portal:', error);
            bot.chat('I could not reach the Nether portal.');
        }
    }

    async function showInventory(request) {
        const items = bot.inventory.slots
            .slice(1)
            .filter(Boolean)
            .map((item) => `${item.displayName || item.name} x${item.count}`);

        if (items.length === 0) {
            bot.chat('My inventory is empty.');
            return;
        }

        const messages = [];
        let line = 'Inventory:';
        for (const item of items) {
            const addition = `${line === 'Inventory:' ? ' ' : ', '}${item}`;
            if (line.length + addition.length > 180) {
                messages.push(line);
                line = item;
            } else {
                line += addition;
            }
        }
        messages.push(line);

        for (let i = 0; i < messages.length; i++) {
            if (request !== inventoryRequest) return;
            bot.chat(messages[i]);
            if (i < messages.length - 1) {
                await new Promise((resolve) => setTimeout(resolve, 1000));
            }
        }
    }

    async function give(request) {
        const items = bot.inventory.slots
            .slice(1)
            .filter(
                (item) =>
                    item &&
                    !item.name.endsWith('_axe') &&
                    !bot.registry.foodsByName[item.name],
            );

        for (const item of items) {
            if (request !== giveRequest) return;
            await bot.tossStack(item);
        }
    }

    async function sleep(request) {
        if (bot.isSleeping) {
            bot.chat('I am already sleeping.');
            return;
        }

        const time = bot.time.timeOfDay;
        if (
            !(bot.isRaining && bot.thunderState > 0) &&
            (time < 12541 || time > 23458)
        ) {
            bot.chat('I cannot sleep during the day.');
            return;
        }

        const bed = bot.findBlock({
            matching: (block) => block && bot.isABed(block),
            maxDistance: 30,
        });

        if (!bed) {
            bot.chat('I cannot find a bed within 30 blocks.');
            return;
        }

        try {
            const { x, y, z } = bed.position;
            await bot.pathfinder.goto(new GoalNear(x, y, z, 2));
            if (request !== sleepRequest) return;
            await bot.sleep(bot.blockAt(bed.position) || bed);
            if (request !== sleepRequest && bot.isSleeping) await bot.wake();
        } catch (error) {
            if (request !== sleepRequest) return;

            if (error.message === 'there are monsters nearby') {
                bot.chat('I cannot sleep: monsters are nearby.');
            } else if (
                error.message === "it's not night and it's not a thunderstorm"
            ) {
                bot.chat('I cannot sleep during the day.');
            } else {
                console.error('Could not sleep:', error);
                bot.chat('I cannot sleep here.');
            }
        }
    }

    function handleSharedCommand(username, command) {
        if (command === 'inventory') {
            const request = inventoryRequest;
            void showInventory(request).catch((error) => {
                if (request !== inventoryRequest) return;
                console.error('Could not show inventory:', error);
                bot.chat('I could not show my inventory.');
            });
            return;
        }

        if (command === 'boat') {
            if (bot.isSleeping) {
                bot.chat('I cannot get into a boat while sleeping.');
                return;
            }

            giveRequest++;
            sleepRequest++;
            minecartRequest++;
            cancelPortal();
            following = false;
            bot.pathfinder.setGoal(null);

            const request = ++boatRequest;
            void enterVehicle(request, username, {
                label: 'boat',
                isMatch: isBoat,
                isAvailable: isAvailableBoat,
                getRequest: () => boatRequest,
                bumpRequest: () => {
                    boatRequest++;
                },
            }).catch((error) => {
                if (request !== boatRequest) return;
                console.error('Could not get into the boat:', error);
                bot.chat('I could not reach the boat.');
            });
            return;
        }

        if (command === 'cart') {
            if (bot.isSleeping) {
                bot.chat('I cannot get into a minecart while sleeping.');
                return;
            }

            giveRequest++;
            sleepRequest++;
            boatRequest++;
            cancelPortal();
            following = false;
            bot.pathfinder.setGoal(null);

            const request = ++minecartRequest;
            void enterVehicle(request, username, {
                label: 'minecart',
                isMatch: isMinecart,
                isAvailable: isAvailableMinecart,
                getRequest: () => minecartRequest,
                bumpRequest: () => {
                    minecartRequest++;
                },
                prioritizePlayerVehicle: false,
            }).catch((error) => {
                if (request !== minecartRequest) return;
                console.error('Could not get into the minecart:', error);
                bot.chat('I could not reach the minecart.');
            });
            return;
        }

        if (command === 'portal') {
            if (bot.isSleeping) {
                bot.chat('I cannot enter a portal while sleeping.');
                return;
            }

            giveRequest++;
            sleepRequest++;
            boatRequest++;
            minecartRequest++;
            following = false;
            bot.pathfinder.setGoal(null);

            cancelPortal();
            const request = portalRequest;
            void enterPortal(request).catch((error) => {
                if (request !== portalRequest) return;
                console.error('Could not enter the Nether portal:', error);
                bot.chat('I could not reach the Nether portal.');
            });
            return;
        }

        if (command === 'sleep') {
            giveRequest++;
            boatRequest++;
            minecartRequest++;
            cancelPortal();
            const request = ++sleepRequest;
            following = false;
            bot.pathfinder.setGoal(null);

            void sleep(request).catch((error) => {
                if (request !== sleepRequest) return;
                console.error('Could not sleep:', error);
                bot.chat('I cannot sleep here.');
            });
            return;
        }

        if (command === 'stop follow') {
            giveRequest++;
            boatRequest++;
            minecartRequest++;
            cancelPortal();

            if (following) {
                bot.pathfinder.setGoal(null);
                following = false;
                bot.chat('Stopped following.');
            }
            return;
        }

        if (command === 'give') {
            const request = ++giveRequest;
            sleepRequest++;
            boatRequest++;
            minecartRequest++;
            cancelPortal();
            following = false;
            bot.pathfinder.setGoal(null);

            if (bot.isSleeping) {
                void bot
                    .wake()
                    .catch((error) => console.error('Could not wake:', error));
            }

            giveTask = giveTask
                .catch(() => {})
                .then(() => give(request))
                .catch((error) => {
                    if (request !== giveRequest) return;
                    console.error('Could not drop items:', error);
                    bot.chat('I could not drop all items.');
                });
            return;
        }

        if (command !== 'come' && command !== 'follow') return;

        giveRequest++;
        sleepRequest++;
        boatRequest++;
        minecartRequest++;
        cancelPortal();
        bot.pathfinder.setGoal(null);
        following = false;

        if (bot.isSleeping) {
            void bot
                .wake()
                .catch((error) => console.error('Could not wake:', error));
        }

        const player = bot.players[username]?.entity;
        if (!player) {
            bot.chat(`I cannot see ${username} right now.`);
            return;
        }

        if (command === 'come') {
            const { x, y, z } = player.position;
            following = false;
            bot.pathfinder.setGoal(new GoalNear(x, y, z, 2));
            bot.chat(`Coming to ${username}.`);
        } else {
            following = true;
            bot.pathfinder.setGoal(new GoalFollow(player, 2), true);
            bot.chat(`Following ${username}.`);
        }
    }

    const shared = {
        cancelTasks,
        isSharedCommand,
        handleSharedCommand,
    };

    bot.on('chat', (username, message) => {
        if (username === bot.username) return;

        const command = message.trim().toLowerCase().replace(/\s+/g, ' ');

        if (command === 'help') {
            showHelp();
            return;
        }

        const recognized = isSharedCommand(command) || isBotCommand(command);
        if (!recognized) return;

        inventoryRequest++;

        if (onCommand && onCommand({ bot, username, command, shared })) {
            return;
        }

        handleSharedCommand(username, command);
    });

    if (bot._client && typeof bot._client.on === 'function') {
        // Work around a Mineflayer set_passengers bug where dismounted entities
        // remain in vehicle.passengers when the packet's passengers list shrinks.
        bot._client.on('set_passengers', ({ entityId, passengers }) => {
            const vehicle = entityId === -1 ? null : bot.entities?.[entityId];
            if (!vehicle) return;

            const activeIds = new Set(passengers || []);
            if (Array.isArray(vehicle.passengers)) {
                const kept = [];
                for (const passenger of vehicle.passengers) {
                    if (passenger && activeIds.has(passenger.id)) {
                        kept.push(passenger);
                    } else if (passenger && passenger.vehicle === vehicle) {
                        passenger.vehicle = null;
                    }
                }
                vehicle.passengers = kept;
            }

            if (bot.vehicle === vehicle && !activeIds.has(bot.entity?.id)) {
                bot.vehicle = null;
            }
        });
    }

    bot.on('spawn', () => {
        console.log(
            `Bot ${bot.username} spawned on ${fullConnection.host}:${fullConnection.port}`,
        );
    });

    bot.once('spawn', async () => {
        try {
            const { loader } = await import('mineflayer-auto-eat');
            bot.loadPlugin(loader);
            bot.autoEat.enableAuto();
        } catch (error) {
            console.error('Auto-eat setup error:', error);
        }
    });

    bot.on('error', (error) => {
        console.error('Connection error:', error);
    });

    bot.on('kicked', (reason) => {
        console.error('Kicked:', reason);
    });

    bot.on('end', (reason) => {
        console.log('Disconnected:', reason);
    });

    return bot;
}

module.exports = {
    DEFAULT_CONNECTION,
    SHARED_COMMANDS,
    isSharedCommand,
    createBaseBot,
};
