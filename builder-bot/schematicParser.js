'use strict';

const dns = require('node:dns');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const nbt = require('prismarine-nbt');

const DEFAULT_SCHEMATICS_DIR = path.join(__dirname, 'schematics');
const SUPPORTED_EXTENSIONS = ['.litematic', '.schem', '.nbt'];
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
const DOWNLOAD_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const DEFAULT_MAX_SCHEMATIC_FILES = 100;
const DEFAULT_MAX_SCHEMATICS_DIR_BYTES = 100 * 1024 * 1024; // 100 MB

const SKIP_BLOCKS = new Set([
    'air',
    'cave_air',
    'void_air',
    'structure_void',
    'barrier',
    'light',
    'water',
    'flowing_water',
    'lava',
    'flowing_lava',
    'bubble_column',
    'piston_head',
    'moving_piston',
    'fire',
    'soul_fire',
    'nether_portal',
    'end_portal',
]);

const TALL_UPPER_PLANTS = new Set([
    'tall_grass',
    'large_fern',
    'sunflower',
    'lilac',
    'rose_bush',
    'peony',
    'pitcher_plant',
    'tall_seagrass',
]);

const EXACT_BLOCK_TO_ITEM = Object.freeze({
    wall_torch: 'torch',
    soul_wall_torch: 'soul_torch',
    redstone_wall_torch: 'redstone_torch',
    redstone_wire: 'redstone',
    tripwire: 'string',
    wheat: 'wheat_seeds',
    carrots: 'carrot',
    potatoes: 'potato',
    beetroots: 'beetroot_seeds',
    melon_stem: 'melon_seeds',
    attached_melon_stem: 'melon_seeds',
    pumpkin_stem: 'pumpkin_seeds',
    attached_pumpkin_stem: 'pumpkin_seeds',
    cocoa: 'cocoa_beans',
    sweet_berry_bush: 'sweet_berries',
    bamboo_sapling: 'bamboo',
    farmland: 'dirt',
    dirt_path: 'dirt',
    powder_snow: 'powder_snow_bucket',
    water_cauldron: 'cauldron',
    lava_cauldron: 'cauldron',
    powder_snow_cauldron: 'cauldron',
    potted_oak_sapling: 'flower_pot',
    frosted_ice: 'ice',
});

const CARDINAL_ORDER = ['north', 'east', 'south', 'west'];
const DIRECTION_TO_STEPS = Object.freeze({
    north: 0,
    n: 0,
    east: 1,
    e: 1,
    south: 2,
    s: 2,
    west: 3,
    w: 3,
});

function stripNamespace(name) {
    if (typeof name !== 'string') return '';
    return name.trim().toLowerCase().replace(/^minecraft:/, '');
}

function parseBlockStateString(raw) {
    const str = String(raw || '').trim();
    const bracketIdx = str.indexOf('[');
    if (bracketIdx === -1) {
        return { name: stripNamespace(str), props: {} };
    }
    const name = stripNamespace(str.slice(0, bracketIdx));
    const endIdx = str.lastIndexOf(']');
    const propStr =
        endIdx > bracketIdx ? str.slice(bracketIdx + 1, endIdx) : '';
    const props = {};
    if (propStr) {
        for (const pair of propStr.split(',')) {
            const eq = pair.indexOf('=');
            if (eq === -1) continue;
            const k = pair.slice(0, eq).trim().toLowerCase();
            const v = pair.slice(eq + 1).trim().toLowerCase();
            if (k) props[k] = v;
        }
    }
    return { name, props };
}

function normalizeProperties(rawProps) {
    const props = {};
    if (!rawProps || typeof rawProps !== 'object') return props;
    for (const [k, v] of Object.entries(rawProps)) {
        if (v === undefined || v === null) continue;
        props[String(k).toLowerCase()] = String(v).toLowerCase();
    }
    return props;
}

function shouldSkipBlock(name, props) {
    if (!name || SKIP_BLOCKS.has(name)) return true;
    if (
        props.half === 'upper' &&
        (name.endsWith('_door') || TALL_UPPER_PLANTS.has(name))
    ) {
        return true;
    }
    if (props.part === 'head' && name.endsWith('_bed')) {
        return true;
    }
    return false;
}

