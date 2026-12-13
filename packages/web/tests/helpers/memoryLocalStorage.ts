// A node test that imports a module reading `localStorage` at load (the auth
// store, through the api client's keepalive path): import this first, so an
// empty in-memory one is there. A DOM test has jsdom's own.
if (typeof globalThis.localStorage?.getItem !== "function") {
  const items = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      clear: () => items.clear(),
      get length() {
        return items.size;
      },
      getItem: (key: string) => items.get(key) ?? null,
      key: (index: number) => [...items.keys()][index] ?? null,
      removeItem: (key: string) => void items.delete(key),
      setItem: (key: string, value: string) => void items.set(key, String(value)),
    },
  });
}
