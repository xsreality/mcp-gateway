import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalResourceUri } from "../../src/oauth/canonical.js";
import { storeKey, type StoredAuth } from "../../src/oauth/store.js";
import { GatewayClient } from "./helpers.js";
import { startMockAuthServer, type MockAuthServer } from "./mock-as.js";

// Another process (e.g. a second gateway started by the same MCP host) holds the callback port.
describe("callback port held by another process (e2e)", () => {
  let as: MockAuthServer;
  let gw: GatewayClient | undefined;
  let store: string;
  let holder: net.Server;
  let busyPort: number;

  const seed = (data: StoredAuth) =>
    fs.writeFile(path.join(store, `${storeKey(canonicalResourceUri(new URL(as.mcpUrl)))}.json`), JSON.stringify(data));
  const knownClient = (): StoredAuth["clientInformation"] => {
    as.clients.add("known-client");
    return { client_id: "known-client", redirect_uris: [`http://127.0.0.1:${busyPort}/callback`] };
  };
  const start = (...extra: string[]) => {
    gw = new GatewayClient(["--url", as.mcpUrl, "--no-browser", "--token-store", store, ...extra]);
    return gw;
  };
  const echo = (client: GatewayClient) =>
    client.request({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "echo", arguments: { text: "hi" } },
    });

  beforeEach(async () => {
    as = await startMockAuthServer();
    store = await fs.mkdtemp(path.join(os.tmpdir(), "mcpgw-busy-"));
    holder = net.createServer();
    await new Promise<void>((r) => holder.listen(0, "127.0.0.1", () => r()));
    busyPort = (holder.address() as net.AddressInfo).port;
  });

  afterEach(async () => {
    gw?.close();
    gw = undefined;
    await new Promise<void>((r) => holder.close(() => r()));
    await as.close();
    await fs.rm(store, { recursive: true, force: true });
  });

  it("relays to a server that needs no auth", async () => {
    as.requireAuth = false;
    const client = start("--callback-port", String(busyPort));

    expect((await client.initialize()).result?.serverInfo?.name).toBe("mock-upstream");
    expect((await echo(client)).result?.content?.[0]?.text).toBe("echo: hi");
  });

  it("refreshes an expired token without a browser login", async () => {
    await seed({
      clientInformation: knownClient(),
      tokens: { access_token: "expired", token_type: "Bearer", refresh_token: "rt" },
      redirectPort: busyPort,
    });
    const client = start();

    expect((await client.initialize()).result?.serverInfo?.name).toBe("mock-upstream");
    expect((await echo(client)).result?.content?.[0]?.text).toBe("echo: hi");
    expect(as.registrations).toHaveLength(0);
    expect(as.authorizeClientIds).toHaveLength(0);
  });

  it("stops with a clear error when a browser login is needed", async () => {
    await seed({ clientInformation: knownClient(), redirectPort: busyPort });
    const client = start();
    let stderr = "";
    client.onStderr((text) => (stderr += text));
    void client.initialize();

    await client.exited;
    expect(stderr).toContain(`OAuth callback port ${busyPort} is in use`);
    expect(stderr).not.toContain("/authorize?");
  });
});
