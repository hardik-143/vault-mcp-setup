/**
 * vault-mcp: the Obsidian vault on Cloudflare.
 *
 * Storage  R2 bucket VAULT, keys are vault-relative paths (same layout as the
 *          Obsidian "Remotely Save" plugin, so Obsidian syncs the same bucket).
 * Index    D1 table notes + FTS5 notes_fts, refreshed incrementally by etag
 *          (before each search and on a cron), so Obsidian edits are picked up.
 * Safety   every overwrite/delete first copies the old object to
 *          `.history/<path>@<timestamp>` (dot paths are never synced by Remotely Save).
 * Auth     /mcp: OAuth 2.1 (claude.ai connectors; passphrase consent page at /authorize)
 *          or the static `Authorization: Bearer <VAULT_TOKEN>` (Claude Code, scripts).
 *          /api/*: static token only.
 *
 * Routes   POST /mcp            MCP (streamable HTTP, JSON responses, stateless)
 *          GET|PUT|DELETE /api/file?path=   raw file access (hooks, scripts)
 *          POST /api/reindex    refresh the search index
 *          GET  /health
 *          /authorize /token /register /.well-known/*   OAuth (workers-oauth-provider)
 */

import { OAuthProvider, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  VAULT: R2Bucket;
  DB: D1Database;
  OAUTH_KV: KVNamespace;
  VAULT_TOKEN: string;
  VAULT_PASSPHRASE: string;
  OAUTH_PROVIDER: OAuthHelpers;
}

const SERVER = { name: "obsidian-vault", version: "1.0.0" };
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const TEXT_EXT = /\.(md|canvas|base|txt|json|csv|ya?ml)$/i;
const INDEX_EXT = /\.(md|canvas|base|txt)$/i;
const HISTORY = ".history/";
const MAX_READ = 200_000;
const MAX_INDEX_BODY = 400_000;
const SECRET_RE =
  /(sk-(ant-)?[A-Za-z0-9_\-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[abpr]-[A-Za-z0-9\-]{10,}|AIza[0-9A-Za-z_\-]{35}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_\-]{20,}\.eyJ[A-Za-z0-9_\-]{20,}\.[A-Za-z0-9_\-]{20,})/;

class UserError extends Error {}

/* ------------------------------------------------------------------ paths */

function hiddenOrInternal(key: string): boolean {
  return key.split("/").some((seg) => seg.startsWith("."));
}

function cleanPath(input: unknown, { file = true, addExt = true } = {}): string {
  let p = String(input ?? "").trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+/, "");
  if (!file) p = p.replace(/\/+$/, "");
  if (!p) {
    if (file) throw new UserError("path is required");
    return "";
  }
  const parts = p.split("/");
  if (parts.some((s) => s === "" || s === "." || s === "..")) throw new UserError(`invalid path: ${p}`);
  if (parts.some((s) => s.startsWith("."))) throw new UserError(`hidden paths are not allowed: ${p}`);
  if (file && addExt && !/\.[A-Za-z0-9]{1,8}$/.test(parts[parts.length - 1])) p += ".md";
  return p;
}

function folderPrefix(folder: unknown): string {
  const f = cleanPath(folder, { file: false });
  return f ? f + "/" : "";
}

