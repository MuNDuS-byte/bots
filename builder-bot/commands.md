# Builder Bot Commands

Run with `npm run start:builder`. Connects with username `builder`.

Supports all [shared commands](../shared/commands.md) (`come`, `follow`, `stop follow`, `sleep`, `give`, `boat`, `cart`, `portal`, `inventory`, `help`).

During `give`, the bot keeps pickaxes, shovels, axes, beds, and food while dropping building materials.

All commands below can be sent directly or prefixed with `builder` (e.g. `builder lamp add`, `builder build house`).

---

## Schematic Building (`build`)

Place `.litematic` (Litematica), `.schem` (WorldEdit/Sponge v2–v3), or `.nbt` (vanilla Structure Block) files inside `builder-bot/schematics/`, or pass a direct `https://` link to one of those file formats (the bot validates and saves it into `builder-bot/schematics/` automatically).

### build list

Lists all schematic files available in `builder-bot/schematics/`. Read-only: works during active tasks without interrupting them.

### build info \<name|url\>

Loads the schematic without building and reports its dimensions (`WxHxD`), total block count, and full material list. Read-only: works during active tasks without interrupting them.

### build \<name|url\> [dir]

Builds the schematic anchored at your current block position (`player.position.floored()`), rotated `0° / 90° / 180° / 270°` to match your facing direction (or explicit `north`/`south`/`east`/`west`).

- **Site clearing:** automatically clears obstructing foreign blocks inside the rotated bounding box using the best available tool (skipping unbreakable blocks like `bedrock` and blocks that already match the schematic).
- **Hybrid resource supply & auto-unloading:** automatically withdraws needed blocks from nearby chests/barrels within 24 blocks, builds in batches, and pauses only when a needed block is unavailable in both inventory and nearby chests (picking up dropped items and periodically re-checking chests until restocked). If the bot's inventory is full, it automatically deposits unneeded blocks (such as dug clearing trash, excess materials, or blocks not needed in the current band) into nearby chests while keeping tools, beds, and food, then takes the needed material. If both inventory and nearby chests are full, it warns you to free a slot or place an empty chest.
- **Two-pass banded construction & scaffolding:** builds bottom-to-top in 4-block vertical bands (structural blocks first, then attached blocks like doors, trapdoors, torches, and lanterns), automatically pillaring up with spare temporary scaffold blocks for upper floors/roofs and dismantling scaffolds when done.

Refused while sleeping or while another `lamp`/`build` task is running.

### build \<name|url\> \<x\> \<y\> \<z\> [dir]

Same as `build <name|url>`, using explicit integer anchor coordinates `(x, y, z)` and optional rotation (`north`/`south`/`east`/`west`, defaults to `north`). Works even when you are out of view.

### build resume

Resumes the last interrupted schematic build at its saved anchor coordinates and facing direction (persisted in `builder-bot/build-state.json`, so it even survives bot restarts). Already-placed blocks are skipped automatically. Refused while sleeping or while another `lamp`/`build` task is running.

### build cancel

Discards the saved paused schematic build so `build resume` will no longer continue it. Refused while a build is actively running (use `stop build` first).

### build status

Shows current schematic build progress (`placed/total`, percentage, and current state), or the saved paused build if one can be resumed. Read-only: works during active tasks without interrupting them.

### stop build

Immediately stops schematic building or resource waiting, safely closes any open chest, releases controls, and restores movement settings. The build anchor and direction remain saved so you can continue later with `build resume`.

---

## Streetlamp Building (`lamp`)

### lamp add

Adds a lamppost build point at your current block position, facing the cardinal direction you are looking (`north`, `south`, `east`, or `west`). Does not interrupt active `follow`, so you can lead the bot along a road and mark multiple spots on the move. Duplicate coordinates are rejected.

### lamp add \<x\> \<y\> \<z\> \<dir\>

Adds a lamppost build point at explicit integer coordinates `(x, y, z)` (the bottom cobblestone block standing on the ground) facing `<dir>` (`north`/`n`, `south`/`s`, `east`/`e`, or `west`/`w`). Works even when you are outside the bot's view range.

### lamp list

Lists all queued lamppost points with their 1-based index, coordinates, and facing direction, plus the total resources required to build them all. Read-only: works even while building or sleeping without interrupting active tasks.

### lamp undo

Removes the most recently added lamppost point from the queue. Does not interrupt `follow`.

### lamp remove \<index\>

Removes the lamppost point at the 1-based `<index>` shown by `lamp list`. Does not interrupt `follow`.

### lamp clear

Clears all queued lamppost points. Does not interrupt `follow`.

### lamp build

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

Refused while sleeping. While active (waiting for resources or building), other commands except `help`, `inventory`, `lamp list`, `build list`, `build info`, `build status`, and `stop lamp` are refused.

### stop lamp

Stops waiting for resources or cancels active lamppost construction immediately. Unfinished points remain saved in the queue.
