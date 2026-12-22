# Terrain Bot Commands

Includes all [shared commands](../shared/commands.md) (`come`, `follow`, `stop follow`, `sleep`, `give`, `boat`, `cart`, `portal`, `inventory`, `help`).

During `give`, the bot keeps pickaxes, shovels, axes, beds, and food while dropping other items and blocks.

## dig forward [\<height\> \<width\> \<distance\>] [\<north|south|east|west\>]

Without size arguments, the bot endlessly digs a four-block-high, one-block-wide tunnel straight ahead from its own cell. When `<height>` (`1–6`), `<width>` (`1–7`), and `<distance>` (`>= 1`) are provided as positive integers, the bot digs a tunnel of that height and width (centered perpendicular to its facing direction) for up to `<distance>` blocks forward from its own cell and stops once the target distance is reached. Note that `height = 1` requires clear head space above the block for the bot to step forward.

By default, the tunnel direction follows your look direction (`north`, `south`, `east`, or `west`). You can also specify an explicit direction (`north|south|east|west` or short aliases `n|s|e|w`) after `dig forward` or after `<distance>`. If you are not visible and no explicit direction is supplied, the bot refuses with a usage hint.

In all modes, it stops with a message if there is nothing to break within 10 blocks (or within the remaining distance), if there is water, lava or a hostile mob, or if there is stone ahead and it has no pickaxe.

## stop dig forward

The bot stops digging. Any other command also stops it.

## metro \<distance\> [\<north|south|east|west\>]

Builds a 3-block-high, 2-block-wide metro tunnel (`lat = 0, 1`, expanding to the right of the facing direction) for `<distance>` blocks forward from the bot's own cell, with a solid 2-block-wide `packed_ice` floor at `y - 1`.

- Direction follows your look direction (`north`, `south`, `east`, or `west`) by default, or an explicit `north|south|east|west` (short aliases `n|s|e|w`). If you are not visible and no direction is specified, the bot refuses with a usage hint.
- Strictly uses `packed_ice` for the floor and skips floor cells that already contain `packed_ice`.
- Stops with a message if `packed_ice` runs out before starting the next step.
- Bridges over caves and voids using `packed_ice`.
- Re-digs falling blocks (gravel, sand, concrete powder, etc.) that drop into the tunnel.
- Places torches every 5 blocks when available, preferring the tunnel wall at `y = 1` and falling back to placing on the `packed_ice` floor in open caves; torch placement failures do not stop the metro.
- Stops for safety on water, lava, waterlogged blocks, hostile mobs, missing required tools, or unbreakable blocks.
- Refused while sleeping; while active, all other commands (except `help`, `inventory`, `pos`, and `stop metro`) are refused until `stop metro` is used.

## stop metro

Stops active metro building and resets movement and digging.

## pos1 [under|\<x\> \<y\> \<z\>]

Sets the first corner (`pos1`) of the shared cuboid selection used by `fill` and `clear`:
- `pos1` — saves the block at your feet (`y`).
- `pos1 under` — saves the block directly under your feet (`y - 1`, useful for replacing a floor).
- `pos1 <x> <y> <z>` — saves explicit integer coordinates (works even when you are out of view).

Does not interrupt active `follow`, so you can lead the bot while marking corners.

## pos2 [under|\<x\> \<y\> \<z\>]

Sets the second corner (`pos2`) of the shared cuboid selection. Once both corners are set, the bot announces the dimensions (`WxHxD`) and block volume. Does not interrupt active `follow`.

## pos

Shows the currently selected `pos1`, `pos2`, dimensions, and block count. Read-only: works even while clearing or filling without interrupting active tasks.

## pos clear

Clears the stored `pos1` and `pos2` selection. Does not interrupt active `follow`.

## clear [\<x1\> \<y1\> \<z1\> \<x2\> \<y2\> \<z2\>]

Clears all diggable solid blocks inside a cuboid:
- `clear` (without arguments) — uses the cuboid defined by `pos1` and `pos2`.
- `clear <x1> <y1> <z1> <x2> <y2> <z2>` — uses two explicit opposite corners given as integers in `x y z` order.

The bot announces the selected cuboid block count in chat, works from top to bottom, automatically equips the best available tool for each block (skipping air, liquids, unbreakable blocks, or blocks requiring a missing tool), and reports the cleared count when finished. Refused while sleeping; while clearing is active, all other commands (except `help`, `inventory`, `pos`, and `stop clear`) are refused until `stop clear` is used.

## stop clear

Stops clearing the current region, cancels movement and digging, and returns the bot to idle. Only `stop clear` can stop an active clear.

## fill [\<block\>]

Fills the cuboid defined by `pos1` and `pos2` with `<block>` (e.g. `fill dirt`, `fill stone_bricks`). When `<block>` is omitted (`fill`), uses the block currently held in your hand.

Before starting, the bot counts how many blocks are actually needed (excluding cells that already match `<block>` and unbreakable blocks). If it already has some blocks in its inventory, it starts filling immediately; whenever it runs out of `<block>` (or starts with 0), it pauses, announces how many blocks remain, waits near you while picking up dropped stacks, and automatically resumes right where it left off. This allows filling regions larger than a single inventory.

During filling, the bot works bottom-to-top in 4-block vertical bands, prioritizing every reachable block around its current position (lowest `y` first) before moving along the structure so walls are built in a single pass instead of walking back and forth per layer. It breaks and replaces any different breakable blocks in the region using the best available tool, overwrites liquids, steps off a target cell before placing, and sneaks when clicking interactive reference blocks. Refused while sleeping; while filling or waiting for resources, all other commands (except `help`, `inventory`, `pos`, and `stop fill`) are refused until `stop fill` is used.

## stop fill

Stops waiting for resources or cancels active region filling immediately, resetting movement and digging.
