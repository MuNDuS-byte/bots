'use strict';

const { DEFAULT_CONNECTION, createBaseBot } = require('../shared');
const digForwardPlugin = require('./digForward');
const worldEditPlugin = require('./worldEdit');

const connection = {
    ...DEFAULT_CONNECTION,
    username: 'terrain',
};

function isClearCommand(command) {
    return command === 'clear' || command.startsWith('clear ');
}

function parseClearArgs(command) {
    const parts = command.split(' ');
    if (parts.length !== 7 || parts[0] !== 'clear') return null;

    const coords = [];
    for (const token of parts.slice(1)) {
        if (!/^-?\d+$/.test(token)) return null;
        const n = Number(token);
        if (!Number.isSafeInteger(n)) return null;
        coords.push(n || 0);
    }
    return coords;
}

createBaseBot(connection, {
    plugins: [digForwardPlugin, worldEditPlugin],
    helpCommands: [
        'dig forward',
        'stop dig forward',
        'clear <x1> <y1> <z1> <x2> <y2> <z2>',
        'stop clear',
    ],
    isBotCommand(command) {
        return (
            command === 'dig forward' ||
            command === 'stop dig forward' ||
            command === 'stop clear' ||
            isClearCommand(command)
        );
    },
    onCommand({ bot, command, shared }) {
        if (command === 'stop clear') {
            bot.worldEdit.stop();
            return true;
        }

        if (bot.worldEdit?.active) {
            bot.chat('I am busy clearing a region. Use "stop clear" first.');
            return true;
        }

        if (command === 'stop dig forward') {
            bot.digForward.stop();
            return true;
        }

        if (isClearCommand(command)) {
            if (bot.isSleeping) {
                bot.chat('I cannot clear a region while sleeping.');
                return true;
            }

            const coords = parseClearArgs(command);
            if (!coords) {
                bot.chat(
                    'Usage: clear <x1> <y1> <z1> <x2> <y2> <z2> (integers in x y z order).',
                );
                return true;
            }

            if (bot.digForward?.active) {
                bot.digForward.stop();
            }

            shared.cancelTasks();

            void bot.worldEdit.start(...coords).catch((error) => {
                console.error('WorldEdit error:', error);
            });
            return true;
        }

        if (command === 'dig forward') {
            if (bot.isSleeping) {
                bot.chat('I cannot dig while sleeping.');
                return true;
            }

            shared.cancelTasks();
            bot.digForward.stop(false);
            void bot.digForward.start();
            return true;
        }

        if (bot.digForward?.active) {
            bot.digForward.stop();
        }

        return false;
    },
});
