// Vite bundles a module worker with its own plugin container (`worker.plugins`).
import text from "../api/data.bin" with { type: "text" };
import bytes from "../api/data.txt" with { type: "bytes" };

self.postMessage({ text, bytes: new TextDecoder().decode(bytes) });