function mapBlockToItem(name, props = {}) {
    let itemName = EXACT_BLOCK_TO_ITEM[name] || name;

    if (!EXACT_BLOCK_TO_ITEM[name]) {
        if (name.endsWith('_wall_sign')) {
            itemName = name.replace(/_wall_sign$/, '_sign');
        } else if (name.endsWith('_wall_hanging_sign')) {
            itemName = name.replace(/_wall_hanging_sign$/, '_hanging_sign');
        } else if (name.endsWith('_wall_banner')) {
            itemName = name.replace(/_wall_banner$/, '_banner');
        } else if (name.endsWith('_wall_head')) {
            itemName = name.replace(/_wall_head$/, '_head');
        } else if (name.endsWith('_wall_skull')) {
            itemName = name.replace(/_wall_skull$/, '_skull');
        } else if (name.endsWith('_wall_fan')) {
            itemName = name.replace(/_wall_fan$/, '_fan');
        } else if (name.startsWith('potted_')) {
            itemName = 'flower_pot';
        }
    }

    let itemCount = 1;
    if (name.endsWith('_slab') && props.type === 'double') {
        itemCount = 2;
    } else if (name === 'snow' && /^\d+$/.test(String(props.layers || ''))) {
        itemCount = Math.min(8, Math.max(1, Number(props.layers)));
    } else if (
        (name === 'candle' || name.endsWith('_candle')) &&
        /^\d+$/.test(String(props.candles || ''))
    ) {
        itemCount = Math.min(4, Math.max(1, Number(props.candles)));
    } else if (
        name === 'sea_pickle' &&
        /^\d+$/.test(String(props.pickles || ''))
    ) {
        itemCount = Math.min(4, Math.max(1, Number(props.pickles)));
    } else if (
        name === 'turtle_egg' &&
        /^\d+$/.test(String(props.eggs || ''))
    ) {
        itemCount = Math.min(4, Math.max(1, Number(props.eggs)));
    }

    return { itemName, itemCount };
}

function toUnsignedBigInt64(entry) {
    if (typeof entry === 'bigint') {
        return BigInt.asUintN(64, entry);
    }
    if (Array.isArray(entry) && entry.length === 2) {
        const hi = BigInt.asUintN(32, BigInt(entry[0]));
        const lo = BigInt.asUintN(32, BigInt(entry[1]));
        return (hi << 32n) | lo;
    }
    return BigInt.asUintN(64, BigInt(entry || 0));
}

function buildNormalizedSchematic(name, format, rawBlocks, explicitSize = null) {
    if (rawBlocks.length === 0) {
        return {
            name,
            format,
            size: explicitSize || { x: 0, y: 0, z: 0 },
            blocks: [],
            materials: {},
        };
    }

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (const b of rawBlocks) {
        if (b.x < minX) minX = b.x;
        if (b.y < minY) minY = b.y;
        if (b.z < minZ) minZ = b.z;
        if (b.x > maxX) maxX = b.x;
        if (b.y > maxY) maxY = b.y;
        if (b.z > maxZ) maxZ = b.z;
    }

    const blocks = [];
    const materials = {};
    const seen = new Map();

    for (const b of rawBlocks) {
        const nx = b.x - minX;
        const ny = b.y - minY;
        const nz = b.z - minZ;
        const { itemName, itemCount } = mapBlockToItem(b.name, b.props);
        const entry = {
            x: nx,
            y: ny,
            z: nz,
            name: b.name,
            props: { ...b.props },
            itemName,
            itemCount,
        };
        const k = `${nx},${ny},${nz}`;
        if (seen.has(k)) {
            const prevIdx = seen.get(k);
            const prev = blocks[prevIdx];
            materials[prev.itemName] -= prev.itemCount;
            if (materials[prev.itemName] <= 0) delete materials[prev.itemName];
            blocks[prevIdx] = entry;
        } else {
            seen.set(k, blocks.length);
            blocks.push(entry);
        }
        materials[itemName] = (materials[itemName] || 0) + itemCount;
    }

    const size = {
        x: maxX - minX + 1,
        y: maxY - minY + 1,
        z: maxZ - minZ + 1,
    };

    return { name, format, size, blocks, materials };
}

