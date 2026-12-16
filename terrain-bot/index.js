'use strict';

const { DEFAULT_CONNECTION, createBaseBot } = require('../shared');
const digForwardPlugin = require('./digForward');
const worldEditPlugin = require('./worldEdit');

const connection = {
    ...DEFAULT_CONNECTION,
    username: 'terrain',
};

const DIG_FORWARD_MIN_HEIGHT = digForwardPlugin.MIN_HEIGHT ?? 1;
const DIG_FORWARD_MAX_HEIGHT = digForwardPlugin.MAX_HEIGHT ?? 6;
const DIG_FORWARD_MIN_WIDTH = digForwardPlugin.MIN_WIDTH ?? 1;
const DIG_FORWARD_MAX_WIDTH = digForwardPlugin.MAX_WIDTH ?? 7;
const DIG_FORWARD_USAGE =
    digForwardPlugin.USAGE_MESSAGE ??
    'Usage: dig forward [<height> <width> <distance>] (positive integers, height 1-6, width 1-7).';

function isDigForwardCommand(command) {
    return command === 'dig forward' || command.startsWith('dig forward ');
}

function parseDigForwardArgs(command) {
    if (command === 'dig forward') return { args: [] };

    const parts = command.split(' ');
    if (parts.length !== 5 || parts[0] !== 'dig' || parts[1] !== 'forward') {
        return null;
    }

    if (
        !/^\d+$/.test(parts[2]) ||
        !/^\d+$/.test(parts[3]) ||
        !/^\d+$/.test(parts[4])
    ) {
        return null;
    }

    const height = Number(parts[2]);
    const width = Number(parts[3]);
    const distance = Number(parts[4]);
    if (
        !Number.isSafeInteger(height) ||
        height < DIG_FORWARD_MIN_HEIGHT ||
        height > DIG_FORWARD_MAX_HEIGHT ||
        !Number.isSafeInteger(width) ||
        width < DIG_FORWARD_MIN_WIDTH ||
        width > DIG_FORWARD_MAX_WIDTH ||
        !Number.isSafeInteger(distance) ||
        distance < 1
    ) {
        return null;
    }

    return { args: [height, width, distance] };
}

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
        'dig forward <height> <width> <distance>',
        'stop dig forward',
        'clear <x1> <y1> <z1> <x2> <y2> <z2>',
        'stop clear',
    ],
    isBotCommand(command) {
        return (
            isDigForwardCommand(command) ||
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

        if (isDigForwardCommand(command)) {
            if (bot.isSleeping) {
                bot.chat('I cannot dig while sleeping.');
                return true;
            }

            const parsed = parseDigForwardArgs(command);
            if (!parsed) {
                bot.chat(DIG_FORWARD_USAGE);
                return true;
            }

            shared.cancelTasks();
            bot.digForward.stop(false);
            void bot.digForward.start(...parsed.args);
            return true;
        }

        if (bot.digForward?.active) {
            bot.digForward.stop();
        }

        return false;
    },
});
