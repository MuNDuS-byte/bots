# Farmer Bot Commands

Includes all [shared commands](../shared/commands.md) (`come`, `follow`, `stop follow`, `sleep`, `give`, `boat`, `cart`, `portal`, `inventory`, `help`).

Before running any farming command (except `breed`), lead the bot to your farm base and run `sethome`. Calling `farm`, `harvest`, `plant`, `shear`, or `deposit` before setting a home replies with `Home is not set. Use "sethome" first.`.

On `give`, the farmer keeps hoes (`*_hoe`), shears, axes, beds, regular food, and up to 16 of each planting/breeding item (`wheat`, `carrot`, `potato`, `wheat_seeds`, `beetroot_seeds`, `nether_wart`), tossing excess harvest and seeds.

## sethome

Saves the bot's current floored coordinates and dimension to `farmer-bot/home.json` as the home base. Refused while sleeping, moving, or performing any active task, or if the current dimension is unknown.

## farm

Runs an autonomous farming loop across loaded chunks within `512` blocks: finds mature crops (`wheat`, `carrots`, `potatoes`, `beetroots`, `nether_wart`) directly by maturity state (so large patches of unripe crops never hide distant ripe ones), walks to them, harvests mature crops only, collects dropped items, and replants the freed `farmland` or `soul_sand` from inventory. If `farmland` gets trampled back into `dirt` (either during farming or already present inside a crop patch), the bot uses a hoe (`*_hoe`) from its inventory to re-till the soil and plants the crop matching the neighboring tiles (collecting any dropped seeds first). When no mature crops are ready, the bot periodically re-scans (`2s`) and, if it has wandered far from `home` (`> 48` blocks), returns toward `home` after several idle scans so distant parts of a large farm stay loaded. If inventory fills up, the bot automatically goes to `home`, deposits excess harvest and seeds into the home chests, returns to the saved field position, and resumes farming with a fresh block scan.

## stop farm

Stops the active farming task (`farm`, `harvest`, `plant`, `breed`, `shear`, or `deposit`), cancels movement, digging, and active waits, safely closes any open chest without losing items, and returns the bot to idle.

## harvest [radius]

Harvests mature crops (`wheat`, `carrots`, `potatoes`, `beetroots`, `nether_wart`) and collects drops within `radius` blocks of the starting position (`1..256`, default `32`) without replanting. Automatically deposits at `home` and resumes if inventory fills up.

## plant [crop]

Plants empty `farmland` within `32` blocks using `<crop>` (`wheat`, `carrot`, `potato`, `beetroot`). When `<crop>` is omitted, selects available planting material from inventory in priority order: `wheat` -> `carrot` -> `potato` -> `beetroot`.

## breed [animal]

Breeds nearby adult animals (`cow`, `sheep`, `pig`, `chicken`) within `32` blocks in pairs using `wheat` (cows, sheep), `carrot` (pigs), or seeds (chickens). Works even when `home` is not set, skips babies and animals on cooldown, and does not herd animals.

## shear

Finds nearby adult unsheared sheep within `32` blocks, shears each once using `shears` from inventory, and collects the dropped wool.

## deposit

Stops any active task, walks to the saved `home` base, and sorts excess items into chests within `16` blocks of `home` while keeping up to `16` each of `carrot`, `potato`, `wheat`, `wheat_seeds`, `beetroot_seeds`, and `nether_wart`:
- Regular `chest`: harvest (`wheat`, excess `carrot` and `potato`, `beetroot`, `poisonous_potato`, `*_wool`).
- `trapped_chest`: seeds and planting items (excess `wheat_seeds`, `beetroot_seeds`, `nether_wart`, and other seeds).

Requires the bot's current dimension to be known and match the saved `home` dimension. Unstored items remain safely in the bot's inventory if a chest is missing or full.