function contentType(path: string): string {
  if (/\.md$/i.test(path)) return "text/markdown; charset=utf-8";
  if (/\.(json|canvas|base)$/i.test(path)) return "application/json; charset=utf-8";
  if (TEXT_EXT.test(path)) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function titleOf(path: string, body: string): string {
  const h = /^#\s+(.+)$/m.exec(body);
  return (h ? h[1] : path.split("/").pop()!.replace(/\.[^.]+$/, "")).trim().slice(0, 200);
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/* ---------------------------------------------------------------- storage */

async function listAll(env: Env, prefix = ""): Promise<R2Object[]> {
  const out: R2Object[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.VAULT.list({ prefix, cursor, limit: 1000 });
    out.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

async function readText(env: Env, path: string): Promise<{ text: string; obj: R2ObjectBody } | null> {
  const obj = await env.VAULT.get(path);
  if (!obj) return null;
  return { text: await obj.text(), obj };
}

async function backup(env: Env, path: string, obj?: R2ObjectBody | null): Promise<void> {
  const src = obj ?? (await env.VAULT.get(path));
  if (!src) return;
  const body = await src.arrayBuffer();
  await env.VAULT.put(`${HISTORY}${path}@${stamp()}`, body, { httpMetadata: src.httpMetadata });
}

async function putFile(
  env: Env,
  path: string,
  body: string | ArrayBuffer | ReadableStream,
  onlyIf?: R2Conditional,
  mtimeSec?: number,
): Promise<R2Object | null> {
  const obj = await env.VAULT.put(path, body, {
    onlyIf,
    httpMetadata: { contentType: contentType(path) },
    // Same metadata key/unit Remotely Save writes (seconds).
    customMetadata: { MTime: String(mtimeSec ?? Date.now() / 1000) },
  });
  if (obj && typeof body === "string") await indexOne(env, path, obj, body);
  return obj;
}

function guardSecrets(text: string): void {
  const m = SECRET_RE.exec(text);
  if (m) {
    throw new UserError(
      "Refused: content looks like it contains a secret (" + m[0].slice(0, 8) +
        "…). The vault must never hold secret values: record where the secret lives instead.",
    );
  }
}

/* ------------------------------------------------------------------ index */

async function indexOne(env: Env, path: string, obj: R2Object, body: string): Promise<void> {
  if (!INDEX_EXT.test(path) || hiddenOrInternal(path)) return;
  await env.DB.batch(indexStatements(env, path, obj, body));
}

function indexStatements(env: Env, path: string, obj: R2Object, body: string): D1PreparedStatement[] {
  return [
    env.DB.prepare(
      "INSERT INTO notes (path, etag, size, mtime, title) VALUES (?1, ?2, ?3, ?4, ?5) " +
        "ON CONFLICT(path) DO UPDATE SET etag = ?2, size = ?3, mtime = ?4, title = ?5",
    ).bind(path, obj.etag, obj.size, obj.uploaded.getTime(), titleOf(path, body)),
    env.DB.prepare("DELETE FROM notes_fts WHERE path = ?1").bind(path),
    env.DB.prepare("INSERT INTO notes_fts (path, title, body) VALUES (?1, ?2, ?3)").bind(
      path,
      titleOf(path, body),
      body.slice(0, MAX_INDEX_BODY),
    ),
  ];
}

function unindexStatements(env: Env, path: string): D1PreparedStatement[] {
  return [
    env.DB.prepare("DELETE FROM notes WHERE path = ?1").bind(path),
    env.DB.prepare("DELETE FROM notes_fts WHERE path = ?1").bind(path),
  ];
}

async function runBatches(env: Env, stmts: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < stmts.length; i += 60) await env.DB.batch(stmts.slice(i, i + 60));
}

/** Bring the index in line with R2. Fetches at most `maxFetch` changed files per call. */
async function reindex(env: Env, maxFetch = 300) {
  const objects = (await listAll(env)).filter((o) => INDEX_EXT.test(o.key) && !hiddenOrInternal(o.key));
  const known = new Map<string, string>();
  const rows = await env.DB.prepare("SELECT path, etag FROM notes").all<{ path: string; etag: string }>();
  for (const r of rows.results) known.set(r.path, r.etag);

  const live = new Set(objects.map((o) => o.key));
  const removed = [...known.keys()].filter((p) => !live.has(p));
  const changed = objects.filter((o) => known.get(o.key) !== o.etag);
  const batch = changed.slice(0, maxFetch);

  const stmts: D1PreparedStatement[] = removed.flatMap((p) => unindexStatements(env, p));
  for (const o of batch) {
    const got = await env.VAULT.get(o.key);
    if (!got) continue;
    stmts.push(...indexStatements(env, o.key, got, await got.text()));
  }
  await runBatches(env, stmts);
  return { files: objects.length, indexed: batch.length, removed: removed.length, pending: changed.length - batch.length };
}

function ftsQuery(q: string, mode: "AND" | "OR"): string {
  const words = q.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return words.map((w) => `"${w}"*`).join(mode === "AND" ? " " : " OR ");
}

/* ------------------------------------------------------------------ tools */

type Args = Record<string, unknown>;
type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  run: (env: Env, a: Args) => Promise<string>;
};

const str = (description: string) => ({ type: "string", description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

async function mustRead(env: Env, path: string) {
  const r = await readText(env, path);
  if (!r) throw new UserError(`not found: ${path} (use vault_search or vault_list to find the right path)`);
  return r;
}

function sectionEnd(lines: string[], start: number): number {
  const level = /^(#+)\s/.exec(lines[start])![1].length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^(#+)\s/.exec(lines[i]);
    if (m && m[1].length <= level) return i;
  }
  return lines.length;
}

const TOOLS: Tool[] = [
  {
    name: "vault_search",
    description:
      "Full-text search the Obsidian knowledge vault (all notes, ranked). Use before asking the user or re-discovering a fact. Returns paths with matching snippets.",
    inputSchema: obj(
      {
        query: str("Words to search for"),
        folder: str("Optional folder to limit the search to, e.g. '01 Projects'"),
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max results (default 10)" },
      },
      ["query"],
    ),
    annotations: { readOnlyHint: true },
    async run(env, a) {
      await reindex(env, 40);
      const limit = Math.min(Number(a.limit ?? 10) || 10, 50);
      const prefix = a.folder ? folderPrefix(a.folder) : "";
      for (const mode of ["AND", "OR"] as const) {
        const match = ftsQuery(String(a.query ?? ""), mode);
        if (!match) throw new UserError("query has no searchable words");
        const res = await env.DB.prepare(
          "SELECT path, snippet(notes_fts, 2, '**', '**', '…', 16) AS snip FROM notes_fts " +
            "WHERE notes_fts MATCH ?1 AND path LIKE ?2 ORDER BY bm25(notes_fts, 8.0, 4.0, 1.0) LIMIT ?3",
        )
          .bind(match, prefix.replace(/[%_]/g, "\\$&") + "%", limit)
          .all<{ path: string; snip: string }>();
        if (res.results.length) {
          const head = mode === "OR" ? "(no note had every word; showing notes with any word)\n\n" : "";
          return head + res.results.map((r) => `- ${r.path}\n  ${r.snip.replace(/\s+/g, " ")}`).join("\n");
        }
      }
      return "No matches.";
    },
  },
  {
    name: "vault_read",
    description: "Read a note (or any text file) from the vault by its vault-relative path, e.g. '02 Infrastructure/Where secrets live.md'.",
    inputSchema: obj({ path: str("Vault-relative path") }, ["path"]),
    annotations: { readOnlyHint: true },
    async run(env, a) {
      const path = cleanPath(a.path);
      const { text, obj } = await mustRead(env, path);
      const cut = text.length > MAX_READ ? `\n\n[truncated: ${text.length} chars, showing first ${MAX_READ}]` : "";
      return `<!-- ${path} · modified ${obj.uploaded.toISOString()} -->\n${text.slice(0, MAX_READ)}${cut}`;
    },
  },
  {
    name: "vault_list",
    description: "List files and subfolders in a vault folder (root if no folder).",
    inputSchema: obj({
      folder: str("Folder path, e.g. '01 Projects/My project'. Empty for vault root."),
      recursive: { type: "boolean", description: "List every file below the folder (default false)" },
    }),
    annotations: { readOnlyHint: true },
    async run(env, a) {
      const prefix = folderPrefix(a.folder);
      if (a.recursive) {
        const all = (await listAll(env, prefix)).filter((o) => !hiddenOrInternal(o.key));
        return all.map((o) => o.key).join("\n") || "(empty)";
      }
      const folders = new Set<string>();
      const files: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await env.VAULT.list({ prefix, delimiter: "/", cursor, limit: 1000 });
        page.delimitedPrefixes.forEach((p) => !hiddenOrInternal(p) && folders.add(p));
        page.objects.forEach((o) => !hiddenOrInternal(o.key) && !o.key.endsWith("/") && files.push(o.key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      const out = [...[...folders].sort(), ...files.sort()].map((p) => p.slice(prefix.length));
      return out.join("\n") || "(empty)";
    },
  },
  {
    name: "vault_recent",
    description: "List the most recently changed notes in the vault.",
    inputSchema: obj({
      folder: str("Optional folder to limit to"),
      limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 20" },
    }),
    annotations: { readOnlyHint: true },
    async run(env, a) {
      const prefix = a.folder ? folderPrefix(a.folder) : "";
      const all = (await listAll(env, prefix)).filter((o) => !hiddenOrInternal(o.key) && INDEX_EXT.test(o.key));
      all.sort((x, y) => y.uploaded.getTime() - x.uploaded.getTime());
      return all
        .slice(0, Number(a.limit ?? 20) || 20)
        .map((o) => `${o.uploaded.toISOString().slice(0, 16).replace("T", " ")}  ${o.key}`)
        .join("\n");
    },
  },
  {
    name: "vault_write",
    description:
      "Create a note, or replace a whole note with overwrite=true (the old version is kept in history). Prefer vault_edit or vault_append for changes to existing notes. Never write secret values.",
    inputSchema: obj(
      {
        path: str("Vault-relative path; '.md' is added if there is no extension"),
        content: str("Full file content"),
        overwrite: { type: "boolean", description: "Replace the file if it exists (default false)" },
      },
      ["path", "content"],
    ),
    async run(env, a) {
      const path = cleanPath(a.path);
      if (!TEXT_EXT.test(path)) throw new UserError("only text files (.md, .canvas, .base, .txt, .json, .csv, .yml) can be written");
      const content = String(a.content ?? "");
      guardSecrets(content);
      const existing = await env.VAULT.get(path);
      if (existing && !a.overwrite) throw new UserError(`${path} already exists: use vault_edit / vault_append, or overwrite=true`);
      if (existing) await backup(env, path, existing);
      await putFile(env, path, content);
      return `${existing ? "Replaced" : "Created"} ${path} (${content.length} chars)`;
    },
  },
  {
    name: "vault_append",
    description:
      "Append text to a note, at the end or at the end of a given heading's section. Creates the note if missing.",
    inputSchema: obj(
      {
        path: str("Vault-relative path"),
        content: str("Text to add (markdown)"),
        heading: str("Optional heading text (without #). Text goes at the end of that section; the heading is created at the end of the note if missing."),
      },
      ["path", "content"],
    ),
    async run(env, a) {
      const path = cleanPath(a.path);
      if (!TEXT_EXT.test(path)) throw new UserError("only text files can be appended to");
      const add = String(a.content ?? "").replace(/\s+$/, "");
      guardSecrets(add);
      const cur = await readText(env, path);
      let text = cur?.text ?? "";
      const heading = a.heading ? String(a.heading).replace(/^#+\s*/, "").trim() : "";
      if (heading) {
        const lines = text.split("\n");
        const at = lines.findIndex((l) => /^#+\s/.test(l) && l.replace(/^#+\s*/, "").trim() === heading);
        if (at === -1) {
          text = text.replace(/\s+$/, "") + (text.trim() ? "\n\n" : "") + `## ${heading}\n\n${add}\n`;
        } else {
          let end = sectionEnd(lines, at);
          while (end > at + 1 && lines[end - 1].trim() === "") end--;
          lines.splice(end, 0, ...add.split("\n"));
          text = lines.join("\n");
          if (!text.endsWith("\n")) text += "\n";
        }
      } else {
        text = text.replace(/\s+$/, "") + (text.trim() ? "\n\n" : "") + add + "\n";
      }
      const ok = await putFile(env, path, text, cur ? { etagMatches: cur.obj.etag } : undefined);
      if (!ok) throw new UserError(`${path} changed while appending; try again`);
      return `Appended to ${path}${heading ? ` under "${heading}"` : ""}`;
    },
  },
  {
    name: "vault_edit",
    description:
      "Replace exact text in a note. old_text must appear exactly once (include surrounding words to make it unique). Old version kept in history.",
    inputSchema: obj(
      {
        path: str("Vault-relative path"),
        old_text: str("Exact text to replace"),
        new_text: str("Replacement text (empty to delete)"),
      },
      ["path", "old_text", "new_text"],
    ),
    async run(env, a) {
      const path = cleanPath(a.path);
      const { text, obj } = await mustRead(env, path);
      const oldT = String(a.old_text ?? "");
      const newT = String(a.new_text ?? "");
      if (!oldT) throw new UserError("old_text is required");
      guardSecrets(newT);
      const n = text.split(oldT).length - 1;
      if (n !== 1) throw new UserError(`old_text found ${n} times in ${path}; it must match exactly once`);
      await backup(env, path, null);
      const ok = await putFile(env, path, text.replace(oldT, () => newT), { etagMatches: obj.etag });
      if (!ok) throw new UserError(`${path} changed while editing; read it again and retry`);
      return `Edited ${path}`;
    },
  },
  {
    name: "vault_move",
    description: "Move or rename a note (e.g. sort an Inbox item into its folder). Fails if the target exists.",
    inputSchema: obj({ from: str("Current path"), to: str("New path") }, ["from", "to"]),
    async run(env, a) {
      const from = cleanPath(a.from);
      const to = cleanPath(a.to);
      const src = await env.VAULT.get(from);
      if (!src) throw new UserError(`not found: ${from}`);
      if (await env.VAULT.head(to)) throw new UserError(`target exists: ${to}`);
      const body = await src.arrayBuffer();
      await env.VAULT.put(`${HISTORY}${from}@${stamp()}`, body, { httpMetadata: src.httpMetadata });
      if (INDEX_EXT.test(to)) await putFile(env, to, new TextDecoder().decode(body));
      else await putFile(env, to, body);
      await env.VAULT.delete(from);
      await runBatches(env, unindexStatements(env, from));
      return `Moved ${from} → ${to}. Links to the old name are not updated.`;
    },
  },
  {
    name: "vault_delete",
    description: "Delete a note. A copy is kept in history and can be restored with vault_restore.",
    inputSchema: obj({ path: str("Vault-relative path") }, ["path"]),
    annotations: { destructiveHint: true },
    async run(env, a) {
      const path = cleanPath(a.path);
      const src = await env.VAULT.get(path);
      if (!src) throw new UserError(`not found: ${path}`);
      await backup(env, path, src);
      await env.VAULT.delete(path);
      await runBatches(env, unindexStatements(env, path));
      return `Deleted ${path} (copy kept in history)`;
    },
  },
  {
    name: "vault_history",
    description: "List saved earlier versions of a note (made before each overwrite, edit, move or delete).",
    inputSchema: obj({ path: str("Vault-relative path") }, ["path"]),
    annotations: { readOnlyHint: true },
    async run(env, a) {
      const path = cleanPath(a.path);
      const vs = await listAll(env, `${HISTORY}${path}@`);
      if (!vs.length) return `No history for ${path}`;
      return vs
        .map((o) => o.key.slice(`${HISTORY}${path}@`.length))
        .sort()
        .reverse()
        .map((v) => `- ${v}`)
        .join("\n");
    },
  },
  {
    name: "vault_restore",
    description: "Restore a note to an earlier version from vault_history (the current version is saved to history first).",
    inputSchema: obj({ path: str("Vault-relative path"), version: str("Version id from vault_history") }, ["path", "version"]),
    async run(env, a) {
      const path = cleanPath(a.path);
      const v = String(a.version ?? "").trim();
      const old = await env.VAULT.get(`${HISTORY}${path}@${v}`);
      if (!old) throw new UserError(`no version ${v} for ${path}`);
      await backup(env, path, null);
      if (INDEX_EXT.test(path)) await putFile(env, path, await old.text());
      else await putFile(env, path, await old.arrayBuffer());
      return `Restored ${path} to ${v}`;
    },
  },
];

/* -------------------------------------------------------------------- MCP */

type RpcReq = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: any };

const INSTRUCTIONS =
  "This is the user's Obsidian knowledge vault (plain Markdown, synced to Obsidian). " +
  "Read README.md first for the folder layout and rules. Search before asking or re-discovering a fact. " +
  "When a task produces a lasting fact (decision, gotcha, ID, how-to, status), update the existing note " +
  "(vault_edit / vault_append) rather than creating a duplicate. Keep notes short, dated, mark unverified facts. " +
  "Never write secret values; record only where a secret lives.";

async function handleRpc(env: Env, msg: RpcReq): Promise<object | null> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  const isNotification = msg.id === undefined;

  switch (msg.method) {
    case "initialize": {
      const want = msg.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: TOOLS.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
      });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return fail(-32602, `unknown tool: ${msg.params?.name}`);
      try {
        const text = await tool.run(env, msg.params?.arguments ?? {});
        return reply({ content: [{ type: "text", text }] });
      } catch (e) {
        const text = e instanceof UserError ? e.message : `internal error: ${(e as Error).message}`;
        if (!(e instanceof UserError)) console.error(tool.name, e);
        return reply({ content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      if (isNotification) return null;
      return fail(-32601, `method not found: ${msg.method}`);
  }
}

async function handleMcp(req: Request, env: Env): Promise<Response> {
  if (req.method === "GET") return new Response("SSE stream not supported", { status: 405, headers: { Allow: "POST" } });
  if (req.method === "DELETE") return new Response(null, { status: 204 });
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  let body: RpcReq | RpcReq[];
  try {
    body = await req.json();
  } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, { status: 400 });
  }
  const msgs = Array.isArray(body) ? body : [body];
  const out = (await Promise.all(msgs.map((m) => handleRpc(env, m)))).filter((x) => x !== null);
  if (!out.length) return new Response(null, { status: 202 });
  return Response.json(Array.isArray(body) ? out : out[0]);
}

/* ------------------------------------------------------------------- REST */

async function handleApi(req: Request, env: Env, url: URL): Promise<Response> {
  try {
    if (url.pathname === "/api/reindex" && req.method === "POST") {
      return Response.json(await reindex(env, Number(url.searchParams.get("max") ?? 300)));
    }
    if (url.pathname === "/api/file") {
      const path = cleanPath(url.searchParams.get("path"), { addExt: false });
      if (req.method === "GET") {
        const o = await env.VAULT.get(path);
        if (!o) return new Response("not found", { status: 404 });
        return new Response(o.body, { headers: { "Content-Type": contentType(path), ETag: o.httpEtag } });
      }
      if (req.method === "PUT") {
        const mtime = Number(url.searchParams.get("mtime")) || undefined; // seconds, optional
        const isText = TEXT_EXT.test(path);
        const existing = await env.VAULT.get(path);
        if (isText) {
          const text = await req.text();
          if (existing) {
            const prev = await existing.text();
            if (prev === text) return Response.json({ path, unchanged: true });
            await env.VAULT.put(`${HISTORY}${path}@${stamp()}`, prev, { httpMetadata: existing.httpMetadata });
          }
          await putFile(env, path, text, undefined, mtime);
        } else {
          if (existing) await backup(env, path, existing);
          await putFile(env, path, await req.arrayBuffer(), undefined, mtime);
        }
        return Response.json({ path, written: true });
      }
      if (req.method === "DELETE") {
        const o = await env.VAULT.get(path);
        if (!o) return new Response("not found", { status: 404 });
        await backup(env, path, o);
        await env.VAULT.delete(path);
        await runBatches(env, unindexStatements(env, path));
        return Response.json({ path, deleted: true });
      }
    }
    return new Response("not found", { status: 404 });
  } catch (e) {
    if (e instanceof UserError) return new Response(e.message, { status: 400 });
    throw e;
  }
}

/* ------------------------------------------------------------------ auth */

function safeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Static token (Claude Code, hooks, scripts). */
function authorized(req: Request, env: Env): boolean {
  return safeEqual(req.headers.get("Authorization") ?? "", `Bearer ${env.VAULT_TOKEN}`);
}

async function passphraseOk(given: string, env: Env): Promise<boolean> {
  if (!env.VAULT_PASSPHRASE) return false;
  const hash = async (t: string) =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t.trim().toLowerCase())))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  return safeEqual(await hash(given), await hash(env.VAULT_PASSPHRASE));
}

const MAX_TRIES = 10;
const TRY_WINDOW = 15 * 60;

async function triesLeft(env: Env, ip: string): Promise<number> {
  return MAX_TRIES - Number((await env.OAUTH_KV.get(`rl:${ip}`)) ?? 0);
}

async function countFailure(env: Env, ip: string): Promise<void> {
  const n = Number((await env.OAUTH_KV.get(`rl:${ip}`)) ?? 0) + 1;
  await env.OAUTH_KV.put(`rl:${ip}`, String(n), { expirationTtl: TRY_WINDOW });
}

const esc = (t: unknown) =>
  String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(body: string, status = 200, headers?: Headers): Response {
  const h = new Headers(headers);
  h.set("Content-Type", "text/html; charset=utf-8");
  h.set("Cache-Control", "no-store");
  h.set("Referrer-Policy", "no-referrer");
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to your vault</title><style>
body{font:16px/1.5 system-ui,-apple-system,sans-serif;background:#f6f6f4;color:#1d1d1b;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;border:1px solid #e3e3df;border-radius:12px;padding:28px;max-width:400px;width:calc(100% - 32px);box-sizing:border-box}
h1{font-size:20px;margin:0 0 8px}p{margin:0 0 16px;color:#4a4a46}.who{font-weight:600;color:#1d1d1b}
label{display:block;font-weight:600;margin-bottom:6px}input[type=password]{width:100%;box-sizing:border-box;font:inherit;padding:10px 12px;border:1px solid #c9c9c4;border-radius:8px}
.row{display:flex;gap:8px;margin-top:16px}button{font:inherit;padding:10px 16px;border-radius:8px;border:1px solid #c9c9c4;background:#fff;cursor:pointer}
button.go{background:#1d1d1b;color:#fff;border-color:#1d1d1b;flex:1}.err{color:#a3261b;font-weight:600}</style></head>
<body><main>${body}</main></body></html>`,
    { status, headers: h },
  );
}

function consentForm(handle: string, client: string, host: string, error = ""): string {
  return `<h1>Connect to your Obsidian vault</h1>
<p><span class="who">${esc(client)}</span> wants to read and edit your vault. After you approve, you go back to <span class="who">${esc(host)}</span>.</p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${esc(handle)}">
<input type="hidden" name="client" value="${esc(client)}"><input type="hidden" name="host" value="${esc(host)}">
<label for="pp">Vault passphrase</label>
<input id="pp" name="passphrase" type="password" autocomplete="current-password" autofocus>
<div class="row"><button class="go" name="action" value="approve">Approve</button><button name="action" value="deny">Deny</button></div>
</form>`;
}

async function handleAuthorize(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (req.method === "GET") {
      const authReq = await oauth.parseAuthRequest(req);
      const d = await oauth.describeConsent(authReq);
      const tx = await oauth.beginConsent(authReq);
      return page(consentForm(tx.handle, d.clientName || d.clientId, d.redirectHost), 200, tx.headers);
    }
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });

    const form = await req.clone().formData();
    const handle = String(form.get("handle") ?? "");
    const client = String(form.get("client") ?? "");
    const host = String(form.get("host") ?? "");
    if (form.get("action") === "deny") {
      const d = await oauth.denyConsent(req, handle);
      return new Response(null, { status: 302, headers: d.headers });
    }
    const ip = req.headers.get("CF-Connecting-IP") ?? "unknown";
    if ((await triesLeft(env, ip)) <= 0) {
      return page(`<h1>Too many tries</h1><p>Wait 15 minutes, then start the connection again from your app.</p>`, 429);
    }
    if (!(await passphraseOk(String(form.get("passphrase") ?? ""), env))) {
      await countFailure(env, ip);
      return page(consentForm(handle, client, host, "Wrong passphrase."), 401);
    }
    const ok = await oauth.approveConsent(req, handle);
    const { redirectTo } = await oauth.completeAuthorization({
      request: ok.request,
      userId: "owner",
      metadata: { client: client.slice(0, 100), approvedAt: new Date().toISOString() },
      scope: ok.request.scope,
      props: { user: "owner", via: "oauth" },
    });
    const h = new Headers(ok.headers);
    h.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: h });
  } catch (e) {
    console.error("authorize", e);
    return page(
      `<h1>Couldn't connect</h1><p>${esc((e as Error).message)}</p><p>Start the connection again from your app.</p>`,
      400,
    );
  }
}

/* ------------------------------------------------------------------ entry */

const providers = new Map<string, OAuthProvider<Env>>();

/** One provider per origin, so local dev and production each get the right canonical resource. */
function providerFor(origin: string): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (p) return p;
  const resource = `${origin}/mcp`;
  p = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: { fetch: (req: Request, env: Env) => handleMcp(req, env) } as ExportedHandlerWithFetchLike,
    defaultHandler: {
      async fetch(req: Request, env: Env): Promise<Response> {
        const url = new URL(req.url);
        if (url.pathname === "/health") return Response.json({ ok: true, server: SERVER });
        if (url.pathname === "/authorize") return handleAuthorize(req, env);
        if (url.pathname.startsWith("/api/")) {
          if (!authorized(req, env)) return new Response("unauthorized", { status: 401 });
          return handleApi(req, env, url);
        }
        return new Response("not found", { status: 404 });
      },
    },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 60 * 60,
    refreshTokenTTL: 90 * 24 * 60 * 60,
    resourceMetadata: { resource, resource_name: "Obsidian vault" },
    // The static VAULT_TOKEN (Claude Code, scripts) is accepted alongside OAuth tokens.
    async resolveExternalToken({ token, env }) {
      return safeEqual(token, env.VAULT_TOKEN) ? { props: { user: "owner", via: "static" }, audience: resource } : null;
    },
  });
  providers.set(origin, p);
  return p;
}

type ExportedHandlerWithFetchLike = { fetch: (req: Request, env: Env, ctx: ExecutionContext) => Promise<Response> };

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return providerFor(new URL(req.url).origin).fetch(req, env, ctx);
  },

  async scheduled(_ev: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(reindex(env, 500).then((r) => console.log("reindex", JSON.stringify(r))));
  },
} satisfies ExportedHandler<Env>;