function parseLitematicRoot(root, name) {
    const regions = root.Regions;
    if (!regions || typeof regions !== 'object') {
        throw new Error('Invalid .litematic file: missing Regions compound.');
    }

    const rawBlocks = [];
    for (const region of Object.values(regions)) {
        if (!region || !region.Size || !region.BlockStatePalette) continue;

        const sizeX = Number(region.Size.x || 0);
        const sizeY = Number(region.Size.y || 0);
        const sizeZ = Number(region.Size.z || 0);
        const absX = Math.abs(sizeX);
        const absY = Math.abs(sizeY);
        const absZ = Math.abs(sizeZ);
        if (absX === 0 || absY === 0 || absZ === 0) continue;

        const posX = Number(region.Position?.x || 0);
        const posY = Number(region.Position?.y || 0);
        const posZ = Number(region.Position?.z || 0);
        const originX = sizeX < 0 ? posX + sizeX + 1 : posX;
        const originY = sizeY < 0 ? posY + sizeY + 1 : posY;
        const originZ = sizeZ < 0 ? posZ + sizeZ + 1 : posZ;

        const palette = region.BlockStatePalette.map((entry) => ({
            name: stripNamespace(entry?.Name || ''),
            props: normalizeProperties(entry?.Properties),
        }));
        if (palette.length === 0) continue;

        const longs = region.BlockStates || [];
        const bitsPerEntry = Math.max(2, Math.ceil(Math.log2(palette.length)));
        const bitsBig = BigInt(bitsPerEntry);
        const mask = (1n << bitsBig) - 1n;
        const total = absX * absY * absZ;

        for (let index = 0; index < total; index++) {
            const bitOffset = BigInt(index) * bitsBig;
            const startLong = Number(bitOffset >> 6n);
            const startBit = bitOffset & 63n;
            if (startLong >= longs.length) break;

            let value = toUnsignedBigInt64(longs[startLong]) >> startBit;
            if (startBit + bitsBig > 64n && startLong + 1 < longs.length) {
                value |=
                    toUnsignedBigInt64(longs[startLong + 1]) <<
                    (64n - startBit);
            }
            const paletteIdx = Number(value & mask);
            const state = palette[paletteIdx];
            if (!state || shouldSkipBlock(state.name, state.props)) continue;

            const lx = index % absX;
            const rem = (index - lx) / absX;
            const lz = rem % absZ;
            const ly = (rem - lz) / absZ;

            rawBlocks.push({
                x: originX + lx,
                y: originY + ly,
                z: originZ + lz,
                name: state.name,
                props: state.props,
            });
        }
    }

    return buildNormalizedSchematic(name, 'litematic', rawBlocks);
}

function decodeVarintArray(byteArray) {
    const out = [];
    let i = 0;
    const len = byteArray.length;
    while (i < len) {
        let value = 0;
        let shift = 0;
        while (i < len) {
            const byte = byteArray[i++] & 0xff;
            value |= (byte & 0x7f) << shift;
            if ((byte & 0x80) === 0) break;
            shift += 7;
            if (shift > 35) {
                throw new Error('Invalid varint in .schem BlockData.');
            }
        }
        out.push(value);
    }
    return out;
}

function parseSpongeSchemRoot(root, name) {
    const container =
        root.Schematic && typeof root.Schematic === 'object'
            ? root.Schematic
            : root;

    const width = Number(container.Width || 0);
    const height = Number(container.Height || 0);
    const length = Number(container.Length || 0);
    if (width <= 0 || height <= 0 || length <= 0) {
        throw new Error('Invalid .schem file: non-positive dimensions.');
    }

    const blocksSection =
        container.Blocks && typeof container.Blocks === 'object'
            ? container.Blocks
            : null;
    const paletteObj = blocksSection?.Palette || container.Palette;
    const rawData = blocksSection?.Data || container.BlockData;

    if (!paletteObj || !rawData) {
        throw new Error('Invalid .schem file: missing Palette or BlockData.');
    }

    const paletteById = new Map();
    for (const [stateStr, id] of Object.entries(paletteObj)) {
        paletteById.set(Number(id), parseBlockStateString(stateStr));
    }

    const indices = decodeVarintArray(rawData);
    const expected = width * height * length;
    const count = Math.min(indices.length, expected);
    const rawBlocks = [];

    for (let index = 0; index < count; index++) {
        const state = paletteById.get(indices[index]);
        if (!state || shouldSkipBlock(state.name, state.props)) continue;

        const x = index % width;
        const rem = (index - x) / width;
        const z = rem % length;
        const y = (rem - z) / length;

        rawBlocks.push({
            x,
            y,
            z,
            name: state.name,
            props: state.props,
        });
    }

    return buildNormalizedSchematic(name, 'schem', rawBlocks);
}

