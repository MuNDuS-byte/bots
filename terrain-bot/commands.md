# Terrain Bot Commands

Includes all [shared commands](../shared/commands.md) (`come`, `follow`, `stop follow`, `sleep`, `give`, `boat`, `cart`, `portal`, `inventory`, `help`).

## dig forward [<height> <width> <distance>]

Without arguments, the bot endlessly digs a four-block-high, one-block-wide tunnel straight ahead. When `<height>` (`1–6`), `<width>` (`1–7`), and `<distance>` (`>= 1`) are provided as positive integers, the bot digs a tunnel of that height and width (centered perpendicular to its facing direction) for up to `<distance>` blocks forward and stops once the target distance is reached. Note that `height = 1` requires clear head space above the block for the bot to step forward. In both modes, it stops with a message if there is nothing to break within 10 blocks (or within the remaining distance), if there is water, lava or a hostile mob, or if there is stone ahead and it has no pickaxe.

## stop dig forward

The bot stops digging. Any other command also stops it.

## clear <x1> <y1> <z1> <x2> <y2> <z2>

Clears all diggable solid blocks inside the cuboid defined by two opposite corners given as integers in `x y z` order. The bot announces the selected cuboid block count in chat, works from top to bottom, automatically equips the best available tool for each block (skipping air, liquids, unbreakable blocks, or blocks requiring a missing tool), and reports the cleared count when finished. Refused while sleeping; while clearing is active, all other commands (except `help` and `stop clear`) are refused until `stop clear` is used.

## stop clear

Stops clearing the current region, cancels movement and digging, and returns the bot to idle. Only `stop clear` can stop an active clear.
