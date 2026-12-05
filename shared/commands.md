# Shared Commands

Available in every bot via the `shared` module.

Any command can be sent directly (e.g. `come`, `sleep`) to target all bots that support it, or prefixed with a bot's username (e.g. `miner come`, `chop give`, `terrain help`) to target only that specific bot.

## come

The bot walks to your current position and stops there.

## follow

The bot follows you as you move.

## stop follow

The bot stops following.

## sleep

The bot takes a bed (`*_bed`) from its inventory, places it on a nearby flat surface, and sleeps in it at night or during a thunderstorm. When it wakes up in the morning, it breaks the bed and picks it back up into its inventory. If it has no bed in its inventory, it looks for an existing bed within 20 blocks and sleeps there (it does not break existing beds). If neither is available, it reports this in chat.

## give

The bot drops its items in front of itself, keeping all axes, beds, and food (plus any bot-specific essential tools).

## boat

The bot finds an available boat within 32 blocks, walks to it, and gets in. The command ends as soon as the bot sits down; any other command interrupts the walk to the boat.

## cart

The bot finds an available rideable minecart within 32 blocks, walks to it, and gets in. The command ends as soon as the bot sits down; any other command interrupts the walk to the minecart.

## portal

The bot finds a lit Nether portal (`nether_portal`) within 32 blocks, walks inside the bottom portal frame block, and waits to teleport dimensions. Refused while sleeping; any other command interrupts walking or waiting in the portal.

## inventory

The bot lists the items it carries. Works at any time (including while chopping, mining, digging, clearing or sleeping) without interrupting or being refused by the active task. Another command stops the remaining messages.

## help

The bot lists all available commands in chat. Works at any time (including while sleeping or performing another task) without interrupting active tasks.
