'use strict';

// Shared test helpers: a tiny Vec3, a fake mineflayer-pathfinder module and a
// way to inject fake modules into the CommonJS require cache, so the bot logic
// can be tested without a Minecraft server.

const { EventEmitter } = require('node:events');
const { mock } = require('node:test');
const Module = require('node:module');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

class Vec3 {
    constructor(x, y, z) {
        this.x = x;
        this.y = y;
        this.z = z;
    }

    offset(dx, dy, dz) {
        return new Vec3(this.x + dx, this.y + dy, this.z + dz);
    }

    floored() {
        return new Vec3(
            Math.floor(this.x),
            Math.floor(this.y),
            Math.floor(this.z),
        );
    }

    distanceTo(other) {
        return Math.hypot(
            this.x - other.x,
            this.y - other.y,
            this.z - other.z,
        );
    }

    toArray() {
        return [this.x, this.y, this.z];
    }
}

const vec = (x, y, z) => new Vec3(x, y, z);
const key = (position) => {
    const { x, y, z } = position.floored();
    return `${x},${y},${z}`;
};

class Movements {
    constructor(bot) {
        this.bot = bot;
        this.canDig = true;
        this.allowParkour = true;
        this.allow1by1towers = true;
        this.scafoldingBlocks = ['dirt'];
        this.blocksCantBreak = new Set();
    }
}

class GoalNear {
    constructor(x, y, z, range) {
        Object.assign(this, { x, y, z, range });
    }

    isEnd(position) {
        const dx = position.x - this.x;
        const dy = position.y - this.y;
        const dz = position.z - this.z;
        return dx * dx + dy * dy + dz * dz <= this.range * this.range;
    }
}

class GoalFollow {
    constructor(entity, range) {
        this.entity = entity;
        this.range = range;
    }
}

class GoalBlock {
    constructor(x, y, z) {
        Object.assign(this, { x, y, z });
    }

    isEnd(position) {
        return (
            position.x === this.x &&
            position.y === this.y &&
            position.z === this.z
        );
    }
}

const pathfinderMock = {
    pathfinder: function pathfinder() {},
    Movements,
    goals: { GoalNear, GoalFollow, GoalBlock },
};

// Registers `exports` as the result of `require(request)` for files in ROOT.
function mockModule(request, exports) {
    const filename = request.startsWith('.')
        ? require.resolve(path.join(ROOT, request))
        : require.resolve(request, { paths: [ROOT] });
    const fake = new Module(filename, null);
    fake.filename = filename;
    fake.loaded = true;
    fake.exports = exports;
    require.cache[filename] = fake;
}

function installPathfinderMock() {
    mockModule('mineflayer-pathfinder', pathfinderMock);
}

function createFakeBot(username = 'chop') {
    const bot = new EventEmitter();
    Object.assign(bot, {
        username,
        chatMessages: [],
        tossed: [],
        isSleeping: false,
        isRaining: false,
        thunderState: 0,
        time: { timeOfDay: 6000 },
        players: {},
        registry: { foodsByName: { bread: {}, cooked_beef: {} } },
        inventory: { slots: [] },
        chat(message) {
            bot.chatMessages.push(message);
        },
        loadPlugin(plugin) {
            plugin(bot);
        },
        pathfinder: {
            goals: [],
            setGoal(goal, dynamic) {
                this.goals.push({ goal, dynamic });
            },
            goto: mock.fn(async () => {}),
        },
        tossStack: async (item) => {
            bot.tossed.push(item.name);
        },
        wake: mock.fn(async () => {
            bot.isSleeping = false;
        }),
        sleep: mock.fn(async () => {
            bot.isSleeping = true;
        }),
        equip: mock.fn(async () => {}),
        look: mock.fn(async () => {}),
        placeBlock: mock.fn(async () => {}),
        dig: mock.fn(async () => {}),
        findBlock: () => null,
        isABed: (block) => block.name.endsWith('_bed'),
        blockAt: () => null,
        vehicle: null,
        entity: { position: vec(0, 64, 0) },
        nearestEntity: () => null,
        mount: mock.fn(),
        dismount: mock.fn(),
    });
    return bot;
}

const say = (bot, message, username = 'Steve') =>
    bot.emit('chat', username, message);

function addPlayer(bot, username = 'Steve', position = vec(10, 64, -5)) {
    const entity = { username, position };
    bot.players[username] = { entity };
    return entity;
}

// Lets pending promise callbacks run.
const flush = () => new Promise((resolve) => setImmediate(resolve));

// A promise that can be resolved or rejected from the outside.
function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

module.exports = {
    ROOT,
    Vec3,
    vec,
    key,
    Movements,
    GoalNear,
    GoalFollow,
    GoalBlock,
    mockModule,
    installPathfinderMock,
    createFakeBot,
    say,
    addPlayer,
    flush,
    deferred,
};