function parseStructureNbtRoot(root, name) {
    const rawPalette = Array.isArray(root.palette)
        ? root.palette
        : Array.isArray(root.palettes) && Array.isArray(root.palettes[0])
          ? root.palettes[0]
          : null;
    const rawBlockList = Array.isArray(root.blocks) ? root.blocks : null;

    if (!rawPalette || !rawBlockList) {
        throw new Error('Invalid .nbt structure file: missing palette or blocks.');
    }

    const palette = rawPalette.map((entry) => ({
        name: stripNamespace(entry?.Name || ''),
        props: normalizeProperties(entry?.Properties),
    }));

    const rawBlocks = [];
    for (const b of rawBlockList) {
        if (!b || !Array.isArray(b.pos) || b.pos.length < 3) continue;
        const state = palette[Number(b.state)];
        if (!state || shouldSkipBlock(state.name, state.props)) continue;

        rawBlocks.push({
            x: Number(b.pos[0]),
            y: Number(b.pos[1]),
            z: Number(b.pos[2]),
            name: state.name,
            props: state.props,
        });
    }

    return buildNormalizedSchematic(name, 'nbt', rawBlocks);
}

async function parseSchematicBuffer(buffer, name = 'schematic', extHint = '') {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error('Schematic buffer is empty.');
    }

    const { parsed } = await nbt.parse(buffer);
    const root = nbt.simplify(parsed);
    const ext = String(extHint || '').toLowerCase();

    if (ext === '.litematic' || root.Regions) {
        return parseLitematicRoot(root, name);
    }
    if (
        ext === '.schem' ||
        root.Schematic ||
        root.BlockData ||
        root.Blocks?.Data
    ) {
        return parseSpongeSchemRoot(root, name);
    }
    if (ext === '.nbt' || (root.palette && root.blocks) || root.palettes) {
        return parseStructureNbtRoot(root, name);
    }

    throw new Error(
        'Unrecognized schematic format. Supported formats: .litematic, .schem, .nbt.',
    );
}

function rotateBlockProperties(props, stepsCW) {
    const steps = ((stepsCW % 4) + 4) % 4;
    if (steps === 0 || !props) return { ...(props || {}) };

    const rotated = { ...props };

    if (rotated.facing) {
        const idx = CARDINAL_ORDER.indexOf(rotated.facing);
        if (idx !== -1) {
            rotated.facing = CARDINAL_ORDER[(idx + steps) % 4];
        }
    }

    if (rotated.axis && steps % 2 === 1) {
        if (rotated.axis === 'x') rotated.axis = 'z';
        else if (rotated.axis === 'z') rotated.axis = 'x';
    }

    if (rotated.rotation !== undefined && /^\d+$/.test(rotated.rotation)) {
        rotated.rotation = String((Number(rotated.rotation) + 4 * steps) % 16);
    }

    // Rotate directional side connection keys (fences, walls, panes, vines, redstone).
    const hasSideKeys = CARDINAL_ORDER.some((dir) => props[dir] !== undefined);
    if (hasSideKeys) {
        for (let i = 0; i < 4; i++) {
            const srcKey = CARDINAL_ORDER[i];
            const dstKey = CARDINAL_ORDER[(i + steps) % 4];
            if (props[srcKey] !== undefined) {
                rotated[dstKey] = props[srcKey];
            } else {
                delete rotated[dstKey];
            }
        }
    }

    return rotated;
}

