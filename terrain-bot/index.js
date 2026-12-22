'use strict';

const { DEFAULT_CONNECTION, createBaseBot } = require('../shared');
const { normalizeDirection, yawToDirection } = require('./direction');
const digForwardPlugin = require('./digForward');
const worldEditPlugin = require('./worldEdit');
const fillPlugin = require('./fill');
const metroPlugin = require('./metro');

const connection = {
    ...DEFAULT_CONNECTION,
    username: 'terrain',
};

const DIG_FORWARD_DEFAULT_HEIGHT = digForwardPlugin.DEFAULT_HEIGHT ?? 4;
const DIG_FORWARD_DEFAULT_WIDTH = digForwardPlugin.DEFAULT_WIDTH ?? 1;
const DIG_FORWARD_MIN_HEIGHT = digForwardPlugin.MIN_HEIGHT ?? 1;
const DIG_FORWARD_MAX_HEIGHT = digForwardPlugin.MAX_HEIGHT ?? 6;
const DIG_FORWARD_MIN_WIDTH = digForwardPlugin.MIN_WIDTH ?? 1;
const DIG_FORWARD_MAX_WIDTH = digForwardPlugin.MAX_WIDTH ?? 7;
const DIG_FORWARD_USAGE =
    digForwardPlugin.USAGE_MESSAGE ??
    'Usage: dig forward [<height> <width> <distance>] [<north|south|east|west>] (positive integers, height 1-6, width 1-7).';
const FILL_BUSY_MESSAGE =
    fillPlugin.BUSY_MESSAGE ??
    'I am busy filling a region. Use "stop fill" first.';
const METRO_USAGE =
    metroPlugin.USAGE_MESSAGE ??
    'Usage: metro <distance> [<north|south|east|west>] (positive integer distance).';
const METRO_BUSY_MESSAGE =
    metroPlugin.BUSY_MESSAGE ??
    'I am busy building a metro. Use "stop metro" first.';

function isDigForwardCommand(command) {
    return command === 'dig forward' || command.startsWith('dig forward ');
}

