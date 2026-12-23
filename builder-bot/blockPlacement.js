'use strict';

const Vec3 = require('vec3').Vec3 || require('vec3');
const {
    DIRECTIONS,
    PROTECTED_STORAGE_BLOCKS,
    normalizeRadians,
    getBlockProperties,
    isDroppedItemEntity,
} = require('./builderUtils');

const EYE_HEIGHT = 1.62;
const PLACE_REACH_DISTANCE = 4.0;

const AIR_AND_LIQUID_BLOCKS = new Set([
    'air',
    'cave_air',
    'void_air',
    'water',
    'flowing_water',
    'lava',
    'flowing_lava',
    'bubble_column',
]);

const UNPLACEABLE_EXACT_BLOCKS = new Set([
    'bedrock',
    'spawner',
    'trial_spawner',
    'vault',
    'end_portal_frame',
    'budding_amethyst',
    'reinforced_deepslate',
    'command_block',
    'chain_command_block',
    'repeating_command_block',
    'jigsaw',
    'structure_block',
    'petrified_oak_slab',
    'chorus_plant',
    'frogspawn',
    'dragon_egg',
]);

const UNSUPPORTED_TRANSFORM_EXACT_BLOCKS = new Set([
    'farmland',
    'dirt_path',
    'wheat',
    'carrots',
    'potatoes',
    'beetroots',
    'melon_stem',
    'attached_melon_stem',
    'pumpkin_stem',
    'attached_pumpkin_stem',
    'sweet_berry_bush',
    'cocoa',
    'bamboo_sapling',
    'frosted_ice',
    'water_cauldron',
    'lava_cauldron',
    'powder_snow_cauldron',
    'powder_snow',
]);

const INTERACTIVE_EXACT_BLOCKS = new Set([
    'chest',
    'trapped_chest',
    'ender_chest',
    'barrel',
    'furnace',
    'blast_furnace',
    'smoker',
    'crafting_table',
    'anvil',
    'chipped_anvil',
    'damaged_anvil',
    'enchanting_table',
    'brewing_stand',
    'beacon',
    'hopper',
    'dropper',
    'dispenser',
    'lever',
    'lectern',
    'loom',
    'cartography_table',
    'grindstone',
    'smithing_table',
    'stonecutter',
    'composter',
    'note_block',
    'jukebox',
    'repeater',
    'comparator',
    'daylight_detector',
    'crafter',
]);

const INTERACTIVE_SUFFIXES = [
    '_door',
    '_trapdoor',
    '_fence_gate',
    '_button',
    '_bed',
    '_shulker_box',
    '_sign',
    '_hanging_sign',
];

const ATTACHED_EXACT_BLOCKS = new Set([
    'torch',
    'wall_torch',
    'soul_torch',
    'soul_wall_torch',
    'redstone_torch',
    'redstone_wall_torch',
    'lantern',
    'soul_lantern',
    'lever',
    'ladder',
    'vine',
    'tripwire_hook',
    'snow',
    'rail',
    'powered_rail',
    'detector_rail',
    'activator_rail',
    'redstone_wire',
    'repeater',
    'comparator',
    'flower_pot',
    'candle',
    'bell',
    'painting',
    'scaffolding',
]);

const ATTACHED_SUFFIXES = [
    '_door',
    '_trapdoor',
    '_button',
    '_pressure_plate',
    '_carpet',
    '_sign',
    '_hanging_sign',
    '_banner',
    '_bed',
    '_head',
    '_skull',
    '_candle',
];

const OPPOSITE_FACING = Object.freeze({
    north: 'south',
    south: 'north',
    east: 'west',
    west: 'east',
});

const FACING_VECTORS = Object.freeze({
    north: [0, 0, -1],
    south: [0, 0, 1],
    east: [1, 0, 0],
    west: [-1, 0, 0],
});

const SAME_AS_LOOK_SUFFIXES = ['_stairs', '_door', '_fence_gate', '_bed'];
const SAME_AS_LOOK_EXACT = new Set(['repeater', 'comparator']);

