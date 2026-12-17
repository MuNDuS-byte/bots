const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const path = require('node:path');

const AFK_SLIME_INDEX = path.resolve(__dirname, '../afk-bot-for-slime/index.js');

function createMockBot() {
    const bot = new EventEmitter();
    bot.username = 'afk_slime';
    bot.players = {};
    bot.entities = {};
    bot.isSleeping = false;
    bot.chatMessages = [];
    bot.chat = (message) => bot.chatMessages.push(message);
    bot.loadPlugin = () => {};
    bot.pathfinder = {
        setMovements: () => {},
        setGoal: () => {},
    };
    bot.inventory = { items: () => [] };
    return bot;
}

test('afk-bot-for-slime connects with afk-bot-for-slime username and uses shared commands', () => {
    const mineflayer = require('mineflayer');
    const originalCreateBot = mineflayer.createBot;
    const createdConfigs = [];
    const mockBot = createMockBot();

    mineflayer.createBot = (config) => {
        createdConfigs.push(config);
        return mockBot;
    };

    delete require.cache[AFK_SLIME_INDEX];

    try {
        require(AFK_SLIME_INDEX);
        assert.equal(createdConfigs.length, 1);
        assert.equal(createdConfigs[0].username, 'afk_slime');

        mockBot.emit('chat', 'Player', 'help');
        assert.ok(mockBot.chatMessages.length > 0);
    } finally {
        mineflayer.createBot = originalCreateBot;
        delete require.cache[AFK_SLIME_INDEX];
    }
});
