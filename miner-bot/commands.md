# Miner Bot Commands

Includes all [shared commands](../shared/commands.md) (`come`, `follow`, `stop follow`, `sleep`, `give`, `boat`, `cart`, `portal`, `inventory`, `help`). When `give` is used on the miner bot, it additionally keeps pickaxes, shovels, and torches in its inventory.

## !mine start

Starts autonomous prospecting and corridor mining for all configured valuable ores (`coal`, `iron`, `copper`, `gold`, `redstone`, `emerald`, `lapis`, `diamond`, `quartz`, `debris`). Requires at least 1 pickaxe, 1 shovel, and 1 torch in inventory (`ancient_debris` requires a diamond or netherite pickaxe).

## !mine start <ore>

Starts autonomous prospecting focused only on the specified ore family (`gold`, `iron`, `coal`, `diamond`, `debris`). When `debris` (or `ancient_debris`) is selected, the bot requires a diamond or netherite pickaxe and automatically staircases to `Y = 15` before excavating its mining corridor. If an unsupported ore key is passed, the bot lists valid keys and remains idle.

## !mine stop

Immediately halts autonomous mining, aborts pathfinding and digging, clears control states, and returns the bot to idle. Any other command will also interrupt and stop active mining.
