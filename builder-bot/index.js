'use strict';

const { DEFAULT_CONNECTION, createBaseBot } = require('../shared');
const lamppostPlugin = require('./lamppost');
const schematicBuilderPlugin = require('./schematicBuilder');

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
const BUILD_BUSY_MESSAGE =
    schematicBuilderPlugin.BUSY_MESSAGE ??
    'I am busy building a schematic. Use "stop build" first.';
const BUILD_USAGE =
    'Usage: build <name|url> [<x> <y> <z> [north|south|east|west]]';
const BUILD_PREVIEW_USAGE =
    'Usage: build preview <name|url> [<x> <y> <z> [north|south|east|west]]';
const BUILD_INFO_USAGE = 'Usage: build info <name|url>';
const BUILD_CHEST_USAGE =
    'Usage: build chest add [<x> <y> <z>] | build chest list | build chest clear';

function isLampAddCommand(command) {
    return command === 'lamp add' || command.startsWith('lamp add ');
}

function isLampRemoveCommand(command) {
    return command === 'lamp remove' || command.startsWith('lamp remove ');
}

function isBuildInfoCommand(command) {
    return command === 'build info' || command.startsWith('build info ');
}

function isBuildPreviewCommand(command) {
    return command === 'build preview' || command.startsWith('build preview ');
}

function isBuildChestCommand(command) {
    return command === 'build chest' || command.startsWith('build chest ');
}

function isBuildStartCommand(command) {
    if (command === 'build') return true;
    if (!command.startsWith('build ')) return false;
    if (
        command === 'build list' ||
        command === 'build status' ||
        command === 'build resume' ||
        command === 'build cancel' ||
        command === 'build confirm' ||
        command === 'build recheck' ||
        isBuildPreviewCommand(command) ||
        isBuildChestCommand(command) ||
        isBuildInfoCommand(command)
    ) {
        return false;
    }
    return true;
}