function rotateSchematic(schematic, directionOrSteps = 'north') {
    const steps =
        typeof directionOrSteps === 'number'
            ? ((directionOrSteps % 4) + 4) % 4
            : DIRECTION_TO_STEPS[String(directionOrSteps || 'north').toLowerCase()];

    if (steps === undefined) {
        throw new Error(`Invalid rotation direction: ${directionOrSteps}`);
    }
    if (steps === 0 || schematic.blocks.length === 0) {
        return {
            ...schematic,
            size: { ...schematic.size },
            blocks: schematic.blocks.map((b) => ({
                ...b,
                props: { ...b.props },
            })),
            materials: { ...schematic.materials },
        };
    }

    const rotatedCoords = schematic.blocks.map((b) => {
        let rx = b.x;
        let rz = b.z;
        for (let s = 0; s < steps; s++) {
            const nextX = -rz;
            const nextZ = rx;
            rx = nextX;
            rz = nextZ;
        }
        return {
            ...b,
            x: rx,
            z: rz,
            props: rotateBlockProperties(b.props, steps),
        };
    });

    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    for (const b of rotatedCoords) {
        if (b.x < minX) minX = b.x;
        if (b.z < minZ) minZ = b.z;
        if (b.x > maxX) maxX = b.x;
        if (b.z > maxZ) maxZ = b.z;
    }

    const blocks = rotatedCoords.map((b) => ({
        ...b,
        x: b.x - minX,
        z: b.z - minZ,
    }));

    return {
        ...schematic,
        size: {
            x: maxX - minX + 1,
            y: schematic.size.y,
            z: maxZ - minZ + 1,
        },
        blocks,
        materials: { ...schematic.materials },
    };
}

function isPrivateIpv4Octets(a, b) {
    return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224
    );
}

function isPrivateOrLocalHostname(hostname) {
    const host = String(hostname || '')
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/\.$/, '');
    if (
        !host ||
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal')
    ) {
        return true;
    }

    // IPv6 private/loopback/link-local/IPv4-mapped
    if (host.includes(':')) {
        if (
            host === '::1' ||
            host === '::' ||
            host.startsWith('fc') ||
            host.startsWith('fd') ||
            host.startsWith('fe8') ||
            host.startsWith('fe9') ||
            host.startsWith('fea') ||
            host.startsWith('feb') ||
            host.startsWith('ff')
        ) {
            return true;
        }
        if (host.startsWith('::ffff:')) {
            const tail = host.slice('::ffff:'.length);
            const dotted = tail.match(
                /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/,
            );
            if (dotted) {
                return isPrivateIpv4Octets(
                    Number(dotted[1]),
                    Number(dotted[2]),
                );
            }
            const hexPair = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
            if (hexPair) {
                const hi = parseInt(hexPair[1], 16);
                return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff);
            }
            return true;
        }
    }

    // IPv4 private/loopback/link-local/unspecified/multicast
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
        const octets = ipv4.slice(1, 5).map(Number);
        if (octets.some((o) => o > 255)) return true;
        return isPrivateIpv4Octets(octets[0], octets[1]);
    }

    // Pure numeric / hex integer IPv4 representations (e.g. 2130706433 or 0x7f000001)
    if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/.test(host)) {
        return true;
    }

    return false;
}

function validateSchematicUrl(rawUrl, { requireExtension = true } = {}) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || '').trim());
    } catch {
        return { ok: false, error: 'Invalid URL.' };
    }

    if (parsed.protocol !== 'https:') {
        return {
            ok: false,
            error: 'Only https:// schematic URLs are allowed.',
        };
    }

    if (parsed.username || parsed.password) {
        return {
            ok: false,
            error: 'Credentials in schematic URLs are not allowed.',
        };
    }

    if (isPrivateOrLocalHostname(parsed.hostname)) {
        return {
            ok: false,
            error: 'Local or private network URLs are not allowed.',
        };
    }

    const ext = path.extname(parsed.pathname).toLowerCase();
    if (requireExtension && !SUPPORTED_EXTENSIONS.includes(ext)) {
        return {
            ok: false,
            error: `URL must point directly to a ${SUPPORTED_EXTENSIONS.join(', ')} file.`,
        };
    }

    return {
        ok: true,
        url: parsed,
        ext: SUPPORTED_EXTENSIONS.includes(ext) ? ext : '',
    };
}

async function assertPublicResolvedHost(hostname, lookupImpl) {
    const cleanHost = String(hostname || '').replace(/^\[|\]$/g, '');
    if (isPrivateOrLocalHostname(cleanHost)) {
        throw new Error('Local or private network URLs are not allowed.');
    }
    if (net.isIP(cleanHost) !== 0 || typeof lookupImpl !== 'function') {
        return;
    }

    let records;
    try {
        records = await lookupImpl(cleanHost, { all: true, verbatim: true });
    } catch (error) {
        throw new Error(`Could not resolve host "${cleanHost}": ${error.message}`);
    }
    const list = Array.isArray(records) ? records : records ? [records] : [];
    if (list.length === 0) {
        throw new Error(`Could not resolve host "${cleanHost}".`);
    }
    for (const rec of list) {
        const addr = typeof rec === 'string' ? rec : rec?.address;
        if (!addr || isPrivateOrLocalHostname(addr)) {
            throw new Error(
                'URL resolved to a local or private network address.',
            );
        }
    }
}

