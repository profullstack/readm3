/**
 * Argument parsing and entry point. `readm3 --help` is the contract.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { detectInstall, lifecycle, lifecycleUsage } from "@profullstack/cli";
import { pathToFileURL } from "node:url";
import { themeList } from "@profullstack/hqtui";
import { FLAVORS, isFlavor, type Flavor } from "./flavors.ts";
import { printDocument, COLOR_MODES, type ColorMode } from "./print.ts";
import { run, type ViewerOptions } from "./viewer.ts";
import { isCloudCommand, cloudMain, CLOUD_USAGE } from "./cloud-cli.ts";
import { STORAGE_USAGE } from "./storage-cli.ts";
import { isDesktopCommand, desktopMain, installedDesktop, prefersDesktop, DESKTOP_USAGE } from "./desktop-cli.ts";

export const VERSION = "0.41.0";

/** The help text, exported so a test can hold it to the flags it documents. */
export const USAGE = `readm3 — a plain text editor for Markdown and code

Usage
  readm3 [path...]            The desktop editor, when it is installed and there is
                              a display; otherwise the terminal reader below
  readm3 tui [path] [options] The terminal reader and editor
  readm3 desktop [path...]    Always the desktop editor

  path            A directory to browse, or a file to open. Defaults to the
                  current directory. Any option below means the terminal reader.

Options
  -p, --print          Render to stdout and exit, instead of opening the reader.
                       Reads stdin when no path is given, or the path is "-"
      --color <when>   always, never, or auto (the default): color when stdout
                       is a terminal. NO_COLOR and FORCE_COLOR are honored
  -t, --theme <name>   Color theme. One of: ${themeList.map((t) => t.name).join(", ")}
  -w, --width <n>      Sidebar width in columns, or the render width with
                       --print. Default: 28% of the terminal, and its full
                       width when printing
  -f, --flavor <name>  Markdown dialect. One of: ${FLAVORS.join(", ")}.
                       Default: github (GFM, alerts, footnotes, :emoji:).
                       reddit adds spoilers, superscript and r/ u/ links
      --spoilers       Reveal spoiler text instead of blocking it out
  -R, --read-only      Refuse to edit, for use as a pager
  -a, --all            Include dot-directories and dotfiles
  -M, --no-mouse       Disable mouse tracking
  -v, --version        Print the version
  -h, --help           Print this help

Keys
  up/down j k    move or scroll        tab      switch pane
  right/left l h expand or collapse    /        filter files
  enter          open the file         r        rescan and reload
  space / b      page down / up        [ ]      sidebar width
  g / G          top / bottom          s        reveal spoilers
  e / i          edit this file        ?        help
  ctrl+s         save                  q        quit

Editing
  esc            back to the preview, which re-renders as you left it
  ctrl+z ctrl+y  undo / redo           ctrl+k   kill to end of line
  ctrl+a ctrl+e  line start / end      ctrl+u   kill to start of line
  ctrl+arrow     move by word          enter    split, continuing a list
  ctrl+g         keys for editing      tab      indent two spaces

${DESKTOP_USAGE}
${lifecycleUsage("readm3")}
${CLOUD_USAGE}
${STORAGE_USAGE}`;

export interface ParsedArgs extends ViewerOptions {
  help: boolean;
  version: boolean;
  /** Render to stdout instead of opening the reader. */
  print: boolean;
  color: ColorMode;
  /** Reveal spoiler text rather than blocking it out. */
  spoilers: boolean;
}

class UsageError extends Error {}

