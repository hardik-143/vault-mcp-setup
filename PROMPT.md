# Setup prompt

1. Install the "Claude in Chrome" extension in Chrome and sign in to it with the same account as Claude Code.
2. In Terminal, run `claude --chrome`.
3. Paste everything in the box below.

```text
Set up my own Obsidian knowledge vault on Cloudflare, with an MCP server so you can search, read and edit my notes. Do the work yourself with the terminal and Claude in Chrome. Stop only where I'm told to act below, or when something fails twice.

Code and exact commands: https://github.com/hardik-143/vault-mcp-setup
Clone it to ~/vault-mcp-setup, then read README.md and src/index.ts before running anything. README.md has the commands for each step; this prompt says how to carry them out.

RULES
- Everything goes in MY Cloudflare account. Show me the account name from `npx wrangler whoami` and wait for my OK before creating anything.
- Never print or screenshot a token, passphrase or key, and never run a command that shows one. Create secrets straight into the Mac Keychain and pipe them from there, as in the README. The only other place to save them is ~/vault-mcp-secrets.txt (step 7). Once it has secrets in it, never read that file back, and never copy it into the vault, the repo or a synced folder.
- I do these myself; open the right page, tell me what to click, and wait: signing in, 2FA, CAPTCHAs, payment details, accepting terms, approving access, and anything that shows or needs a secret.
- Check whether something exists before creating it (bucket, database, KV namespace, Worker, Keychain entries, `vault` MCP server, ~/knowledge, my Claude rules and settings). If it does, ask me. Never overwrite or delete my files.
- Shell variables don't carry over between your commands, so set VAULT_URL again in each command that uses it.
- After each step, tell me in one line what was done and how you checked it.

STEP 1: Check this Mac
Confirm this is a Mac with Node 22 or newer, npm, git, Python 3, Google Chrome and Obsidian. If something is missing, tell me what you'd install and ask first. Load the Claude in Chrome tools and check that the browser is connected. If it isn't, tell me how to connect it.
Ask me one question: do I already have an Obsidian vault to use? The vault must be a folder named `knowledge` directly in my home folder: ~/knowledge (/Users/<my-name>/knowledge). Never put it in Desktop, Documents, iCloud Drive or the disk root /. If I have a vault somewhere else, copy it to ~/knowledge as in README step 4 and leave the original untouched. If ~/knowledge already exists, ask me first.

STEP 2: Cloudflare account (Chrome)
Open https://dash.cloudflare.com in a new tab and wait for me to sign in or sign up. Then open R2 in the dashboard. If it isn't enabled, stop and let me enable it, because it may ask for a payment method.

STEP 3: Create the storage (terminal)
Run README step 2. `npx wrangler login` opens a browser page: I click Allow. Run it in the background so it can wait for me. After my OK on the account, create the R2 bucket, D1 database and KV namespace. Put my D1 and KV IDs in wrangler.jsonc yourself, keep the binding names VAULT, DB and OAUTH_KV, and make sure there are no duplicate bindings. Then create the search tables.

STEP 4: Secrets and deploy (terminal)
Run README step 3. Both secrets must be set BEFORE the first deploy. If there is no workers.dev subdomain yet, open Workers & Pages in Chrome and help me choose one. Save the deployed URL. Check that /health works, and that a POST to /mcp with no token is refused with 401. A new URL can fail for the first few seconds, so retry.

STEP 5: Vault folder and upload (terminal)
Run README step 4. If I have an existing vault, first tell me how many files would be uploaded and warn me about any that look like they contain passwords or keys, giving file names only. Wait for my OK. The upload must end with "failed 0".

STEP 6: Connect Claude Code (terminal)
Run README step 5. If ~/.claude/rules/knowledge.md already exists, show me what you'd add instead of replacing it. Check that `vault` shows Connected.

STEP 7: R2 key for Obsidian (Chrome, then me)
In the Cloudflare dashboard, go to R2 > Manage API tokens and fill in the form: name `obsidian-vault`, permission Object Read & Write, only the bucket `obsidian-vault`. Stop before the final Create button. I click it, because the next page shows the keys. Don't read or screenshot that page. Tell me to keep it open until step 8 is done.
Then save everything in one local file: run the "Save everything in one local file" command from README step 6. If ~/vault-mcp-secrets.txt already exists, ask me first. Fill in the account ID, D1 ID, KV ID and S3 endpoint by replacing those lines without displaying the file. Do this before opening it for me. Then open it in TextEdit so I can paste the two R2 keys and save. Check that its permissions are 600.

STEP 8: Obsidian (me, with your help)
Chrome can't control Obsidian, so guide me one action at a time:
- Open ~/knowledge in Obsidian (not the old vault folder, if I had one), using "Open folder as vault".
- Turn on community plugins, then install and enable Remotely Save. You can run: open "obsidian://show-plugin?id=remotely-save"
- Give me the settings from the table in README step 6, with my real endpoint filled in. I paste the two keys myself. The encryption password stays empty.
- I press "Check" in the plugin, then run the first sync.

STEP 9: Test both directions
- Create `00 Inbox/Vault test.md` through the server. Use the vault MCP tools if they're loaded in this session; otherwise use PUT /api/file with the token read from the Keychain inside the command. Ask me to sync, then check the file is in my local folder.
- Ask me to add a line to it in Obsidian and sync. Read it back through the server and check my line is there.
- Ask me before deleting the test note.

STEP 10: Extras (ask me about each one)
- claude.ai and phone: open claude.ai > Settings > Connectors in Chrome and add a custom connector named "Obsidian vault" with my URL ending in /mcp. I run the README command that shows the passphrase in my own Terminal window, enter it and approve.
- Automatic daily notes: only if I use the claude-mem plugin. Follow README step 9 and keep all my existing hooks and settings.

FINISH
Give me a short summary: my server URL, what works, what was skipped, and where each secret is stored (location only, never the value), including ~/vault-mcp-secrets.txt. Remind me to close the R2 key page and to restart Claude Code so the vault tools load.
```
