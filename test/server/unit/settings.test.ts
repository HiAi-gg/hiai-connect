import { expect, test } from "bun:test";
import { loadConfig, parseRoles, parseTrust } from "../../../src/server/config.js";
import { RESERVED_GROUPS } from "../../../src/server/gate/actions.js";
import {
  exactGroup,
  groupAccess,
  parseServiceActions,
} from "../../../src/server/gate/service-actions.js";
import { reportIssuer, syntheticRuntimeEnv, testConfig } from "../fixtures.js";

const parse = (value: unknown) => parseServiceActions(JSON.stringify(value), RESERVED_GROUPS);
const writer = { project: "p", account: "shop", resource: "demo", actors: ["editor"] };
const shop = {
  actions: { item_get: "read", item_update: "write" },
  exact: true,
  writers: [writer],
};

test("own actions are off until they are listed", () => {
  expect(parseServiceActions(undefined, RESERVED_GROUPS)).toEqual({});
  const groups = parse({ shop, lab: { actions: { "sample.order": "write" } } });
  expect(groupAccess(groups, "shop.item_update")).toBe("write");
  expect(groupAccess(groups, "lab.sample.order")).toBe("write");
  for (const name of ["shop.other", "shop", "other.item_get", "constructor.name", "shop.toString"])
    expect(groupAccess(groups, name)).toBeUndefined();
  expect(exactGroup(groups, "shop.item_get")?.name).toBe("shop");
  expect(exactGroup(groups, "lab.sample.order")).toBeUndefined();
});

test("a wrong list of actions stops the start", () => {
  for (const value of [
    { ads: shop },
    { publish: shop },
    { ga4: shop },
    { stripe: shop },
    { Shop: shop },
    { shop: { ...shop, actions: {} } },
    { shop: { ...shop, actions: { item_get: "admin" } } },
    { shop: { ...shop, exact: "yes" } },
    { shop: { ...shop, writers: [{ ...writer, actors: [] }] } },
    { shop: { ...shop, writers: [{ ...writer, extra: "x" }] } },
    { shop: { ...shop, exact: false } },
    { shop: { ...shop, writer } },
    { shop: "write" },
  ])
    expect(() => parse(value)).toThrow("invalid configuration: CONNECT_SERVICE_ACTIONS");
});

test("roles keep their usual names and never share one", () => {
  expect(parseRoles()).toEqual({ manage: "admin", publish: "post", report: "marketing" });
  expect(parseRoles('{"publish":"blog"}').publish).toBe("blog");
  for (const raw of ['{"publish":"admin"}', '{"owner":"x"}', '{"manage":"Not valid"}', "[]"])
    expect(() => parseRoles(raw)).toThrow("invalid configuration: CONNECT_ROLES");
});

test("one secondary issuer can only reuse the current reporting grant", () => {
  const config = testConfig();
  const primary = config.trust[0];
  if (!primary) throw new Error("Missing primary reporter");
  const extra = reportIssuer(config);
  const load = (entries: unknown[]) => parseTrust(JSON.stringify(entries));
  expect(load([extra, primary])).toEqual([primary, extra]);
  for (const rows of [
    [extra],
    [primary, { ...extra, reportOnly: "true" }],
    [primary, { ...extra, reportOnly: false }],
    [primary, { ...extra, reportOnly: undefined }],
    [primary, { ...extra, scopes: ["operations.execute", "projects.read"] }],
    [primary, { ...extra, scopes: [] }],
    [primary, { ...extra, secret: primary.secret }],
    [primary, { ...extra, secret: "short" }],
    [primary, { ...extra, issuer: primary.issuer }],
    [primary, { ...extra, serviceId: "post" }],
    [primary, extra, { ...extra, issuer: "third", secret: "other".repeat(8) }],
    [{ ...primary, scopes: ["projects.read"] }, extra],
    [{ ...primary, secret: extra.secret }, extra],
  ])
    expect(() => load(rows)).toThrow("invalid configuration: CONNECT_SERVICE_TRUST");
  const env = syntheticRuntimeEnv("postgres://qa@localhost/connect_test");
  expect(() =>
    loadConfig({
      ...env,
      CONNECT_SERVICE_TRUST: JSON.stringify(config.trust),
      CONNECT_ROLES: '{"report":"analytics"}',
    }),
  ).toThrow("invalid configuration: CONNECT_SERVICE_TRUST");
});