export function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    root: process.cwd(),
    help: false,
    version: false,
    print: false,
    color: "auto",
    spoilers: false,
    mouse: true,
    all: false,
    readOnly: false,
  };
  let target: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new UsageError(`${arg} needs a value`);
      return value;
    };

    switch (arg) {
      case "-h":
      case "--help":
        parsed.help = true;
        break;
      case "-v":
      case "--version":
        parsed.version = true;
        break;
      case "-t":
      case "--theme":
        parsed.theme = next();
        break;
      case "-w":
      case "--width": {
        const value = Number.parseInt(next(), 10);
        if (!Number.isFinite(value) || value <= 0) throw new UsageError("--width needs a positive number");
        parsed.sidebar = value;
        break;
      }
      case "-p":
      case "--print":
        parsed.print = true;
        break;
      case "--color": {
        const value = next() as ColorMode;
        if (!COLOR_MODES.includes(value)) {
          throw new UsageError(`--color must be one of: ${COLOR_MODES.join(", ")}`);
        }
        parsed.color = value;
        break;
      }
      case "-f":
      case "--flavor": {
        const value = next();
        if (!isFlavor(value)) {
          throw new UsageError(`--flavor must be one of: ${FLAVORS.join(", ")}`);
        }
        parsed.flavor = value satisfies Flavor;
        break;
      }
      case "--spoilers":
        parsed.spoilers = true;
        break;
      case "-R":
      case "--read-only":
        parsed.readOnly = true;
        break;
      case "-a":
      case "--all":
        parsed.all = true;
        break;
      case "-M":
      case "--no-mouse":
        parsed.mouse = false;
        break;
      default:
        if (arg.startsWith("-") && arg !== "-") throw new UsageError(`Unknown option: ${arg}`);
        if (target !== undefined) throw new UsageError("Only one path may be given");
        target = arg;
        break;
    }
  }

  if (target === "-") {
    if (!parsed.print) throw new UsageError('"-" only makes sense with --print');
    return parsed;
  }

  if (target !== undefined) {
    const path = resolve(target);
    let isDir: boolean;
    try {
      isDir = statSync(path).isDirectory();
    } catch {
      throw new UsageError(`No such file or directory: ${target}`);
    }
    if (isDir) {
      if (parsed.print) throw new UsageError("--print needs a file, not a directory");
      parsed.root = path;
    } else {
      parsed.root = dirname(path);
      parsed.open = path;
    }
  }

  return parsed;
}

/** An installer copy that also installed the desktop app keeps it on update. */
function keepDesktop(): string[] {
  let script: string | undefined;
  try { script = process.argv[1] && realpathSync(process.argv[1]); } catch { return []; }
  const { share } = detectInstall({ name: "readm3", script });
  return share && (existsSync(join(share, "desktop")) || existsSync(join(share, "readm3.AppImage"))) ? ["--desktop"] : [];
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  // readm3 update / uninstall (remove): done the way this copy was installed.
  if (await lifecycle(argv, { name: "readm3", package: "@profullstack/readm3", version: VERSION, installer: "https://readm3.com/install.sh", installerArgs: keepDesktop })) return;
  const { accountCommand } = await import("./sync-cli.ts");
  if (await accountCommand(argv)) return;
  const { storageCommand } = await import("./storage-cli.ts");
  if (await storageCommand(argv)) return;
  if (isCloudCommand(argv[0])) { await cloudMain(argv); return; }
  if (isDesktopCommand(argv)) { await desktopMain(argv); return; }
  if (argv[0] === "tui") argv = argv.slice(1);
  else if (prefersDesktop(argv, process.platform, process.env) && installedDesktop()) { await desktopMain(["edit", ...argv]); return; }
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`readm3: ${error.message}\n\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    throw error;
  }

  if (args.help) {
    const { ACCOUNT_USAGE } = await import("./sync-cli.ts");
    process.stdout.write(USAGE + "\n" + ACCOUNT_USAGE);
    return;
  }
  if (args.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (args.print) {
    const { localSettings } = await import("./settings-sync.ts");
    const settings = localSettings();
    args.theme ??= settings.theme;
    args.flavor ??= settings.flavor;
    await printDocument({
      path: args.open,
      width: args.sidebar,
      theme: args.theme,
      color: args.color,
      flavor: args.flavor,
      spoilers: args.spoilers,
    });
    return;
  }

  if (!process.stdout.isTTY) {
    process.stderr.write("readm3: needs a terminal. Try `readm3 --help`.\n");
    process.exitCode = 1;
    return;
  }

  const { localSettings } = await import("./settings-sync.ts");
  const settings = localSettings();
  args.theme ??= settings.theme;
  args.flavor ??= settings.flavor;
  await run(args);
}

// Running the source directly (`bun src/cli.ts`, `node src/cli.ts`) should start
// the reader. The published bin calls `main` itself, so this stays quiet there.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
