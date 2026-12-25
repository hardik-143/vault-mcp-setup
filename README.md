# Obsidian vault on Cloudflare, with an MCP server for Claude

Your notes live in your own Cloudflare R2 bucket. Obsidian syncs with the bucket, and Claude searches, reads and edits the same notes through an MCP server (a Cloudflare Worker).

    Obsidian  <-- Remotely Save -->  R2 bucket  <-->  Worker (/mcp)  <-->  Claude

These steps are for a Mac. Run them in Terminal from this folder, in order. To have Claude Code do most of it, including the Cloudflare pages in Chrome, paste the prompt from [PROMPT.md](PROMPT.md) instead.

## 1. Before you start

- Node 22 or newer, Python 3, Obsidian and Claude Code installed.
- A Cloudflare account. Sign in at https://dash.cloudflare.com and keep that tab open.
- In the dashboard, open **R2** and enable it (it may ask for a payment method).

## 2. Create the Cloudflare storage

```bash
npm install
npx wrangler login
npx wrangler whoami        # check that this is YOUR account
npx wrangler r2 bucket create obsidian-vault
npx wrangler d1 create vault-index
npx wrangler kv namespace create OAUTH_KV
```

If wrangler offers to edit the config file for you, say no. Open `wrangler.jsonc` and replace `PUT_D1_ID_HERE` and `PUT_KV_ID_HERE` with the IDs printed by the last two commands. Then create the search tables:

```bash
npx wrangler d1 execute vault-index --remote --file schema.sql -y
```

## 3. Create the secrets, then deploy

The token is for Claude Code. The passphrase is for claude.ai. Both are saved in your Mac's Keychain. Run these once, and set both secrets **before** deploying.

```bash
security add-generic-password -s vault-mcp -a VAULT_TOKEN -w "$(openssl rand -hex 32)"
security add-generic-password -s vault-mcp -a PASSPHRASE -w "$(openssl rand -hex 16)"

security find-generic-password -s vault-mcp -a VAULT_TOKEN -w | npx wrangler secret put VAULT_TOKEN
security find-generic-password -s vault-mcp -a PASSPHRASE -w | npx wrangler secret put VAULT_PASSPHRASE

npx wrangler deploy
```

If deploy asks for a workers.dev subdomain, choose one. It prints your URL, like `https://vault-mcp.YOUR-SUBDOMAIN.workers.dev`. Save it for the next steps and test it (a new URL can fail for a few seconds):

```bash
export VAULT_URL="https://vault-mcp.YOUR-SUBDOMAIN.workers.dev"
curl "$VAULT_URL/health"
```

## 4. Create the vault and upload it

Keep the vault folder directly in your home folder: `~/knowledge`, which is `/Users/<your-name>/knowledge`. Don't put it in Desktop, Documents or iCloud Drive (two sync systems on one folder cause conflicts), and not in `/`, which macOS locks.

Already have a vault somewhere else? **Copy** it, don't move it (moving it out of iCloud deletes it on your other devices). Do this only if `~/knowledge` doesn't exist yet, then skip the `mkdir` line below:

```bash
[ -e ~/knowledge ] && echo "~/knowledge already exists, stop" || ditto "/path/to/your/vault" ~/knowledge
```

```bash
mkdir -p ~/knowledge/{"00 Inbox","01 Projects","02 Infrastructure","03 Runbooks","04 Decisions","05 Clients & People","06 Reference","07 Daily Notes"}
cp -n starter-vault/README.md ~/knowledge/README.md

python3 scripts/seed.py ~/knowledge "$VAULT_URL"
curl -X POST -H "Authorization: Bearer $(security find-generic-password -s vault-mcp -a VAULT_TOKEN -w)" "$VAULT_URL/api/reindex?max=1000"
```

The upload should end with `failed 0`.

## 5. Connect Claude Code

