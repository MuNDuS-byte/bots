# Terrain Bot Commands

Includes all [shared commands](../shared/commands.md) (`come`, `follow`, `stop follow`, `sleep`, `give`, `boat`, `cart`, `portal`, `inventory`, `help`).

## dig forward [\<height\> \<width\> \<distance\>]

Without arguments, the bot endlessly digs a four-block-high, one-block-wide tunnel straight ahead. When `<height>` (`1–6`), `<width>` (`1–7`), and `<distance>` (`>= 1`) are provided as positive integers, the bot digs a tunnel of that height and width (centered perpendicular to its facing direction) for up to `<distance>` blocks forward and stops once the target distance is reached. Note that `height = 1` requires clear head space above the block for the bot to step forward. In both modes, it stops with a message if there is nothing to break within 10 blocks (or within the remaining distance), if there is water, lava or a hostile mob, or if there is stone ahead and it has no pickaxe.

## stop dig forward

The bot stops digging. Any other command also stops it.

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

Before starting, the bot counts how many blocks are actually needed (excluding cells that already match `<block>` and unbreakable blocks) and checks that the amount fits in its inventory. If it does not yet have 100% of the needed blocks, it reports the shortage in chat, waits near you while picking up dropped items, and automatically starts once everything is collected.

During filling, the bot works bottom-to-top using multi-pass support detection so platforms and overhangs build smoothly, breaks and replaces any different breakable blocks in the region using the best available tool, overwrites liquids, steps off a target cell before placing, and sneaks when clicking interactive reference blocks. Refused while sleeping; while filling or waiting for resources, all other commands (except `help`, `inventory`, `pos`, and `stop fill`) are refused until `stop fill` is used.

## stop fill

Stops waiting for resources or cancels active region filling immediately, resetting movement and digging.
