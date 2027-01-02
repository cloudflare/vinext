// @flow
// An exact object type: Flow-only syntax, which only the Babel config parses.
type Message = {| text: string |};

const message: Message = { text: "Flow worker message" };
self.postMessage(message.text);