function extractRawTokens(rawMessage, command, botUsername) {
    const source =
        typeof rawMessage === 'string' && rawMessage.trim()
            ? rawMessage.trim().replace(/\s+/g, ' ')
            : command;
    const prefix = `${String(botUsername || '').toLowerCase()} `;
    const withoutPrefix =
        source.toLowerCase().startsWith(prefix) &&
        source.slice(prefix.length).toLowerCase() === command
            ? source.slice(prefix.length)
            : source;
    return withoutPrefix.split(' ');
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

function parseBuildInfoArgs(rawTokens) {
    if (
        rawTokens.length !== 3 ||
        rawTokens[0].toLowerCase() !== 'build' ||
        rawTokens[1].toLowerCase() !== 'info' ||
        !rawTokens[2]
    ) {
        return { ok: false };
    }
    return { ok: true, ref: rawTokens[2] };
}

function parseBuildPreviewArgs(rawTokens) {
    if (
        rawTokens.length < 3 ||
        rawTokens[0].toLowerCase() !== 'build' ||
        rawTokens[1].toLowerCase() !== 'preview' ||
        !rawTokens[2]
    ) {
        return { ok: false };
    }
    return parseBuildStartArgs(['build', ...rawTokens.slice(2)]);
}

function parseBuildChestArgs(command) {
    if (command === 'build chest add') {
        return { ok: true, action: 'add', fromPlayer: true };
    }
    if (command === 'build chest list') {
        return { ok: true, action: 'list' };
    }
    if (command === 'build chest clear') {
        return { ok: true, action: 'clear' };
    }
    const parts = command.split(' ');
    if (
        parts.length === 6 &&
        parts[0] === 'build' &&
        parts[1] === 'chest' &&
        parts[2] === 'add'
    ) {
        const coords = [];
        for (const token of parts.slice(3, 6)) {
            if (!/^-?\d+$/.test(token)) return { ok: false };
            const n = Number(token);
            if (!Number.isSafeInteger(n)) return { ok: false };
            coords.push(n || 0);
        }
        return {
            ok: true,
            action: 'add',
            fromPlayer: false,
            x: coords[0],
            y: coords[1],
            z: coords[2],
        };
    }
    return { ok: false };
}

function parseBuildStartArgs(rawTokens) {
    if (rawTokens.length < 2 || rawTokens[0].toLowerCase() !== 'build') {
        return { ok: false };
    }
    const ref = rawTokens[1];
    if (!ref) return { ok: false };

    if (rawTokens.length === 2) {
        return { ok: true, ref, coords: null, direction: null };
    }

    // `build <ref> <dir>`
    if (rawTokens.length === 3) {
        const direction = normalizeDirection(rawTokens[2]);
        if (!direction) return { ok: false };
        return { ok: true, ref, coords: null, direction };
    }

    // `build <ref> <x> <y> <z> [dir]`
    if (rawTokens.length === 5 || rawTokens.length === 6) {
        const coords = [];
        for (const token of rawTokens.slice(2, 5)) {
            if (!/^-?\d+$/.test(token)) return { ok: false };
            const n = Number(token);
            if (!Number.isSafeInteger(n)) return { ok: false };
            coords.push(n || 0);
        }
        let direction = null;
        if (rawTokens.length === 6) {
            direction = normalizeDirection(rawTokens[5]);
            if (!direction) return { ok: false };
        }
        return {
            ok: true,
            ref,
            coords: { x: coords[0], y: coords[1], z: coords[2] },
            direction,
        };
    }

    return { ok: false };
}

createBaseBot(connection, {
    plugins: [lamppostPlugin, schematicBuilderPlugin],
    helpCommands: [
        'lamp add',
        'lamp add <x> <y> <z> <dir>',
        'lamp list',
        'lamp undo',
        'lamp remove <index>',
        'lamp clear',
        'lamp build',
        'stop lamp',
        'build list',
        'build info <name|url>',
        'build preview <name|url> [<x> <y> <z> [dir]]',
        'build <name|url> [<x> <y> <z> [dir]]',
        'build confirm',
        'build recheck',
        'build chest add [<x> <y> <z>]',
        'build chest list',
        'build chest clear',
        'build resume',
        'build cancel',
        'build status',
        'stop build',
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
            command === 'stop lamp' ||
            command === 'build list' ||
            command === 'build status' ||
            command === 'build resume' ||
            command === 'build cancel' ||
            command === 'build confirm' ||
            command === 'build recheck' ||
            command === 'stop build' ||
            isBuildPreviewCommand(command) ||
            isBuildChestCommand(command) ||
            isBuildInfoCommand(command) ||
            isBuildStartCommand(command)
        );
    },
    onCommand({ bot, username, command, rawMessage, shared }) {
        if (command === 'stop lamp') {
            bot.lamppost.stop(true);
            return true;
        }

        if (command === 'stop build') {
            bot.schematicBuilder.stop(true);
            return true;
        }

        if (command === 'lamp list') {
            bot.lamppost.listPoints();
            return true;
        }

        if (command === 'build list') {
            bot.schematicBuilder.listAvailable();
            return true;
        }

        if (command === 'build status') {
            bot.schematicBuilder.showStatus();
            return true;
        }

        if (command === 'build chest list') {
            bot.schematicBuilder.listBuildChests();
            return true;
        }

        if (isBuildInfoCommand(command)) {
            const rawTokens = extractRawTokens(
                rawMessage,
                command,
                bot.username,
            );
            const parsed = parseBuildInfoArgs(rawTokens);
            if (!parsed.ok) {
                bot.chat(BUILD_INFO_USAGE);
                return true;
            }
            void bot.schematicBuilder.showInfo(parsed.ref).catch((error) => {
                console.error('Schematic info error:', error);
            });
            return true;
        }

        if (isBuildPreviewCommand(command)) {
            const rawTokens = extractRawTokens(
                rawMessage,
                command,
                bot.username,
            );
            const parsed = parseBuildPreviewArgs(rawTokens);
            if (!parsed.ok) {
                bot.chat(BUILD_PREVIEW_USAGE);
                return true;
            }
            void bot.schematicBuilder
                .preview(username, parsed.ref, parsed.coords, parsed.direction)
                .catch((error) => {
                    console.error('Schematic preview error:', error);
                });
            return true;
        }

        if (bot.lamppost?.active) {
            bot.chat(LAMP_BUSY_MESSAGE);
            return true;
        }

        if (command === 'build recheck') {
            bot.schematicBuilder.recheckChests();
            return true;
        }

        if (bot.schematicBuilder?.active) {
            bot.chat(BUILD_BUSY_MESSAGE);
            return true;
        }

        if (command === 'build confirm') {
            if (bot.isSleeping) {
                bot.chat('I cannot build schematics while sleeping.');
                return true;
            }
            if (
                typeof bot.schematicBuilder.hasPendingConfirm === 'function' &&
                !bot.schematicBuilder.hasPendingConfirm()
            ) {
                void bot.schematicBuilder
                    .confirmPendingBuild(username)
                    .catch((error) => {
                        console.error('Schematic confirm error:', error);
                    });
                return true;
            }
            shared.cancelTasks();
            void bot.schematicBuilder
                .confirmPendingBuild(username)
                .catch((error) => {
                    console.error('Schematic confirm error:', error);
                });
            return true;
        }

        if (command === 'build resume') {
            if (bot.isSleeping) {
                bot.chat('I cannot build schematics while sleeping.');
                return true;
            }
            if (
                typeof bot.schematicBuilder.canResume === 'function' &&
                !bot.schematicBuilder.canResume()
            ) {
                return true;
            }
            shared.cancelTasks();
            void bot.schematicBuilder.resume(username).catch((error) => {
                console.error('Schematic resume error:', error);
            });
            return true;
        }

        if (command === 'build cancel') {
            bot.schematicBuilder.cancelSaved();
            return true;
        }

        if (isBuildChestCommand(command)) {
            const parsed = parseBuildChestArgs(command);
            if (!parsed.ok) {
                bot.chat(BUILD_CHEST_USAGE);
                return true;
            }
            if (parsed.action === 'add') {
                if (parsed.fromPlayer) {
                    bot.schematicBuilder.addBuildChestFromPlayer(username);
                } else {
                    bot.schematicBuilder.addBuildChest(
                        parsed.x,
                        parsed.y,
                        parsed.z,
                    );
                }
            } else if (parsed.action === 'clear') {
                bot.schematicBuilder.clearBuildChests();
            }
            return true;
        }

        if (isBuildStartCommand(command)) {
            if (bot.isSleeping) {
                bot.chat('I cannot build schematics while sleeping.');
                return true;
            }

            const rawTokens = extractRawTokens(
                rawMessage,
                command,
                bot.username,
            );
            const parsed = parseBuildStartArgs(rawTokens);
            if (!parsed.ok) {
                bot.chat(BUILD_USAGE);
                return true;
            }

            if (
                typeof bot.schematicBuilder.canStartBuild === 'function' &&
                !bot.schematicBuilder.canStartBuild(
                    username,
                    parsed.ref,
                    parsed.coords,
                    parsed.direction,
                )
            ) {
                return true;
            }

            shared.cancelTasks();
            void bot.schematicBuilder
                .start(username, parsed.ref, parsed.coords, parsed.direction)
                .catch((error) => {
                    console.error('Schematic build error:', error);
                });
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
            if (
                typeof bot.lamppost.canStartBuild === 'function' &&
                !bot.lamppost.canStartBuild()
            ) {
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