function enforceSchematicsQuota(
    schematicsDir,
    targetPath,
    incomingBytes,
    maxFiles = DEFAULT_MAX_SCHEMATIC_FILES,
    maxTotalBytes = DEFAULT_MAX_SCHEMATICS_DIR_BYTES,
) {
    if (!fs.existsSync(schematicsDir)) return;
    const entries = fs.readdirSync(schematicsDir);
    let fileCount = 0;
    let totalBytes = 0;
    const resolvedTarget = path.resolve(targetPath);

    for (const entry of entries) {
        if (entry === '.gitkeep') continue;
        const full = path.resolve(schematicsDir, entry);
        let stat;
        try {
            stat = fs.statSync(full);
        } catch {
            continue;
        }
        if (!stat.isFile()) continue;
        if (full === resolvedTarget) continue; // Overwriting existing file replaces its bytes
        fileCount++;
        totalBytes += stat.size;
    }

    if (fileCount + 1 > maxFiles) {
        throw new Error(
            `Schematics folder quota exceeded (max ${maxFiles} files). Remove old files first.`,
        );
    }
    if (totalBytes + incomingBytes > maxTotalBytes) {
        throw new Error(
            `Schematics folder size quota exceeded (max ${Math.floor(maxTotalBytes / (1024 * 1024))} MB).`,
        );
    }
}

function sanitizeFilename(rawName, ext) {
    const base = path
        .basename(rawName, path.extname(rawName))
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .replace(/^_+|_+$/g, '');
    const safeBase = base || `schematic_${Date.now()}`;
    return `${safeBase.slice(0, 64)}${ext}`;
}

function listSchematics(schematicsDir = DEFAULT_SCHEMATICS_DIR) {
    try {
        if (!fs.existsSync(schematicsDir)) return [];
        return fs
            .readdirSync(schematicsDir)
            .filter((entry) =>
                SUPPORTED_EXTENSIONS.includes(path.extname(entry).toLowerCase()),
            )
            .sort((a, b) => a.localeCompare(b));
    } catch {
        return [];
    }
}

function resolveLocalSchematicPath(name, schematicsDir = DEFAULT_SCHEMATICS_DIR) {
    const trimmed = String(name || '').trim();
    if (
        !trimmed ||
        trimmed.includes('/') ||
        trimmed.includes('\\') ||
        trimmed.includes('..') ||
        trimmed.includes('\0')
    ) {
        return null;
    }

    const rootResolved = path.resolve(schematicsDir);
    const files = listSchematics(rootResolved);
    const lowerTarget = trimmed.toLowerCase();

    const exact = files.find((f) => f.toLowerCase() === lowerTarget);
    const byStem =
        exact ||
        files.find(
            (f) =>
                path.basename(f, path.extname(f)).toLowerCase() === lowerTarget,
        );
    if (!byStem) return null;

    const fullPath = path.resolve(rootResolved, byStem);
    if (!fullPath.startsWith(`${rootResolved}${path.sep}`)) {
        return null;
    }
    return fullPath;
}

