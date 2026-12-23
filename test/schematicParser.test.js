'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const nbt = require('prismarine-nbt');

const {
    parseBlockStateString,
    mapBlockToItem,
    parseSchematicBuffer,
    rotateSchematic,
    validateSchematicUrl,
    listSchematics,
    resolveLocalSchematicPath,
    downloadSchematic,
    loadSchematicReference,
} = require('../builder-bot/schematicParser');

function packLitematicStates(indices, paletteLength) {
    const bits = BigInt(Math.max(2, Math.ceil(Math.log2(paletteLength))));
    const totalBits = BigInt(indices.length) * bits;
    const longCount = Number((totalBits + 63n) / 64n);
    const longs = new Array(longCount).fill(0n);

    for (let i = 0; i < indices.length; i++) {
        const val = BigInt(indices[i]);
        const bitOffset = BigInt(i) * bits;
        const startLong = Number(bitOffset >> 6n);
        const startBit = bitOffset & 63n;
        longs[startLong] |= BigInt.asUintN(64, val << startBit);
        if (startBit + bits > 64n) {
            longs[startLong + 1] |= val >> (64n - startBit);
        }
    }
    return longs.map((v) => BigInt.asIntN(64, v));
}

function encodeVarints(values) {
    const bytes = [];
    for (let v of values) {
        while (true) {
            let b = v & 0x7f;
            v >>>= 7;
            if (v !== 0) b |= 0x80;
            // prismarine-nbt byteArray expects signed 8-bit ints
            bytes.push(b > 127 ? b - 256 : b);
            if (v === 0) break;
        }
    }
    return bytes;
}

function makeStructureNbtBuffer(size, palette, blocks) {
    const tag = {
        type: 'compound',
        name: '',
        value: {
            size: { type: 'list', value: { type: 'int', value: size } },
            palette: {
                type: 'list',
                value: {
                    type: 'compound',
                    value: palette.map((entry) => {
                        const obj = {
                            Name: { type: 'string', value: entry.Name },
                        };
                        if (entry.Properties) {
                            const props = {};
                            for (const [k, v] of Object.entries(
                                entry.Properties,
                            )) {
                                props[k] = { type: 'string', value: String(v) };
                            }
                            obj.Properties = { type: 'compound', value: props };
                        }
                        return obj;
                    }),
                },
            },
            blocks: {
                type: 'list',
                value: {
                    type: 'compound',
                    value: blocks.map((b) => ({
                        pos: {
                            type: 'list',
                            value: { type: 'int', value: b.pos },
                        },
                        state: { type: 'int', value: b.state },
                    })),
                },
            },
        },
    };
    return zlib.gzipSync(nbt.writeUncompressed(tag));
}

test('parses gzipped .litematic with bit-packed states spanning 64-bit longs and negative Size', async () => {
    // 5 palette entries -> 3 bits per entry. 25 entries = 75 bits (spans 2 longs across bit 63/64!).
    const palette = [
        { Name: 'minecraft:air' },
        { Name: 'minecraft:cobblestone' },
        {
            Name: 'minecraft:oak_stairs',
            Properties: { facing: 'north', half: 'bottom' },
        },
        {
            Name: 'minecraft:wall_torch',
            Properties: { facing: 'east' },
        },
        {
            Name: 'minecraft:oak_slab',
            Properties: { type: 'double' },
        },
        {
            Name: 'minecraft:oak_door',
            Properties: { facing: 'north', half: 'upper' },
        },
    ];

    // Region Size (-5, 1, 5) => abs 5x1x5 = 25 indices; put non-air at index 0, 21 (spans 64-bit boundary!), 22, 23, 24
    const indices = new Array(25).fill(0);
    indices[0] = 1; // cobblestone at lx=0, lz=0
    indices[21] = 2; // oak_stairs at index 21 (bits 63..65 -> crosses 64-bit boundary!) lx=1, lz=4
    indices[22] = 3; // wall_torch -> itemName: torch, lx=2, lz=4
    indices[23] = 4; // double oak_slab -> itemCount: 2, lx=3, lz=4
    indices[24] = 5; // upper oak_door -> skipped!

    const longs = packLitematicStates(indices, palette.length);

    const tag = {
        type: 'compound',
        name: '',
        value: {
            Regions: {
                type: 'compound',
                value: {
                    Main: {
                        type: 'compound',
                        value: {
                            Position: {
                                type: 'compound',
                                value: {
                                    x: { type: 'int', value: 4 },
                                    y: { type: 'int', value: 0 },
                                    z: { type: 'int', value: 0 },
                                },
                            },
                            Size: {
                                type: 'compound',
                                value: {
                                    x: { type: 'int', value: -5 },
                                    y: { type: 'int', value: 1 },
                                    z: { type: 'int', value: 5 },
                                },
                            },
                            BlockStatePalette: {
                                type: 'list',
                                value: {
                                    type: 'compound',
                                    value: palette.map((p) => {
                                        const entry = {
                                            Name: {
                                                type: 'string',
                                                value: p.Name,
                                            },
                                        };
                                        if (p.Properties) {
                                            const props = {};
                                            for (const [k, v] of Object.entries(
                                                p.Properties,
                                            )) {
                                                props[k] = {
                                                    type: 'string',
                                                    value: v,
                                                };
                                            }
                                            entry.Properties = {
                                                type: 'compound',
                                                value: props,
                                            };
                                        }
                                        return entry;
                                    }),
                                },
                            },
                            BlockStates: { type: 'longArray', value: longs },
                        },
                    },
                },
            },
        },
    };

    const buf = zlib.gzipSync(nbt.writeUncompressed(tag));
    const parsed = await parseSchematicBuffer(buf, 'test_lite', '.litematic');

    assert.equal(parsed.format, 'litematic');
    assert.equal(parsed.blocks.length, 4); // upper door & air skipped!
    assert.deepEqual(parsed.materials, {
        cobblestone: 1,
        oak_stairs: 1,
        torch: 1,
        oak_slab: 2,
    });

    const stairs = parsed.blocks.find((b) => b.name === 'oak_stairs');
    assert.deepEqual(stairs.props, { facing: 'north', half: 'bottom' });
    const wallTorch = parsed.blocks.find((b) => b.name === 'wall_torch');
    assert.equal(wallTorch.itemName, 'torch');
});

