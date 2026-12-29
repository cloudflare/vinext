"use client";

import { Component, useState, type ReactNode } from "react";

// A render that logs one Error and throws another, under a boundary whose
// componentDidCatch logs the caught Error. React reports the throw while the
// first log is still queued, so the caught Error's entry goes in before its
// own log does. That log still ties it to the entry: catching it again adds
// no second one.
const caught = new Error("caught, then logged in componentDidCatch");
let loggedFirst = false;

function Thrower(): ReactNode {
  if (!loggedFirst) {
    loggedFirst = true;
    console.error(new Error("logged before the throw"));
  }
  throw caught;
}

class LoggingBoundary extends Component<{ children: ReactNode }, { caught: boolean }> {
  state = { caught: false };

  static getDerivedStateFromError() {
    return { caught: true };
  }

  componentDidCatch(error: unknown) {
    console.error(error);
  }

  render() {
    if (!this.state.caught) return this.props.children;
    return (
      <button data-testid="did-catch-retry" onClick={() => this.setState({ caught: false })}>
        Render the thrower again
      </button>
    );
  }
}

export function DidCatchLogger() {
  const [shouldThrow, setShouldThrow] = useState(false);
  return (
    <LoggingBoundary>
      {shouldThrow ? (
        <Thrower />
      ) : (
        <button data-testid="trigger-did-catch-logger" onClick={() => setShouldThrow(true)}>
          Log an Error, then throw another in render
        </button>
      )}
    </LoggingBoundary>
  );
}
