# Builder Bot Commands

Run with `npm run start:builder`. Connects with username `builder`.

Supports all [shared commands](../shared/commands.md) (`come`, `follow`, `stop follow`, `sleep`, `give`, `boat`, `cart`, `portal`, `inventory`, `help`).

During `give`, the bot keeps pickaxes, shovels, axes, beds, and food while dropping building materials.

All commands below can be sent directly or prefixed with `builder` (e.g. `builder lamp add`).

## lamp add

Adds a lamppost build point at your current block position, facing the cardinal direction you are looking (`north`, `south`, `east`, or `west`). Does not interrupt active `follow`, so you can lead the bot along a road and mark multiple spots on the move. Duplicate coordinates are rejected.

## lamp add \<x\> \<y\> \<z\> \<dir\>

Adds a lamppost build point at explicit integer coordinates `(x, y, z)` (the bottom cobblestone block standing on the ground) facing `<dir>` (`north`/`n`, `south`/`s`, `east`/`e`, or `west`/`w`). Works even when you are outside the bot's view range.

## lamp list

Lists all queued lamppost points with their 1-based index, coordinates, and facing direction, plus the total resources required to build them all. Read-only: works even while building or sleeping without interrupting active tasks.

## lamp undo

Removes the most recently added lamppost point from the queue. Does not interrupt `follow`.

## lamp remove \<index\>

Removes the lamppost point at the 1-based `<index>` shown by `lamp list`. Does not interrupt `follow`.

## lamp clear

Clears all queued lamppost points. Does not interrupt `follow`.

## lamp build

Builds every lamppost in the queue according to the standard cobblestone-and-spruce streetlamp design (height 6 blocks, overhang 2 blocks in the chosen direction).

**Resources per lamppost:**
- `cobblestone` x1
- `cobblestone_wall` x2
- `spruce_fence` x1
- `spruce_stairs` x1
- `spruce_slab` x1
- `spruce_trapdoor` x2
- `lantern` x1
- Plus 3 reusable temporary scaffold blocks (e.g. `dirt` or spare `cobblestone` above what is needed for the lamps).

Before starting, the bot calculates total required materials for all queued points. If anything is missing, it reports the exact shortage in chat, waits near you while picking up dropped items, and automatically starts building once all resources are collected.

At each point, soft vegetation (grass, flowers, snow) is cleared automatically; if solid blocks obstruct the structure or solid ground is missing underneath, that point is skipped with a warning and kept in the queue so you can clear it and run `lamp build` again. Completed points are removed from the queue automatically.

Refused while sleeping. While active (waiting for resources or building), other commands except `help`, `inventory`, `lamp list`, and `stop lamp` are refused.

## stop lamp

Stops waiting for resources or cancels active lamppost construction immediately. Unfinished points remain saved in the queue.