test('parses Sponge .schem v2 and v3 with varint indices and block-state strings', async () => {
    // v2 with multi-byte varint index 130
    const paletteV2 = {
        'minecraft:air': { type: 'int', value: 0 },
        'minecraft:spruce_planks': { type: 'int', value: 1 },
        'minecraft:spruce_stairs[facing=west,half=top]': {
            type: 'int',
            value: 130,
        },
    };
    const v2Tag = {
        type: 'compound',
        name: '',
        value: {
            Version: { type: 'int', value: 2 },
            Width: { type: 'short', value: 2 },
            Height: { type: 'short', value: 1 },
            Length: { type: 'short', value: 1 },
            Palette: { type: 'compound', value: paletteV2 },
            BlockData: {
                type: 'byteArray',
                value: encodeVarints([1, 130]),
            },
        },
    };
    const schemV2 = await parseSchematicBuffer(
        zlib.gzipSync(nbt.writeUncompressed(v2Tag)),
        'v2',
        '.schem',
    );
    assert.equal(schemV2.format, 'schem');
    assert.equal(schemV2.blocks.length, 2);
    assert.deepEqual(schemV2.blocks[1].props, { facing: 'west', half: 'top' });

    // v3 wrapped in Schematic -> Blocks -> Palette / Data
    const v3Tag = {
        type: 'compound',
        name: '',
        value: {
            Schematic: {
                type: 'compound',
                value: {
                    Version: { type: 'int', value: 3 },
                    Width: { type: 'short', value: 1 },
                    Height: { type: 'short', value: 2 },
                    Length: { type: 'short', value: 1 },
                    Blocks: {
                        type: 'compound',
                        value: {
                            Palette: {
                                type: 'compound',
                                value: {
                                    'minecraft:stone_bricks': {
                                        type: 'int',
                                        value: 0,
                                    },
                                    'minecraft:lantern[hanging=true]': {
                                        type: 'int',
                                        value: 1,
                                    },
                                },
                            },
                            Data: {
                                type: 'byteArray',
                                value: encodeVarints([0, 1]),
                            },
                        },
                    },
                },
            },
        },
    };
    const schemV3 = await parseSchematicBuffer(
        zlib.gzipSync(nbt.writeUncompressed(v3Tag)),
        'v3',
        '.schem',
    );
    assert.equal(schemV3.blocks.length, 2);
    assert.equal(schemV3.blocks[1].name, 'lantern');
    assert.equal(schemV3.blocks[1].props.hanging, 'true');
});

