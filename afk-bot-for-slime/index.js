'use strict';

const { DEFAULT_CONNECTION, createBaseBot } = require('../shared');

const connection = {
    ...DEFAULT_CONNECTION,
    username: 'afk_slime',
};

createBaseBot(connection);
