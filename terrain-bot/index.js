'use strict';

const { DEFAULT_CONNECTION, createBaseBot } = require('../shared');
const digForwardPlugin = require('./digForward');
const worldEditPlugin = require('./worldEdit');
const fillPlugin = require('./fill');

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
const FILL_BUSY_MESSAGE =
    fillPlugin.BUSY_MESSAGE ??
    'I am busy filling a region. Use "stop fill" first.';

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

function isPosSlotCommand(command, slot) {
    const prefix = `pos${slot}`;
    return command === prefix || command.startsWith(`${prefix} `);
}

function parsePosArgs(command, slot) {
    const prefix = `pos${slot}`;
    if (command === prefix) {
        return { ok: true, mode: 'player', under: false };
    }
    const parts = command.split(' ');
    if (parts[0] !== prefix) return { ok: false };
    if (parts.length === 2 && parts[1] === 'under') {
        return { ok: true, mode: 'player', under: true };
    }
    if (parts.length === 4) {
        const coords = [];
        for (const token of parts.slice(1)) {
            if (!/^-?\d+$/.test(token)) return { ok: false };
            const n = Number(token);
            if (!Number.isSafeInteger(n)) return { ok: false };
            coords.push(n || 0);
        }
        return {
            ok: true,
            mode: 'coords',
            x: coords[0],
            y: coords[1],
            z: coords[2],
        };
    }
    return { ok: false };
}

function isFillCommand(command) {
    return command === 'fill' || command.startsWith('fill ');
}

function parseFillArgs(command) {
    if (command === 'fill') return { ok: true, blockName: null };
    const parts = command.split(' ');
    if (parts.length !== 2 || parts[0] !== 'fill' || !parts[1]) {
        return { ok: false };
    }
    return { ok: true, blockName: parts[1] };
}

createBaseBot(connection, {
    plugins: [digForwardPlugin, worldEditPlugin, fillPlugin],
    helpCommands: [
        'dig forward',
        'dig forward <height> <width> <distance>',
        'stop dig forward',
        'pos1 [under|<x> <y> <z>]',
        'pos2 [under|<x> <y> <z>]',
        'pos',
        'pos clear',
        'clear',
        'clear <x1> <y1> <z1> <x2> <y2> <z2>',
        'stop clear',
        'fill [<block>]',
        'stop fill',
    ],
    keepItem(item) {
        return (
            item.name.endsWith('_pickaxe') ||
            item.name.endsWith('_shovel')
        );
    },
    isBotCommand(command) {
        return (
            isDigForwardCommand(command) ||
            command === 'stop dig forward' ||
            isPosSlotCommand(command, 1) ||
            isPosSlotCommand(command, 2) ||
            command === 'pos' ||
            command === 'pos clear' ||
            command === 'stop clear' ||
            isClearCommand(command) ||
            command === 'stop fill' ||
            isFillCommand(command)
        );
    },
    onCommand({ bot, username, command, shared }) {
        if (command === 'stop clear') {
            bot.worldEdit.stop();
            return true;
        }

        if (command === 'stop fill') {
            bot.fill.stop();
            return true;
        }

        if (command === 'pos') {
            bot.fill.showSelection();
            return true;
        }

        if (bot.worldEdit?.active) {
            bot.chat('I am busy clearing a region. Use "stop clear" first.');
            return true;
        }

        if (bot.fill?.active) {
            bot.chat(FILL_BUSY_MESSAGE);
            return true;
        }

        if (isPosSlotCommand(command, 1) || isPosSlotCommand(command, 2)) {
            const slot = isPosSlotCommand(command, 1) ? 1 : 2;
            const parsed = parsePosArgs(command, slot);
            if (!parsed.ok) {
                bot.chat(`Usage: pos${slot} [under|<x> <y> <z>]`);
                return true;
            }
            if (parsed.mode === 'player') {
                bot.fill.setPosFromPlayer(slot, username, parsed.under);
            } else {
                bot.fill.setPos(slot, parsed.x, parsed.y, parsed.z);
            }
            return true;
        }

        if (command === 'pos clear') {
            bot.fill.clearSelection();
            return true;
        }

        if (command === 'stop dig forward') {
            bot.digForward.stop();
            return true;
        }

        if (isFillCommand(command)) {
            if (bot.isSleeping) {
                bot.chat('I cannot fill a region while sleeping.');
                return true;
            }

            const parsed = parseFillArgs(command);
            if (!parsed.ok) {
                bot.chat('Usage: fill [<block>]');
                return true;
            }

            if (bot.digForward?.active) {
                bot.digForward.stop();
            }

            shared.cancelTasks();

            void bot.fill.start(username, parsed.blockName).catch((error) => {
                console.error('Fill error:', error);
            });
            return true;
        }

        if (isClearCommand(command)) {
            if (bot.isSleeping) {
                bot.chat('I cannot clear a region while sleeping.');
                return true;
            }

            let coords;
            if (command === 'clear') {
                const { pos1, pos2 } = bot.fill.getSelection();
                if (!pos1 || !pos2) {
                    bot.chat(
                        'Selection is incomplete. Set both "pos1" and "pos2" first, or use: clear <x1> <y1> <z1> <x2> <y2> <z2>.',
                    );
                    return true;
                }
                coords = [pos1.x, pos1.y, pos1.z, pos2.x, pos2.y, pos2.z];
            } else {
                coords = parseClearArgs(command);
                if (!coords) {
                    bot.chat(
                        'Usage: clear <x1> <y1> <z1> <x2> <y2> <z2> (integers in x y z order).',
                    );
                    return true;
                }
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
