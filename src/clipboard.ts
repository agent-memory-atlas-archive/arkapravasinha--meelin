/** The picture on the clipboard, read only when the user asks for it. Terminals can paste text, but not pictures. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Base64, or null when there is no picture on the clipboard. */
export function clipboardImage(platform: string = process.platform): string | null {
  const run = (cmd: string[]) => { try { return Bun.spawnSync(cmd, { stdin: "ignore", stderr: "ignore", timeout: 10_000 }); } catch { return null; } };
  if (platform === "linux") {
    for (const cmd of [["wl-paste", "--type", "image/png"], ["xclip", "-selection", "clipboard", "-t", "image/png", "-o"]]) {
      if (!Bun.which(cmd[0])) continue;
      const r = run(cmd);
      if (r?.exitCode === 0 && r.stdout.length > 8) return Buffer.from(r.stdout).toString("base64");
    }
    return null;
  }
  const dir = mkdtempSync(join(tmpdir(), "meelin-clip-")), file = join(dir, "clip.png");
  try {
    if (platform === "darwin") run(["osascript", "-e", "on run argv", "-e", "set d to the clipboard as «class PNGf»", "-e", "set f to open for access POSIX file (item 1 of argv) with write permission", "-e", "write d to f", "-e", "close access f", "-e", "end run", file]);
    else if (platform === "win32") run(["powershell", "-NoProfile", "-NonInteractive", "-STA", "-Command", `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $i=[System.Windows.Forms.Clipboard]::GetImage(); if($i){$i.Save('${file.replaceAll("'", "''")}',[System.Drawing.Imaging.ImageFormat]::Png)}`]);
    if (!existsSync(file)) return null;
    const b = readFileSync(file);
    return b.length > 8 ? b.toString("base64") : null;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
export const pasteHelp = process.platform === "linux" ? "No picture on the clipboard (this needs wl-paste or xclip)." : "No picture on the clipboard.";
