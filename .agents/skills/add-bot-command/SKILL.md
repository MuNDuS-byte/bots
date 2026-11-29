---
name: add-bot-command
description: Comprehensive guide for adding or modifying chat commands in Chop-trees-bot (Mineflayer). Covers dispatcher anatomy in index.js, cancellation request counters, sleeping bot conventions, plugin vs inline commands, test suite mocking, and documentation.
---

# Adding a Bot Command to Chop-trees-bot

This skill guides you through implementing and testing new commands in the Mineflayer bot codebase.

---

## 1. Dispatcher Architecture (`index.js`)

All chat commands enter through `bot.on('chat', (username, message) => { ... })`.

### 1.1 Message Normalization & Self-Message Guard
```javascript
if (username === bot.username) return;
const command = message.trim().toLowerCase().replace(/\s+/g, ' ');
```
- The bot ignores its own messages.
- Commands are normalized to lowercase with collapsed whitespace. If a command accepts arguments (e.g., `find <block>`), check using `command.startsWith('prefix ')` or regex and extract arguments accordingly.

### 1.2 The Three Global Command Lists (Must Be Updated!)
Whenever a new command is added, it must be added to three distinct lists in `index.js`:

1. **Inventory interruption list:**
   ```javascript
   if (['chop', 'stop chop', ..., '<your-command>'].includes(command)) {
       inventoryRequest++;
   }
   ```
2. **`digForward` stopping list:**
   ```javascript
   if (bot.digForward.active && ['chop', 'stop chop', ..., '<your-command>'].includes(command)) {
       bot.digForward.stop();
   }
   ```
3. **`chop` busy rejection list:**
   ```javascript
   if (bot.chop.active) {
       if (['chop', 'dig forward', ..., '<your-command>'].includes(command)) {
           bot.chat('I am busy chopping a tree. Use "stop chop" first.');
       }
       return;
   }
   ```
   > [!IMPORTANT]
   > Do **not** include stop commands (e.g., `stop chop`, `stop dig forward`, `stop <name>`) in the `chop` busy list, otherwise users won't be able to stop active tasks!

---

## 2. Cancellation Pattern (Request Counters)

To prevent race conditions and overlapping tasks:

1. Declare a top-level counter in `index.js`:
   ```javascript
   let yourCommandRequest = 0;
   ```
2. In the command handler, increment your counter and capture the current ID:
   ```javascript
   const request = ++yourCommandRequest;
   ```
3. **Interrupt other tasks**: Bump existing counters and reset movement:
   ```javascript
   giveRequest++;
   sleepRequest++;
   boatRequest++;
   inventoryRequest++;
   following = false;
   bot.pathfinder.setGoal(null);
   ```
4. **Crucial**: Make sure all *other* command handlers in `index.js` also increment `yourCommandRequest++` so subsequent commands cancel your task.
5. In your async function, verify the request after **every** `await`:
   ```javascript
   async function yourTask(request, ...) {
       // ... step 1 ...
       await bot.pathfinder.goto(...);
       if (request !== yourCommandRequest) return; // Stale request, cancel!

       // ... step 2 ...
       await bot.someAction(...);
       if (request !== yourCommandRequest) return;
   }
   ```
6. In `.catch()`, suppress errors if the request was cancelled:
   ```javascript
   void yourTask(request).catch((error) => {
       if (request !== yourCommandRequest) return;
       console.error('Could not execute command:', error);
       bot.chat('I could not complete the action.');
   });
   ```

---

## 3. Handling Bot States

### 3.1 Sleeping Bot (`bot.isSleeping`)
Determine which pattern fits your command:
- **Refusing commands** (e.g., `chop`, `dig forward`, `boat`):
  ```javascript
  if (bot.isSleeping) {
      bot.chat('I cannot <action> while sleeping.');
      return;
  }
  ```
- **Waking commands** (e.g., `come`, `follow`, `give`):
  ```javascript
  if (bot.isSleeping) {
      void bot.wake().catch((err) => console.error('Could not wake:', err));
  }
  ```

### 3.2 Target Player Check
If your command interacts with or navigates to the sender (`username`):
```javascript
const player = bot.players[username]?.entity;
if (!player) {
    bot.chat(`I cannot see ${username} right now.`);
    return;
}
```

### 3.3 Sequential Task Queue (Optional)
If multiple invocations must not overlap (e.g., item dropping in `give`):
```javascript
let taskQueue = Promise.resolve();
taskQueue = taskQueue
    .catch(() => {})
    .then(() => yourTask(request))
    .catch((error) => {
        if (request !== yourCommandRequest) return;
        bot.chat('Action failed.');
    });
```

---

## 4. Implementation Location: Inline vs Plugin

- **Inline Function (`index.js`):** Use for short, direct interactions (e.g., `give`, `sleep`, `boat`, `inventory`, `come`, `follow`).
- **External Plugin (`<name>.js`):** Use for long-running, multi-step, loop-based behaviors (e.g., `chop.js`, `digForward.js`).
  - Export a function `(bot) => { ... }`.
  - Attach state to `bot.<name> = { active: false, start: async () => {}, stop: () => {} }`.
  - Load in `index.js`: `bot.loadPlugin(require('./<name>'));`.

---

## 5. Testing Requirements (`test/index.test.js`)

Run tests with `npm test` (`node --test test/*.test.js`).

### 5.1 If You Added an External Plugin
You **must** stub it inside `loadBot()` in `test/index.test.js`:
```javascript
mockModule('./<yourPlugin>', (b) => {
    b.<yourPlugin> = { active: false, start: mock.fn(async () => {}), stop: mock.fn() };
});
```
Otherwise, existing tests will fail loading the real module.

### 5.2 Update Existing Collective Tests
In `test/index.test.js`, locate:
```javascript
test('other commands are refused while chopping, except stop chop', () => {
    // ...
    for (const command of ['come', 'follow', 'dig forward', 'give', 'inventory', 'sleep', 'chop', 'boat', '<your-command>']) {
        say(bot, command);
    }
```
Add your command to this list so chopping busy state coverage is verified.

### 5.3 Write Dedicated Unit Tests
Add tests for your command in `test/index.test.js` (or a dedicated `test/<name>.test.js` if it's a plugin):
1. **Normal execution:** Checks chat responses and actions.
2. **Sleeping behavior:** Either verifies rejection message or verifies `bot.wake()` was called.
3. **Interruption / cancellation:** Verifies bumping counters halts previous runs.
4. **Case and whitespace insensitivity:** Verifies `say(bot, '   YOUR   COMMAND   ')`.
5. **No unintended aliases:** Test common typos or variants to ensure strict command matching.

Use helpers from `test/helpers.js`:
- `flush()`: Lets pending promises / ticks resolve.
- `say(bot, message, username)`: Emits bot chat event.
- `addPlayer(bot, username, position)`: Adds a fake player entity.

---

## 6. Documentation Checklist

1. Document the command in `commands.md`:
   ```markdown
   ## <command>

   Short description of what the bot does, distances/limits, and failure conditions.

   ## stop <command> (if applicable)

   How to stop the task.
   ```
2. Verify:
   - Run `npm test` to confirm all tests pass.
   - Run `git diff --check` to check for whitespace/formatting issues.
   - Review `git diff` to ensure changes are strictly scoped.
   - Do **not** commit unless explicitly requested by the user.