```bash
claude mcp add --scope user --transport http vault "$VAULT_URL/mcp" \
  --header "Authorization: Bearer $(security find-generic-password -s vault-mcp -a VAULT_TOKEN -w)" > /dev/null
mkdir -p ~/.claude/rules && cp -n claude-rules/knowledge.md ~/.claude/rules/knowledge.md
claude mcp list            # "vault" should say Connected
```

The token is stored as plain text in `~/.claude.json`, so never share that file.

## 6. Connect Obsidian

1. Cloudflare dashboard → R2 → **Manage API tokens** → create a token with **Object Read & Write**, limited to the `obsidian-vault` bucket. Keep the Access Key ID, Secret Access Key and S3 endpoint for the next part.
2. In Obsidian, open the folder `~/knowledge` as a vault.
3. Settings → Community plugins → install and enable **Remotely Save**.
4. Choose **S3 or compatible** and enter:

| Setting | Value |
|---|---|
| Endpoint | `https://<account-id>.r2.cloudflarestorage.com` |
| Region | `auto` |
| Bucket | `obsidian-vault` |
| Access Key ID / Secret | from part 1 |
| Remote prefix | empty |
| Encryption password | empty (the server must be able to read the notes) |
| Use Accurate MTime | on |
| Sync `_` files | on |
| Conflict action | keep newer |
| Auto-sync | every 5 minutes, and on startup |

Sync runs only while Obsidian is open.

### Save everything in one local file

This writes your URL, token and passphrase to `~/vault-mcp-secrets.txt`, without showing them. Only your Mac user can read the file. It won't replace a file that already exists.

```bash
( umask 077; set -o noclobber; cat > ~/vault-mcp-secrets.txt <<EOF
VAULT MCP - PRIVATE, DO NOT SHARE

Server URL:        $VAULT_URL
MCP URL:           $VAULT_URL/mcp
VAULT_TOKEN:       $(security find-generic-password -s vault-mcp -a VAULT_TOKEN -w)
Passphrase:        $(security find-generic-password -s vault-mcp -a PASSPHRASE -w)

Cloudflare account ID:
D1 database ID:
KV namespace ID:

R2 bucket:         obsidian-vault
R2 S3 endpoint:
R2 Access Key ID:
R2 Secret Key:
EOF
)
open -e ~/vault-mcp-secrets.txt
```

Fill in the empty lines, paste the two R2 keys from the Cloudflare page, and save. The file is plain text, so keep it in your home folder: not in the vault, this repo, Desktop, Documents or any synced folder.

## 7. Check that it works

1. In a new Claude Code session: "Create a note `00 Inbox/Test.md` in the vault that says hello."
2. Sync in Obsidian. The note should appear.
3. Edit it in Obsidian and sync again. Ask Claude to read the note. It should see your edit.

## 8. Optional: claude.ai and phone

claude.ai → Settings → Connectors → Add custom connector → enter your URL with `/mcp` at the end → Connect → enter the passphrase. To see it:

```bash
security find-generic-password -s vault-mcp -a PASSPHRASE -w
```

## 9. Optional: automatic daily notes from claude-mem

This needs the claude-mem plugin. It adds a summary of each Claude Code session to `07 Daily Notes/`.

```bash
mkdir -p ~/.claude/hooks
cp hooks/mem-to-vault.py ~/.claude/hooks/
echo "{\"url\": \"$VAULT_URL\"}" > ~/.claude/hooks/vault-api.json
```

Then ask Claude Code: "Add a SessionStart and a SessionEnd hook to my user settings that run `python3 ~/.claude/hooks/mem-to-vault.py` with a 15 second timeout. Keep my existing hooks." Results are logged in `~/.claude/hooks/mem-to-vault.log`.

## Good to know

- Edits and deletes made through Claude keep the old version (`vault_history`, `vault_restore`). Changes made in Obsidian don't.
- If a note is open in Obsidian while Claude edits it, sync before you type in it, or the older copy can win.
- `wrangler login` fails with "No CSRF value in session cookie"? Sign in at dash.cloudflare.com first.
- Error 10042 means R2 is not enabled yet.