test('parses vanilla Structure Block .nbt and rotates coordinates and block properties 0/90/180/270 deg', async () => {
    const buf = makeStructureNbtBuffer(
        [3, 1, 2],
        [
            {
                Name: 'minecraft:oak_stairs',
                Properties: { facing: 'north', half: 'bottom' },
            },
            {
                Name: 'minecraft:oak_log',
                Properties: { axis: 'x' },
            },
            {
                Name: 'minecraft:oak_sign',
                Properties: { rotation: '2' },
            },
        ],
        [
            { pos: [0, 0, 0], state: 0 },
            { pos: [2, 0, 0], state: 1 },
            { pos: [2, 0, 1], state: 2 },
        ],
    );

    const parsed = await parseSchematicBuffer(buf, 'house', '.nbt');
    assert.equal(parsed.format, 'nbt');
    assert.deepEqual(parsed.size, { x: 3, y: 1, z: 2 });

    // Rotate 90 CW (east): size 3x1x2 -> 2x1x3, facing north->east, axis x->z, rotation 2->6
    const east = rotateSchematic(parsed, 'east');
    assert.deepEqual(east.size, { x: 2, y: 1, z: 3 });
    assert.equal(
        east.blocks.find((b) => b.name === 'oak_stairs').props.facing,
        'east',
    );
    assert.equal(
        east.blocks.find((b) => b.name === 'oak_log').props.axis,
        'z',
    );
    assert.equal(
        east.blocks.find((b) => b.name === 'oak_sign').props.rotation,
        '6',
    );

    // Rotate 180 (south): facing north->south, axis x->x, rotation 2->10
    const south = rotateSchematic(parsed, 'south');
    assert.equal(
        south.blocks.find((b) => b.name === 'oak_stairs').props.facing,
        'south',
    );
    assert.equal(
        south.blocks.find((b) => b.name === 'oak_log').props.axis,
        'x',
    );
    assert.equal(
        south.blocks.find((b) => b.name === 'oak_sign').props.rotation,
        '10',
    );

    // Rotate 270 (west): facing north->west, axis x->z, rotation 2->14
    const west = rotateSchematic(parsed, 'west');
    assert.equal(
        west.blocks.find((b) => b.name === 'oak_stairs').props.facing,
        'west',
    );
    assert.equal(
        west.blocks.find((b) => b.name === 'oak_log').props.axis,
        'z',
    );
    assert.equal(
        west.blocks.find((b) => b.name === 'oak_sign').props.rotation,
        '14',
    );
});

test('parseBlockStateString and mapBlockToItem handle special wall/double blocks', () => {
    assert.deepEqual(
        parseBlockStateString('minecraft:oak_wall_sign[facing=south]'),
        { name: 'oak_wall_sign', props: { facing: 'south' } },
    );
    assert.deepEqual(mapBlockToItem('oak_wall_sign'), {
        itemName: 'oak_sign',
        itemCount: 1,
    });
    assert.deepEqual(mapBlockToItem('spruce_slab', { type: 'double' }), {
        itemName: 'spruce_slab',
        itemCount: 2,
    });
    assert.deepEqual(mapBlockToItem('snow', { layers: '3' }), {
        itemName: 'snow',
        itemCount: 3,
    });
    assert.deepEqual(mapBlockToItem('white_candle', { candles: '4' }), {
        itemName: 'white_candle',
        itemCount: 4,
    });
    assert.deepEqual(mapBlockToItem('sea_pickle', { pickles: '2' }), {
        itemName: 'sea_pickle',
        itemCount: 2,
    });
    assert.deepEqual(mapBlockToItem('turtle_egg', { eggs: '3' }), {
        itemName: 'turtle_egg',
        itemCount: 3,
    });
});

