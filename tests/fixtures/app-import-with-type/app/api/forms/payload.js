// Never imported: `./payload` with a type attribute must not resolve here,
// since those imports name the file exactly (no extension inference).
throw new Error("payload.js must not be read for ./payload");
