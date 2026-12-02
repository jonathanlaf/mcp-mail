export const calls: [string, ...unknown[]][] = [];

export function email(seq: number) {
  return {
    uid: 100 + seq, seq, subject: `Message ${seq}`, messageID: `<${seq}@example.com>`,
    from: [], to: [], cc: [], flags: [], size: 123,
    internalDate: new Date("2026-01-01"),
    body: { text: `Message ${seq}` }, attachments: [],
  };
}

const defaults = {
  connect: async () => undefined,
  logout: async () => undefined,
  selectFolder: async () => ({ emails: 0 }),
  fetchEmails: async () => [],
  searchEmails: async () => [],
  getNamespaces: async () => ({ personal: [] }),
  getFolders: async () => [],
  status: async () => ({}),
  storeFlags: async () => [],
};

type Handler = (...args: any[]) => Promise<unknown>;
export const imap: Record<keyof typeof defaults, Handler> = { ...defaults };

export function reset(overrides: Partial<typeof imap> = {}) {
  calls.length = 0;
  Object.assign(imap, defaults, overrides);
}

export class CFImap {
  constructor(options: unknown) {
    calls.push(["constructor", options]);
    return new Proxy(this, {
      get(target, key, receiver) {
        if (typeof key !== "string" || !Object.hasOwn(imap, key)) return Reflect.get(target, key, receiver);
        return (...args: unknown[]) => {
          calls.push([key, ...args]);
          return imap[key as keyof typeof imap](...args);
        };
      },
    });
  }
}
