'use strict';

const { DEFAULT_CONNECTION, createBaseBot } = require('../shared');
const chopPlugin = require('./chop');

const connection = {
    ...DEFAULT_CONNECTION,
    username: 'chop',
};

function isChopCommand(command) {
    return command === 'chop' || command.startsWith('chop ');
}

// "chop" uses the default radius; "chop <radius>" uses the given one.
// Anything else yields NaN, which chop.start() rejects with a usage message.
function parseChopRadius(command) {
    const parts = command.split(' ');
    if (parts.length === 1) return undefined;
    if (parts.length === 2 && /^-?\d+$/.test(parts[1])) {
        return Number(parts[1]);
    }
    return NaN;
}

createBaseBot(connection, {
    plugins: [chopPlugin],
    helpCommands: ['chop', 'chop <radius>', 'stop chop'],
    isBotCommand(command) {
        return isChopCommand(command) || command === 'stop chop';
    },
    onCommand({ bot, command, shared }) {
        if (command === 'stop chop') {
            bot.chop.stop();
            return true;
        }

        if (bot.chop.active) {
            bot.chat('I am busy chopping a tree. Use "stop chop" first.');
            return true;
        }

        if (isChopCommand(command)) {
            if (bot.isSleeping) {
                bot.chat('I cannot chop while sleeping.');
                return true;
            }

            const radius = parseChopRadius(command);
            if (radius !== undefined && !bot.chop.isValidRadius(radius)) {
                void bot.chop.start(NaN);
                return true;
            }

            shared.cancelTasks();
            void bot.chop.start(radius);
            return true;
        }

        return false;
    },
});