function parseDigForwardArgs(command) {
    if (command === 'dig forward') {
        return {
            height: DIG_FORWARD_DEFAULT_HEIGHT,
            width: DIG_FORWARD_DEFAULT_WIDTH,
            distance: null,
            direction: null,
        };
    }

    const parts = command.split(' ');
    if (parts[0] !== 'dig' || parts[1] !== 'forward') {
        return null;
    }

    if (parts.length === 3) {
        const direction = normalizeDirection(parts[2]);
        if (!direction) return null;
        return {
            height: DIG_FORWARD_DEFAULT_HEIGHT,
            width: DIG_FORWARD_DEFAULT_WIDTH,
            distance: null,
            direction,
        };
    }

    if (parts.length !== 5 && parts.length !== 6) {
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

    let direction = null;
    if (parts.length === 6) {
        direction = normalizeDirection(parts[5]);
        if (!direction) return null;
    }

    return { height, width, distance, direction };
}

function isMetroCommand(command) {
    return command === 'metro' || command.startsWith('metro ');
}

function parseMetroArgs(command) {
    const parts = command.split(' ');
    if (parts[0] !== 'metro' || (parts.length !== 2 && parts.length !== 3)) {
        return null;
    }

    if (!/^\d+$/.test(parts[1])) return null;
    const distance = Number(parts[1]);
    if (!Number.isSafeInteger(distance) || distance < 1) return null;

    let direction = null;
    if (parts.length === 3) {
        direction = normalizeDirection(parts[2]);
        if (!direction) return null;
    }

    return { distance, direction };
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

function resolveCommandDirection(bot, username, explicitDirection, usageHint) {
    if (explicitDirection !== null) return explicitDirection;
    const player = bot.players?.[username]?.entity;
    if (!player) {
        bot.chat(
            `I cannot see ${username} right now. Specify a direction: ${usageHint}.`,
        );
        return null;
    }
    return yawToDirection(player.yaw);
}

function stopActiveDigForward(bot) {
    if (bot.digForward?.active) {
        bot.digForward.stop();
    }
}

function handlePosSlot({ bot, username, command }) {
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

function handleFill({ bot, username, command, shared }) {
    if (bot.isSleeping) {
        bot.chat('I cannot fill a region while sleeping.');
        return true;
    }

    const parsed = parseFillArgs(command);
    if (!parsed.ok) {
        bot.chat('Usage: fill [<block>]');
        return true;
    }

    stopActiveDigForward(bot);
    shared.cancelTasks();

    void bot.fill.start(username, parsed.blockName).catch((error) => {
        console.error('Fill error:', error);
    });
    return true;
}

function handleClear({ bot, command, shared }) {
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

    stopActiveDigForward(bot);
    shared.cancelTasks();

    void bot.worldEdit.start(...coords).catch((error) => {
        console.error('WorldEdit error:', error);
    });
    return true;
}

function handleMetro({ bot, username, command, shared }) {
    if (bot.isSleeping) {
        bot.chat('I cannot build a metro while sleeping.');
        return true;
    }

    const parsed = parseMetroArgs(command);
    if (!parsed) {
        bot.chat(METRO_USAGE);
        return true;
    }

    const direction = resolveCommandDirection(
        bot,
        username,
        parsed.direction,
        'metro <distance> <north|south|east|west>',
    );
    if (!direction) return true;

    stopActiveDigForward(bot);
    shared.cancelTasks();

    void bot.metro.start(parsed.distance, direction).catch((error) => {
        console.error('Metro error:', error);
    });
    return true;
}

function handleDigForward({ bot, username, command, shared }) {
    if (bot.isSleeping) {
        bot.chat('I cannot dig while sleeping.');
        return true;
    }

    const parsed = parseDigForwardArgs(command);
    if (!parsed) {
        bot.chat(DIG_FORWARD_USAGE);
        return true;
    }

    const direction = resolveCommandDirection(
        bot,
        username,
        parsed.direction,
        'dig forward [<height> <width> <distance>] <north|south|east|west>',
    );
    if (!direction) return true;

    shared.cancelTasks();
    bot.digForward.stop(false);
    void bot.digForward.start(
        parsed.height,
        parsed.width,
        parsed.distance,
        direction,
    );
    return true;
}

const ALWAYS_ALLOWED_HANDLERS = {
    'stop clear': ({ bot }) => bot.worldEdit.stop(),
    'stop fill': ({ bot }) => bot.fill.stop(),
    'stop metro': ({ bot }) => bot.metro.stop(),
    pos: ({ bot }) => bot.fill.showSelection(),
};

const BUSY_GUARDS = [
    {
        isActive: (bot) => bot.worldEdit?.active,
        message: 'I am busy clearing a region. Use "stop clear" first.',
    },
    {
        isActive: (bot) => bot.fill?.active,
        message: FILL_BUSY_MESSAGE,
    },
    {
        isActive: (bot) => bot.metro?.active,
        message: METRO_BUSY_MESSAGE,
    },
];

const COMMAND_HANDLERS = [
    {
        match: (command) =>
            isPosSlotCommand(command, 1) || isPosSlotCommand(command, 2),
        run: handlePosSlot,
    },
    {
        match: (command) => command === 'pos clear',
        run: ({ bot }) => {
            bot.fill.clearSelection();
            return true;
        },
    },
    {
        match: (command) => command === 'stop dig forward',
        run: ({ bot }) => {
            bot.digForward.stop();
            return true;
        },
    },
    { match: isFillCommand, run: handleFill },
    { match: isClearCommand, run: handleClear },
    { match: isMetroCommand, run: handleMetro },
    { match: isDigForwardCommand, run: handleDigForward },
];

createBaseBot(connection, {
    plugins: [digForwardPlugin, worldEditPlugin, fillPlugin, metroPlugin],
    helpCommands: [
        'dig forward [<north|south|east|west>]',
        'dig forward <height> <width> <distance> [<north|south|east|west>]',
        'stop dig forward',
        'metro <distance> [<north|south|east|west>]',
        'stop metro',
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
            Object.prototype.hasOwnProperty.call(
                ALWAYS_ALLOWED_HANDLERS,
                command,
            ) || COMMAND_HANDLERS.some(({ match }) => match(command))
        );
    },
    onCommand(context) {
        const { bot, command } = context;

        if (
            Object.prototype.hasOwnProperty.call(
                ALWAYS_ALLOWED_HANDLERS,
                command,
            )
        ) {
            ALWAYS_ALLOWED_HANDLERS[command](context);
            return true;
        }

        for (const guard of BUSY_GUARDS) {
            if (guard.isActive(bot)) {
                bot.chat(guard.message);
                return true;
            }
        }

        for (const { match, run } of COMMAND_HANDLERS) {
            if (match(command)) {
                return run(context);
            }
        }

        stopActiveDigForward(bot);
        return false;
    },
});
