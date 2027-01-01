// The egress proxy and its self-test, shared by the runner (page-reading sessions in containers) and the worker (page-reading
// chats inside `srt`). Imported as `@devailoop/runner-shared/egress`, never from the package's main index: these modules use
// Node's network modules, and @devailoop/core, which the web app imports, re-exports that index.

export * from './rules';
export * from './proxy';
export * from './probe';
export * from './mirror-front';
export * from './runtime-gate';
export * from './socket-buffers';
export * from './outside-buffers';
export * from './network-wait';
