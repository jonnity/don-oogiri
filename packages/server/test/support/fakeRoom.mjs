import assert from "node:assert/strict";
import { MatchRoom } from "../../src/matchRoom.ts";
import app from "../../src/index.ts";

export function fakeRoom(initial = {}) {
  const storage = {
    ...initial, writes: [], alarms: [], deletions: 0,
    get(key) { return structuredClone(this[key]); },
    put(key, value) {
      const changes = structuredClone(typeof key === "object" ? key : { [key]: value });
      Object.assign(this, changes);
      this.writes.push(changes);
    },
    setAlarm(at) { this.alarms.push(at); },
    deleteAlarm() { this.deletions++; },
  };
  const room = restore(storage);
  const env = { MATCH_ROOM: {
    newUniqueId: () => "room", idFromString: id => id,
    get: () => ({ fetch: (url, init) => room.fetch(new Request(url, init)) }),
  } };
  const post = (path, body) => app.request("/api/matches" + path, {
    method: "POST", body: JSON.stringify(body),
  }, env);
  return { room, storage, post };
}

export function restore(storage) {
  return new MatchRoom({ storage }, {});
}

export function fetchRoom(room, path, body) {
  const init = body && { method: "POST", body: JSON.stringify(body) };
  return room.fetch(new Request("https://room/" + path, init));
}

// NodeのResponseは101非対応。upgrade部分だけ差し替え、初回送信も実際のDOを通す。
export async function connect(room, voterId = "") {
  const frames = [];
  const listeners = {};
  const socket = {
    accept() {},
    addEventListener(name, listener) { listeners[name] = listener; },
    send(data) { frames.push(JSON.parse(data)); },
    close() { this.closed = true; },
  };
  const { WebSocketPair, Response } = globalThis;
  try {
    globalThis.WebSocketPair = class {
      0 = {};
      1 = socket;
    };
    globalThis.Response = class {
      constructor(_, init) { this.status = init.status; }
    };
    const response = await room.fetch(new Request("https://room/ws" + (voterId ? "?voterId=" + voterId : ""), {
      headers: { Upgrade: "websocket" },
    }));
    assert.equal(response.status, 101);
  } finally {
    globalThis.Response = Response;
    if (WebSocketPair === undefined) delete globalThis.WebSocketPair;
    else globalThis.WebSocketPair = WebSocketPair;
  }
  return {
    frames,
    close() {
      listeners.close({ code: 1000 });
      assert.equal(socket.closed, true);
    },
    async send(message) {
      await room.handleClientMessage(socket, JSON.stringify(message));
      return frames.at(-1);
    },
  };
}
