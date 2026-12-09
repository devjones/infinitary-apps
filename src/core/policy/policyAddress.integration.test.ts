import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ManagedPolicy } from "@shared/managedPolicy";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type CollectorTls, collectorTlsFixture } from "../../../tests/helpers/collectorTlsFixture";
import {
  namePolicyAddress,
  type PolicyServer,
  policyServer,
  type SigningKey,
  signedAnswer,
  signingKey,
} from "../../../tests/helpers/policyAddressStandIn";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { useSystemRootsForTests } from "../trustedRoots";
import { createManagedPolicy, type ManagedPolicyOwner } from "./managedPolicy";
import { policyForHome } from "./reportPolicy";

/**
 * The approved policy address plan (docs/managed-policy.md, "A policy
 * address"): an administrator names an HTTPS address and pins its signing
 * keys in a source on the computer; each computer reads it with no cookie
 * or identity, its version as the User-Agent, its own trusted list,
 * redirects refused and the ETag revalidated; it accepts a copy only when a
 * pinned key signed it, its serial is not below the last one accepted and it
 * has not expired, keeps the last good copy in the app's data, and otherwise
 * names the address as unreadable, which turns every switch on.
 *
 * The address is a real local HTTPS server on certificates OpenSSL made for
 * the run, under an authority only this test's trusted list holds, and the
 * keys are Ed25519 keys made for the run.
 */

let tls: CollectorTls;
beforeAll(() => {
  tls = collectorTlsFixture(scratchDir("infinitary-policy-address-tls-"));
});
beforeEach(() => {
  useSystemRootsForTests(() => [tls.ca]);
});

const servers: PolicyServer[] = [];
const owners: ManagedPolicyOwner[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const owner of owners.splice(0)) owner.stop();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  useSystemRootsForTests();
});

const VERSION = "Infinitary/0.8.17-alpha.148";

async function address(): Promise<PolicyServer> {
  const server = await policyServer(tls);
  servers.push(server);
  return server;
}

/** The server answers this signed policy, with an ETag, and 304 to that ETag. */
function serves(server: PolicyServer, key: SigningKey, policy: Record<string, unknown>): string {
  const body = signedAnswer(key, policy);
  const etag = `"${policy.serial}-${body.length}"`;
  server.answer((request, response) => {
    if (request.headers["if-none-match"] === etag) {
      response.statusCode = 304;
      return response.end();
    }
    response.setHeader("etag", etag);
    response.setHeader("content-type", "application/json");
    response.end(body);
  });
  return etag;
}

type World = { policyDir: string; kept: string };

function world(): World {
  return { policyDir: scratchDir("infinitary-policy-dir-"), kept: scratchDir("policy-kept-") };
}

async function start(at: World): Promise<ManagedPolicyOwner> {
  const owner = await createManagedPolicy({
    standIns: { policyDir: at.policyDir },
    address: { folder: at.kept, userAgent: VERSION },
  });
  owners.push(owner);
  return owner;
}

const ALL_ON = {
  disableBrowser: true,
  disableRemoteAccess: true,
  restrictLoopbackMcp: true,
  disableDiagnostics: true,
  disableUsageConnection: true,
};

/** The one address source of a policy. */
function theAddress(policy: ManagedPolicy) {
  expect(policy.addresses).toHaveLength(1);
  return policy.addresses?.[0];
}

