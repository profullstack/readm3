import { login as oauthLogin, logout as oauthLogout } from "@profullstack/auth-system/cli";
import { oauthStore } from "./account.ts";
import { PASTE_FILE_MAX_BYTES, pasteLocation, uploadPaste } from "./cloud-client.ts";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";
import { binaryType, looksBinary } from "./code.ts";

/** The most a paste sent as JSON text may be (server/pastes.ts PASTE_MAX_BYTES). */
const PASTE_TEXT_MAX_BYTES = 256 * 1024;
import { MAX_SHARED_BINARY_SOURCE } from "./blob-store.ts";
import { describeSensitive, scanSensitive, type SensitiveReport } from "./sensitive.ts";
import {
  cloudAction,
  cloudConfig,
  cloudRequest,
  clearCloudConfig,
  saveCloudConfig,
  sharedLocation,
} from "./cloud-client.ts";
export const CLOUD_USAGE = `Shared Markdown
  readm3 login                            Sign in in the browser (email or CoinPay). Over SSH,
                                          open the printed link anywhere and paste the code back.
  readm3 login --no-browser               Always use the copy-and-paste code
  readm3 login --token-stdin              Save a personal API token from /admin instead
  readm3 logout                           Sign out here and end this CLI sign-in
  readm3 share FILE [--org ID] [--role view|edit] [--linkAccess none] [--force]
  readm3 docs list [--org ID] [--search TEXT] [--limit N] [--offset N]
  readm3 docs get ID [--raw]
  readm3 docs create FILE [--org ID] [--title NAME] [--linkAccess none]
  readm3 docs update ID FILE --base VERSION
  readm3 docs delete ID
  readm3 docs history ID
  readm3 docs restore ID --version VERSION --base CURRENT
  readm3 docs share ID [--role view|edit] [--version VERSION]
  readm3 docs revoke ID --share SHARE_ID
  readm3 docs transfer ID --username USERNAME
  readm3 shared get URL [--raw]
  readm3 paste [FILE] [--title NAME] [--expires 1h|1d|7d|30d] [--language ID] [--force]
                                          Private link, no account; prints the URL.
                                          Any text: Markdown renders, code is highlighted.
                                          The language is detected from the name or content.
                                          Any file up to 2 GB (MP3, video, archive) is
                                          streamed up as itself and plays or downloads.
  readm3 paste get URL [--raw] | delete URL
  readm3 shared update URL FILE --base VERSION
  readm3 orgs list | create --name NAME | update ID --name NAME | delete ID
  readm3 teams list --org ID | create --org ID --name NAME
  readm3 members list --org ID
  readm3 read URL [--json] [--max-chars N]  Print the text of a PDF, web page or document
  readm3 cloud OPERATION --args '{"key":"value"}'
  readm3 mcp                              Start the stdio MCP server

Without --org a document goes to your personal workspace.
FILE may be - for stdin. --raw prints the source text; other results are JSON.
READM3_URL selects a self-hosted server; READM3_TOKEN supplies an API token.
View links cannot write. Edit links can save versions. Owners administer files.
paste and share check the file first: a key, token or password stops them unless
--force is given; an email, IP or home directory is only pointed out.
Use readm3 cloud for the full API, including team membership and permissions.
`;
const commands = new Set([
  "login",
  "logout",
  "share",
  "docs",
  "shared",
  "paste",
  "read",
  "orgs",
  "teams",
  "members",
  "cloud",
  "mcp",
]);
export function isCloudCommand(command: string | undefined) {
  return !!command && commands.has(command);
}
export async function cloudMain(argv: string[]) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(CLOUD_USAGE);
    return;
  }
  const command = argv[0];
  if (command === "mcp") {
    const { runMcp } = await import("./mcp.ts");
    await runMcp();
    return;
  }
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const value = argv[i]!;
    if (value.startsWith("--")) {
      const name = value.slice(2);
      if (["raw", "token-stdin", "json", "coinpay", "no-browser", "force"].includes(name)) flags[name] = "true";
      else {
        if (!argv[i + 1] || argv[i + 1]!.startsWith("--"))
          throw new Error(`${value} needs a value.`);
        flags[name] = argv[++i]!;
      }
    } else positional.push(value);
  }
  const output = (value: unknown) =>
    process.stdout.write(JSON.stringify(value, null, 2) + "\n");
  // Is it safe to share? Asked before anything leaves the machine. A secret stops the
  // command unless --force; personal details are only pointed out, on stderr.
  const warn = (report: SensitiveReport) => {
    for (const line of describeSensitive(report)) process.stderr.write(`readm3: ${line}\n`);
  };
  const checkSensitive = (source: string) => {
    const report = scanSensitive(source);
    warn(report);
    if (report.level === "secret" && !flags.force)
      throw new Error("This looks like it holds a secret, and anyone with the link could read it. Remove it, or pass --force to share anyway.");
  };
  const fileSource = (file: string | undefined) => {
    if (!file) throw new Error("A Markdown file is required.");
    // A PDF or image is shared as its base64; read as text it would arrive garbled.
    if (binaryType(file)) {
      const bytes = readFileSync(file);
      if (!bytes.length) throw new Error(`${file} is empty.`);
      const value = bytes.toString("base64");
      if (value.length > MAX_SHARED_BINARY_SOURCE) throw new Error("A shared PDF or image can be up to 6 MB.");
      return value;
    }
    const value = readFileSync(file === "-" ? 0 : file, "utf8");
    if (Buffer.byteLength(value) > 1024 * 1024)
      throw new Error("Shared documents are limited to 1 MB.");
    return value;
  };
  if (command === "login") {
    if (flags["token-stdin"]) {
      const token = readFileSync(0, "utf8").trim();
      if (!token) throw new Error("No token supplied.");
      const config = cloudConfig(token);
      const user = await cloudAction("account_me", {}, config);
      saveCloudConfig(config);
      output({ signedIn: true, user });
      return;
    }
    // OAuth 2.1 (@profullstack/auth-system/cli): a loopback redirect when a browser can
    // open on this machine, otherwise the server shows a code to paste back here.
    // --coinpay is the same sign-in: the browser step offers CoinPay.
    const server = cloudConfig("-");
    const tokens = await oauthLogin({
      issuer: server.url,
      clientId: "readm3-cli",
      manualRedirectUri: `${server.url}/oauth/cli`,
      ...(flags["no-browser"] || process.env.READM3_NO_BROWSER ? { manual: true } : {}),
    });
    const config = cloudConfig(tokens.access_token);
    const user = await cloudAction("account_me", {}, config);
    saveCloudConfig(config);
    await oauthStore().save(tokens);
    output({ signedIn: true, user });
    return;
  }
  if (command === "paste") {
    if (positional[0] === "get" || positional[0] === "delete") {
      if (!positional[1]) throw new Error("A paste URL is required.");
      const { token, config } = pasteLocation(positional[1]);
      if (positional[0] === "delete") {
        await cloudRequest(`pastes/${token}`, "DELETE", undefined, config);
        output({ deleted: true });
        return;
      }
      const paste = await cloudRequest<{ source: string; file?: boolean }>(`pastes/${token}`, "GET", undefined, config);
      if (flags.raw && paste.file) {
        // A file paste's bytes are not in the JSON: stream them from the raw link.
        const response = await fetch(`${config.url}/p/${token}/raw?download=1`, { redirect: "error" });
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
        const { Readable } = await import("node:stream");
        const { pipeline } = await import("node:stream/promises");
        await pipeline(Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream), process.stdout);
      } else if (flags.raw) process.stdout.write(paste.source);
      else output(paste);
      return;
    }
    if (!positional[0] && process.stdin.isTTY)
      throw new Error("Give a file, or pipe one in.");
    const file = positional[0] ?? "-";
    // A large or binary file (an MP3, a video, an archive) goes up as itself, streamed
    // from disk, up to 2 GB; the server keeps it as a file. Small text stays a JSON paste.
    if (file !== "-") {
      const size = statSync(file).size;
      if (!size) throw new Error(`${file} is empty.`);
      const head = Buffer.alloc(Math.min(size, 8192));
      const fd = openSync(file, "r");
      try { readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); }
      const binary = !!binaryType(file) || looksBinary(head.toString("utf8"));
      if (binary || size > PASTE_TEXT_MAX_BYTES) {
        if (size > PASTE_FILE_MAX_BYTES) throw new Error(`${file} is ${(size / 1024 ** 3).toFixed(2)} GB; a paste can be up to 2 GB.`);
        // Text is still checked for secrets when it is small enough to read; media has none to find.
        if (!binary && size <= 16 * 1024 * 1024) checkSensitive(readFileSync(file, "utf8"));
        const progress = process.stderr.isTTY && size > 4 * 1024 * 1024
          ? (sent: number) => process.stderr.write(`\rUploading ${basename(file)}… ${Math.floor((sent / size) * 100)}%`)
          : undefined;
        const paste = await uploadPaste<{ url: string }>(
          file,
          size,
          { title: flags.title || basename(file), expiresIn: flags.expires, language: flags.language },
          cloudConfig(),
          progress,
        ).finally(() => { if (progress) process.stderr.write("\n"); });
        if (flags.json) output(paste);
        else process.stdout.write(paste.url + "\n");
        return;
      }
    }
    const source = fileSource(file);
    checkSensitive(source);
    // The file name carries the language; stdin has none, so the server sniffs the content.
    const title = flags.title || (file === "-" ? undefined : basename(file));
    const paste = await cloudRequest<{ url: string }>(
      "pastes",
      "POST",
      { source, title, expiresIn: flags.expires, language: flags.language },
      cloudConfig(),
    );
    if (flags.json) output(paste);
    else process.stdout.write(paste.url + "\n");
    return;
  }
  if (command === "read") {
    if (!positional[0]) throw new Error("A URL is required: readm3 read https://arxiv.org/pdf/2106.01820");
    const maxChars = flags["max-chars"] ? Number(flags["max-chars"]) : undefined;
    const read = await cloudRequest<{ title: string; finalUrl: string; text: string; truncated: boolean }>("read", "POST", { url: positional[0], maxChars }, cloudConfig());
    if (flags.json) output(read);
    else process.stdout.write(`# ${read.title}\n\n${read.text}\n${read.truncated ? "\n[truncated; pass --max-chars for more]\n" : ""}`);
    return;
  }
  if (command === "logout") {
    // A `readm3 login` sign-in is revoked on the server; a pasted /admin token is only forgotten.
    const signedIn = await oauthStore().load();
    if (signedIn) await oauthLogout({ store: oauthStore() });
    clearCloudConfig();
    output({
      signedOut: true,
      ...(signedIn ? {} : { note: "Revoke the token in /admin to invalidate other copies." }),
    });
    return;
  }
  if (command === "cloud") {
    if (!positional[0]) throw new Error(CLOUD_USAGE);
    const args = flags.args ? JSON.parse(flags.args) : {};
    output(await cloudAction(positional[0], args));
    return;
  }
  if (command === "shared") {
    const [verb, url, file] = positional;
    if (!["get", "update"].includes(verb!))
      throw new Error("Use shared get or shared update.");
    if (!url) throw new Error("A shared document URL is required.");
    const { token, config } = sharedLocation(url);
    const result = await cloudRequest<{ version: { source: string } }>(
      `shared/${token}`,
      verb === "update" ? "PATCH" : "GET",
      verb === "update"
        ? { source: fileSource(file), baseVersion: flags.base }
        : undefined,
      config,
    );
    if (!["get", "update"].includes(verb!))
      throw new Error("Use shared get or shared update.");
    if (flags.raw) process.stdout.write(result.version.source);
    else output(result);
    return;
  }
  const args: Record<string, unknown> = {};
  const names: Record<string, string> = {
    org: "orgId",
    team: "teamId",
    base: "baseVersion",
    version: "versionId",
    share: "shareId",
    user: "userId",
  };
  for (const [name, value] of Object.entries(flags))
    if (!["raw", "json", "coinpay", "force"].includes(name)) args[names[name] || name] = value;
  if (command === "share") {
    const file = positional[0];
    const source = fileSource(file);
    if (!binaryType(file)) checkSensitive(source);
    const doc = await cloudAction<{ id: string }>("documents_create", {
      ...args,
      title: flags.title || basename(file || "Document.md"),
      source,
    });
    const { sensitive: _, ...link } = await cloudAction<{ sensitive: SensitiveReport }>("shares_create", {
      documentId: doc.id,
      role: flags.role || "view",
    });
    output(link);
    return;
  }
  const [verb, identifier, file] = positional;
  if (command === "docs") {
    const operations: Record<string, string> = {
      list: "documents_list",
      get: "documents_get",
      create: "documents_create",
      update: "documents_update",
      delete: "documents_delete",
      history: "versions_list",
      restore: "versions_restore",
      share: "shares_create",
      revoke: "shares_revoke",
      transfer: "documents_transfer",
    };
    const op = operations[verb!];
    if (!op) throw new Error(CLOUD_USAGE);
    if (verb === "create") {
      args.source = fileSource(identifier);
      args.title = flags.title || basename(identifier || "Document.md");
    } else if (verb !== "list") args.documentId = identifier;
    if (verb === "update") args.source = fileSource(file);
    const result = await cloudAction<{ version?: { source: string }; sensitive?: SensitiveReport }>(
      op,
      args,
    );
    if (result.sensitive?.level) {
      warn(result.sensitive);
      process.stderr.write("readm3: the link is live; readm3 docs revoke ID --share SHARE_ID takes it back.\n");
    }
    if (flags.raw && result.version)
      process.stdout.write(result.version.source);
    else output(result);
    return;
  }
  const prefix = command === "orgs" ? "organizations" : command;
  if (!["list", "create", "update", "delete", "remove"].includes(verb!))
    throw new Error(CLOUD_USAGE);
  if (identifier)
    args[
      command === "orgs" ? "orgId" : command === "teams" ? "teamId" : "userId"
    ] = identifier;
  output(await cloudAction(`${prefix}_${verb}`, args));
}