test('validates URLs against SSRF/http/non-schematic paths and guards local path traversal', async () => {
    assert.equal(
        validateSchematicUrl('https://example.com/builds/MyHouse.litematic').ok,
        true,
    );
    assert.equal(
        validateSchematicUrl('http://example.com/builds/house.litematic').ok,
        false,
    );
    assert.equal(
        validateSchematicUrl('https://localhost/house.litematic').ok,
        false,
    );
    assert.equal(
        validateSchematicUrl('https://127.0.0.1/house.schem').ok,
        false,
    );
    assert.equal(
        validateSchematicUrl('https://192.168.1.5/house.nbt').ok,
        false,
    );
    assert.equal(
        validateSchematicUrl('https://10.0.0.2/house.nbt').ok,
        false,
    );
    assert.equal(
        validateSchematicUrl('https://[::1]/house.nbt').ok,
        false,
    );
    assert.equal(
        validateSchematicUrl('https://example.com/page.html').ok,
        false,
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schem-test-'));
    try {
        const sampleBuf = makeStructureNbtBuffer(
            [1, 1, 1],
            [{ Name: 'minecraft:stone' }],
            [{ pos: [0, 0, 0], state: 0 }],
        );
        fs.writeFileSync(path.join(tmpDir, 'Cabin.nbt'), sampleBuf);

        assert.deepEqual(listSchematics(tmpDir), ['Cabin.nbt']);
        assert.ok(resolveLocalSchematicPath('cabin', tmpDir));
        assert.ok(resolveLocalSchematicPath('Cabin.nbt', tmpDir));
        assert.equal(resolveLocalSchematicPath('../Cabin.nbt', tmpDir), null);
        assert.equal(resolveLocalSchematicPath('sub/Cabin.nbt', tmpDir), null);

        const loadedLocal = await loadSchematicReference('cabin', {
            schematicsDir: tmpDir,
        });
        assert.equal(loadedLocal.blocks.length, 1);

        // Download via mocked fetch and save to schematicsDir
        const fakeFetch = async () => ({
            ok: true,
            status: 200,
            headers: { get: () => String(sampleBuf.length) },
            arrayBuffer: async () => sampleBuf,
        });
        const downloaded = await downloadSchematic(
            'https://example.com/files/Tower.nbt',
            tmpDir,
            fakeFetch,
        );
        assert.equal(downloaded.name, 'Tower');
        assert.equal(downloaded.savedFilename, 'Tower.nbt');
        assert.equal(fs.existsSync(path.join(tmpDir, 'Tower.nbt')), true);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('hardens schematic downloads against hex/int SSRF, DNS rebinding, unsafe redirects, and quota exhaustion', async () => {
    // Hex-mapped IPv6, integer IPv4, benchmark subnet, and embedded credentials
    assert.equal(
        validateSchematicUrl('https://[::ffff:7f00:1]/house.nbt').ok,
        false,
    );
    assert.equal(
        validateSchematicUrl('https://2130706433/house.nbt').ok,
        false,
    );
    assert.equal(
        validateSchematicUrl('https://198.18.0.10/house.nbt').ok,
        false,
    );
    assert.equal(
        validateSchematicUrl('https://user:secret@example.com/house.nbt').ok,
        false,
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schem-ssrf-'));
    try {
        const sampleBuf = makeStructureNbtBuffer(
            [1, 1, 1],
            [{ Name: 'minecraft:stone' }],
            [{ pos: [0, 0, 0], state: 0 }],
        );

        // 1) DNS rebinding: public hostname resolving to private/loopback IP must be blocked before fetch!
        let fetchCalledOnRebind = false;
        await assert.rejects(
            () =>
                downloadSchematic(
                    'https://rebind.example.com/builds/Evil.nbt',
                    tmpDir,
                    async () => {
                        fetchCalledOnRebind = true;
                        throw new Error('Should not be reached');
                    },
                    {
                        lookupImpl: async () => [
                            { address: '127.0.0.1', family: 4 },
                        ],
                    },
                ),
            /local or private network/,
        );
        assert.equal(fetchCalledOnRebind, false);

        // 2) Redirect to private IP or HTTP must be blocked
        await assert.rejects(
            () =>
                downloadSchematic(
                    'https://example.com/builds/Start.nbt',
                    tmpDir,
                    async () => ({
                        ok: false,
                        status: 302,
                        headers: {
                            get: (h) =>
                                h.toLowerCase() === 'location'
                                    ? 'https://10.0.0.8/secret.nbt'
                                    : null,
                        },
                    }),
                    {
                        lookupImpl: async () => [
                            { address: '93.184.216.34', family: 4 },
                        ],
                    },
                ),
            /Unsafe redirect blocked/,
        );

        // 3) Safe HTTPS redirect to public CDN host succeeds
        let hopCount = 0;
        const redirected = await downloadSchematic(
            'https://example.com/builds/Redirected.nbt',
            tmpDir,
            async () => {
                hopCount++;
                if (hopCount === 1) {
                    return {
                        ok: false,
                        status: 302,
                        headers: {
                            get: (h) =>
                                h.toLowerCase() === 'location'
                                    ? 'https://cdn.example.com/files/RedirectedFinal.nbt'
                                    : null,
                        },
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    headers: { get: () => String(sampleBuf.length) },
                    arrayBuffer: async () => sampleBuf,
                };
            },
            {
                lookupImpl: async () => [
                    { address: '93.184.216.34', family: 4 },
                ],
            },
        );
        assert.equal(hopCount, 2);
        assert.equal(redirected.savedFilename, 'Redirected.nbt');

        // 4) Folder quota enforcement (maxFiles & maxTotalBytes)
        await assert.rejects(
            () =>
                downloadSchematic(
                    'https://example.com/builds/TooMany.nbt',
                    tmpDir,
                    async () => ({
                        ok: true,
                        status: 200,
                        headers: { get: () => String(sampleBuf.length) },
                        arrayBuffer: async () => sampleBuf,
                    }),
                    { maxFiles: 1 },
                ),
            /quota exceeded/,
        );

        await assert.rejects(
            () =>
                downloadSchematic(
                    'https://example.com/builds/TooBigDir.nbt',
                    tmpDir,
                    async () => ({
                        ok: true,
                        status: 200,
                        headers: { get: () => String(sampleBuf.length) },
                        arrayBuffer: async () => sampleBuf,
                    }),
                    { maxFiles: 50, maxTotalBytes: 10 },
                ),
            /size quota exceeded/,
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
