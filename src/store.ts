import fs from "node:fs";
import path from "node:path";
import { nanoid } from "nanoid";
import { Store, User } from "./types.js";

const dataFile = path.resolve(process.cwd(), "data", "store.json");

const seedUsers: User[] = [
  {
    id: "u_demo_1",
    name: "Alex Pickle",
    email: "alex@gopickle.app",
    phone: "+15550000001",
    buddyIds: ["u_demo_2"]
  },
  {
    id: "u_demo_2",
    name: "Jordan Rally",
    email: "jordan@gopickle.app",
    phone: "+15550000002",
    buddyIds: ["u_demo_1"]
  }
];

const defaultStore: Store = {
  users: seedUsers,
  clubs: [],
  games: [],
  tournaments: []
};

function cloneStore(store: Store): Store {
  return JSON.parse(JSON.stringify(store)) as Store;
}

function ensureDataFolder() {
  const folder = path.dirname(dataFile);
  if (!fs.existsSync(folder)) {
    fs.mkdirSync(folder, { recursive: true });
  }
}

export function loadStore(): Store {
  ensureDataFolder();
  if (!fs.existsSync(dataFile)) {
    fs.writeFileSync(dataFile, JSON.stringify(defaultStore, null, 2), "utf-8");
    return cloneStore(defaultStore);
  }

  const raw = fs.readFileSync(dataFile, "utf-8");
  try {
    return JSON.parse(raw) as Store;
  } catch {
    return cloneStore(defaultStore);
  }
}

export function saveStore(store: Store) {
  ensureDataFolder();
  fs.writeFileSync(dataFile, JSON.stringify(store, null, 2), "utf-8");
}

export function findOrCreateUserByContact(store: Store, contact: { email?: string; phone?: string; name?: string }) {
  const existing = store.users.find((user) =>
    (contact.email && user.email?.toLowerCase() === contact.email.toLowerCase()) ||
    (contact.phone && user.phone === contact.phone)
  );

  if (existing) return existing;

  const created: User = {
    id: `u_${nanoid(8)}`,
    name: contact.name || "GoPickle Player",
    email: contact.email,
    phone: contact.phone,
    buddyIds: []
  };

  store.users.push(created);
  return created;
}

