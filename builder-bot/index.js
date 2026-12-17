'use strict';

const { DEFAULT_CONNECTION, createBaseBot } = require('../shared');
const lamppostPlugin = require('./lamppost');

const { normalizeDirection, shouldKeepBuilderItem } = lamppostPlugin;

const connection = {
    ...DEFAULT_CONNECTION,
    username: 'builder',
};

const LAMP_ADD_USAGE =
    'Usage: lamp add [<x> <y> <z> <north|south|east|west>]';
const LAMP_REMOVE_USAGE = 'Usage: lamp remove <index> (positive integer).';
const LAMP_BUSY_MESSAGE =
    'I am busy building lamps. Use "stop lamp" first.';

function isLampAddCommand(command) {
    return command === 'lamp add' || command.startsWith('lamp add ');
}

function isLampRemoveCommand(command) {
    return command === 'lamp remove' || command.startsWith('lamp remove ');
}

function parseLampAddArgs(command) {
    if (command === 'lamp add') return { ok: true, fromPlayer: true };

    const parts = command.split(' ');
    if (parts.length !== 6 || parts[0] !== 'lamp' || parts[1] !== 'add') {
        return { ok: false };
    }

    const coords = [];
    for (const token of parts.slice(2, 5)) {
        if (!/^-?\d+$/.test(token)) return { ok: false };
        const n = Number(token);
        if (!Number.isSafeInteger(n)) return { ok: false };
        coords.push(n || 0);
    }

    const direction = normalizeDirection(parts[5]);
    if (!direction) return { ok: false };

    return {
        ok: true,
        fromPlayer: false,
        x: coords[0],
        y: coords[1],
        z: coords[2],
        direction,
    };
}

function parseLampRemoveArgs(command) {
    const parts = command.split(' ');
    if (parts.length !== 3 || parts[0] !== 'lamp' || parts[1] !== 'remove') {
        return { ok: false };
    }
    if (!/^\d+$/.test(parts[2])) return { ok: false };
    const index = Number(parts[2]);
    if (!Number.isSafeInteger(index) || index < 1) return { ok: false };
    return { ok: true, index };
}

createBaseBot(connection, {
    plugins: [lamppostPlugin],
    helpCommands: [
        'lamp add',
        'lamp add <x> <y> <z> <dir>',
        'lamp list',
        'lamp undo',
        'lamp remove <index>',
        'lamp clear',
        'lamp build',
        'stop lamp',
    ],
    keepItem(item) {
        return shouldKeepBuilderItem(item);
    },
    isBotCommand(command) {
        return (
            isLampAddCommand(command) ||
            isLampRemoveCommand(command) ||
            command === 'lamp list' ||
            command === 'lamp undo' ||
            command === 'lamp clear' ||
            command === 'lamp build' ||
            command === 'stop lamp'
        );
    },
    onCommand({ bot, username, command, shared }) {
        if (command === 'stop lamp') {
            bot.lamppost.stop(true);
            return true;
        }

        if (command === 'lamp list') {
            bot.lamppost.listPoints();
            return true;
        }

        if (bot.lamppost?.active) {
            bot.chat(LAMP_BUSY_MESSAGE);
            return true;
        }

        if (isLampAddCommand(command)) {
            const parsed = parseLampAddArgs(command);
            if (!parsed.ok) {
                bot.chat(LAMP_ADD_USAGE);
                return true;
            }
            if (parsed.fromPlayer) {
                bot.lamppost.addPointFromPlayer(username);
            } else {
                bot.lamppost.addPoint(
                    parsed.x,
                    parsed.y,
                    parsed.z,
                    parsed.direction,
                );
            }
            return true;
        }

        if (command === 'lamp undo') {
            bot.lamppost.undoPoint();
            return true;
        }

        if (isLampRemoveCommand(command)) {
            const parsed = parseLampRemoveArgs(command);
            if (!parsed.ok) {
                bot.chat(LAMP_REMOVE_USAGE);
                return true;
            }
            bot.lamppost.removePoint(parsed.index);
            return true;
        }

        if (command === 'lamp clear') {
            bot.lamppost.clearPoints();
            return true;
        }

        if (command === 'lamp build') {
            if (bot.isSleeping) {
                bot.chat('I cannot build lamps while sleeping.');
                return true;
            }

            shared.cancelTasks();
            void bot.lamppost.startBuild(username).catch((error) => {
                console.error('Lamppost build error:', error);
            });
            return true;
        }

        return false;
    },
});