async function downloadSchematic(
    rawUrl,
    schematicsDir = DEFAULT_SCHEMATICS_DIR,
    fetchImpl = globalThis.fetch,
    options = {},
) {
    const initialCheck = validateSchematicUrl(rawUrl, {
        requireExtension: true,
    });
    if (!initialCheck.ok) {
        throw new Error(initialCheck.error);
    }
    if (typeof fetchImpl !== 'function') {
        throw new Error('HTTP download is not available in this runtime.');
    }

    const {
        lookupImpl = fetchImpl === globalThis.fetch
            ? dns.promises.lookup
            : null,
        maxFiles = DEFAULT_MAX_SCHEMATIC_FILES,
        maxTotalBytes = DEFAULT_MAX_SCHEMATICS_DIR_BYTES,
    } = options;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    let currentUrl = initialCheck.url;
    let effectiveExt = initialCheck.ext;
    let response;
    try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            await assertPublicResolvedHost(currentUrl.hostname, lookupImpl);
            response = await fetchImpl(currentUrl.href, {
                signal: controller.signal,
                redirect: 'manual',
            });

            if (
                response &&
                response.status >= 300 &&
                response.status < 400
            ) {
                if (hop >= MAX_REDIRECTS) {
                    throw new Error(
                        `Too many redirects (max ${MAX_REDIRECTS}).`,
                    );
                }
                const location = response.headers?.get?.('location');
                if (!location) {
                    throw new Error(
                        `Redirect HTTP ${response.status} missing Location header.`,
                    );
                }
                let resolvedNext;
                try {
                    resolvedNext = new URL(location, currentUrl.href).href;
                } catch {
                    throw new Error('Invalid redirect URL.');
                }
                const hopCheck = validateSchematicUrl(resolvedNext, {
                    requireExtension: false,
                });
                if (!hopCheck.ok) {
                    throw new Error(`Unsafe redirect blocked: ${hopCheck.error}`);
                }
                currentUrl = hopCheck.url;
                if (hopCheck.ext) effectiveExt = hopCheck.ext;
                continue;
            }
            break;
        }
    } catch (error) {
        if (
            error.message.startsWith('Unsafe redirect blocked:') ||
            error.message.startsWith('Too many redirects') ||
            error.message.includes('local or private network') ||
            error.message.startsWith('Could not resolve host')
        ) {
            throw error;
        }
        throw new Error(`Could not download schematic: ${error.message}`);
    } finally {
        clearTimeout(timer);
    }

    if (!response || !response.ok) {
        const status = response?.status ?? 'unknown';
        const statusText = response?.statusText || '';
        throw new Error(
            `Download failed with HTTP ${status} ${statusText}`.trim(),
        );
    }

    const contentLength = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
        throw new Error('Schematic file exceeds the 10 MB size limit.');
    }

    const arrayBuf = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.length > MAX_DOWNLOAD_BYTES) {
        throw new Error('Schematic file exceeds the 10 MB size limit.');
    }

    const filename = sanitizeFilename(
        decodeURIComponent(path.basename(initialCheck.url.pathname)),
        effectiveExt,
    );
    const stem = path.basename(filename, effectiveExt);
    const schematic = await parseSchematicBuffer(buffer, stem, effectiveExt);

    fs.mkdirSync(schematicsDir, { recursive: true });
    const targetPath = path.resolve(schematicsDir, filename);
    const rootResolved = path.resolve(schematicsDir);
    if (targetPath.startsWith(`${rootResolved}${path.sep}`)) {
        enforceSchematicsQuota(
            rootResolved,
            targetPath,
            buffer.length,
            maxFiles,
            maxTotalBytes,
        );
        fs.writeFileSync(targetPath, buffer);
        schematic.savedFilename = filename;
    }

    return schematic;
}

async function loadSchematicReference(
    ref,
    {
        schematicsDir = DEFAULT_SCHEMATICS_DIR,
        fetchImpl = globalThis.fetch,
        lookupImpl,
        maxFiles,
        maxTotalBytes,
    } = {},
) {
    const trimmed = String(ref || '').trim();
    if (!trimmed) {
        throw new Error('Schematic name or URL is required.');
    }

    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
        return downloadSchematic(trimmed, schematicsDir, fetchImpl, {
            lookupImpl,
            maxFiles,
            maxTotalBytes,
        });
    }

    const localPath = resolveLocalSchematicPath(trimmed, schematicsDir);
    if (!localPath) {
        throw new Error(
            `Schematic "${trimmed}" not found in builder-bot/schematics/. Use "build list" to see available files.`,
        );
    }

    const ext = path.extname(localPath).toLowerCase();
    const stem = path.basename(localPath, ext);
    const buffer = fs.readFileSync(localPath);
    return parseSchematicBuffer(buffer, stem, ext);
}

module.exports = {
    DEFAULT_SCHEMATICS_DIR,
    SUPPORTED_EXTENSIONS,
    MAX_DOWNLOAD_BYTES,
    parseBlockStateString,
    mapBlockToItem,
    parseSchematicBuffer,
    rotateBlockProperties,
    rotateSchematic,
    isPrivateOrLocalHostname,
    validateSchematicUrl,
    listSchematics,
    resolveLocalSchematicPath,
    downloadSchematic,
    loadSchematicReference,
};
