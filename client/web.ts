import { Platform } from "react-native";

interface WebClipboardLike {
  writeText?: (text: string) => Promise<void>;
}

/**
 * Web-only clipboard helper gated on `Platform.OS === "web"`.
 * Native platforms return `false` so callers fall back gracefully to selectable text.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (Platform.OS !== "web") {
    return false;
  }
  const nav = (globalThis as { navigator?: { clipboard?: WebClipboardLike } }).navigator;
  if (nav?.clipboard && typeof nav.clipboard.writeText === "function") {
    try {
      await nav.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}