describe("a policy address", () => {
  it("applies a copy a pinned key signed, read with no identity and revalidated by its ETag", async () => {
    const server = await address();
    const key = signingKey();
    const etag = serves(server, key, { serial: 7, disableBrowser: true });
    const at = world();
    namePolicyAddress(at.policyDir, server.url, [key.publicKey]);
    const owner = await start(at);

    const policy = owner.current();
    expect(theAddress(policy)).toMatchObject({
      kind: "address",
      location: server.url,
      state: "read",
      values: { disableBrowser: true },
      serial: 7,
    });
    expect(theAddress(policy)?.answeredAt).toEqual(expect.any(String));
    expect(policy.effective.disableBrowser).toBe(true);
    expect(policy.effective.disableRemoteAccess).toBe(false);

    const [first] = server.seen;
    expect(first?.method).toBe("GET");
    expect(first?.headers["user-agent"]).toBe(VERSION);
    expect(first?.headers.cookie).toBeUndefined();
    expect(first?.headers.authorization).toBeUndefined();
    expect(first?.headers["if-none-match"]).toBeUndefined();

    await owner.readAddresses();
    expect(server.seen[1]?.headers["if-none-match"]).toBe(etag);
    expect(theAddress(owner.current())).toMatchObject({ state: "read", serial: 7 });
    expect(owner.current().effective.disableBrowser).toBe(true);
  });

  it.each([
    ["a copy no pinned key signed", "signature"],
    ["a copy with a serial below the one accepted", "older-serial"],
    ["a copy past its expiry", "expired"],
    ["a redirect", "redirect"],
  ] as const)("refuses %s and turns every switch on, naming why", async (_, problem) => {
    const server = await address();
    const key = signingKey();
    serves(server, key, { serial: 5 });
    const at = world();
    namePolicyAddress(at.policyDir, server.url, [key.publicKey]);
    const owner = await start(at);
    expect(theAddress(owner.current())?.state).toBe("read");
    expect(owner.current().effective).toEqual(allOff());

    if (problem === "signature") serves(server, signingKey(), { serial: 6 });
    if (problem === "older-serial") serves(server, key, { serial: 4 });
    if (problem === "expired")
      serves(server, key, { serial: 6, expires: new Date(Date.now() - 1000).toISOString() });
    if (problem === "redirect")
      server.answer((_, response) => {
        response.statusCode = 302;
        response.setHeader("location", "https://127.0.0.1/elsewhere.json");
        response.end();
      });
    await owner.readAddresses();

    expect(theAddress(owner.current())).toMatchObject({ state: "unreadable", problem, serial: 5 });
    expect(owner.current().effective).toEqual(ALL_ON);
  });

  it("applies the kept copy at once at the next start while the address gives no answer", async () => {
    const server = await address();
    const key = signingKey();
    serves(server, key, { serial: 3, disableRemoteAccess: true });
    const at = world();
    namePolicyAddress(at.policyDir, server.url, [key.publicKey]);
    (await start(at)).stop();
    await server.close();

    const began = Date.now();
    const owner = await start(at);
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(theAddress(owner.current())).toMatchObject({ state: "read", serial: 3 });
    expect(owner.current().effective.disableRemoteAccess).toBe(true);
    expect(owner.current().effective.disableBrowser).toBe(false);
  });

  it("does not apply a kept copy no pinned key signed, or one that expired", async () => {
    const server = await address();
    const key = signingKey();
    serves(server, key, { serial: 3, expires: new Date(Date.now() + 1500).toISOString() });
    const at = world();
    namePolicyAddress(at.policyDir, server.url, [key.publicKey]);
    (await start(at)).stop();
    await server.close();

    const other = world();
    other.kept = at.kept;
    namePolicyAddress(other.policyDir, server.url, [signingKey().publicKey]);
    const rotated = await start(other);
    expect(theAddress(rotated.current())).toMatchObject({
      state: "unreadable",
      problem: "no-copy",
    });
    rotated.stop();

    const [file] = readdirSync(at.kept);
    const kept = JSON.parse(readFileSync(join(at.kept, file as string), "utf8"));
    writeFileSync(
      join(at.kept, file as string),
      JSON.stringify({ ...kept, policy: Buffer.from('{"serial":99}').toString("base64") }),
    );
    const tampered = await start(at);
    expect(theAddress(tampered.current())).toMatchObject({
      state: "unreadable",
      problem: "no-copy",
    });
    expect(tampered.current().effective).toEqual(ALL_ON);
  });

  it("turns every switch on at its expiry without another read", async () => {
    const server = await address();
    const key = signingKey();
    serves(server, key, { serial: 1, expires: new Date(Date.now() + 1200).toISOString() });
    const at = world();
    namePolicyAddress(at.policyDir, server.url, [key.publicKey]);
    const owner = await start(at);
    expect(theAddress(owner.current())?.state).toBe("read");
    const changed = new Promise<ManagedPolicy>((resolve) => owner.subscribe(resolve));
    const next = await changed;
    expect(theAddress(next)).toMatchObject({ state: "unreadable", problem: "expired" });
    expect(next.effective).toEqual(ALL_ON);
  });

  it("starts after ten seconds with no copy, unreadable, and applies the answer when it comes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const key = signingKey();
    const at = world();
    const url = "https://policy.example.test/infinitary.json";
    namePolicyAddress(at.policyDir, url, [key.publicKey]);
    let answer: ((body: string) => void) | undefined;
    const starting = createManagedPolicy({
      standIns: { policyDir: at.policyDir },
      address: {
        folder: at.kept,
        userAgent: VERSION,
        fetch: () =>
          new Promise((resolve) => {
            answer = (body) => resolve({ kind: "copy", body });
          }),
      },
    });
    let started: ManagedPolicyOwner | undefined;
    void starting.then((owner) => {
      started = owner;
    });
    // The ten seconds start once the read is asked for.
    await vi.waitFor(() => expect(answer).toBeDefined());
    await vi.advanceTimersByTimeAsync(9_000);
    expect(started).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    const owner = await starting;
    owners.push(owner);
    expect(theAddress(owner.current())).toMatchObject({ state: "unreadable", problem: "no-copy" });
    expect(owner.current().effective).toEqual(ALL_ON);

    const changed = new Promise<ManagedPolicy>((resolve) => owner.subscribe(resolve));
    answer?.(signedAnswer(key, { serial: 1, disableBrowser: true }));
    const next = await changed;
    expect(theAddress(next)).toMatchObject({ state: "read", serial: 1 });
    expect(next.effective).toEqual({ ...allOff(), disableBrowser: true });
  });

  it("reaches a home that does not read addresses as switches that still count it", async () => {
    const server = await address();
    const key = signingKey();
    serves(server, key, { serial: 2, disableBrowser: true });
    const at = world();
    namePolicyAddress(at.policyDir, server.url, [key.publicKey]);
    const owner = await start(at);
    const older = policyForHome([], owner.current());
    expect(older.addresses).toBeUndefined();
    expect(older.effective.disableBrowser).toBe(true);
    expect(policyForHome(["managed-policy-lists"], owner.current()).addresses).toHaveLength(1);
  });
});

function allOff() {
  return {
    disableBrowser: false,
    disableRemoteAccess: false,
    restrictLoopbackMcp: false,
    disableDiagnostics: false,
    disableUsageConnection: false,
  };
}
