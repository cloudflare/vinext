// Preload (`node --import`) that makes Node run like 22.0 to 22.14, which have
// module.register but not module.registerHooks.
import nodeModule from "node:module";

delete nodeModule.registerHooks;
