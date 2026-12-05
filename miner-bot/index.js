'use strict';

const { DEFAULT_CONNECTION, createBaseBot } = require('../shared');
const miningPlugin = require('./mining');

const connection = {
    ...DEFAULT_CONNECTION,
    username: 'miner',
};

createBaseBot(connection, {
    plugins: [miningPlugin],
    helpCommands: ['!mine start', '!mine start <ore>', '!mine stop'],
    keepItem(item) {
        return (
            item.name.endsWith('_pickaxe') ||
            item.name.endsWith('_shovel') ||
            item.name === 'torch'
        );
    },
    isBotCommand(command) {
        return (
            command === '!mine stop' ||
            command === '!mine start' ||
            command.startsWith('!mine start ')
        );
    },
    onCommand({ bot, command, shared }) {
        if (command === '!mine stop') {
            if (!bot.mining?.active) {
                bot.chat('[Miner] Autonomous mining is not currently active.');
                return true;
            }
            bot.mining.stop('Manual stop requested via !mine stop.');
            return true;
        }

        if (command === '!mine start' || command.startsWith('!mine start ')) {
            if (bot.isSleeping) {
                bot.chat('I cannot mine while sleeping.');
                return true;
            }

            if (bot.mining?.active) {
                bot.chat('[Miner] Autonomous mining is already running.');
                return true;
            }

            shared.cancelTasks();

            const parts = command.split(' ');
            const oreKey = parts.length > 2 ? parts.slice(2).join(' ') : null;

            void bot.mining.start(oreKey).catch((error) => {
                console.error('Autonomous mining error:', error);
            });
            return true;
        }

        if (bot.mining?.active) {
            bot.mining.stop('Interrupted by ' + command);
        }

        return false;
    },
});
