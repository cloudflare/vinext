// require() in an instance field initializer, which runs only when the class
// is instantiated, as a function body runs only when it is called.
class SeparateFile {
  module = require("../app/separate-file");
}

class Condition {
  condition = require("#condition").condition;
}

export function loadWithClassField() {
  return new SeparateFile();
}

export function conditionWithClassField() {
  return new Condition().condition;
}
