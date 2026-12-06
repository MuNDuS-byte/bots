'use strict';

const { DEFAULT_CONNECTION, createBaseBot } = require('../shared');
const farmingPlugin = require('./farming');

const {
    DEFAULT_HARVEST_RADIUS,
    FARM_SEARCH_MAX_DISTANCE,
    HOME_NOT_SET_MESSAGE,
    DROPPABLE_CROP_FOODS,
    shouldKeepFarmerItem,
} = farmingPlugin;

const connection = {
    ...DEFAULT_CONNECTION,
    username: 'farmer',
};

function isHarvestCommand(command) {
    return command === 'harvest' || command.startsWith('harvest ');
}

function isPlantCommand(command) {
    return command === 'plant' || command.startsWith('plant ');
}

function isBreedCommand(command) {
    return command === 'breed' || command.startsWith('breed ');
}

function parseHarvestRadius(command) {
    if (command === 'harvest') return { ok: true, radius: DEFAULT_HARVEST_RADIUS };
    const parts = command.split(' ');
    if (parts.length !== 2 || !/^\d+$/.test(parts[1])) {
        return { ok: false, radius: null };
    }
    const radius = Number(parts[1]);
    if (
        !Number.isSafeInteger(radius) ||
        radius < 1 ||
        radius > FARM_SEARCH_MAX_DISTANCE
    ) {
        return { ok: false, radius: null };
    }
    return { ok: true, radius };
}

function parseSingleOptionalArg(command, prefix) {
    if (command === prefix) return { ok: true, arg: null };
    const parts = command.split(' ');
    if (parts.length !== 2 || !parts[1]) {
        return { ok: false, arg: null };
    }
    return { ok: true, arg: parts[1] };
}

createBaseBot(connection, {
    plugins: [farmingPlugin],
    helpCommands: [
        'sethome',
        'farm',
        'stop farm',
        'harvest',
        'harvest <radius>',
        'plant',
        'plant <crop>',
        'breed',
        'breed <animal>',
        'shear',
        'deposit',
    ],
    allowDropFood(item) {
        return Boolean(item && DROPPABLE_CROP_FOODS.has(item.name));
    },
    keepItem(item, bot, context) {
        return shouldKeepFarmerItem(item, bot, context);
    },
    isBotCommand(command) {
        return (
            command === 'sethome' ||
            command === 'farm' ||
            command === 'stop farm' ||
            command === 'shear' ||
            command === 'deposit' ||
            isHarvestCommand(command) ||
            isPlantCommand(command) ||
            isBreedCommand(command)
        );
    },
    onCommand({ bot, command, shared }) {
        if (command === 'stop farm') {
            void bot.farming.stop(true).catch((error) => {
                console.error('Stop farm error:', error);
            });
            return true;
        }

        if (command === 'deposit') {
            if (bot.isSleeping) {
                bot.chat('I cannot deposit items while sleeping.');
                return true;
            }
            if (
                bot.farming?.active &&
                bot.farming?.currentTask === 'deposit'
            ) {
                bot.chat('I am already depositing items.');
                return true;
            }
            if (!bot.farming.hasHome()) {
                bot.chat(HOME_NOT_SET_MESSAGE);
                return true;
            }

            shared.cancelTasks();
            void bot.farming.deposit().catch((error) => {
                console.error('Deposit command error:', error);
            });
            return true;
        }

        if (bot.farming?.active) {
            bot.chat('I am busy. Use "stop farm" first.');
            return true;
        }

        if (command === 'sethome') {
            bot.farming.setHome();
            return true;
        }

        if (command === 'farm') {
            if (bot.isSleeping) {
                bot.chat('I cannot farm while sleeping.');
                return true;
            }
            if (!bot.farming.hasHome()) {
                bot.chat(HOME_NOT_SET_MESSAGE);
                return true;
            }

            shared.cancelTasks();
            void bot.farming.startFarm().catch((error) => {
                console.error('Farm command error:', error);
            });
            return true;
        }

        if (isHarvestCommand(command)) {
            if (bot.isSleeping) {
                bot.chat('I cannot harvest while sleeping.');
                return true;
            }
            if (!bot.farming.hasHome()) {
                bot.chat(HOME_NOT_SET_MESSAGE);
                return true;
            }

            const parsed = parseHarvestRadius(command);
            if (!parsed.ok) {
                bot.chat(
                    `Usage: harvest [radius] (integer from 1 to ${FARM_SEARCH_MAX_DISTANCE}).`,
                );
                return true;
            }

            shared.cancelTasks();
            void bot.farming.harvest(parsed.radius).catch((error) => {
                console.error('Harvest command error:', error);
            });
            return true;
        }

        if (isPlantCommand(command)) {
            if (bot.isSleeping) {
                bot.chat('I cannot plant while sleeping.');
                return true;
            }
            if (!bot.farming.hasHome()) {
                bot.chat(HOME_NOT_SET_MESSAGE);
                return true;
            }

            const parsed = parseSingleOptionalArg(command, 'plant');
            if (!parsed.ok) {
                bot.chat('Usage: plant [wheat|carrot|potato|beetroot]');
                return true;
            }

            shared.cancelTasks();
            void bot.farming.plant(parsed.arg).catch((error) => {
                console.error('Plant command error:', error);
            });
            return true;
        }

        if (isBreedCommand(command)) {
            if (bot.isSleeping) {
                bot.chat('I cannot breed animals while sleeping.');
                return true;
            }

            const parsed = parseSingleOptionalArg(command, 'breed');
            if (!parsed.ok) {
                bot.chat('Usage: breed [cow|sheep|pig|chicken]');
                return true;
            }

            shared.cancelTasks();
            void bot.farming.breed(parsed.arg).catch((error) => {
                console.error('Breed command error:', error);
            });
            return true;
        }

        if (command === 'shear') {
            if (bot.isSleeping) {
                bot.chat('I cannot shear sheep while sleeping.');
                return true;
            }
            if (!bot.farming.hasHome()) {
                bot.chat(HOME_NOT_SET_MESSAGE);
                return true;
            }

            shared.cancelTasks();
            void bot.farming.shear().catch((error) => {
                console.error('Shear command error:', error);
            });
            return true;
        }

        return false;
    },
});