const PLACEMENT_OFFSETS = [
    [0, -1, 0],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
    [0, 1, 0],
];

const STEP_OFF_CANDIDATES = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
    [1, 0, 1],
    [1, 0, -1],
    [-1, 0, 1],
    [-1, 0, -1],
    [1, 1, 0],
    [-1, 1, 0],
    [0, 1, 1],
    [0, 1, -1],
    [1, -1, 0],
    [-1, -1, 0],
    [0, -1, 1],
    [0, -1, -1],
    [2, 0, 0],
    [-2, 0, 0],
    [0, 0, 2],
    [0, 0, -2],
];

const NON_BLOCKING_ENTITY_NAMES = new Set([
    'item',
    'experience_orb',
    'arrow',
    'spectral_arrow',
    'trident',
    'snowball',
    'egg',
    'ender_pearl',
    'potion',
    'area_effect_cloud',
    'painting',
    'item_frame',
    'glow_item_frame',
    'leash_knot',
    'marker',
    'interaction',
    'text_display',
    'block_display',
    'item_display',
]);

const VERIFIED_BLOCK_PROPERTIES = [
    'facing',
    'half',
    'axis',
    'hanging',
    'face',
    'hinge',
    'rotation',
    'layers',
    'candles',
    'pickles',
    'eggs',
];

function isProtectedStorageBlock(block) {
    if (!block || typeof block.name !== 'string') return false;
    if (PROTECTED_STORAGE_BLOCKS.has(block.name)) return true;
    return block.name.endsWith('_shulker_box');
}

function classifySchematicBlockSupport(entry, registry = null) {
    const name = String(entry?.name || '').toLowerCase();
    const itemName = String(entry?.itemName || name).toLowerCase();
    if (!name || !itemName) {
        return { supported: false, reason: 'invalid' };
    }
    if (UNPLACEABLE_EXACT_BLOCKS.has(name) || name.startsWith('infested_')) {
        return { supported: false, reason: 'unobtainable' };
    }
    if (
        UNSUPPORTED_TRANSFORM_EXACT_BLOCKS.has(name) ||
        name.startsWith('potted_')
    ) {
        return { supported: false, reason: 'requires_interaction' };
    }
    const itemsByName = registry?.itemsByName;
    if (
        itemsByName &&
        typeof itemsByName === 'object' &&
        Object.keys(itemsByName).length > 0 &&
        !itemsByName[itemName]
    ) {
        return { supported: false, reason: 'missing_item' };
    }
    return { supported: true, reason: null };
}

function partitionSupportedSchematicBlocks(blocks, registry = null) {
    const supported = [];
    const unsupported = [];
    const supportedMaterials = {};
    const unsupportedCounts = {};

    for (const block of blocks || []) {
        const check = classifySchematicBlockSupport(block, registry);
        if (check.supported) {
            supported.push(block);
            supportedMaterials[block.itemName] =
                (supportedMaterials[block.itemName] || 0) +
                (block.itemCount || 1);
        } else {
            unsupported.push({ ...block, unsupportedReason: check.reason });
            unsupportedCounts[block.name] =
                (unsupportedCounts[block.name] || 0) + 1;
        }
    }

    return {
        supported,
        unsupported,
        supportedMaterials,
        unsupportedCounts,
    };
}

function isAirOrLiquid(block) {
    if (!block) return false;
    return AIR_AND_LIQUID_BLOCKS.has(block.name);
}

function isSolidReference(block) {
    if (!block || isAirOrLiquid(block)) return false;
    if (block.boundingBox === 'empty') return false;
    return true;
}

function isInteractiveBlock(block) {
    if (!block || typeof block.name !== 'string') return false;
    if (INTERACTIVE_EXACT_BLOCKS.has(block.name)) return true;
    return INTERACTIVE_SUFFIXES.some((suffix) => block.name.endsWith(suffix));
}

