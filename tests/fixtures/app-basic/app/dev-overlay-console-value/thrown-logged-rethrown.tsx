"use client";

import { Component, useState, type ReactNode } from "react";

// One Error thrown in render, then logged while its Runtime Error is shown,
// then thrown again: the log ties it to that entry, so the overlay keeps one.
const error = new Error("thrown, logged, thrown again");

function Thrower(): ReactNode {
  throw error;
}

class RetryBoundary extends Component<{ children: ReactNode }, { caught: boolean }> {
  state = { caught: false };

  static getDerivedStateFromError() {
    return { caught: true };
  }

  render() {
    if (!this.state.caught) return this.props.children;
    return (
      <button
        data-testid="log-then-rethrow"
        onClick={() => {
          console.error(error);
          this.setState({ caught: false });
        }}
      >
        Log the caught Error, then render its thrower again
      </button>
    );
  }
}

export function ThrownLoggedRethrown() {
  const [shouldThrow, setShouldThrow] = useState(false);
  return (
    <RetryBoundary>
      {shouldThrow ? (
        <Thrower />
      ) : (
        <button data-testid="trigger-throw-log-rethrow" onClick={() => setShouldThrow(true)}>
          Throw an Error in render
        </button>
      )}
    </RetryBoundary>
  );
}
