# Lumberjack Bot Commands

Includes all [shared commands](../shared/commands.md) (`come`, `follow`, `stop follow`, `sleep`, `give`, `boat`, `portal`, `inventory`).

## chop

The bot chops nearby small trees with an axe and collects the wood. Without an argument it searches within the default radius of 10 blocks. A tree that cannot be reached or chopped is skipped for the rest of that command (it is tried only once) and the bot moves on to the next one; when no reachable tree is left it reports that and stops. Logs resting high in the leaves are not chased; the bot only stops early if its inventory has no room left for the wood. While chopping, other commands are refused until `stop chop` is sent (except `help` and `inventory`).

## chop <radius>

Same as `chop`, but searches for trees within the given radius. The radius must be an integer from `0` to `300`; anything else is rejected with a usage message and nothing is started. Example: `chop 50`.

## stop chop

The bot stops chopping trees.
