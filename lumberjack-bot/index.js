'use strict';

const { DEFAULT_CONNECTION, createBaseBot } = require('../shared');
const chopPlugin = require('./chop');

const connection = {
    ...DEFAULT_CONNECTION,
    username: 'chop',
};

createBaseBot(connection, {
    plugins: [chopPlugin],
    helpCommands: ['chop', 'stop chop'],
    isBotCommand(command) {
        return command === 'chop' || command === 'stop chop';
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

        if (command === 'chop') {
            if (bot.isSleeping) {
                bot.chat('I cannot chop while sleeping.');
                return true;
            }

            shared.cancelTasks();
            void bot.chop.start();
            return true;
        }

        return false;
    },
});
