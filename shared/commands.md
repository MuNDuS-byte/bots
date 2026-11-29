# Shared Commands

Available in every bot via the `shared` module.

## come

The bot walks to your current position and stops there.

## follow

The bot follows you as you move.

## stop follow

The bot stops following.

## sleep

The bot finds a bed within 30 blocks and sleeps in it.

## give

The bot drops its items in front of itself, keeping all axes and food.

## boat

The bot finds an available boat within 32 blocks, walks to it, and gets in. The command ends as soon as the bot sits down; any other command interrupts the walk to the boat.

## cart

The bot finds an available rideable minecart within 32 blocks, walks to it, and gets in. The command ends as soon as the bot sits down; any other command interrupts the walk to the minecart.

## portal

The bot finds a lit Nether portal (`nether_portal`) within 32 blocks, walks inside the bottom portal frame block, and waits to teleport dimensions. Refused while sleeping; any other command interrupts walking or waiting in the portal.

## inventory

The bot lists the items it carries. Another command stops the remaining messages.

## help

The bot lists all available commands in chat. Works at any time (including while sleeping or performing another task) without interrupting active tasks.
