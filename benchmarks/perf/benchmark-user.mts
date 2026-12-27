// sudo's PAM session applies /etc/environment, which on GitHub's Ubuntu images sets
// XDG_CONFIG_HOME to the runner's ~/.config. Commands run as a benchmark user start with
// this prefix so their tools use the benchmark user's own home: Vite+ reads
// <config>/vite-plus/config.json, which only the runner can read.
export const benchmarkUserEnvironment = ["env", "-u", "XDG_CONFIG_HOME"];
