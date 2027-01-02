// @flow
// A linked dependency in transpilePackages, written in flowtype: its real
// path is outside node_modules.
type Greeting = string;

export const linkedGreeting: Greeting = "Linked Babel";
