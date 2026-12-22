'use strict';

const DIRECTION_VECTORS = Object.freeze({
    north: Object.freeze({ x: 0, z: -1 }),
    south: Object.freeze({ x: 0, z: 1 }),
    east: Object.freeze({ x: 1, z: 0 }),
    west: Object.freeze({ x: -1, z: 0 }),
});

const DIRECTION_ALIASES = Object.freeze({
    n: 'north',
    north: 'north',
    s: 'south',
    south: 'south',
    e: 'east',
    east: 'east',
    w: 'west',
    west: 'west',
});

function normalizeDirection(input) {
    if (typeof input !== 'string') return null;
    const key = input.trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(DIRECTION_ALIASES, key)
        ? DIRECTION_ALIASES[key]
        : null;
}

function yawToDirection(yaw) {
    const angle = Number.isFinite(yaw) ? yaw : 0;
    const dx = -Math.sin(angle);
    const dz = -Math.cos(angle);
    if (Math.abs(dx) > Math.abs(dz)) return dx > 0 ? 'east' : 'west';
    return dz > 0 ? 'south' : 'north';
}

function getRightDirection(direction) {
    return { x: -direction.z || 0, z: direction.x || 0 };
}

module.exports = {
    DIRECTION_VECTORS,
    DIRECTION_ALIASES,
    normalizeDirection,
    yawToDirection,
    getRightDirection,
};