function isAttachedBlock(entry) {
    const name = entry?.name || '';
    if (ATTACHED_EXACT_BLOCKS.has(name)) return true;
    return ATTACHED_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function isWallAttachedBlock(entry) {
    const name = entry?.name || '';
    const props = entry?.props || {};
    if (
        name === 'wall_torch' ||
        name === 'soul_wall_torch' ||
        name === 'redstone_wall_torch' ||
        name === 'ladder' ||
        name === 'tripwire_hook' ||
        name.endsWith('_wall_sign') ||
        name.endsWith('_wall_hanging_sign') ||
        name.endsWith('_wall_banner') ||
        name.endsWith('_wall_head') ||
        name.endsWith('_wall_skull')
    ) {
        return true;
    }
    if (
        (name.endsWith('_button') || name === 'lever') &&
        props.face === 'wall'
    ) {
        return true;
    }
    return false;
}

function isCeilingAttachedBlock(entry) {
    const name = entry?.name || '';
    const props = entry?.props || {};
    if (
        (name === 'lantern' || name === 'soul_lantern') &&
        props.hanging === 'true'
    ) {
        return true;
    }
    if (
        (name.endsWith('_button') || name === 'lever') &&
        props.face === 'ceiling'
    ) {
        return true;
    }
    if (name === 'bell' && props.attachment === 'ceiling') {
        return true;
    }
    return false;
}

function isFloorAttachedBlock(entry) {
    const name = entry?.name || '';
    const props = entry?.props || {};
    if (
        name === 'torch' ||
        name === 'soul_torch' ||
        name === 'redstone_torch' ||
        name === 'flower_pot' ||
        name === 'redstone_wire' ||
        name === 'repeater' ||
        name === 'comparator' ||
        name === 'rail' ||
        name === 'powered_rail' ||
        name === 'detector_rail' ||
        name === 'activator_rail' ||
        name.endsWith('_door') ||
        name.endsWith('_bed') ||
        name.endsWith('_carpet') ||
        name.endsWith('_pressure_plate')
    ) {
        return true;
    }
    if (
        (name === 'lantern' || name === 'soul_lantern') &&
        props.hanging !== 'true'
    ) {
        return true;
    }
    if (
        (name.endsWith('_button') || name === 'lever') &&
        props.face === 'floor'
    ) {
        return true;
    }
    return false;
}

function getEyePosition(bot) {
    const p = bot.entity?.position;
    if (!p) return new Vec3(0, EYE_HEIGHT, 0);
    return p.offset(0, EYE_HEIGHT, 0);
}

function isWithinReach(bot, pos, maxDist = PLACE_REACH_DISTANCE) {
    return (
        getEyePosition(bot).distanceTo(pos.offset(0.5, 0.5, 0.5)) <= maxDist
    );
}

function findBlockingEntitiesAtBlock(bot, pos) {
    const out = [];
    const entities = bot.entities;
    if (!entities || typeof entities !== 'object') return out;

    for (const entity of Object.values(entities)) {
        if (!entity || !entity.position || entity.isValid === false) continue;
        if (entity === bot.entity) continue;
        if (
            bot.entity?.id !== undefined &&
            entity.id !== undefined &&
            entity.id === bot.entity.id
        ) {
            continue;
        }
        if (entity.username && entity.username === bot.username) continue;
        if (isDroppedItemEntity(entity)) continue;
        const eName = String(entity.name || '').toLowerCase();
        if (NON_BLOCKING_ENTITY_NAMES.has(eName)) continue;

        const halfW =
            typeof entity.width === 'number' && entity.width > 0
                ? entity.width / 2
                : 0.3;
        const height =
            typeof entity.height === 'number' && entity.height > 0
                ? entity.height
                : 1.8;
        const ep = entity.position;
        if (
            ep.y < pos.y + 1.0 &&
            ep.y + height > pos.y &&
            ep.x + halfW > pos.x &&
            ep.x - halfW < pos.x + 1.0 &&
            ep.z + halfW > pos.z &&
            ep.z - halfW < pos.z + 1.0
        ) {
            out.push(entity);
        }
    }
    return out;
}

function isHandToggleableOpenBlock(name) {
    if (typeof name !== 'string') return false;
    if (name.endsWith('_door') && name !== 'iron_door') return true;
    if (name.endsWith('_trapdoor') && name !== 'iron_trapdoor') return true;
    if (name.endsWith('_fence_gate')) return true;
    return false;
}

function getStandingRotationYaw(name, rotationProp) {
    if (
        typeof name !== 'string' ||
        rotationProp === undefined ||
        !/^\d+$/.test(String(rotationProp))
    ) {
        return null;
    }
    if (isWallAttachedBlock({ name })) return null;
    const rot = Number(rotationProp) & 15;
    if (name.endsWith('_head') || name.endsWith('_skull')) {
        return normalizeRadians(Math.PI - rot * (Math.PI / 8));
    }
    if (
        name.endsWith('_sign') ||
        name.endsWith('_hanging_sign') ||
        name.endsWith('_banner')
    ) {
        return normalizeRadians(-rot * (Math.PI / 8));
    }
    return null;
}

function getDoorHingeDelta(facing, hinge) {
    if (hinge !== 'left' && hinge !== 'right') return null;
    const isLeft = hinge === 'left';
    switch (facing) {
        case 'north':
            return new Vec3(isLeft ? 0.25 : 0.75, 1, 0.5);
        case 'south':
            return new Vec3(isLeft ? 0.75 : 0.25, 1, 0.5);
        case 'east':
            return new Vec3(0.5, 1, isLeft ? 0.25 : 0.75);
        case 'west':
            return new Vec3(0.5, 1, isLeft ? 0.75 : 0.25);
        default:
            return null;
    }
}

function getIncrementalTargetClicks(entry) {
    const name = entry?.name || '';
    const props = entry?.props || {};
    if (name === 'snow' && /^\d+$/.test(String(props.layers || ''))) {
        return Math.min(8, Math.max(1, Number(props.layers)));
    }
    if (
        (name === 'candle' || name.endsWith('_candle')) &&
        /^\d+$/.test(String(props.candles || ''))
    ) {
        return Math.min(4, Math.max(1, Number(props.candles)));
    }
    if (name === 'sea_pickle' && /^\d+$/.test(String(props.pickles || ''))) {
        return Math.min(4, Math.max(1, Number(props.pickles)));
    }
    if (name === 'turtle_egg' && /^\d+$/.test(String(props.eggs || ''))) {
        return Math.min(4, Math.max(1, Number(props.eggs)));
    }
    return 1;
}

function isBlockMatchingSchematic(liveBlock, entry) {
    if (!liveBlock || liveBlock.name !== entry.name) return false;
    const liveProps = getBlockProperties(liveBlock);
    if (Object.keys(liveProps).length === 0) return true;

    const props = entry.props || {};
    if (
        entry.name.endsWith('_slab') &&
        props.type !== undefined &&
        liveProps.type !== undefined &&
        String(liveProps.type).toLowerCase() !==
            String(props.type).toLowerCase()
    ) {
        return false;
    }

    if (
        isHandToggleableOpenBlock(entry.name) &&
        props.open !== undefined &&
        liveProps.open !== undefined &&
        String(liveProps.open).toLowerCase() !==
            String(props.open).toLowerCase()
    ) {
        return false;
    }

    for (const key of VERIFIED_BLOCK_PROPERTIES) {
        if (props[key] === undefined || liveProps[key] === undefined) continue;
        if (
            String(liveProps[key]).toLowerCase() !==
            String(props[key]).toLowerCase()
        ) {
            return false;
        }
    }
    return true;
}

function getLookYawForBlock(name, facing) {
    if (!facing || !DIRECTIONS[facing]) return null;
    const sameAsLook =
        SAME_AS_LOOK_EXACT.has(name) ||
        SAME_AS_LOOK_SUFFIXES.some((s) => name.endsWith(s));
    const lookDir = sameAsLook ? facing : OPPOSITE_FACING[facing];
    return DIRECTIONS[lookDir]?.yaw ?? null;
}

function getRequiredPlacementOffsets(entry) {
    const name = entry.name || '';
    const props = entry.props || {};
    const isDoor = name.endsWith('_door');
    const isSlab = name.endsWith('_slab');

    let candidateOffsets = PLACEMENT_OFFSETS;
    let halfOption;

    if (
        isWallAttachedBlock(entry) &&
        props.facing &&
        FACING_VECTORS[props.facing]
    ) {
        const [fx, fy, fz] = FACING_VECTORS[props.facing];
        candidateOffsets = [[-fx, -fy, -fz]];
    } else if (isCeilingAttachedBlock(entry)) {
        candidateOffsets = [[0, 1, 0]];
    } else if (isFloorAttachedBlock(entry)) {
        candidateOffsets = [[0, -1, 0]];
    } else if (props.axis === 'x') {
        candidateOffsets = [
            [-1, 0, 0],
            [1, 0, 0],
        ];
    } else if (props.axis === 'z') {
        candidateOffsets = [
            [0, 0, -1],
            [0, 0, 1],
        ];
    } else if (props.axis === 'y') {
        candidateOffsets = [
            [0, -1, 0],
            [0, 1, 0],
        ];
    } else if (isSlab && props.type === 'double') {
        halfOption = 'bottom';
        candidateOffsets = [
            [0, -1, 0],
            [1, 0, 0],
            [-1, 0, 0],
            [0, 0, 1],
            [0, 0, -1],
        ];
    } else if (!isDoor && (props.half === 'top' || props.type === 'top')) {
        halfOption = 'top';
        candidateOffsets = [
            [0, 1, 0],
            [1, 0, 0],
            [-1, 0, 0],
            [0, 0, 1],
            [0, 0, -1],
        ];
    } else if (
        !isDoor &&
        (props.half === 'bottom' || props.type === 'bottom')
    ) {
        halfOption = 'bottom';
        candidateOffsets = [
            [0, -1, 0],
            [1, 0, 0],
            [-1, 0, 0],
            [0, 0, 1],
            [0, 0, -1],
        ];
    }

    return { candidateOffsets, halfOption, isSlab };
}

function isFullCubeBlock(block) {
    if (!block || !block.name) return false;
    const n = block.name;
    if (n.endsWith('_slab')) {
        return String(getBlockProperties(block).type || '') === 'double';
    }
    if (n.endsWith('_stairs')) return false;
    if (
        n.endsWith('_trapdoor') ||
        n.endsWith('_door') ||
        n.endsWith('_fence') ||
        n.endsWith('_wall') ||
        n.endsWith('_pane') ||
        n.endsWith('_carpet')
    ) {
        return false;
    }
    return isSolidReference(block);
}

function getPlacementClickPoint(placement, halfOverride = undefined) {
    if (placement?.delta) {
        return placement.refBlock.position.offset(
            placement.delta.x,
            placement.delta.y,
            placement.delta.z,
        );
    }
    const half = halfOverride ?? placement.half;
    let dx = 0.5 + placement.face.x * 0.5;
    let dy = 0.5 + placement.face.y * 0.5;
    let dz = 0.5 + placement.face.z * 0.5;
    if (dy === 0.5) {
        if (half === 'top') dy += 0.25;
        else if (half === 'bottom') dy -= 0.25;
    }
    return placement.refBlock.position.offset(dx, dy, dz);
}

function isPlacementWithinReach(
    bot,
    pos,
    placement,
    maxDist = PLACE_REACH_DISTANCE,
    halfOverride = undefined,
) {
    const eye = getEyePosition(bot);
    if (placement?.refBlock?.position && placement?.face) {
        const clickPoint = getPlacementClickPoint(placement, halfOverride);
        if (eye.distanceTo(clickPoint) > maxDist) return false;
    }
    return eye.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= maxDist + 0.35;
}

function getPlacementCandidatesForSchematicBlock(bot, pos, entry) {
    const name = entry.name;
    const props = entry.props || {};
    const { candidateOffsets, halfOption, isSlab } =
        getRequiredPlacementOffsets(entry);

    let lookYaw =
        !isWallAttachedBlock(entry) && props.facing
            ? getLookYawForBlock(name, props.facing)
            : null;
    if (lookYaw === null && props.rotation !== undefined) {
        lookYaw = getStandingRotationYaw(name, props.rotation);
    }

    const doorDelta =
        name.endsWith('_door') && props.facing && props.hinge
            ? getDoorHingeDelta(props.facing, props.hinge)
            : null;

    const results = [];
    for (let idx = 0; idx < candidateOffsets.length; idx++) {
        const [dx, dy, dz] = candidateOffsets[idx];
        const neighbor = bot.blockAt(pos.offset(dx, dy, dz));
        if (!isSolidReference(neighbor)) continue;

        const face = new Vec3(-dx, -dy, -dz);

        if (isSlab && neighbor.name === name) {
            const neighborType = String(
                getBlockProperties(neighbor).type || '',
            ).toLowerCase();
            if (face.y > 0 && neighborType === 'bottom') continue;
            if (face.y < 0 && neighborType === 'top') continue;
        }

        let priority = idx;
        if (halfOption && face.y === 0) {
            if (isFullCubeBlock(neighbor) && !isInteractiveBlock(neighbor)) {
                priority -= 100;
            } else if (!isInteractiveBlock(neighbor)) {
                priority -= 50;
            }
        } else if (!isInteractiveBlock(neighbor)) {
            priority -= 20;
        }

        results.push({
            refBlock: neighbor,
            face,
            half: halfOption,
            delta: face.y > 0 ? doorDelta : null,
            lookYaw,
            offsetKey: `${dx},${dy},${dz}`,
            priority,
        });
    }

    results.sort((a, b) => a.priority - b.priority);
    return results;
}

function choosePlacementForSchematicBlock(bot, pos, entry) {
    const candidates = getPlacementCandidatesForSchematicBlock(bot, pos, entry);
    return candidates[0] || null;
}

function botOverlapsBlock(bot, pos) {
    const entityPos = bot.entity?.position;
    if (!entityPos) return false;
    const feetY = entityPos.y;
    const headY = feetY + 1.8;
    if (!(feetY < pos.y + 1.0 && headY > pos.y)) return false;

    const halfWidth = 0.3;
    return (
        entityPos.x + halfWidth > pos.x &&
        entityPos.x - halfWidth < pos.x + 1.0 &&
        entityPos.z + halfWidth > pos.z &&
        entityPos.z - halfWidth < pos.z + 1.0
    );
}

module.exports = {
    EYE_HEIGHT,
    PLACE_REACH_DISTANCE,
    STEP_OFF_CANDIDATES,
    isProtectedStorageBlock,
    classifySchematicBlockSupport,
    partitionSupportedSchematicBlocks,
    isAirOrLiquid,
    isSolidReference,
    isInteractiveBlock,
    isAttachedBlock,
    isWallAttachedBlock,
    isCeilingAttachedBlock,
    isFloorAttachedBlock,
    getEyePosition,
    isWithinReach,
    findBlockingEntitiesAtBlock,
    isHandToggleableOpenBlock,
    getStandingRotationYaw,
    getDoorHingeDelta,
    getIncrementalTargetClicks,
    isBlockMatchingSchematic,
    getLookYawForBlock,
    getRequiredPlacementOffsets,
    isFullCubeBlock,
    getPlacementClickPoint,
    isPlacementWithinReach,
    getPlacementCandidatesForSchematicBlock,
    choosePlacementForSchematicBlock,
    botOverlapsBlock,
};
