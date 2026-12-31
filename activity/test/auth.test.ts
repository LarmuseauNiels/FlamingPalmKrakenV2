import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { compile, json, stubFetch, type Call } from "./load.ts";

const { connect } = await (await compile(["auth.ts"]))("auth.ts");

let steps: string[];
let calls: Call[];
let authorized: any;
let authentication: any;
let sdk: any;

beforeEach(() => {
  steps = [];
  authentication = { user: { id: "42", username: "palm", global_name: "Palm Tree", avatar: "hash" } };
  (globalThis as any).DiscordSDK = class {
    constructor(clientId: string) {
      sdk = this;
      steps.push(`sdk ${clientId}`);
    }
    async ready() {
      steps.push("ready");
    }
    commands = {
      authorize: async (request: any) => {
        steps.push("authorize");
        authorized = request;
        return { code: "one-time" };
      },
      authenticate: async ({ access_token }: any) => {
        steps.push(`authenticate ${access_token}`);
        return authentication;
      },
    };
  };
  calls = stubFetch((call) => {
    steps.push(`${call.method} ${call.url}`);
    return call.method === "GET" ? json({ clientId: "app-1" }) : json({ access_token: "discord-token", token: "our-jwt" });
  });
});

test("the handshake runs in order and ends in a session with our own token", async () => {
  const session = await connect();
  assert.deepEqual(steps, [
    "GET /.proxy/api/activity/config",
    "sdk app-1",
    "ready",
    "authorize",
    "POST /.proxy/api/activity/token",
    "authenticate discord-token",
  ]);
  assert.deepEqual(calls[1].body, { code: "one-time" });
  assert.equal(session.sdk, sdk);
  assert.deepEqual({ ...session, sdk: null }, { sdk: null, token: "our-jwt", userId: "42", username: "Palm Tree", avatar: "hash" });
});

test("only the member's identity is asked for", async () => {
  await connect();
  assert.equal(authorized.client_id, "app-1");
  assert.equal(authorized.response_type, "code");
  assert.deepEqual(authorized.scope, ["identify"]);
});

test("a member without display name or avatar gets their username and null", async () => {
  authentication = { user: { id: "42", username: "palm", global_name: null } };
  const session = await connect();
  assert.equal(session.username, "palm");
  assert.equal(session.avatar, null);
});

test("connecting fails when Discord rejects the token", async () => {
  authentication = null;
  await assert.rejects(connect(), { message: "Discord rejected the authentication" });
});

test("the API's reason for refusing a member is passed on, and Discord isn't asked further", async () => {
  stubFetch((call) =>
    call.method === "GET" ? json({ clientId: "app-1" }) : new Response("Members only", { status: 403 })
  );
  await assert.rejects(connect(), { message: "Members only", status: 403 });
  assert.ok(!steps.some((step) => step.startsWith("authenticate")));
});
