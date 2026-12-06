import { runPostinstallSync } from "./skills/sync.js";

try {
  runPostinstallSync();
} catch {
  // Fail open: postinstall must never break package installation.
}
